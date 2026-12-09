"""Personal accounts (Discord logins), kept in users.json in storage. No database.

users.json:
  {"users": {"<id>": {"id", "discord_id", "username", "display", "avatar",
                      "player",   # roster name this person plays as ("" until picked)
                      "pro",      # Pro features (Sweat mode, Storage, People, deletes)
                      "version",  # bumped to log this person out everywhere
                      "joined", "last_login"}},
   "invites": {"<token>": {"player", "pro", "created", "expires", "by"}}}

Only people with an account (made from an invite link) can log in. Invite links work once
and run out after INVITE_DAYS.
"""
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone

KEY = "users.json"
INVITE_DAYS = 7
CACHE_SECONDS = 30

_lock = threading.Lock()
_cache = {"at": 0.0, "data": None}


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _empty():
    return {"users": {}, "invites": {}}


def load(storage, fresh=False):
    """The whole file. Cached briefly: every page and API call checks the login against it."""
    if fresh or _cache["data"] is None or time.time() - _cache["at"] > CACHE_SECONDS:
        data = storage.get_json(KEY) or _empty()
        data.setdefault("users", {})
        data.setdefault("invites", {})
        _cache.update(at=time.time(), data=data)
    return _cache["data"]


def update(storage, change):
    """Read the latest file, apply change(data) under the lock, save. Returns change's result."""
    with _lock:
        data = load(storage, fresh=True)
        result = change(data)
        storage.put_json(KEY, data)
        _cache.update(at=time.time(), data=data)
        return result


def user_for_cookie(storage, uid, version):
    user = load(storage)["users"].get(uid)
    return user if user and user.get("version", 0) == version else None


def find_by_discord(storage, discord_id):
    return next((u for u in load(storage)["users"].values() if u.get("discord_id") == discord_id), None)


def player_owner(data, player, except_uid=None):
    """The account already linked to this player name (any capitalisation), if any."""
    p = (player or "").strip().lower()
    return next((u for u in data["users"].values()
                 if p and u["id"] != except_uid and (u.get("player") or "").lower() == p), None)


def invite_valid(inv):
    return bool(inv) and inv.get("expires", "") > _now()


def new_invite(storage, player, pro, by):
    token = secrets.token_urlsafe(18)

    def change(data):
        # Tidy up: drop invites that ran out.
        data["invites"] = {t: i for t, i in data["invites"].items() if invite_valid(i)}
        data["invites"][token] = {"player": player, "pro": pro, "created": _now(), "by": by,
                                  "expires": (datetime.now(timezone.utc) + timedelta(days=INVITE_DAYS))
                                  .isoformat(timespec="seconds")}
    update(storage, change)
    return token


def login_discord(storage, discord, invite_token):
    """The account for this Discord user, made from the invite if they're new. None = not invited."""
    def change(data):
        user = next((u for u in data["users"].values() if u.get("discord_id") == discord["id"]), None)
        if not user:
            inv = data["invites"].get(invite_token or "")
            if not invite_valid(inv):
                return None
            data["invites"].pop(invite_token)
            uid = secrets.token_hex(6)
            player = inv.get("player") or ""
            if player_owner(data, player):
                player = ""  # someone took that name meanwhile: they'll be asked to pick
            user = data["users"][uid] = {"id": uid, "discord_id": discord["id"], "player": player,
                                         "pro": bool(inv.get("pro")), "version": 1, "joined": _now()}
        user.update(username=discord["username"], display=discord["display"], avatar=discord["avatar"],
                    last_login=_now())
        return dict(user)
    return update(storage, change)


def public_view(user):
    """What the site (and the People tab) gets to see about an account."""
    avatar = (f"https://cdn.discordapp.com/avatars/{user['discord_id']}/{user['avatar']}.png?size=64"
              if user.get("avatar") else "")
    return {"id": user["id"], "username": user.get("username", ""), "display": user.get("display", ""),
            "avatar": avatar, "player": user.get("player", ""), "pro": bool(user.get("pro")),
            "joined": user.get("joined"), "last_login": user.get("last_login")}
