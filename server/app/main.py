"""Smash Clips web server: login, session list, clip jobs, share links."""
import asyncio
import logging
import re
import secrets
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from urllib.parse import quote
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import analysis as an
from . import accounts as acc
from . import auth, clipper
from . import games as gm
from . import pieces as pc
from . import preview as pv
from .config import settings
from .storage import Storage

log = logging.getLogger("smashclips")
logging.basicConfig(level=logging.INFO)

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
storage = Storage(settings)
STATIC = Path(__file__).parent / "static"
app.mount("/static", StaticFiles(directory=STATIC), name="static")

SESSION_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,99}$")
CLIP_ID = re.compile(r"^[A-Za-z0-9_-]{8,32}$")


# ---------------------------------------------------------------------------
# Login: everything except these paths needs the password cookie.
# ---------------------------------------------------------------------------
def _is_public(path):
    # /admin pages handle their own (separate) login; /api/admin/* is checked below.
    # /c/<id> checks the login itself, because single clips can be made public.
    # /auth/* and /invite/* are the Discord login itself.
    # /s/* are share links: chat apps read their preview (title, players, a still), then the
    # browser goes on to /#/s/<id>, which needs the login as before.
    return (path in ("/login", "/healthz", "/admin", "/admin/login", "/admin/logout", "/api/login-options")
            or path.startswith(("/static/", "/c/", "/auth/", "/invite/", "/s/")))


def _account(request):
    """The logged-in person's real account (Discord login), or None. Checked once per request."""
    if not hasattr(request.state, "user"):
        found = auth.read_user_token(settings, request.cookies.get(auth.USER_COOKIE_NAME))
        request.state.user = acc.user_for_cookie(storage, *found) if found else None
    return request.state.user


def _user(request):
    """The account the site acts for: none while a Pro previews the site as a viewer."""
    return None if _view_as(request) == "viewer" else _account(request)


def _real_admin(request):
    """Pro, ignoring "View as": an account with Pro switched on, or the old admin password's cookie."""
    user = _account(request)
    return bool(user and user.get("pro")) or auth.admin_token_valid(settings, request.cookies.get(auth.ADMIN_COOKIE_NAME))


# "View as" lets a Pro see the site as Standard or a viewer, to test it. It can only take
# rights away (it's ignored unless you're really Pro), so the cookie needn't be signed.
VIEW_AS_COOKIE = "smashclips_view_as"


def _view_as(request):
    v = request.cookies.get(VIEW_AS_COOKIE)
    return v if v in ("standard", "viewer") and _real_admin(request) else None


def _logged_in(request):
    return (_account(request) is not None
            or auth.token_valid(settings, request.cookies.get(auth.COOKIE_NAME))
            or auth.admin_token_valid(settings, request.cookies.get(auth.ADMIN_COOKIE_NAME)))


def _can_edit(request):
    """Standard and Pro can change things. The shared password is view-only."""
    if _view_as(request) == "viewer":
        return False
    return _user(request) is not None or auth.admin_token_valid(settings, request.cookies.get(auth.ADMIN_COOKIE_NAME))


def _level(request):
    return "pro" if _is_admin(request) else "standard" if _can_edit(request) else "viewer"


def _is_admin(request):
    """Pro, unless a Pro is previewing the site as Standard or a viewer ("View as")."""
    return _real_admin(request) and not _view_as(request)


def _can_view_clip(request, clip_id):
    return settings.public_clip_links or _logged_in(request) or storage.exists(f"public/{clip_id}")


def _login_redirect(request):
    # Send them back to what they asked for (e.g. a clip link) after logging in.
    target = request.url.path + (f"?{request.url.query}" if request.url.query else "")
    return RedirectResponse(f"/login?next={quote(target, safe='')}" if target != "/" else "/login", status_code=303)


@app.middleware("http")
async def require_login(request: Request, call_next):
    if request.url.path.startswith("/api/admin/"):
        if _is_admin(request):
            return await call_next(request)
        return JSONResponse({"detail": "Admin login needed"}, status_code=401)
    if _is_public(request.url.path):
        return await call_next(request)
    if _logged_in(request):
        # Viewers (shared password) can look, filter and play, but not change anything.
        if (request.url.path.startswith("/api/") and request.method not in ("GET", "HEAD", "OPTIONS")
                and not _can_edit(request)):
            return JSONResponse({"detail": "View only: log in with Discord to change things.", "view_only": True},
                                status_code=403)
        return await call_next(request)
    if request.url.path.startswith("/api/"):
        return JSONResponse({"detail": "Not logged in"}, status_code=401)
    if request.url.path == "/":  # the home page itself is the password prompt
        return FileResponse(STATIC / "login.html", headers={"Cache-Control": "no-store"})
    return _login_redirect(request)


class LoginBody(BaseModel):
    password: str


@app.get("/login")
def login_page():
    return FileResponse(STATIC / "login.html")


@app.post("/login")
async def login(body: LoginBody):
    if not auth.check_password(settings, body.password):
        await asyncio.sleep(1)  # slows down password guessing
        raise HTTPException(401, "Wrong password")
    resp = JSONResponse({"ok": True})
    resp.set_cookie(
        auth.COOKIE_NAME, auth.make_token(settings), max_age=settings.login_days * 86400,
        httponly=True, secure=settings.cookie_secure, samesite="lax",
    )
    return resp


@app.post("/logout")
def logout():
    # Logs out of everything: Discord login, shared password and admin password.
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(auth.COOKIE_NAME)
    resp.delete_cookie(auth.ADMIN_COOKIE_NAME)
    resp.delete_cookie(auth.USER_COOKIE_NAME)
    resp.delete_cookie(VIEW_AS_COOKIE)
    return resp


@app.get("/api/me")
def me(request: Request):
    # The site shows the Pro tag, Storage and People tabs, Sweat mode and recaps when "admin"
    # is true (each of those is also checked on the server). "user" is the Discord account.
    user = _user(request)
    return JSONResponse({"admin": _is_admin(request), "level": _level(request), "user": acc.public_view(user) if user else None,
                         "discord": auth.discord_enabled(settings), "recap_unlocked": _recap_unlocked(request),
                         "real_pro": _real_admin(request), "view_as": _view_as(request)},
                        headers={"Cache-Control": "no-store"})


def _recap_unlocked(request):
    """Session recaps open once you've made a clip (any session, any time). Pro always."""
    if _is_admin(request):
        return True
    user = _user(request)
    return bool(user and _library_data()["clips_by"].get(user["id"]))


# ---------------------------------------------------------------------------
# Discord login. Only people with an account get in; accounts come from invite links
# made on the People tab (Pro). We only ask Discord for "identify": id, name, avatar.
# ---------------------------------------------------------------------------
@app.get("/api/login-options")
def login_options():
    return {"discord": auth.discord_enabled(settings), "password": auth.password_enabled(settings)}


def _safe_next(path):
    """Only paths on this site ("/x"), never "//evil.com" or "/\\evil.com"."""
    path = path or "/"
    if not path.startswith("/") or path.startswith("//") or "\\" in path or any(ord(c) < 32 for c in path):
        return "/"
    return path


def _discord_redirect_uri(request):
    return str(request.url_for("discord_callback"))


@app.get("/invite/{token}")
def invite_link(token: str):
    return RedirectResponse(f"/login?invite={quote(token, safe='')}", status_code=303)


@app.get("/auth/discord")
def discord_start(request: Request, next: str = "/", invite: str = ""):
    if not auth.discord_enabled(settings):
        raise HTTPException(404, "Discord login isn't set up (DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET).")
    state = secrets.token_urlsafe(24)
    resp = RedirectResponse(auth.discord_authorize_url(settings, _discord_redirect_uri(request), state), status_code=303)
    resp.set_cookie(auth.OAUTH_COOKIE_NAME, auth.make_oauth_cookie(settings, state, _safe_next(next), invite[:64]),
                    max_age=600, httponly=True, secure=settings.cookie_secure, samesite="lax", path="/auth/")
    return resp


