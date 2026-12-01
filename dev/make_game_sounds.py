#!/usr/bin/env python3
"""Build uploader/game_sounds.npz: the reference sounds used to find games automatically.

Give it a recording (or just its game audio) and roughly where the countdown and the
"GAME!" call happen in at least two games. It lines the occurrences up exactly, averages
them, and keeps only the moments that are the same in every game (the countdown/announcer,
not the stage music), then saves that with the detection settings.

The more games the better: averaging many games (different characters, stages, music)
keeps only what's the same every time. The shipped reference used 32 games from two
sessions; to add games, run  python uploader/detect_games.py <recording>  on a session,
take the window positions (start time - 4.3 s, end time + 0.4 s) and list them here.

Example with the first two games:
    python dev/make_game_sounds.py game-audio.m4a --starts 26.3,207.96 --ends 157.0,429.48

--starts / --ends: where each reference window begins (seconds), one per game. The windows
are --start-length / --end-length long. --start-offset / --end-offset say where the marker
goes relative to the window start (the "3" of the countdown is 4.3 s in, and the marker goes
1 s + 10 frames (at 60 fps) after it, once the loading tip has cleared; "GAME!" is 0.4 s before the
end window). Check the result with:  python uploader/detect_games.py <recording>
"""
import argparse
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "uploader"))
import detect_games as dg  # noqa: E402

PARAMS = {"sr": 16000, "hop": 320, "win": 1024, "n_bands": 48, "fmin": 150.0, "fmax": 7000.0}


def frame_agreement(a, b):
    return (a * b).sum(1) / (np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1) + 1e-9)


def build(fp, fps, starts, length):
    L = int(length * fps)
    first = int(starts[0] * fps)
    windows = [fp[first:first + L]]
    for s in starts[1:]:  # line each other occurrence up with the first, to the frame
        guess = int(s * fps)
        best = max(range(guess - 25, guess + 26), key=lambda o: frame_agreement(windows[0], fp[o:o + L]).mean())
        windows.append(fp[best:best + L])
    template = np.mean(windows, axis=0)
    # Keep the moments that match the average most consistently (the announcer, beeps and
    # crowd), not the ones that vary from game to game (characters, music).
    agree = np.mean([frame_agreement(template, w) for w in windows], axis=0)
    mask = np.convolve(agree, np.ones(5) / 5, "same") > np.quantile(agree, 0.45)
    return template.astype(np.float32), mask


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("audio", type=Path)
    ap.add_argument("--track", type=int, default=0)
    ap.add_argument("--starts", required=True)
    ap.add_argument("--ends", required=True)
    ap.add_argument("--start-length", type=float, default=8.7)
    ap.add_argument("--end-length", type=float, default=8.8)
    ap.add_argument("--start-offset", type=float, default=4.3 + 1 + 10 / 60)
    ap.add_argument("--end-offset", type=float, default=-0.4)
    ap.add_argument("--start-threshold", type=float, default=0.30)
    ap.add_argument("--end-threshold", type=float, default=0.70)
    ap.add_argument("--start-guided-floor", type=float, default=0.20,
                    help="lower bar for a start found by searching before a known end")
    ap.add_argument("--end-guided-floor", type=float, default=0.50,
                    help="lower bar for an end found by searching after a known start")
    ap.add_argument("--start-whiten", type=float, default=1.0, help="seconds; 0 = off")
    ap.add_argument("--end-whiten", type=float, default=0.0, help="seconds; 0 = off")
    ap.add_argument("--out", type=Path, default=Path(dg.DATA))
    a = ap.parse_args()

    raw = dg.audio_fingerprint(a.audio, a.track, PARAMS)
    fps = PARAMS["sr"] / PARAMS["hop"]
    st, sm = build(dg.prepare(raw, a.start_whiten, fps), fps, [float(v) for v in a.starts.split(",")], a.start_length)
    et, em = build(dg.prepare(raw, a.end_whiten, fps), fps, [float(v) for v in a.ends.split(",")], a.end_length)
    np.savez_compressed(
        a.out, **PARAMS,
        start_template=st, start_mask=sm, start_offset=a.start_offset, start_threshold=a.start_threshold,
        start_whiten=a.start_whiten,
        end_template=et, end_mask=em, end_offset=a.end_offset, end_threshold=a.end_threshold,
        end_whiten=a.end_whiten, start_guided_floor=a.start_guided_floor, end_guided_floor=a.end_guided_floor,
    )
    print(f"Saved {a.out} (start uses {sm.sum()}/{len(sm)} frames, end {em.sum()}/{len(em)})")


if __name__ == "__main__":
    main()
