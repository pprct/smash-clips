"""Games inside a session: when each starts and ends, its name, players, characters, winner.

Stored per session as sessions/<id>/games.json:
  {"version": 3, "updated_at": "...", "games": [game, ...]}
Every save also keeps a copy in sessions/<id>/games-history/<version>.json, so a bad edit
can be undone. Until someone edits a session, its games come from the markers the uploader
found (countdown / "GAME!").

A game:
  {"id": "g1a2b3c",
   "name": "Winners finals",            # "" = shown as "Game N"
   "start": 30.6, "end": 156.6,          # seconds; either can be null if unknown
   "mode": "1v1" | "ffa" | "teams",      # 2 players = 1v1, 3 = ffa, 4 = teams (default) or ffa
   "players": [{"name": "Sam", "character": "Kirby", "team": "red", "kos": 3}, ...],   # 0-4 players
                                         # optional, read off the results screen by the uploader
                                         # (not entered on the site): kos (KOs this player
                                         # scored), falls (times KO'd), sds (self-destructs),
                                         # damage (percent they dealt)
   "winner": {"player": 0} | {"team": "red"} | null}
"""
import secrets

# Every fighter in Super Smash Bros. Ultimate, base game and all DLC.
CHARACTERS = [
    "Mario", "Donkey Kong", "Link", "Samus", "Dark Samus", "Yoshi", "Kirby", "Fox", "Pikachu",
    "Luigi", "Ness", "Captain Falcon", "Jigglypuff", "Peach", "Daisy", "Bowser", "Ice Climbers",
    "Sheik", "Zelda", "Dr. Mario", "Pichu", "Falco", "Marth", "Lucina", "Young Link", "Ganondorf",
    "Mewtwo", "Roy", "Chrom", "Mr. Game & Watch", "Meta Knight", "Pit", "Dark Pit",
    "Zero Suit Samus", "Wario", "Snake", "Ike", "Pokémon Trainer", "Diddy Kong", "Lucas", "Sonic",
    "King Dedede", "Olimar", "Lucario", "R.O.B.", "Toon Link", "Wolf", "Villager", "Mega Man",
    "Wii Fit Trainer", "Rosalina & Luma", "Little Mac", "Greninja", "Mii Brawler",
    "Mii Swordfighter", "Mii Gunner", "Palutena", "Pac-Man", "Robin", "Shulk", "Bowser Jr.",
    "Duck Hunt", "Ryu", "Ken", "Cloud", "Corrin", "Bayonetta", "Inkling", "Ridley", "Simon",
    "Richter", "King K. Rool", "Isabelle", "Incineroar", "Piranha Plant", "Joker", "Hero",
    "Banjo & Kazooie", "Terry", "Byleth", "Min Min", "Steve", "Sephiroth", "Pyra / Mythra",
    "Kazuya", "Sora",
]
_BY_KEY = {c.lower(): c for c in CHARACTERS}
TEAMS = ("red", "blue")
MAX_PLAYERS = 4


def new_id():
    return "g" + secrets.token_hex(4)


def from_markers(markers):
    """First draft of a session's games from the uploader's game_start/game_end markers."""
    games, open_game = [], None
    for m in sorted(markers or [], key=lambda m: m.get("time", 0)):
        if m.get("kind") == "game_start":
            open_game = {"id": new_id(), "name": "", "start": float(m["time"]), "end": None,
                         "mode": "1v1", "players": [], "winner": None}
            games.append(open_game)
        elif m.get("kind") == "game_end":
            if open_game is not None:
                open_game["end"] = float(m["time"])
                open_game = None
            else:  # recording started mid-game, or the countdown wasn't found
                games.append({"id": new_id(), "name": "", "start": None, "end": float(m["time"]),
                              "mode": "1v1", "players": [], "winner": None})
    for g in games:  # remembered so Reset can put the times back
        g["detected"] = {"start": g["start"], "end": g["end"]}
    return games


def attach_detected(games, markers, tolerance=60):
    """Games saved before Reset existed don't know their detected times: match each one to the
    detected game whose start (or end) is closest, within `tolerance` seconds."""
    found = from_markers(markers)
    for g in games:
        if "detected" in g:
            continue
        def gap(d):
            pairs = [(g.get(k), d["detected"][k]) for k in ("start", "end")]
            gaps = [abs(a - b) for a, b in pairs if a is not None and b is not None]
            return min(gaps) if gaps else float("inf")
        best = min(found, key=gap, default=None)
        if best is not None and gap(best) <= tolerance:
            g["detected"] = best["detected"]
            found.remove(best)
    return games


def clean_session_players(names):
    """This session's player list: unique (ignoring case), trimmed, in the order given."""
    out, seen = [], set()
    for n in names or []:
        n = str(n or "").strip()[:40]
        if n and n.lower() not in seen:
            seen.add(n.lower())
            out.append(n)
    return out[:64]


def character(name):
    """Canonical character name ('' if none). Raises ValueError for unknown names."""
    name = (name or "").strip()
    if not name:
        return ""
    key = name.lower()
    if key not in _BY_KEY:
        raise ValueError(f"Unknown character: {name!r}")
    return _BY_KEY[key]


