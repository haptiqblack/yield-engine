"""Zero-dependency PBKDF2-SHA256 multi-user authentication & SQLite HttpOnly session manager."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
import secrets
import threading
import time
from datetime import timedelta
from http.cookies import SimpleCookie
from typing import Any

import config
import db

COOKIE_NAME = "ye_session"
PBKDF2_ITERATIONS = 600_000
SESSION_TTL_DAYS = 30
SESSION_SHORT_HOURS = 12
MAX_FAILED_ATTEMPTS = 5
MAX_USER_FAILED_ATTEMPTS = 10
MAX_IP_FAILED_ATTEMPTS = 15
RATE_WINDOW_SECONDS = 300
BASE_COOLDOWN_SECONDS = 60
MAX_COOLDOWN_SECONDS = 900
MAX_RATE_TRACKED_KEYS = 2000

VALID_ROLES = ("admin", "readonly")
MAX_AVATAR_BYTES = 256 * 1024
_AVATAR_RE = re.compile(r"^data:image/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$")

_RATE_LOCK = threading.Lock()
_RATE_BUCKETS: dict[str, dict[str, Any]] = {}
_SETUP_TOKEN: str | None = None


def is_remote_setup_required() -> bool:
    """Return True when bound to a non-loopback host with Access Lock still off."""
    if is_auth_enabled():
        return False
    if config.is_loopback_host():
        return False
    if config.ALLOW_UNAUTHENTICATED_REMOTE:
        return False
    return True


def requires_setup_token() -> bool:
    """Return True when /api/auth/setup must validate a one-time setup token."""
    return is_remote_setup_required()


def ensure_setup_token_if_needed() -> str | None:
    """Return the active setup token when remote setup is required, generating one if needed."""
    global _SETUP_TOKEN
    if not requires_setup_token():
        with _RATE_LOCK:
            _SETUP_TOKEN = None
        return None
    with _RATE_LOCK:
        if config.AUTH_SETUP_TOKEN:
            _SETUP_TOKEN = config.AUTH_SETUP_TOKEN
        elif not _SETUP_TOKEN:
            _SETUP_TOKEN = secrets.token_urlsafe(24)
        return _SETUP_TOKEN


def verify_setup_token(candidate: str | None) -> bool:
    """Verify candidate against the active setup token in constant time."""
    if not requires_setup_token():
        return True
    active = ensure_setup_token_if_needed()
    if not active:
        return False
    return hmac.compare_digest(active, (candidate or "").strip())


def clear_setup_token() -> None:
    """Clear any active setup token once initial admin setup completes."""
    global _SETUP_TOKEN
    with _RATE_LOCK:
        _SETUP_TOKEN = None


class RateLimitError(Exception):
    """Raised when too many failed login attempts originate from an IP."""

    def __init__(self, message: str, retry_after: int) -> None:
        super().__init__(message)
        self.retry_after = retry_after


def _validate_username(username: str) -> str:
    clean = str(username or "").strip()
    if len(clean) < 2 or len(clean) > 40:
        raise ValueError("Username must be between 2 and 40 characters.")
    if any(ch.isspace() for ch in clean):
        raise ValueError("Username cannot contain spaces.")
    return clean


def _validate_password(password: str, label: str = "Password") -> str:
    pw = str(password or "")
    if len(pw) < 8:
        raise ValueError(f"{label} must be at least 8 characters.")
    if len(pw) > 256:
        raise ValueError(f"{label} is too long.")
    return pw


def _validate_role(role: str) -> str:
    r = str(role or "").strip().lower()
    if r not in VALID_ROLES:
        raise ValueError("Role must be 'admin' or 'readonly'.")
    return r


def _validate_display_name(name: str | None) -> str:
    clean = str(name or "").strip()
    if len(clean) > 60:
        raise ValueError("Display name must be 60 characters or fewer.")
    return clean


def _validate_avatar_data(raw: str | None) -> str:
    if raw is None:
        return ""
    s = str(raw).strip()
    if not s:
        return ""
    m = _AVATAR_RE.match(s)
    if not m:
        raise ValueError("Profile picture must be a base64 PNG, JPEG, or WebP image.")
    fmt = m.group(1).lower()
    clean_b64 = re.sub(r"\s+", "", m.group(2))
    try:
        decoded = base64.b64decode(clean_b64, validate=True)
    except Exception as exc:
        raise ValueError("Invalid base64 profile picture data.") from exc
    if not decoded:
        raise ValueError("Profile picture data cannot be empty.")
    if len(decoded) > MAX_AVATAR_BYTES:
        raise ValueError("Profile picture exceeds 256 KB limit.")
    canonical_b64 = base64.b64encode(decoded).decode("ascii")
    return f"data:image/{fmt};base64,{canonical_b64}"


def _sanitize_user_row(row: Any, active_sessions: int | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": int(row["id"]),
        "username": str(row["username"]),
        "display_name": str(row["display_name"] or ""),
        "role": str(row["role"] or "readonly"),
        "avatar_data": str(row["avatar_data"] or ""),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }
    if active_sessions is not None:
        out["active_sessions"] = int(active_sessions)
    return out


def hash_password(password: str) -> str:
    """Hash a password using salted PBKDF2-HMAC-SHA256."""
    pw = _validate_password(password)
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Constant-time verification against a stored PBKDF2-SHA256 hash."""
    if not password or not stored_hash:
        return False
    try:
        scheme, iter_s, salt_hex, hash_hex = stored_hash.split("$", 3)
        if scheme != "pbkdf2_sha256":
            return False
        iters = int(iter_s)
        if iters < 10_000:
            return False
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(hash_hex)
    except Exception:
        return False
    candidate = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iters)
    return hmac.compare_digest(expected, candidate)


