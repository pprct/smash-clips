#!/usr/bin/env python3
"""Run the whole site on your own computer, for trying out changes.

No real storage or keys needed: this starts a fake S3 storage server (moto) in memory,
makes a short test recording with ffmpeg, uploads it with the real uploader, and starts
the site with auto-reload (save a file in server/app and refresh the browser).

    pip install -r dev/requirements.txt
    python dev/run_local.py

Then open http://localhost:8000
    site password:  test
    admin page:     http://localhost:8000/admin   (password: admin)

Everything is in memory: stopping it (Ctrl+C) forgets sessions and clips. Test
recordings are kept in dev/.work so the next start is quicker.
"""
import logging
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / "dev" / ".work"
S3_PORT = 5555
SITE_PORT = 8000
BUCKET = "smash-clips"
FAKE_S3 = {
    "S3_ENDPOINT": f"http://127.0.0.1:{S3_PORT}",
    "S3_REGION": "us-east-1",
    "S3_BUCKET": BUCKET,
    "S3_ACCESS_KEY": "test",
    "S3_SECRET_KEY": "test",
}


def make_test_recordings():
    """2-minute 'game' recording (3 audio tracks: 440/660/880 Hz tones for game/mic/discord,
    two chapter markers) and two webcam files, like OBS + Source Record would make."""
    game = WORK / "2026-01-01 20-00-00.mp4"  # MP4 like current OBS recordings: the player can play it in HD
    cams = [WORK / "2026-01-01 20-00-00 webcam Sam.mkv", WORK / "2026-01-01 20-00-01 webcam Mark.mkv"]
    if game.exists() and all(c.exists() for c in cams):
        return game, cams
    print("Making test recordings (first run only)…")
    chapters = WORK / "chapters.txt"
    chapters.write_text(";FFMETADATA1\n"
                        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=60000\ntitle=Game 1\n"
                        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=60000\nEND=120000\ntitle=Game 2\n")
    ff = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
    subprocess.run(ff + [
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=60",
        "-f", "lavfi", "-i", "sine=440", "-f", "lavfi", "-i", "sine=660", "-f", "lavfi", "-i", "sine=880",
        "-i", str(chapters),
        "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:a", "-map_chapters", "4",
        "-t", "120", "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-c:a", "aac", str(game),
    ], check=True)
    for cam, source in zip(cams, ("smptebars=size=640x360:rate=30", "mandelbrot=size=640x480:rate=30")):
        subprocess.run(ff + [
            "-f", "lavfi", "-i", source,
            "-t", "120", "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", str(cam),
        ], check=True)
    return game, cams


def main():
    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            sys.exit(f"{tool} not found. Install ffmpeg first (see CONTRIBUTING.md).")
    try:
        import boto3
        import uvicorn
        from moto.server import ThreadedMotoServer
    except ImportError as e:
        sys.exit(f"Missing package ({e.name}). Run:  pip install -r dev/requirements.txt")

    WORK.mkdir(parents=True, exist_ok=True)

    # 1. Fake storage
    logging.getLogger("werkzeug").setLevel(logging.ERROR)  # hide the fake storage's request log
    s3_server = ThreadedMotoServer(ip_address="127.0.0.1", port=S3_PORT, verbose=False)
    s3_server.start()
    boto3.client("s3", endpoint_url=FAKE_S3["S3_ENDPOINT"], region_name=FAKE_S3["S3_REGION"],
                 aws_access_key_id="test", aws_secret_access_key="test").create_bucket(Bucket=BUCKET)

    # 2. A test session, uploaded with the real uploader
    game, cams = make_test_recordings()
    env_file = WORK / "uploader.env"
    env_file.write_text("".join(f"{k}={v}\n" for k, v in FAKE_S3.items()))
    print("Uploading the test session…")
    cam_args = [a for c in cams for a in ("--webcam", str(c))]
    up = subprocess.run([sys.executable, str(ROOT / "uploader" / "upload.py"), "--game", str(game), *cam_args,
                         "--title", "Test session", "--env", str(env_file), "--temp-dir", str(WORK)],
                        capture_output=True, text=True)
    if up.returncode != 0:
        s3_server.stop()
        sys.exit(f"The uploader failed:\n{up.stdout}\n{up.stderr}")

    # 3. The site, with auto-reload
    os.environ.update(FAKE_S3, SITE_PASSWORD="test", ADMIN_PASSWORD="admin", SECRET_KEY="local-dev",
                      COOKIE_SECURE="false", WORK_DIR=str(WORK / "clips"))
    print(f"\nSite: http://localhost:{SITE_PORT}   password: test   admin password: admin")
    print("Edit files in server/app, then refresh the browser. Ctrl+C to stop.\n")
    try:
        uvicorn.run("app.main:app", host="127.0.0.1", port=SITE_PORT, app_dir=str(ROOT / "server"),
                    reload=True, reload_dirs=[str(ROOT / "server" / "app")], log_level="warning")
    finally:
        s3_server.stop()


if __name__ == "__main__":
    main()
