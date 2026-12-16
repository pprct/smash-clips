"""Fill in KOs, falls, self-destructs and damage for sessions that were uploaded before the
uploader read them, straight from the recordings in the bucket (nothing to download first).

    python dev/backfill_stats.py                      # every session with games, dry run
    python dev/backfill_stats.py 2026-12-03-2v2-test-22ed --save

Reads each game's results screen from the session's original recording (ffmpeg reads just
the seconds it needs over a temporary link) and prints what it found. Sessions cut into
pieces have no original: then the seconds after each game are copied out of its piece and the
"between" piece after it (kept 30 days) into a temporary file, which needs ffmpeg locally.
Games whose players all have every number are skipped unless --all is given. With --save it writes
games.json like a site edit does (a new version, the old one kept in games-history/), and
only adds numbers: players, characters, winners and any numbers already there are left as
they are. If someone saves the session on the site meanwhile, that session is skipped.
Reads the storage keys from uploader/uploader.env, like the uploader.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "uploader"))
from upload import games_file, load_env_file, need, put_games_file, site_roster  # noqa: E402


AFTER = 40  # seconds after a game's end that can hold its results screen


def after_game(pieces, end, link, tmp):
    """The recording from 1 s before `end` to AFTER s after it as one local file (time 1.0 is
    the game's end), cut from whichever pieces hold it, or None if none of them are left."""
    parts = []
    for i, p in enumerate(pieces):
        a, b = max(end - 1, p["start"]), min(end + AFTER, p["end"])
        if b - a < 0.05:
            continue
        part = tmp / f"{i}.mp4"
        done = subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-ss", f"{a - p['start']:.3f}", "-i", link(p["key"]),
                               "-t", f"{b - a:.3f}", "-vf", "scale=1280:720", "-an", "-c:v", "libx264", "-crf", "16",
                               "-preset", "veryfast", str(part)])
        if done.returncode == 0:
            parts.append(part)
        elif parts:
            break  # a missing piece in the middle: keep what's before it
    if not parts:
        return None
    (tmp / "list.txt").write_text("".join(f"file '{x.name}'\n" for x in parts))
    out = tmp / "after.mp4"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(tmp / "list.txt"),
                    "-c", "copy", str(out)], check=True)
    return out


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("sessions", nargs="*", help="session ids (default: every session with games)")
    p.add_argument("--save", action="store_true", help="write the numbers to games.json (default: only print)")
    p.add_argument("--all", action="store_true", help="also re-read games that already have every number")
    p.add_argument("--env", type=Path, default=ROOT / "uploader" / "uploader.env")
    args = p.parse_args()
    load_env_file(args.env)

    import boto3
    from botocore.config import Config
    import read_games
    s3 = boto3.client("s3", endpoint_url=need("S3_ENDPOINT"), region_name=os.environ.get("S3_REGION", "auto"),
                      aws_access_key_id=need("S3_ACCESS_KEY"), aws_secret_access_key=need("S3_SECRET_KEY"),
                      config=Config(signature_version="s3v4", s3={"addressing_style": "path"}))
    bucket = need("S3_BUCKET")
    roster = site_roster(args)
    chars = read_games.Characters(read_games.site_games().CHARACTERS)

    def get_json(key):
        try:
            return json.loads(s3.get_object(Bucket=bucket, Key=key)["Body"].read())
        except s3.exceptions.NoSuchKey:
            return None

    ids = args.sessions
    if not ids:
        pages = s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix="sessions/", Delimiter="/")
        ids = [c["Prefix"].split("/")[1] for page in pages for c in page.get("CommonPrefixes", [])]

    for sid in ids:
        session, saved = get_json(f"sessions/{sid}/session.json"), get_json(f"sessions/{sid}/games.json")
        original = ((session or {}).get("original") or {}).get("game")
        if not original:  # newer layout: originals are cut into pieces, but older ones may remain
            found = s3.list_objects_v2(Bucket=bucket, Prefix=f"sessions/{sid}/original/game.").get("Contents", [])
            original = found[0]["Key"] if found else None
        pieces = (session or {}).get("pieces") or []
        if not saved or not saved.get("games") or not (original or pieces):
            print(f"{sid}: no saved games or no recording, skipped.")
            continue
        link = lambda key: s3.generate_presigned_url("get_object", Params={"Bucket": bucket, "Key": key},
                                                     ExpiresIn=6 * 3600)
        url = link(original) if original else None
        games, filled = saved["games"], 0
        print(f"{sid}: {len(games)} game(s)")
        for i, g in enumerate(games, start=1):
            players = g.get("players") or []
            n = len(players)
            if not args.all and all(p.get(f) not in (None, "") for p in players for f in read_games.STAT_FIELDS):
                continue
            stats = None
            if g.get("end") is not None and n and url:
                stats = read_games.read_stats(url, g["end"], n, chars)
            elif g.get("end") is not None and n:
                with tempfile.TemporaryDirectory() as tmp:
                    clip = after_game(pieces, g["end"], link, Path(tmp))
                    stats = read_games.read_stats(str(clip), 1.0, n, chars) if clip else None
            if read_games.fill_stats(g, stats, roster):
                filled += 1
            print(f"  Game {i}: {read_games.describe(g) if stats else 'no results screen'}", flush=True)
        if not args.save or not filled:
            print(f"  {filled} game(s) got numbers{'' if args.save else ' (dry run, nothing saved)'}.")
            continue
        latest = get_json(f"sessions/{sid}/games.json")
        if (latest or {}).get("version") != saved.get("version"):
            print("  Someone changed the games on the site meanwhile, so nothing was saved. Run it again.")
            continue
        put_games_file(s3, bucket, sid, games_file(games, saved.get("version", 0) + 1, saved.get("players", [])))
        print(f"  Saved: {filled} game(s) got numbers.")


if __name__ == "__main__":
    main()