@app.get("/auth/discord/callback", name="discord_callback")
async def discord_callback(request: Request, code: str = "", state: str = "", error: str = ""):
    started = auth.read_oauth_cookie(settings, request.cookies.get(auth.OAUTH_COOKIE_NAME))
    # The state must match the one this browser was given: stops someone else's login
    # being slipped into this browser.
    if error or not code or not started or not secrets.compare_digest(state, started[0]):
        return RedirectResponse("/login?error=cancelled", status_code=303)
    _, next_path, invite = started
    try:
        discord = await asyncio.to_thread(auth.discord_user, settings, code, _discord_redirect_uri(request))
    except Exception:
        log.exception("Discord login failed")
        return RedirectResponse("/login?error=discord", status_code=303)
    user = await asyncio.to_thread(acc.login_discord, storage, discord, invite)
    if not user:
        log.info("Discord login refused (not invited): %s", discord["username"])
        target = "/login?error=not_invited" + (f"&invite={quote(invite, safe='')}" if invite else "")
        resp = RedirectResponse(target, status_code=303)
    else:
        log.info("Discord login: %s", discord["username"])
        resp = RedirectResponse(next_path, status_code=303)
        resp.set_cookie(auth.USER_COOKIE_NAME, auth.make_user_token(settings, user["id"], user["version"]),
                        max_age=settings.login_days * 86400, httponly=True, secure=settings.cookie_secure,
                        samesite="lax")
    resp.delete_cookie(auth.OAUTH_COOKIE_NAME, path="/auth/")
    return resp


class PlayerBody(BaseModel):
    player: str = Field(max_length=40)


@app.put("/api/me/player")
def set_my_player(request: Request, body: PlayerBody):
    """"Which player are you?": first pick only. After that, a Pro user changes it on People."""
    user = _user(request)
    if not user:
        raise HTTPException(400, "Log in with Discord first.")
    player = _roster_spelling(body.player.strip())
    if not player:
        raise HTTPException(400, "No name.")

    def change(data):
        me = data["users"][user["id"]]
        if me.get("player"):
            raise HTTPException(409, "You already picked a name. Ask Sam to change it.")
        if acc.player_owner(data, player, except_uid=me["id"]):
            raise HTTPException(409, f"{player} is already linked to someone else.")
        me["player"] = player
        return acc.public_view(me)
    return acc.update(storage, change)


def _roster_spelling(name):
    """The roster's spelling of a name (ignoring case), so "sam" links to "Sam"."""
    return _spellings().get(name.lower(), name)


def _merge_case_dupes(players):
    """Names that differ only in capitals ("Shelly", "shelly") are one person. Keep the
    spelling seen most recently (the one new games use) and fold the others into it."""
    by_key = {}
    for name in sorted(players, key=lambda n: players[n].get("last_seen", ""), reverse=True):
        by_key.setdefault(name.lower(), []).append(name)
    out = {}
    for name in players:  # keep the file's order
        keep, *rest = by_key[name.lower()]
        if keep in out:
            continue
        entry = dict(players[keep])
        for other in rest:
            e = players[other]
            if e.get("other"):
                entry["other"] = True
            if e.get("last_character") and not entry.get("last_character"):
                entry["last_character"] = e["last_character"]
            for a in e.get("aliases") or []:
                if a.lower() != keep.lower() and a not in entry.setdefault("aliases", []):
                    entry["aliases"] = (entry["aliases"] + [a])[-20:]
        out[keep] = entry
    return out


def _load_roster():
    """roster.json with case-only duplicates merged (saved that way on its next write)."""
    roster = storage.get_json("roster.json") or {"players": {}}
    roster["players"] = _merge_case_dupes(roster.get("players") or {})
    return roster


def _spellings():
    """{lowercase name: the roster's spelling}."""
    return {n.lower(): n for n in _load_roster()["players"]}


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/")
def index():
    # no-store: "/" is either the password prompt or the site, depending on the login.
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------------------
# Sessions (read from storage; the list is cached briefly to keep it snappy)
# ---------------------------------------------------------------------------
_cache = {"at": 0.0, "sessions": []}


def _all_sessions(force=False):
    if not force and time.time() - _cache["at"] < 30:
        return _cache["sessions"]
    sessions = []
    for sid in storage.list_folders("sessions/"):
        data = storage.get_json(f"sessions/{sid}/session.json")
        if data:  # no session.json yet = upload still in progress
            sessions.append(data)
    sessions.sort(key=lambda s: s.get("recorded_at", ""), reverse=True)
    _cache.update(at=time.time(), sessions=sessions)
    return sessions


def _load_session(sid):
    if not SESSION_ID.match(sid):
        raise HTTPException(404, "No such session")
    data = storage.get_json(f"sessions/{sid}/session.json")
    if not data:
        raise HTTPException(404, "No such session")
    return data


GENERIC_MARKER = re.compile(r"^(unnamed|chapter|marker)\s*\d*$", re.IGNORECASE)


def _clean_markers(markers, duration):
    """Tidy OBS chapter markers for display: OBS adds a "Start" chapter at 0:00 and a "Dummy"
    chapter at the very end of Hybrid MP4 files; those (and anything else within half a
    second of the start or a second of the end) are dropped. Generic names ("Unnamed 3")
    become "Marker 1, 2, ..." in time order; real names are kept. Each marker has a kind:
    "marker" (OBS hotkey), "game_start" or "game_end" (found by the uploader)."""
    kept = []
    for m in sorted(markers or [], key=lambda m: m.get("time", 0)):
        t = float(m.get("time", 0))
        if t < 0.5 or (duration and t > duration - 1) or str(m.get("label", "")).strip().lower() == "dummy":
            continue
        kept.append({"time": t, "label": str(m.get("label", "")).strip(), "kind": m.get("kind") or "marker"})
    n = 0
    for m in kept:
        if m["kind"] == "marker" and (not m["label"] or GENERIC_MARKER.match(m["label"])):
            n += 1
            m["label"] = f"Marker {n}"
    return kept


THUMB = "thumb.jpg"  # small preview image stored next to each clip video


def _public_clip_ids():
    """Clips anyone can open without the password (a public/<clip_id> file exists)."""
    return {k[len("public/"):] for k in storage.list_keys("public/")}


def _clip_view(meta, public_ids=()):
    view = {**meta, "share_url": f"/c/{meta['id']}", "download_url": f"/c/{meta['id']}?dl=1",
            "public": settings.public_clip_links or meta["id"] in public_ids,
            "public_by_setting": settings.public_clip_links}
    if meta.get("thumb"):
        view["thumb_url"] = f"/c/{meta['id']}/thumb"
    if meta.get("by"):
        view["by_name"] = _owner_name(meta["by"])  # "clipped by ..."
    return view


async def _make_thumb(video_path, duration):
    """A small JPEG from about a second into the clip (or its middle, if shorter). Best effort."""
    out = Path(str(video_path) + ".thumb.jpg")
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", f"{min(1.0, duration / 2):.2f}", "-i", str(video_path),
        "-frames:v", "1", "-vf", "scale=320:-2", "-q:v", "5", str(out),
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
    await proc.wait()
    return out if proc.returncode == 0 and out.exists() else None


_summaries = {}  # session id -> {"at", "summary"}: its games/players/characters counts


def _session_summary(s, force=False):
    """For the session list: how many games, and who played and as whom, most games first."""
    hit = _summaries.get(s["id"])
    if hit and not force and time.time() - hit["at"] < 30:
        return hit["summary"]
    data = _load_games(s["id"], s)
    games = data["games"]
    players, chars = Counter(), Counter()
    for g in games:
        for name in {p["name"] for p in g["players"] if p.get("name")}:
            players[name] += 1
        for c in {p["character"] for p in g["players"] if p.get("character")}:
            chars[c] += 1
    for name in data["players"]:  # on the Players tab but in no game yet
        players.setdefault(name, 0)
    summary = {"games": len(games), "players": [[n, k] for n, k in players.most_common()],
               "characters": [[c, k] for c, k in chars.most_common()]}
    _summaries[s["id"]] = {"at": time.time(), "summary": summary}
    return summary


@app.get("/api/sessions")
def list_sessions(refresh: bool = False):
    sessions = _all_sessions(force=refresh)
    with ThreadPoolExecutor(8) as pool:
        summaries = list(pool.map(lambda s: _session_summary(s, refresh), sessions))
    others = {n.lower() for n in _other_players()}  # shown as "+N others"
    summaries = [{**x, "players": [n for n, _ in x["players"] if n.lower() not in others],
                  "others": sum(n.lower() in others for n, _ in x["players"])} for x in summaries]
    return [
        {k: s.get(k) for k in ("id", "title", "recorded_at", "duration")}
        | {"markers": _clean_markers(s.get("markers"), s.get("duration"))}
        | {"has_webcam": bool(clipper.session_webcams(s)), "webcam_count": len(clipper.session_webcams(s))}
        | summary
        for s, summary in zip(sessions, summaries)
    ]


