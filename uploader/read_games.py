"""Fill in each game's players, characters, mode and winner by reading the screen (OCR).

After detect_games.py has found when each game starts and ends, this reads three screens
the game shows around it, with RapidOCR (offline text reading, installed by requirements.txt):

  * The versus screen (about 6 s, just before the countdown; it can't be skipped): each
    player's character, the nickname, and their colour (the bar behind the nickname).
  * The victory banner (about 10 s after "GAME!"): "RED TEAM"/"BLUE TEAM" in team battles
    (and in "teams of one"), or the winning character's name otherwise.
  * The results screen's place digits (the gold "1"), when the banner didn't settle it. People
    often skip this screen, but the digits stay up even on panels covered by "READY FOR THE
    NEXT BATTLE".

Nothing has to be set up for new characters or costumes: the character's name is printed.
Mii fighters are the exception: in local games the screen shows the Mii's own name ("1332"),
not "MII BRAWLER". Players are counted by their P1/P2/CPU tags, so such a fighter still gets
its row; its picture on the versus screen (always the same plain look, whatever the costume)
is then compared with the samples in mii_samples/ to tell Brawler, Swordfighter and Gunner
apart. If that isn't clear either, the character is left empty, with what was read kept as
"char_read" so the Games tab can show it, and the rest of the game is still filled in.
Random picks: the versus screen shows what Random gave someone, so the last character select
screen before it (in person) or the online arena's "Ready to Fight" screen is read too, and
players whose card there says "Random" get "random": true (their character stays what they
got). Those screens often come up and get backed out of without a game; only the last one
before the versus screen counts (read_ready).
A nickname is matched to the site's roster (everyone who has played, plus the spellings
people confirmed before); one that matches nobody is left empty, with what was read kept as
"read" so the Games tab can ask "Who's this?".

Rules: 2 players = 1v1, 3 = free-for-all, 4 = teams when the colours pair up, else
free-for-all. More than 4 players, timed battles and uneven teams aren't handled (left empty).
Anything that can't be read stays empty: it never guesses.

Quick test:  python read_games.py recording.mkv [session.json]
"""
import difflib
import importlib.util
import json
import os
import re
import shlex
import subprocess
from collections import Counter
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
GAMES_PY = HERE.parent / "server" / "app" / "games.py"  # the site's rules (characters, modes, checks)
W, H = 1280, 720  # every frame is scaled to this; all positions below are in it
# Extra ffmpeg input options (e.g. a proxy for reading a recording over HTTPS while testing).
FFMPEG_INPUT = shlex.split(os.environ.get("READ_GAMES_FFMPEG_ARGS", ""))
COLOURS = ("red", "blue", "yellow", "green")


def site_games():
    """server/app/games.py, loaded straight from its file (it has no dependencies)."""
    spec = importlib.util.spec_from_file_location("smash_clips_games", GAMES_PY)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------------------
# Text helpers
# ---------------------------------------------------------------------------
def key(s):
    """'Mr. Game & Watch' -> 'mrgamewatch': lower case letters and digits only."""
    return re.sub(r"[^a-z0-9]", "", (s or "").lower().replace("é", "e"))


def loose(s):
    """key() with the letters OCR mixes up with digits made the same (O/0, l/I/1)."""
    return key(s).translate(str.maketrans("oli", "011"))


# Names the screen prints for some alternate costumes (not the fighter's own name).
CHARACTER_ALIASES = {
    "luminary": "Hero", "erdrick": "Hero", "solo": "Hero", "eight": "Hero",
    "alph": "Olimar", "alex": "Steve", "zombie": "Steve", "enderman": "Steve",
    "larry": "Bowser Jr.", "wendy": "Bowser Jr.", "iggy": "Bowser Jr.", "morton": "Bowser Jr.",
    "lemmy": "Bowser Jr.", "ludwig": "Bowser Jr.",
    "pyra": "Pyra / Mythra", "mythra": "Pyra / Mythra", "mythrapyra": "Pyra / Mythra",
    "rosalina": "Rosalina & Luma",
    "pokemontrainer": "Pokémon Trainer", "banjo": "Banjo & Kazooie",
}


class Characters:
    def __init__(self, names):
        self.by_key = {key(c): c for c in names}
        for k, c in CHARACTER_ALIASES.items():
            if c in names:
                self.by_key.setdefault(k, c)

    def with_fighters(self, reads):
        """A copy that also knows on-screen names read on the versus screen that aren't
        fighters (Mii names): they snap to UNREAD + the text read. Real names come first."""
        out = Characters.__new__(Characters)
        out.by_key = dict(self.by_key)
        for r in reads:
            if len(key(r)) >= 2:
                out.by_key.setdefault(key(r), UNREAD + r)
        return out

    def snap(self, text):
        """The fighter whose name this is, allowing for a misread letter or two; else None."""
        k = key(text)
        if len(k) < 2:
            return None
        if k in self.by_key:
            return self.by_key[k]
        m = difflib.get_close_matches(k, list(self.by_key), n=1, cutoff=0.8)
        return self.by_key[m[0]] if m else None


def match_name(read, roster):
    """The roster name `read` is, or None. roster: {spelling (name or confirmed alias): name}.
    Exact first (ignoring case, spaces and O/0-style mix-ups), then a close single match."""
    r = loose(read)
    if len(r) < 2:
        return None
    exact = {loose(s): n for s, n in roster.items() if loose(s)}
    if r in exact:
        return exact[r]
    # OCR sometimes adds a stray symbol either side ("OJustMattJ" for "✪JustMatt✪").
    inside = {n for s, n in exact.items() if len(s) >= 3 and s in r and len(s) >= 0.6 * len(r)}
    if len(inside) == 1:
        return inside.pop()
    close = difflib.get_close_matches(r, list(exact), n=2, cutoff=0.85)
    if len(close) == 1 or (len(close) == 2 and exact[close[0]] == exact[close[1]]):
        return exact[close[0]]
    return None


# ---------------------------------------------------------------------------
# Frames and text
# ---------------------------------------------------------------------------
_ocr = None


def ocr():
    global _ocr
    if _ocr is None:
        from rapidocr_onnxruntime import RapidOCR
        _ocr = RapidOCR()
    return _ocr


