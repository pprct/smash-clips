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