def _upsert_setting(conn: Any, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO settings(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, value),
    )


def migrate_legacy_auth_if_needed() -> None:
    """Migrate legacy single-user settings credentials into auth_users once."""
    with db._DB_LOCK, db.get_conn() as conn:
        cnt_row = conn.execute("SELECT COUNT(*) AS c FROM auth_users").fetchone()
        if cnt_row and int(cnt_row["c"]) > 0:
            return
        rows = conn.execute(
            "SELECT key, value FROM settings WHERE key IN ('auth_enabled', 'auth_username', 'auth_password_hash')"
        ).fetchall()
        cur = {r["key"]: r["value"] for r in rows}
        legacy_user = (cur.get("auth_username") or "").strip()
        legacy_hash = (cur.get("auth_password_hash") or "").strip()
        if cur.get("auth_enabled") == "true" and legacy_user and legacy_hash:
            now_iso = config.utc_iso()
            cursor = conn.execute(
                """
                INSERT INTO auth_users(
                    username, display_name, password_hash, role, avatar_data, created_at, updated_at
                ) VALUES(?, '', ?, 'admin', '', ?, ?)
                """,
                (legacy_user, legacy_hash, now_iso, now_iso),
            )
            uid = int(cursor.lastrowid)
            conn.execute(
                "UPDATE auth_sessions SET user_id = ? WHERE user_id IS NULL AND lower(username) = lower(?)",
                (uid, legacy_user),
            )


def is_auth_enabled() -> bool:
    """Return True when access lock is enabled and at least one primary admin user exists."""
    migrate_legacy_auth_if_needed()
    with db.get_conn() as conn:
        row_en = conn.execute("SELECT value FROM settings WHERE key = 'auth_enabled'").fetchone()
        if not row_en or row_en["value"] != "true":
            return False
        row_adm = conn.execute("SELECT COUNT(*) AS c FROM auth_users WHERE role = 'admin'").fetchone()
        return bool(row_adm and int(row_adm["c"]) > 0)


def _hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def extract_session_token(cookie_header: str | None) -> str | None:
    """Extract the session cookie value from an HTTP Cookie header."""
    if not cookie_header:
        return None
    cookie = SimpleCookie()
    try:
        cookie.load(cookie_header)
    except Exception:
        return None
    morsel = cookie.get(COOKIE_NAME)
    if not morsel:
        return None
    val = (morsel.value or "").strip()
    return val or None


def build_session_cookie(token: str, max_age: int | None, is_https: bool = False) -> str:
    """Format Set-Cookie header for an authenticated session."""
    parts = [f"{COOKIE_NAME}={token}", "HttpOnly", "SameSite=Lax", "Path=/"]
    if max_age is not None and max_age > 0:
        parts.append(f"Max-Age={int(max_age)}")
    if is_https:
        parts.append("Secure")
    return "; ".join(parts)


