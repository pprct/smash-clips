"""Sweat mode's shield-safety quiz: a weekly pool of moves from ultimateframedata.com.

Once a week (on the first request or hourly check after the ISO week changes) the server reads a
few random character pages from ultimateframedata.com, keeps moves that have one whole-number
on-shield advantage and a hitbox GIF, downloads those GIFs and turns them into small looping
MP4s with ffmpeg. Everything is cached on the server's own scratch disk (WORK_DIR/framequiz),
not in the clip bucket, so visitors never hit their site directly.

Frame data and hitbox GIFs: ultimateframedata.com (MetalMusicMan, Zeckemyro). Credited in the quiz.
"""
import json
import logging
import random
import re
import shutil
import subprocess
import threading
import time
import urllib.request
from datetime import date
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlparse

log = logging.getLogger("smashclips.framequiz")

SITE = "https://ultimateframedata.com/"
USER_AGENT = "smash-clips weekly quiz (small private friends site; caches weekly)"
POOL_SIZE = 20          # moves per week
PER_CHARACTER = 2       # at most this many moves from one character
MAX_PAGES = 30          # character pages read per refresh, at most
PAUSE = 1.0             # seconds between requests to their server
TOLERANCE = 2           # a guess within this many frames counts
RETRY_SECONDS = 3600    # after a failed refresh, wait this long before trying again
SINGLE = re.compile(r"^[+-]?\d+$")
FIELDS = {"movename", "advantage", "startup", "activeframes"}
# Pages on the site that aren't characters.
NOT_CHARACTERS = {"", "smash", "sf6", "stats", "index", "about", "patchnotes", "glossary"}


def week_label(today=None):
    y, w, _ = (today or date.today()).isocalendar()
    return f"{y}-W{w:02d}"


def week_start(label):
    y, w = label.split("-W")
    return date.fromisocalendar(int(y), int(w), 1)


# ---------------------------------------------------------------------------
# Parsing a character page
# ---------------------------------------------------------------------------
class _MoveParser(HTMLParser):
    """Collects each div.movecontainer's fields and hitbox GIF paths."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.moves = []
        self.title = ""
        self._in_title = False
        self._depth = 0          # div nesting depth
        self._move = None        # current move dict
        self._move_depth = 0
        self._field = None       # (name, depth) while inside a field div
        self._text = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        classes = set((a.get("class") or "").split())
        if tag == "title":
            self._in_title = True
        if tag == "div":
            self._depth += 1
            if "movecontainer" in classes:
                self._move, self._move_depth = {"gifs": []}, self._depth
            elif self._move is not None and self._field is None:
                hit = classes & FIELDS
                if hit:
                    self._field, self._text = (hit.pop(), self._depth), []
        elif tag == "a" and self._move is not None and "hitboximg" in classes:
            src = a.get("data-featherlight") or ""
            if src.lower().endswith(".gif"):
                self._move["gifs"].append(src)

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        if tag != "div":
            return
        if self._field and self._field[1] == self._depth:
            self._move[self._field[0]] = " ".join("".join(self._text).split())
            self._field = None
        if self._move is not None and self._move_depth == self._depth:
            self.moves.append(self._move)
            self._move = None
        self._depth -= 1

    def handle_data(self, data):
        if self._field:
            self._text.append(data)
        if self._in_title:
            self.title += data


def parse_moves(html, page_url):
    """Quiz-ready moves on one character page: [{move, advantage, gif (absolute URL)}]."""
    p = _MoveParser()
    p.feed(html)
    out = []
    for m in p.moves:
        adv = (m.get("advantage") or "").replace("−", "-").strip()
        if not SINGLE.match(adv) or not m["gifs"] or not m.get("movename"):
            continue
        if int(adv) > 0:  # plus on shield is rare (projectiles); left out so every answer is 0 or minus
            continue
        out.append({"move": m["movename"], "advantage": int(adv), "gif": urljoin(page_url, m["gifs"][0])})
    return out, p.title


def character_name(slug, title=""):
    """'captain_falcon' -> 'Captain Falcon'. Prefers the page title's first part if it looks like a name."""
    t = re.split(r"[|\-–—]", title)[0].strip() if title else ""
    if t and len(t) <= 30 and "frame" not in t.lower():
        return t
    return " ".join(w.capitalize() for w in re.split(r"[_\-]+", slug) if w)


# ---------------------------------------------------------------------------
# Fetching
# ---------------------------------------------------------------------------
def _get(url, limit=15_000_000):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read(limit)


def character_slugs():
    """Character page names, from the sitemap (falling back to links on the Smash index page)."""
    slugs = set()
    try:
        xml = _get(urljoin(SITE, "sitemap.xml")).decode("utf-8", "replace")
        for loc in re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", xml):
            u = urlparse(loc)
            parts = [x for x in u.path.split("/") if x]
            if u.netloc.endswith("ultimateframedata.com") and len(parts) == 1:
                slugs.add(parts[0].removesuffix(".php").removesuffix(".html"))
    except Exception as e:  # noqa: BLE001 - fall back below
        log.warning("framequiz: sitemap failed: %s", e)
    if not slugs:
        html = _get(urljoin(SITE, "smash")).decode("utf-8", "replace")
        for href in re.findall(r'href="(/?[a-z0-9_]+)"', html):
            slugs.add(href.strip("/"))
    return sorted(s for s in slugs if s.lower() not in NOT_CHARACTERS)