@app.get("/api/sessions/{sid}")
def get_session(sid: str, request: Request):
    s = _load_session(sid)
    clips = [storage.get_json(k) for k in storage.list_keys(f"sessions/{sid}/clips/") if k.endswith(".json")]
    clips = sorted((c for c in clips if c), key=lambda c: c["created_at"], reverse=True)
    public_ids = _public_clip_ids() if clips else set()
    ttl = settings.presign_seconds
    games_view = _games_view(sid, s)
    for c in clips:  # each clip shows the game it starts in, as that game is now
        c["game"] = gm.clip_game(gm.game_for(games_view["games"], c.get("start", 0)))
    preview_key = (s.get("preview") or {}).get("game")
    original_key = (s.get("original") or {}).get("game")
    if pc.has_pieces(s):  # one video per game (and per stretch between games): the player switches between them
        between_keys = storage.list_keys(f"{pc.BETWEEN_PREFIX}{sid}/")
        pieces_view = [{"start": p["start"], "end": p["end"], "kind": p["kind"], "url": storage.presign(p["key"], ttl)}
                       for p in pc.available(s, between_keys)]
    else:
        pieces_view = None
    return {
        **s,
        "pieces": pieces_view,
        "preview_url": storage.presign(preview_key, ttl) if preview_key else None,
        # Full-quality original, when browsers can play it: the player shows exactly what
        # clips will contain. The light preview (older sessions) is the fallback / data-saver.
        "original_url": storage.presign(original_key, ttl) if original_key and clipper.browser_playable(s) else None,
        "webcams": [
            {"id": c["id"], "label": c.get("label") or c["id"], "width": c.get("width"), "height": c.get("height"),
             "offset": float(c.get("offset", 0)),
             "preview_url": storage.presign(c["preview"], ttl) if c.get("preview") else None}
            for c in clipper.session_webcams(s)
        ],
        "default_layout": clipper.default_layout(s, settings),
        "markers": _clean_markers(s.get("markers"), s.get("duration")),
        "audio_names": [n for n in clipper.AUDIO_NAMES if n in s.get("audio_tracks", {})],
        "max_clip_seconds": settings.max_clip_seconds,
        **games_view,
        "clips": [_clip_view(c, public_ids) for c in clips],
        "admin": _is_admin(request),  # shows the Session / Recap switch
        # this session's analysis notebooks (Analyze buttons open them)
        "analyses": _analysis_list(sid, request),
    }


# ---------------------------------------------------------------------------
# Clip jobs. Encoding takes a while, so the browser gets a job id and polls it.
# Jobs live in memory: run the server with ONE worker process.
# ---------------------------------------------------------------------------
class CamPlacement(BaseModel):
    """Where one webcam goes in the clip, as fractions of the game frame."""
    id: str = Field(max_length=20)
    x: float = Field(ge=-1, le=1)   # left edge (0 = left side of the frame)
    y: float = Field(ge=-1, le=1)   # top edge (0 = top of the frame)
    w: float = Field(gt=0.02, le=1)  # width (0.2 = a fifth of the frame width)


class ClipRequest(BaseModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    title: str = Field(default="", max_length=100)
    game_video: bool = True
    # Webcams to show, in drawing order (later = on top). Leave out to use the default
    # layout for every webcam; [] = no webcams.
    cams: list[CamPlacement] | None = None
    webcam: bool | None = None  # older pages: true/false = all webcams in default spots / none
    audio: list[str] = Field(default_factory=lambda: list(clipper.AUDIO_NAMES))


JOBS: dict[str, dict] = {}
SOURCE_INFO: dict[str, dict | None] = {}  # session id -> game recording's formats (read once)


async def _source_info(session, game_url):
    """Formats of the game recording, for deciding whether a clip can be copied (fast path).
    New uploads store them in session.json; older sessions are probed once and remembered."""
    game = session.get("game") or {}
    if game.get("vcodec"):
        return {"vcodec": game["vcodec"], "pix_fmt": game.get("pix_fmt"), "acodecs": game.get("acodecs") or []}
    if session["id"] not in SOURCE_INFO:
        SOURCE_INFO[session["id"]] = await clipper.probe_source(game_url)
    return SOURCE_INFO[session["id"]]
_slots = None  # created lazily inside the running event loop


def _slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:60] or "clip"


def _fmt_time(sec):
    m, s = divmod(int(sec), 60)
    h, m = divmod(m, 60)
    return f"{h}h{m:02d}m{s:02d}s" if h else f"{m}m{s:02d}s"


@app.post("/api/sessions/{sid}/clips")
async def create_clip(sid: str, req: ClipRequest, request: Request):
    session = await asyncio.to_thread(_load_session, sid)
    duration = session.get("duration") or 0
    if req.end <= req.start:
        raise HTTPException(400, "Out must be after In.")
    if duration and req.start >= duration:
        raise HTTPException(400, "In is past the end of the recording.")
    if duration:
        req.end = min(req.end, duration)
    if req.end - req.start > settings.max_clip_seconds:
        raise HTTPException(400, f"Clips can be at most {int(settings.max_clip_seconds)} seconds.")
    bad = [a for a in req.audio if a not in clipper.AUDIO_NAMES]
    if bad:
        raise HTTPException(400, f"Unknown audio track(s): {bad}")
    known = {c["id"] for c in clipper.session_webcams(session)}
    if req.cams is None:
        req.cams = [] if req.webcam is False else [CamPlacement(**p) for p in clipper.default_layout(session, settings)]
    unknown = [c.id for c in req.cams if c.id not in known]
    if unknown:
        raise HTTPException(400, f"This session has no webcam {unknown[0]!r}.")
    if len({c.id for c in req.cams}) != len(req.cams):
        raise HTTPException(400, "Each webcam can only be placed once.")
    if not (req.game_video or req.cams or req.audio):
        raise HTTPException(400, "Pick at least one video or audio source.")

    for job_id in [j for j, job in JOBS.items() if time.time() - job["created"] > 86400]:
        del JOBS[job_id]  # forget day-old jobs
    job_id = secrets.token_urlsafe(8)
    JOBS[job_id] = {"id": job_id, "status": "queued", "progress": 0.0, "error": None,
                    "clip": None, "created": time.time()}
    user = _user(request)  # who made it: Stats' Most active card and the recap unlock count it
    asyncio.create_task(_run_job(JOBS[job_id], session, req, user["id"] if user else None))
    return {"job_id": job_id}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job (the server may have restarted)")
    return job