def build_clear_cookie(is_https: bool = False) -> str:
    """Format Set-Cookie header to expire/clear the session cookie."""
    parts = [f"{COOKIE_NAME}=", "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"]
    if is_https:
        parts.append("Secure")
    return "; ".join(parts)


def cleanup_expired_sessions(conn: Any | None = None) -> None:
    now_iso = config.utc_iso()
    if conn is not None:
        conn.execute("DELETE FROM auth_sessions WHERE expires_at <= ?", (now_iso,))
        return
    with db._DB_LOCK, db.get_conn() as c:
        c.execute("DELETE FROM auth_sessions WHERE expires_at <= ?", (now_iso,))


def create_session(
    username: str,
    remember: bool = True,
    user_agent: str = "",
    user_id: int | None = None,
) -> tuple[str, int | None]:
    """Create and persist a new session, returning (raw_token, cookie_max_age_or_None)."""
    raw_token = secrets.token_urlsafe(32)
    tok_hash = _hash_token(raw_token)
    now_dt = config.now_utc()
    created_iso = config.utc_iso(now_dt)
    ttl = timedelta(days=SESSION_TTL_DAYS) if remember else timedelta(hours=SESSION_SHORT_HOURS)
    expires_iso = config.utc_iso(now_dt + ttl)
    ua = (user_agent or "")[:240]

    with db._DB_LOCK, db.get_conn() as conn:
        cleanup_expired_sessions(conn)
        resolved_uid = user_id
        resolved_username = username
        if resolved_uid is None:
            u_row = conn.execute(
                "SELECT id, username FROM auth_users WHERE lower(username) = lower(?)",
                (username,),
            ).fetchone()
            if u_row:
                resolved_uid = int(u_row["id"])
                resolved_username = str(u_row["username"])
        conn.execute(
            """
            INSERT INTO auth_sessions(token_hash, username, user_id, created_at, expires_at, user_agent)
            VALUES(?, ?, ?, ?, ?, ?)
            """,
            (tok_hash, resolved_username, resolved_uid, created_iso, expires_iso, ua),
        )
    return raw_token, (SESSION_TTL_DAYS * 86400 if remember else None)


def validate_session(raw_token: str | None) -> dict[str, Any] | None:
    """Validate a raw session token against non-expired SQLite sessions and auth_users."""
    if not raw_token:
        return None
    if not is_auth_enabled():
        return None

    tok_hash = _hash_token(raw_token)
    now_iso = config.utc_iso()
    with db.get_conn() as conn:
        row = conn.execute(
            """
            SELECT s.token_hash, u.id AS user_id, u.username, u.display_name,
                   u.role, u.avatar_data, s.created_at, s.expires_at
            FROM auth_sessions s
            JOIN auth_users u
              ON (s.user_id = u.id OR (s.user_id IS NULL AND lower(s.username) = lower(u.username)))
            WHERE s.token_hash = ? AND s.expires_at > ?
            """,
            (tok_hash, now_iso),
        ).fetchone()
    if not row:
        return None
    return {
        "token_hash": row["token_hash"],
        "user_id": int(row["user_id"]),
        "username": str(row["username"]),
        "display_name": str(row["display_name"] or ""),
        "role": str(row["role"] or "readonly"),
        "avatar_data": str(row["avatar_data"] or ""),
        "created_at": row["created_at"],
        "expires_at": row["expires_at"],
    }


def revoke_session(raw_token: str | None) -> None:
    if not raw_token:
        return
    tok_hash = _hash_token(raw_token)
    with db._DB_LOCK, db.get_conn() as conn:
        conn.execute("DELETE FROM auth_sessions WHERE token_hash = ?", (tok_hash,))


def revoke_all_sessions(except_token: str | None = None, user_id: int | None = None) -> int:
    with db._DB_LOCK, db.get_conn() as conn:
        clauses: list[str] = []
        params: list[Any] = []
        if user_id is not None:
            clauses.append("user_id = ?")
            params.append(int(user_id))
        if except_token:
            clauses.append("token_hash != ?")
            params.append(_hash_token(except_token))
        where_sql = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        cur = conn.execute(f"DELETE FROM auth_sessions{where_sql}", params)
        return int(cur.rowcount or 0)


