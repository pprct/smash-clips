"""Find Smash games in a recording by sound.

Every game starts with the same "3, 2, 1, GO!" countdown and ends with the same "GAME!"
call, crowd cheer and win-screen explosion. This scans the game audio track for those
sounds and returns markers:  "Game 1" (1 s + 10 frames after the countdown's "3", once the
loading tip has cleared and the players' names/characters are visible), "Game 1 end" (at
"GAME!"), and so on.

How it works, in plain terms:
  * The audio is turned into a "fingerprint": loudness in 48 frequency bands, every 20 ms.
    For the countdown, each band's running 1-second average is subtracted first, so only
    sudden sounds (announcer, beeps) count and steady ones (music, hiss) mostly drop out.
    The "GAME!" ending keeps the plain version: its long crowd cheer helps there.
  * game_sounds.npz holds fingerprints of the countdown and of "GAME!" (made from real
    recordings by dev/make_game_sounds.py), plus a mask of which moments in them are the
    sound itself (and not the stage music, which is different every game).
  * The recording's fingerprint is compared against those at every 20 ms step; where the
    match is strong enough, that's a game start or end.
  * "GAME!" is the most reliable sound, so ends are found first. Then, for any end without
    a countdown found before it, the stretch between the previous game and that end is
    searched again with a lower bar (a game must start somewhere in there).
  * Rules then tidy up: an end needs a start before it, a game lasts at least 30 seconds.

Needs numpy (pip install numpy) and ffmpeg. Long recordings are processed in pieces, so a
2-hour session uses well under a gigabyte of memory.
"""
import subprocess
from pathlib import Path

import numpy as np

DATA = Path(__file__).resolve().parent / "game_sounds.npz"
# The "GAME!" fingerprint matches about 1.5 s before the GAME! text is on screen (checked on
# Dec 4 2026 recordings), so a game's end is placed this much later than the match.
END_LATER = 1.5
MIN_GAME_SECONDS = 30     # a "game" shorter than this is treated as a false match
MERGE_SECONDS = 20        # detections closer than this are the same event


def _bands(win, sr, n_bands, fmin, fmax):
    freqs = np.fft.rfftfreq(win, 1 / sr)
    edges = np.geomspace(fmin, fmax, n_bands + 1)
    return [(freqs >= lo) & (freqs < hi) for lo, hi in zip(edges[:-1], edges[1:])]


def fingerprint(samples, sr, hop, win, n_bands, fmin, fmax):
    """Log energy per frequency band, one row per hop."""
    n = 1 + (len(samples) - win) // hop
    if n <= 0:
        return np.zeros((0, n_bands), np.float32)
    window = np.hanning(win).astype(np.float32)
    masks = _bands(win, sr, n_bands, fmin, fmax)
    out = np.empty((n, n_bands), np.float32)
    step = 4096  # frames per FFT batch, to keep memory small
    for s in range(0, n, step):
        idx = np.arange(win)[None, :] + hop * np.arange(s, min(n, s + step))[:, None]
        mag = np.abs(np.fft.rfft(samples[idx] * window, axis=1)) ** 2
        out[s:s + len(idx)] = np.log(np.stack([mag[:, m].sum(1) for m in masks], 1) + 1e-9)
    return out


def prepare(fp, whiten_seconds, fps):
    """Optionally subtract each band's running average over +-whiten_seconds (steady sound
    drops out), then centre every row so overall loudness doesn't matter, only its shape."""
    f = fp.astype(np.float32)
    if whiten_seconds > 0 and len(f):
        k = int(whiten_seconds * fps)
        c = np.cumsum(np.pad(f, ((k + 1, k), (0, 0)), mode="edge"), axis=0, dtype=np.float64)
        f = f - ((c[2 * k + 1:] - c[:-2 * k - 1]) / (2 * k + 1))[: len(f)].astype(np.float32)
    return f - f.mean(1, keepdims=True)


