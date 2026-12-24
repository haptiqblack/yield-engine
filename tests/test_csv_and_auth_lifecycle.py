"""Expanded stdlib unittest suite for CGNAT blocking, secrets hardening, CSV/FIFO, and auth lifecycle.

Every test runs against an isolated temporary DATA_DIR so data/portfolio.db is never touched.
"""

from __future__ import annotations

import json
import socket
import sqlite3
import sys
import tempfile
import threading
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
from services import analytics, auth, backups, csv_importer, market_data, simplefin  # noqa: E402


def _http_raw(
    url: str,
    method: str = "GET",
    body: dict | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, bytes, object]:
    req_headers: dict[str, str] = {}
    data: bytes | None = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, method=method, headers=req_headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=5) as resp:
            return resp.status, resp.read(), resp.headers
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), exc.headers


def _http_json(
    url: str,
    method: str = "GET",
    body: dict | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict, object]:
    st, raw, hdrs = _http_raw(url, method=method, body=body, headers=headers)
    text = raw.decode("utf-8", errors="replace")
    try:
        payload = json.loads(text) if text else {}
    except json.JSONDecodeError:
        payload = {"raw": text}
    return st, payload, hdrs


class IsolatedBase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="ye_ext_")
        self._orig = {
            "DATA_DIR": config.DATA_DIR,
            "DB_PATH": config.DB_PATH,
            "HOST": config.HOST,
            "SIMPLEFIN_ACCESS_URL": config.SIMPLEFIN_ACCESS_URL,
            "TIINGO_API_KEY": config.TIINGO_API_KEY,
            "FINNHUB_API_KEY": config.FINNHUB_API_KEY,
            "SIMPLEFIN_ALLOWED_HOSTS": config.SIMPLEFIN_ALLOWED_HOSTS,
        }
        config.DATA_DIR = Path(self._tmpdir.name)
        config.DB_PATH = Path(self._tmpdir.name) / "portfolio.db"
        config.HOST = "127.0.0.1"
        config.SIMPLEFIN_ACCESS_URL = ""
        config.TIINGO_API_KEY = ""
        config.FINNHUB_API_KEY = ""
        config.SIMPLEFIN_ALLOWED_HOSTS = config.parse_allowed_hosts(
            "beta-bridge.simplefin.org,bridge.simplefin.org,.simplefin.org"
        )
        auth.reset_rate_limits()
        auth.clear_setup_token()
        db.init_db()
        with db._DB_LOCK, db.get_conn() as conn:
            conn.execute(
                "INSERT INTO accounts(id, name, net_equity, gross_value, margin_used, available_cash, is_active) "
                "VALUES('acct-1', 'Test Margin', 2000, 2000, 0, 0, 1)"
            )

    def tearDown(self) -> None:
        auth.reset_rate_limits()
        auth.clear_setup_token()
        for key, val in self._orig.items():
            setattr(config, key, val)
        self._tmpdir.cleanup()