def count_active_sessions(user_id: int | None = None) -> int:
    now_iso = config.utc_iso()
    with db._DB_LOCK, db.get_conn() as conn:
        cleanup_expired_sessions(conn)
        if user_id is not None:
            row = conn.execute(
                "SELECT COUNT(*) AS c FROM auth_sessions WHERE user_id = ? AND expires_at > ?",
                (int(user_id), now_iso),
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT COUNT(*) AS c FROM auth_sessions WHERE expires_at > ?",
                (now_iso,),
            ).fetchone()
        return int(row["c"] if row else 0)


def get_auth_status(raw_token: str | None) -> dict[str, Any]:
    """Return non-sensitive auth state for UI shell initialization and security panel."""
    if not is_auth_enabled():
        if is_remote_setup_required():
            return {
                "enabled": False,
                "authenticated": False,
                "setup_required": True,
                "setup_token_required": True,
                "user_id": None,
                "username": None,
                "display_name": "",
                "role": None,
                "avatar_data": "",
                "active_sessions": 0,
            }
        return {
            "enabled": False,
            "authenticated": True,
            "setup_required": False,
            "setup_token_required": False,
            "user_id": None,
            "username": None,
            "display_name": "",
            "role": "admin",
            "avatar_data": "",
            "active_sessions": 0,
        }
    sess = validate_session(raw_token)
    if not sess:
        return {
            "enabled": True,
            "authenticated": False,
            "setup_required": False,
            "setup_token_required": False,
            "user_id": None,
            "username": None,
            "display_name": "",
            "role": None,
            "avatar_data": "",
            "active_sessions": 0,
        }
    return {
        "enabled": True,
        "authenticated": True,
        "setup_required": False,
        "setup_token_required": False,
        "user_id": sess["user_id"],
        "username": sess["username"],
        "display_name": sess["display_name"] or "",
        "role": sess["role"],
        "avatar_data": sess["avatar_data"] or "",
        "active_sessions": count_active_sessions(user_id=sess["user_id"]),
    }


def _norm_rate_user(username: str | None) -> str:
    return (username or "").strip().lower()[:64]


def _bucket_remaining(key: str, now_ts: float) -> int:
    rec = _RATE_BUCKETS.get(key)
    if not rec:
        return 0
    cutoff = now_ts - RATE_WINDOW_SECONDS
    recent = [t for t in rec["failures"] if t > cutoff]
    rec["failures"] = recent
    locked_until = float(rec["locked_until"] or 0.0)
    if locked_until > now_ts:
        return max(1, int(locked_until - now_ts + 1))
    last_seen = float(rec["last_seen"] or 0.0)
    if not recent and (now_ts - last_seen) >= (RATE_WINDOW_SECONDS * 2):
        _RATE_BUCKETS.pop(key, None)
    return 0


def _evict_rate_buckets(now_ts: float) -> None:
    if len(_RATE_BUCKETS) <= MAX_RATE_TRACKED_KEYS:
        return
    for key in list(_RATE_BUCKETS.keys()):
        _bucket_remaining(key, now_ts)
    if len(_RATE_BUCKETS) <= MAX_RATE_TRACKED_KEYS:
        return
    overflow = len(_RATE_BUCKETS) - MAX_RATE_TRACKED_KEYS
    oldest_keys = sorted(
        _RATE_BUCKETS.keys(),
        key=lambda k: (float(_RATE_BUCKETS[k]["locked_until"] or 0.0), float(_RATE_BUCKETS[k]["last_seen"] or 0.0)),
    )
    for key in oldest_keys[:overflow]:
        _RATE_BUCKETS.pop(key, None)


def _record_bucket_failure(key: str, threshold: int, now_ts: float) -> None:
    _bucket_remaining(key, now_ts)
    rec = _RATE_BUCKETS.get(key)
    if rec is None:
        rec = {"failures": [], "strikes": 0, "locked_until": 0.0, "last_seen": now_ts}
        _RATE_BUCKETS[key] = rec
    rec["failures"].append(now_ts)
    rec["last_seen"] = now_ts
    if len(rec["failures"]) >= threshold:
        rec["strikes"] = int(rec["strikes"]) + 1
        cooldown = min(MAX_COOLDOWN_SECONDS, BASE_COOLDOWN_SECONDS * (2 ** (rec["strikes"] - 1)))
        rec["locked_until"] = now_ts + cooldown
        rec["failures"] = []
    _evict_rate_buckets(now_ts)


