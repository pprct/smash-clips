"""Which uploaded sessions' original recordings still carry audio tracks you don't want on
the site (mic, Discord), and the command that fixes each one.

    python dev/audio_tracks_report.py
    python dev/audio_tracks_report.py --game-only      # game audio only, for every session
    python dev/audio_tracks_report.py --folder "D:\\OBS"  # where the recordings are

The uploaded original used to keep every track OBS recorded, even ones the uploader was told
to skip. Each command it prints re-uploads that session's original from the recording on
this PC with only the tracks the site uses (with --game-only: only game audio). Run them
from the uploader folder. Reads the storage keys from uploader/uploader.env.
"""
import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "uploader"))
from upload import load_env_file  # noqa: E402


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--game-only", action="store_true", help="aim for game audio only in every session")
    p.add_argument("--folder", default=str(ROOT.parent),
                   help="folder with the OBS recordings (default: the folder above smash-clips)")
    p.add_argument("--env", type=Path, default=ROOT / "uploader" / "uploader.env")
    args = p.parse_args()
    load_env_file(args.env)
    env = os.environ
    import boto3
    s3 = boto3.client("s3", endpoint_url=env["S3_ENDPOINT"], region_name=env.get("S3_REGION", "auto"),
                      aws_access_key_id=env["S3_ACCESS_KEY"], aws_secret_access_key=env["S3_SECRET_KEY"])
    bucket = env["S3_BUCKET"]
    ids = []
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix="sessions/", Delimiter="/"):
        ids += [c["Prefix"].split("/")[1] for c in page.get("CommonPrefixes", [])]
    todo = []
    for sid in sorted(ids):
        try:
            s = json.loads(s3.get_object(Bucket=bucket, Key=f"sessions/{sid}/session.json")["Body"].read())
        except s3.exceptions.NoSuchKey:
            continue
        used = s.get("audio_tracks") or {}
        stored = len((s.get("game") or {}).get("acodecs") or [])
        want = {k: v for k, v in used.items() if k == "game"} if args.game_only else used
        source = (s.get("source_files") or {}).get("game") or "?"
        if not stored:
            state = "unknown (old upload: run the command to check; it does nothing if there's nothing to remove)"
        elif stored > len(want):
            state = f"{stored} tracks stored, site uses {', '.join(used) or 'none'}"
        else:
            state = "OK"
        print(f"{s.get('title') or sid}  ({sid})\n  recording: {source}\n  audio: {state}")
        if state != "OK":
            todo.append((sid, source, args.game_only and set(used) != {"game"}))
    if not todo:
        print("\nNothing to do: every original has only the tracks the site uses.")
        return
    print(f"\n{len(todo)} to fix. From the uploader folder, run:\n")
    for sid, source, narrow in todo:
        game = str(Path(args.folder) / source) if source != "?" else "<the recording>"
        print(f'python upload.py --game "{game}" --replace-original {sid}' + (" --keep-tracks game" if narrow else ""))


if __name__ == "__main__":
    main()
