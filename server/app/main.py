"""Smash Clips web server: login, session list, clip jobs, share links."""
import asyncio
import logging
import re
import secrets
from urllib.parse import quote
import time
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import auth, clipper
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
    if path in ("/login", "/healthz") or path.startswith("/static/"):
        return True
    return settings.public_clip_links and path.startswith("/c/")


@app.middleware("http")
async def require_login(request: Request, call_next):
    if _is_public(request.url.path) or auth.token_valid(settings, request.cookies.get(auth.COOKIE_NAME)):
        return await call_next(request)
    if request.url.path.startswith("/api/"):
        return JSONResponse({"detail": "Not logged in"}, status_code=401)
    # Send them back to what they asked for (e.g. a clip link) after logging in.
    target = request.url.path + (f"?{request.url.query}" if request.url.query else "")
    return RedirectResponse(f"/login?next={quote(target, safe='')}" if target != "/" else "/login", status_code=303)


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
    return {"ok": True}


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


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


def _clip_view(meta):
    return {**meta, "share_url": f"/c/{meta['id']}", "download_url": f"/c/{meta['id']}?dl=1"}


@app.get("/api/sessions")
def list_sessions(refresh: bool = False):
    return [
        {k: s.get(k) for k in ("id", "title", "recorded_at", "duration", "markers")}
        | {"has_webcam": s.get("webcam") is not None}
        for s in _all_sessions(force=refresh)
    ]


@app.get("/api/sessions/{sid}")
def get_session(sid: str):
    s = _load_session(sid)
    clips = [storage.get_json(k) for k in storage.list_keys(f"sessions/{sid}/clips/") if k.endswith(".json")]
    clips = sorted((c for c in clips if c), key=lambda c: c["created_at"], reverse=True)
    ttl = settings.presign_seconds
    return {
        **s,
        "preview_url": storage.presign(s["preview"]["game"], ttl),
        "webcam_preview_url": storage.presign(s["preview"]["webcam"], ttl) if s["preview"].get("webcam") else None,
        "audio_names": [n for n in clipper.AUDIO_NAMES if n in s.get("audio_tracks", {})],
        "overlay": {"scale": settings.webcam_scale, "corner": settings.webcam_corner},
        "max_clip_seconds": settings.max_clip_seconds,
        "clips": [_clip_view(c) for c in clips],
    }


# ---------------------------------------------------------------------------
# Clip jobs. Encoding takes a while, so the browser gets a job id and polls it.
# Jobs live in memory: run the server with ONE worker process.
# ---------------------------------------------------------------------------
class ClipRequest(BaseModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    title: str = Field(default="", max_length=100)
    game_video: bool = True
    webcam: bool = True
    audio: list[str] = Field(default_factory=lambda: list(clipper.AUDIO_NAMES))


JOBS: dict[str, dict] = {}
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
    if req.webcam and not session.get("webcam"):
        req.webcam = False
    if not (req.game_video or req.webcam or req.audio):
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
    has_video = req.game_video or req.webcam
    ext = ".mp4" if has_video else ".m4a"
    settings.work_dir.mkdir(parents=True, exist_ok=True)
    out = settings.work_dir / f"{clip_id}{ext}"
    try:
        async with _slots:
            job["status"] = "encoding"
            ttl = 3 * 3600
            game_url = storage.presign(session["original"]["game"], ttl)
            cam_url = storage.presign(session["original"]["webcam"], ttl) if session["original"].get("webcam") else None
            cmd = clipper.build_command(session, req.start, req.end, req.game_video, req.webcam, req.audio,
                                        game_url, cam_url, out, settings)
            log.info("clip %s: %s", clip_id, " ".join(a if "://" not in a else "<url>" for a in cmd))

            def progress(p):
                job["progress"] = round(p, 3)

            code, tail = await clipper.run_ffmpeg(cmd, req.end - req.start, progress)
            if code != 0 or not out.exists():
                log.error("ffmpeg failed for clip %s:\n%s", clip_id, tail)
                raise RuntimeError("ffmpeg failed: " + (tail.splitlines()[-1] if tail else f"exit code {code}"))

        job["status"] = "uploading"
        name = _slug(req.title or f"{session['title']} {_fmt_time(req.start)}") + ext
        key = f"clips/{clip_id}/{name}"
        await asyncio.to_thread(storage.upload_file, out, key, "video/mp4" if has_video else "audio/mp4")
        meta = {
            "id": clip_id, "session_id": session["id"], "title": req.title or name.rsplit(".", 1)[0],
            "start": req.start, "end": req.end, "duration": round(req.end - req.start, 3),
            "game_video": req.game_video, "webcam": req.webcam, "audio": req.audio,
            "key": key, "filename": name, "size": out.stat().st_size,
            "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        await asyncio.to_thread(storage.put_json, f"sessions/{session['id']}/clips/{clip_id}.json", meta)
        job.update(status="done", progress=1.0, clip=_clip_view(meta))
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
def share_clip(clip_id: str, dl: bool = False):
    if not CLIP_ID.match(clip_id):
        raise HTTPException(404, "No such clip")
    keys = storage.list_keys(f"clips/{clip_id}/")
    if not keys:
        raise HTTPException(404, "No such clip")
    key = keys[0]
    url = storage.presign(key, settings.presign_seconds, download_name=key.rsplit("/", 1)[-1] if dl else None)
    return RedirectResponse(url, status_code=302)
