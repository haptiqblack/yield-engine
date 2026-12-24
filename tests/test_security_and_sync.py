"""Automated stdlib unittest suite covering Tier 1 & Tier 2 security and sync behavior.

Every test runs against an isolated temporary DATA_DIR so data/portfolio.db is never touched.
"""

from __future__ import annotations

import base64
import csv
import io
import json
import os
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import app  # noqa: E402
import config  # noqa: E402
import db  # noqa: E402
from services import analytics, auth, backups, market_data, scheduler, simplefin  # noqa: E402


def _b64(text: str) -> str:
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def _http_request(
    url: str,
    method: str = "GET",
    body: bytes | dict | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict, object]:
    req_headers = {"Accept": "application/json"}
    data: bytes | None = None
    if isinstance(body, dict):
        data = json.dumps(body).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    elif isinstance(body, (bytes, bytearray)):
        data = bytes(body)
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, method=method, headers=req_headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                payload = {"raw": raw}
            return resp.status, payload, resp.headers
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            payload = {"raw": raw}
        return exc.code, payload, exc.headers


def _make_handler(client_ip: str, headers: dict[str, str]) -> app.DashboardHandler:
    h = app.DashboardHandler.__new__(app.DashboardHandler)
    h.client_address = (client_ip, 54321)
    h.headers = headers
    return h