async def _run_job(job, session, req, by=None):
    global _slots
    if _slots is None:
        _slots = asyncio.Semaphore(settings.max_parallel_clips)
    clip_id = secrets.token_urlsafe(9)
    has_video = req.game_video or bool(req.cams)
    ext = ".mp4" if has_video else ".m4a"
    cams = clipper.session_webcams(session)
    settings.work_dir.mkdir(parents=True, exist_ok=True)
    out = settings.work_dir / f"{clip_id}{ext}"
    list_file = None
    try:
        async with _slots:
            job["status"] = "encoding"
            ttl = 3 * 3600
            in_args, game_url, offset, list_file = pc.video_input(
                session, req.start, req.end, lambda k: storage.presign(k, ttl), settings.work_dir)
            cam_urls = {c["id"]: storage.presign(c["original"], ttl) for c in cams if c.get("original")}
            placements = [c.model_dump() for c in req.cams]
            source = await _source_info(session, storage.presign(pc.covering(session, req.start, req.start)[0]["key"], ttl))
            cmd = clipper.build_command(session, req.start, req.end, req.game_video, placements, req.audio,
                                        game_url, cam_urls, out, settings, source=source,
                                        game_input_args=in_args, game_offset=offset)
            job["mode"] = "copy" if clipper.is_copy(cmd) else "encode"
            log.info("clip %s: %s", clip_id, " ".join(a if "://" not in a else "<url>" for a in cmd))

            def progress(p):
                job["progress"] = round(p, 3)

            code, tail = await clipper.run_ffmpeg(cmd, req.end - req.start, progress)
            if code != 0 or not out.exists():
                log.error("ffmpeg failed for clip %s:\n%s", clip_id, tail)
                raise RuntimeError("ffmpeg failed: " + (tail.splitlines()[-1] if tail else f"exit code {code}"))

        job["status"] = "uploading"
        games_now = await asyncio.to_thread(lambda: _load_games(session["id"], session)["games"])
        title = req.title.strip() or gm.default_clip_title(games_now, req.start, session.get("title") or session["id"])  # e.g. "Dec 4 - Game 3"
        name = _slug(title) + ext
        key = f"clips/{clip_id}/{name}"
        await asyncio.to_thread(storage.upload_file, out, key, "video/mp4" if has_video else "audio/mp4")
        thumb = False  # a missing thumbnail never fails the clip
        thumb_file = await _make_thumb(out, req.end - req.start) if has_video else None
        if thumb_file:
            try:
                await asyncio.to_thread(storage.upload_file, thumb_file, f"clips/{clip_id}/{THUMB}", "image/jpeg")
                thumb = True
            except Exception:
                log.warning("couldn't upload the thumbnail for clip %s", clip_id)
            finally:
                thumb_file.unlink(missing_ok=True)
        game = gm.game_for(games_now, req.start)
        meta = {
            "id": clip_id, "session_id": session["id"], "title": title,
            # Snapshot of the game it starts in. Lists show the live version instead (see
            # get_session), so later edits to the game show up on its clips.
            "game": gm.clip_game(game),
            "start": req.start, "end": req.end, "duration": round(req.end - req.start, 3),
            "game_video": req.game_video, "webcam": bool(req.cams), "audio": req.audio,
            "cams": [{"id": c.id, "label": next((w.get("label") for w in cams if w["id"] == c.id), c.id)}
                     for c in req.cams],
            "thumb": bool(thumb), "key": key, "filename": name, "size": out.stat().st_size, "mode": job.get("mode"),
            "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        if by:
            meta["by"] = by  # the Discord account that made it
        await asyncio.to_thread(storage.put_json, f"sessions/{session['id']}/clips/{clip_id}.json", meta)
        job.update(status="done", progress=1.0, clip=_clip_view(meta))
        _forget_library()
    except Exception as e:  # report any failure to the browser instead of hanging
        log.exception("clip job failed")
        job.update(status="error", error=str(e))
    finally:
        out.unlink(missing_ok=True)
        if list_file:
            list_file.unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# Share links: /c/<clip_id> forwards to a fresh temporary storage link, so the
# link you paste in Discord keeps working even though storage links expire.
# ---------------------------------------------------------------------------
@app.get("/c/{clip_id}")
def share_clip(request: Request, clip_id: str, dl: bool = False):
    if not CLIP_ID.match(clip_id):
        raise HTTPException(404, "No such clip")
    if not _can_view_clip(request, clip_id):
        return _login_redirect(request)  # same answer whether or not the clip exists
    keys = [k for k in storage.list_keys(f"clips/{clip_id}/") if not k.endswith("/" + THUMB)]
    if not keys:
        raise HTTPException(404, "No such clip")
    key = keys[0]
    url = storage.presign(key, settings.presign_seconds, download_name=key.rsplit("/", 1)[-1] if dl else None)
    return RedirectResponse(url, status_code=302)


@app.get("/c/{clip_id}/thumb")
def clip_thumb(request: Request, clip_id: str):
    if not CLIP_ID.match(clip_id):
        raise HTTPException(404, "No such clip")
    if not _can_view_clip(request, clip_id):
        return _login_redirect(request)
    return RedirectResponse(storage.presign(f"clips/{clip_id}/{THUMB}", settings.presign_seconds), status_code=302)


# ---------------------------------------------------------------------------
# Share links for sessions and games: /s/<id> and /s/<id>/<game number>.
# They show a link preview in iMessage/Discord (see preview.py), then open the session.
# ---------------------------------------------------------------------------
_still_lock = None


def _share_target(sid, number):
    """(session, games data, picked game or None) for a share link; 404 if it doesn't exist."""
    session = _load_session(sid)
    data = _load_games(sid, session)
    picked = None
    if number is not None:
        picked = pv.pick_game(data["games"], number)
        if not picked:
            raise HTTPException(404, "No such game")
    return session, data, picked


def _share_page(request, sid, number=None):
    session, data, picked = _share_target(sid, number)
    games = data["games"]
    base = str(request.base_url).rstrip("/")
    title = session.get("title") or sid
    if picked:
        n, g, start = picked
        label = g.get("name") or f"Game {n}"
        title, description = f"{label} · {title}", pv.matchup(g)
        go_to = f"/#/s/{sid}?t={max(0.0, round(start or 0, 2))}"
        path = f"/s/{sid}/{n}"
    else:
        names = pv.session_players(games, data.get("players"))
        description = " · ".join(x for x in (f"{len(games)} game{'s' if len(games) != 1 else ''}" if games else "",
                                             ", ".join(names[:8]) + (f" +{len(names) - 8}" if len(names) > 8 else ""))
                                  if x)
        go_to = f"/#/s/{sid}"
        path = f"/s/{sid}"
    has_still = pv.still_time(games, picked[1] if picked else None) is not None
    return Response(pv.page(title=title, description=description, url=base + path,
                            image_url=f"{base}{path}/still.jpg" if has_still else None, go_to=go_to),
                    media_type="text/html", headers={"Cache-Control": "no-store"})


async def _share_still(sid, number=None):
    global _still_lock
    session, data, picked = await asyncio.to_thread(_share_target, sid, number)
    t = pv.still_time(data["games"], picked[1] if picked else None)
    if t is None:
        raise HTTPException(404, "No picture")
    out = settings.work_dir / "previews" / f"{sid}-{number or 0}-{t:.1f}.jpg"  # new time (game edited) = new picture
    if _still_lock is None:
        _still_lock = asyncio.Lock()
    async with _still_lock:  # one ffmpeg at a time; the second asker gets the saved file
        if not out.exists():
            url, seek = pv.video_at(session, t, lambda k: storage.presign(k, 600))
            if not url or not await pv.make_still(url, seek, out):
                raise HTTPException(404, "No picture")
    return FileResponse(out, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/s/{sid}")
def share_session(request: Request, sid: str):
    return _share_page(request, sid)


@app.get("/s/{sid}/still.jpg")
async def share_session_still(sid: str):
    return await _share_still(sid)


@app.get("/s/{sid}/{number}")
def share_game(request: Request, sid: str, number: int):
    return _share_page(request, sid, number)


@app.get("/s/{sid}/{number}/still.jpg")
async def share_game_still(sid: str, number: int):
    return await _share_still(sid, number)


class PublicBody(BaseModel):
    public: bool
    session_id: str | None = None  # where the clip's info is (saves searching every session)


@app.put("/api/clips/{clip_id}/public")
def set_clip_public(clip_id: str, body: PublicBody, request: Request):
    """Makes one clip's link work without the password (or stops that). Pros can do this for
    any clip; Discord users only for clips they made."""
    if not CLIP_ID.match(clip_id) or not storage.list_keys(f"clips/{clip_id}/"):
        raise HTTPException(404, "No such clip")
    if not _is_admin(request):
        user = _user(request)
        meta = None
        if body.session_id and SESSION_ID.match(body.session_id):
            meta = storage.get_json(f"sessions/{body.session_id}/clips/{clip_id}.json")
        if meta is None:
            keys = [k for k in storage.list_keys("sessions/") if k.endswith(f"/clips/{clip_id}.json")]
            meta = storage.get_json(keys[0]) if keys else None
        if not (user and meta and meta.get("by") == user["id"]):
            raise HTTPException(403, "Only the person who made this clip (or a Pro) can change who can open it.")
    if body.public:
        storage.put_json(f"public/{clip_id}", {"since": datetime.now(timezone.utc).isoformat(timespec="seconds")})
    else:
        storage.delete_keys([f"public/{clip_id}"])
    _forget_library()
    log.info("clip %s is now %s", clip_id, "public" if body.public else "private")
    return {"public": settings.public_clip_links or body.public}


# ---------------------------------------------------------------------------
# Admin page: separate password (ADMIN_PASSWORD). Lists what's stored and how
# big it is, and deletes whole sessions or single clips.
# ---------------------------------------------------------------------------
@app.get("/admin")
def admin_page():
    return FileResponse(STATIC / "admin.html")


@app.post("/admin/login")
async def admin_login(body: LoginBody):
    if not auth.admin_enabled(settings):
        raise HTTPException(403, "The admin page is switched off (set ADMIN_PASSWORD in .env).")
    if not auth.check_admin_password(settings, body.password):
        await asyncio.sleep(1)
        raise HTTPException(401, "Wrong password")
    resp = JSONResponse({"ok": True})
    resp.set_cookie(
        auth.ADMIN_COOKIE_NAME, auth.make_admin_token(settings), max_age=auth.ADMIN_LOGIN_DAYS * 86400,
        httponly=True, secure=settings.cookie_secure, samesite="strict",
    )
    return resp


@app.post("/admin/logout")
def admin_logout():
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(auth.ADMIN_COOKIE_NAME)
    return resp


# ---------------------------------------------------------------------------
# People tab (Pro): accounts, invite links, player names, Pro on/off.
# ---------------------------------------------------------------------------
@app.get("/api/admin/people")
def people(request: Request):
    data = acc.load(storage, fresh=True)
    me = _user(request)
    users = sorted(data["users"].values(), key=lambda u: (u.get("player") or u.get("display") or "").lower())
    invites = [{"token": t, "link": str(request.url_for("invite_link", token=t)), **i}
               for t, i in data["invites"].items() if acc.invite_valid(i)]
    roster = _load_roster()["players"]
    return {"me": me["id"] if me else None, "users": [acc.public_view(u) for u in users],
            "invites": sorted(invites, key=lambda i: i["created"], reverse=True),
            "roster": sorted(roster, key=str.lower), "discord": auth.discord_enabled(settings),
            "pro_taken": any(u.get("pro") for u in data["users"].values())}


class InviteBody(BaseModel):
    player: str = Field(default="", max_length=40)
    pro: bool = False


@app.post("/api/admin/invites")
def make_invite(request: Request, body: InviteBody):
    me = _user(request)
    player = _roster_spelling(body.player.strip()) if body.player.strip() else ""
    if player and acc.player_owner(acc.load(storage, fresh=True), player):
        raise HTTPException(409, f"{player} is already linked to someone.")
    if body.pro and any(u.get("pro") for u in acc.load(storage, fresh=True)["users"].values()):
        raise HTTPException(400, "Pro is already set up on an account.")
    token = acc.new_invite(storage, player, body.pro, by=(me or {}).get("id") or "admin password")
    return {"token": token, "link": str(request.url_for("invite_link", token=token))}


@app.delete("/api/admin/invites/{token}")
def cancel_invite(token: str):
    acc.update(storage, lambda data: data["invites"].pop(token, None))
    return {"ok": True}


class UserPatch(BaseModel):
    player: str | None = Field(default=None, max_length=40)
    pro: bool | None = None


def _pro_left(data, without_uid):
    return any(u.get("pro") for u in data["users"].values() if u["id"] != without_uid)


@app.patch("/api/admin/users/{uid}")
def edit_user(request: Request, uid: str, body: UserPatch):
    me = _user(request)
    player = None if body.player is None else (_roster_spelling(body.player.strip()) if body.player.strip() else "")

    def change(data):
        user = data["users"].get(uid)
        if not user:
            raise HTTPException(404, "No such person.")
        if player is not None:
            if acc.player_owner(data, player, except_uid=uid):
                raise HTTPException(409, f"{player} is already linked to someone else.")
            user["player"] = player
        if body.pro is not None:
            if not body.pro and me and me["id"] == uid:
                raise HTTPException(400, "You can't take Pro off yourself.")
            if not body.pro and not _pro_left(data, uid):
                raise HTTPException(400, "Someone has to keep Pro.")
            user["pro"] = body.pro
        return acc.public_view(user)
    return acc.update(storage, change)


@app.post("/api/admin/users/{uid}/logout")
def log_user_out(uid: str):
    """Ends this person's logins on every device (they can log in again)."""
    def change(data):
        user = data["users"].get(uid)
        if not user:
            raise HTTPException(404, "No such person.")
        user["version"] = user.get("version", 1) + 1
    acc.update(storage, change)
    return {"ok": True}


@app.delete("/api/admin/users/{uid}")
def remove_user(request: Request, uid: str):
    """Takes away this person's access. They'd need a new invite to get back in."""
    me = _user(request)
    if me and me["id"] == uid:
        raise HTTPException(400, "You can't remove yourself.")

    def change(data):
        if uid not in data["users"]:
            raise HTTPException(404, "No such person.")
        if not _pro_left(data, uid):
            raise HTTPException(400, "Someone has to keep Pro.")
        data["users"].pop(uid)
    acc.update(storage, change)
    return {"ok": True}


def _clip_ids_by_session(session_sizes):
    """{session_id: [clip_id, ...]} from the sessions/<sid>/clips/<cid>.json files."""
    out = {}
    for key in session_sizes:
        parts = key.split("/")
        if len(parts) == 4 and parts[2] == "clips" and parts[3].endswith(".json"):
            out.setdefault(parts[1], []).append(parts[3][:-5])
    return out


@app.get("/api/admin/overview")
def admin_overview():
    session_sizes = storage.list_sizes("sessions/")
    between_sizes = storage.list_sizes(pc.BETWEEN_PREFIX)  # between-game pieces (deleted after a while)
    clip_sizes = storage.list_sizes("clips/")
    clip_bytes = {}
    for key, size in clip_sizes.items():
        cid = key.split("/")[1]
        clip_bytes[cid] = clip_bytes.get(cid, 0) + size
    clips_of = _clip_ids_by_session(session_sizes)
    public_ids = _public_clip_ids()

    sessions = []
    known_clips = set()
    for s in _all_sessions(force=True):
        sid = s["id"]
        own = sum(v for k, v in session_sizes.items() if k.startswith(f"sessions/{sid}/"))
        own += sum(v for k, v in between_sizes.items() if k.startswith(f"{pc.BETWEEN_PREFIX}{sid}/"))
        clips = []
        for cid in clips_of.get(sid, []):
            known_clips.add(cid)
            meta = storage.get_json(f"sessions/{sid}/clips/{cid}.json") or {"id": cid}
            view = _clip_view(meta, public_ids) if "title" in meta else meta
            clips.append({**view, "bytes": clip_bytes.get(cid, 0)})
        clips.sort(key=lambda c: c.get("created_at", ""), reverse=True)
        sessions.append({
            "id": sid, "title": s.get("title"), "recorded_at": s.get("recorded_at"), "duration": s.get("duration"),
            "bytes": own + sum(c["bytes"] for c in clips), "clips": clips,
        })
    # Clip files with no session (e.g. left over from a cancelled job) still count.
    orphan_bytes = sum(v for cid, v in clip_bytes.items() if cid not in known_clips)
    return {
        "sessions": sessions,
        "total_bytes": sum(session_sizes.values()) + sum(between_sizes.values()) + sum(clip_sizes.values()),
        "orphan_clip_bytes": orphan_bytes,
    }


@app.delete("/api/admin/sessions/{sid}")
def admin_delete_session(sid: str):
    if not SESSION_ID.match(sid):
        raise HTTPException(404, "No such session")
    session_keys = storage.list_keys(f"sessions/{sid}/")
    if not session_keys:
        raise HTTPException(404, "No such session")
    clip_ids = _clip_ids_by_session(session_keys).get(sid, [])
    clip_keys = [k for cid in clip_ids for k in storage.list_keys(f"clips/{cid}/")]
    clip_keys += [f"public/{cid}" for cid in clip_ids]  # deleting a missing key is fine
    # Delete session.json first so the session disappears from the site right away.
    storage.delete_keys([f"sessions/{sid}/session.json"])
    between_keys = storage.list_keys(f"{pc.BETWEEN_PREFIX}{sid}/")
    storage.delete_keys([k for k in session_keys if not k.endswith("/session.json")] + between_keys + clip_keys)
    _cache["at"] = 0
    _forget_library()
    log.info("admin deleted session %s (%d files)", sid, len(session_keys) + len(clip_keys))
    return {"deleted_files": len(session_keys) + len(clip_keys)}


@app.delete("/api/admin/clips/{clip_id}")
def admin_delete_clip(clip_id: str):
    if not CLIP_ID.match(clip_id):
        raise HTTPException(404, "No such clip")
    meta_keys = [k for k in storage.list_keys("sessions/") if k.endswith(f"/clips/{clip_id}.json")]
    clip_keys = storage.list_keys(f"clips/{clip_id}/")
    if not meta_keys and not clip_keys:
        raise HTTPException(404, "No such clip")
    storage.delete_keys(meta_keys + clip_keys + [f"public/{clip_id}"])
    _forget_library()
    log.info("admin deleted clip %s", clip_id)
    return {"deleted_files": len(meta_keys) + len(clip_keys)}


class RenameBody(BaseModel):
    title: str = Field(min_length=1, max_length=100)


@app.patch("/api/admin/sessions/{sid}")
def admin_rename_session(sid: str, body: RenameBody):
    session = _load_session(sid)
    title = body.title.strip()
    if not title:
        raise HTTPException(400, "The name can't be empty.")
    session["title"] = title
    storage.put_json(f"sessions/{sid}/session.json", session)
    _cache["at"] = 0
    _forget_library()
    return {"title": title}


@app.patch("/api/admin/clips/{clip_id}")
def admin_rename_clip(clip_id: str, body: RenameBody):
    """Renames the clip and its download file (clips/<id>/<new-name>.mp4). The share link
    (/c/<id>) doesn't change."""
    if not CLIP_ID.match(clip_id):
        raise HTTPException(404, "No such clip")
    meta_key = next((k for k in storage.list_keys("sessions/") if k.endswith(f"/clips/{clip_id}.json")), None)
    meta = storage.get_json(meta_key) if meta_key else None
    if not meta:
        raise HTTPException(404, "No such clip")
    title = body.title.strip()
    if not title:
        raise HTTPException(400, "The name can't be empty.")
    old_key = meta["key"]
    ext = "." + old_key.rsplit(".", 1)[-1]
    new_name = _slug(title) + ext
    new_key = f"clips/{clip_id}/{new_name}"
    if new_key != old_key:
        storage.copy(old_key, new_key, "video/mp4" if ext == ".mp4" else "audio/mp4")
    meta.update(title=title, key=new_key, filename=new_name)
    storage.put_json(meta_key, meta)
    if new_key != old_key:
        storage.delete_keys([old_key])
    _forget_library()
    return _clip_view(meta, {clip_id} if storage.exists(f"public/{clip_id}") else ())


# ---------------------------------------------------------------------------
# Games: editable list per session (start/end, name, players, characters, winner).
# Anyone logged in can edit. Saves carry the version they started from; if someone else
# saved in between, the save is refused (409) with the latest list instead of overwriting.
# ---------------------------------------------------------------------------
_games_lock = threading.Lock()


def _load_games(sid, session):
    data = storage.get_json(f"sessions/{sid}/games.json")
    if data:
        gm.attach_detected(data["games"], session.get("markers"))
    else:  # not edited yet: start from what the uploader found
        data = {"version": 0, "games": gm.from_markers(session.get("markers"))}
    if "players" not in data:  # older saves: the session's players are whoever is in its games
        data["players"] = gm.clean_session_players(p["name"] for g in data["games"] for p in g["players"])
    return data


def _games_view(sid, session):
    data = _load_games(sid, session)
    return {"games": data["games"], "games_version": data["version"], "players": data["players"]}


class GamesBody(BaseModel):
    version: int
    games: list[dict] = Field(max_length=500)
    players: list[str] | None = None  # this session's players (the Players tab)


@app.put("/api/sessions/{sid}/games")
def save_games(sid: str, body: GamesBody, request: Request):
    session = _load_session(sid)
    try:
        cleaned = [gm.clean(g, session.get("duration"), i + 1) for i, g in enumerate(body.games)]
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e))
    cleaned.sort(key=lambda g: g["start"] if g["start"] is not None else (g["end"] or 0))
    # Names ignore capitals: "Shelly" typed here is the roster's "shelly", so Stats sees one person.
    spelling = _spellings()
    for g in cleaned:
        for p in g["players"]:
            p["name"] = spelling.get(p["name"].lower(), p["name"])
    body_players = None if body.players is None else [spelling.get(n.strip().lower(), n) for n in body.players]
    with _games_lock:
        current = _load_games(sid, session)
        if body.version != current["version"]:
            return JSONResponse({"detail": "Someone else just changed these games.", "games": current["games"],
                                 "games_version": current["version"], "players": current["players"]}, status_code=409)
        # Anyone named in a game is one of the session's players, even if the list missed them.
        players = gm.clean_session_players([*(body_players if body_players is not None else current["players"]),
                                            *(p["name"] for g in cleaned for p in g["players"])])
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        user = _user(request)
        data = {"version": current["version"] + 1, "games": cleaned, "players": players, "updated_at": now,
                "edit_log": _log_edit(current.get("edit_log") or [], user["id"] if user else None, now)}
        storage.put_json(f"sessions/{sid}/games.json", data)
        storage.put_json(f"sessions/{sid}/games-history/{data['version']}.json", data)
    _keep_game_footage(session, cleaned)
    _summaries.pop(sid, None)  # the session list's counts
    _remember_players(cleaned, players)
    _forget_library()
    return {"games": data["games"], "games_version": data["version"], "players": data["players"]}


