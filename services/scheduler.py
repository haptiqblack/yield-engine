"""Thread-safe sync coordinator and US Eastern market-close scheduler."""

from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timezone
from typing import Any

import config
import db
from services import backups
from services.market_data import refresh_all_market_data
from services.simplefin import sync_simplefin

_SYNC_LOCK = threading.Lock()
_SCHEDULER_STARTED = False
_VALID_QUOTE_INTERVALS = (0, 5, 15, 30, 60)


def _is_us_market_hours(et_now: datetime) -> bool:
    """Return True during Mon-Fri US pre-market, regular, and after-hours trading (04:00-20:05 ET)."""
    if et_now.weekday() >= 5:
        return False
    mins = et_now.hour * 60 + et_now.minute
    return (4 * 60) <= mins <= (20 * 60 + 5)


def run_sync(
    mode: str = "all",
    discover_all: bool = False,
    quotes_fast: bool = False,
    quiet_log: bool = False,
) -> dict[str, Any]:
    """Run SimpleFIN and/or Yahoo Finance sync serialized via lock."""
    if not _SYNC_LOCK.acquire(blocking=False):
        return {"status": "busy", "ok": False, "message": "A sync is already running."}
    try:
        results: dict[str, Any] = {"mode": mode}
        if mode in ("all", "simplefin"):
            backup_failed = False
            try:
                bak = backups.ensure_daily_backup()
                if bak:
                    results["backup"] = bak
            except Exception as exc:
                backup_failed = True
                msg = f"Pre-sync backup failed; skipped SimpleFIN sync: {exc}"
                db.log_sync_event("backup", "error", msg)
                results["backup"] = {"status": "error", "message": msg}
                results["simplefin"] = {"status": "error", "message": msg}
            if not backup_failed:
                try:
                    results["simplefin"] = sync_simplefin(discover_all=discover_all)
                except Exception as exc:
                    db.log_sync_event("simplefin", "error", str(exc))
                    results["simplefin"] = {"status": "error", "message": str(exc)}
        if mode in ("all", "quotes"):
            try:
                results["market_data"] = refresh_all_market_data(fast=quotes_fast, quiet_log=quiet_log)
            except Exception as exc:
                db.log_sync_event("market_data", "error", str(exc))
                results["market_data"] = {"status": "error", "message": str(exc)}

        stage_keys = ("backup", "simplefin", "market_data")
        has_error = any(
            isinstance(results.get(k), dict) and results[k].get("status") == "error"
            for k in stage_keys
        )
        has_warning = any(
            isinstance(results.get(k), dict) and results[k].get("status") == "warning"
            for k in ("simplefin", "market_data")
        )
        succeeded_any = any(
            isinstance(results.get(k), dict) and results[k].get("status") in ("success", "warning")
            for k in ("simplefin", "market_data")
        )
        if has_error:
            overall = "partial" if succeeded_any else "error"
        elif has_warning:
            overall = "warning"
        else:
            overall = "ok"

        messages: list[str] = []
        for k in ("simplefin", "market_data"):
            stage = results.get(k)
            if isinstance(stage, dict):
                m = str(stage.get("message") or "").strip()
                if m and m not in messages:
                    messages.append(m)
        if not messages:
            bak_stage = results.get("backup")
            if isinstance(bak_stage, dict) and bak_stage.get("message"):
                messages.append(str(bak_stage["message"]).strip())

        return {
            "status": overall,
            "ok": overall == "ok",
            "message": "; ".join(messages),
            "results": results,
        }
    finally:
        _SYNC_LOCK.release()


def _parse_iso_ts(raw: str | None) -> float | None:
    if not raw:
        return None
    try:
        s = raw.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).timestamp()
    except Exception:
        return None


def _scheduler_loop() -> None:
    last_triggered_slot: str | None = None
    last_intraday_monotonic = 0.0
    while True:
        try:
            et_now: datetime = config.now_eastern()
            triggered_full_sync = False
            enabled = (db.get_setting("schedule_enabled", "true") or "true").lower() == "true"
            if enabled:
                weekdays_only = (
                    db.get_setting("schedule_weekdays_only", "true") or "true"
                ).lower() == "true"
                raw_times = db.get_setting("schedule_times", json.dumps(config.DEFAULT_SCHEDULE_TIMES))
                try:
                    times_list = config.parse_schedule_times(json.loads(raw_times or "[]"))
                except Exception:
                    times_list = list(config.DEFAULT_SCHEDULE_TIMES)

                if not (weekdays_only and et_now.weekday() >= 5):
                    slot_key = et_now.strftime("%Y-%m-%d %H:%M")
                    hhmm = et_now.strftime("%H:%M")
                    if hhmm in times_list and slot_key != last_triggered_slot:
                        last_triggered_slot = slot_key
                        triggered_full_sync = True
                        db.log_sync_event(
                            "scheduler",
                            "info",
                            f"Scheduled market-close sync triggered at {et_now.strftime('%H:%M %Z')}",
                        )
                        run_sync(mode="all")

            # Intraday live market quotes auto-refresh during US market hours
            raw_q_int = db.get_setting("quote_refresh_interval_min", "15") or "15"
            try:
                q_interval = int(raw_q_int)
            except ValueError:
                q_interval = 15
            if q_interval not in _VALID_QUOTE_INTERVALS:
                q_interval = 15

            if q_interval > 0 and not triggered_full_sync and _is_us_market_hours(et_now):
                interval_sec = q_interval * 60
                now_mono = time.monotonic()
                if (now_mono - last_intraday_monotonic) >= interval_sec:
                    last_mkt_ts = _parse_iso_ts(db.get_setting("last_market_sync_at"))
                    db_elapsed = (datetime.now(timezone.utc).timestamp() - last_mkt_ts) if last_mkt_ts else interval_sec + 1
                    if db_elapsed >= interval_sec:
                        last_intraday_monotonic = now_mono
                        run_sync(mode="quotes", quotes_fast=True, quiet_log=True)
        except Exception as exc:
            try:
                db.log_sync_event("scheduler", "error", f"Scheduler loop error: {exc}")
            except Exception:
                pass
        time.sleep(25)


def start_scheduler() -> None:
    """Start the background daemon scheduler once."""
    global _SCHEDULER_STARTED
    if _SCHEDULER_STARTED:
        return
    _SCHEDULER_STARTED = True
    t = threading.Thread(target=_scheduler_loop, name="market-close-scheduler", daemon=True)
    t.start()