class TestSecretsAndCgnat(IsolatedBase):
    def test_simplefin_blocks_cgnat_100_64(self) -> None:
        fake_cgnat = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("100.64.0.1", 443))]
        with mock.patch.object(socket, "getaddrinfo", return_value=fake_cgnat):
            with self.assertRaises(ValueError) as ctx:
                simplefin.validate_simplefin_url(
                    "https://beta-bridge.simplefin.org/simplefin",
                    check_dns=True,
                )
            self.assertIn("non-public", str(ctx.exception).lower())

    def test_env_var_secret_overrides(self) -> None:
        config.SIMPLEFIN_ACCESS_URL = "https://envuser:envpass@beta-bridge.simplefin.org/simplefin"
        config.TIINGO_API_KEY = "tiingo-env-secret-1234"
        config.FINNHUB_API_KEY = "finnhub-env-secret-5678"

        url, is_env = simplefin.get_effective_access_url()
        self.assertTrue(is_env)
        self.assertEqual(url, config.SIMPLEFIN_ACCESS_URL)

        conn_info = analytics.get_connections()
        self.assertTrue(conn_info["simplefin"]["connected"])
        self.assertTrue(conn_info["simplefin"]["managed_by_env"])
        self.assertNotIn("envpass", conn_info["simplefin"]["masked_url"])

        mp = market_data.get_api_providers_status()
        self.assertTrue(mp["tiingo"]["connected"])
        self.assertTrue(mp["tiingo"]["managed_by_env"])
        self.assertNotIn("tiingo-env-secret", mp["tiingo"]["masked_key"])
        self.assertTrue(mp["finnhub"]["connected"])
        self.assertTrue(mp["finnhub"]["managed_by_env"])
        self.assertNotIn("finnhub-env-secret", mp["finnhub"]["masked_key"])

        # Confirm secrets were never written into SQLite settings
        self.assertIsNone(db.get_setting("simplefin_access_url"))
        self.assertIsNone(db.get_setting("tiingo_api_key"))
        self.assertIsNone(db.get_setting("finnhub_api_key"))

    def test_backup_download_scrubs_secrets_and_sessions_by_default(self) -> None:
        sf_secret = "SUPER_SECRET_SF_CRED_9988"
        tiingo_secret = "SUPER_SECRET_TIINGO_7766"
        finnhub_secret = "SUPER_SECRET_FINNHUB_5544"
        db.set_setting("simplefin_access_url", f"https://u:{sf_secret}@beta-bridge.simplefin.org/simplefin")
        db.set_setting("tiingo_api_key", tiingo_secret)
        db.set_setting("finnhub_api_key", finnhub_secret)

        user = auth.setup_auth("admin", "StrongPassword123!")
        raw_tok, _ = auth.create_session(user["username"], remember=True, user_id=user["id"])
        cookie = f"{auth.COOKIE_NAME}={raw_tok}"

        meta = backups.create_backup(reason="manual")

        server = ThreadingHTTPServer(("127.0.0.1", 0), app.DashboardHandler)
        port = server.server_address[1]
        base = f"http://127.0.0.1:{port}"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # Default download is scrubbed and VACUUMed
            st, scrubbed_bytes, _ = _http_raw(
                f"{base}/api/backups/{meta['filename']}/download",
                headers={"Cookie": cookie},
            )
            self.assertEqual(st, 200)
            for needle in (sf_secret, tiingo_secret, finnhub_secret):
                self.assertNotIn(needle.encode("utf-8"), scrubbed_bytes)

            with tempfile.TemporaryDirectory(prefix="ye_chk_") as chk_dir:
                chk_path = Path(chk_dir) / "chk.db"
                chk_path.write_bytes(scrubbed_bytes)
                chk_conn = sqlite3.connect(str(chk_path))
                try:
                    secret_rows = chk_conn.execute(
                        "SELECT key FROM settings WHERE key IN ('simplefin_access_url', 'tiingo_api_key', 'finnhub_api_key')"
                    ).fetchall()
                    sess_rows = chk_conn.execute("SELECT COUNT(*) FROM auth_sessions").fetchone()[0]
                finally:
                    chk_conn.close()
                self.assertEqual(secret_rows, [])
                self.assertEqual(sess_rows, 0)

            # Raw DR export keeps secrets when explicitly requested
            st, raw_bytes, _ = _http_raw(
                f"{base}/api/backups/{meta['filename']}/download?include_secrets=1",
                headers={"Cookie": cookie},
            )
            self.assertEqual(st, 200)
            for needle in (sf_secret, tiingo_secret, finnhub_secret):
                self.assertIn(needle.encode("utf-8"), raw_bytes)
        finally:
            server.shutdown()
            server.server_close()


