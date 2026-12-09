"""Logins: the old shared password, the old admin (Pro) password, and personal Discord logins.

Shared-password login:

After the right password, the browser gets a cookie holding an expiry time plus a
signature (HMAC). The server can check the signature without storing anything.
The signing key includes the password, so changing SITE_PASSWORD logs everyone out.
"""
import base64
import hashlib
import hmac
import json
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen

COOKIE_NAME = "smashclips_auth"


def _key(settings):
    return hashlib.sha256(f"{settings.secret_key}:{settings.site_password}".encode()).digest()


def _sign(settings, payload):
    return hmac.new(_key(settings), payload.encode(), hashlib.sha256).hexdigest()


def password_enabled(settings):
    return bool(settings.site_password)


def check_password(settings, password):
    return password_enabled(settings) and hmac.compare_digest(password.encode(), settings.site_password.encode())


def make_token(settings):
    expires = str(int(time.time()) + settings.login_days * 86400)
    return f"{expires}.{_sign(settings, expires)}"


def token_valid(settings, token):
    if not password_enabled(settings) or not token or "." not in token:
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


# --- Personal logins (Discord) -------------------------------------------------
# The cookie says which account it is: "<user id>.<version>.<expires>.<signature>".
# Each account has a version number: bumping it (Log out / Remove on the People tab)
# makes that person's old cookies stop working without touching anyone else's.
USER_COOKIE_NAME = "smashclips_user"
OAUTH_COOKIE_NAME = "smashclips_oauth"  # short-lived: ties Discord's answer to this browser


def _user_sign(settings, payload):
    key = hashlib.sha256(f"{settings.secret_key}:user".encode()).digest()
    return hmac.new(key, f"user:{payload}".encode(), hashlib.sha256).hexdigest()


def make_user_token(settings, uid, version):
    payload = f"{uid}.{version}.{int(time.time()) + settings.login_days * 86400}"
    return f"{payload}.{_user_sign(settings, payload)}"


def read_user_token(settings, token):
    """(user id, version) from a valid, unexpired cookie, else None."""
    parts = (token or "").split(".")
    if len(parts) != 4:
        return None
    uid, version, expires, sig = parts
    if not hmac.compare_digest(sig, _user_sign(settings, f"{uid}.{version}.{expires}")):
        return None
    if not (expires.isdigit() and version.isdigit() and int(expires) > time.time()):
        return None
    return uid, int(version)


def make_oauth_cookie(settings, state, next_path, invite):
    payload = json.dumps([state, next_path, invite, int(time.time()) + 600])
    blob = base64.urlsafe_b64encode(payload.encode()).decode()
    return f"{blob}.{_user_sign(settings, 'oauth:' + blob)}"


def read_oauth_cookie(settings, cookie):
    """(state, next path, invite token) if the cookie is ours and under 10 minutes old."""
    blob, _, sig = (cookie or "").partition(".")
    if not blob or not hmac.compare_digest(sig, _user_sign(settings, "oauth:" + blob)):
        return None
    try:
        state, next_path, invite, expires = json.loads(base64.urlsafe_b64decode(blob.encode()))
    except ValueError:
        return None
    return (state, next_path, invite) if expires > time.time() else None


def discord_enabled(settings):
    return bool(settings.discord_client_id and settings.discord_client_secret)


DISCORD_API = "https://discord.com/api/v10"


def discord_authorize_url(settings, redirect_uri, state):
    # "identify" only: Discord tells us the account's id, username and avatar. No email,
    # no servers, no messages, and never the password (that's typed on Discord's own page).
    q = urlencode({"client_id": settings.discord_client_id, "redirect_uri": redirect_uri,
                   "response_type": "code", "scope": "identify", "state": state, "prompt": "none"})
    return f"https://discord.com/oauth2/authorize?{q}"


def discord_user(settings, code, redirect_uri):
    """Swap the one-time code Discord sent back for the account's details. Blocking."""
    body = urlencode({"grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri}).encode()
    basic = base64.b64encode(f"{settings.discord_client_id}:{settings.discord_client_secret}".encode()).decode()
    headers = {"Content-Type": "application/x-www-form-urlencoded", "Authorization": f"Basic {basic}",
               "User-Agent": "SmashClips (self-hosted, 1.0)"}
    with urlopen(Request(f"{DISCORD_API}/oauth2/token", data=body, headers=headers), timeout=15) as r:
        token = json.load(r)["access_token"]
    headers = {"Authorization": f"Bearer {token}", "User-Agent": "SmashClips (self-hosted, 1.0)"}
    with urlopen(Request(f"{DISCORD_API}/users/@me", headers=headers), timeout=15) as r:
        me = json.load(r)
    return {"id": str(me["id"]), "username": me.get("username", ""),
            "display": me.get("global_name") or me.get("username", ""), "avatar": me.get("avatar") or ""}