def check_rate_limit(ip: str, username: str | None = None) -> int:
    """Return seconds remaining in cooldown window if throttled, else 0."""
    now_ts = time.monotonic()
    norm_ip = (ip or "unknown").strip()[:128]
    uname = _norm_rate_user(username)
    keys = [f"ip:{norm_ip}"]
    if uname:
        keys.append(f"pair:{norm_ip}:{uname}")
        keys.append(f"user:{uname}")
    else:
        keys.append(f"setup:{norm_ip}")
    with _RATE_LOCK:
        return max((_bucket_remaining(k, now_ts) for k in keys), default=0)


def record_failed_attempt(ip: str, username: str | None = None) -> None:
    now_ts = time.monotonic()
    norm_ip = (ip or "unknown").strip()[:128]
    uname = _norm_rate_user(username)
    with _RATE_LOCK:
        if uname:
            _record_bucket_failure(f"pair:{norm_ip}:{uname}", MAX_FAILED_ATTEMPTS, now_ts)
            _record_bucket_failure(f"user:{uname}", MAX_USER_FAILED_ATTEMPTS, now_ts)
            _record_bucket_failure(f"ip:{norm_ip}", MAX_IP_FAILED_ATTEMPTS, now_ts)
        else:
            _record_bucket_failure(f"setup:{norm_ip}", MAX_FAILED_ATTEMPTS, now_ts)
            _record_bucket_failure(f"ip:{norm_ip}", MAX_IP_FAILED_ATTEMPTS, now_ts)


def clear_failed_attempts(ip: str, username: str | None = None) -> None:
    norm_ip = (ip or "unknown").strip()[:128]
    uname = _norm_rate_user(username)
    with _RATE_LOCK:
        if uname:
            _RATE_BUCKETS.pop(f"pair:{norm_ip}:{uname}", None)
            _RATE_BUCKETS.pop(f"user:{uname}", None)
        else:
            _RATE_BUCKETS.pop(f"setup:{norm_ip}", None)
            _RATE_BUCKETS.pop(f"ip:{norm_ip}", None)


def reset_rate_limits() -> None:
    with _RATE_LOCK:
        _RATE_BUCKETS.clear()


def setup_auth(
    username: str,
    password: str,
    display_name: str = "",
    avatar_data: str = "",
    *,
    setup_token: str | None = None,
    client_ip: str | None = None,
    bypass_setup_token: bool = False,
) -> dict[str, Any]:
    """Enable access lock with the primary admin user (refuses if already enabled)."""
    if client_ip:
        retry_after = check_rate_limit(client_ip)
        if retry_after > 0:
            raise RateLimitError(
                f"Too many failed attempts. Try again in {retry_after}s.",
                retry_after=retry_after,
            )
    if is_auth_enabled():
        raise PermissionError("Access lock is already enabled.")
    if not bypass_setup_token and requires_setup_token():
        ensure_setup_token_if_needed()
        if not verify_setup_token(setup_token):
            if client_ip:
                record_failed_attempt(client_ip)
            raise PermissionError(
                "Valid setup token required. Check container/server logs for SETUP_TOKEN or set AUTH_USERNAME and AUTH_PASSWORD."
            )
    clean_user = _validate_username(username)
    pw_hash = hash_password(password)
    clean_display = _validate_display_name(display_name)
    clean_avatar = _validate_avatar_data(avatar_data)
    now_iso = config.utc_iso()

    with db._DB_LOCK, db.get_conn() as conn:
        conn.execute("DELETE FROM auth_sessions")
        conn.execute("DELETE FROM auth_users")
        cur = conn.execute(
            """
            INSERT INTO auth_users(
                username, display_name, password_hash, role, avatar_data, created_at, updated_at
            ) VALUES(?, ?, ?, 'admin', ?, ?, ?)
            """,
            (clean_user, clean_display, pw_hash, clean_avatar, now_iso, now_iso),
        )
        _upsert_setting(conn, "auth_enabled", "true")
        _upsert_setting(conn, "auth_username", "")
        _upsert_setting(conn, "auth_password_hash", "")
        row = conn.execute("SELECT * FROM auth_users WHERE id = ?", (cur.lastrowid,)).fetchone()
    clear_setup_token()
    if client_ip:
        clear_failed_attempts(client_ip)
    return _sanitize_user_row(row, active_sessions=0)


