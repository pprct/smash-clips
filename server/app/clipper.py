"""Builds and runs the ffmpeg command that cuts a clip from the full-quality originals.

How a clip is made, in plain terms:
  * ffmpeg opens the originals through temporary storage links and jumps straight to
    the In point (it asks storage for just the bytes it needs, not the whole file).
  * If "Webcam overlay" is checked, the webcam is shrunk and placed in a corner.
  * Only the checked audio tracks are mixed together.
  * The result is re-encoded to H.264 + AAC MP4, which plays everywhere (Discord,
    phones, browsers). Re-encoding is required anyway for the overlay and the mix,
    and it makes the cut frame-accurate instead of snapping to the nearest keyframe.
"""
import asyncio
import json
from collections import deque

AUDIO_NAMES = ("game", "mic", "discord")


def _even(n):
    n = int(n)
    return n - (n % 2)


MAX_WEBCAMS = 5


def session_webcams(session):
    """The session's webcams as a list (0-5 items), each:
    {id, label, width, height, fps, offset, original, preview}.
    Sessions uploaded before multi-webcam support have a single "webcam" entry; they're
    read as a one-item list with id "cam1", so old sessions keep working."""
    if "webcams" in session:
        return session["webcams"] or []
    if session.get("webcam"):
        return [{
            "id": "cam1", "label": "Webcam", **session["webcam"],
            "offset": float(session.get("webcam_offset", 0)),
            "original": session["original"].get("webcam"),
            "preview": session.get("preview", {}).get("webcam"),
        }]
    return []


def default_layout(session, settings):
    """Where webcams go if nobody has moved them: WEBCAM_SCALE wide, stacked down the
    WEBCAM_CORNER side (top-left by default), wrapping to the other side after three.
    Positions are fractions of the game frame: x, y = top-left corner, w = width."""
    game = session.get("game") or {"width": 1920, "height": 1080}
    frame_ratio = game["width"] / game["height"]
    margin_x = settings.webcam_margin / game["width"]
    margin_y = settings.webcam_margin / game["height"]
    w = settings.webcam_scale
    left = "left" in settings.webcam_corner
    top = "top" in settings.webcam_corner
    layout, y_used = [], {True: 0.0, False: 0.0}
    for i, cam in enumerate(session_webcams(session)):
        side_left = left if i < 3 else not left
        h = w * frame_ratio * cam.get("height", 9) / max(1, cam.get("width", 16))  # height as a fraction
        x = margin_x if side_left else 1 - w - margin_x
        y = margin_y + y_used[side_left] if top else 1 - margin_y - h - y_used[side_left]
        y_used[side_left] += h + margin_y
        layout.append({"id": cam["id"], "x": round(x, 4), "y": round(y, 4), "w": w})
    return layout


# Formats that play everywhere (browsers, phones, Discord) when copied into an MP4 as is.
COPYABLE_VIDEO = {"h264"}
COPYABLE_PIX_FMTS = {"yuv420p", "yuvj420p"}
COPYABLE_AUDIO = {"aac"}


def can_copy_video(source):
    return bool(source) and source.get("vcodec") in COPYABLE_VIDEO and source.get("pix_fmt") in COPYABLE_PIX_FMTS


def can_copy_audio(source, track):
    codecs = (source or {}).get("acodecs") or []
    return track < len(codecs) and codecs[track] in COPYABLE_AUDIO


BROWSER_CONTAINERS = (".mp4", ".m4v", ".mov")


