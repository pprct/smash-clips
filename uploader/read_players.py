"""Fill in each game's players, characters and winner by looking at the picture.

After detect_games.py has found when each game starts and ends, this asks smash_detect
(a small library, installed by requirements.txt) who played in each game: it compares the
in-game HUD with pictures of the players' name plates and the characters' portraits, and
reads the placements off the results screen. Then it fills in what the site's Games tab
shows (players, characters, winner; the mode follows from the number of players).

It only fills in what is empty: a game somebody already gave players keeps them (an empty
character or winner may still be filled in, if the names match), and anything it can't read
is left empty for people to fill in. Nothing here is needed: if smash_detect isn't
installed or fails, the upload carries on without it.

Built from one night of our footage, so it knows the nicknames and characters of that night.
Someone new reads as empty until a picture of their name plate (or a new costume's portrait)
is added to uploader/smash_references/ (see "Teaching it a new nickname or costume" in the
README).

Quick test:  python read_players.py recording.mkv [session.json]
  (reads the games of that session.json if given, else finds them with detect_games.py)
"""
import importlib.util
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# Extra name plates and portraits, added to the ones built into smash_detect.
REFERENCES = HERE / "smash_references"
# The site's own rules for a game (character names, modes, checks), so what's filled in is
# exactly what the Games tab would save.
GAMES_PY = HERE.parent / "server" / "app" / "games.py"


def site_games():
    """server/app/games.py, loaded straight from its file (it has no dependencies)."""
    spec = importlib.util.spec_from_file_location("smash_clips_games", GAMES_PY)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read(path, games, on_progress=None):
    """What smash_detect sees in each game: a list in the same order as `games` (dicts with
    "start" and "end"). Raises ImportError if smash_detect isn't installed."""
    import smash_detect
    if not games:
        return []
    extra =str(REFERENCES) if REFERENCES.is_dir() else None
    return smash_detect.read_games(str(path), [(g.get("start"), g.get("end")) for g in games],
                                   extra_data=extra, on_progress=on_progress)


def _same(a, b):
    return (a or "").strip().lower() == (b or "").strip().lower()


def players_read(reading, known_names, gm):
    """The players of one reading as the site stores them, in the order they stand on screen.
    A nickname is spelled as in `known_names` (the site's list of everyone who's played) when
    it matches one, ignoring case. Unknown names and characters are "". None if a player
    couldn't be read at all (then even the number of players would be a guess)."""
    out = []
    for p in reading["players"]:
        name = p["name"] or ""
        name = next((k for k in known_names if _same(k, name)), name)[:40] if name else ""
        try:
            character = gm.character(p["character"] or "")
        except ValueError:  # not a fighter the site knows
            character = ""
        if not name and not character:
            return None
        out.append({"name": name, "character": character})
    # Two players read as the same person: neither name can be trusted.
    for p in out:
        if p["name"] and sum(_same(p["name"], q["name"]) for q in out) > 1:
            p["name"] = ""
    return out


def fill_game(game, reading, known_names, gm):
    """Fill in one game (a dict as in games.json) from what smash_detect read, without
    changing anything already entered. Returns True if anything was filled in."""
    if not reading or not reading["found"]:
        return False
    read = players_read(reading, known_names, gm)
    if read is None or len(read) < 2:
        return False
    winner_port = reading.get("winner_port")
    winner_name = None
    if winner_port and 1 <= winner_port <= len(read):
        winner_name = read[winner_port - 1]["name"]

    changed = False
    if not game.get("players"):
        game["players"] = read
        game["mode"] = "1v1" if len(read) == 2 else "ffa"
        changed = True
        if winner_port and 1 <= winner_port <= len(read) and not game.get("winner"):
            game["winner"] = {"player": winner_port - 1}
    else:
        # People already said who played: only add a missing character, and the winner if
        # it's one of the people they listed.
        for p in game["players"]:
            match = next((r for r in read if p.get("name") and _same(r["name"], p["name"])), None)
            if match and not p.get("character") and match["character"]:
                p["character"] = match["character"]
                changed = True
        if not game.get("winner") and winner_name and game.get("mode") != "teams":
            index = next((i for i, p in enumerate(game["players"]) if _same(p.get("name"), winner_name)), None)
            if index is not None:
                game["winner"] = {"player": index}
                changed = True
    return changed


def fill_games(games, readings, known_names, duration=None):
    """Fill in a list of games (in place) from their readings (same order). Each filled game
    is checked with the site's own rules; one that wouldn't pass is left as it was.
    Returns how many games were filled in."""
    gm = site_games()
    filled = 0
    for number, (game, reading) in enumerate(zip(games, readings), start=1):
        before = {k: game.get(k) for k in ("mode", "players", "winner")}
        before["players"] = [dict(p) for p in before["players"] or []]
        if not fill_game(game, reading, known_names, gm):
            continue
        try:
            game.update({k: v for k, v in gm.clean(game, duration, number).items() if k in before})
            filled += 1
        except (ValueError, TypeError):
            game.update(before)
    return filled


def describe(game):
    """'shelly (Incineroar), szunami (King K. Rool); winner szunami' for the log."""
    players = ", ".join(f"{p['name'] or '?'} ({p['character'] or '?'})" for p in game.get("players") or [])
    w = (game.get("winner") or {}).get("player")
    winner = game["players"][w]["name"] or "?" if w is not None and w < len(game["players"]) else "?"
    return f"{players}; winner {winner}" if players else "nobody read"


if __name__ == "__main__":
    import json
    recording = Path(sys.argv[1])
    if len(sys.argv) > 2:  # a session.json (from the bucket, or the site's /api/sessions/<id>)
        session = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
        games = session.get("games") or site_games().from_markers(session.get("markers"))
        games = [{**g, "start": (g.get("detected") or g)["start"], "end": (g.get("detected") or g)["end"],
                  "players": [], "winner": None, "mode": "1v1"} for g in games]
    else:
        import detect_games
        games = site_games().from_markers(detect_games.detect(recording, 0)[0])
    readings = read(recording, games, on_progress=lambda done, total: print(f"  {done / 60:.0f} min of video read"))
    print(f"Filled in {fill_games(games, readings, [])} of {len(games)} game(s):")
    for i, g in enumerate(games, start=1):
        print(f"  Game {i}: {g['mode']}, {describe(g)}")