EDIT_STRETCH = timedelta(minutes=30)


def _log_edit(log_, by, now):
    """Who edited this session's games and when, as [[account id, time], ...]. Saves by the same
    person less than 30 minutes apart are one edit (Most active counts edits, not saves)."""
    log_ = [e for e in log_ if isinstance(e, list) and len(e) == 2]
    if not by:
        return log_
    mine = [e for e in log_ if e[0] == by]
    try:
        if mine and datetime.fromisoformat(now) - datetime.fromisoformat(mine[-1][1]) < EDIT_STRETCH:
            mine[-1][1] = now  # same stretch: move its end along
            return log_
    except ValueError:
        pass
    return [*log_, [by, now]]


def _keep_game_footage(session, games):
    """A game added or stretched into a between-games stretch: copy that piece out of
    between/ (deleted after a while) into the session's own pieces, so it's kept."""
    if not pc.has_pieces(session):
        return
    try:
        sid = session["id"]
        moves = pc.keep_needed(session, games, storage.list_keys(f"{pc.BETWEEN_PREFIX}{sid}/"))
        if not moves:
            return
        for i, new_key in moves:
            storage.copy(session["pieces"][i]["key"], new_key, "video/mp4")
        with _games_lock:  # re-read: only the moved keys change
            fresh = _load_session(sid)
            for i, new_key in moves:
                if i < len(fresh.get("pieces") or []):
                    fresh["pieces"][i]["key"] = new_key
            storage.put_json(f"sessions/{sid}/session.json", fresh)
        _cache["at"] = 0
        log.info("kept %d between-games piece(s) of %s: games now cover them", len(moves), sid)
    except Exception:  # never fails the games save; the next save tries again
        log.exception("couldn't keep between-games footage for %s", session.get("id"))


