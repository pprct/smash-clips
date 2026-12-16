"""Link previews: what iMessage, Discord etc. show for a shared session or game link.

Chat apps fetch the link without logging in and read its <meta property="og:..."> tags.
They never see the part after "#", so the site's own addresses (/#/s/<id>) all look like
the login page to them. /s/<id> and /s/<id>/<game number> are plain addresses that answer
with those tags and then send the browser on to the session (where the login still applies).

Shown to anyone with the link, logged in or not: the session title, the number of games,
who played (and as whom, for one game), and one still frame from the game.
"""
import asyncio
import html
import json
import logging
from pathlib import Path

from . import games as gm
from . import pieces as pc

log = logging.getLogger("smashclips")

STILL_AT = 0.4  # how far into the game the preview still is taken (a bit before the middle: mid-fight)


def game_windows(games):
    """[(number, game, start)] in the order the site numbers them (Game 1, Game 2, ...)."""
    return [(i + 1, g, g.get("start") if g.get("start") is not None else lo)
            for i, (g, lo, _hi) in enumerate(gm.game_windows(games))]


def pick_game(games, number):
    """The game a link points at: its number on the site, or None."""
    for n, g, start in game_windows(games):
        if n == number:
            return n, g, start
    return None


def _player_text(p):
    name, char = (p.get("name") or "").strip(), (p.get("character") or "").strip()
    if name and char:
        return f"{name} ({char})"
    return name or char


def matchup(g):
    """"Sam (Pikachu) vs Alex (Fox)". No winners: a preview is a fun thing to share."""
    ps = [p for p in g.get("players") or [] if p.get("name") or p.get("character")]
    if not ps:
        return ""
    if g.get("mode") == "teams":
        teams = []
        for t in ("red", "blue"):
            names = [p.get("name") or p.get("character") for p in ps if p.get("team") == t]
            if names:
                teams.append(" & ".join(names))
        if len(teams) == 2:
            return " vs ".join(teams)
    return (" · " if g.get("mode") == "ffa" else " vs ").join(_player_text(p) for p in ps)


def session_players(games, players):
    """Who played, most games first."""
    count = {}
    for g in games:
        for name in {p["name"] for p in g.get("players") or [] if p.get("name")}:
            count[name] = count.get(name, 0) + 1
    names = sorted(count, key=lambda n: -count[n])
    return names + [n for n in players or [] if n not in count]


def still_time(games, game=None):
    """Session time for the preview still: part way into the game (the first game for a session)."""
    if game is None:
        wins = [(g, s) for _n, g, s in game_windows(games) if s is not None]
        if not wins:
            return None
        game, start = wins[0]
    else:
        start = game.get("start")
        if start is None:
            return None
    end = game.get("end")
    return start + (end - start) * STILL_AT if end and end > start else start + 20


def page(*, title, description, url, image_url, go_to):
    """The tiny page chat apps read. Browsers run the script and go straight to the session."""
    e = lambda s: html.escape(str(s), quote=True)
    image = (f'<meta property="og:image" content="{e(image_url)}">\n'
             f'<meta name="twitter:card" content="summary_large_image">\n') if image_url else ""
    return f"""<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<title>{e(title)}</title>
<meta property="og:site_name" content="Smash Clips">
<meta property="og:type" content="website">
<meta property="og:title" content="{e(title)}">
<meta property="og:description" content="{e(description)}">
<meta property="og:url" content="{e(url)}">
<meta name="description" content="{e(description)}">
{image}<meta name="robots" content="noindex">
<link rel="icon" href="/static/favicon.svg?v=2" type="image/svg+xml">
<script>location.replace({_js_string(go_to)});</script>
</head><body style="background:#0d1117;color:#c9cdd8;font-family:system-ui">
<p><a href="{e(go_to)}" style="color:#58a6ff">{e(title)}</a></p>
</body></html>"""


def _js_string(s):
    return json.dumps(s).replace("<", "\\u003c")  # safe inside <script>


async def make_still(url, seek, out: Path):
    """One 1200-wide JPEG from the video at url, seek seconds in. Returns out, or None."""
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp.jpg")
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", f"{max(0.0, seek):.2f}", "-i", url,
        "-frames:v", "1", "-vf", "scale=1200:-2",
        "-q:v", "4", str(tmp),
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
    try:
        _out, err = await asyncio.wait_for(proc.communicate(), 20)
    except asyncio.TimeoutError:
        proc.kill()
        log.warning("preview still timed out: %s", out.name)
        return None
    if proc.returncode != 0 or not tmp.exists():
        log.warning("preview still failed: %s: %s", out.name, err.decode(errors="replace")[-300:])
        tmp.unlink(missing_ok=True)
        return None
    tmp.replace(out)
    return out


def video_at(session, t, presign):
    """(url, seek) of the stored video holding session time t."""
    p = pc.covering(session, t, t)[0]
    if not p.get("key"):
        return None, 0
    return presign(p["key"]), t - float(p["start"])
