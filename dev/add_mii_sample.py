#!/usr/bin/env python3
"""Add a sample picture of a Mii fighter, so the uploader can tell Mii Brawler, Swordfighter
and Gunner apart on the versus screen (where a Mii shows its own name, not the fighter's).

Give it a versus-screen screenshot, or a recording and the time the versus screen is up:

    python dev/add_mii_sample.py screenshot.png --players 2 --panel 1 --fighter "Mii Gunner"
    python dev/add_mii_sample.py game.mkv --at 1234.5 --players 4 --panel 3 --fighter "Mii Swordfighter"

--panel counts from the left (P1 is usually 1). The picture must be the whole screen. The
sample is saved in uploader/mii_samples/<fighter>/; check it looks like the Mii (head at the
top), then commit it.
"""
import argparse
import sys
from pathlib import Path

import cv2

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "uploader"))
import read_games  # noqa: E402

MIIS = ("Mii Brawler", "Mii Swordfighter", "Mii Gunner")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("source", help="a screenshot (.png/.jpg) or a recording")
    ap.add_argument("--at", type=float, help="for a recording: seconds in, while the versus screen is up")
    ap.add_argument("--players", type=int, required=True, choices=(2, 3, 4))
    ap.add_argument("--panel", type=int, required=True, help="which panel, from the left (1 = leftmost)")
    ap.add_argument("--fighter", required=True, choices=MIIS)
    args = ap.parse_args()
    if not 1 <= args.panel <= args.players:
        sys.exit("--panel must be between 1 and --players.")

    if args.at is None:
        img = cv2.imread(args.source)
        if img is None:
            sys.exit(f"Couldn't read {args.source} as a picture (for a recording, add --at SECONDS).")
        img = cv2.resize(img, (read_games.W, read_games.H), interpolation=cv2.INTER_AREA)
    else:
        img = next(read_games.frames(args.source, args.at, 0.5, 2), (None, None))[1]
        if img is None:
            sys.exit(f"Couldn't read a frame at {args.at} s.")
    lo, hi = read_games.panel_bounds(args.players, args.panel - 1)
    sample = read_games.mii_sample(img[:, lo:hi])
    if sample is None:
        sys.exit("No Mii head (the black silhouette) found in that panel. Check --players and --panel.")
    folder = read_games.MII_SAMPLES / args.fighter
    folder.mkdir(parents=True, exist_ok=True)
    out = folder / f"{Path(args.source).stem}{'-' + str(args.at) if args.at is not None else ''}-p{args.panel}.png"
    cv2.imwrite(str(out), sample)
    print(f"Saved {out.relative_to(ROOT)}")
    read_games._mii = None
    print(f"That panel now reads as: {read_games.which_mii(img[:, lo:hi]) or 'not sure'}")


if __name__ == "__main__":
    main()