def _remember_players(games, names=()):
    """Keep a shared roster of everyone who's ever played (each one's last character, and the
    on-screen spellings confirmed for them): the suggestions on the Players tab, and what the
    uploader matches names read off the screen against."""
    players = [p for g in games for p in g["players"] if p["name"]] + [{"name": n, "character": ""} for n in names]
    if not players:
        return
    with _games_lock:
        roster = _load_roster()
        spelling = {n.lower(): n for n in roster["players"]}
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        for p in players:
            entry = roster["players"].setdefault(spelling.setdefault(p["name"].lower(), p["name"]), {})
            entry["last_seen"] = now
            if p["character"] and not p.get("random"):  # what Random gave them isn't their pick
                entry["last_character"] = p["character"]
            # The uploader read this name differently on screen: remember that spelling, so
            # it's matched to this player automatically next time.
            read = p.get("read") or ""
            if read and read.lower() != p["name"].lower() and read not in entry.setdefault("aliases", []):
                entry["aliases"] = (entry["aliases"] + [read])[-20:]
        storage.put_json("roster.json", roster)


# ---------------------------------------------------------------------------
# Library: every game and clip from every session in one list, for the Stats and Find
# tabs (the browser does the filtering and counting). Reading every session's files takes
# a moment, so it's cached; saving games, making a clip or deleting anything clears it.
# ---------------------------------------------------------------------------
_library = {"at": 0.0, "data": None}
_library_lock = threading.Lock()
LIBRARY_SECONDS = 120


def _forget_library():
    _library["at"] = 0


def _played_at(session, seconds):
    """When something in a session happened: the recording's start plus `seconds`."""
    try:
        start = datetime.fromisoformat(session["recorded_at"])
    except (KeyError, TypeError, ValueError):
        return None
    return (start + timedelta(seconds=seconds or 0)).isoformat(timespec="seconds")


def _session_library(s, public_ids, spelling=None):
    sid = s["id"]
    games_data = _load_games(sid, s)
    games = games_data["games"]
    numbers = {w[0]["id"]: i + 1 for i, w in enumerate(gm.game_windows(games))}
    clips = [storage.get_json(k) for k in storage.list_keys(f"sessions/{sid}/clips/") if k.endswith(".json")]
    session_info = {"session_id": sid, "session_title": s.get("title") or sid}
    out_games = {}
    for g in games:
        out_games[g["id"]] = {
            **{k: g.get(k) for k in ("id", "name", "start", "end", "mode", "winner")},
            # One spelling per person, whatever capitals an older save used.
            "players": [{**p, "name": (spelling or {}).get((p.get("name") or "").lower(), p.get("name"))}
                        for p in g.get("players") or []],
            **session_info, "number": numbers.get(g["id"]), "label": gm.game_label(games, g),
            "played_at": _played_at(s, g.get("start") or g.get("end")), "clip_ids": []}
    out_clips = []
    for c in clips:
        if not c:
            continue
        g = gm.game_for(games, c.get("start", 0))
        view = _clip_view(c, public_ids)
        out_clips.append({k: view.get(k) for k in ("id", "title", "start", "end", "duration", "created_at", "share_url",
                                                   "download_url", "thumb_url", "public")}
                         | session_info | {"game_id": g["id"] if g else None, "played_at": _played_at(s, c.get("start"))})
        if g:
            out_games[g["id"]]["clip_ids"].append(c["id"])
    events = [("clips", c.get("by"), c.get("created_at")) for c in clips if c]
    events += [("edits", by, at) for by, at in games_data.get("edit_log") or []]
    for k in storage.list_keys(f"sessions/{sid}/analysis/"):
        if k.endswith(".json") and k.count("/") == 3:
            nb = storage.get_json(k) or {}
            events.append(("analyses", nb.get("owner"), nb.get("created_at")))
    return list(out_games.values()), out_clips, [e for e in events if e[1] and e[2]]