class TestCsvImportAndFifoBasis(IsolatedBase):
    def test_robinhood_csv_dry_run_coalesce_dedup_and_fifo(self) -> None:
        with db._DB_LOCK, db.get_conn() as conn:
            conn.execute(
                "INSERT INTO positions(account_id, symbol, name, shares, price, market_value) "
                "VALUES('acct-1', 'SCHD', 'Schwab US Dividend Equity ETF', 15, 150, 2250)"
            )

        rh_csv = "\n".join(
            [
                "Activity Date,Process Date,Settle Date,Instrument,Description,Trans Code,Quantity,Price,Amount",
                "10/01/2026,10/01/2026,10/02/2026,SCHD,Schwab US Dividend,Buy,10,$100.00,($1000.00)",
                "10/05/2026,10/05/2026,10/06/2026,SCHD,Schwab US Dividend,Buy,10,$120.00,($1200.00)",
                "10/10/2026,10/10/2026,10/11/2026,SCHD,Schwab US Dividend,Sell,5,$150.00,$750.00",
                "10/15/2026,10/15/2026,10/15/2026,SCHD,Cash Div: R/D 2026-10-10 P/D 2026-10-15,CDIV,,,$12.00",
                "10/15/2026,10/15/2026,10/15/2026,SCHD,Manufactured Div: R/D 2026-10-10 P/D 2026-10-15,MDIV,,,$3.00",
                "10/20/2026,10/20/2026,10/20/2026,,Margin Interest,MINT,,,($8.50)",
            ]
        )

        # Dry run must not persist anything
        dry = csv_importer.import_csv_text(rh_csv, account_id="acct-1", dry_run=True)
        self.assertEqual(dry["format"], "robinhood")
        with db.get_conn() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0], 0)

        # Real import with FIFO recomputation
        res = csv_importer.import_csv_text(rh_csv, account_id="acct-1", recompute_basis=True, dry_run=False)
        self.assertGreater(res["inserted"], 0)

        # Verify CDIV + MDIV coalesced into a single $15 Dividend row with mdiv_amount=3.0
        with db.get_conn() as conn:
            divs = conn.execute(
                "SELECT amount, mdiv_amount FROM transactions WHERE account_id = 'acct-1' AND type = 'Dividend'"
            ).fetchall()
            self.assertEqual(len(divs), 1)
            self.assertAlmostEqual(float(divs[0]["amount"]), 15.0, places=2)
            self.assertAlmostEqual(float(divs[0]["mdiv_amount"]), 3.0, places=2)

            # Verify FIFO cost basis on remaining 15 shares: 5@$100 + 10@$120 = $1,700, realized gain $250
            pos = conn.execute(
                "SELECT cost_basis, avg_cost, realized_gain FROM positions WHERE account_id = 'acct-1' AND symbol = 'SCHD'"
            ).fetchone()
            self.assertAlmostEqual(float(pos["cost_basis"]), 1700.0, places=2)
            self.assertAlmostEqual(float(pos["avg_cost"]), 1700.0 / 15.0, places=3)
            self.assertAlmostEqual(float(pos["realized_gain"]), 250.0, places=2)

        # Re-importing the exact same CSV must deduplicate all rows
        dup_res = csv_importer.import_csv_text(rh_csv, account_id="acct-1", dry_run=False)
        self.assertEqual(dup_res["inserted"], 0)
        self.assertGreater(dup_res["skipped_duplicates"], 0)

    def test_positions_csv_updates_cost_basis(self) -> None:
        pos_csv = "\n".join(
            [
                "Symbol,Shares,Cost Basis,Avg Cost",
                "JEPI,20,1100.00,55.00",
            ]
        )
        res = csv_importer.import_csv_text(pos_csv, account_id="acct-1", dry_run=False)
        self.assertEqual(res["format"], "positions")
        self.assertEqual(res["positions_updated"], 1)
        with db.get_conn() as conn:
            row = conn.execute(
                "SELECT shares, cost_basis, avg_cost, cost_basis_source FROM positions WHERE account_id = 'acct-1' AND symbol = 'JEPI'"
            ).fetchone()
            self.assertIsNotNone(row)
            self.assertAlmostEqual(float(row["shares"]), 20.0, places=2)
            self.assertAlmostEqual(float(row["cost_basis"]), 1100.0, places=2)
            self.assertAlmostEqual(float(row["avg_cost"]), 55.0, places=2)
            self.assertEqual(row["cost_basis_source"], "csv_positions")


