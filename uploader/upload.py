#!/usr/bin/env python3
"""Upload a Smash recording session to the clip site.

Runs on the PC that recorded the session. It:
  1. Reads the recordings' details with ffprobe (length, size, audio tracks, OBS chapter markers).
  2. Makes light previews for the browser with ffmpeg:
       - game preview: 720p H.264, all audio tracks mixed into one, a keyframe every
         second so scrubbing is smooth
       - webcam preview: small and silent, shown on top of the game in the viewer
  (Along the way it finds the games by sound, detect_games.py, and fills in their players,
   characters and winners from the picture, read_players.py; both are optional extras.)
  3. Uploads the untouched originals + previews to storage, then writes session.json
     last, so a session only shows up on the site once everything is there.

Example (Windows PowerShell):
  python upload.py --game "D:\\OBS\\2026-11-28 20-01-12.mkv" --webcam "D:\\OBS\\2026-11-28 20-01-12 webcam Sam.mkv" --title "Friday netplay"

Up to 5 webcams: repeat --webcam (and optionally --webcam-label / --webcam-offset, in the
same order). Labels default to the text after "webcam" in the file name ("Sam" above).

Needs: Python 3.10+, `pip install -r requirements.txt`, and ffmpeg/ffprobe on PATH.
Storage settings come from uploader.env next to this script (copy uploader.env.example).
"""
import argparse
import json
import os
import re
import secrets
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path

AUDIO_NAMES = ("game", "mic", "discord")
CONTENT_TYPES = {".mp4": "video/mp4", ".mkv": "video/x-matroska", ".mov": "video/quicktime", ".webm": "video/webm"}


# ---------------------------------------------------------------------------
def load_env_file(path):
    """Tiny .env reader (KEY=value lines) so we don't need another dependency."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def need(name):
    value = os.environ.get(name)
    if not value:
        sys.exit(f"Missing {name}. Put it in uploader.env (see uploader.env.example).")
    return value


def probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", str(path)],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        sys.exit(f"ffprobe couldn't read {path}:\n{out.stderr}")
    info = json.loads(out.stdout)
    video = next((s for s in info["streams"] if s["codec_type"] == "video"), None)
    if not video:
        sys.exit(f"No video stream in {path}")
    audio = [s for s in info["streams"] if s["codec_type"] == "audio"]
    num, _, den = (video.get("avg_frame_rate") or video.get("r_frame_rate") or "0/1").partition("/")
    fps = round(float(num) / float(den or 1), 3) if float(den or 1) else 0
    duration = float(info["format"].get("duration") or video.get("duration") or 0)
    if not duration:  # browser recordings (.webm) often don't store their length: measure it
        duration = measure_duration(path)
    markers = [
        {"time": round(float(c["start_time"]), 3), "label": (c.get("tags") or {}).get("title") or f"Marker {i + 1}"}
        for i, c in enumerate(info.get("chapters", []))
    ]
    return {"width": video["width"], "height": video["height"], "fps": fps,
            "vcodec": video.get("codec_name"), "pix_fmt": video.get("pix_fmt"),
            "acodecs": [a.get("codec_name") for a in audio],
            "duration": round(duration, 3), "audio_streams": len(audio), "markers": markers}


def measure_duration(path):
    """Length in seconds by reading the file through once (no decoding, so it's quick)."""
    out = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-map", "0", "-c", "copy",
                          "-f", "null", "-", "-progress", "pipe:1", "-nostats"], capture_output=True, text=True)
    times = [int(line.split("=")[1]) for line in out.stdout.splitlines()
             if line.startswith("out_time_us=") and line.split("=")[1].strip().lstrip("-").isdigit()]
    return max(times, default=0) / 1e6


def needs_index(path):
    """Browser recordings (.webm, e.g. from vdo.ninja) have no index, so the server can't jump
    to a timestamp in them. They're copied into an indexed .mkv first (no quality loss)."""
    return path.suffix.lower() == ".webm"