class YieldEngineIsolatedTestCase(unittest.TestCase):
    """Base test case using a temporary SQLite DB and restoring global config."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="ye_test_")
        self._orig_data_dir = config.DATA_DIR
        self._orig_db_path = config.DB_PATH
        self._orig_host = config.HOST
        self._orig_trust_proxy = config.TRUST_PROXY
        self._orig_trusted_nets = config.TRUSTED_PROXY_NETWORKS
        self._orig_allow_unauth = config.ALLOW_UNAUTHENTICATED_REMOTE
        self._orig_setup_token = config.AUTH_SETUP_TOKEN
        self._orig_sf_hosts = config.SIMPLEFIN_ALLOWED_HOSTS

        config.DATA_DIR = Path(self._tmpdir.name)
        config.DB_PATH = Path(self._tmpdir.name) / "portfolio.db"
        config.HOST = "127.0.0.1"
        config.TRUST_PROXY = "false"
        config.TRUSTED_PROXY_NETWORKS = ()
        config.ALLOW_UNAUTHENTICATED_REMOTE = False
        config.AUTH_SETUP_TOKEN = ""
        config.SIMPLEFIN_ALLOWED_HOSTS = config.parse_allowed_hosts(
            "beta-bridge.simplefin.org,bridge.simplefin.org,.simplefin.org"
        )
        auth.reset_rate_limits()
        auth.clear_setup_token()
        db.init_db()
        with db._DB_LOCK, db.get_conn() as conn:
            conn.execute(
                "INSERT INTO accounts(id, name, net_equity, gross_value, margin_used, available_cash, is_active) "
                "VALUES('acct-1', 'Test Margin', 1000, 1500, 500, 0, 1)"
            )
            conn.execute(
                "INSERT INTO positions(account_id, symbol, name, shares, price, market_value) "
                "VALUES('acct-1', 'TST', 'Test Fund', 10, 150, 1500)"
            )

    def tearDown(self) -> None:
        auth.reset_rate_limits()
        auth.clear_setup_token()
        config.DATA_DIR = self._orig_data_dir
        config.DB_PATH = self._orig_db_path
        config.HOST = self._orig_host
        config.TRUST_PROXY = self._orig_trust_proxy
        config.TRUSTED_PROXY_NETWORKS = self._orig_trusted_nets
        config.ALLOW_UNAUTHENTICATED_REMOTE = self._orig_allow_unauth
        config.AUTH_SETUP_TOKEN = self._orig_setup_token
        config.SIMPLEFIN_ALLOWED_HOSTS = self._orig_sf_hosts
        self._tmpdir.cleanup()


class TestProxyAndConfig(YieldEngineIsolatedTestCase):
    def test_eastern_tz_zoneinfo_and_fallback(self) -> None:
        from datetime import datetime, timedelta, timezone

        winter_utc = datetime(2026, 1, 15, 17, 0, tzinfo=timezone.utc)
        summer_utc = datetime(2026, 7, 15, 17, 0, tzinfo=timezone.utc)

        # Pure-Python fallback path (Windows without tzdata)
        with mock.patch.object(config, "_EASTERN_ZONEINFO", None):
            self.assertEqual(winter_utc.astimezone(config.eastern_tz(winter_utc)).utcoffset(), timedelta(hours=-5))
            self.assertEqual(summer_utc.astimezone(config.eastern_tz(summer_utc)).utcoffset(), timedelta(hours=-4))
            nxt_w = config.next_scheduled_run(["16:30"], weekdays_only=True, ref_utc=winter_utc)
            nxt_s = config.next_scheduled_run(["16:30"], weekdays_only=True, ref_utc=summer_utc)
            self.assertEqual((nxt_w.hour, nxt_w.minute), (21, 30))
            self.assertEqual((nxt_s.hour, nxt_s.minute), (20, 30))

        # ZoneInfo path (simulated with tzinfo subclass in case host lacks tzdata)
        from datetime import tzinfo as _tzinfo

        class _MockNY(_tzinfo):
            def utcoffset(self, dt):
                return timedelta(hours=-4 if dt and dt.month in (4, 5, 6, 7, 8, 9, 10) else -5)

            def dst(self, dt):
                return timedelta(hours=1 if dt and dt.month in (4, 5, 6, 7, 8, 9, 10) else 0)

            def tzname(self, dt):
                return "EDT" if dt and dt.month in (4, 5, 6, 7, 8, 9, 10) else "EST"

        with mock.patch.object(config, "_EASTERN_ZONEINFO", _MockNY()):
            self.assertEqual(winter_utc.astimezone(config.eastern_tz(winter_utc)).utcoffset(), timedelta(hours=-5))
            self.assertEqual(summer_utc.astimezone(config.eastern_tz(summer_utc)).utcoffset(), timedelta(hours=-4))
            nxt_w = config.next_scheduled_run(["16:30"], weekdays_only=True, ref_utc=winter_utc)
            nxt_s = config.next_scheduled_run(["16:30"], weekdays_only=True, ref_utc=summer_utc)
            self.assertEqual((nxt_w.hour, nxt_w.minute), (21, 30))
            self.assertEqual((nxt_s.hour, nxt_s.minute), (20, 30))

    def test_loopback_detection(self) -> None:
        self.assertTrue(config.is_loopback_host("127.0.0.1"))
        self.assertTrue(config.is_loopback_host("localhost"))
        self.assertTrue(config.is_loopback_host("::1"))
        self.assertFalse(config.is_loopback_host("0.0.0.0"))
        self.assertFalse(config.is_loopback_host("192.168.1.10"))

    def test_trust_proxy_false_with_no_allowlist_ignores_headers(self) -> None:
        config.TRUST_PROXY = "false"
        config.TRUSTED_PROXY_NETWORKS = ()
        h = _make_handler("127.0.0.1", {"X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https"})
        self.assertFalse(h._is_trusted_proxy())
        self.assertEqual(h._client_ip(), "127.0.0.1")
        self.assertFalse(h._is_https_request())

    def test_trusted_proxies_precedence_overrides_trust_proxy_false(self) -> None:
        config.TRUST_PROXY = "false"
        config.TRUSTED_PROXY_NETWORKS = config.parse_trusted_proxies("172.18.0.0/16")

        h_untrusted = _make_handler("172.17.0.1", {"X-Forwarded-For": "1.1.1.1", "X-Forwarded-Proto": "https"})
        self.assertFalse(h_untrusted._is_trusted_proxy())
        self.assertEqual(h_untrusted._client_ip(), "172.17.0.1")
        self.assertFalse(h_untrusted._is_https_request())

        h_trusted = _make_handler(
            "172.18.0.10",
            {
                "X-Forwarded-For": "9.9.9.9, 198.51.100.22, 172.18.0.2",
                "X-Forwarded-Proto": "http, https",
            },
        )
        self.assertTrue(h_trusted._is_trusted_proxy())
        self.assertEqual(h_trusted._client_ip(), "198.51.100.22")
        self.assertTrue(h_trusted._is_https_request())

    def test_legacy_auto_trusts_loopback_only(self) -> None:
        config.TRUST_PROXY = "auto"
        config.TRUSTED_PROXY_NETWORKS = ()

        h_priv = _make_handler("172.17.0.1", {"X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https"})
        self.assertFalse(h_priv._is_trusted_proxy())
        self.assertEqual(h_priv._client_ip(), "172.17.0.1")
        self.assertFalse(h_priv._is_https_request())

        h_lo = _make_handler(
            "127.0.0.1",
            {"X-Forwarded-For": "198.51.100.7, 203.0.113.42", "X-Forwarded-Proto": "https, http"},
        )
        self.assertTrue(h_lo._is_trusted_proxy())
        self.assertEqual(h_lo._client_ip(), "203.0.113.42")
        self.assertFalse(h_lo._is_https_request())  # rightmost proto wins

    def test_parse_trusted_proxies_skips_invalid(self) -> None:
        nets = config.parse_trusted_proxies("172.18.0.5, 10.0.0.0/24, not-an-ip")
        self.assertEqual(len(nets), 2)


class TestRateLimiting(YieldEngineIsolatedTestCase):
    def test_pair_lockout_and_exponential_backoff(self) -> None:
        t = 1000.0
        with mock.patch.object(time, "monotonic", side_effect=lambda: t):
            for _ in range(auth.MAX_FAILED_ATTEMPTS):
                auth.record_failed_attempt("198.51.100.1", "alice")
            cd1 = auth.check_rate_limit("198.51.100.1", "alice")
            self.assertGreater(cd1, 0)
            self.assertLessEqual(cd1, auth.BASE_COOLDOWN_SECONDS + 1)

            # Advance past strike 1 cooldown and trigger strike 2
            t += auth.BASE_COOLDOWN_SECONDS + 2
            self.assertEqual(auth.check_rate_limit("198.51.100.1", "alice"), 0)
            for _ in range(auth.MAX_FAILED_ATTEMPTS):
                auth.record_failed_attempt("198.51.100.1", "alice")
            cd2 = auth.check_rate_limit("198.51.100.1", "alice")
            self.assertGreater(cd2, auth.BASE_COOLDOWN_SECONDS)
            self.assertLessEqual(cd2, auth.BASE_COOLDOWN_SECONDS * 2 + 1)

            # Clear on successful login resets cooldown
            auth.clear_failed_attempts("198.51.100.1", "alice")
            self.assertEqual(auth.check_rate_limit("198.51.100.1", "alice"), 0)

    def test_distributed_username_lockout_across_ips(self) -> None:
        for i in range(auth.MAX_USER_FAILED_ATTEMPTS):
            auth.record_failed_attempt(f"198.51.100.{i + 1}", "owner")
        self.assertGreater(auth.check_rate_limit("203.0.113.99", "owner"), 0)
        self.assertEqual(auth.check_rate_limit("203.0.113.99", "other"), 0)

    def test_ip_spray_cap_across_usernames(self) -> None:
        for i in range(auth.MAX_IP_FAILED_ATTEMPTS):
            auth.record_failed_attempt("203.0.113.50", f"user{i}")
        self.assertGreater(auth.check_rate_limit("203.0.113.50", "freshuser"), 0)

    def test_bucket_table_is_bounded(self) -> None:
        for i in range(auth.MAX_RATE_TRACKED_KEYS + 250):
            auth.record_failed_attempt(f"10.0.{i // 250}.{i % 250}", None)
        self.assertLessEqual(len(auth._RATE_BUCKETS), auth.MAX_RATE_TRACKED_KEYS)


class TestSimplefinValidation(YieldEngineIsolatedTestCase):
    def test_rejects_http_disallowed_and_spoofed_hosts(self) -> None:
        for bad_url in (
            "http://beta-bridge.simplefin.org/simplefin/claim/abc",
            "https://evil.example.com/claim/abc",
            "https://beta-bridge.simplefin.org.evil.com/claim/abc",
        ):
            with self.assertRaises(ValueError, msg=bad_url):
                simplefin.decode_setup_token(_b64(bad_url))

    def test_rejects_raw_ip_and_private_dns(self) -> None:
        with self.assertRaises(ValueError):
            simplefin.validate_simplefin_url("https://1.2.3.4/simplefin", check_dns=True)

        valid_claim = "https://beta-bridge.simplefin.org/simplefin/claim/abc"
        self.assertEqual(simplefin.decode_setup_token(_b64(valid_claim)), valid_claim)

        fake_loopback = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        with mock.patch.object(socket, "getaddrinfo", return_value=fake_loopback):
            with self.assertRaises(ValueError) as ctx:
                simplefin.claim_setup_token(_b64(valid_claim))
            self.assertIn("non-public", str(ctx.exception).lower())

    def test_blocks_claim_redirects_and_http_access_urls(self) -> None:
        valid_claim = "https://beta-bridge.simplefin.org/simplefin/claim/abc"
        handler = simplefin._NoRedirectHandler()
        req = urllib.request.Request(valid_claim, method="POST")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            handler.redirect_request(req, None, 302, "Found", {}, "https://beta-bridge.simplefin.org/other")
        self.assertEqual(ctx.exception.code, 302)

        class _FakeResp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class _FakeOpener:
            def __init__(self, body: bytes):
                self._body = body

            def open(self, _req, timeout=20):
                return _FakeResp(self._body)

        fake_public = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        with mock.patch.object(socket, "getaddrinfo", return_value=fake_public), \
             mock.patch.object(
                 urllib.request,
                 "build_opener",
                 return_value=_FakeOpener(b"http://u:p@beta-bridge.simplefin.org/simplefin"),
             ):
            with self.assertRaises(ValueError):
                simplefin.claim_setup_token(_b64(valid_claim))

        valid_access = "https://u:p@beta-bridge.simplefin.org/simplefin"
        with mock.patch.object(socket, "getaddrinfo", return_value=fake_public), \
             mock.patch.object(
                 urllib.request,
                 "build_opener",
                 return_value=_FakeOpener(valid_access.encode("utf-8")),
             ):
            res = simplefin.claim_setup_token(_b64(valid_claim))
            self.assertTrue(res["ok"])
            self.assertEqual(db.get_setting("simplefin_access_url"), valid_access)

        with self.assertRaises(ValueError):
            simplefin.fetch_simplefin_accounts("http://u:p@beta-bridge.simplefin.org/simplefin")


class TestCsvNeutralization(unittest.TestCase):
    def test_neutralizes_formula_strings_and_preserves_numbers(self) -> None:
        raw = app._build_csv_response(
            ["=Hdr", "Amount", "Note"],
            [
                ["=SUM(A1:A2)", -123.45, "+cmd|' /C calc'!A0"],
                ["-1+1", 42, "@mention"],
                ["\ttab", 0, "  =spaced"],
                ["normal", 1.5, "ok"],
            ],
        )
        text = raw.decode("utf-8-sig")
        rows = list(csv.reader(io.StringIO(text)))
        self.assertEqual(rows[0], ["'=Hdr", "Amount", "Note"])
        self.assertEqual(rows[1], ["'=SUM(A1:A2)", "-123.45", "'+cmd|' /C calc'!A0"])
        self.assertEqual(rows[2], ["'-1+1", "42", "'@mention"])
        self.assertEqual(rows[3], ["'\ttab", "0", "'  =spaced"])
        self.assertEqual(rows[4], ["normal", "1.5", "ok"])


class TestMarketDataFixes(YieldEngineIsolatedTestCase):
    def test_monthly_closes_falls_back_to_tiingo_on_yahoo_error(self) -> None:
        with mock.patch.object(urllib.request, "urlopen", side_effect=OSError("yahoo down")), \
             mock.patch.object(
                 market_data,
                 "fetch_tiingo_monthly_closes",
                 return_value={"2026-11": {"close": 42.5}},
             ) as mock_tiingo:
            closes = market_data.fetch_yahoo_monthly_closes("TST")
            self.assertEqual(closes, {"2026-11": 42.5})
            mock_tiingo.assert_called_once()

    def test_refresh_preserves_last_sync_timestamp_when_all_fail(self) -> None:
        sentinel = "2026-01-01T00:00:00Z"
        db.set_setting("last_market_sync_at", sentinel)
        with mock.patch.object(market_data, "fetch_yahoo_symbol", return_value=None), \
             mock.patch.object(market_data, "fetch_tiingo_iex_batch_quotes", return_value={}), \
             mock.patch.object(market_data, "fetch_finnhub_quote", return_value=None):
            res = market_data.refresh_all_market_data(symbols=["TST"], fast=True)
        self.assertEqual(res["status"], "error")
        self.assertEqual(res["updated"], 0)
        self.assertEqual(db.get_setting("last_market_sync_at"), sentinel)


class TestHttpServerSecurityAndSync(YieldEngineIsolatedTestCase):
    def setUp(self) -> None:
        super().setUp()
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), app.DashboardHandler)
        self._port = self._server.server_address[1]
        self._base = f"http://127.0.0.1:{self._port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def tearDown(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        super().tearDown()

    def test_csp_header_and_500_error_masking(self) -> None:
        st, data, hdrs = _http_request(f"{self._base}/api/health")
        self.assertEqual(st, 200)
        self.assertTrue(data["ok"])
        csp = hdrs.get("Content-Security-Policy", "")
        self.assertIn("script-src 'self'", csp)
        self.assertIn("img-src 'self' data: blob:", csp)

        with mock.patch.object(analytics, "get_dashboard", side_effect=RuntimeError("SECRET_DB_TRACE")), \
             mock.patch.object(sys, "stderr", io.StringIO()):
            st, err, _ = _http_request(f"{self._base}/api/dashboard")
        self.assertEqual(st, 500)
        self.assertEqual(err.get("error"), "Internal server error.")
        self.assertNotIn("SECRET_DB_TRACE", json.dumps(err))

    def test_simplefin_claim_runtime_error_returns_502(self) -> None:
        with mock.patch.object(simplefin, "claim_setup_token", side_effect=RuntimeError("Upstream SimpleFIN 503")):
            st, data, _ = _http_request(
                f"{self._base}/api/connections/simplefin/claim",
                method="POST",
                body={"setup_token": "dummy"},
            )
        self.assertEqual(st, 502)
        self.assertIn("Upstream SimpleFIN 503", data.get("error", ""))

    def test_csrf_checks_and_content_type_enforcement(self) -> None:
        # Cross-site Sec-Fetch-Site blocked
        st, _, _ = _http_request(
            f"{self._base}/api/sync",
            method="POST",
            body={"mode": "quotes"},
            headers={"Sec-Fetch-Site": "cross-site"},
        )
        self.assertEqual(st, 403)

        # same-site Sec-Fetch-Site blocked
        st, _, _ = _http_request(
            f"{self._base}/api/sync",
            method="POST",
            body={"mode": "quotes"},
            headers={"Sec-Fetch-Site": "same-site"},
        )
        self.assertEqual(st, 403)

        # Mismatched Origin blocked
        st, _, _ = _http_request(
            f"{self._base}/api/sync",
            method="POST",
            body={"mode": "quotes"},
            headers={"Origin": "https://evil.example.com"},
        )
        self.assertEqual(st, 403)

        # Non-JSON Content-Type with body rejected
        st, _, _ = _http_request(
            f"{self._base}/api/sync",
            method="POST",
            body=b'{"mode":"quotes"}',
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(st, 400)

        # Matching Origin + same-origin allowed
        with mock.patch.object(
            scheduler,
            "run_sync",
            return_value={"status": "ok", "ok": True, "message": "ok", "results": {}},
        ):
            st, data, _ = _http_request(
                f"{self._base}/api/sync",
                method="POST",
                body={"mode": "quotes"},
                headers={"Origin": self._base, "Sec-Fetch-Site": "same-origin"},
            )
        self.assertEqual(st, 200)
        self.assertEqual(data["status"], "ok")

        # Trusted X-Forwarded-Host Origin allowed
        config.TRUSTED_PROXY_NETWORKS = config.parse_trusted_proxies("127.0.0.1")
        with mock.patch.object(
            scheduler,
            "run_sync",
            return_value={"status": "ok", "ok": True, "message": "ok", "results": {}},
        ):
            st, _, _ = _http_request(
                f"{self._base}/api/sync",
                method="POST",
                body={"mode": "quotes"},
                headers={
                    "Origin": "https://yield.example.com",
                    "X-Forwarded-Host": "yield.example.com",
                    "Sec-Fetch-Site": "same-origin",
                },
            )
        self.assertEqual(st, 200)

    def test_sync_status_and_backup_gate_and_codes(self) -> None:
        db.set_setting(
            "simplefin_last_warnings",
            json.dumps({"relevant": [], "unrelated": ["Chase notice"]}),
        )
        st, sdata, _ = _http_request(f"{self._base}/api/sync-status")
        self.assertEqual(st, 200)
        self.assertFalse(sdata["has_relevant_warnings"])

        db.set_setting(
            "simplefin_last_warnings",
            json.dumps({"relevant": ["Robinhood auth expired"], "unrelated": []}),
        )
        st, sdata, _ = _http_request(f"{self._base}/api/sync-status")
        self.assertEqual(st, 200)
        self.assertTrue(sdata["has_relevant_warnings"])

        # Pre-sync backup failure aborts SimpleFIN sync -> 502
        with mock.patch.object(backups, "ensure_daily_backup", side_effect=OSError("disk full")), \
             mock.patch.object(scheduler, "sync_simplefin") as mock_sf:
            st, rdata, _ = _http_request(f"{self._base}/api/sync", method="POST", body={"mode": "simplefin"})
            self.assertEqual(st, 502)
            self.assertEqual(rdata["status"], "error")
            mock_sf.assert_not_called()

        # Partial sync -> 200 status=partial
        with mock.patch.object(backups, "ensure_daily_backup", return_value=None), \
             mock.patch.object(scheduler, "sync_simplefin", side_effect=RuntimeError("sf down")), \
             mock.patch.object(
                 scheduler,
                 "refresh_all_market_data",
                 return_value={"status": "success", "message": "Quotes ok", "updated": 1},
             ):
            st, rdata, _ = _http_request(f"{self._base}/api/sync", method="POST", body={"mode": "all"})
            self.assertEqual(st, 200)
            self.assertEqual(rdata["status"], "partial")
            self.assertFalse(rdata["ok"])

        # Busy lock -> 409
        self.assertTrue(scheduler._SYNC_LOCK.acquire(blocking=False))
        try:
            st, rdata, _ = _http_request(f"{self._base}/api/sync", method="POST", body={"mode": "quotes"})
            self.assertEqual(st, 409)
            self.assertEqual(rdata["status"], "busy")
        finally:
            scheduler._SYNC_LOCK.release()

    def test_non_loopback_setup_token_gating(self) -> None:
        config.HOST = "0.0.0.0"
        tok = auth.ensure_setup_token_if_needed()
        self.assertTrue(tok and len(tok) >= 20)

        st, data, _ = _http_request(f"{self._base}/api/auth/status")
        self.assertEqual(st, 200)
        self.assertFalse(data["authenticated"])
        self.assertTrue(data["setup_required"])

        st, data, _ = _http_request(f"{self._base}/api/dashboard")
        self.assertEqual(st, 401)
        self.assertTrue(data["setup_required"])

        # Missing & wrong setup token -> 403
        st, _, _ = _http_request(
            f"{self._base}/api/auth/setup",
            method="POST",
            body={"username": "admin", "password": "StrongPassword123!"},
        )
        self.assertEqual(st, 403)
        st, _, _ = _http_request(
            f"{self._base}/api/auth/setup",
            method="POST",
            body={"username": "admin", "password": "StrongPassword123!", "setup_token": "wrong"},
        )
        self.assertEqual(st, 403)

        # Valid setup token -> 200 and locks instance
        st, data, hdrs = _http_request(
            f"{self._base}/api/auth/setup",
            method="POST",
            body={"username": "admin", "password": "StrongPassword123!", "setup_token": tok},
        )
        self.assertEqual(st, 200)
        self.assertTrue(data["auth"]["enabled"])
        cookie = hdrs.get("Set-Cookie", "").split(";", 1)[0]
        self.assertTrue(cookie.startswith("ye_session="))

        # Repeat setup -> 403
        st, _, _ = _http_request(
            f"{self._base}/api/auth/setup",
            method="POST",
            body={"username": "evil", "password": "StrongPassword123!", "setup_token": tok},
        )
        self.assertEqual(st, 403)

        st, _, _ = _http_request(f"{self._base}/api/dashboard")
        self.assertEqual(st, 401)
        st, _, _ = _http_request(f"{self._base}/api/dashboard", headers={"Cookie": cookie})
        self.assertEqual(st, 200)

    def test_backup_restore_clears_auth_sessions(self) -> None:
        user = auth.setup_auth("admin", "StrongPassword123!")
        raw_tok, _ = auth.create_session(user["username"], remember=True, user_id=user["id"])
        cookie = f"{auth.COOKIE_NAME}={raw_tok}"

        meta = backups.create_backup(reason="manual")
        bak_path = backups.resolve_backup_path(meta["filename"])
        check_conn = sqlite3.connect(str(bak_path))
        try:
            cnt = check_conn.execute("SELECT COUNT(*) FROM auth_sessions").fetchone()[0]
        finally:
            check_conn.close()
        self.assertGreaterEqual(cnt, 1)

        st, data, hdrs = _http_request(
            f"{self._base}/api/backups/{meta['filename']}/restore",
            method="POST",
            body={},
            headers={"Cookie": cookie},
        )
        self.assertEqual(st, 200)
        self.assertTrue(data["ok"])
        self.assertGreaterEqual(data["sessions_cleared"], 1)
        self.assertFalse(data["auth"]["authenticated"])
        self.assertIn("Max-Age=0", hdrs.get("Set-Cookie", ""))

        # Old session cookie is now rejected
        st, _, _ = _http_request(f"{self._base}/api/dashboard", headers={"Cookie": cookie})
        self.assertEqual(st, 401)


if __name__ == "__main__":
    unittest.main()
