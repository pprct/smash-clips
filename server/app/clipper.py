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
from collections import deque

AUDIO_NAMES = ("game", "mic", "discord")


def _even(n):
    n = int(n)
    return n - (n % 2)


def overlay_position(corner, margin):
    x = f"{margin}" if "left" in corner else f"W-w-{margin}"
    y = f"{margin}" if "top" in corner else f"H-h-{margin}"
    return x, y


def build_command(session, start, end, game_video, webcam, audio, game_url, cam_url, out_path, settings):
    """Returns the ffmpeg argument list. Pure function (no I/O) so it's easy to test.

    session  : the session.json dict
    start/end: In and Out, in seconds on the game recording's timeline
    audio    : list of names from AUDIO_NAMES to mix
    """
    duration = end - start
    tracks = session.get("audio_tracks", {})
    audio_idx = [tracks[name] for name in audio if name in tracks]
    use_game = game_video or bool(audio_idx)
    use_cam = webcam and session.get("webcam") is not None
    if not (game_video or use_cam or audio_idx):
        raise ValueError("Nothing selected: pick at least one video or audio source.")

    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-y", "-nostats", "-progress", "pipe:1"]
    n = 0
    g = c = None
    if use_game:
        # -ss before -i = jump close to the In point first, then decode precisely from there.
        cmd += ["-ss", f"{start:.3f}", "-i", game_url]
        g, n = n, n + 1
    cam_delay = 0.0
    if use_cam:
        # webcam_offset = how many seconds after the game recording the webcam recording
        # started. Webcam time = game time - offset.
        cam_start = start - float(session.get("webcam_offset", 0))
        if cam_start < 0:  # clip starts before the webcam existed: show it once it begins
            cam_delay, cam_start = -cam_start, 0.0
        cmd += ["-ss", f"{cam_start:.3f}", "-i", cam_url]
        c, n = n, n + 1

    filters, maps = [], []

    # --- video ---
    has_video = game_video or use_cam
    if game_video and use_cam:
        width = _even(session["game"]["width"] * settings.webcam_scale)
        x, y = overlay_position(settings.webcam_corner, settings.webcam_margin)
        filters.append(f"[{c}:v]scale={width}:-2,setpts=PTS-STARTPTS+{cam_delay:.3f}/TB[cam]")
        filters.append(f"[{g}:v][cam]overlay={x}:{y}:eof_action=pass[v]")
        maps += ["-map", "[v]"]
    elif game_video:
        maps += ["-map", f"{g}:v:0"]
    elif use_cam:  # webcam only, full frame
        if cam_delay > 0:
            filters.append(f"[{c}:v]tpad=start_duration={cam_delay:.3f}:start_mode=clone[v]")
            maps += ["-map", "[v]"]
        else:
            maps += ["-map", f"{c}:v:0"]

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
    if has_video:
        cmd += ["-c:v", "libx264", "-preset", settings.clip_preset, "-crf", str(settings.clip_crf),
                "-pix_fmt", "yuv420p"]
    else:
        cmd += ["-vn"]
    if audio_idx:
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