def _activity(events):
    """Most active (Stats, Fun mode): each account's clips, game edits and analyses, as lists of
    times so the page can count any window. Everyone with an account is listed, even at zero."""
    users = acc.load(storage)["users"]
    out = {uid: {"name": u.get("player") or u.get("display") or u.get("username") or "?",
                 "avatar": acc.public_view(u)["avatar"], "clips": [], "edits": [], "analyses": []}
           for uid, u in users.items()}
    for kind, by, at in events:
        if by in out:
            out[by][kind].append(at)
    return list(out.values())


def _library_data(refresh=False):
    with _library_lock:
        if refresh or not _library["data"] or time.time() - _library["at"] >= LIBRARY_SECONDS:
            sessions = _all_sessions(force=refresh)
            public_ids = _public_clip_ids()
            spelling = _spellings()
            with ThreadPoolExecutor(8) as pool:
                parts = list(pool.map(lambda s: _session_library(s, public_ids, spelling), sessions))
            events = [e for _, _, es in parts for e in es]
            data = {"games": [g for gs, _, _ in parts for g in gs], "clips": [c for _, cs, _ in parts for c in cs],
                    "characters": gm.CHARACTERS, "other_players": _other_players(), "activity": _activity(events),
                    "clips_by": dict(Counter(by for kind, by, _ in events if kind == "clips"))}
            _library.update(at=time.time(), data=data)
        return _library["data"]


@app.get("/api/library")
def library(request: Request, refresh: bool = False):
    data = {k: v for k, v in _library_data(refresh).items() if k != "clips_by"}
    if _is_admin(request):
        return {**data, "admin": True}
    # Sweat mode (win rates) is admin-only: without the admin login, the full list of games
    # goes out without who won, so win rates can't be worked out from it.
    return {**data, "admin": False, "games": [{**g, "winner": None} for g in data["games"]]}


@app.get("/api/meta")
def meta():
    roster = _load_roster()["players"]
    names = sorted(roster, key=lambda n: roster[n].get("last_seen", ""), reverse=True)
    return {"characters": gm.CHARACTERS,
            "roster": [{"name": n, "last_character": roster[n].get("last_character", ""),
                        "other": bool(roster[n].get("other"))} for n in names]}


def _other_players():
    """Names marked "Other" (people who don't play with us often): Stats counts them together."""
    roster = _load_roster()["players"]
    return sorted(n for n, e in roster.items() if e.get("other"))


class RosterBody(BaseModel):
    other: bool


@app.put("/api/roster/{name}")
def set_roster_player(name: str, body: RosterBody):
    """Mark someone as "Other" (or not). Matches the roster's spelling, ignoring case."""
    name = name.strip()[:40]
    if not name:
        raise HTTPException(400, "No name.")
    with _games_lock:
        roster = _load_roster()
        key = next((n for n in roster["players"] if n.lower() == name.lower()), name)
        entry = roster["players"].setdefault(key, {})
        if body.other:
            entry["other"] = True
        else:
            entry.pop("other", None)
        storage.put_json("roster.json", roster)
    _library["at"] = 0.0  # Stats picks it up on its next load
    return {"name": key, "other": body.other}


# ---------------------------------------------------------------------------
# Analysis notebooks: open to everyone logged in, except deleting a whole notebook
# (Pro: /api/admin/* needs the admin login). See analysis.py.
# A notebook made by a Discord account records it as "owner". The owner can make it
# private: then only they and Pros can list, open, change or export it (anyone else gets
# a 404, as if it wasn't there). Notebooks from before accounts have no owner: shared.
# Snaps are made with ffmpeg: stills from the full-quality original, GIFs from the preview.
# ---------------------------------------------------------------------------
_nb_locks: dict[str, asyncio.Lock] = {}


def _nb_lock(aid):
    return _nb_locks.setdefault(aid, asyncio.Lock())


def _nb_mine(request, nb):
    user = _user(request)
    return bool(user and nb.get("owner") and nb["owner"] == user["id"])


def _nb_visible(request, nb):
    """Shared notebooks: everyone logged in. Private ones: the owner and Pros."""
    return not nb.get("private") or _nb_mine(request, nb) or _is_admin(request)


def _owner_name(owner):
    u = acc.load(storage)["users"].get(owner) if owner else None
    return (u.get("player") or u.get("display") or u.get("username") or "") if u else ""


def _nb_access(request, nb):
    """Who made it and whether it's private, as the browser shows it."""
    return {"owner_name": _owner_name(nb.get("owner")), "private": bool(nb.get("private")),
            "mine": _nb_mine(request, nb)}


def _analysis_list(sid, request):
    out = []
    for k in storage.list_keys(f"sessions/{sid}/analysis/"):
        if k.endswith(".json") and k.count("/") == 3:
            nb = storage.get_json(k)
            if nb and _nb_visible(request, nb):
                out.append({"id": nb["id"], "title": nb.get("title", ""), "of": nb.get("of") or {},
                            "entries": len(nb.get("entries", [])), "updated_at": nb.get("updated_at"),
                            **_nb_access(request, nb)})
    return sorted(out, key=lambda a: a.get("updated_at") or "", reverse=True)


def _load_nb(sid, aid, request):
    """The notebook, or 404 if it doesn't exist or is someone else's private one."""
    if not SESSION_ID.match(sid) or not an.ANALYSIS_ID.match(aid):
        raise HTTPException(404, "No such analysis")
    nb = storage.get_json(an.key(sid, aid))
    if not nb or not _nb_visible(request, nb):
        raise HTTPException(404, "No such analysis")
    return nb