def remux_to_mkv(src, dst):
    run_ffmpeg(["-i", str(src), "-map", "0", "-c", "copy", str(dst)],
               f"Indexing {src.name} (lossless copy) so the server can jump around in it")


def is_fragmented_mp4(path):
    """True if an MP4/MOV is 'fragmented' (many small pieces with no overall index).
    OBS Hybrid MP4 files can end up like this, e.g. after a crash. The server can't jump
    to a timestamp in such a file without reading everything before it, so we remux."""
    if path.suffix.lower() not in (".mp4", ".mov", ".m4v"):
        return False
    size = path.stat().st_size
    with open(path, "rb") as f:
        pos = 0
        while pos + 8 <= size:  # walk the top-level boxes; stop at the first 'moof' (fragment)
            f.seek(pos)
            n, kind = struct.unpack(">I4s", f.read(8))
            if n == 1:
                n = struct.unpack(">Q", f.read(8))[0]
            elif n == 0:
                n = size - pos
            if kind == b"moof":
                return True
            if n < 8:
                break
            pos += n
    return False


def remux_to_plain_mp4(src, dst):
    """Lossless copy into a regular, indexed MP4. Same video/audio data, every track and
    chapter kept; takes about as long as copying the file."""
    run_ffmpeg(["-i", str(src), "-map", "0", "-map_chapters", "0", "-c", "copy", str(dst)],
               f"Remuxing {src.name} (lossless) so the server can seek in it")


def find_games(path, track):
    """Game starts/ends found by listening for the countdown and "GAME!" (detect_games.py).
    Never stops the upload: if it can't run, it says why and carries on without them."""
    try:
        import detect_games
    except ImportError as e:
        print(f"\n  Skipping game detection: {e.name} isn't installed (pip install -r requirements.txt).")
        return []
    print("\n== Finding games (listening for the countdown and \"GAME!\") ==")

    def progress(seconds):
        print(f"\r  {seconds / 60:.0f} min of audio checked", end="", flush=True)

    try:
        found, _ = detect_games.detect(path, track, on_progress=progress)
    except Exception as e:  # detection is a bonus; never block an upload over it
        print(f"\n  Game detection failed ({e}); uploading without game markers.")
        return []
    print()
    games = sum(1 for m in found if m["kind"] == "game_start")
    print(f"  Found {games} game(s):" if found else "  No games found.")
    for m in found:
        print(f"    {int(m['time'] // 60)}:{m['time'] % 60:04.1f}  {m['label']}")
    return found


