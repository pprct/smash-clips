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
   "players": [{"name": "Sam", "character": "Kirby", "team": "red"}, ...],   # 0-4 players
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
    return games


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

    players = []
    for p in (game.get("players") or [])[:MAX_PLAYERS + 1]:
        name = str(p.get("name") or "").strip()[:40]
        char = character(p.get("character"))
        if name or char:  # rows left completely empty are dropped
            players.append({"name": name, "character": char, "team": p.get("team")})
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
    if winner:
        if mode == "teams" and winner.get("team") in {p["team"] for p in players}:
            winner = {"team": winner["team"]}
        elif mode != "teams" and isinstance(winner.get("player"), int) and 0 <= winner["player"] < n:
            winner = {"player": winner["player"]}
        else:
            winner = None

    return {"id": str(game.get("id") or new_id())[:20], "name": str(game.get("name") or "").strip()[:60],
            "start": start, "end": end, "mode": mode, "players": players, "winner": winner}


def game_at(games, start, end, slack=10):
    """The game a clip from start to end falls inside (allowing a little slack), if any."""
    for g in games:
        if g.get("start") is None or g.get("end") is None:
            continue
        if g["start"] - slack <= start and end <= g["end"] + slack:
            return g
    return None
