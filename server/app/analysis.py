"""Analysis notebooks: go through a game or clip, snap stills or short GIFs, draw on them,
write notes, then export the lot as a Word file.

Stored per session, next to games.json:
  sessions/<sid>/analysis/<aid>.json          the notebook
  sessions/<sid>/analysis/<aid>/<eid>.jpg     each snap's picture, drawing burned in
  sessions/<sid>/analysis/<aid>/<eid>.gif     ...and its GIF, for GIF snaps

A notebook:
  {"id": "a1b2c3d4", "title": "Game 3 analysis", "of": {"game": "g1a2b3c"} | {"clip": "Xk3..."},
   "summary": "Takeaways for the whole game", "created_at": "...", "updated_at": "...",
   "owner": "<account id>", "private": false,   # owner: the Discord account that made it (absent
                                                 # on older ones = shared); private: owner + Pros only
   "entries": [entry, ...]}            # kept in video order
An entry:
  {"id": "e1a2b3c4", "t": 77.2,         # seconds into the session video (the moment you paused on)
   "kind": "still" | "gif" | "note",
   "len": 3,                            # GIFs: seconds of video, ending at t
   "note": "Gave up center...", "tags": ["Advantage"],
   "shapes": [{"shape": "pen" | "arrow" | "circle" | "text", "color": "#ff3b30",
               "points": [[x, y], ...],  # fractions of the frame: 0,0 = top left, 1,1 = bottom right
               "text": "center!"}],      # text only
   "image": true, "gif": true}          # which files exist

Shapes are kept so a drawing can be changed later; the browser also sends them drawn as a
transparent PNG, which ffmpeg lays over the frame, so the export needs nothing special.
"""
import asyncio
import base64
import io
import re
import secrets
from pathlib import Path

ANALYSIS_ID = re.compile(r"^a[0-9a-f]{8}$")
ENTRY_ID = re.compile(r"^e[0-9a-f]{8}$")
KINDS = ("still", "gif", "note")
SHAPES = ("pen", "arrow", "circle", "text")
TAGS = ("Neutral", "Advantage", "Disadvantage", "Edgeguard", "Ledge", "Habit")
STILL_WIDTH = 1280
GIF_WIDTH = 480
GIF_FPS = 15
GIF_MIN, GIF_MAX, GIF_DEFAULT = 1.0, 10.0, 5.0
MAX_SHAPES = 200
MAX_POINTS = 2000
COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


def new_id(prefix):
    return prefix + secrets.token_hex(4)


def key(sid, aid):
    return f"sessions/{sid}/analysis/{aid}.json"


def file_key(sid, aid, eid, ext):
    return f"sessions/{sid}/analysis/{aid}/{eid}.{ext}"


def _num(v):
    v = float(v)
    if v != v or v in (float("inf"), float("-inf")):
        raise ValueError("Not a number.")
    return v


def clean_shapes(shapes):
    out = []
    for s in (shapes or [])[:MAX_SHAPES]:
        kind = s.get("shape")
        if kind not in SHAPES:
            raise ValueError(f"Unknown shape {kind!r}.")
        color = s.get("color") if COLOR.match(str(s.get("color", ""))) else "#ff3b30"
        pts = [[round(min(1.5, max(-.5, _num(p[0]))), 4), round(min(1.5, max(-.5, _num(p[1]))), 4)]
               for p in (s.get("points") or [])[:MAX_POINTS]]
        if not pts:
            continue
        shape = {"shape": kind, "color": color, "points": pts}
        if kind == "text":
            shape["text"] = str(s.get("text", ""))[:80]
            if not shape["text"].strip():
                continue
        out.append(shape)
    return out


def clean_entry(body, duration):
    kind = body.get("kind")
    if kind not in KINDS:
        raise ValueError("kind must be still, gif or note.")
    t = _num(body.get("t", 0))
    if t < 0 or (duration and t > duration + 1):
        raise ValueError("That time isn't in the recording.")
    entry = {"t": round(t, 3), "kind": kind,
             "note": str(body.get("note") or "").strip()[:4000],
             "tags": [g for g in TAGS if g in (body.get("tags") or [])],
             "shapes": clean_shapes(body.get("shapes")) if kind != "note" else []}
    if kind == "gif":
        entry["len"] = round(min(GIF_MAX, max(GIF_MIN, _num(body.get("len") or GIF_DEFAULT))), 2)
    return entry


def decode_overlay(data_url):
    """The drawing, as the PNG data URL the browser made. None = nothing drawn."""
    if not data_url:
        return None
    m = re.match(r"^data:image/png;base64,(.+)$", data_url, re.S)
    if not m:
        raise ValueError("The drawing must be a PNG.")
    raw = base64.b64decode(m.group(1), validate=False)
    if len(raw) > 8 * 1024 * 1024 or not raw.startswith(b"\x89PNG"):
        raise ValueError("The drawing isn't a usable PNG.")
    return raw


def _size(session, width):
    g = session.get("game") or {}
    w, h = g.get("width") or 1920, g.get("height") or 1080
    width = min(width, w - (w % 2))
    return width, max(2, round(width * h / w / 2) * 2)


