#!/usr/bin/env python3
"""Upload a Smash recording session to the clip site.

Runs on the PC that recorded the session. It:
  1. Reads the recordings' details with ffprobe (length, size, audio tracks, OBS chapter markers).
  2. Makes light previews for the browser with ffmpeg:
       - game preview: 720p H.264, all audio tracks mixed into one, a keyframe every
         second so scrubbing is smooth
       - webcam preview: small and silent, shown on top of the game in the viewer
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


def keep_tracks_only(src, dst, track_indexes):
    """Lossless copy of a recording with only these audio tracks (in this order): skipped
    tracks (e.g. mic, Discord) never leave this PC. Video, chapters and quality unchanged."""
    maps = ["-map", "0:v"] + [a for i in track_indexes for a in ("-map", f"0:a:{i}")]
    run_ffmpeg(["-i", str(src), *maps, "-map_chapters", "0", "-c", "copy", str(dst)],
               f"Leaving out the audio tracks the site doesn't use (lossless copy of {src.name})")


def bitrate_args(encoder, kbps):
    """Video encoder settings for a fixed bitrate (kbps), like OBS's CBR."""
    rate = ["-b:v", f"{kbps}k", "-maxrate", f"{kbps}k", "-bufsize", f"{2 * kbps}k"]
    if encoder == "libx264":
        return ["-c:v", "libx264", "-preset", "veryfast", *rate]
    if encoder == "h264_nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "cbr", *rate]
    if encoder == "h264_qsv":
        return ["-c:v", "h264_qsv", *rate]
    if encoder == "h264_amf":
        return ["-c:v", "h264_amf", "-rc", "cbr", *rate]
    sys.exit(f"Unknown encoder {encoder}")


def recode(src, dst, track_indexes, info, args):
    """Re-encode the video at --recode kbps (H.264, 8-bit, a keyframe every 2 s) into an MP4
    with only these audio tracks; AAC audio is copied as is."""
    maps = ["-map", "0:v:0"] + [a for i in track_indexes for a in ("-map", f"0:a:{i}")]
    aac = all(info["acodecs"][i] == "aac" for i in track_indexes)
    keyframes = str(max(1, round((info["fps"] or 60) * 2)))
    run_ffmpeg(["-i", str(src), *maps, "-map_chapters", "0", *bitrate_args(args.encoder, args.recode),
                "-pix_fmt", "yuv420p", "-g", keyframes,
                *(["-c:a", "copy"] if aac else ["-c:a", "aac", "-b:a", "192k"]),
                "-movflags", "+faststart", str(dst)],
               f"Re-encoding {src.name} at {args.recode} kbps (this takes a while)")