def authenticate(username: str, password: str, ip: str) -> dict[str, Any] | None:
    """Authenticate username/password against auth_users; returns sanitized user dict or None."""
    retry_after = check_rate_limit(ip, username)
    if retry_after > 0:
        raise RateLimitError(
            f"Too many failed login attempts. Try again in {retry_after}s.",
            retry_after=retry_after,
        )

    if not is_auth_enabled():
        return None

    cand = (username or "").strip()
    with db.get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM auth_users WHERE lower(username) = lower(?)",
            (cand,),
        ).fetchone()

    if row:
        pw_ok = verify_password(password or "", row["password_hash"] or "")
        if pw_ok:
            clear_failed_attempts(ip, username)
            return _sanitize_user_row(row)
    else:
        # Constant-time dummy check so unknown usernames don't short-circuit visibly faster
        hashlib.pbkdf2_hmac("sha256", (password or "").encode("utf-8"), b"dummy-salt-00000", PBKDF2_ITERATIONS)

    record_failed_attempt(ip, username)
    return None


def change_credentials(
    user_id: int,
    current_password: str,
    new_password: str | None = None,
    new_username: str | None = None,
) -> dict[str, Any]:
    """Verify current password for user_id, update username and/or password, and revoke their sessions."""
    if not is_auth_enabled():
        raise ValueError("Access lock is not currently enabled.")

    with db._DB_LOCK, db.get_conn() as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE id = ?", (int(user_id),)).fetchone()
        if not row:
            raise KeyError("User not found.")
        if not verify_password(current_password or "", row["password_hash"] or ""):
            raise PermissionError("Current password is incorrect.")

        stored_user = str(row["username"])
        final_user = (
            _validate_username(new_username)
            if (new_username is not None and new_username.strip())
            else stored_user
        )
        final_hash = (
            hash_password(new_password)
            if (new_password is not None and new_password != "")
            else row["password_hash"]
        )

        if not new_password and final_user == stored_user:
            raise ValueError("Enter a new username or new password to update.")

        if final_user.lower() != stored_user.lower():
            dup = conn.execute(
                "SELECT id FROM auth_users WHERE lower(username) = lower(?) AND id != ?",
                (final_user, int(user_id)),
            ).fetchone()
            if dup:
                raise ValueError("Username already exists.")

        now_iso = config.utc_iso()
        conn.execute(
            """
            UPDATE auth_users
            SET username = ?, password_hash = ?, updated_at = ?
            WHERE id = ?
            """,
            (final_user, final_hash, now_iso, int(user_id)),
        )
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (int(user_id),))
        updated = conn.execute("SELECT * FROM auth_users WHERE id = ?", (int(user_id),)).fetchone()
    return _sanitize_user_row(updated)


def update_own_profile(
    user_id: int,
    display_name: str | None = None,
    avatar_data: str | None = None,
) -> dict[str, Any]:
    """Update display_name and/or avatar_data for the signed-in user."""
    if not is_auth_enabled():
        raise ValueError("Access lock is not currently enabled.")

    updates: list[str] = []
    params: list[Any] = []
    if display_name is not None:
        updates.append("display_name = ?")
        params.append(_validate_display_name(display_name))
    if avatar_data is not None:
        updates.append("avatar_data = ?")
        params.append(_validate_avatar_data(avatar_data))
    if not updates:
        raise ValueError("Nothing to update.")

    now_iso = config.utc_iso()
    updates.append("updated_at = ?")
    params.append(now_iso)
    params.append(int(user_id))

    with db._DB_LOCK, db.get_conn() as conn:
        cur = conn.execute(f"UPDATE auth_users SET {', '.join(updates)} WHERE id = ?", params)
        if cur.rowcount == 0:
            raise KeyError("User not found.")
        row = conn.execute("SELECT * FROM auth_users WHERE id = ?", (int(user_id),)).fetchone()
    return _sanitize_user_row(row)


