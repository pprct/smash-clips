"""Sessions stored as back-to-back pieces: one video file per game, plus one per stretch
between games (menus, character select).

The uploader cuts the recording at keyframes, without re-encoding, so the pieces together
are exactly the recording. The session's own timeline stays the reference everywhere:
games, clips, markers and analysis notes keep session times, and a piece knows where it
starts and ends on that timeline. session.json:

  "pieces": [{"start": 0.0, "end": 31.2, "kind": "between", "key": "between/<sid>/000.mp4"},
             {"start": 31.2, "end": 220.5, "kind": "game", "key": "sessions/<sid>/pieces/001.mp4"}, ...]

Between-game pieces live under between/ (not under sessions/) so one storage rule can
delete them a set number of days after upload. If a game is added or stretched into one
before that, the server copies that piece into sessions/<sid>/pieces/ so it's kept (keep_needed).

Sessions uploaded before pieces existed have one big original (and a preview). They're read
as a single piece covering the whole session, so everything below works for both.
"""
from pathlib import Path

BETWEEN_PREFIX = "between/"
# ffmpeg reads several pieces as one video with its concat demuxer: a small text file
# listing the pieces' links. The links are https, so those protocols must be allowed.
CONCAT_ARGS = ["-f", "concat", "-safe", "0", "-protocol_whitelist", "file,http,https,tcp,tls,crypto"]


def has_pieces(session):
    return bool(session.get("pieces"))


def all_pieces(session):
    """The session's pieces, in order. Older sessions: one piece, the original (or preview)."""
    if has_pieces(session):
        return session["pieces"]
    key = (session.get("original") or {}).get("game") or (session.get("preview") or {}).get("game")
    return [{"start": 0.0, "end": float(session.get("duration") or 0) or 1e9, "kind": "session", "key": key}]


def piece_keys(session):
    return [p["key"] for p in session.get("pieces") or []]


def covering(session, t0, t1):
    """The pieces that hold session times t0..t1 (always at least one)."""
    ps = all_pieces(session)
    hit = [p for p in ps if p["end"] > t0 and p["start"] < max(t1, t0 + 0.001)]
    if hit:
        return hit
    return [min(ps, key=lambda p: min(abs(p["start"] - t0), abs(p["end"] - t0)))]


def video_input(session, t0, t1, presign, work_dir):
    """How ffmpeg should open session times t0..t1. Returns (input_args, url, offset, list_file):
    put input_args before "-i url", and seek to (t - offset). With several pieces, url is a
    concat list written to work_dir (delete list_file when done)."""
    ps = covering(session, t0, t1)
    if len(ps) == 1:
        return [], presign(ps[0]["key"]), float(ps[0]["start"]), None
    work_dir = Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    list_file = work_dir / f"concat-{abs(hash((session['id'], t0, t1)))}.txt"
    lines = ["ffconcat version 1.0"]
    for p in ps:
        lines += [f"file '{presign(p['key'])}'", f"duration {float(p['end']) - float(p['start']):.6f}"]
    list_file.write_text("\n".join(lines) + "\n")
    return list(CONCAT_ARGS), str(list_file), float(ps[0]["start"]), list_file


def available(session, between_keys):
    """The pieces that still exist: between-game pieces past their storage rule are gone.
    between_keys = the keys listed under between/<sid>/."""
    present = set(between_keys)
    return [p for p in session.get("pieces") or []
            if not p["key"].startswith(BETWEEN_PREFIX) or p["key"] in present]


def keep_needed(session, games, between_keys, min_overlap=1.0):
    """Between-game pieces that a game now overlaps (added or stretched there on the site),
    and that still exist. Returns [(index, new_key)]: copy each to new_key so it's kept."""
    present = set(between_keys)
    out = []
    for i, p in enumerate(session.get("pieces") or []):
        if not p["key"].startswith(BETWEEN_PREFIX) or p["key"] not in present:
            continue
        for g in games:
            lo = g.get("start") if g.get("start") is not None else g.get("end")
            hi = g.get("end") if g.get("end") is not None else g.get("start")
            if lo is None:
                continue
            if min(hi, p["end"]) - max(lo, p["start"]) >= min_overlap or (lo == hi and p["start"] <= lo < p["end"]):
                out.append((i, f"sessions/{session['id']}/pieces/{p['key'].rsplit('/', 1)[-1]}"))
                break
    return out