def frames(path, start, duration, fps, top=0, bottom=H):
    """Frames of `path` from `start` for `duration` seconds at `fps`, scaled to W x H and cut
    to rows top..bottom. Yields (time, BGR array)."""
    start = max(0.0, start)
    rows = bottom - top
    vf = f"fps={fps},scale={W}:{H}" + (f",crop={W}:{rows}:0:{top}" if (top, bottom) != (0, H) else "")
    cmd = ["ffmpeg", "-v", "error", *FFMPEG_INPUT, "-ss", f"{start:.3f}", "-t", f"{duration:.3f}",
           "-i", str(path), "-an", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "bgr24", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    size = W * rows * 3
    try:
        i = 0
        while True:
            buf = proc.stdout.read(size)
            if len(buf) < size:
                break
            yield start + i / fps, np.frombuffer(buf, np.uint8).reshape(rows, W, 3)
            i += 1
    finally:
        proc.stdout.close()
        proc.kill()
        proc.wait()


def tokens(img):
    """The text OCR finds: [{text, x0, x1, y0, y1, cx, cy}]."""
    result, _ = ocr()(np.ascontiguousarray(img))
    out = []
    for box, text, _score in result or []:
        xs, ys = [p[0] for p in box], [p[1] for p in box]
        out.append({"text": text, "x0": min(xs), "x1": max(xs), "y0": min(ys), "y1": max(ys),
                    "cx": (min(xs) + max(xs)) / 2, "cy": (min(ys) + max(ys)) / 2})
    return out


def read_text(img):
    """Read one small crop as a single line (no text finding): for big lone digits, which the
    text finder skips."""
    if img.size == 0:
        return ""
    o = ocr()
    # The recogniser's name depends on the RapidOCR version: text_recognizer up to 1.2,
    # text_rec from 1.3 on (same input and output).
    recognise = getattr(o, "text_recognizer", None) or getattr(o, "text_rec")
    result = recognise([np.ascontiguousarray(img)])
    return result[0][0][0] if result and result[0] else ""


def find_characters(toks, chars):
    """Fighter names among the tokens: [(character, cx, token indexes)]. Two-line names
    ("CAPTAIN" over "FALCON") are joined first."""
    order = sorted(range(len(toks)), key=lambda i: (toks[i]["y0"], toks[i]["x0"]))
    found, used = [], set()
    for i in order:
        if i in used:
            continue
        a = toks[i]
        for j in order:
            b = toks[j]
            if j == i or j in used:
                continue
            if 0 < b["cy"] - a["cy"] < 2.2 * (a["y1"] - a["y0"]) and abs(b["cx"] - a["cx"]) < 0.08 * W:
                c = chars.snap(a["text"] + b["text"])
                # "MYTHRA/" over "PYRA": two lines that each name the same fighter are one name.
                both = chars.snap(a["text"])
                if not c and both and chars.snap(b["text"]) == both:
                    c = both
                if c and (chars.snap(a["text"]) != c or chars.snap(b["text"]) == c):
                    found.append((c, (a["cx"] + b["cx"]) / 2, {i, j}))
                    used |= {i, j}
                    break
    for i in order:
        if i not in used and (c := chars.snap(toks[i]["text"])):
            found.append((c, toks[i]["cx"], {i}))
            used.add(i)
    return found


def colour_of(pixels):
    """'red', 'blue', 'yellow', 'green' or None for an area that should be one team colour."""
    b, g, r = (np.median(pixels.reshape(-1, 3), axis=0) / 255).tolist()
    hi, lo = max(r, g, b), min(r, g, b)
    if hi - lo < 0.2:  # grey: not a colour
        return None
    if hi == r:
        hue = ((g - b) / (hi - lo)) % 6
    elif hi == g:
        hue = (b - r) / (hi - lo) + 2
    else:
        hue = (r - g) / (hi - lo) + 4
    hue *= 60
    if hue < 20 or hue >= 330:
        return "red"
    if hue < 70:
        return "yellow"
    if hue < 170:
        return "green"
    if hue < 260:
        return "blue"
    return None


def vote(values, at_least=1):
    values = [v for v in values if v]
    if not values:
        return None
    best, n = Counter(values).most_common(1)[0]
    return best if n >= at_least else None


# ---------------------------------------------------------------------------
# The three screens
# ---------------------------------------------------------------------------
JUNK = re.compile(r"^(p\d|\dp|cpu|\d+|[\d:.%\-]+|ok|vs\.?)$", re.I)
# The player tag at the top left of each versus panel ("P1", or "1P" in some versions; OCR
# reads "PI" now and then).
TAG = re.compile(r"^(p[1-4il]|[1-4il]p|cpu)$", re.I)
TAG_ROWS = 80      # tags and fighter names are in the top ~100 rows (720p); nicknames lower
NAME_ROWS = 105
UNREAD = "?"       # marks an on-screen fighter name that isn't a fighter (a Mii's name)


def ident(panel):
    """What identifies a panel's fighter on later screens: the character, else UNREAD + the
    name read on screen."""
    return panel["character"] or UNREAD + (panel.get("char_read") or "")
VERSUS_ROWS = 200  # the versus screen's names and colour bars are all in the top 200 rows
BAR = (112, 133)   # rows of the coloured strip behind each nickname (720p)
# Which part of a panel's width that strip covers: with 2 players it's only under the
# nickname, on the left; with more, panels are narrow and it runs across the middle too.
BAR_X = {2: (0.03, 0.3)}
BAR_X_DEFAULT = (0.3, 0.7)


def read_versus_frame(img, chars):
    """One versus-screen frame: [{character, read, colour}] left to right, or None."""
    toks = tokens(img)
    found = find_characters(toks, chars)
    # How many players: one P1/P2/CPU tag each. Counting fighter names instead would miss a
    # Mii (its own name is shown) and squeeze the others into the wrong panels.
    tags = [i for i, t in enumerate(toks) if TAG.match(t["text"].strip()) and t["cy"] < TAG_ROWS]
    if 2 <= len(tags) <= 4 and len(tags) >= len(found):
        n = len(tags)
    else:  # tags misread: count the big names up top instead (a two-line name counts once)
        xs = sorted(t["cx"] for i, t in enumerate(toks) if i not in tags and t["cy"] < NAME_ROWS
                    and t["y1"] - t["y0"] >= 30 and len(key(t["text"])) >= 1)
        n = max(len(found), sum(1 for k, x in enumerate(xs) if k == 0 or x - xs[k - 1] > 0.08 * W))
    if not 2 <= n <= 4:
        return None
    used = set().union(set(tags), *(idx for _, _, idx in found))
    panels = []
    for k in range(n):
        lo, hi = panel_bounds(n, k)
        width = hi - lo
        here = [c for c, cx, _ in found if lo <= cx < hi]
        if len(here) > 1:
            return None  # two fighters in one panel: not the versus screen (or a misread)
        char = here[0] if here else None
        char_read = fuzzy = ""
        if char is not None:  # only close to a fighter's name? It may be a Mii's ("Sams")
            idx = next(i for c, cx, i in found if lo <= cx < hi)
            raw = "".join(toks[i]["text"] for i in sorted(idx, key=lambda i: toks[i]["y0"]))
            if key(raw) not in chars.by_key and not all(key(toks[i]["text"]) in chars.by_key for i in idx):
                fuzzy = raw.strip()[:40]
        if char is None:  # no fighter's name: take the big text up top (a Mii's own name)
            big = [i for i, t in enumerate(toks) if i not in used and lo <= t["cx"] < hi
                   and t["cy"] < NAME_ROWS and t["y1"] - t["y0"] >= 25 and len(key(t["text"])) >= 1]
            if not big:
                return None  # a panel without a name: not the versus screen
            top = max(big, key=lambda i: toks[i]["y1"] - toks[i]["y0"])
            used.add(top)
            char_read = toks[top]["text"].strip()[:40]
        names = [t for i, t in enumerate(toks) if i not in used and lo <= t["cx"] < hi
                 and not JUNK.match(t["text"].strip()) and len(key(t["text"])) >= 1]
        # The nickname sits below the character's name; take the lowest such text.
        name = max(names, key=lambda t: t["cy"])["text"].strip() if names else ""
        x0, x1 = BAR_X.get(n, BAR_X_DEFAULT)
        bar = img[BAR[0]:BAR[1], int(lo + width * x0):int(lo + width * x1)]
        panels.append({"character": char, "char_read": char_read, "fuzzy": fuzzy, "read": name,
                       "colour": colour_of(bar)})
    if not any(p["character"] for p in panels) and len(tags) != n:
        return None  # nothing but unknown names, and no tags to vouch for them
    if len(found) < 2 and len(tags) != n and n > 2:
        return None  # 3-4 players counted from names alone needs at least two real fighters
    return panels


# ---------------------------------------------------------------------------
# Mii fighters by their picture
# ---------------------------------------------------------------------------
# On the versus screen every Mii Brawler looks the same (a black head and the plain default
# outfit, whatever costume is picked), and so does every Swordfighter and Gunner. Samples of
# each are in mii_samples/<fighter>/*.png (make more with dev/add_mii_sample.py); a panel
# is compared with them by outline (edges), so the panel's colour doesn't matter.
MII_SAMPLES = HERE / "mii_samples"
MII_SCALES = [0.8 * 1.04 ** i for i in range(13)]  # 3-4 players show fighters ~13% smaller
MII_SURE = 0.45    # best match needed (other fighters score ~0.2, a real match 0.55-0.75)
MII_MARGIN = 0.15  # and how far ahead of the next-best fighter
_mii = None


def _edges(img):
    import cv2
    g = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32), (5, 5), 0)
    return cv2.magnitude(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1))


