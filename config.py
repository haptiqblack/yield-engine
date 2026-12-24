"""Application configuration and pure-Python US Eastern time helpers."""

from __future__ import annotations

import ipaddress
import os
from datetime import datetime, time, timedelta, timezone, tzinfo
from pathlib import Path
from zoneinfo import ZoneInfo

try:
    _EASTERN_ZONEINFO: tzinfo | None = ZoneInfo("America/New_York")
except Exception:
    _EASTERN_ZONEINFO = None

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("DATA_DIR", str(BASE_DIR / "data")))
DB_PATH = DATA_DIR / "portfolio.db"
SEED_PATH = DATA_DIR / "seed.json"
STATIC_DIR = BASE_DIR / "static"

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8420"))

TRUST_PROXY = os.environ.get("TRUST_PROXY", "false").strip().lower()
TRUSTED_PROXIES_RAW = os.environ.get("TRUSTED_PROXIES", "").strip()
FORCE_SECURE_COOKIE = os.environ.get("FORCE_SECURE_COOKIE", "false").strip().lower() in ("1", "true", "yes")
TLS_CERT_FILE = os.environ.get("TLS_CERT_FILE", "").strip()
TLS_KEY_FILE = os.environ.get("TLS_KEY_FILE", "").strip()

ALLOW_UNAUTHENTICATED_REMOTE = os.environ.get("ALLOW_UNAUTHENTICATED_REMOTE", "false").strip().lower() in ("1", "true", "yes")
AUTH_SETUP_TOKEN = os.environ.get("AUTH_SETUP_TOKEN", "").strip()

# Optional environment overrides so sensitive credentials never need to reside in SQLite/backups.
SIMPLEFIN_ACCESS_URL = os.environ.get("SIMPLEFIN_ACCESS_URL", "").strip()
TIINGO_API_KEY = os.environ.get("TIINGO_API_KEY", "").strip()
FINNHUB_API_KEY = os.environ.get("FINNHUB_API_KEY", "").strip()


def restrict_file_permissions(path: Path, mode: int = 0o600) -> None:
    """Apply restrictive POSIX permissions (no-op on Windows or if filesystem disallows chmod)."""
    if os.name == "nt":
        return
    try:
        if path.exists():
            os.chmod(path, mode)
    except OSError:
        pass

_DEFAULT_SIMPLEFIN_ALLOWED_HOSTS = "beta-bridge.simplefin.org,bridge.simplefin.org,.simplefin.org"


def parse_trusted_proxies(
    raw: str,
) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """Parse comma-separated proxy IP addresses or CIDRs into network objects."""
    nets: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for item in (raw or "").split(","):
        entry = item.strip()
        if not entry:
            continue
        try:
            nets.append(ipaddress.ip_network(entry, strict=False))
        except ValueError:
            print(f"[Config] Ignoring invalid TRUSTED_PROXIES entry: {entry!r}", flush=True)
    return tuple(nets)


def parse_allowed_hosts(raw: str) -> tuple[str, ...]:
    """Parse comma-separated hostnames or leading-dot domain suffixes."""
    hosts: list[str] = []
    for item in (raw or "").split(","):
        entry = item.strip().lower().rstrip(".")
        if entry and entry not in hosts:
            hosts.append(entry)
    return tuple(hosts)


def is_loopback_host(host: str | None = None) -> bool:
    """Return True if host refers strictly to a loopback interface."""
    h = (HOST if host is None else host).strip().lower()
    if h in ("localhost", "127.0.0.1", "::1"):
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


TRUSTED_PROXY_NETWORKS = parse_trusted_proxies(TRUSTED_PROXIES_RAW)
SIMPLEFIN_ALLOWED_HOSTS = parse_allowed_hosts(
    os.environ.get("SIMPLEFIN_ALLOWED_HOSTS", _DEFAULT_SIMPLEFIN_ALLOWED_HOSTS)
)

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


def eastern_tz(utc_dt: datetime | None = None) -> tzinfo:
    """Return IANA America/New_York tzinfo when available, else pure-Python EDT/EST offset."""
    if _EASTERN_ZONEINFO is not None:
        return _EASTERN_ZONEINFO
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
            if _EASTERN_ZONEINFO is not None:
                et_cand = naive_cand.replace(tzinfo=_EASTERN_ZONEINFO)
            else:
                # Convert Eastern wall-clock to UTC using DST check around that date
                approx_utc = naive_cand + timedelta(hours=5)
                tz = eastern_tz(approx_utc.replace(tzinfo=timezone.utc))
                et_cand = naive_cand.replace(tzinfo=tz)
            utc_cand = et_cand.astimezone(timezone.utc)
            if utc_cand > u:
                return utc_cand
    return None