def browser_playable(session):
    """True if browsers can play the game recording's original directly: an indexed MP4
    with H.264 8-bit video and AAC (or no) audio, and no audio tracks the site doesn't use.
    Browsers play only the first audio track, so that track must be the game audio (the
    preview mixes every track instead)."""
    key = ((session.get("original") or {}).get("game") or "").lower()
    source = session.get("game") or {}
    acodecs = source.get("acodecs") or []
    tracks = session.get("audio_tracks") or {}
    if session.get("pieces"):  # cut by the uploader into MP4 pieces from an H.264/AAC recording
        return can_copy_video(source) and (not acodecs or acodecs[0] in COPYABLE_AUDIO)
    # An original holding audio tracks the site doesn't use (mic, Discord: uploaded before the
    # uploader left them out) isn't handed to browsers; it plays the preview until it's
    # replaced (upload.py --replace-original).
    if len(acodecs) > len(tracks):
        return False
    return (key.endswith(BROWSER_CONTAINERS) and can_copy_video(source)
            and (not acodecs or (acodecs[0] in COPYABLE_AUDIO and tracks.get("game", 0) == 0)))


def is_copy(cmd):
    """True if this command copies the video instead of re-encoding it (the fast path)."""
    return "-c:v" in cmd and cmd[cmd.index("-c:v") + 1] == "copy"


def build_command(session, start, end, game_video, cams, audio, game_url, cam_urls, out_path, settings, source=None,
                  game_input_args=(), game_offset=0.0):
    """Returns the ffmpeg argument list. Pure function (no I/O) so it's easy to test.

    session  : the session.json dict
    start/end: In and Out, in seconds on the game recording's timeline
    cams     : webcams to show, in drawing order (later ones on top), each
               {"id", "x", "y", "w"}: position and width as fractions of the game frame
    audio    : list of names from AUDIO_NAMES to mix
    cam_urls : {cam id: link to that webcam's original}
    source   : the game recording's formats {"vcodec", "pix_fmt", "acodecs": [...]}, if known.
    game_input_args / game_offset: for sessions stored as pieces (pieces.video_input): options
               that go before the game input (a concat list), and the session time at which
               game_url starts. Webcams keep using session times.

    Fast path: with no webcams placed on it, the game video is COPIED, not re-encoded:
    instant, and identical in quality to the recording. ffmpeg starts the copy at the
    keyframe before In and marks the MP4 to start playing exactly at In (an "edit list"),
    so the cut is still frame-accurate in players. A single AAC audio track is copied too;
    anything else (mixing tracks, other codecs) re-encodes only the audio, which is cheap.
    """
    duration = end - start
    tracks = session.get("audio_tracks", {})
    audio_idx = [tracks[name] for name in audio if name in tracks]
    by_id = {c["id"]: c for c in session_webcams(session)}
    cams = [c for c in cams if c["id"] in by_id and cam_urls.get(c["id"])]
    use_game = game_video or bool(audio_idx)
    if not (game_video or cams or audio_idx):
        raise ValueError("Nothing selected: pick at least one video or audio source.")

    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-y", "-nostats", "-progress", "pipe:1"]
    n = 0
    g = None
    if use_game:
        # -ss before -i = jump close to the In point first, then decode precisely from there.
        cmd += ["-ss", f"{max(0.0, start - game_offset):.3f}", *game_input_args, "-i", game_url]
        g, n = n, n + 1
    cam_inputs = []  # (input index, placement, delay)
    for place in cams:
        # offset = how many seconds after the game recording this webcam recording started.
        # Webcam time = game time - offset.
        cam_start = start - float(by_id[place["id"]].get("offset", 0))
        delay = 0.0
        if cam_start < 0:  # clip starts before this webcam existed: show it once it begins
            delay, cam_start = -cam_start, 0.0
        cmd += ["-ss", f"{cam_start:.3f}", "-i", cam_urls[place["id"]]]
        cam_inputs.append((n, place, delay))
        n += 1

    filters, maps = [], []

    # --- video ---
    has_video = game_video or bool(cam_inputs)
    game = session.get("game") or {"width": 1920, "height": 1080, "fps": 30}
    W, H = _even(game["width"]), _even(game["height"])
    if cam_inputs:
        if game_video:
            base = f"[{g}:v]"
        else:  # webcams only: same layout, on a black frame the size of the game video
            fps = game.get("fps") or 30
            filters.append(f"color=c=black:s={W}x{H}:r={fps}:d={duration:.3f}[bg]")
            base = "[bg]"
        for k, (idx, place, delay) in enumerate(cam_inputs):
            width = max(16, _even(place["w"] * W))
            x, y = round(place["x"] * W), round(place["y"] * H)
            filters.append(f"[{idx}:v]scale={width}:-2,setpts=PTS-STARTPTS+{delay:.3f}/TB[c{k}]")
            out = "[v]" if k == len(cam_inputs) - 1 else f"[o{k}]"
            filters.append(f"{base}[c{k}]overlay={x}:{y}:eof_action=pass{out}")
            base = out
        maps += ["-map", "[v]"]
    elif game_video:
        maps += ["-map", f"{g}:v:0"]
    copy_video = game_video and not cam_inputs and can_copy_video(source)
    copy_audio = len(audio_idx) == 1 and can_copy_audio(source, audio_idx[0])

    # --- audio ---
    if len(audio_idx) == 1:
        maps += ["-map", f"{g}:a:{audio_idx[0]}"]
    elif len(audio_idx) > 1:
        inputs = "".join(f"[{g}:a:{i}]" for i in audio_idx)
        # normalize=0 keeps each track at its recorded volume (amix would otherwise
        # turn each one down to make room for the others).
        filters.append(f"{inputs}amix=inputs={len(audio_idx)}:normalize=0:duration=longest[a]")
        maps += ["-map", "[a]"]

    if filters:
        cmd += ["-filter_complex", ";".join(filters)]
    cmd += maps
    # Don't copy the recording's chapter markers into the clip (their times would be wrong).
    cmd += ["-map_chapters", "-1", "-t", f"{duration:.3f}"]
    if copy_video:
        cmd += ["-c:v", "copy"]
    elif has_video:
        cmd += ["-c:v", "libx264", "-preset", settings.clip_preset, "-crf", str(settings.clip_crf),
                "-pix_fmt", "yuv420p"]
    else:
        cmd += ["-vn"]
    if copy_audio:
        cmd += ["-c:a", "copy"]
    elif audio_idx:
        cmd += ["-c:a", "aac", "-b:a", settings.clip_audio_bitrate]
    else:
        cmd += ["-an"]
    cmd += ["-movflags", "+faststart", str(out_path)]
    return cmd