def list_users() -> list[dict[str, Any]]:
    """Return all user accounts with active session counts (without password hashes)."""
    now_iso = config.utc_iso()
    with db._DB_LOCK, db.get_conn() as conn:
        cleanup_expired_sessions(conn)
        rows = conn.execute(
            """
            SELECT u.*,
                   (SELECT COUNT(*) FROM auth_sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS sess_count
            FROM auth_users u
            ORDER BY CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, u.id ASC
            """,
            (now_iso,),
        ).fetchall()
    return [_sanitize_user_row(r, active_sessions=r["sess_count"]) for r in rows]


def create_user(
    username: str,
    password: str,
    role: str = "readonly",
    display_name: str = "",
    avatar_data: str = "",
) -> dict[str, Any]:
    """Create a new user account (admin only)."""
    if not is_auth_enabled():
        raise ValueError("Enable Access Lock with a primary admin account first.")
    clean_user = _validate_username(username)
    pw_hash = hash_password(password)
    clean_role = _validate_role(role)
    clean_display = _validate_display_name(display_name)
    clean_avatar = _validate_avatar_data(avatar_data)
    now_iso = config.utc_iso()

    with db._DB_LOCK, db.get_conn() as conn:
        dup = conn.execute(
            "SELECT id FROM auth_users WHERE lower(username) = lower(?)",
            (clean_user,),
        ).fetchone()
        if dup:
            raise ValueError("Username already exists.")
        cur = conn.execute(
            """
            INSERT INTO auth_users(
                username, display_name, password_hash, role, avatar_data, created_at, updated_at
            ) VALUES(?, ?, ?, ?, ?, ?, ?)
            """,
            (clean_user, clean_display, pw_hash, clean_role, clean_avatar, now_iso, now_iso),
        )
        row = conn.execute("SELECT * FROM auth_users WHERE id = ?", (cur.lastrowid,)).fetchone()
    return _sanitize_user_row(row, active_sessions=0)


def update_user(
    user_id: int,
    *,
    username: str | None = None,
    display_name: str | None = None,
    role: str | None = None,
    password: str | None = None,
    avatar_data: str | None = None,
) -> dict[str, Any]:
    """Update an existing user's details, role, password, or profile picture (admin only)."""
    if not is_auth_enabled():
        raise ValueError("Access lock is not currently enabled.")

    with db._DB_LOCK, db.get_conn() as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE id = ?", (int(user_id),)).fetchone()
        if not row:
            raise KeyError("User not found.")

        updates: list[str] = []
        params: list[Any] = []
        revoke_sessions = False

        if username is not None and username.strip():
            clean_user = _validate_username(username)
            if clean_user.lower() != str(row["username"]).lower():
                dup = conn.execute(
                    "SELECT id FROM auth_users WHERE lower(username) = lower(?) AND id != ?",
                    (clean_user, int(user_id)),
                ).fetchone()
                if dup:
                    raise ValueError("Username already exists.")
                updates.append("username = ?")
                params.append(clean_user)
                revoke_sessions = True

        if display_name is not None:
            updates.append("display_name = ?")
            params.append(_validate_display_name(display_name))

        if role is not None:
            clean_role = _validate_role(role)
            if row["role"] == "admin" and clean_role != "admin":
                other_adm = conn.execute(
                    "SELECT COUNT(*) AS c FROM auth_users WHERE role = 'admin' AND id != ?",
                    (int(user_id),),
                ).fetchone()
                if not other_adm or int(other_adm["c"]) == 0:
                    raise ValueError("Cannot remove the last primary admin user.")
            updates.append("role = ?")
            params.append(clean_role)

        if password is not None and password != "":
            updates.append("password_hash = ?")
            params.append(hash_password(password))
            revoke_sessions = True

        if avatar_data is not None:
            updates.append("avatar_data = ?")
            params.append(_validate_avatar_data(avatar_data))

        if not updates:
            raise ValueError("Nothing to update.")

        now_iso = config.utc_iso()
        updates.append("updated_at = ?")
        params.append(now_iso)
        params.append(int(user_id))

        conn.execute(f"UPDATE auth_users SET {', '.join(updates)} WHERE id = ?", params)
        if revoke_sessions:
            conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (int(user_id),))

        updated = conn.execute("SELECT * FROM auth_users WHERE id = ?", (int(user_id),)).fetchone()
        sess_row = conn.execute(
            "SELECT COUNT(*) AS c FROM auth_sessions WHERE user_id = ? AND expires_at > ?",
            (int(user_id), now_iso),
        ).fetchone()
    return _sanitize_user_row(updated, active_sessions=sess_row["c"] if sess_row else 0)