def audio_fingerprint(path, track, p, on_progress=None):
    """Decode one audio track with ffmpeg (mono, 16 kHz) piece by piece and fingerprint it."""
    sr, hop, win = int(p["sr"]), int(p["hop"]), int(p["win"])
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-map", f"0:a:{track}", "-vn",
           "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    chunk = sr * 60 * 2  # one minute of 16-bit samples per read
    carry = np.zeros(0, np.float32)
    parts, done = [], 0.0
    while True:
        raw = proc.stdout.read(chunk)
        if not raw:
            break
        x = np.concatenate([carry, np.frombuffer(raw[: len(raw) // 2 * 2], np.int16).astype(np.float32) / 32768])
        n = 1 + (len(x) - win) // hop if len(x) >= win else 0
        if n > 0:
            parts.append(fingerprint(x[: (n - 1) * hop + win], sr, hop, win, int(p["n_bands"]), p["fmin"], p["fmax"]))
            carry = x[n * hop:]
        else:
            carry = x
        done += len(raw) / 2 / sr
        if on_progress:
            on_progress(done)
    proc.wait()
    return np.concatenate(parts) if parts else np.zeros((0, int(p["n_bands"])), np.float32)


def _correlate(a, b):
    """Sliding dot product: out[i] = sum_j a[i + j] * b[j] (via FFT, fast for long a)."""
    n = len(a) + len(b) - 1
    size = 1 << (n - 1).bit_length()
    out = np.fft.irfft(np.fft.rfft(a, size) * np.conj(np.fft.rfft(b, size)), size)
    return out[: len(a) - len(b) + 1]


def match(fp, template, mask):
    """How well the template matches at every position (correlation, -1..1), using only the
    template's masked frames (the sound itself, not the music around it)."""
    if len(fp) < len(template):
        return np.zeros(0)
    t = template * mask[:, None]
    num = sum(_correlate(fp[:, b].astype(np.float64), t[:, b]) for b in range(fp.shape[1]))
    energy = _correlate((fp.astype(np.float64) ** 2).sum(1), mask.astype(np.float64))
    return num / (np.sqrt(np.maximum(energy, 1e-12)) * np.linalg.norm(t) + 1e-12)


def _peaks(score, threshold, min_gap):
    found = []
    for i in np.argsort(-score):
        if score[i] < threshold:
            break
        if all(abs(i - j) >= min_gap for j in found):
            found.append(i)
    return sorted(found)


def detect(path, track=0, on_progress=None):
    """Returns (markers, info). markers: [{"time", "label", "kind": "game_start"|"game_end"}]."""
    ref = np.load(DATA)
    p = {k: ref[k].item() for k in ("sr", "hop", "win", "n_bands", "fmin", "fmax")}
    fps = p["sr"] / p["hop"]
    fp = audio_fingerprint(path, track, p, on_progress)

    scores, found = {}, {}
    for kind in ("start", "end"):
        feat = prepare(fp, float(ref[f"{kind}_whiten"]), fps)
        scores[kind] = match(feat, ref[f"{kind}_template"], ref[f"{kind}_mask"].astype(bool))
        found[kind] = _peaks(scores[kind], float(ref[f"{kind}_threshold"]), int(MERGE_SECONDS * fps))

    # Each sound vouches for the other. Every game end needs a start in the stretch before it
    # (after the previous game's end and results screen, at least MIN_GAME_SECONDS before this
    # end), and every start needs an end before the next game starts. If one of them wasn't
    # loud enough to clear the normal bar, take the best match in that stretch, as long as it
    # clears a lower "guided" bar. Run twice so a found end can lead to its start and back.
    floors = {"start": float(ref["start_guided_floor"]) if "start_guided_floor" in ref else 1.0,
              "end": float(ref["end_guided_floor"]) if "end_guided_floor" in ref else 1.0}
    gap, min_len, n = int(15 * fps), int(MIN_GAME_SECONDS * fps), len(scores["start"])
    for _ in range(2):
        prev = 0
        for e in sorted(found["end"]):  # missing starts
            lo, hi = prev + gap, e - min_len
            prev = e
            if hi > lo and not any(lo <= x <= hi for x in found["start"]):
                k = lo + int(np.argmax(scores["start"][lo:hi]))
                if scores["start"][k] >= floors["start"]:
                    found["start"].append(k)
        starts = sorted(found["start"])
        for a, b in zip(starts, starts[1:] + [len(scores["end"]) + gap]):  # missing ends
            lo, hi = a + min_len, min(b - gap, len(scores["end"]))
            if hi > lo and not any(lo <= x <= hi for x in found["end"]):
                k = lo + int(np.argmax(scores["end"][lo:hi]))
                if scores["end"][k] >= floors["end"]:
                    found["end"].append(k)

    shift = {"start": 0.0, "end": END_LATER}
    events = sorted((i / fps + float(ref[f"{kind}_offset"]) + shift[kind], kind, float(scores[kind][i]))
                    for kind in ("start", "end") for i in found[kind])

    # Pair them into games: start -> end. A start without an end (recording stopped mid-game)
    # still counts; an end without a start (recording began mid-game) is kept as an end.
    markers, game, open_start = [], 0, None
    for time, kind, score in events:
        time = max(0.0, round(time, 2))
        if kind == "start":
            game += 1
            open_start = time
            markers.append({"time": time, "label": f"Game {game}", "kind": "game_start"})
        else:
            if open_start is not None and time - open_start < MIN_GAME_SECONDS:
                continue  # too soon after the start to be a real game end
            label = f"Game {game} end" if open_start is not None else "Game end"
            markers.append({"time": time, "label": label, "kind": "game_end"})
            open_start = None
    info = {"seconds_scanned": round(len(fp) / fps, 1),
            "scores": [(round(float(t), 1), k, round(float(s), 2)) for t, k, s in events]}
    return markers, info


if __name__ == "__main__":  # quick test:  python detect_games.py recording.mkv [track]
    import sys
    found, details = detect(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 0)
    for m in found:
        print(f"{int(m['time'] // 60)}:{m['time'] % 60:05.2f}  {m['label']}")
    print(details)
