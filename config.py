"""Application configuration and pure-Python US Eastern time helpers."""

from __future__ import annotations

import os
from datetime import datetime, time, timedelta, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("DATA_DIR", str(BASE_DIR / "data")))
DB_PATH = DATA_DIR / "portfolio.db"
SEED_PATH = DATA_DIR / "seed.json"
STATIC_DIR = BASE_DIR / "static"

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8420"))

TRUST_PROXY = os.environ.get("TRUST_PROXY", "auto").strip().lower()
FORCE_SECURE_COOKIE = os.environ.get("FORCE_SECURE_COOKIE", "false").strip().lower() in ("1", "true", "yes")
TLS_CERT_FILE = os.environ.get("TLS_CERT_FILE", "").strip()
TLS_KEY_FILE = os.environ.get("TLS_KEY_FILE", "").strip()

DEFAULT_ACCOUNT_ID = "default-account"
DEFAULT_SCHEDULE_TIMES = ["16:30"]  # 16:30 ET (30m after US equity market close)


def _nth_sunday(year: int, month: int, nth: int) -> datetime:
    """Return the midnight UTC-naive datetime of the nth Sunday in a month."""
    d = datetime(year, month, 1)
    # Python weekday(): Monday=0 .. Sunday=6
    days_until_sunday = (6 - d.weekday()) % 7
    first_sunday = d + timedelta(days=days_until_sunday)
    return first_sunday + timedelta(weeks=nth - 1)


def is_us_eastern_dst(utc_dt: datetime) -> bool:
    """Determine if a UTC datetime falls in US Eastern Daylight Time (EDT).

    DST runs from 2nd Sunday of March at 02:00 EST (07:00 UTC)
    until 1st Sunday of November at 02:00 EDT (06:00 UTC).
    """
    if utc_dt.tzinfo is None:
        utc_naive = utc_dt
    else:
        utc_naive = utc_dt.astimezone(timezone.utc).replace(tzinfo=None)

    year = utc_naive.year
    dst_start_utc = _nth_sunday(year, 3, 2) + timedelta(hours=7)
    dst_end_utc = _nth_sunday(year, 11, 1) + timedelta(hours=6)
    return dst_start_utc <= utc_naive < dst_end_utc


def eastern_tz(utc_dt: datetime | None = None) -> timezone:
    """Return fixed-offset tzinfo (EDT -04:00 or EST -05:00) for given UTC time."""
    ref = utc_dt or datetime.now(timezone.utc)
    offset_hours = -4 if is_us_eastern_dst(ref) else -5
    return timezone(timedelta(hours=offset_hours), name="EDT" if offset_hours == -4 else "EST")


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def now_eastern() -> datetime:
    u = now_utc()
    return u.astimezone(eastern_tz(u))


def utc_iso(dt: datetime | None = None) -> str:
    d = dt or now_utc()
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_schedule_times(times_raw: list[str] | str | None) -> list[str]:
    """Validate and normalize HH:MM schedule time strings."""
    if not times_raw:
        return list(DEFAULT_SCHEDULE_TIMES)
    if isinstance(times_raw, str):
        items = [s.strip() for s in times_raw.split(",") if s.strip()]
    else:
        items = [str(s).strip() for s in times_raw if str(s).strip()]

    valid: list[str] = []
    for item in items:
        parts = item.split(":")
        if len(parts) != 2:
            continue
        try:
            hh, mm = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        if 0 <= hh <= 23 and 0 <= mm <= 59:
            normalized = f"{hh:02d}:{mm:02d}"
            if normalized not in valid:
                valid.append(normalized)
    return sorted(valid) if valid else list(DEFAULT_SCHEDULE_TIMES)


def next_scheduled_run(
    schedule_times_et: list[str],
    weekdays_only: bool = True,
    ref_utc: datetime | None = None,
) -> datetime | None:
    """Compute next scheduled run UTC datetime for HH:MM Eastern times."""
    times = parse_schedule_times(schedule_times_et)
    if not times:
        return None
    u = ref_utc or now_utc()
    et_now = u.astimezone(eastern_tz(u))

    for day_offset in range(0, 8):
        candidate_date = (et_now + timedelta(days=day_offset)).date()
        if weekdays_only and candidate_date.weekday() >= 5:
            continue
        for hhmm in times:
            hh, mm = (int(x) for x in hhmm.split(":"))
            naive_cand = datetime.combine(candidate_date, time(hh, mm))
            # Convert Eastern wall-clock to UTC using DST check around that date
            approx_utc = naive_cand + timedelta(hours=5)
            tz = eastern_tz(approx_utc.replace(tzinfo=timezone.utc))
            et_cand = naive_cand.replace(tzinfo=tz)
            utc_cand = et_cand.astimezone(timezone.utc)
            if utc_cand > u:
                return utc_cand
    return None