def _to_mp4(gif, mp4):
    """Small looping video (a 1 MB GIF is usually ~100 KB as MP4). False if ffmpeg can't."""
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(gif), "-movflags", "+faststart",
             "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
             "-c:v", "libx264", "-crf", "26", "-preset", "veryfast", "-an", str(mp4)],
            check=True, timeout=120)
        return mp4.exists() and mp4.stat().st_size > 0
    except Exception as e:  # noqa: BLE001
        log.warning("framequiz: ffmpeg failed for %s: %s", gif.name, e)
        return False


def build_pool(dest: Path, week: str, rng=random):
    """Fetch a new week's moves into dest (a fresh folder). Returns the pool dict."""
    dest.mkdir(parents=True, exist_ok=True)
    slugs = character_slugs()
    rng.shuffle(slugs)
    moves, pages = [], 0
    for slug in slugs:
        if len(moves) >= POOL_SIZE or pages >= MAX_PAGES:
            break
        time.sleep(PAUSE)
        pages += 1
        url = urljoin(SITE, slug)
        try:
            found, title = parse_moves(_get(url).decode("utf-8", "replace"), url)
        except Exception as e:  # noqa: BLE001
            log.warning("framequiz: %s failed: %s", url, e)
            continue
        rng.shuffle(found)
        for m in found[:PER_CHARACTER]:
            if len(moves) >= POOL_SIZE:
                break
            mid = f"{len(moves):02d}{rng.randrange(16**6):06x}"
            gif = dest / f"{mid}.gif"
            try:
                time.sleep(PAUSE)
                gif.write_bytes(_get(m["gif"]))
            except Exception as e:  # noqa: BLE001
                log.warning("framequiz: GIF %s failed: %s", m["gif"], e)
                continue
            mp4 = dest / f"{mid}.mp4"
            if _to_mp4(gif, mp4):
                gif.unlink(missing_ok=True)
                media = mp4.name
            else:
                media = gif.name
            moves.append({"id": mid, "character": character_name(slug, title), "move": m["move"],
                          "advantage": m["advantage"], "media": media, "page": url})
    pool = {"week": week, "fetched": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "moves": moves}
    (dest / "pool.json").write_text(json.dumps(pool, indent=1))
    log.info("framequiz: %s ready, %d moves from %d pages", week, len(moves), pages)
    return pool


# ---------------------------------------------------------------------------
# The weekly pool, kept in memory and on disk
# ---------------------------------------------------------------------------
class Quiz:
    def __init__(self, root: Path):
        self.root = root
        self.pool = None
        self.dir = None
        self._lock = threading.Lock()
        self._busy = False
        self._failed_at = 0.0
        self._load_latest()

    def _load_latest(self):
        try:
            weeks = sorted(p for p in self.root.iterdir() if p.is_dir() and (p / "pool.json").exists())
        except FileNotFoundError:
            return
        for d in reversed(weeks):
            try:
                pool = json.loads((d / "pool.json").read_text())
            except Exception:  # noqa: BLE001
                continue
            if pool.get("moves"):
                self.pool, self.dir = pool, d
                return

    def ensure_fresh(self):
        """Starts a background refresh if this week's pool isn't there yet. Never blocks."""
        week = week_label()
        with self._lock:
            if (self.pool and self.pool.get("week") == week) or self._busy:
                return
            if time.time() - self._failed_at < RETRY_SECONDS:
                return
            self._busy = True
        threading.Thread(target=self._refresh, args=(week,), daemon=True).start()

    def _refresh(self, week):
        dest = self.root / week
        try:
            shutil.rmtree(dest, ignore_errors=True)
            pool = build_pool(dest, week)
            if len(pool["moves"]) < 3:
                raise RuntimeError(f"only {len(pool['moves'])} moves found")
            with self._lock:
                self.pool, self.dir = pool, dest
            for old in self.root.iterdir():  # keep only this week's cache
                if old.is_dir() and old != dest:
                    shutil.rmtree(old, ignore_errors=True)
        except Exception as e:  # noqa: BLE001 - keep last week's pool and try again later
            log.warning("framequiz: refresh for %s failed: %s", week, e)
            self._failed_at = time.time()
            if dest != self.dir:
                shutil.rmtree(dest, ignore_errors=True)
        finally:
            self._busy = False

    def _find(self, mid):
        pool = self.pool
        return next((m for m in (pool or {}).get("moves", []) if m["id"] == mid), None), self.dir

    def question(self, avoid=""):
        self.ensure_fresh()
        pool = self.pool
        if not pool or not pool.get("moves"):
            return {"ready": False}
        usable = [m for m in pool["moves"] if m["advantage"] <= 0]  # pools fetched before plus moves were skipped
        if not usable:
            return {"ready": False}
        choices = [m for m in usable if m["id"] != avoid] or usable
        m = random.choice(choices)
        return {"ready": True, "id": m["id"], "character": m["character"], "move": m["move"],
                "media": f"/api/quiz/media/{m['id']}", "kind": "video" if m["media"].endswith(".mp4") else "image",
                "week_of": week_start(pool["week"]).isoformat(), "count": len(pool["moves"]),
                "tolerance": TOLERANCE, "source": m.get("page") or SITE}

    def answer(self, mid, guess):
        m, _ = self._find(mid)
        if not m:
            return None
        return {"correct": abs(guess - m["advantage"]) <= TOLERANCE, "answer": m["advantage"]}

    def media_path(self, mid):
        m, d = self._find(mid)
        return (d / m["media"]) if m and d else None