async def run_ffmpeg(cmd, duration, on_progress):
    """Runs ffmpeg, calling on_progress(0..1) as it goes. Returns (exit_code, last_log_lines)."""
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    tail = deque(maxlen=30)

    async def read_progress():
        async for raw in proc.stdout:
            line = raw.decode(errors="replace").strip()
            if line.startswith("out_time_us=") and duration > 0:
                try:
                    on_progress(min(1.0, int(line.split("=", 1)[1]) / 1e6 / duration))
                except ValueError:
                    pass

    async def read_log():
        async for raw in proc.stderr:
            tail.append(raw.decode(errors="replace").rstrip())

    await asyncio.gather(read_progress(), read_log())
    code = await proc.wait()
    return code, "\n".join(tail)


async def probe_source(url):
    """The recording's video codec, pixel format and audio codecs, read from its header
    (a few small range requests). Used for sessions uploaded before the uploader stored them."""
    proc = await asyncio.create_subprocess_exec(
        "ffprobe", "-v", "error", "-print_format", "json", "-show_streams", url,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    out, _ = await proc.communicate()
    try:
        streams = json.loads(out or b"{}").get("streams", [])
    except ValueError:
        return None
    video = next((st for st in streams if st.get("codec_type") == "video"), None)
    if not video:
        return None
    return {"vcodec": video.get("codec_name"), "pix_fmt": video.get("pix_fmt"),
            "acodecs": [st.get("codec_name") for st in streams if st.get("codec_type") == "audio"]}