def mii_samples():
    """{fighter: [edge images]} from mii_samples/."""
    global _mii
    if _mii is None:
        import cv2
        _mii = {}
        for folder in sorted(MII_SAMPLES.glob("*")):
            imgs = [cv2.imread(str(f)) for f in sorted(folder.glob("*.png"))]
            imgs = [i for i in imgs if i is not None]
            if folder.is_dir() and imgs:
                _mii[folder.name] = [[_edges(cv2.resize(i, None, fx=s, fy=s, interpolation=cv2.INTER_AREA))
                                      for s in MII_SCALES] for i in imgs]
    return _mii


def mii_head(panel):
    """The Mii's black head on a versus panel: (x, y, w, h), or None."""
    import cv2
    dark = (panel.max(axis=2) < 35).astype(np.uint8)
    dark[:100], dark[450:] = 0, 0
    n, _, stats, _ = cv2.connectedComponentsWithStats(dark)
    if n < 2:
        return None
    x, y, w, h, area = stats[1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))]
    return (int(x), int(y), int(w), int(h)) if area > 15000 and w > 120 and h > 180 else None


def mii_sample(panel, w=260, h=430):
    """The part of a versus panel kept as a sample: around and below the Mii's head."""
    import cv2
    head = mii_head(panel)
    if not head:
        return None
    x, y, hw, _ = head
    cx = x + hw // 2
    pad = cv2.copyMakeBorder(panel, 0, h, w, w, cv2.BORDER_CONSTANT, value=0)
    return pad[max(0, y - 10):max(0, y - 10) + h, cx - w // 2 + w:cx + w // 2 + w]


def which_mii(panel):
    """Which Mii fighter a versus panel (full height) shows, by its picture; else None."""
    import cv2
    samples = mii_samples()
    if not samples or panel.shape[1] < 100:
        return None
    pad = _edges(cv2.copyMakeBorder(panel[60:], 0, 0, 150, 150, cv2.BORDER_CONSTANT, value=0))
    best = {}
    for fighter, scaled in samples.items():
        for one in scaled:
            for t in one:
                if t.shape[0] <= pad.shape[0] and t.shape[1] <= pad.shape[1]:
                    v = float(cv2.matchTemplate(pad, t, cv2.TM_CCOEFF_NORMED).max())
                    best[fighter] = max(best.get(fighter, -1), v)
    ranked = sorted(best.items(), key=lambda kv: -kv[1])
    if not ranked or ranked[0][1] < MII_SURE:
        return None
    if len(ranked) > 1 and ranked[0][1] - ranked[1][1] < MII_MARGIN:
        return None
    return ranked[0][0]


def panel_bounds(n, k):
    left, width = 24, (W - 48) / n
    return int(left + k * width), int(left + (k + 1) * width)


def read_versus(path, start, chars):
    """The versus screen just before `start`: [{character, char_read, mii, read, colour}] or
    None. mii: for a panel whose name wasn't a fighter, the Mii fighter its picture shows."""
    seen, times = [], []
    for t, img in frames(path, start - 14, 14.5, 2, 0, VERSUS_ROWS):
        panels = read_versus_frame(img, chars)
        if panels:
            seen.append(panels)
            times.append(t)
            same = [p for p in seen if [q["character"] for q in p] == [q["character"] for q in panels]]
            if len(same) >= 4:  # enough agreeing frames
                break
    if not seen:
        return None
    # None (a Mii's own name) is part of the layout; its spelling is voted on separately.
    layout = vote([tuple(q["character"] or UNREAD for q in p) for p in seen], at_least=2)
    if not layout:
        return None
    times = [t for t, p in zip(times, seen) if tuple(q["character"] or UNREAD for q in p) == layout]
    seen = [p for p in seen if tuple(q["character"] or UNREAD for q in p) == layout]
    out = []
    for k, c in enumerate(layout):
        out.append({"character": None if c == UNREAD else c,
                    "char_read": (vote([p[k]["char_read"] for p in seen]) or "") if c == UNREAD else "",
                    "mii": None,
                    "fuzzy": (vote([p[k]["fuzzy"] for p in seen]) or "") if c != UNREAD else "",
                    "read": vote([p[k]["read"] for p in seen]) or "",
                    "colour": vote([p[k]["colour"] for p in seen])})
    # A Mii's own name (or one only close to a fighter's): look at its picture, on a few of
    # the frames read.
    unknown = [k for k, p in enumerate(out) if p["character"] is None or p["fuzzy"]]
    if unknown:
        guesses = {k: [] for k in unknown}
        for t in times[len(times) // 2:][:3]:
            img = next(frames(path, t, 0.5, 2), (None, None))[1]
            if img is None:
                continue
            for k in unknown:
                lo, hi = panel_bounds(len(out), k)
                guesses[k].append(which_mii(img[:, lo:hi]))
        for k in unknown:
            mii = vote(guesses[k], at_least=2)
            if out[k]["character"] is None:
                out[k]["mii"] = mii
            elif mii and mii != out[k]["character"]:  # "Sams" was a Mii, not Samus
                out[k].update(character=None, char_read=out[k]["fuzzy"], mii=mii)
    for p in out:
        p.pop("fuzzy")
    return out


# ---------------------------------------------------------------------------
# Random picks: the character select screen just before the versus screen
# ---------------------------------------------------------------------------
# A player who picks Random shows a "?" card named "Random" on the character select screen
# (in person) or the online arena's "Ready to Fight" screen; the versus screen then shows
# what they got. These screens can come up and be backed out of without a game, so only the
# last one before this game's versus screen counts: it's found by walking back from the
# versus screen and taking the first frames that show the select-screen panels.
READY_ROWS = (530, 700)   # the panels' names and nicknames (720p)
READY_NAME_ROWS = (540, 670)
READY_LOOKBACK = 30       # seconds before the game's start to look back (the screen ends 6-15 s before)
READY_FPS = 2             # finding the screen (a pick made last can be up only ~0.5 s: see READY_END_FPS)
READY_FRAMES = 3          # agreeing frames wanted, all within READY_SPAN of the last one
READY_SPAN = 2.0
# In person the game can start the moment the last player locks in, so a Random pick made last
# may be on screen for only ~0.5 s: too short for READY_FPS. The screen's last moment is read
# again at READY_END_FPS; once everyone has locked in, the panels can't change any more, so the
# newest READY_END_FRAMES frames agreeing settle it (a cursor passing over Random mid-pick is
# never the last thing shown).
READY_END_FPS = 8
READY_END_FRAMES = 3
READY_END_FADE = 0.75     # frames dimmer than this share of the brightest are fading out
RANDOM_KEY = "random"


def read_ready_frame(img, chars):
    """One frame of the panels' rows (READY_ROWS): [{random, character, read, cpu}] left to right, or None
    if it isn't the select screen (fewer than two panel names)."""
    toks = tokens(img)
    top = READY_ROWS[0]
    heads = []
    for i, t in enumerate(toks):
        cy = t["cy"] + top
        if not READY_NAME_ROWS[0] <= cy <= READY_NAME_ROWS[1] or t["y1"] - t["y0"] < 25:
            continue
        k = key(t["text"])
        if k == RANDOM_KEY or (len(k) >= 5 and difflib.SequenceMatcher(None, k, RANDOM_KEY).ratio() >= 0.83):
            heads.append((t, None))
        elif c := chars.snap(t["text"]):
            heads.append((t, c))
        elif t["y1"] - t["y0"] >= 32 and len(k) >= 2 and not JUNK.match(t["text"].strip()):
            heads.append((t, ""))  # a Mii's own name ("1332"): a panel, not a Random pick
    if len(heads) < 2 or all(c == "" for _, c in heads):
        return None
    heads.sort(key=lambda h: h[0]["cx"])
    if any(b[0]["cx"] - a[0]["cx"] < 0.1 * W for a, b in zip(heads, heads[1:])):
        return None  # two names in one panel: not the panels
    out = []
    for t, c in heads:
        # The nickname box (or "CPU Lv.") is just under the name.
        below = [u for u in toks if 15 < u["cy"] - t["cy"] < 75 and abs(u["cx"] - t["cx"]) < 0.13 * W
                 and u is not t]
        below.sort(key=lambda u: u["cy"])
        cpu = any("cpu" in key(u["text"]) for u in below)
        nick = next((u["text"].strip() for u in below if not JUNK.match(u["text"].strip())
                     and "cpu" not in key(u["text"])), "")
        out.append({"random": c is None, "character": c or None, "read": "" if cpu else nick[:40], "cpu": cpu})
    return out


def read_ready(path, start, chars):
    """The last character select / Ready to Fight screen before `start`:
    [{random, character, read, cpu}] left to right, or None if none was found."""
    hits = []  # (time, panels), newest first
    end = start
    while end > start - READY_LOOKBACK and len(hits) < READY_FRAMES:
        chunk = list(frames(path, end - 10, 10, READY_FPS, *READY_ROWS))
        for t, img in reversed(chunk):
            if hits and hits[0][0] - t > READY_SPAN:
                break
            if img.mean() < 25:  # black (between screens)
                continue
            panels = read_ready_frame(img, chars)
            if panels:
                hits.append((t, panels))
                if len(hits) >= READY_FRAMES:
                    break
        if hits and (len(hits) >= READY_FRAMES or hits[-1][0] - (end - 10) > READY_SPAN):
            break  # found the screen's end; frames further back are older choices
        end -= 10
    if not hits:
        return None
    agree = read_ready_end(path, hits[0][0], chars)
    if agree:
        shape = tuple(p["random"] for p in agree[0])
    else:
        shape = vote([tuple(p["random"] for p in panels) for _, panels in hits])
        agree = [panels for _, panels in hits if tuple(p["random"] for p in panels) == shape]
        if len(agree) < 2:  # one frame can catch someone mid-pick (a cursor passing over Random)
            return None
    out = []
    for k, r in enumerate(shape):
        out.append({"random": r,
                    "character": vote([p[k]["character"] for p in agree]),
                    "read": vote([p[k]["read"] for p in agree]) or "",
                    "cpu": any(p[k]["cpu"] for p in agree)})
    return out


def read_ready_end(path, last, chars):
    """The select screen's final frames around `last` (its newest frame seen at READY_FPS), read
    at READY_END_FPS: the panels in its newest READY_END_FRAMES frames if every one of them
    was read and they agree on who is Random, else None. (A newest frame that couldn't be read
    could be hiding the real last choice, so it's never skipped.)"""
    seen = []  # (brightness, panels or None), oldest first
    for _, img in frames(path, last - 0.5, 1.5, READY_END_FPS, *READY_ROWS):
        bright = img.mean()
        if bright >= 25:  # not black (between screens)
            seen.append((bright, read_ready_frame(img, chars)))
    if not seen:
        return None
    top = max(b for b, _ in seen)
    tail = [panels for b, panels in seen if b >= READY_END_FADE * top][-READY_END_FRAMES:]
    if len(tail) < READY_END_FRAMES or not all(tail):
        return None
    if len({tuple(p["random"] for p in panels) for panels in tail}) != 1:
        return None
    return tail


def random_picks(ready, panels):
    """Which versus panels (by index) were Random picks, from the select screen's panels.
    Online the two screens can list people in a different order, so they're paired by
    nickname; failing that, by position when the counts match and every nickname that
    does pair up sits in the same place. Returns a set of indexes, or None if unsure."""
    if not ready or not panels:
        return None
    reads = [loose(p.get("read") or "") for p in panels]
    pairs = {}
    for k, r in enumerate(ready):
        nick = loose(r.get("read") or "")
        idx = [j for j, x in enumerate(reads) if nick and len(nick) >= 2 and x == nick]
        if len(idx) == 1:
            pairs[k] = idx[0]
    picked = [k for k, r in enumerate(ready) if r["random"]]
    if all(k in pairs for k in picked) and len(set(pairs.values())) == len(pairs):
        return {pairs[k] for k in picked}
    if len(ready) == len(panels) and all(k == j for k, j in pairs.items()):
        return set(picked)
    return None


BANNER_HEIGHT = 120  # the banner's letters are ~200 px tall (720p); results-screen names ~60
# "<colour> TEAM", allowing for a misread colour word ("BEUE TEAM", "ELU TEAM", "BLU TEAY").
TEAM_TEXT = re.compile(r"([a-z]{2,7})tea[mnwy]")


def team_colour(word):
    """The team colour a (possibly misread) banner word is: "beue", "elu" -> "blue"; else None."""
    close = difflib.get_close_matches(word[-6:], COLOURS, n=2, cutoff=0.5)
    if len(close) == 2:  # two colours fit: only take the clearly better one
        a, b = (difflib.SequenceMatcher(None, word[-6:], c).ratio() for c in close)
        return close[0] if a > b else None
    return close[0] if close else None


def read_banner(path, end, chars):
    """The victory banner after `end`: ("team", colour), ("character", name) or None. Only
    huge text counts, which keeps the results panels' names out; every frame showing the
    banner has to agree."""
    hits = []
    for _, img in frames(path, end + 1.5, 20, 1):  # end = "GAME!" on screen
        before = len(hits)
        for t in tokens(img):
            if t["y1"] - t["y0"] < BANNER_HEIGHT:
                continue
            k = key(t["text"])
            if (m := TEAM_TEXT.search(k)) and (colour := team_colour(m.group(1))):
                hits.append(("team", colour))
            elif c := chars.snap(t["text"]):
                hits.append(("character", c))
        if len(hits) >= 2 and len(hits) == before:
            break  # the banner has come and gone
    return hits[0] if hits and len(set(hits)) == 1 else None


def results_panels(n):
    """Where each results panel is, by number of players (measured on 720p recordings)."""
    if n == 2:
        return [(193, 578), (697, 1083)]
    if n == 3:
        w = (1252 - 24) / 3
        return [(24 + k * w, 24 + (k + 1) * w) for k in range(3)]
    return None  # 4 players: not measured yet


def read_places(path, end, n, chars):
    """The results screen's places (1 = won) after `end`, left to right, or None."""
    panels = results_panels(n)
    if not panels:
        return None
    first = None
    for t, img in frames(path, end + 2.5, 32, 4, 0, 216):  # find the screen: names or "READY FOR"
        toks = tokens(img)
        text = " ".join(key(x["text"]) for x in toks)
        if "readyfor" in text or "nextbattle" in text or len(find_characters(toks, chars)) >= 2:
            first = t
            break
    if first is None:
        return None
    reads = []
    for _, img in frames(path, first - 0.3, 2.5, 10, 0, 180):
        row = []
        for lo, hi in panels:
            text = read_text(img[14:172, int(lo + (hi - lo) * 0.6):int(hi)])
            digits = [d for d in re.sub(r"\D", "", text) if "1" <= d <= str(n)]
            row.append(digits[-1] if digits else None)
        reads.append(row)
    places = [vote([r[k] for r in reads], at_least=2) for k in range(n)]
    if None in places or places.count("1") < 1:
        return None
    return [int(p) for p in places]


# ---------------------------------------------------------------------------
# The results screen's stats: KOs, falls, self-destructs and damage dealt
# ---------------------------------------------------------------------------
# Each player's results panel shows one of two pages (it often opens on "numbers" and turns
# into "icons" a second later):
#   * "icons": KOs and Falls as rows of stock icons (one per KO / fall), then the number of
#     Self-Destructs and "Damage Given 309%";
#   * "numbers": "Out at 3:36", then KOs, Falls and SDs as plain numbers (falls and SDs
#     negative). No damage on this one.
# A panel turns into "READY FOR THE NEXT BATTLE" as soon as its player presses A, sometimes
# within half a second, so the screen is read 10 times a second and each panel is taken
# from the frames that still show it.
STAT_LABELS = (("selfdes", "sd"), ("damagegiv", "given"), ("damagetak", "taken"),
               ("kos", "kos"), ("falls", "falls"), ("sds", "sds"))


def stats_panels(n):
    """(left edges, width) of the results panels by number of players (720p)."""
    if n == 2:
        return [193, 697], 385
    if n == 3:
        return [48, 448, 848], 388
    if n == 4:
        return [24 + k * 307 for k in range(4)], 307
    return None, None


def stat_label(text):
    k = key(text)
    for start, name in STAT_LABELS:
        if k == start or (len(start) > 4 and k.startswith(start)):
            return name
    return None


def bigger(img):
    """A small crop at twice the size with a margin: lone digits read much better."""
    if img.size == 0:
        return img
    import cv2
    img = cv2.resize(img, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
    return cv2.copyMakeBorder(img, 10, 10, 20, 20, cv2.BORDER_REPLICATE)


def white_only(img):
    """Only the white digits, black on white (drops logos and coloured backgrounds)."""
    if img.size == 0:
        return img
    out = 255 - (img.min(axis=2) > 185).astype(np.uint8) * 255
    return np.dstack([out] * 3)


def number_text(text):
    """OCR text with full-width digits made plain and its ways of writing 0 and - fixed."""
    import unicodedata
    text = unicodedata.normalize("NFKC", text or "").replace("一", "-").replace("_", "-")
    return re.sub(r"[。oO〇Q()]", "0", text)


def read_number(crops):
    """The first whole number read from any of these crops (each tried as is and white-only)."""
    for crop in crops:
        for f in (white_only, lambda c: c):
            digits = re.sub(r"[^\d-]", "", number_text(read_text(bigger(f(crop)))))
            if m := re.fullmatch(r"-?(\d{1,3})", digits):
                return int(m.group(1))
    return None


def sd_number(n):
    """Self-destructs as read: a logo behind the digit (DK's) can add a digit in front ("20"
    for 0). Nobody self-destructs ten times in a game, so only the last digit counts."""
    return n % 10 if n is not None and n >= 10 else n


ICON_PITCH = 32.5  # px from one stock icon to the next (720p, every layout)
ICON_WIDTH = 20


def count_icons(band):
    """Stock icons in one row of a panel: they sit in a row from the left edge, one every
    ICON_PITCH px. Found as runs of columns that stand out from the row's colour. The
    "ready" sparkles that sweep over a panel as it goes stand out too, but they're thin:
    counting goes slot by slot from the first icon and stops at the first mostly empty slot."""
    if band.size == 0:
        return None
    bg = np.median(band.reshape(-1, 3), axis=0)
    differs = np.abs(band.astype(int) - bg).sum(axis=2) > 90
    per_col = differs.sum(axis=0)
    cols = list(per_col >= max(3, band.shape[0] * 0.25)) + [False]
    runs, start = [], None
    for x, on in enumerate(cols):
        if on and start is None:
            start = x
        elif not on and start is not None:
            if runs and start - runs[-1][1] <= 3:  # a thin gap inside one icon
                runs[-1] = (runs[-1][0], x)
            else:
                runs.append((start, x))
            start = None
    # Dim icons (dark on a dark panel) are no denser than a sparkle, but they stand alone, with
    # empty gaps either side; a sparkle runs on.
    h, base = band.shape[0], np.median(per_col)

    def icon_at(x):
        slot = per_col[max(0, x - 4):x + ICON_WIDTH + 4]
        core = per_col[x + 1:x + ICON_WIDTH - 3]
        gaps = np.concatenate([per_col[max(0, x - 5):max(0, x - 2)], per_col[x + ICON_WIDTH + 1:x + ICON_WIDTH + 4]])
        solid = (slot >= h * 0.4).sum() >= 6  # a bright icon is solid for 6+ columns
        alone = (len(core) > 0 and core.mean() >= base + h * 0.15 and len(gaps) == 6
                 and gaps.max() <= base + h * 0.12)
        return solid or alone

    def icon_near(x):
        """Where the icon about at x starts, or None (icons drift a few px off the pitch)."""
        return next((x + d for d in (0, 1, -1, 2, -2, 3, -3, 4) if x + d >= 0 and icon_at(x + d)), None)

    # The first icon starts one of the first runs near the left edge.
    x = next((a for a, b in runs if b - a >= 6 and a <= 45 and icon_at(a)), None)
    count = 0
    while x is not None:
        count += 1
        x = icon_near(int(round(x + ICON_PITCH)))
    return count


def panel_header(toks, lo, hi, chars):
    """The character and nickname at the top of one results panel."""
    top = [t for t in toks if lo <= t["cx"] < hi and t["cy"] < 180]
    found = find_characters(top, chars)
    used = set().union(*(idx for _, _, idx in found)) if found else set()
    names = [t for i, t in enumerate(top) if i not in used and 110 < t["cy"] < 168
             and not JUNK.match(t["text"].strip()) and len(key(t["text"])) >= 1
             and not re.search(r"global|power|[\d,]{5}", t["text"], re.I)]  # "Global Smash Power"
    return (found[0][0] if len(found) == 1 else None,
            max(names, key=lambda t: t["cy"])["text"].strip() if names else "")


def read_stats_frame(img, n, chars, toks=None):
    """One results-screen frame: {panel index: {character, read, kos, falls, sds, damage}} for
    every panel still showing its stats."""
    lefts, width = stats_panels(n)
    if not lefts:
        return {}
    toks = tokens(img) if toks is None else toks
    out = {}
    for k, lo in enumerate(lefts):
        labels = {}
        for t in toks:
            if lo - 5 <= t["x0"] < lo + width / 2 and (name := stat_label(t["text"])) and name not in labels:
                labels[name] = t
        if "kos" not in labels and {"falls", "sd"} <= set(labels):
            # The panel's header can still cover the "KOs" label for a frame or two while its
            # icons show: the KOs row is the same height as the Falls row, right above it.
            f, sd = labels["falls"], labels["sd"]
            labels["kos"] = dict(f, y0=f["y0"] - (sd["y0"] - f["y0"]), y1=f["y1"] - (sd["y0"] - f["y0"]))
        if not {"kos", "falls", "sd", "given"} <= set(labels):
            continue
        ys = [labels[name]["y0"] for name in ("kos", "falls", "sd", "given")]
        if ys != sorted(ys):
            continue
        x0 = int(labels["kos"]["x0"]) - 4
        x1 = x0 + (282 if n == 4 else 360)

        def between(a, b):
            return img[int(labels[a]["y1"]) + 3:int(labels[b]["y0"]) - 3, x0:x1]
        sd_row = img[int(labels["sd"]["y1"]) + 1:int(labels["given"]["y0"]) - 1]
        top = int(labels["given"]["y1"])
        bottom = int(labels["taken"]["y0"]) if "taken" in labels else top + 40
        damage = next((t["text"] for t in toks if x0 + 100 <= t["cx"] < x1 and top - 4 <= t["cy"] <= bottom + 4
                       and "%" in t["text"]), None)
        damage = re.sub(r"\D", "", number_text(damage.split("%")[0])) if damage else ""
        character, read = panel_header(toks, lo, lo + width, chars)
        out[k] = {"character": character, "read": read,
                  "kos": count_icons(between("kos", "falls")), "falls": count_icons(between("falls", "sd")),
                  "sds": sd_number(read_number([sd_row[:, x1 - 74:x1 - 4], sd_row[:, x1 - 56:x1 - 8]])),
                  "damage": int(damage) if damage else
                  read_number([img[top + 1:bottom - 1, x1 - 140:x1 - 30]])}
    return out or read_stats_numbers(img, n, chars, toks)


def read_stats_numbers(img, n, chars, toks):
    """The "numbers" layout. Its row labels show on one panel only, but the rows line up."""
    lefts, width = stats_panels(n)
    rows = {}
    for t in toks:
        if (name := stat_label(t["text"])) in ("kos", "falls", "sds") and name not in rows:
            rows[name] = int(t["cy"])
    if set(rows) != {"kos", "falls", "sds"} or not rows["kos"] < rows["falls"] < rows["sds"]:
        return {}
    out = {}
    for k, lo in enumerate(lefts):
        hi = int(lo + width)
        kos, falls, sds = (read_number([img[rows[r] - 17:rows[r] + 17, hi - 95:hi - 36]])
                           for r in ("kos", "falls", "sds"))
        if None in (kos, falls, sds):
            continue  # "READY FOR THE NEXT BATTLE"
        sds = sd_number(sds)
        character, read = panel_header(toks, lo, hi, chars)
        out[k] = {"character": character, "read": read, "kos": kos, "falls": falls, "sds": sds, "damage": None}
    return out


def find_results(path, end):
    """About when the results panels show after `end`, or None: the first look (3 a second)
    that has two of their row labels, or "READY FOR THE NEXT BATTLE" (which replaces a panel
    as soon as its player presses A, and stays up). Panels can be gone in a fifth of a second,
    so this is only where read_stats starts going through every frame."""
    for t, img in frames(path, end + 6, 30, 3, 300, 640):
        toks = tokens(img)
        if len({stat_label(x["text"]) for x in toks} - {None}) >= 2:
            return t
        text = " ".join(key(x["text"]) for x in toks)
        if "readyfor" in text or "nextbattle" in text:
            return t
    return None


def slot_names(toks, lo, hi):
    """Text in one panel's column that could be its nickname: kept so a panel whose own frames
    didn't show its name can be matched by the frames around them (it slides in name first)."""
    return [t["text"].strip() for t in toks if lo <= t["cx"] < hi and 2 <= len(key(t["text"])) <= 20
            and not stat_label(t["text"]) and not JUNK.match(t["text"].strip())
            and not re.search(r"ready|battle|replay|damage|destruct|%", t["text"], re.I)]


def agreed(seen, k, field):
    """Whether two of the frames read so far agree on panel k's `field`."""
    values = [s[k][field] for s in seen if k in s and s[k][field] is not None]
    return bool(values) and Counter(values).most_common(1)[0][1] >= 2


def read_stats(path, end, n, chars):
    """Each results panel's stats, left to right: [{character, read, names, kos, falls, sds,
    damage} or None for a panel that went before it could be read], or None without a
    results screen. The screen is read 10 times a second, as it always was; only if a panel
    is still missing numbers is it read again frame by frame (some panels show for just 2 or
    3 frames of a 60 fps recording).
    A number counts once two frames agree. A panel whose player pressed A straight away may
    get only a frame or two: then its last frame is used, but its KOs and falls are marked
    "guessed" (a panel's first frame can still have sparkles that look like a stock icon), and
    fill_stats only keeps guesses when the game's totals add up exactly."""
    lefts, width = stats_panels(n)
    if not lefts or (first := find_results(path, end)) is None:
        return None

    names = [Counter() for _ in range(n)]

    def scan(start, length, fps, gone, earlier=()):
        """[(time, read_stats_frame result)] from `start`, plus `earlier` reads."""
        timed, last = list(earlier), None
        for t, img in frames(path, start, length, fps):
            if last is not None and np.array_equal(img, last):
                continue  # a 30 fps recording: the same frame twice mustn't count as two that agree
            last = img
            toks = tokens(img)
            timed.append((t, read_stats_frame(img, n, chars, toks)))
            for k, lo in enumerate(lefts):
                names[k].update(set(slot_names(toks, lo, lo + width)))
            # The screen often opens on the "numbers" version and turns into the "icons" one
            # (with damage) a second later. Done once every panel has had every number read
            # twice, or has come and gone (`gone` frames without it), or hasn't shown up by
            # 1.5 s after the first look.
            seen = [r for _, r in timed]
            if all(all(agreed(seen, k, f) for f in STAT_FIELDS) or
                   (any(k in s for s in seen) and len(seen) >= gone and not any(k in s for s in seen[-gone:])) or
                   (t > first + 1.5 and not any(k in s for s in seen)) for k in range(n)):
                break
        return timed

    timed = scan(first - 0.7, 4, 10, 3)
    seen = [r for _, r in timed]
    missing = [k for k in range(n) if not all(agreed(seen, k, f) for f in STAT_FIELDS)]
    if missing:
        # Frame by frame, but only where those panels can be: around the looks that saw them,
        # or (never seen) in the second around the first look.
        spans = []
        for k in missing:
            ts = [t for t, r in timed if k in r]
            # a panel seen for long (on the "numbers" version) only needs its last 0.6 s
            spans.append((max(min(ts), max(ts) - 0.6) - 0.15, max(ts) + 0.15) if ts else (first - 0.4, first + 0.8))
        lo_t, hi_t = min(a for a, _ in spans), max(b for _, b in spans)
        timed = scan(lo_t, hi_t - lo_t, 60, 12, [(t, r) for t, r in timed if not lo_t <= t <= hi_t])
        seen = [r for _, r in timed]
    out = []
    for k in range(n):
        reads = [s[k] for s in seen if k in s]
        if not reads:
            out.append(None)
            continue
        panel = {f: vote([r[f] for r in reads]) for f in ("character", "read")}
        panel["names"] = [x for x, _ in names[k].most_common(6)]
        for f in ("kos", "falls", "sds", "damage"):  # vote() skips 0s, so not used here
            values = [r[f] for r in reads if r[f] is not None]
            counts = Counter(values).most_common(1)
            if counts and counts[0][1] >= 2:
                panel[f] = counts[0][0]
            elif values and len(reads) <= 3:
                panel[f] = values[-1]
                if f in ("kos", "falls"):
                    panel["guessed"] = True
            else:
                panel[f] = None
        if all(panel[f] is None for f in STAT_FIELDS):
            out.append(None)
        else:
            out.append(panel)
    return out


def banner_settles(banner, panels):
    """Whether the banner alone says who won (else the results screen is read too)."""
    if not banner:
        return False
    colours = [p["colour"] for p in panels]
    if banner[0] == "team":
        return banner[1] in colours and (None not in colours)
    return [ident(p) for p in panels].count(banner[1]) == 1


def read_game(path, start, end, chars):
    """Everything read about one game (see fill_game for how it's used)."""
    out = {"players": None, "banner": None, "places": None, "ready": None}
    if start is not None:
        out["players"] = read_versus(path, start, chars)
        if out["players"]:
            out["ready"] = read_ready(path, start, chars)
    # A Mii's own name can be on the victory banner and the results screen too.
    chars = chars.with_fighters(p["char_read"] for p in out["players"] or [] if p.get("char_read"))
    if end is not None:
        out["banner"] = read_banner(path, end, chars)
        if out["players"] and not banner_settles(out["banner"], out["players"]):
            out["places"] = read_places(path, end, len(out["players"]), chars)
        if out["players"]:
            out["stats"] = read_stats(path, end, len(out["players"]), chars)
    return out


def read_all(path, games, on_progress=None):
    """Readings for a list of games (dicts with "start" and "end"), in the same order.
    on_progress(done, total) is called after each game."""
    chars = Characters(site_games().CHARACTERS)
    out = []
    for i, g in enumerate(games):
        try:
            out.append(read_game(path, g.get("start"), g.get("end"), chars))
        except Exception as e:  # one game that can't be read shouldn't lose all the others
            print(f"\n  Game {i + 1} couldn't be read ({e}); left empty.")
            out.append(None)
        if on_progress:
            on_progress(i + 1, len(games))
    return out


# ---------------------------------------------------------------------------
# Readings -> the site's games
# ---------------------------------------------------------------------------
def roster_spellings(roster_json):
    """{spelling: name} from the site's roster.json: every name, plus the on-screen spellings
    people confirmed for it (its "aliases")."""
    out = {}
    for name, entry in ((roster_json or {}).get("players") or {}).items():
        out[name] = name
        for alias in entry.get("aliases") or []:
            out.setdefault(alias, name)
    return out


def interpret(reading, roster):
    """A reading as the site would store the game: {mode, players, winner}, or None."""
    panels = reading.get("players")
    if not panels or not 2 <= len(panels) <= 4:
        return None
    n = len(panels)
    players = []
    for p in panels:
        name = match_name(p["read"], roster) if p["read"] else None
        char_read = p.get("char_read") or ""
        row = {"name": name or "", "character": p["character"] or p.get("mii") or ""}
        if char_read:  # the name on screen wasn't a fighter (a Mii's own name)
            row["char_read"] = char_read[:40]
        if not name and p["read"]:
            row["read"] = p["read"][:40]
        players.append(row)
    for k in random_picks(reading.get("ready"), panels) or ():
        players[k]["random"] = True
    for p in players:  # two panels read as the same person: trust neither
        if p["name"] and sum(q["name"].lower() == p["name"].lower() for q in players) > 1:
            p["read"], p["name"] = p["name"], ""

    colours = [p["colour"] for p in panels]
    counts = Counter(colours)
    if n == 2:
        mode = "1v1"
    elif n == 3:
        mode = "ffa"
    elif None not in counts and sorted(counts.values()) == [2, 2]:
        mode = "teams"
    elif None not in counts and len(counts) == 4:
        mode = "ffa"
    else:
        return None  # 4 players, colours unclear: can't tell teams from free-for-all
    side = {}
    if mode == "teams":  # the site's two sides are "red" and "blue"
        pair = sorted(counts, key=colours.index)
        # A red or blue team keeps its colour; the other team (yellow, green) takes the free side.
        keep = [c for c in pair if c in ("red", "blue")]
        if len(keep) == 2:
            side = {c: c for c in pair}
        elif keep:
            other = next(c for c in pair if c not in keep)
            side = {keep[0]: keep[0], other: "blue" if keep[0] == "red" else "red"}
        else:
            side = {pair[0]: "red", pair[1]: "blue"}
        for p, c in zip(players, colours):
            p["team"] = side[c]

    winner = None
    banner, places = reading.get("banner"), reading.get("places")
    if banner and banner[0] == "team":
        if mode == "teams" and banner[1] in side:
            winner = {"team": side[banner[1]]}
        elif mode != "teams" and colours.count(banner[1]) == 1:  # "teams of one"
            winner = {"player": colours.index(banner[1])}
    elif banner and banner[0] == "character":
        idx = [k for k, p in enumerate(panels) if ident(p) == banner[1]]
        if len(idx) == 1:
            winner = {"team": players[idx[0]]["team"]} if mode == "teams" else {"player": idx[0]}
    if winner is None and places and len(places) == n:
        firsts = [k for k, pl in enumerate(places) if pl == 1]
        if mode == "teams":
            teams = {players[k]["team"] for k in firsts}
            winner = {"team": teams.pop()} if len(teams) == 1 else None
        elif len(firsts) == 1:
            winner = {"player": firsts[0]}
    return {"mode": mode, "players": players, "winner": winner}


def fill_game(game, reading, roster):
    """Fill in one game (a dict as in games.json) from its reading, without changing anything
    people entered. Returns True if anything was filled in."""
    got = interpret(reading, roster) if reading else None
    if not got:
        return False
    if not game.get("players"):
        game.update(got)
        fill_stats(game, reading.get("stats"), roster)
        return True
    return fill_people(game, got) | fill_stats(game, reading.get("stats"), roster)


STAT_FIELDS = ("kos", "falls", "sds", "damage")


def stats_add_up(stats):
    """Every fall is someone's KO or a self-destruct, so KOs + SDs = falls over all panels.
    Only used on games with numbers guessed from a single frame: the screen itself doesn't
    always add up (Dec 15 game 5), so numbers two frames agree on are trusted as they are.
    True when it can't be checked (a panel without KOs or falls)."""
    if not stats or any(p is None or p.get("kos") is None or p.get("falls") is None for p in stats):
        return True
    return sum(p["falls"] for p in stats) == sum(p["kos"] for p in stats) + sum(p.get("sds") or 0 for p in stats)


def drop_guesses(stats):
    """The stats without KOs and falls that were guessed from a single frame."""
    return [dict(p, kos=None, falls=None, guessed=False) if p and p.get("guessed") else p for p in stats]


PORT = re.compile(r"^(p[1-4]|[1-4]p)(?=.)", re.I)


def panel_names(stats, roster):
    """The roster name each results panel belongs to (or None): its nickname as read (also
    without a "P4" stuck to the front), else the likeliest text seen in its column around the
    screen, if no other panel has that name."""
    def first_match(texts):
        for read in texts:
            for r in (read, PORT.sub("", read)):
                if r and (name := match_name(r, roster)):
                    return name
        return None
    own = [first_match([p.get("read") or ""]) if p else None for p in stats]
    out = list(own)
    for k, p in enumerate(stats):
        if p and not own[k]:
            guess = first_match(p.get("names") or [])
            out[k] = guess if guess and guess.lower() not in {x.lower() for x in own if x} else None
    names = [x.lower() for x in out if x]
    return [x if x and names.count(x.lower()) == 1 else None for x in out]


def sides_add_up(stats, rows):
    """With two sides (a 1v1, or two teams), one side's KOs + the other side's SDs are the
    other side's falls. Like stats_add_up, only used to check single-frame guesses."""
    if any(p is None or r is None or p.get("kos") is None or p.get("falls") is None for p, r in zip(stats, rows)):
        return True
    side = [(r.get("team") or "") if len(rows) > 2 else id(r) for r in rows]
    if len(set(side)) != 2 or "" in side:
        return True
    a, b = set(side)
    total = lambda s_, f: sum(p.get(f) or 0 for p, x in zip(stats, side) if x == s_)
    return all(total(them, "falls") == total(us, "kos") + total(them, "sds") for us, them in ((a, b), (b, a)))


def fill_stats(game, stats, roster):
    """Put each results panel's KOs, falls, SDs and damage on its player in `game`, matched by
    the panel's nickname, else by a character only one player has. Never overwrites a number
    that's already there. Returns True if anything was filled in.
    KOs and falls guessed from a single frame are only kept if the game's numbers add up
    exactly (stats_add_up, sides_add_up)."""
    if not stats:
        return False
    players = game.get("players") or []
    rows = []
    for panel, name in zip(stats, panel_names(stats, roster)):
        found = [p for p in players if panel and name and (p.get("name") or "").lower() == name.lower()]
        if panel and not found and panel.get("character"):
            found = [p for p in players if p.get("character") == panel["character"]]
            if len(found) != 1 or [q["character"] for q in stats if q].count(panel["character"]) != 1:
                found = []
        rows.append(found[0] if len(found) == 1 else None)

    if any(p and p.get("guessed") for p in stats) and not (stats_add_up(stats) and sides_add_up(stats, rows)):
        stats = drop_guesses(stats)
    changed = False
    for panel, row in zip(stats, rows):
        if not panel or row is None:
            continue
        for f in STAT_FIELDS:
            if panel.get(f) is not None and row.get(f) in (None, ""):
                row[f] = panel[f]
                changed = True
    return changed


def fill_people(game, got):
    """People already said who played: only add missing characters for the players whose
    names match, and the winner if it's clear which of their rows that is."""
    changed = False
    by_name = {p["name"].lower(): p for p in got["players"] if p["name"]}
    for p in game["players"]:
        match = by_name.get((p.get("name") or "").lower())
        if match and not p.get("character") and match.get("char_read") and not p.get("char_read"):
            p["char_read"] = match["char_read"]
            changed = True
        if match and not p.get("character") and match["character"]:
            p["character"] = match["character"]
            changed = True
        if match and match.get("random") and "random" not in p:
            p["random"] = True
            changed = True
    w = got["winner"]
    if not game.get("winner") and w and game.get("mode") == got["mode"]:
        if "team" in w and game["mode"] == "teams":
            names = {p["name"].lower() for p in got["players"] if p.get("team") == w["team"] and p["name"]}
            mine = {p.get("team") for p in game["players"] if (p.get("name") or "").lower() in names}
            if len(mine) == 1:
                game["winner"] = {"team": mine.pop()}
                changed = True
        elif "player" in w:
            name = got["players"][w["player"]]["name"].lower()
            idx = [k for k, p in enumerate(game["players"]) if name and (p.get("name") or "").lower() == name]
            if len(idx) == 1:
                game["winner"] = {"player": idx[0]}
                changed = True
    return changed


def fill_games(games, readings, roster, duration=None):
    """Fill in a list of games (in place) from their readings (same order). Each filled game
    is checked with the site's own rules; one that wouldn't pass is left as it was.
    Returns how many games got something."""
    gm = site_games()
    filled = 0
    for number, (game, reading) in enumerate(zip(games, readings), start=1):
        before = json.loads(json.dumps({k: game.get(k) for k in ("mode", "players", "winner")}))
        if not fill_game(game, reading, roster):
            continue
        try:
            game.update({k: v for k, v in gm.clean(game, duration, number).items() if k in before})
            filled += 1
        except (ValueError, TypeError):
            game.update(before)
    return filled


def describe(game):
    """'Sam (Kirby), ? read as "Mark" (Pikachu); winner Sam' for the log."""
    def who(p):
        name = p.get("name") or (f'? read as "{p["read"]}"' if p.get("read") else "?")
        char = p.get("character") or (f'? read as "{p["char_read"]}"' if p.get("char_read") else "?")
        stats = (f" {p['kos']} KO/{p.get('falls', '?')} falls" if p.get("kos") is not None else "") + \
            (f" {p['damage']:g}%" if p.get("damage") is not None else "")
        return f"{name} ({char})" + (f" [{p['team']}]" if p.get("team") else "") + stats
    players = ", ".join(who(p) for p in game.get("players") or [])
    if not players:
        return "nothing read"
    w = game.get("winner") or {}
    if "team" in w:
        winner = f"{w['team']} team"
    elif w.get("player") is not None:
        winner = who(game["players"][w["player"]]).split(" (")[0]
    else:
        winner = "?"
    return f"{game.get('mode')}: {players}; winner {winner}"


if __name__ == "__main__":
    import sys
    recording = sys.argv[1]
    if len(sys.argv) > 2:  # a session.json (from the bucket, or the site's /api/sessions/<id>)
        session = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
        games = site_games().from_markers(session.get("markers"))
    else:
        import detect_games
        games = site_games().from_markers(detect_games.detect(recording, 0)[0])
    readings = read_all(recording, games, on_progress=lambda d, t: print(f"  read {d} of {t} game(s)", flush=True))
    print(f"Filled in {fill_games(games, readings, {})} of {len(games)} game(s):")
    for i, g in enumerate(games, start=1):
        print(f"  Game {i}: {describe(g)}")