class TestAuthSessionLifecycleAndRbac(IsolatedBase):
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

    def test_login_expiry_revoke_change_password_and_disable(self) -> None:
        auth.setup_auth("owner", "InitialPass123!")

        # Wrong password -> 401
        st, _, _ = _http_json(
            f"{self._base}/api/auth/login",
            method="POST",
            body={"username": "owner", "password": "WrongPassword!"},
        )
        self.assertEqual(st, 401)

        # Valid login -> 200 + cookie
        st, _, hdrs1 = _http_json(
            f"{self._base}/api/auth/login",
            method="POST",
            body={"username": "owner", "password": "InitialPass123!", "remember": False},
        )
        self.assertEqual(st, 200)
        cookie1 = hdrs1.get("Set-Cookie", "").split(";", 1)[0]
        self.assertEqual(_http_json(f"{self._base}/api/dashboard", headers={"Cookie": cookie1})[0], 200)

        # Expire session in SQLite -> 401
        with db._DB_LOCK, db.get_conn() as conn:
            conn.execute("UPDATE auth_sessions SET expires_at = '2000-01-01T00:00:00Z'")
        self.assertEqual(_http_json(f"{self._base}/api/dashboard", headers={"Cookie": cookie1})[0], 401)

        # Create two fresh sessions, revoke other
        _, _, hdrs_a = _http_json(
            f"{self._base}/api/auth/login",
            method="POST",
            body={"username": "owner", "password": "InitialPass123!"},
        )
        _, _, hdrs_b = _http_json(
            f"{self._base}/api/auth/login",
            method="POST",
            body={"username": "owner", "password": "InitialPass123!"},
        )
        cookie_a = hdrs_a.get("Set-Cookie", "").split(";", 1)[0]
        cookie_b = hdrs_b.get("Set-Cookie", "").split(";", 1)[0]

        st, rev_data, _ = _http_json(
            f"{self._base}/api/auth/revoke-sessions",
            method="POST",
            body={"include_current": False},
            headers={"Cookie": cookie_a},
        )
        self.assertEqual(st, 200)
        self.assertEqual(rev_data["revoked"], 1)
        self.assertEqual(_http_json(f"{self._base}/api/dashboard", headers={"Cookie": cookie_a})[0], 200)
        self.assertEqual(_http_json(f"{self._base}/api/dashboard", headers={"Cookie": cookie_b})[0], 401)

        # Change password -> old cookie invalidated, new cookie works
        st, _, hdrs_new = _http_json(
            f"{self._base}/api/auth/change-password",
            method="POST",
            body={"current_password": "InitialPass123!", "new_password": "UpdatedPass456!"},
            headers={"Cookie": cookie_a},
        )
        self.assertEqual(st, 200)
        cookie_new = hdrs_new.get("Set-Cookie", "").split(";", 1)[0]
        self.assertEqual(_http_json(f"{self._base}/api/dashboard", headers={"Cookie": cookie_a})[0], 401)
        self.assertEqual(_http_json(f"{self._base}/api/dashboard", headers={"Cookie": cookie_new})[0], 200)

        # Disable auth: wrong password -> 403, right password -> 200
        st, _, _ = _http_json(
            f"{self._base}/api/auth/disable",
            method="POST",
            body={"current_password": "WrongPassword!"},
            headers={"Cookie": cookie_new},
        )
        self.assertEqual(st, 403)
        st, _, _ = _http_json(
            f"{self._base}/api/auth/disable",
            method="POST",
            body={"current_password": "UpdatedPass456!"},
            headers={"Cookie": cookie_new},
        )
        self.assertEqual(st, 200)
        self.assertFalse(auth.is_auth_enabled())

    def test_readonly_user_rbac(self) -> None:
        auth.setup_auth("owner", "AdminPass123!")
        _, _, admin_hdrs = _http_json(
            f"{self._base}/api/auth/login",
            method="POST",
            body={"username": "owner", "password": "AdminPass123!"},
        )
        admin_cookie = admin_hdrs.get("Set-Cookie", "").split(";", 1)[0]

        st, _, _ = _http_json(
            f"{self._base}/api/users",
            method="POST",
            body={"username": "viewer", "password": "ViewerPass123!", "role": "readonly"},
            headers={"Cookie": admin_cookie},
        )
        self.assertEqual(st, 201)

        st, _, ro_hdrs = _http_json(
            f"{self._base}/api/auth/login",
            method="POST",
            body={"username": "viewer", "password": "ViewerPass123!"},
        )
        self.assertEqual(st, 200)
        ro_cookie = ro_hdrs.get("Set-Cookie", "").split(";", 1)[0]

        # Read views permitted
        for path in ("/api/dashboard", "/api/positions"):
            self.assertEqual(_http_json(f"{self._base}{path}", headers={"Cookie": ro_cookie})[0], 200, path)

        # Admin GETs forbidden
        for path in ("/api/connections", "/api/backups", "/api/users", "/api/sync-history"):
            self.assertEqual(_http_json(f"{self._base}{path}", headers={"Cookie": ro_cookie})[0], 403, path)

        # Mutating actions forbidden
        self.assertEqual(
            _http_json(f"{self._base}/api/sync", method="POST", body={"mode": "quotes"}, headers={"Cookie": ro_cookie})[0],
            403,
        )
        self.assertEqual(
            _http_json(f"{self._base}/api/settings", method="PUT", body={"portfolio_name": "Nope"}, headers={"Cookie": ro_cookie})[0],
            403,
        )
        self.assertEqual(
            _http_json(f"{self._base}/api/transactions/fake", method="DELETE", headers={"Cookie": ro_cookie})[0],
            403,
        )


if __name__ == "__main__":
    unittest.main()