def delete_user(user_id: int, acting_user_id: int | None = None) -> dict[str, Any]:
    """Delete a user account and revoke their sessions (admin only)."""
    if not is_auth_enabled():
        raise ValueError("Access lock is not currently enabled.")
    if acting_user_id is not None and int(user_id) == int(acting_user_id):
        raise ValueError("You cannot delete your own account.")

    with db._DB_LOCK, db.get_conn() as conn:
        row = conn.execute("SELECT id, username, role FROM auth_users WHERE id = ?", (int(user_id),)).fetchone()
        if not row:
            raise KeyError("User not found.")
        if row["role"] == "admin":
            other_adm = conn.execute(
                "SELECT COUNT(*) AS c FROM auth_users WHERE role = 'admin' AND id != ?",
                (int(user_id),),
            ).fetchone()
            if not other_adm or int(other_adm["c"]) == 0:
                raise ValueError("Cannot delete the last primary admin user.")
        conn.execute("DELETE FROM auth_sessions WHERE user_id = ?", (int(user_id),))
        conn.execute("DELETE FROM auth_users WHERE id = ?", (int(user_id),))
    return {"id": int(row["id"]), "username": str(row["username"])}


def disable_auth(user_id: int, current_password: str) -> None:
    """Verify primary admin password, disable lock, clear all users and sessions."""
    if not is_auth_enabled():
        return
    with db._DB_LOCK, db.get_conn() as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE id = ?", (int(user_id),)).fetchone()
        if not row or row["role"] != "admin":
            raise PermissionError("Only a primary admin user can disable the access lock.")
        if not verify_password(current_password or "", row["password_hash"] or ""):
            raise PermissionError("Current password is incorrect.")

        _upsert_setting(conn, "auth_enabled", "false")
        _upsert_setting(conn, "auth_username", "")
        _upsert_setting(conn, "auth_password_hash", "")
        conn.execute("DELETE FROM auth_sessions")
        conn.execute("DELETE FROM auth_users")
    reset_rate_limits()


def reset_auth() -> None:
    """Unconditionally clear access lock settings, users, and active sessions (CLI recovery)."""
    with db._DB_LOCK, db.get_conn() as conn:
        _upsert_setting(conn, "auth_enabled", "false")
        _upsert_setting(conn, "auth_username", "")
        _upsert_setting(conn, "auth_password_hash", "")
        conn.execute("DELETE FROM auth_sessions")
        conn.execute("DELETE FROM auth_users")
    reset_rate_limits()


def bootstrap_auth_from_env() -> bool:
    """Initialize access lock from AUTH_USERNAME / AUTH_PASSWORD env vars if unset."""
    migrate_legacy_auth_if_needed()
    env_user = (os.environ.get("AUTH_USERNAME") or "").strip()
    env_pw = os.environ.get("AUTH_PASSWORD") or ""
    if env_user and env_pw and not is_auth_enabled():
        user = setup_auth(env_user, env_pw, bypass_setup_token=True)
        print(f"[Auth] Initialized access lock from environment for user '{user['username']}'", flush=True)
        return True
    if is_remote_setup_required():
        tok = ensure_setup_token_if_needed()
        print(
            "\n"
            "========================================================================\n"
            "[Auth] Access Lock is NOT configured on a non-loopback bind "
            f"({config.HOST}:{config.PORT}).\n"
            "[Auth] Anonymous access is BLOCKED until an admin account is created.\n"
            "[Auth] Option 1: Set AUTH_USERNAME and AUTH_PASSWORD env vars and restart.\n"
            "[Auth] Option 2: Complete Initial Admin Setup in the UI using:\n"
            f"       SETUP_TOKEN={tok}\n"
            "========================================================================\n",
            flush=True,
        )
    return False
