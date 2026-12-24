"""WAL-safe online SQLite database backup, retention pruning, and restore service."""

from __future__ import annotations

import os
import re
import shutil
import sqlite3
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import config
import db

_FILENAME_RE = re.compile(r"^portfolio_([0-9]{4}-[0-9]{2}-[0-9]{2})_([0-9]{6})_([a-z0-9_]+)\.db$")
SENSITIVE_SETTING_KEYS = ("simplefin_access_url", "tiingo_api_key", "finnhub_api_key")
DEFAULT_RETAIN_COUNT = 14
MIN_RETAIN_COUNT = 1
MAX_RETAIN_COUNT = 90


def get_backup_dir() -> Path:
    d = config.DATA_DIR / "backups"
    d.mkdir(parents=True, exist_ok=True)
    config.restrict_file_permissions(d, 0o700)
    return d


def _clamp_retain(val: Any) -> int:
    try:
        num = int(val)
    except Exception:
        num = DEFAULT_RETAIN_COUNT
    return max(MIN_RETAIN_COUNT, min(MAX_RETAIN_COUNT, num))


def get_backup_settings() -> dict[str, Any]:
    settings = db.get_all_settings()
    enabled = (settings.get("backup_auto_enabled", "true") or "true").strip().lower() == "true"
    retain = _clamp_retain(settings.get("backup_retain_count", DEFAULT_RETAIN_COUNT))
    last_at = (settings.get("backup_last_at") or "").strip() or None
    return {
        "enabled": enabled,
        "retain_count": retain,
        "last_backup_at": last_at,
    }


def update_backup_settings(enabled: bool | None = None, retain_count: int | None = None) -> dict[str, Any]:
    if enabled is not None:
        db.set_setting("backup_auto_enabled", "true" if bool(enabled) else "false")
    if retain_count is not None:
        num = _clamp_retain(retain_count)
        db.set_setting("backup_retain_count", str(num))
    pruned = prune_backups()
    return {
        "settings": get_backup_settings(),
        "pruned": pruned,
        "backups": list_backups(),
    }


def _sanitize_reason(reason: str) -> str:
    clean = re.sub(r"[^a-z0-9_]+", "_", (reason or "manual").strip().lower()).strip("_")
    return (clean or "manual")[:24]


def _entry_from_path(path: Path) -> dict[str, Any] | None:
    m = _FILENAME_RE.match(path.name)
    if not m or not path.is_file():
        return None
    st = path.stat()
    raw_reason = m.group(3)
    display_reason = re.sub(r"_[0-9]+$", "", raw_reason)
    created_utc = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    return {
        "filename": path.name,
        "date_et": m.group(1),
        "time_et": f"{m.group(2)[:2]}:{m.group(2)[2:4]}:{m.group(2)[4:6]}",
        "reason": display_reason,
        "size_bytes": int(st.st_size),
        "created_at": created_utc,
        "_sort": (m.group(1), m.group(2), st.st_mtime, path.name),
    }


def list_backups() -> list[dict[str, Any]]:
    bdir = get_backup_dir()
    items: list[dict[str, Any]] = []
    for entry in bdir.iterdir():
        parsed = _entry_from_path(entry)
        if parsed:
            items.append(parsed)
    items.sort(key=lambda x: x["_sort"], reverse=True)
    for it in items:
        it.pop("_sort", None)
    return items


def prune_backups(retain_count: int | None = None) -> int:
    limit = _clamp_retain(retain_count if retain_count is not None else get_backup_settings()["retain_count"])
    bdir = get_backup_dir()
    items = list_backups()
    if len(items) <= limit:
        return 0
    removed = 0
    for old in items[limit:]:
        p = bdir / old["filename"]
        try:
            if p.exists():
                p.unlink()
                removed += 1
        except OSError:
            pass
    return removed


def create_backup(reason: str = "manual") -> dict[str, Any]:
    """Take a consistent online SQLite backup using sqlite3.Connection.backup()."""
    clean_reason = _sanitize_reason(reason)
    bdir = get_backup_dir()
    now_et = config.now_eastern()
    date_part = now_et.strftime("%Y-%m-%d")
    time_part = now_et.strftime("%H%M%S")

    candidate_name = f"portfolio_{date_part}_{time_part}_{clean_reason}.db"
    final_path = bdir / candidate_name
    seq = 2
    while final_path.exists():
        candidate_name = f"portfolio_{date_part}_{time_part}_{clean_reason}_{seq}.db"
        final_path = bdir / candidate_name
        seq += 1

    tmp_path = bdir / f".tmp_{candidate_name}"
    try:
        with db._DB_LOCK, db.get_conn() as src_conn:
            dst_conn = sqlite3.connect(str(tmp_path), timeout=20.0)
            try:
                src_conn.backup(dst_conn)
            finally:
                dst_conn.close()
        os.replace(tmp_path, final_path)
        config.restrict_file_permissions(final_path, 0o600)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise

    now_iso = config.utc_iso()
    db.set_setting("backup_last_at", now_iso)
    pruned = prune_backups()
    size_bytes = int(final_path.stat().st_size)
    db.log_sync_event(
        "backup",
        "success",
        f"Saved SQLite backup {final_path.name} ({size_bytes / 1024:.1f} KB)",
        details={"filename": final_path.name, "reason": clean_reason, "size_bytes": size_bytes, "pruned": pruned},
    )
    return {
        "filename": final_path.name,
        "date_et": date_part,
        "time_et": now_et.strftime("%H:%M:%S"),
        "reason": clean_reason,
        "size_bytes": size_bytes,
        "created_at": now_iso,
        "pruned": pruned,
    }


