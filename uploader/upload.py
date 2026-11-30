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
  python upload.py --game "D:\\OBS\\2026-11-28 20-01-12.mkv" --webcam "D:\\OBS\\2026-11-28 20-01-12_cam.mkv" --title "Friday netplay"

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
CONTENT_TYPES = {".mp4": "video/mp4", ".mkv": "video/x-matroska", ".mov": "video/quicktime"}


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
    markers = [
        {"time": round(float(c["start_time"]), 3), "label": (c.get("tags") or {}).get("title") or f"Marker {i + 1}"}
        for i, c in enumerate(info.get("chapters", []))
    ]
    return {"width": video["width"], "height": video["height"], "fps": fps,
            "duration": round(duration, 3), "audio_streams": len(audio), "markers": markers}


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
    p.add_argument("--webcam", type=Path, help="Webcam recording from the Source Record plugin")
    p.add_argument("--title", help='Session name shown on the site (default: "Session <today\'s date>")')
    p.add_argument("--date", help="Recording date/time, e.g. 2026-11-28T20:00 (default: file's modified time)")
    p.add_argument("--webcam-offset", type=float, default=0.0,
                   help="Seconds the webcam recording started AFTER the game recording (negative if before). Default 0.")
    p.add_argument("--tracks", default="game,mic,discord",
                   help="What each audio track is, in order. Default: game,mic,discord")
    p.add_argument("--encoder", default="libx264", choices=["libx264", "h264_nvenc", "h264_qsv", "h264_amf"],
                   help="Preview encoder. Use h264_nvenc on NVIDIA GPUs for much faster previews.")
    p.add_argument("--preview-height", type=int, default=720)
    p.add_argument("--webcam-preview-height", type=int, default=360)
    p.add_argument("--preview-fps", type=int, default=30)
    p.add_argument("--env", type=Path, default=here / "uploader.env", help="Settings file (default: uploader.env)")
    p.add_argument("--check", action="store_true", help="Only read the files and report what was found (fast)")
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
    if args.webcam and not args.webcam.exists():
        sys.exit(f"Not found: {args.webcam}")

    track_names = [t.strip() for t in args.tracks.split(",") if t.strip()]
    for t in track_names:
        if t not in AUDIO_NAMES + ("skip",):
            sys.exit(f"--tracks: unknown name '{t}'. Use {', '.join(AUDIO_NAMES)} (or 'skip').")

    print("Reading recordings…")
    game = probe(args.game)
    cam = probe(args.webcam) if args.webcam else None
    print(f"  game:   {game['width']}x{game['height']} @ {game['fps']}fps, {game['duration'] / 60:.1f} min, "
          f"{game['audio_streams']} audio track(s), {len(game['markers'])} marker(s)")
    if cam:
        print(f"  webcam: {cam['width']}x{cam['height']} @ {cam['fps']}fps, {cam['duration'] / 60:.1f} min")
    if game["audio_streams"] < len(track_names):
        print(f"  Note: only {game['audio_streams']} audio track(s) found; expected {len(track_names)}. "
              "Check OBS > Output > Recording > Audio Track.")
    audio_tracks = {name: i for i, name in enumerate(track_names[:game["audio_streams"]]) if name != "skip"}
    if cam and abs(cam["duration"] - game["duration"]) > 10:
        print(f"  Note: the webcam recording is {abs(cam['duration'] - game['duration']):.0f}s "
              f"{'longer' if cam['duration'] > game['duration'] else 'shorter'} than the game recording. "
              "Is it the matching file?")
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
    cam_key = f"{base}/original/webcam{args.webcam.suffix.lower()}" if args.webcam else None

    source_files = {"game": args.game.name, "webcam": args.webcam.name if args.webcam else None}
    temp_root = args.temp_dir or args.game.parent  # next to the recordings: big remuxes need room
    with tempfile.TemporaryDirectory(prefix="smashclips-", dir=temp_root) as tmp:
        tmp = Path(tmp)
        # Fragmented MP4s are rewritten (losslessly) into normal MP4s before uploading.
        if is_fragmented_mp4(args.game):
            fixed = tmp / "game-remux.mp4"
            remux_to_plain_mp4(args.game, fixed)
            args.game, game_key = fixed, f"{base}/original/game.mp4"
        if args.webcam and is_fragmented_mp4(args.webcam):
            fixed = tmp / "webcam-remux.mp4"
            remux_to_plain_mp4(args.webcam, fixed)
            args.webcam, cam_key = fixed, f"{base}/original/webcam.mp4"
        game_prev = tmp / "game.mp4"
        cam_prev = tmp / "webcam.mp4"
        make_game_preview(args.game, game_prev, sorted(audio_tracks.values()), args)
        if args.webcam:
            make_webcam_preview(args.webcam, cam_prev, args)
        if args.keep_previews:
            args.keep_previews.mkdir(parents=True, exist_ok=True)
            shutil.copy(game_prev, args.keep_previews / f"{session_id}-game.mp4")
            if args.webcam:
                shutil.copy(cam_prev, args.keep_previews / f"{session_id}-webcam.mp4")

        session = {
            "id": session_id,
            "title": title,
            "recorded_at": recorded.isoformat(timespec="seconds"),
            "uploaded_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "duration": game["duration"],
            "game": {k: game[k] for k in ("width", "height", "fps")},
            "webcam": {k: cam[k] for k in ("width", "height", "fps")} if cam else None,
            "webcam_offset": args.webcam_offset,
            "audio_tracks": audio_tracks,
            "markers": game["markers"],
            "original": {"game": game_key, "webcam": cam_key},
            "preview": {"game": f"{base}/preview/game.mp4", "webcam": f"{base}/preview/webcam.mp4" if cam else None},
            "source_files": source_files,
        }

        uploads = [(args.game, game_key), (game_prev, session["preview"]["game"])]
        if args.webcam:
            uploads += [(args.webcam, cam_key), (cam_prev, session["preview"]["webcam"])]

        if args.dry_run:
            print("\nDry run. Would upload:")
            for path, key in uploads:
                print(f"  {path} -> {key} ({os.path.getsize(path) / 1e9:.2f} GB)")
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
                           Config=transfer, Callback=Progress(path, key.rsplit("/", 2)[-2] + "/" + path.name))
        s3.put_object(Bucket=bucket, Key=f"{base}/session.json",
                      Body=json.dumps(session, indent=2).encode(), ContentType="application/json")

    print(f"\nDone! Session '{title}' is up as {session_id}.")
    print("It shows on the site within ~30 seconds (or press Refresh on the session list).")


if __name__ == "__main__":
    main()