def replace_original(args):
    """--replace-original: re-upload an uploaded session's original recording with only the
    audio tracks the site uses, for sessions uploaded before the uploader left the others out."""
    load_env_file(args.env)
    import boto3
    from boto3.s3.transfer import TransferConfig
    s3 = boto3.client("s3", endpoint_url=need("S3_ENDPOINT"), region_name=os.environ.get("S3_REGION", "auto"),
                      aws_access_key_id=need("S3_ACCESS_KEY"), aws_secret_access_key=need("S3_SECRET_KEY"))
    bucket, sid = need("S3_BUCKET"), args.replace_original
    key = f"sessions/{sid}/session.json"
    try:
        session = json.loads(s3.get_object(Bucket=bucket, Key=key)["Body"].read())
    except s3.exceptions.NoSuchKey:
        sys.exit(f"No session {sid!r} on the site. Copy the id from the address bar (#/s/<id>).")
    local = probe(args.game)
    if abs(local["duration"] - float(session.get("duration") or 0)) > 2:
        sys.exit(f"{args.game.name} is {local['duration'] / 60:.1f} min but that session is "
                 f"{float(session.get('duration') or 0) / 60:.1f} min: is it the right recording?")
    tracks = session.get("audio_tracks") or {}
    if args.keep_tracks:  # e.g. "game": keep fewer tracks than the site uses now
        wanted = [t.strip() for t in args.keep_tracks.split(",") if t.strip()]
        unknown = [t for t in wanted if t not in tracks]
        if unknown:
            sys.exit(f"--keep-tracks: this session has no {', '.join(unknown)} track (it has: {', '.join(tracks) or 'none'}).")
        tracks = {name: i for name, i in tracks.items() if name in wanted}
    kept = sorted(tracks.values())
    stored = len((session.get("game") or {}).get("acodecs") or []) or local["audio_streams"]
    if not args.recode and (local["audio_streams"] <= len(kept) or stored <= len(kept)):  # (already done)
        print(f"{args.game.name} has only the audio tracks the site uses ({', '.join(tracks) or 'none'}). Nothing to do.")
        return
    old_key = session["original"]["game"]
    # Re-encoded originals are MP4s (browsers can play those: the site's HD player).
    original_key = str(Path(old_key).with_suffix(".mp4")).replace("\\", "/") if args.recode else old_key
    temp_root = args.temp_dir or args.game.parent
    with tempfile.TemporaryDirectory(prefix="smashclips-", dir=temp_root) as tmp:
        slim = Path(tmp) / f"game{Path(original_key).suffix}"
        if args.recode:
            recode(args.game, slim, kept, local, args)
            new = probe(slim)
            session["game"] = {**(session.get("game") or {}),
                               **{k: new[k] for k in ("width", "height", "fps", "vcodec", "pix_fmt", "acodecs")}}
            print(f"  {os.path.getsize(args.game) / 1e9:.1f} GB -> {os.path.getsize(slim) / 1e9:.1f} GB")
        else:
            keep_tracks_only(args.game, slim, kept)
        print(f"\nUploading (replaces the original, {local['audio_streams']} -> {len(kept)} audio tracks)…")
        s3.upload_file(str(slim), bucket, original_key,
                       ExtraArgs={"ContentType": CONTENT_TYPES.get(slim.suffix.lower(), "application/octet-stream")},
                       Config=TransferConfig(multipart_chunksize=64 * 1024 * 1024, max_concurrency=8),
                       Callback=Progress(slim, "original/" + Path(original_key).name))
    # The tracks are numbered from 0 again in the new file.
    session["audio_tracks"] = {name: kept.index(i) for name, i in tracks.items()}
    if not args.recode:
        session.setdefault("game", {})["acodecs"] = [local["acodecs"][i] for i in kept]
    session["original"]["game"] = original_key
    s3.put_object(Bucket=bucket, Key=key, Body=json.dumps(session, indent=2).encode(), ContentType="application/json")
    if original_key != old_key:  # the old .mkv: replaced by the .mp4 above
        s3.delete_object(Bucket=bucket, Key=old_key)
    print(f"\nDone! The original of '{session.get('title')}' now has only: {', '.join(tracks)}"
          + (f", re-encoded at {args.recode} kbps." if args.recode else "."))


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
    """Everyone who's ever played (the site's roster.json) and the on-screen spellings people
    confirmed for them, so names read off the screen are matched to the site's own spelling:
    {spelling: name}. Empty if storage can't be reached."""
    load_env_file(args.env)
    env = os.environ
    if not all(env.get(k) for k in ("S3_ENDPOINT", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_BUCKET")):
        return {}
    try:
        import boto3
        import read_games
        s3 = boto3.client("s3", endpoint_url=env["S3_ENDPOINT"], region_name=env.get("S3_REGION", "auto"),
                          aws_access_key_id=env["S3_ACCESS_KEY"], aws_secret_access_key=env["S3_SECRET_KEY"])
        roster = json.loads(s3.get_object(Bucket=env["S3_BUCKET"], Key="roster.json")["Body"].read())
        return read_games.roster_spellings(roster)
    except Exception:  # no roster yet, or no connection: every name is left for "Who's this?"
        return {}


def read_players(path, games, roster, duration):
    """Fill in the games' players, characters, mode and winner by reading the screen
    (read_games.py). `games` are dicts as in games.json and are filled in place. Returns how
    many games got something. Like find_games, it never stops the upload: if it can't run, it
    says why in one line and carries on without."""
    if not games:
        return 0
    try:
        import read_games
        import rapidocr_onnxruntime  # noqa: F401  (checked here, for the one-line message below)
    except ImportError as e:
        print(f"\n  Skipping players and characters: {e.name} isn't installed (pip install -r requirements.txt).")
        return 0
    print("\n== Reading players, characters and winners off the screen ==")

    def progress(done, total):
        print(f"\r  {done} of {total} game(s) read", end="", flush=True)

    try:
        readings = read_games.read_all(path, games, on_progress=progress)
        filled = read_games.fill_games(games, readings, roster, duration)
    except Exception as e:  # a bonus, like game detection; never block an upload over it
        print(f"\n  Reading players and characters failed ({e}); uploading without them.")
        return 0
    print()
    print(f"  Filled in {filled} of {len(games)} game(s); anything it couldn't read is left empty:")
    for i, g in enumerate(games, start=1):
        print(f"    Game {i}: {read_games.describe(g)}")
    return filled


def games_file(games, version, players=()):
    """games.json as the site writes it (server/app/main.py, save_games)."""
    import read_games
    gm = read_games.site_games()
    names = gm.clean_session_players([*players, *(p["name"] for g in games for p in g["players"])])
    return {"version": version, "games": games, "players": names,
            "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}


def put_games_file(s3, bucket, sid, data):
    """Saved like the site saves an edit: games.json plus a copy in games-history/."""
    body = json.dumps(data, indent=2).encode()
    for key in (f"sessions/{sid}/games.json", f"sessions/{sid}/games-history/{data['version']}.json"):
        s3.put_object(Bucket=bucket, Key=key, Body=body, ContentType="application/json")


def fill_existing_games(args, s3, bucket, session):
    """--redetect: fill in players, characters and winners for an uploaded session's games,
    leaving everything people already entered as it is. The games are the ones the site
    shows: its saved list if anyone edited it, else the games just found."""
    import read_games
    sid, games_key = session["id"], f"sessions/{session['id']}/games.json"

    def saved():
        try:
            return json.loads(s3.get_object(Bucket=bucket, Key=games_key)["Body"].read())
        except s3.exceptions.NoSuchKey:
            return None

    current = saved()
    games = current["games"] if current else read_games.site_games().from_markers(session["markers"])
    if not read_players(args.game, games, site_roster(args), session.get("duration")):
        return
    # Someone may have saved on the site while we were reading: then don't overwrite.
    latest = saved()
    if (latest or {}).get("version", 0) != (current or {}).get("version", 0):
        print("  Someone changed the games on the site meanwhile, so nothing was filled in. Run it again.")
        return
    version = (current or {}).get("version", 0) + 1
    put_games_file(s3, bucket, sid, games_file(games, version, (current or {}).get("players", [])))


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
        session.setdefault("id", args.redetect)
        fill_existing_games(args, s3, bucket, session)
    print(f"\nDone! Session '{session.get('title')}' now has {games} game(s). Refresh its page on the site.")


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
                   help="Don't fill in each game's players, characters and winner by reading the screen")
    p.add_argument("--keep-all-tracks", action="store_true",
                   help="Upload the original with every audio track, including ones --tracks skips "
                        "(by default only the tracks the site uses are uploaded)")
    p.add_argument("--replace-original", metavar="SESSION_ID",
                   help="Don't upload a new session: re-upload this session's original from --game with only "
                        "the audio tracks the site uses (for sessions uploaded before that was the default)")
    p.add_argument("--keep-tracks", metavar="NAMES",
                   help="With --replace-original: keep only these of the session's tracks (e.g. game); "
                        "the others are no longer offered on the site either")
    p.add_argument("--recode", type=int, metavar="KBPS",
                   help="With --replace-original: also re-encode the video at this bitrate (e.g. 10000), "
                        "to make a big recording smaller; uses --encoder")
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
    if args.replace_original:
        return replace_original(args)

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
        if game["audio_streams"] > len(audio_tracks) and not args.keep_all_tracks:
            print(f"  only those {len(audio_tracks)} of {game['audio_streams']} audio track(s) will be uploaded")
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
        # Only the audio tracks the site uses go up: tracks --tracks skips (mic, Discord…)
        # stay on this PC, even in the original. Lossless; the tracks are renumbered from 0.
        kept = sorted(audio_tracks.values())
        if game["audio_streams"] > len(kept) and not args.keep_all_tracks:
            slim = tmp / f"game-tracks{Path(game_key).suffix}"
            keep_tracks_only(args.game, slim, kept)
            args.game = slim
            audio_tracks = {name: kept.index(i) for name, i in audio_tracks.items()}
            game["acodecs"] = [game["acodecs"][i] for i in kept]
            game["audio_streams"] = len(kept)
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

        # Players, characters and winners of the games found, read off the preview's picture
        # (720p, quick to read). Saved as the session's games.json, the file the Games tab saves.
        games = None
        if not args.no_read_players and any(m["kind"] in ("game_start", "game_end") for m in markers):
            import read_games
            games = read_games.site_games().from_markers(markers)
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
