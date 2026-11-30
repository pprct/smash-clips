"""Shared-password login.

After the right password, the browser gets a cookie holding an expiry time plus a
signature (HMAC). The server can check the signature without storing anything.
The signing key includes the password, so changing SITE_PASSWORD logs everyone out.
"""
import hashlib
import hmac
import time

COOKIE_NAME = "smashclips_auth"


def _key(settings):
    return hashlib.sha256(f"{settings.secret_key}:{settings.site_password}".encode()).digest()


def _sign(settings, payload):
    return hmac.new(_key(settings), payload.encode(), hashlib.sha256).hexdigest()


def check_password(settings, password):
    return hmac.compare_digest(password.encode(), settings.site_password.encode())


def make_token(settings):
    expires = str(int(time.time()) + settings.login_days * 86400)
    return f"{expires}.{_sign(settings, expires)}"


def token_valid(settings, token):
    if not token or "." not in token:
        return False
    expires, sig = token.split(".", 1)
    if not hmac.compare_digest(sig, _sign(settings, expires)):
        return False
    return expires.isdigit() and int(expires) > time.time()


# --- Admin login (separate password, separate cookie) ------------------------
ADMIN_COOKIE_NAME = "smashclips_admin"
ADMIN_LOGIN_DAYS = 7


def _admin_key(settings):
    return hashlib.sha256(f"{settings.secret_key}:admin:{settings.admin_password}".encode()).digest()


def _admin_sign(settings, payload):
    return hmac.new(_admin_key(settings), f"admin:{payload}".encode(), hashlib.sha256).hexdigest()


def admin_enabled(settings):
    return bool(settings.admin_password)


def check_admin_password(settings, password):
    return admin_enabled(settings) and hmac.compare_digest(password.encode(), settings.admin_password.encode())


def make_admin_token(settings):
    expires = str(int(time.time()) + ADMIN_LOGIN_DAYS * 86400)
    return f"{expires}.{_admin_sign(settings, expires)}"


def admin_token_valid(settings, token):
    if not admin_enabled(settings) or not token or "." not in token:
        return False
    expires, sig = token.split(".", 1)
    if not hmac.compare_digest(sig, _admin_sign(settings, expires)):
        return False
    return expires.isdigit() and int(expires) > time.time()