async def _run(cmd, timeout=90):
    proc = await asyncio.create_subprocess_exec(*cmd, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
    try:
        _, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        raise RuntimeError("Making the picture took too long.")
    if proc.returncode != 0:
        tail = err.decode(errors="replace").strip().splitlines()
        raise RuntimeError("ffmpeg failed: " + (tail[-1] if tail else f"exit code {proc.returncode}"))


async def make_still(session, video_url, t, overlay_png, out_path, input_args=()):
    """The exact frame at t (seconds into video_url), STILL_WIDTH wide, with the drawing on
    top, as a JPEG. input_args: options before the input (a concat list of pieces)."""
    w, h = _size(session, STILL_WIDTH)
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", f"{max(0.0, t):.3f}", *input_args, "-i", video_url]
    if overlay_png:
        cmd += ["-i", str(overlay_png), "-filter_complex",
                f"[0:v]scale={w}:{h}[v];[1:v]scale={w}:{h}[o];[v][o]overlay=format=auto[out]", "-map", "[out]"]
    else:
        cmd += ["-vf", f"scale={w}:{h}"]
    cmd += ["-frames:v", "1", "-q:v", "3", str(out_path)]
    await _run(cmd)


async def make_gif(session, video_url, t, length, overlay_png, out_path, input_args=()):
    """`length` seconds ending at t, GIF_WIDTH wide at GIF_FPS, drawing on top the whole time.
    Made from the full-quality video and scaled down here."""
    w, h = _size(session, GIF_WIDTH)
    start = max(0.0, t - length)
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-ss", f"{start:.3f}", "-t", f"{t - start:.3f}",
           *input_args, "-i", video_url]
    pre = f"[0:v]fps={GIF_FPS},scale={w}:{h}:flags=lanczos[v]"
    if overlay_png:
        cmd += ["-i", str(overlay_png)]
        pre += f";[1:v]scale={w}:{h}[o];[v][o]overlay=format=auto[v2]"
        last = "[v2]"
    else:
        last = "[v]"
    graph = (f"{pre};{last}split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];"
             f"[b][p]paletteuse=dither=bayer:bayer_scale=4[out]")
    cmd += ["-filter_complex", graph, "-map", "[out]", "-an", "-loop", "0", str(out_path)]
    await _run(cmd, timeout=150)


# ---------------------------------------------------------------------------
# Word export
# ---------------------------------------------------------------------------
def _fmt(sec):
    m, s = divmod(float(sec), 60)
    h, m = divmod(int(m), 60)
    return f"{h}:{m:02d}:{s:04.1f}" if h else f"{m}:{s:04.1f}"


def _hyperlink(paragraph, url, text):
    """python-docx has no hyperlink helper: add the relationship and the run by hand."""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.opc.constants import RELATIONSHIP_TYPE as RT
    r_id = paragraph.part.relate_to(url, RT.HYPERLINK, is_external=True)
    link = OxmlElement("w:hyperlink")
    link.set(qn("r:id"), r_id)
    run = OxmlElement("w:r")
    props = OxmlElement("w:rPr")
    for tag, val in (("w:color", "1A5FD0"), ("w:u", "single"), ("w:b", None)):
        e = OxmlElement(tag)
        if val:
            e.set(qn("w:val"), val)
        props.append(e)
    run.append(props)
    t = OxmlElement("w:t")
    t.text = text
    run.append(t)
    link.append(run)
    paragraph._p.append(link)


def build_docx(nb, subtitle, link_for, image_for):
    """The notebook as a .docx (bytes). link_for(t) = URL of that moment on the site;
    image_for(entry) = picture bytes to show (GIF for GIF snaps, else the JPEG) or None."""
    from docx import Document
    from docx.shared import Inches, Pt, RGBColor

    doc = Document()
    for s in doc.sections:
        s.left_margin = s.right_margin = Inches(0.9)
    doc.styles["Normal"].font.size = Pt(11)
    doc.add_heading(nb.get("title") or "Analysis", level=0)
    p = doc.add_paragraph(subtitle)
    p.runs[0].font.color.rgb = RGBColor(0x5B, 0x60, 0x70)
    if nb.get("summary"):
        doc.add_heading("Takeaways", level=2)
        for line in nb["summary"].splitlines():
            if line.strip():
                doc.add_paragraph(line.strip())
    for e in nb.get("entries", []):
        head = doc.add_paragraph()
        head.paragraph_format.space_before = Pt(14)
        _hyperlink(head, link_for(e["t"]), _fmt(e["t"]))
        bits = {"gif": f"GIF, {e.get('len', GIF_DEFAULT):g} s", "still": "Still", "note": "Note"}[e["kind"]]
        meta = head.add_run(f"   {bits}" + (f" · {', '.join(e['tags'])}" if e.get("tags") else ""))
        meta.font.size = Pt(9)
        meta.font.color.rgb = RGBColor(0x5B, 0x60, 0x70)
        img = image_for(e)
        if img:
            doc.add_picture(io.BytesIO(img), width=Inches(5.5))
        if e.get("note"):
            for line in e["note"].splitlines():
                doc.add_paragraph(line)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def docx_name(title):
    return (re.sub(r"[^A-Za-z0-9]+", "-", title or "analysis").strip("-")[:60] or "analysis") + ".docx"


def tmp_path(work_dir, name):
    Path(work_dir).mkdir(parents=True, exist_ok=True)
    return Path(work_dir) / f"an-{secrets.token_hex(6)}-{name}"