def _save_nb(sid, nb):
    nb["updated_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    nb["entries"].sort(key=lambda e: e["t"])
    storage.put_json(an.key(sid, nb["id"]), nb)


def _entry_view(sid, aid, e):
    ttl = settings.presign_seconds
    view = dict(e)
    if e.get("image"):
        view["image_url"] = storage.presign(an.file_key(sid, aid, e["id"], "jpg"), ttl)
    if e.get("gif"):
        view["gif_url"] = storage.presign(an.file_key(sid, aid, e["id"], "gif"), ttl)
    return view


def _nb_view(sid, nb, request):
    return {**nb, **_nb_access(request, nb), "session_id": sid,
            "entries": [_entry_view(sid, nb["id"], e) for e in nb["entries"]]}


class NewAnalysisBody(BaseModel):
    title: str = Field(default="", max_length=120)
    game: str | None = Field(default=None, max_length=40)
    clip: str | None = Field(default=None, max_length=40)
    private: bool = False  # only for Discord accounts (they own it); ignored otherwise


@app.get("/api/sessions/{sid}/analyses")
def list_analyses(sid: str, request: Request):
    _load_session(sid)
    return _analysis_list(sid, request)


@app.post("/api/sessions/{sid}/analyses")
def create_analysis(sid: str, body: NewAnalysisBody, request: Request):
    _load_session(sid)
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    of = {"game": body.game} if body.game else {"clip": body.clip} if body.clip else {}
    nb = {"id": an.new_id("a"), "title": body.title.strip() or "Analysis", "of": of, "summary": "",
          "created_at": now, "entries": []}
    user = _user(request)
    if user:  # the old admin password has no account: its notebooks stay shared, like old ones
        nb.update(owner=user["id"], private=bool(body.private))
    _save_nb(sid, nb)
    log.info("analysis %s made for session %s (%s)%s", nb["id"], sid, of, " private" if nb.get("private") else "")
    return _nb_view(sid, nb, request)


@app.get("/api/sessions/{sid}/analyses/{aid}")
def get_analysis(sid: str, aid: str, request: Request):
    return _nb_view(sid, _load_nb(sid, aid, request), request)


class AnalysisPatch(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    summary: str | None = Field(default=None, max_length=8000)
    private: bool | None = None  # owner only


@app.patch("/api/sessions/{sid}/analyses/{aid}")
async def patch_analysis(sid: str, aid: str, body: AnalysisPatch, request: Request):
    async with _nb_lock(aid):
        nb = await asyncio.to_thread(_load_nb, sid, aid, request)
        if body.private is not None and body.private != bool(nb.get("private")):
            if not _nb_mine(request, nb):
                raise HTTPException(403, "Only the person who made this notebook can make it private or shared.")
            nb["private"] = body.private
            log.info("analysis %s in session %s is now %s", aid, sid, "private" if body.private else "shared")
        if body.title is not None:
            nb["title"] = body.title.strip() or nb["title"]
        if body.summary is not None:
            nb["summary"] = body.summary.strip()
        await asyncio.to_thread(_save_nb, sid, nb)
    return {"title": nb["title"], "summary": nb["summary"], "updated_at": nb["updated_at"],
            **_nb_access(request, nb)}


@app.delete("/api/admin/sessions/{sid}/analyses/{aid}")
async def delete_analysis(sid: str, aid: str, request: Request):
    async with _nb_lock(aid):
        await asyncio.to_thread(_load_nb, sid, aid, request)
        files = await asyncio.to_thread(storage.list_keys, f"sessions/{sid}/analysis/{aid}/")
        await asyncio.to_thread(storage.delete_keys, [an.key(sid, aid), *files])
    return {"deleted": True}


class EntryBody(BaseModel):
    kind: str
    t: float = Field(ge=0)
    len: float | None = None
    note: str = Field(default="", max_length=4000)
    tags: list[str] = Field(default_factory=list, max_length=20)
    shapes: list[dict] = Field(default_factory=list, max_length=an.MAX_SHAPES)
    overlay: str | None = Field(default=None, max_length=12_000_000)  # the drawing as a PNG data URL
    render: bool = True  # PUT: false = only the note/tags changed, keep the pictures


async def _render_entry(session, sid, aid, entry, overlay):
    """Makes the entry's picture (and GIF) and uploads them. Returns the flags to store."""
    if entry["kind"] == "note":
        return {"image": False, "gif": False}
    png = an.tmp_path(settings.work_dir, "overlay.png") if overlay else None
    jpg = an.tmp_path(settings.work_dir, "snap.jpg")
    gif = an.tmp_path(settings.work_dir, "snap.gif")
    list_file = None
    ttl = 3600
    try:
        if png:
            png.write_bytes(overlay)
        # Stills: the exact frame, full quality. The preview is the fallback (older sessions).
        presign = lambda k: storage.presign(k, ttl)  # noqa: E731
        t = entry["t"]
        _, still_src, offset, _ = pc.video_input(session, t, t, presign, settings.work_dir)
        preview_key = (session.get("preview") or {}).get("game")
        try:
            await an.make_still(session, still_src, t - offset, png, jpg)
        except RuntimeError:
            if not preview_key or pc.has_pieces(session):
                raise
            await an.make_still(session, presign(preview_key), t, png, jpg)
        await asyncio.to_thread(storage.upload_file, jpg, an.file_key(sid, aid, entry["id"], "jpg"), "image/jpeg")
        flags = {"image": True, "gif": False}
        if entry["kind"] == "gif":
            # From the full-quality video (scaled down while converting); older sessions
            # without a playable original use the preview.
            if pc.has_pieces(session) or not preview_key:
                gif_args, gif_src, gif_off, list_file = pc.video_input(session, max(0.0, t - entry["len"]), t,
                                                                         presign, settings.work_dir)
            else:
                gif_args, gif_src, gif_off = [], presign(preview_key), 0.0
            await an.make_gif(session, gif_src, t - gif_off, entry["len"], png, gif, input_args=gif_args)
            await asyncio.to_thread(storage.upload_file, gif, an.file_key(sid, aid, entry["id"], "gif"), "image/gif")
            flags["gif"] = True
        return flags
    finally:
        for f in (png, jpg, gif, list_file):
            if f:
                f.unlink(missing_ok=True)


async def _save_entry(sid, aid, body, request, eid=None):
    session = await asyncio.to_thread(_load_session, sid)
    await asyncio.to_thread(_load_nb, sid, aid, request)  # 404 before doing any work
    try:
        entry = an.clean_entry(body.model_dump(), session.get("duration"))
        overlay = an.decode_overlay(body.overlay) if entry["shapes"] else None
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e))
    entry["id"] = eid or an.new_id("e")
    old = None
    if eid:
        old = next((e for e in (await asyncio.to_thread(_load_nb, sid, aid, request))["entries"] if e["id"] == eid), None)
        if not old:
            raise HTTPException(404, "No such entry")
    if old and not body.render and old["kind"] == entry["kind"] and old["t"] == entry["t"]:
        entry.update(image=old.get("image", False), gif=old.get("gif", False),
                     shapes=old.get("shapes", []), **({"len": old["len"]} if "len" in old else {}))
    else:
        try:
            entry.update(await _render_entry(session, sid, aid, entry, overlay))
        except RuntimeError as e:
            log.error("analysis snap failed: %s", e)
            raise HTTPException(502, f"Couldn't make the picture ({e}).")
        if old and old.get("gif") and not entry["gif"]:
            await asyncio.to_thread(storage.delete_keys, [an.file_key(sid, aid, eid, "gif")])
        if old and old.get("image") and not entry["image"]:
            await asyncio.to_thread(storage.delete_keys, [an.file_key(sid, aid, eid, "jpg")])
    entry["created_at"] = (old or {}).get("created_at") or datetime.now(timezone.utc).isoformat(timespec="seconds")
    async with _nb_lock(aid):
        nb = await asyncio.to_thread(_load_nb, sid, aid, request)
        nb["entries"] = [e for e in nb["entries"] if e["id"] != entry["id"]] + [entry]
        await asyncio.to_thread(_save_nb, sid, nb)
    return _entry_view(sid, aid, entry)


@app.post("/api/sessions/{sid}/analyses/{aid}/entries")
async def add_entry(sid: str, aid: str, body: EntryBody, request: Request):
    return await _save_entry(sid, aid, body, request)


@app.put("/api/sessions/{sid}/analyses/{aid}/entries/{eid}")
async def update_entry(sid: str, aid: str, eid: str, body: EntryBody, request: Request):
    if not an.ENTRY_ID.match(eid):
        raise HTTPException(404, "No such entry")
    return await _save_entry(sid, aid, body, request, eid)


@app.delete("/api/sessions/{sid}/analyses/{aid}/entries/{eid}")
async def delete_entry(sid: str, aid: str, eid: str, request: Request):
    async with _nb_lock(aid):
        nb = await asyncio.to_thread(_load_nb, sid, aid, request)
        if not any(e["id"] == eid for e in nb["entries"]):
            raise HTTPException(404, "No such entry")
        nb["entries"] = [e for e in nb["entries"] if e["id"] != eid]
        await asyncio.to_thread(_save_nb, sid, nb)
    await asyncio.to_thread(storage.delete_keys, [an.file_key(sid, aid, eid, x) for x in ("jpg", "gif")])
    return {"deleted": True}


def _matchup(g):
    ps = [p for p in g.get("players") or [] if p.get("name") or p.get("character")]
    text = lambda p: f"{p['name']} ({p['character']})" if p.get("name") and p.get("character") else p.get("name") or p.get("character")
    if g.get("mode") == "teams":
        return " vs ".join(" & ".join(p.get("name") or p.get("character") for p in ps if p.get("team") == t) or "?"
                           for t in ("red", "blue"))
    return (" · " if g.get("mode") == "ffa" else " vs ").join(text(p) for p in ps)


@app.get("/api/sessions/{sid}/analyses/{aid}/docx")
def export_docx(sid: str, aid: str, request: Request):
    session = _load_session(sid)
    nb = _load_nb(sid, aid, request)
    games = _load_games(sid, session)["games"]
    bits = [session.get("title") or sid]
    if (nb.get("of") or {}).get("game"):
        g = next((g for g in games if g["id"] == nb["of"]["game"]), None)
        if g:
            bits += [gm.game_label(games, g), _matchup(g)]
    elif (nb.get("of") or {}).get("clip"):
        clip = storage.get_json(f"sessions/{sid}/clips/{nb['of']['clip']}.json")
        if clip:
            bits.append(f"Clip: {clip.get('title')}")
    base = str(request.base_url).rstrip("/")

    def image_for(e):
        if e.get("gif"):
            return storage.get_bytes(an.file_key(sid, aid, e["id"], "gif"))
        if e.get("image"):
            return storage.get_bytes(an.file_key(sid, aid, e["id"], "jpg"))
        return None

    data = an.build_docx(nb, " · ".join(b for b in bits if b), lambda t: f"{base}/#/s/{sid}?t={t:.2f}", image_for)
    name = an.docx_name(nb.get("title"))
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store"})
