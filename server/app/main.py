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
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import auth, clipper, framequiz
from . import games as gm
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
    return (path in ("/login", "/healthz", "/admin", "/admin/login", "/admin/logout")
            or path.startswith("/static/") or path.startswith("/c/"))


def _logged_in(request):
    return (auth.token_valid(settings, request.cookies.get(auth.COOKIE_NAME))
            or auth.admin_token_valid(settings, request.cookies.get(auth.ADMIN_COOKIE_NAME)))


def _can_view_clip(request, clip_id):
    return settings.public_clip_links or _logged_in(request) or storage.exists(f"public/{clip_id}")


def _login_redirect(request):
    # Send them back to what they asked for (e.g. a clip link) after logging in.
    target = request.url.path + (f"?{request.url.query}" if request.url.query else "")
    return RedirectResponse(f"/login?next={quote(target, safe='')}" if target != "/" else "/login", status_code=303)


@app.middleware("http")
async def require_login(request: Request, call_next):
    if request.url.path.startswith("/api/admin/"):
        if auth.admin_token_valid(settings, request.cookies.get(auth.ADMIN_COOKIE_NAME)):
            return await call_next(request)
        return JSONResponse({"detail": "Admin login needed"}, status_code=401)
    if _is_public(request.url.path) or _logged_in(request):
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
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(auth.COOKIE_NAME)
    return resp


