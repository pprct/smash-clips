"""Make temporary read-only links to one uploaded session's files, to hand to someone (or
Claude) who should look at the footage without getting the storage keys.

    python dev/share_session.py 2026-11-30-11-30-16-3s-5a9b
    python dev/share_session.py 2026-11-30-11-30-16-3s-5a9b --days 2

Prints one link per file: the session's session.json and games.json, the game preview and
the full-quality original. Anyone with a link can download that one file until it expires
(7 days at most); nothing else in the bucket is reachable through it. Reads the storage
keys from uploader/uploader.env, like the uploader.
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
    p.add_argument("session", help="the session id (in the site's address: #/s/<id>)")
    p.add_argument("--days", type=float, default=7, help="how long the links work (at most 7)")
    p.add_argument("--env", type=Path, default=ROOT / "uploader" / "uploader.env")
    args = p.parse_args()
    load_env_file(args.env)
    env = os.environ
    missing = [k for k in ("S3_ENDPOINT", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_BUCKET") if not env.get(k)]
    if missing:
        sys.exit(f"Missing in {args.env}: {', '.join(missing)}")

    import boto3
    from botocore.config import Config
    # Path-style links (https://<region>.digitaloceanspaces.com/<bucket>/...), one host for all.
    s3 = boto3.client("s3", endpoint_url=env["S3_ENDPOINT"], region_name=env.get("S3_REGION", "auto"),
                      aws_access_key_id=env["S3_ACCESS_KEY"], aws_secret_access_key=env["S3_SECRET_KEY"],
                      config=Config(signature_version="s3v4", s3={"addressing_style": "path"}))
    bucket, base = env["S3_BUCKET"], f"sessions/{args.session}"
    try:
        session = json.loads(s3.get_object(Bucket=bucket, Key=f"{base}/session.json")["Body"].read())
    except s3.exceptions.NoSuchKey:
        sys.exit(f"No session '{args.session}' in the bucket.")

    keys = {"session.json": f"{base}/session.json", "games.json": f"{base}/games.json",
            "game preview": (session.get("preview") or {}).get("game"),
            "game original": (session.get("original") or {}).get("game")}
    seconds = int(min(args.days, 7) * 86400)
    print(f"Links for '{session.get('title') or args.session}', valid for {seconds / 86400:g} day(s):\n")
    for label, key in keys.items():
        if not key:
            continue
        try:
            size = s3.head_object(Bucket=bucket, Key=key)["ContentLength"]
        except Exception:
            continue  # e.g. no games.json because nobody edited the games yet
        url = s3.generate_presigned_url("get_object", Params={"Bucket": bucket, "Key": key}, ExpiresIn=seconds)
        print(f"{label} ({size / 1e6:,.0f} MB):\n{url}\n")


if __name__ == "__main__":
    main()
