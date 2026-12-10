"""All server settings, read from environment variables (see .env.example)."""
import os
from pathlib import Path


def _env(name, default=None, required=False):
    value = os.environ.get(name, default)
    if required and not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


def _bool(name, default):
    return str(os.environ.get(name, default)).strip().lower() in ("1", "true", "yes", "on")


class Settings:
    def __init__(self):
        # --- Login -----------------------------------------------------------
        # One shared password for the friend group. Leave empty to switch it off once
        # everyone logs in with Discord (below).
        self.site_password = _env("SITE_PASSWORD", "")
        # Random string used to sign login cookies. Changing it logs everyone out.
        self.secret_key = _env("SECRET_KEY", required=True)
        # Separate password for the admin page (/admin: delete sessions and clips).
        # Leave empty to switch the admin page off.
        self.admin_password = _env("ADMIN_PASSWORD", "")
        # Personal logins with Discord (People tab: invite links, player names, Pro).
        # From the app made at https://discord.com/developers/applications (OAuth2 page).
        # Its redirect must be https://<your site>/auth/discord/callback.
        self.discord_client_id = _env("DISCORD_CLIENT_ID", "")
        self.discord_client_secret = _env("DISCORD_CLIENT_SECRET", "")
        # Days a login lasts before asking for the password again.
        self.login_days = int(_env("LOGIN_DAYS", "30"))
        # Only send the cookie over HTTPS. Set to false for local testing on http://.
        self.cookie_secure = _bool("COOKIE_SECURE", "true")

        # --- Storage (DigitalOcean Spaces, Cloudflare R2, or any S3-compatible) --
        self.s3_endpoint = _env("S3_ENDPOINT", required=True)
        self.s3_region = _env("S3_REGION", "auto")
        self.s3_bucket = _env("S3_BUCKET", required=True)
        self.s3_key = _env("S3_ACCESS_KEY", required=True)
        self.s3_secret = _env("S3_SECRET_KEY", required=True)

        # --- Clipping ----------------------------------------------------------
        # Scratch folder for clips while they're being made (deleted after upload).
        self.work_dir = Path(_env("WORK_DIR", "/work"))
        # Longest clip allowed, in seconds (protects the small server).
        self.max_clip_seconds = float(_env("MAX_CLIP_SECONDS", "600"))
        # How many clips can be encoded at once. Keep 1 on a 2-CPU droplet.
        self.max_parallel_clips = int(_env("MAX_PARALLEL_CLIPS", "1"))
        # x264 quality: lower CRF = better quality and bigger files (18-23 is sensible).
        self.clip_crf = int(_env("CLIP_CRF", "20"))
        # x264 speed: ultrafast/superfast/veryfast/faster/fast/medium. Faster = bigger files.
        self.clip_preset = _env("CLIP_PRESET", "veryfast")
        self.clip_audio_bitrate = _env("CLIP_AUDIO_BITRATE", "192k")
        # Webcam overlay: width as a fraction of the game video's width, corner, and gap in pixels.
        self.webcam_scale = float(_env("WEBCAM_SCALE", "0.2"))
        self.webcam_corner = _env("WEBCAM_CORNER", "top-left")  # top-left/top-right/bottom-left/bottom-right
        self.webcam_margin = int(_env("WEBCAM_MARGIN", "24"))

        # --- Sharing -----------------------------------------------------------
        # false (default): clip links (/c/<id>) need the site password, like everything else.
        # true: anyone with a clip link can watch it (Discord then shows the video inline).
        self.public_clip_links = _bool("PUBLIC_CLIP_LINKS", "false")
        # How long the direct video links handed to the browser stay valid, in seconds.
        self.presign_seconds = int(_env("PRESIGN_SECONDS", str(6 * 3600)))


settings = Settings()