@app.get("/healthz")
def healthz():
    pool = quiz.pool or {}
    # Public, so the quiz's weekly fetch can be checked without logging in.
    return {"ok": True, "quiz": {"week": pool.get("week"), "moves": len(pool.get("moves", [])), "fetching": quiz._busy,
                                 "failed_at": quiz._failed_at or None}}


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
def get_session(sid: str):
    s = _load_session(sid)
    clips = [storage.get_json(k) for k in storage.list_keys(f"sessions/{sid}/clips/") if k.endswith(".json")]
    clips = sorted((c for c in clips if c), key=lambda c: c["created_at"], reverse=True)
    public_ids = _public_clip_ids() if clips else set()
    ttl = settings.presign_seconds
    games_view = _games_view(sid, s)
    for c in clips:  # each clip shows the game it starts in, as that game is now
        c["game"] = gm.clip_game(gm.game_for(games_view["games"], c.get("start", 0)))
    return {
        **s,
        "preview_url": storage.presign(s["preview"]["game"], ttl),
        # Full-quality original, when browsers can play it: the player shows exactly what
        # clips will contain. The light preview stays as the fallback / data-saver.
        "original_url": storage.presign(s["original"]["game"], ttl) if clipper.browser_playable(s) else None,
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
async def create_clip(sid: str, req: ClipRequest):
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
    asyncio.create_task(_run_job(JOBS[job_id], session, req))
    return {"job_id": job_id}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job (the server may have restarted)")
    return job


async def _run_job(job, session, req):
    global _slots
    if _slots is None:
        _slots = asyncio.Semaphore(settings.max_parallel_clips)
    clip_id = secrets.token_urlsafe(9)
    has_video = req.game_video or bool(req.cams)
    ext = ".mp4" if has_video else ".m4a"
    cams = clipper.session_webcams(session)
    settings.work_dir.mkdir(parents=True, exist_ok=True)
    out = settings.work_dir / f"{clip_id}{ext}"
    try:
        async with _slots:
            job["status"] = "encoding"
            ttl = 3 * 3600
            game_url = storage.presign(session["original"]["game"], ttl)
            cam_urls = {c["id"]: storage.presign(c["original"], ttl) for c in cams if c.get("original")}
            placements = [c.model_dump() for c in req.cams]
            source = await _source_info(session, game_url)
            cmd = clipper.build_command(session, req.start, req.end, req.game_video, placements, req.audio,
                                        game_url, cam_urls, out, settings, source=source)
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
        title = req.title.strip() or gm.default_clip_title(games_now, req.start)  # e.g. "Game 3 - Untitled"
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
        await asyncio.to_thread(storage.put_json, f"sessions/{session['id']}/clips/{clip_id}.json", meta)
        job.update(status="done", progress=1.0, clip=_clip_view(meta))
        _forget_library()
    except Exception as e:  # report any failure to the browser instead of hanging
        log.exception("clip job failed")
        job.update(status="error", error=str(e))
    finally:
        out.unlink(missing_ok=True)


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


class PublicBody(BaseModel):
    public: bool


@app.put("/api/clips/{clip_id}/public")
def set_clip_public(clip_id: str, body: PublicBody):
    """Makes one clip's link work without the password (or stops that). Anyone logged in
    to the site can do this; they can already download and repost the clip anyway."""
    if not CLIP_ID.match(clip_id) or not storage.list_keys(f"clips/{clip_id}/"):
        raise HTTPException(404, "No such clip")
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
        "total_bytes": sum(session_sizes.values()) + sum(clip_sizes.values()),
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
    storage.delete_keys([k for k in session_keys if not k.endswith("/session.json")] + clip_keys)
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
def save_games(sid: str, body: GamesBody):
    session = _load_session(sid)
    try:
        cleaned = [gm.clean(g, session.get("duration"), i + 1) for i, g in enumerate(body.games)]
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e))
    cleaned.sort(key=lambda g: g["start"] if g["start"] is not None else (g["end"] or 0))
    with _games_lock:
        current = _load_games(sid, session)
        if body.version != current["version"]:
            return JSONResponse({"detail": "Someone else just changed these games.", "games": current["games"],
                                 "games_version": current["version"], "players": current["players"]}, status_code=409)
        # Anyone named in a game is one of the session's players, even if the list missed them.
        players = gm.clean_session_players([*(body.players if body.players is not None else current["players"]),
                                            *(p["name"] for g in cleaned for p in g["players"])])
        data = {"version": current["version"] + 1, "games": cleaned, "players": players,
                "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        storage.put_json(f"sessions/{sid}/games.json", data)
        storage.put_json(f"sessions/{sid}/games-history/{data['version']}.json", data)
    _summaries.pop(sid, None)  # the session list's counts
    _remember_players(cleaned, players)
    _forget_library()
    return {"games": data["games"], "games_version": data["version"], "players": data["players"]}


def _remember_players(games, names=()):
    """Keep a shared roster of everyone who's ever played (each one's last character, and the
    on-screen spellings confirmed for them): the suggestions on the Players tab, and what the
    uploader matches names read off the screen against."""
    players = [p for g in games for p in g["players"] if p["name"]] + [{"name": n, "character": ""} for n in names]
    if not players:
        return
    with _games_lock:
        roster = storage.get_json("roster.json") or {"players": {}}
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        for p in players:
            entry = roster["players"].setdefault(p["name"], {})
            entry["last_seen"] = now
            if p["character"]:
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


def _session_library(s, public_ids):
    sid = s["id"]
    games = _load_games(sid, s)["games"]
    numbers = {w[0]["id"]: i + 1 for i, w in enumerate(gm.game_windows(games))}
    clips = [storage.get_json(k) for k in storage.list_keys(f"sessions/{sid}/clips/") if k.endswith(".json")]
    session_info = {"session_id": sid, "session_title": s.get("title") or sid}
    out_games = {}
    for g in games:
        out_games[g["id"]] = {
            **{k: g.get(k) for k in ("id", "name", "start", "end", "mode", "players", "winner")},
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
    return list(out_games.values()), out_clips


@app.get("/api/library")
def library(refresh: bool = False):
    quiz.ensure_fresh()
    with _library_lock:
        if not refresh and _library["data"] and time.time() - _library["at"] < LIBRARY_SECONDS:
            return _library["data"]
        sessions = _all_sessions(force=refresh)
        public_ids = _public_clip_ids()
        with ThreadPoolExecutor(8) as pool:
            parts = list(pool.map(lambda s: _session_library(s, public_ids), sessions))
        data = {"games": [g for gs, _ in parts for g in gs], "clips": [c for _, cs in parts for c in cs],
                "characters": gm.CHARACTERS, "other_players": _other_players()}
        _library.update(at=time.time(), data=data)
        return data


@app.get("/api/meta")
def meta():
    roster = (storage.get_json("roster.json") or {"players": {}})["players"]
    names = sorted(roster, key=lambda n: roster[n].get("last_seen", ""), reverse=True)
    return {"characters": gm.CHARACTERS,
            "roster": [{"name": n, "last_character": roster[n].get("last_character", ""),
                        "other": bool(roster[n].get("other"))} for n in names]}


# ---------------------------------------------------------------------------
# Sweat mode's shield-safety quiz (weekly moves from ultimateframedata.com, see framequiz.py)
# ---------------------------------------------------------------------------
quiz = framequiz.Quiz(settings.work_dir / "framequiz")
# Refreshes in the background when the week changes: checked whenever Stats or the quiz loads,
# so the new week's moves are usually ready by the time anyone needs them.


@app.get("/api/quiz")
def quiz_question(avoid: str = ""):
    return JSONResponse(quiz.question(avoid), headers={"Cache-Control": "no-store"})


class QuizGuess(BaseModel):
    guess: int = Field(ge=-200, le=200)


@app.post("/api/quiz/{mid}")
def quiz_answer(mid: str, body: QuizGuess):
    result = quiz.answer(mid, body.guess)
    if result is None:
        raise HTTPException(404, "That move has rotated out. Here's a new one.")
    return result


@app.get("/api/quiz/media/{mid}")
def quiz_media(mid: str):
    path = quiz.media_path(mid)
    if not path or not path.exists():
        raise HTTPException(404, "Not found")
    return FileResponse(path, headers={"Cache-Control": "private, max-age=86400"})


def _other_players():
    """Names marked "Other" (people who don't play with us often): Stats counts them together."""
    roster = (storage.get_json("roster.json") or {"players": {}})["players"]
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
        roster = storage.get_json("roster.json") or {"players": {}}
        key = next((n for n in roster["players"] if n.lower() == name.lower()), name)
        entry = roster["players"].setdefault(key, {})
        if body.other:
            entry["other"] = True
        else:
            entry.pop("other", None)
        storage.put_json("roster.json", roster)
    _library["at"] = 0.0  # Stats picks it up on its next load
    return {"name": key, "other": body.other}