def clean(game, duration, number):
    """Validate one game from the browser; returns a tidy copy or raises ValueError."""
    label = (str(game.get("name") or "").strip()[:60]) or f"Game {number}"

    def time(key):
        v = game.get(key)
        if v is None or v == "":
            return None
        v = round(float(v), 3)
        if v < 0 or (duration and v > duration + 1):
            raise ValueError(f"{label}: {key} time is outside the recording.")
        return v

    start, end = time("start"), time("end")
    if start is not None and end is not None and end <= start:
        raise ValueError(f"{label}: the end must be after the start.")

    if not isinstance(game.get("players") or [], list):
        raise ValueError(f"{label}: players must be a list.")
    players = []
    for p in (game.get("players") or [])[:MAX_PLAYERS + 1]:
        if not isinstance(p, dict):
            raise ValueError(f"{label}: each player must be an object.")
        name = str(p.get("name") or "").strip()[:40]
        char = character(p.get("character"))
        # What the uploader read on screen for this player (kept so the Games tab can ask
        # "Who's this?" while the name is empty, and so the roster learns that spelling).
        read = str(p.get("read") or "").strip()[:40]
        # The fighter's name as read on screen when it isn't a fighter: a Mii shows its own
        # name ("1332"). Kept so the Games tab can ask "Which fighter?", and so the roster
        # learns which fighter that name is.
        char_read = str(p.get("char_read") or "").strip()[:40]
        if name or char or read or char_read:  # rows left completely empty are dropped
            team = p.get("team")
            players.append({"name": name, "character": char, "team": team if team in TEAMS else None})
            if read:
                players[-1]["read"] = read
            if char_read:
                players[-1]["char_read"] = char_read
            if p.get("random") is True and char:  # picked Random; `character` is what they got
                players[-1]["random"] = True
            # KOs scored, times KO'd ("falls") and self-destructs, from the results screen
            for field, what in (("kos", "KOs"), ("falls", "Falls"), ("sds", "Self-destructs")):
                if p.get(field) not in (None, ""):
                    v = int(p[field])
                    if not 0 <= v <= 99:
                        raise ValueError(f"{label}: {what} must be between 0 and 99.")
                    players[-1][field] = v
            if p.get("damage") not in (None, ""):  # percent dealt, for Stats records
                damage = round(float(p["damage"]), 1)
                if not 0 <= damage <= 9999:
                    raise ValueError(f"{label}: damage must be between 0 and 9999%.")
                players[-1]["damage"] = damage
    names = [p["name"].lower() for p in players if p["name"]]
    if len(names) != len(set(names)):
        raise ValueError(f"{label}: the same player is in the game twice.")
    if len(players) > MAX_PLAYERS:
        raise ValueError(f"{label}: at most {MAX_PLAYERS} players.")

    n = len(players)
    mode = "1v1" if n <= 2 else "ffa" if n == 3 else ("ffa" if game.get("mode") == "ffa" else "teams")
    if mode == "teams":
        for i, p in enumerate(players):  # default: first two Red, last two Blue
            p["team"] = p["team"] if p["team"] in TEAMS else TEAMS[0 if i < 2 else 1]
        if len({p["team"] for p in players}) < 2:
            raise ValueError(f"{label}: teams need players on both Red and Blue.")
    else:
        for p in players:
            p.pop("team", None)

    winner = game.get("winner") or None
    if winner and not isinstance(winner, dict):
        winner = None
    if winner:
        if mode == "teams" and winner.get("team") in {p["team"] for p in players}:
            winner = {"team": winner["team"]}
        elif mode != "teams" and isinstance(winner.get("player"), int) and 0 <= winner["player"] < n:
            winner = {"player": winner["player"]}
        else:
            winner = None

    out = {"id": str(game.get("id") or new_id())[:20], "name": str(game.get("name") or "").strip()[:60],
           "start": start, "end": end, "mode": mode, "players": players, "winner": winner}
    det = game.get("detected")
    if isinstance(det, dict):  # keep the detected times (for Reset), if they're sane
        try:
            out["detected"] = {k: (None if det.get(k) is None else round(float(det[k]), 3)) for k in ("start", "end")}
        except (TypeError, ValueError):
            pass
    return out


CLIP_LEAD = 5  # a clip starting up to this many seconds before a game's start belongs to it


def game_windows(games):
    """(game, from, to) for each game: a clip starting in [from, to) belongs to that game.
    Same rule as gameForClip() in static/games.js. A game without a start begins at the
    previous game's end; a game without an end lasts until the next game."""
    ordered = sorted(games, key=lambda g: g["start"] if g.get("start") is not None else (g.get("end") or 0))
    out, prev_end = [], 0.0
    for i, g in enumerate(ordered):
        lo = g["start"] - CLIP_LEAD if g.get("start") is not None else prev_end
        out.append([g, max(0.0, lo), g.get("end")])
        if g.get("end") is not None:
            prev_end = g["end"]
    for i, w in enumerate(out):  # no end: until the next game begins
        if w[2] is None:
            w[2] = out[i + 1][1] if i + 1 < len(out) else float("inf")
    return out


def game_for(games, t):
    """The game a clip starting at time t belongs to (the game it starts in), or None."""
    found = None
    for g, lo, hi in game_windows(games):
        if lo <= t < hi:
            found = g  # if windows overlap, the later game wins
    return found


def game_label(games, g):
    """What the site calls a game: its name, else "Game N" (N = its place in time order)."""
    if g.get("name"):
        return g["name"]
    order = [w[0]["id"] for w in game_windows(games)]
    return f"Game {order.index(g['id']) + 1}" if g.get("id") in order else "Game"


def default_clip_title(games, start, session_title):
    """A clip with no title: "<session> - Game 3" if it starts in a game, else just "<session>"."""
    g = game_for(games, start)
    return f"{session_title} - {game_label(games, g)}" if g else session_title


def clip_game(g):
    """What a clip shows about its game."""
    return {k: g.get(k) for k in ("id", "name", "mode", "players", "winner")} if g else None