def site_roster(args):
    """Everyone who's ever played (the site's roster.json), so names read off the screen are
    spelled the way the site already has them. Empty if storage can't be reached."""
    load_env_file(args.env)
    env = os.environ
    if not all(env.get(k) for k in ("S3_ENDPOINT", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_BUCKET")):
        return []
    try:
        import boto3
        s3 = boto3.client("s3", endpoint_url=env["S3_ENDPOINT"], region_name=env.get("S3_REGION", "auto"),
                          aws_access_key_id=env["S3_ACCESS_KEY"], aws_secret_access_key=env["S3_SECRET_KEY"])
        roster = json.loads(s3.get_object(Bucket=env["S3_BUCKET"], Key="roster.json")["Body"].read())
        return list(roster.get("players", {}))
    except Exception:  # no roster yet, or no connection: names stay as read
        return []


def read_players(path, games, roster, duration):
    """Fill in the games' players, characters and winners by looking at the picture
    (read_players.py, using smash_detect). `games` are dicts as in games.json and are filled
    in place. Returns how many games got something. Like find_games, it never stops the
    upload: if it can't run, it says why in one line and carries on without."""
    if not games:
        return 0
    try:
        import read_players as rp
        import smash_detect  # noqa: F401  (checked here, for the one-line message below)
    except ImportError as e:
        print(f"\n  Skipping players and characters: {e.name} isn't installed (pip install -r requirements.txt).")
        return 0
    print("\n== Reading players and characters (smash_detect) ==")

    def progress(done, total):
        print(f"\r  {done / 60:.0f} of {total / 60:.0f} min of video read", end="", flush=True)

    try:
        readings = rp.read(path, games, on_progress=progress)
        filled = rp.fill_games(games, readings, roster, duration)
    except Exception as e:  # a bonus, like game detection; never block an upload over it
        print(f"\n  Reading players and characters failed ({e}); uploading without them.")
        return 0
    print()
    print(f"  Filled in {filled} of {len(games)} game(s); anything it couldn't read is left empty:")
    for i, g in enumerate(games, start=1):
        print(f"    Game {i}: {rp.describe(g)}")
    return filled


def games_file(games, version, players=()):
    """games.json as the site writes it (server/app/main.py, save_games)."""
    import read_players as rp
    gm = rp.site_games()
    names = gm.clean_session_players([*players, *(p["name"] for g in games for p in g["players"])])
    return {"version": version, "games": games, "players": names,
            "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}


def put_games_file(s3, bucket, sid, data):
    """Saved like the site saves an edit: games.json plus a copy in games-history/."""
    body = json.dumps(data, indent=2).encode()
    for key in (f"sessions/{sid}/games.json", f"sessions/{sid}/games-history/{data['version']}.json"):
        s3.put_object(Bucket=bucket, Key=key, Body=body, ContentType="application/json")


def redetect(args):
    """Re-run game detection on a local recording and update that session's game markers on
    the site, without uploading the recording again. OBS hotkey markers are left as they are."""
    names = [t.strip() for t in args.tracks.split(",") if t.strip()]
    track = names.index("game") if "game" in names else 0
    found = find_games(args.game, track)
    load_env_file(args.env)
    import boto3
    s3 = boto3.client("s3", endpoint_url=need("S3_ENDPOINT"), region_name=os.environ.get("S3_REGION", "auto"),
                      aws_access_key_id=need("S3_ACCESS_KEY"), aws_secret_access_key=need("S3_SECRET_KEY"))
    bucket, key = need("S3_BUCKET"), f"sessions/{args.redetect}/session.json"
    try:
        session = json.loads(s3.get_object(Bucket=bucket, Key=key)["Body"].read())
    except s3.exceptions.NoSuchKey:
        sys.exit(f"No session {args.redetect!r} on the site. Copy the id from the address bar (#/s/<id>).")
    kept = [m for m in session.get("markers", []) if m.get("kind") not in ("game_start", "game_end")]
    session["markers"] = sorted(kept + found, key=lambda m: m["time"])
    s3.put_object(Bucket=bucket, Key=key, Body=json.dumps(session, indent=2).encode(), ContentType="application/json")
    games = sum(1 for m in found if m["kind"] == "game_start")
    if not args.no_read_players:
        fill_existing_games(args, s3, bucket, session)
    print(f"\nDone! Session '{session.get('title')}' now has {games} game(s). Refresh its page on the site.")


def fill_existing_games(args, s3, bucket, session):
    """--redetect: fill in players, characters and winners for an uploaded session's games,
    leaving everything people already entered as it is. The games are the ones the site
    shows: its saved list if anyone edited it, else the games just found."""
    import read_players as rp
    sid, games_key = session["id"], f"sessions/{session['id']}/games.json"

    def saved():
        try:
            return json.loads(s3.get_object(Bucket=bucket, Key=games_key)["Body"].read())
        except s3.exceptions.NoSuchKey:
            return None

    current = saved()
    games = current["games"] if current else rp.site_games().from_markers(session["markers"])
    if not read_players(args.game, games, site_roster(args), session.get("duration")):
        return
    # Someone may have saved on the site while we were reading: then don't overwrite.
    latest = saved()
    if (latest or {}).get("version", 0) != (current or {}).get("version", 0):
        print("  Someone changed the games on the site meanwhile, so nothing was filled in. Run it again.")
        return
    version = (current or {}).get("version", 0) + 1
    put_games_file(s3, bucket, sid, games_file(games, version, (current or {}).get("players", [])))


def run_ffmpeg(args, label):
    print(f"\n== {label} ==")
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-stats", "-y", *args]
    if subprocess.run(cmd).returncode != 0:
        sys.exit(f"ffmpeg failed while making: {label}")


def encoder_args(encoder, quality):
    """Video encoder settings. libx264 works everywhere; the hardware encoders are much
    faster if you have the matching GPU (NVIDIA = nvenc, Intel = qsv, AMD = amf)."""
    if encoder == "libx264":
        return ["-c:v", "libx264", "-preset", "veryfast", "-crf", str(quality)]
    if encoder == "h264_nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", str(quality), "-b:v", "0"]
    if encoder == "h264_qsv":
        return ["-c:v", "h264_qsv", "-global_quality", str(quality)]
    if encoder == "h264_amf":
        return ["-c:v", "h264_amf", "-rc", "cqp", "-qp_i", str(quality), "-qp_p", str(quality)]
    sys.exit(f"Unknown encoder {encoder}")


def make_game_preview(src, dst, track_indexes, args):
    """track_indexes: the audio tracks to mix into the preview (only the ones named in
    --tracks, so 'skip'ped or unnamed tracks stay out)."""
    fps = args.preview_fps
    vf = f"[0:v:0]scale=-2:{args.preview_height},fps={fps},format=yuv420p[v]"
    if len(track_indexes) > 1:
        mix = "".join(f"[0:a:{i}]" for i in track_indexes)
        fc = f"{vf};{mix}amix=inputs={len(track_indexes)}:normalize=0:duration=longest[a]"
        maps = ["-map", "[v]", "-map", "[a]"]
    else:
        fc = vf
        maps = ["-map", "[v]"] + (["-map", f"0:a:{track_indexes[0]}"] if track_indexes else [])
    run_ffmpeg([
        "-i", str(src), "-filter_complex", fc, *maps,
        *encoder_args(args.encoder, 26),
        # A keyframe every second = the browser can jump anywhere instantly.
        "-g", str(fps), "-keyint_min", str(fps), "-sc_threshold", "0",
        "-c:a", "aac", "-b:a", "128k", "-ac", "2",
        "-movflags", "+faststart", str(dst),
    ], "Making game preview")


MAX_WEBCAMS = 5


def webcam_label(path, number):
    """'2026-11-30 20-15-03 webcam Mark.mkv' -> 'Mark'; no name after 'webcam' -> 'Webcam 2'."""
    m = re.search(r"webcam[\s_-]*(.+)$", path.stem, re.IGNORECASE)
    name = m.group(1).strip(" _-") if m else ""
    return name[:40] or f"Webcam {number}"


def make_webcam_preview(src, dst, args):
    fps = args.preview_fps
    run_ffmpeg([
        "-i", str(src), "-map", "0:v:0", "-an",
        "-vf", f"scale=-2:{args.webcam_preview_height},fps={fps},format=yuv420p",
        *encoder_args(args.encoder, 30),
        "-g", str(fps), "-keyint_min", str(fps), "-sc_threshold", "0",
        "-movflags", "+faststart", str(dst),
    ], "Making webcam preview")


class Progress:
    """Prints upload progress for boto3's upload_file callback."""
    def __init__(self, path, label):
        self.size = os.path.getsize(path)
        self.done = 0
        self.label = label
        self.lock = threading.Lock()
        self.last = -1

    def __call__(self, n):
        with self.lock:
            self.done += n
            pct = int(self.done * 100 / self.size) if self.size else 100
            if pct != self.last:
                self.last = pct
                print(f"\r  {self.label}: {pct:3d}% of {self.size / 1e9:.2f} GB", end="", flush=True)
                if pct == 100:
                    print()


def slugify(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:50] or "session"


# ---------------------------------------------------------------------------
def main():
    here = Path(__file__).resolve().parent
    p = argparse.ArgumentParser(description="Upload a Smash session to the clip site.")
    p.add_argument("--game", required=True, type=Path, help="Main recording (game feed + 3 audio tracks)")
    p.add_argument("--webcam", type=Path, action="append", default=[],
                   help="A webcam recording (Source Record plugin). Repeat for up to 5 webcams.")
    p.add_argument("--webcam-label", action="append", default=[],
                   help="Name shown on the site for each --webcam, in the same order (default: from the file name)")
    p.add_argument("--title", help='Session name shown on the site (default: "Session <today\'s date>")')
    p.add_argument("--date", help="Recording date/time, e.g. 2026-11-28T20:00 (default: file's modified time)")
    p.add_argument("--webcam-offset", type=float, action="append", default=[],
                   help="For each --webcam, in the same order: seconds it started AFTER the game recording "
                        "(negative if before). Default 0. vdo.ninja cams are often a little late.")
    p.add_argument("--tracks", default="game,mic,discord",
                   help="What each audio track is, in order. Default: game,mic,discord")
    p.add_argument("--encoder", default="libx264", choices=["libx264", "h264_nvenc", "h264_qsv", "h264_amf"],
                   help="Preview encoder. Use h264_nvenc on NVIDIA GPUs for much faster previews.")
    p.add_argument("--preview-height", type=int, default=720)
    p.add_argument("--webcam-preview-height", type=int, default=360)
    p.add_argument("--preview-fps", type=int, default=30)
    p.add_argument("--env", type=Path, default=here / "uploader.env", help="Settings file (default: uploader.env)")
    p.add_argument("--check", action="store_true", help="Only read the files and report what was found (fast)")
    p.add_argument("--redetect", metavar="SESSION_ID",
                   help="Don't upload anything: find games in --game again and replace the game markers of "
                        "this already-uploaded session (the id is in the site's address: #/s/<id>)")
    p.add_argument("--no-detect-games", action="store_true",
                   help="Don't look for game starts/ends (the countdown and \"GAME!\") in the game audio")
    p.add_argument("--no-read-players", action="store_true",
                   help="Don't fill in each game's players, characters and winner from the picture (smash_detect)")
    p.add_argument("--dry-run", action="store_true", help="Make previews and show what would be uploaded, but upload nothing")
    p.add_argument("--keep-previews", type=Path, help="Also save the previews to this folder")
    p.add_argument("--temp-dir", type=Path,
                   help="Where to put previews/remuxes while working (default: the recording's folder)")
    args = p.parse_args()

    if not (args.check or args.dry_run):
        try:
            import boto3  # noqa: F401  (checked now so we don't make previews and then fail)
        except ImportError:
            sys.exit("The 'boto3' package isn't installed for this Python. Install it with:\n"
                     f'  "{sys.executable}" -m pip install boto3\n'
                     "then try again.")
    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            sys.exit(f"{tool} not found. Install ffmpeg and make sure it's on your PATH.")
    if not args.game.exists():
        sys.exit(f"Not found: {args.game}")
    if len(args.webcam) > MAX_WEBCAMS:
        sys.exit(f"At most {MAX_WEBCAMS} webcams per session.")
    for w in args.webcam:
        if not w.exists():
            sys.exit(f"Not found: {w}")

    if args.redetect:
        return redetect(args)

    track_names = [t.strip() for t in args.tracks.split(",") if t.strip()]
    for t in track_names:
        if t not in AUDIO_NAMES + ("skip",):
            sys.exit(f"--tracks: unknown name '{t}'. Use {', '.join(AUDIO_NAMES)} (or 'skip').")

    print("Reading recordings…")
    game = probe(args.game)
    print(f"  game:   {game['width']}x{game['height']} @ {game['fps']}fps, {game['duration'] / 60:.1f} min, "
          f"{game['audio_streams']} audio track(s), {len(game['markers'])} marker(s)")
    cams = []  # one dict per webcam: path, label, offset + probe info
    for i, path in enumerate(args.webcam):
        info = probe(path)
        label = args.webcam_label[i] if i < len(args.webcam_label) and args.webcam_label[i].strip() \
            else webcam_label(path, i + 1)
        offset = args.webcam_offset[i] if i < len(args.webcam_offset) else 0.0
        cams.append({"id": f"cam{i + 1}", "path": path, "label": label, "offset": offset, **info})
        print(f"  webcam {label!r}: {info['width']}x{info['height']} @ {info['fps']}fps, "
              f"{info['duration'] / 60:.1f} min" + (f", offset {offset:+.2f}s" if offset else ""))
    if game["audio_streams"] < len(track_names):
        print(f"  Note: only {game['audio_streams']} audio track(s) found; expected {len(track_names)}. "
              "Check OBS > Output > Recording > Audio Track.")
    audio_tracks = {name: i for i, name in enumerate(track_names[:game["audio_streams"]]) if name != "skip"}
    for cam in cams:
        if abs(cam["duration"] - game["duration"]) > 10:
            print(f"  Note: webcam {cam['label']!r} is {abs(cam['duration'] - game['duration']):.0f}s "
                  f"{'longer' if cam['duration'] > game['duration'] else 'shorter'} than the game recording. "
                  "Is it the matching file?")
    # OBS hotkey markers, then automatically found game starts/ends.
    markers = [{**m, "kind": "marker"} for m in game["markers"]]
    if not args.no_detect_games and game["audio_streams"]:
        markers += find_games(args.game, audio_tracks.get("game", 0))
    markers.sort(key=lambda m: m["time"])

    if args.check:
        print(f"  audio used on the site: {', '.join(audio_tracks) or 'none'}")
        print("\nCheck OK. Nothing was uploaded.")
        return

    recorded = (datetime.fromisoformat(args.date) if args.date
                else datetime.fromtimestamp(args.game.stat().st_mtime - game["duration"]))
    if recorded.tzinfo is None:
        recorded = recorded.astimezone()
    today = datetime.now()
    title = args.title or f"Session {today:%b} {today.day}, {today.year}"  # e.g. "Session Nov 30, 2026"
    session_id = f"{recorded:%Y-%m-%d}-{slugify(title)}-{secrets.token_hex(2)}"
    base = f"sessions/{session_id}"
    game_key = f"{base}/original/game{args.game.suffix.lower()}"
    for cam in cams:
        cam["original"] = f"{base}/original/{cam['id']}{cam['path'].suffix.lower()}"
        cam["preview"] = f"{base}/preview/{cam['id']}.mp4"

    source_files = {"game": args.game.name, "webcams": [c["path"].name for c in cams]}
    temp_root = args.temp_dir or args.game.parent  # next to the recordings: big remuxes need room
    with tempfile.TemporaryDirectory(prefix="smashclips-", dir=temp_root) as tmp:
        tmp = Path(tmp)
        # Fragmented MP4s are rewritten (losslessly) into normal MP4s before uploading.
        if needs_index(args.game):
            fixed = tmp / "game-indexed.mkv"
            remux_to_mkv(args.game, fixed)
            args.game, game_key = fixed, f"{base}/original/game.mkv"
        elif is_fragmented_mp4(args.game):
            fixed = tmp / "game-remux.mp4"
            remux_to_plain_mp4(args.game, fixed)
            args.game, game_key = fixed, f"{base}/original/game.mp4"
        for cam in cams:
            if needs_index(cam["path"]):
                fixed = tmp / f"{cam['id']}-indexed.mkv"
                remux_to_mkv(cam["path"], fixed)
                cam["path"], cam["original"] = fixed, f"{base}/original/{cam['id']}.mkv"
            elif is_fragmented_mp4(cam["path"]):
                fixed = tmp / f"{cam['id']}-remux.mp4"
                remux_to_plain_mp4(cam["path"], fixed)
                cam["path"], cam["original"] = fixed, f"{base}/original/{cam['id']}.mp4"
        game_prev = tmp / "game.mp4"
        make_game_preview(args.game, game_prev, sorted(audio_tracks.values()), args)
        for cam in cams:
            cam["preview_file"] = tmp / f"{cam['id']}.mp4"
            make_webcam_preview(cam["path"], cam["preview_file"], args)
        if args.keep_previews:
            args.keep_previews.mkdir(parents=True, exist_ok=True)
            shutil.copy(game_prev, args.keep_previews / f"{session_id}-game.mp4")
            for cam in cams:
                shutil.copy(cam["preview_file"], args.keep_previews / f"{session_id}-{cam['id']}.mp4")

        # Players, characters and winners of the games found, read from the preview's picture
        # (the 720p copy is what smash_detect was built and tested on, and quick to read).
        # Saved as the session's games.json, the same file the Games tab saves.
        games = None
        if not args.no_read_players and any(m["kind"] in ("game_start", "game_end") for m in markers):
            import read_players as rp
            games = rp.site_games().from_markers(markers)
            if not read_players(game_prev, games, site_roster(args), game["duration"]):
                games = None  # nothing to add: the site makes the games from the markers, as before

        session = {
            "id": session_id,
            "title": title,
            "recorded_at": recorded.isoformat(timespec="seconds"),
            "uploaded_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "duration": game["duration"],
            "game": {k: game[k] for k in ("width", "height", "fps", "vcodec", "pix_fmt", "acodecs")},
            "webcams": [{k: cam[k] for k in ("id", "label", "width", "height", "fps", "offset", "original", "preview")}
                        for cam in cams],
            "audio_tracks": audio_tracks,
            "markers": markers,
            "original": {"game": game_key},
            "preview": {"game": f"{base}/preview/game.mp4"},
            "source_files": source_files,
        }

        uploads = [(args.game, game_key), (game_prev, session["preview"]["game"])]
        for cam in cams:
            uploads += [(cam["path"], cam["original"]), (cam["preview_file"], cam["preview"])]

        if args.dry_run:
            print("\nDry run. Would upload:")
            for path, key in uploads:
                print(f"  {path} -> {key} ({os.path.getsize(path) / 1e9:.2f} GB)")
            if games:
                print(f"  games.json -> {base}/games.json\n{json.dumps(games_file(games, 1), indent=2)}")
            print(f"  session.json -> {base}/session.json\n{json.dumps(session, indent=2)}")
            return

        load_env_file(args.env)
        import boto3  # imported here so --dry-run works without it
        from boto3.s3.transfer import TransferConfig
        s3 = boto3.client(
            "s3", endpoint_url=need("S3_ENDPOINT"), region_name=os.environ.get("S3_REGION", "auto"),
            aws_access_key_id=need("S3_ACCESS_KEY"), aws_secret_access_key=need("S3_SECRET_KEY"),
        )
        bucket = need("S3_BUCKET")
        # Big files go up in 64 MB pieces, several at once; a failed piece is retried alone.
        transfer = TransferConfig(multipart_chunksize=64 * 1024 * 1024, max_concurrency=8)

        print("\nUploading…")
        for path, key in uploads:
            ctype = CONTENT_TYPES.get(path.suffix.lower(), "application/octet-stream")
            s3.upload_file(str(path), bucket, key, ExtraArgs={"ContentType": ctype},
                           Config=transfer, Callback=Progress(path, key.rsplit("/", 2)[-2] + "/" + key.rsplit("/", 1)[-1]))
        if games:
            put_games_file(s3, bucket, session_id, games_file(games, 1))
        s3.put_object(Bucket=bucket, Key=f"{base}/session.json",
                      Body=json.dumps(session, indent=2).encode(), ContentType="application/json")

    print(f"\nDone! Session '{title}' is up as {session_id}.")
    print("It shows on the site within ~30 seconds (or press Refresh on the session list).")


if __name__ == "__main__":
    main()
