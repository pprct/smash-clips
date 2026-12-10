"""Mark Random picks in sessions that were uploaded before the uploader read them.

For each game, reads the last character select / "Ready to Fight" screen before it (see
read_games.read_ready) and marks the players who picked Random ("random": true; their
character stays what Random gave them). Only adds the mark: nothing people entered is
changed, and a player whose row already says either way is left alone.

    python dev/backfill_random.py                       # every session, dry run
    python dev/backfill_random.py 2026-12-03-session-dec-3-2026-46a6
    python dev/backfill_random.py --save                # write what the dry run showed

Dry run by default: it prints what it would mark. --save writes games.json the way the site
does (new version + a copy in games-history/), and skips a session that someone changed on
the site while it was reading. Reads the footage straight from storage (the original, or the
per-game pieces around each game's start), with the keys in uploader/uploader.env.
"""
import argparse
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "uploader"))
import read_games  # noqa: E402
from upload import load_env_file  # noqa: E402

LINK_SECONDS = 6 * 3600


def client():
    import boto3
    env = os.environ
    missing = [k for k in ("S3_ENDPOINT", "S3_ACCESS_KEY", "S3_SECRET_KEY", "S3_BUCKET") if not env.get(k)]
    if missing:
        sys.exit(f"Missing settings: {', '.join(missing)} (uploader/uploader.env)")
    return boto3.client("s3", endpoint_url=env["S3_ENDPOINT"], region_name=env.get("S3_REGION", "auto"),
                        aws_access_key_id=env["S3_ACCESS_KEY"], aws_secret_access_key=env["S3_SECRET_KEY"])


def get_json(s3, bucket, key):
    try:
        return json.loads(s3.get_object(Bucket=bucket, Key=key)["Body"].read())
    except s3.exceptions.NoSuchKey:
        return None


def session_ids(s3, bucket):
    out, token = [], None
    while True:
        kw = {"Bucket": bucket, "Prefix": "sessions/", "Delimiter": "/", **({"ContinuationToken": token} if token else {})}
        r = s3.list_objects_v2(**kw)
        out += [p["Prefix"].split("/")[1] for p in r.get("CommonPrefixes", [])]
        if not r.get("IsTruncated"):
            return out
        token = r["NextContinuationToken"]


class Footage:
    """Where to read a session's video around a time: the original, or the pieces it was cut
    into (joined with ffmpeg's concat list, so times stay the session's)."""

    def __init__(self, s3, bucket, session, tmp):
        self.s3, self.bucket, self.tmp = s3, bucket, tmp
        self.original = (session.get("original") or {}).get("game")
        self.pieces = sorted(session.get("pieces") or [], key=lambda p: p["start"])

    def link(self, key):
        return self.s3.generate_presigned_url("get_object", Params={"Bucket": self.bucket, "Key": key},
                                              ExpiresIn=LINK_SECONDS)

    def around(self, start):
        """(path, offset): read time t of the session at t - offset in path; or (None, 0)."""
        if self.original:
            return self.link(self.original), 0.0
        lo = start - read_games.READY_LOOKBACK - 1
        near = [p for p in self.pieces if p["end"] > lo and p["start"] < start + 1]
        if not near:
            return None, 0.0
        lines = ["ffconcat version 1.0"]
        for p in near:
            lines += [f"file '{self.link(p['key'])}'", f"duration {p['end'] - p['start']:.3f}"]
        path = Path(self.tmp) / f"around-{start:.0f}.ffconcat"
        path.write_text("\n".join(lines) + "\n")
        return str(path), near[0]["start"]


def mark_game(game, ready, roster):
    """Add "random": true to the game's players who picked Random. Returns their names/rows."""
    if not ready:
        return []
    # Pair the screen's nicknames with the people in the game (by the names they're saved as).
    for r in ready:
        if r.get("read"):
            r["read"] = read_games.match_name(r["read"], roster) or r["read"]
    rows = [{"read": p.get("name") or p.get("read") or ""} for p in game["players"]]
    picked = read_games.random_picks(ready, rows) or set()
    marked = []
    for k in sorted(picked):
        p = game["players"][k]
        if "random" in p or not p.get("character"):
            continue
        p["random"] = True
        marked.append(f"{p.get('name') or '?'} (got {p['character']})")
    return marked


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("sessions", nargs="*", help="session ids (default: every session with saved games)")
    p.add_argument("--save", action="store_true", help="write the marks (default: only show them)")
    p.add_argument("--env", type=Path, default=ROOT / "uploader" / "uploader.env")
    args = p.parse_args()
    load_env_file(args.env)
    s3, bucket = client(), os.environ["S3_BUCKET"]
    concat_args = ["-f", "concat", "-safe", "0", "-protocol_whitelist", "file,http,https,tcp,tls,crypto"]
    roster = read_games.roster_spellings(get_json(s3, bucket, "roster.json"))
    chars = read_games.Characters(read_games.site_games().CHARACTERS)
    gm = read_games.site_games()
    total = 0
    for sid in args.sessions or session_ids(s3, bucket):
        session = get_json(s3, bucket, f"sessions/{sid}/session.json")
        data = get_json(s3, bucket, f"sessions/{sid}/games.json")
        if not session or not data or not data.get("games"):
            continue
        print(f"\n{session.get('title') or sid} ({sid})", flush=True)
        changed = 0
        with tempfile.TemporaryDirectory() as tmp:
            footage = Footage(s3, bucket, session, tmp)
            for number, g in enumerate(data["games"], start=1):
                if g.get("start") is None or not g.get("players"):
                    continue
                path, offset = footage.around(g["start"])
                if not path:
                    print(f"  Game {number}: no footage left before it")
                    continue
                read_games.FFMPEG_INPUT = concat_args if path.endswith(".ffconcat") else []
                try:
                    ready = read_games.read_ready(path, g["start"] - offset, chars)
                except Exception as e:  # one unreadable game shouldn't stop the rest
                    print(f"  Game {number}: couldn't read ({e})")
                    continue
                marked = mark_game(g, ready, roster)
                if marked:
                    changed += 1
                    print(f"  Game {number}: Random: {', '.join(marked)}", flush=True)
                elif ready is None:
                    print(f"  Game {number}: no select screen found", flush=True)
        total += changed
        if not changed:
            print("  No Random picks to add.")
            continue
        if not args.save:
            continue
        latest = get_json(s3, bucket, f"sessions/{sid}/games.json")
        if (latest or {}).get("version") != data.get("version"):
            print("  Someone changed this session's games on the site meanwhile; skipped. Run it again.")
            continue
        for number, g in enumerate(data["games"], start=1):  # the site's own checks
            gm.clean(g, session.get("duration"), number)
        data["version"] = (data.get("version") or 0) + 1
        data["updated_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        body = json.dumps(data, indent=2).encode()
        for key in (f"sessions/{sid}/games.json", f"sessions/{sid}/games-history/{data['version']}.json"):
            s3.put_object(Bucket=bucket, Key=key, Body=body, ContentType="application/json")
        print(f"  Saved ({changed} game(s)).")
    print(f"\n{total} game(s) with Random picks{'' if args.save else ' (dry run: nothing saved; add --save)'}.")


if __name__ == "__main__":
    main()