def ensure_daily_backup() -> dict[str, Any] | None:
    """Create today's automatic backup once per US Eastern calendar day if enabled."""
    cfg = get_backup_settings()
    if not cfg["enabled"]:
        return None
    today_et = config.now_eastern().strftime("%Y-%m-%d")
    prefix = f"portfolio_{today_et}_"
    bdir = get_backup_dir()
    for p in bdir.iterdir():
        if p.name.startswith(prefix) and _FILENAME_RE.match(p.name):
            return None
    return create_backup(reason="auto_daily")


def resolve_backup_path(filename: str) -> Path:
    clean = str(filename or "").strip()
    if not _FILENAME_RE.match(clean):
        raise ValueError("Invalid backup filename.")
    bdir = get_backup_dir().resolve()
    target = (bdir / clean).resolve()
    if target.parent != bdir:
        raise ValueError("Invalid backup path.")
    if not target.exists() or not target.is_file():
        raise KeyError("Backup file not found.")
    return target


def read_backup_bytes(filename: str, *, include_secrets: bool = False) -> bytes:
    """Return backup SQLite bytes, scrubbing credentials and sessions by default."""
    target = resolve_backup_path(filename)
    if include_secrets:
        return target.read_bytes()

    with tempfile.TemporaryDirectory(prefix="ye_bak_scrub_") as tmp_dir:
        scrubbed_path = Path(tmp_dir) / "scrubbed.db"
        shutil.copy2(target, scrubbed_path)
        conn = sqlite3.connect(str(scrubbed_path), timeout=20.0)
        try:
            tables = {
                r[0]
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            if "settings" in tables:
                placeholders = ",".join("?" for _ in SENSITIVE_SETTING_KEYS)
                conn.execute(
                    f"DELETE FROM settings WHERE key IN ({placeholders})",
                    SENSITIVE_SETTING_KEYS,
                )
            if "auth_sessions" in tables:
                conn.execute("DELETE FROM auth_sessions")
            conn.commit()
            conn.execute("VACUUM")
        finally:
            conn.close()
        return scrubbed_path.read_bytes()


def delete_backup(filename: str) -> None:
    target = resolve_backup_path(filename)
    target.unlink()


def restore_backup(filename: str) -> dict[str, Any]:
    """Validate backup integrity, take a pre_restore safety snapshot, and restore live DB."""
    src_path = resolve_backup_path(filename)

    check_conn = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True, timeout=10.0)
    try:
        ic_row = check_conn.execute("PRAGMA integrity_check").fetchone()
        if not ic_row or str(ic_row[0]).lower() != "ok":
            raise ValueError("Backup file failed SQLite integrity check.")
        tables = {r[0] for r in check_conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        required = {"accounts", "positions", "transactions", "settings"}
        if not required.issubset(tables):
            raise ValueError("Backup file is missing required Yield Engine tables.")
    finally:
        check_conn.close()

    safety = create_backup(reason="pre_restore")

    with db._DB_LOCK, db.get_conn() as live_conn:
        src_conn = sqlite3.connect(str(src_path), timeout=20.0)
        try:
            src_conn.backup(live_conn)
        finally:
            src_conn.close()

    db.init_db()
    with db._DB_LOCK, db.get_conn() as conn:
        cur = conn.execute("DELETE FROM auth_sessions")
        sessions_cleared = int(cur.rowcount or 0)
    db.log_sync_event(
        "backup",
        "info",
        f"Restored database from {src_path.name} (safety snapshot: {safety['filename']}; cleared {sessions_cleared} session(s))",
        details={
            "restored": src_path.name,
            "safety_backup": safety["filename"],
            "sessions_cleared": sessions_cleared,
        },
    )
    return {
        "ok": True,
        "restored": src_path.name,
        "safety_backup": safety["filename"],
        "sessions_cleared": sessions_cleared,
    }
