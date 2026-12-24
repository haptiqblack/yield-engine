"""HTTP REST API and static asset server for Robinhood Portfolio Dashboard."""

from __future__ import annotations

import csv
import hashlib
import io
import ipaddress
import json
import mimetypes
import os
import re
import ssl
import sys
import traceback
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import config
import db
from services import analytics, auth, backups, calculator, csv_importer, experimental, market_data, scheduler, simplefin
from services.parser import compute_fingerprint, normalize_symbol, parse_float

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("image/png", ".png")
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("font/woff2", ".woff2")

_HTML_ASSET_RE = re.compile(r"""((?:href|src)=["'])(/(?:css|js)/[^"'?]+\.(?:css|js))(["'])""")
_JS_IMPORT_RE = re.compile(r"""(\bfrom\s+["'])(\.\.?/[^"'?]+\.js)(["'])""")
_ASSET_VERSION_CACHE: tuple[tuple[tuple[str, int, int], ...], str] | None = None


def _get_asset_version() -> str:
    """Return a short content hash across static JS/CSS assets for cache-busting."""
    global _ASSET_VERSION_CACHE
    static_root = config.STATIC_DIR.resolve()
    files = sorted(
        (p for p in static_root.rglob("*") if p.is_file() and p.suffix in (".js", ".css")),
        key=lambda p: p.relative_to(static_root).as_posix(),
    )
    sig = tuple((p.relative_to(static_root).as_posix(), p.stat().st_mtime_ns, p.stat().st_size) for p in files)
    if _ASSET_VERSION_CACHE and _ASSET_VERSION_CACHE[0] == sig:
        return _ASSET_VERSION_CACHE[1]
    digest = hashlib.sha256()
    for p in files:
        digest.update(p.relative_to(static_root).as_posix().encode("utf-8"))
        digest.update(b"\0")
        digest.update(p.read_bytes())
    ver = digest.hexdigest()[:10]
    _ASSET_VERSION_CACHE = (sig, ver)
    return ver


_CSV_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")

CONTENT_SECURITY_POLICY = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "font-src 'self'; "
    "connect-src 'self'; "
    "manifest-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'self'"
)


def _sanitize_csv_cell(val: Any) -> Any:
    """Neutralize spreadsheet formula injection in string cells without altering numbers."""
    if val is None or isinstance(val, (int, float, bool)):
        return val
    s = str(val)
    if s and (s[0] in _CSV_FORMULA_PREFIXES or s.lstrip(" \t\r\n").startswith(("=", "+", "-", "@"))):
        return f"'{s}"
    return s


def _build_csv_response(headers: list[str], rows: list[list[Any]]) -> bytes:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([_sanitize_csv_cell(h) for h in headers])
    for r in rows:
        writer.writerow([_sanitize_csv_cell(c) for c in r])
    return buf.getvalue().encode("utf-8-sig")


class DashboardHandler(BaseHTTPRequestHandler):
    server_version = "YieldEngine/1.0"

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress noisy per-asset access logs unless error
        if args and len(args) >= 2 and str(args[1]).startswith(("4", "5")):
            sys.stderr.write(f"[HTTP] {self.address_string()} - {format % args}\n")

    def _send_security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Content-Security-Policy", CONTENT_SECURITY_POLICY)
        if self._is_https_request():
            self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")

    def _send_internal_error(self, exc: Exception) -> None:
        sys.stderr.write(f"[HTTP 500] {self.command} {self.path}: {exc!r}\n")
        traceback.print_exc(file=sys.stderr)
        self._send_json({"error": "Internal server error."}, status=500)

    def _send_json(self, payload: Any, status: int = 200, extra_headers: dict[str, str] | None = None) -> None:
        body = json.dumps(payload, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._send_security_headers()
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _ip_in_networks(
        self,
        raw_ip: str,
        networks: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...],
    ) -> bool:
        try:
            addr = ipaddress.ip_address(raw_ip)
        except ValueError:
            return False
        return any(addr in net for net in networks)

    def _is_trusted_proxy(self) -> bool:
        raw_ip = str(self.client_address[0] if self.client_address else "127.0.0.1")
        if config.TRUSTED_PROXY_NETWORKS:
            return self._ip_in_networks(raw_ip, config.TRUSTED_PROXY_NETWORKS)
        mode = config.TRUST_PROXY
        if mode == "false":
            return False
        if mode == "true":
            return True
        if mode == "auto":
            try:
                return ipaddress.ip_address(raw_ip).is_loopback
            except ValueError:
                return False
        return False

    def _allowed_request_hosts(self) -> set[str]:
        allowed: set[str] = set()
        host = (self.headers.get("Host") or "").strip().lower()
        if host:
            allowed.add(host)
        if self._is_trusted_proxy():
            xfh = (self.headers.get("X-Forwarded-Host") or "").strip().lower()
            parts = [p.strip() for p in xfh.split(",") if p.strip()]
            if parts:
                allowed.add(parts[-1])
        return allowed

    def _check_csrf(self) -> bool:
        sec_fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if sec_fetch_site and sec_fetch_site not in ("same-origin", "none"):
            self._send_json({"error": "Cross-site request blocked."}, status=403)
            return False
        origin = (self.headers.get("Origin") or "").strip()
        if origin:
            parsed = urllib.parse.urlparse(origin)
            origin_host = parsed.netloc.lower()
            if not origin_host or origin_host not in self._allowed_request_hosts():
                self._send_json({"error": "Cross-origin request blocked."}, status=403)
                return False
        return True

    def _client_ip(self) -> str:
        raw_ip = str(self.client_address[0] if self.client_address else "127.0.0.1")
        if self._is_trusted_proxy():
            cf_ip = (self.headers.get("CF-Connecting-IP") or "").strip()
            if cf_ip:
                try:
                    ipaddress.ip_address(cf_ip)
                    return cf_ip
                except ValueError:
                    pass
            xff = (self.headers.get("X-Forwarded-For") or "").strip()
            if xff:
                valid_ips: list[str] = []
                for part in xff.split(","):
                    cand = part.strip()
                    if not cand:
                        continue
                    try:
                        ipaddress.ip_address(cand)
                        valid_ips.append(cand)
                    except ValueError:
                        continue
                if valid_ips:
                    for cand in reversed(valid_ips):
                        if config.TRUSTED_PROXY_NETWORKS:
                            if not self._ip_in_networks(cand, config.TRUSTED_PROXY_NETWORKS):
                                return cand
                        elif config.TRUST_PROXY == "auto":
                            if not ipaddress.ip_address(cand).is_loopback:
                                return cand
                        else:
                            return cand
                    return valid_ips[0]
        return raw_ip

    def _is_https_request(self) -> bool:
        if config.FORCE_SECURE_COOKIE:
            return True
        if config.TLS_CERT_FILE and config.TLS_KEY_FILE:
            return True
        if self._is_trusted_proxy():
            proto = (self.headers.get("X-Forwarded-Proto") or "").strip().lower()
            parts = [p.strip() for p in proto.split(",") if p.strip()]
            if parts and parts[-1] == "https":
                return True
            if (self.headers.get("X-Forwarded-Ssl") or "").strip().lower() == "on":
                return True
        return False

    def _auth_status_payload(self, token: str | None) -> dict[str, Any]:
        payload = auth.get_auth_status(token)
        payload["transport_secure"] = self._is_https_request()
        return payload

    def _session_token(self) -> str | None:
        return auth.extract_session_token(self.headers.get("Cookie"))

    def _current_session(self) -> dict[str, Any] | None:
        if not auth.is_auth_enabled():
            if auth.is_remote_setup_required():
                return None
            return {"user_id": None, "username": None, "display_name": "", "role": "admin", "avatar_data": ""}
        return auth.validate_session(self._session_token())

    def _require_auth(self) -> dict[str, Any] | None:
        sess = self._current_session()
        if sess is not None:
            return sess
        if auth.is_remote_setup_required():
            self._send_json(
                {
                    "error": "Initial admin setup required.",
                    "auth_required": True,
                    "setup_required": True,
                    "setup_token_required": True,
                },
                status=401,
            )
            return None
        self._send_json(
            {"error": "Authentication required", "auth_required": True},
            status=401,
        )
        return None

    def _require_admin(self) -> dict[str, Any] | None:
        sess = self._require_auth()
        if sess is None:
            return None
        if sess.get("role") != "admin":
            self._send_json(
                {"error": "Read-only account cannot perform this action.", "readonly": True},
                status=403,
            )
            return None
        return sess

    def _send_bytes(self, data: bytes, content_type: str, status: int = 200, extra_headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self._send_security_headers()
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        if length > 25 * 1024 * 1024:
            raise ValueError("Request payload too large (max 25 MB).")
        raw_ct = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if raw_ct != "application/json":
            raise ValueError("Content-Type must be application/json.")
        raw = self.rfile.read(length).decode("utf-8")
        if not raw.strip():
            return {}
        return json.loads(raw)

    def _query_params(self) -> dict[str, str]:
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        return {k: v[0] for k, v in qs.items() if v}

    def _serve_static(self, rel_path: str) -> None:
        clean = rel_path.lstrip("/") or "index.html"
        target = (config.STATIC_DIR / clean).resolve()
        static_root = config.STATIC_DIR.resolve()
        if not target.is_relative_to(static_root):
            self._send_json({"error": "Forbidden"}, status=403)
            return
        if target.is_dir():
            target = target / "index.html"
        if not target.exists():
            # SPA fallback for deep paths without extension
            if "." not in Path(clean).name:
                target = static_root / "index.html"
            else:
                self._send_json({"error": "Not found"}, status=404)
                return
        ctype, _ = mimetypes.guess_type(str(target))
        data = target.read_bytes()
        if target.suffix == ".html":
            ver = _get_asset_version()
            text = _HTML_ASSET_RE.sub(rf"\g<1>\g<2>?v={ver}\g<3>", data.decode("utf-8"))
            data = text.encode("utf-8")
        elif target.suffix == ".js":
            ver = _get_asset_version()
            text = _JS_IMPORT_RE.sub(rf"\g<1>\g<2>?v={ver}\g<3>", data.decode("utf-8"))
            data = text.encode("utf-8")
        if target.suffix in (".html", ".js", ".css", ".webmanifest"):
            headers = {
                "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
                "Pragma": "no-cache",
                "CDN-Cache-Control": "no-store",
                "Cloudflare-CDN-Cache-Control": "no-store",
            }
        else:
            headers = {"Cache-Control": "public, max-age=3600"}
        self._send_bytes(
            data,
            f"{ctype or 'application/octet-stream'}; charset=utf-8" if (ctype or "").startswith("text/") or ctype == "application/javascript" else (ctype or "application/octet-stream"),
            status=200,
            extra_headers=headers,
        )

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        q = self._query_params()

        try:
            if path == "/api/health":
                self._send_json(
                    {
                        "ok": True,
                        "time": config.utc_iso(),
                        "eastern_time": config.now_eastern().isoformat(),
                        "asset_version": _get_asset_version(),
                    }
                )
                return

            if path == "/api/auth/status":
                self._send_json(self._auth_status_payload(self._session_token()))
                return

            if path.startswith("/api/"):
                if not self._require_auth():
                    return

            if path == "/api/users":
                if not self._require_admin():
                    return
                self._send_json({"users": auth.list_users()})
                return

            if path == "/api/backups":
                if not self._require_admin():
                    return
                self._send_json({
                    "settings": backups.get_backup_settings(),
                    "backups": backups.list_backups(),
                })
                return

            if path.startswith("/api/backups/") and path.endswith("/download"):
                if not self._require_admin():
                    return
                raw_fn = path[len("/api/backups/") : -len("/download")].strip("/")
                fn = urllib.parse.unquote(raw_fn)
                target = backups.resolve_backup_path(fn)
                include_secrets = q.get("include_secrets") in ("1", "true", "yes")
                payload_bytes = backups.read_backup_bytes(fn, include_secrets=include_secrets)
                self._send_bytes(
                    payload_bytes,
                    "application/x-sqlite3",
                    status=200,
                    extra_headers={
                        "Content-Disposition": f'attachment; filename="{target.name}"',
                        "Cache-Control": "no-store",
                    },
                )
                return

            if path == "/api/sync-status":
                last_sf = db.get_setting("last_sync_at")
                last_mkt = db.get_setting("last_market_sync_at")
                raw_warns = db.get_setting("simplefin_last_warnings", "{}")
                try:
                    warn_obj = json.loads(raw_warns or "{}")
                    relevant_warns = warn_obj.get("relevant") or [] if isinstance(warn_obj, dict) else []
                except Exception:
                    relevant_warns = []
                self._send_json({
                    "last_sync": last_sf,
                    "last_market_sync": last_mkt,
                    "has_relevant_warnings": bool(relevant_warns),
                })
                return

            if path == "/api/dashboard":
                self._send_json(analytics.get_dashboard(q.get("account_id")))
                return

            if path == "/api/positions":
                include_closed = q.get("include_closed") in ("1", "true", "yes")
                self._send_json(analytics.get_positions(q.get("account_id"), include_closed=include_closed))
                return

            if path.startswith("/api/positions/"):
                sym = urllib.parse.unquote(path.split("/api/positions/", 1)[1]).strip("/")
                if not sym:
                    self._send_json({"error": "Symbol required"}, status=400)
                    return
                self._send_json(analytics.get_position_detail(sym, q.get("account_id")))
                return

            if path == "/api/transactions":
                self._send_json(analytics.get_transactions(q))
                return

            if path.startswith("/api/transactions/"):
                tx_id = urllib.parse.unquote(path.split("/api/transactions/", 1)[1]).strip("/")
                if not tx_id:
                    self._send_json({"error": "Transaction ID required"}, status=400)
                    return
                self._send_json(analytics.get_transaction_detail(tx_id))
                return

            if path == "/api/sync-history":
                if not self._require_admin():
                    return
                with db.get_conn() as conn:
                    rows = [dict(r) for r in conn.execute("SELECT * FROM sync_logs ORDER BY id DESC LIMIT 50").fetchall()]
                self._send_json({"logs": rows})
                return

            if path == "/api/cashflow":
                self._send_json(
                    analytics.get_cashflow(
                        account_id=q.get("account_id"),
                        range_key=q.get("range") or "mtd",
                        start_date=q.get("start_date"),
                        end_date=q.get("end_date"),
                        category=q.get("category") or "all",
                    )
                )
                return

            if path == "/api/dividends":
                self._send_json(analytics.get_dividends(q.get("account_id")))
                return

            if path == "/api/month-close":
                self._send_json(
                    analytics.get_month_close(
                        account_id=q.get("account_id"),
                        month_key=q.get("month"),
                        trend_range=q.get("trend_range") or "3M",
                    )
                )
                return

            if path == "/api/ledger":
                self._send_json(analytics.get_ledger(q))
                return

            if path == "/api/connections":
                if not self._require_admin():
                    return
                self._send_json(analytics.get_connections())
                return

            if path == "/api/reports/board":
                self._send_json(
                    analytics.get_reports_board(
                        account_id=q.get("account_id"),
                        period=q.get("period") or "1y",
                    )
                )
                return

            if path == "/api/reports/price-series":
                sym = (q.get("symbol") or "").strip().upper()
                if not sym:
                    raise ValueError("symbol is required")
                self._send_json(
                    analytics.get_reports_price_series(
                        symbol=sym,
                        account_id=q.get("account_id"),
                    )
                )
                return

            if path == "/api/reports/news":
                sym = (q.get("symbol") or "").strip().upper()
                mode = (q.get("mode") or "ticker").strip().lower()
                force_refresh = q.get("refresh") in ("1", "true", "yes")
                acct_id = q.get("account_id")
                top_syms: list[str] = []
                if mode == "portfolio":
                    with db.get_conn() as conn:
                        _, sel_ids = analytics._resolve_account_filter(conn, acct_id)
                        if sel_ids:
                            ph = ",".join("?" * len(sel_ids))
                            rows = conn.execute(
                                f"""
                                SELECT symbol, SUM(market_value) AS mv
                                FROM positions
                                WHERE account_id IN ({ph}) AND shares > 0
                                GROUP BY symbol
                                ORDER BY mv DESC
                                LIMIT 5
                                """,
                                sel_ids,
                            ).fetchall()
                            top_syms = [str(r["symbol"]).upper() for r in rows if r["symbol"]]
                elif not sym:
                    raise ValueError("symbol is required")
                self._send_json(
                    market_data.fetch_symbol_news(
                        sym,
                        limit=14,
                        mode=mode,
                        force_refresh=force_refresh,
                        portfolio_symbols=top_syms or None,
                    )
                )
                return

            if path == "/api/reports/income-estimator":
                sym = (q.get("symbol") or "").strip().upper()
                mode = (q.get("mode") or "amount").strip().lower()
                val = parse_float(q.get("value"))
                if val is None:
                    val = 10000.0 if mode != "shares" else 100.0
                self._send_json(market_data.estimate_dividend_income(sym, mode=mode, value=val))
                return

            if path == "/api/reports/volatility":
                self._send_json(market_data.fetch_volatility_indices())
                return

            if path == "/api/market/search":
                q_str = (q.get("q") or "").strip()
                self._send_json({"query": q_str, "items": market_data.search_symbols(q_str, limit=8)})
                return

            if path == "/api/calculator":
                self._send_json(calculator.get_calculator_payload(q.get("account_id")))
                return

            if path == "/api/experimental/performance":
                self._send_json(
                    experimental.get_performance(
                        account_id=q.get("account_id"),
                        range_key=q.get("range") or "1y",
                        benchmark=q.get("benchmark") or "SPY",
                    )
                )
                return

            if path == "/api/experimental/forecast":
                self._send_json(experimental.get_forecast_baseline(q.get("account_id")))
                return

            if path == "/api/experimental/rebalancer":
                self._send_json(experimental.get_rebalancer(q.get("account_id")))
                return

            if path == "/api/experimental/diversification":
                self._send_json(experimental.get_diversification(q.get("account_id")))
                return

            if path == "/api/experimental/dividend-quality":
                self._send_json(experimental.get_dividend_quality(q.get("account_id")))
                return

            if path.startswith("/api/export/"):
                view = path.split("/api/export/", 1)[1].strip("/").lower()
                self._handle_export(view, q)
                return

            if path.startswith("/api/"):
                self._send_json({"error": f"Unknown endpoint {path}"}, status=404)
                return

            self._serve_static(path)
        except KeyError as exc:
            self._send_json({"error": str(exc)}, status=404)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, status=400)
        except Exception as exc:
            self._send_internal_error(exc)

    def _handle_export(self, view: str, q: dict[str, str]) -> None:
        today_s = config.now_eastern().date().isoformat()
        acct = q.get("account_id")
        if view == "positions":
            data = analytics.get_positions(acct, include_closed=False)
            headers = [
                "Symbol", "Name", "Sleeve", "Tax Tag", "Shares", "Price", "Day Chg $", "Day Chg %",
                "Cost Basis", "Avg Cost", "Total Gain $", "Total Gain %",
                "Divs Received", "Recovered %", "Total Return $", "Total Return %", "Value", "Allocation %",
                "Cadence", "Forward Yield %", "YoC %",
            ]
            rows = [
                [
                    p["symbol"], p["name"], p["sleeve"], p["tax_tag"], p["shares"], p["price"], p["day_change"], p["day_change_pct"],
                    p["cost_basis"], p["avg_cost"], p["total_gain"], p["total_gain_pct"],
                    p["dividends_received"], p["capital_recovered_pct"], p["total_return"], p["total_return_pct"], p["market_value"], p["allocation_pct"],
                    p["cadence"], p["forward_yield"], p["yield_on_cost"],
                ]
                for p in data["positions"]
            ]
        elif view == "transactions":
            data = analytics.get_transactions({**q, "page": 1, "page_size": 200})
            # Fetch full set for export
            with db.get_conn() as conn:
                _, sel_ids = analytics._resolve_account_filter(conn, acct)
                ph = ",".join("?" for _ in sel_ids)
                txs = conn.execute(
                    f"""
                    SELECT t.*, a.name AS account_name FROM transactions t
                    JOIN accounts a ON a.id = t.account_id
                    WHERE t.account_id IN ({ph}) ORDER BY t.date DESC
                    """,
                    sel_ids,
                ).fetchall()
            headers = ["Date", "Type", "Symbol", "Strike", "Exp", "Account", "Description", "Amount", "Qty", "Price", "Fee", "Source"]
            rows = [
                [t["date"], t["type"], t["symbol"], t["strike"], t["expiration"], t["account_name"], t["description"], t["amount"], t["quantity"], t["price"], t["fee"], t["source"]]
                for t in txs
            ]
        elif view == "cashflow":
            data = analytics.get_cashflow(
                account_id=acct,
                range_key=q.get("range") or "mtd",
                start_date=q.get("start_date"),
                end_date=q.get("end_date"),
                category=q.get("category") or "all",
            )
            headers = ["Date", "Type", "Symbol", "Account", "Description", "Amount"]
            rows = [
                [t["date"], t["type"], t["symbol"], t["account_name"], t["description"], t["amount"]]
                for t in data["transactions"]
            ]
        elif view == "dividends":
            data = analytics.get_dividends(acct)
            headers = [
                "Symbol", "Cadence", "Tax Tag", "Sleeve", "TTM", "All-Time", "TTM MDIV", "Recovered %",
                "YoC %", "Yield %", "Proj Annual", "Payments (12M)", "Avg Payment", "Last Payment", "Ex-Date", "Pay Date",
            ]
            rows = [
                [
                    r["symbol"], r["cadence"], r["tax_tag"], r["sleeve"], r["ttm"], r["all_time"], r["mdiv_ttm"],
                    r["capital_recovered_pct"], r["yoc"], r["yield"], r["proj_annual"], r["payments_12m"],
                    r["avg_payment"], r["last_payment"], r["ex_date"], r["pay_date"],
                ]
                for r in data["by_symbol"]
            ]
        elif view == "ledger":
            data = analytics.get_ledger(q)
            headers = ["Month", "Date", "Account", "Type", "Symbol", "Description", "Amount", "Qty", "Price"]
            rows = []
            for m in data["months"]:
                for e in m["entries"]:
                    rows.append([m["month_label"], e["date"], e["account_name"], e["type"], e["symbol"], e["description"], e["amount"], e["quantity"], e["price"]])
        else:
            self._send_json({"error": f"Unknown export view: {view}"}, status=404)
            return

        csv_bytes = _build_csv_response(headers, rows)
        self._send_bytes(
            csv_bytes,
            "text/csv; charset=utf-8",
            status=200,
            extra_headers={
                "Content-Disposition": f'attachment; filename="yield_engine_{view}_{today_s}.csv"',
                "Cache-Control": "no-store",
            },
        )

    def do_POST(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        try:
            if path.startswith("/api/") and not self._check_csrf():
                return
            body = self._read_json_body()
            is_https = self._is_https_request()

            if path == "/api/auth/status":
                self._send_json(self._auth_status_payload(self._session_token()))
                return

            if path == "/api/auth/setup":
                username = str(body.get("username") or "")
                password = str(body.get("password") or "")
                display_name = str(body.get("display_name") or "")
                avatar_data = str(body.get("avatar_data") or "")
                setup_token = str(body.get("setup_token") or "")
                created = auth.setup_auth(
                    username,
                    password,
                    display_name=display_name,
                    avatar_data=avatar_data,
                    setup_token=setup_token,
                    client_ip=self._client_ip(),
                )
                tok, max_age = auth.create_session(
                    created["username"],
                    remember=True,
                    user_agent=self.headers.get("User-Agent", ""),
                    user_id=created["id"],
                )
                db.log_sync_event("auth", "info", f"Enabled local access lock for primary admin '{created['username']}'")
                self._send_json(
                    {"ok": True, "auth": self._auth_status_payload(tok)},
                    extra_headers={"Set-Cookie": auth.build_session_cookie(tok, max_age, is_https=is_https)},
                )
                return

            if path == "/api/auth/login":
                username = str(body.get("username") or "")
                password = str(body.get("password") or "")
                remember = bool(body.get("remember", True))
                matched_user = auth.authenticate(username, password, self._client_ip())
                if not matched_user:
                    self._send_json({"error": "Invalid username or password."}, status=401)
                    return
                tok, max_age = auth.create_session(
                    matched_user["username"],
                    remember=remember,
                    user_agent=self.headers.get("User-Agent", ""),
                    user_id=matched_user["id"],
                )
                self._send_json(
                    {"ok": True, "auth": self._auth_status_payload(tok)},
                    extra_headers={"Set-Cookie": auth.build_session_cookie(tok, max_age, is_https=is_https)},
                )
                return

            if path == "/api/auth/logout":
                auth.revoke_session(self._session_token())
                self._send_json(
                    {"ok": True},
                    extra_headers={"Set-Cookie": auth.build_clear_cookie(is_https=is_https)},
                )
                return

            sess = self._require_auth()
            if sess is None:
                return

            if path == "/api/auth/change-password":
                if sess.get("user_id") is None:
                    raise ValueError("Access lock is not currently enabled.")
                current_pw = str(body.get("current_password") or "")
                new_pw = body.get("new_password")
                new_user = body.get("new_username")
                updated_user = auth.change_credentials(
                    user_id=int(sess["user_id"]),
                    current_password=current_pw,
                    new_password=str(new_pw) if new_pw is not None else None,
                    new_username=str(new_user) if new_user is not None else None,
                )
                tok, max_age = auth.create_session(
                    updated_user["username"],
                    remember=True,
                    user_agent=self.headers.get("User-Agent", ""),
                    user_id=updated_user["id"],
                )
                db.log_sync_event("auth", "info", f"Updated access credentials for user '{updated_user['username']}'")
                self._send_json(
                    {"ok": True, "auth": self._auth_status_payload(tok)},
                    extra_headers={"Set-Cookie": auth.build_session_cookie(tok, max_age, is_https=is_https)},
                )
                return

            if path == "/api/auth/revoke-sessions":
                cur_tok = self._session_token()
                include_current = bool(body.get("include_current", False))
                all_users = bool(body.get("all_users", False)) and sess.get("role") == "admin"
                target_uid = None if all_users else sess.get("user_id")
                revoked = auth.revoke_all_sessions(
                    except_token=None if include_current else cur_tok,
                    user_id=target_uid,
                )
                extra = {"Set-Cookie": auth.build_clear_cookie(is_https=is_https)} if include_current else None
                self._send_json(
                    {
                        "ok": True,
                        "revoked": revoked,
                        "auth": self._auth_status_payload(None if include_current else cur_tok),
                    },
                    extra_headers=extra,
                )
                return

            admin_sess = self._require_admin()
            if admin_sess is None:
                return

            if path == "/api/auth/disable":
                if admin_sess.get("user_id") is None:
                    raise ValueError("Access lock is not currently enabled.")
                current_pw = str(body.get("current_password") or "")
                auth.disable_auth(int(admin_sess["user_id"]), current_pw)
                db.log_sync_event("auth", "info", "Disabled local username/password access lock")
                self._send_json(
                    {"ok": True, "auth": self._auth_status_payload(None)},
                    extra_headers={"Set-Cookie": auth.build_clear_cookie(is_https=is_https)},
                )
                return

            if path == "/api/users":
                created = auth.create_user(
                    username=str(body.get("username") or ""),
                    password=str(body.get("password") or ""),
                    role=str(body.get("role") or "readonly"),
                    display_name=str(body.get("display_name") or ""),
                    avatar_data=str(body.get("avatar_data") or ""),
                )
                db.log_sync_event("auth", "info", f"Created {created['role']} user '{created['username']}'")
                self._send_json(
                    {"ok": True, "user": created, "users": auth.list_users()},
                    status=201,
                )
                return

            if path == "/api/backups":
                meta = backups.create_backup(reason="manual")
                self._send_json(
                    {
                        "ok": True,
                        "backup": meta,
                        "backups": backups.list_backups(),
                        "settings": backups.get_backup_settings(),
                    },
                    status=201,
                )
                return

            if path.startswith("/api/backups/") and path.endswith("/restore"):
                raw_fn = path[len("/api/backups/") : -len("/restore")].strip("/")
                fn = urllib.parse.unquote(raw_fn)
                res = backups.restore_backup(fn)
                auth_status = self._auth_status_payload(None)
                extra_headers = (
                    {"Set-Cookie": auth.build_clear_cookie(is_https=is_https)}
                    if (auth.is_auth_enabled() or auth.is_remote_setup_required())
                    else None
                )
                self._send_json(
                    {
                        **res,
                        "auth": auth_status,
                        "backups": backups.list_backups(),
                        "settings": backups.get_backup_settings(),
                    },
                    extra_headers=extra_headers,
                )
                return

            if path == "/api/transactions":
                self._handle_create_transaction(body)
                return

            if path == "/api/connections/simplefin/claim":
                token = str(body.get("setup_token") or "")
                try:
                    res = simplefin.claim_setup_token(token)
                except RuntimeError as exc:
                    self._send_json({"error": str(exc)}, status=502)
                    return
                if body.get("auto_sync", True):
                    res["sync"] = scheduler.run_sync(mode="all")
                self._send_json(res)
                return

            if path == "/api/sync":
                mode = str(body.get("mode") or "all")
                if mode not in ("all", "quotes", "simplefin"):
                    raise ValueError("Invalid sync mode.")
                discover_all = bool(body.get("discover_all", False))
                res = scheduler.run_sync(mode=mode, discover_all=discover_all)
                sync_status = res.get("status")
                if sync_status == "busy":
                    self._send_json(
                        {**res, "error": res.get("message") or "A sync is already running."},
                        status=409,
                    )
                elif sync_status == "error":
                    self._send_json(
                        {**res, "error": res.get("message") or "Sync failed."},
                        status=502,
                    )
                else:
                    self._send_json(res)
                return

            if path == "/api/import/csv":
                csv_text = str(body.get("csv_text") or "")
                filename = str(body.get("filename") or "upload.csv")
                account_id = body.get("account_id")
                mode = str(body.get("mode") or "auto")
                recompute = bool(body.get("recompute_basis", True))
                dry_run = bool(body.get("dry_run", False))
                res = csv_importer.import_csv_text(
                    csv_text=csv_text,
                    account_id=account_id,
                    filename=filename,
                    mode=mode,
                    recompute_basis=recompute,
                    dry_run=dry_run,
                )
                self._send_json(res)
                return

            if path == "/api/positions/recompute-basis":
                acct_id = str(body.get("account_id") or "").strip()
                if not acct_id:
                    with db.get_conn() as conn:
                        row = conn.execute(
                            "SELECT id FROM accounts WHERE is_active = 1 ORDER BY name ASC LIMIT 1"
                        ).fetchone()
                    acct_id = str(row["id"]) if row else config.DEFAULT_ACCOUNT_ID
                force = bool(body.get("force", False))
                stats = csv_importer.recompute_cost_basis_from_transactions(acct_id, force=force)
                self._send_json({"ok": True, "stats": stats})
                return

            if path == "/api/snapshots":
                res = analytics.upsert_snapshot(
                    account_id=body.get("account_id"),
                    date_str=str(body.get("date") or ""),
                    gross_value=parse_float(body.get("gross_value")),
                    net_equity=parse_float(body.get("net_equity")),
                    margin_used=parse_float(body.get("margin_used")),
                    available_cash=parse_float(body.get("available_cash"), 0.0) or 0.0,
                    source="manual",
                )
                self._send_json(res, status=201)
                return

            if path == "/api/snapshots/backfill":
                res = analytics.backfill_historical_snapshots(
                    account_id=body.get("account_id"),
                    months=int(body.get("months") or 24),
                    fetch_prices=bool(body.get("fetch_prices", True)),
                )
                self._send_json(res)
                return

            if path == "/api/calculator/watchlist/refresh":
                raw_syms = body.get("symbols")
                syms = [str(s) for s in raw_syms] if isinstance(raw_syms, list) else None
                res = calculator.refresh_watchlist_metrics(
                    symbols=syms,
                    account_id=body.get("account_id"),
                )
                self._send_json(res)
                return

            if path == "/api/calculator/reset":
                calculator.reset_calculator_config()
                self._send_json({"ok": True, **calculator.get_calculator_payload(body.get("account_id"))})
                return

            if path == "/api/experimental/refresh-meta":
                self._send_json(experimental.refresh_benchmark_cache())
                return

            if path == "/api/connections/market-providers/test":
                if not self._require_admin():
                    return
                prov = str(body.get("provider") or "").strip().lower()
                raw_key = body.get("api_key")
                res = market_data.test_api_provider_key(
                    prov,
                    key_override=str(raw_key) if raw_key is not None else None,
                )
                self._send_json(res)
                return

            self._send_json({"error": f"Unknown endpoint {path}"}, status=404)
        except KeyError as exc:
            self._send_json({"error": str(exc)}, status=404)
        except auth.RateLimitError as exc:
            self._send_json(
                {"error": str(exc)},
                status=429,
                extra_headers={"Retry-After": str(exc.retry_after)},
            )
        except PermissionError as exc:
            self._send_json({"error": str(exc)}, status=403)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, status=400)
        except Exception as exc:
            self._send_internal_error(exc)

    def _handle_create_transaction(self, body: dict[str, Any]) -> None:
        date_str = str(body.get("date") or config.now_eastern().date().isoformat())[:10]
        tx_type = str(body.get("type") or "Contribution").strip()
        symbol = normalize_symbol(str(body.get("symbol") or ""))
        desc = str(body.get("description") or f"Manual {tx_type}").strip()
        raw_amt = parse_float(body.get("amount"))
        if raw_amt is None:
            raise ValueError("Amount is required.")
        qty = parse_float(body.get("quantity"))
        price = parse_float(body.get("price"))
        fee = parse_float(body.get("fee"), 0.0) or 0.0
        strike = parse_float(body.get("strike"))
        expiration = body.get("expiration") or None

        if tx_type in ("Stock Purchase", "Dividend Reinvestment", "Withdrawal", "Margin Interest", "Fee", "Tax", "Debit Card"):
            signed_amt = -abs(raw_amt)
        elif tx_type in ("Dividend", "Capital Gain Distribution", "Contribution", "Stock Sale", "Interest"):
            signed_amt = abs(raw_amt)
        else:
            signed_amt = raw_amt

        with db._DB_LOCK, db.get_conn() as conn:
            account_id = body.get("account_id")
            if not account_id:
                row = conn.execute("SELECT id FROM accounts WHERE is_active = 1 LIMIT 1").fetchone()
                if not row:
                    raise ValueError("No active account found.")
                account_id = str(row["id"])

            tx_id = str(uuid.uuid4())
            now_iso = config.utc_iso()
            fp = compute_fingerprint(account_id, date_str, tx_type, symbol, signed_amt, qty, f"{desc}:{tx_id}", occurrence=0)
            conn.execute(
                """
                INSERT INTO transactions(
                    id, external_id, fingerprint, account_id, date, type, symbol,
                    strike, expiration, description, amount, quantity, price, fee,
                    source, is_manual, created_at
                ) VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 1, ?)
                """,
                (
                    tx_id,
                    fp,
                    account_id,
                    date_str,
                    tx_type,
                    symbol,
                    strike,
                    expiration,
                    desc,
                    round(signed_amt, 4),
                    qty,
                    price,
                    fee,
                    now_iso,
                ),
            )
        self._send_json({"ok": True, "id": tx_id}, status=201)

    def do_PUT(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        try:
            if path.startswith("/api/") and not self._check_csrf():
                return
            sess = self._require_auth()
            if sess is None:
                return
            body = self._read_json_body()

            if path == "/api/auth/profile":
                if sess.get("user_id") is None:
                    raise ValueError("Access lock is not currently enabled.")
                auth.update_own_profile(
                    user_id=int(sess["user_id"]),
                    display_name=str(body["display_name"]) if "display_name" in body and body["display_name"] is not None else None,
                    avatar_data=str(body["avatar_data"]) if "avatar_data" in body and body["avatar_data"] is not None else ("" if "avatar_data" in body else None),
                )
                self._send_json({"ok": True, "auth": self._auth_status_payload(self._session_token())})
                return

            if not self._require_admin():
                return

            if path.startswith("/api/users/"):
                raw_uid = urllib.parse.unquote(path.split("/api/users/", 1)[1]).strip("/")
                try:
                    uid = int(raw_uid)
                except ValueError as exc:
                    raise ValueError("Invalid user ID.") from exc
                updated = auth.update_user(
                    uid,
                    username=str(body["username"]) if "username" in body and body["username"] is not None else None,
                    display_name=str(body["display_name"]) if "display_name" in body and body["display_name"] is not None else None,
                    role=str(body["role"]) if "role" in body and body["role"] is not None else None,
                    password=str(body["password"]) if "password" in body and body["password"] is not None else None,
                    avatar_data=str(body["avatar_data"]) if "avatar_data" in body and body["avatar_data"] is not None else ("" if "avatar_data" in body else None),
                )
                db.log_sync_event("auth", "info", f"Updated user '{updated['username']}' ({updated['role']})")
                self._send_json({
                    "ok": True,
                    "user": updated,
                    "users": auth.list_users(),
                    "auth": self._auth_status_payload(self._session_token()),
                })
                return

            if path.startswith("/api/positions/") and path.endswith("/cost-basis"):
                raw_sym = path[len("/api/positions/") : -len("/cost-basis")].strip("/")
                sym = normalize_symbol(urllib.parse.unquote(raw_sym))
                if not sym:
                    raise ValueError("Invalid symbol.")

                cost_basis = parse_float(body.get("cost_basis"))
                avg_cost = parse_float(body.get("avg_cost"))
                realized_gain = parse_float(body.get("realized_gain"))
                clear = bool(body.get("clear", False))

                with db._DB_LOCK, db.get_conn() as conn:
                    account_id = body.get("account_id")
                    if not account_id or account_id == "all":
                        row = conn.execute(
                            "SELECT id, account_id, shares FROM positions WHERE symbol = ? ORDER BY shares DESC LIMIT 1",
                            (sym,),
                        ).fetchone()
                    else:
                        row = conn.execute(
                            "SELECT id, account_id, shares FROM positions WHERE account_id = ? AND symbol = ?",
                            (account_id, sym),
                        ).fetchone()
                    if not row:
                        raise KeyError(f"Position {sym} not found.")

                    shares = float(row["shares"] or 0.0)
                    now_iso = config.utc_iso()
                    if clear:
                        conn.execute(
                            "UPDATE positions SET cost_basis = NULL, avg_cost = NULL, cost_basis_source = NULL, updated_at = ? WHERE id = ?",
                            (now_iso, row["id"]),
                        )
                    else:
                        if cost_basis is not None and (avg_cost is None) and shares > 0:
                            avg_cost = round(cost_basis / shares, 6)
                        elif avg_cost is not None and (cost_basis is None) and shares > 0:
                            cost_basis = round(avg_cost * shares, 4)

                        updates = [
                            "cost_basis = ?",
                            "avg_cost = ?",
                            "cost_basis_source = 'manual'",
                            "updated_at = ?",
                        ]
                        params: list[Any] = [cost_basis, avg_cost, now_iso]
                        if realized_gain is not None:
                            updates.append("realized_gain = ?")
                            params.append(realized_gain)
                        params.append(row["id"])
                        conn.execute(f"UPDATE positions SET {', '.join(updates)} WHERE id = ?", params)

                self._send_json({"ok": True, "symbol": sym})
                return

            if path.startswith("/api/positions/") and path.endswith("/drip"):
                raw_sym = path[len("/api/positions/") : -len("/drip")].strip("/")
                sym = normalize_symbol(urllib.parse.unquote(raw_sym))
                mode = str(body.get("drip_mode") or "auto").lower()
                if mode not in ("auto", "on", "off"):
                    raise ValueError("drip_mode must be auto, on, or off.")
                with db._DB_LOCK, db.get_conn() as conn:
                    account_id = body.get("account_id")
                    if account_id and account_id != "all":
                        cur = conn.execute(
                            "UPDATE positions SET drip_mode = ? WHERE account_id = ? AND symbol = ?",
                            (mode, account_id, sym),
                        )
                    else:
                        cur = conn.execute(
                            "UPDATE positions SET drip_mode = ? WHERE symbol = ?",
                            (mode, sym),
                        )
                    if cur.rowcount == 0:
                        raise KeyError(f"Position {sym} not found.")
                self._send_json({"ok": True, "symbol": sym, "drip_mode": mode})
                return

            if path.startswith("/api/positions/") and path.endswith("/meta"):
                raw_sym = path[len("/api/positions/") : -len("/meta")].strip("/")
                sym = normalize_symbol(urllib.parse.unquote(raw_sym))
                if not sym:
                    raise ValueError("Invalid symbol.")
                updates: list[str] = []
                params_m: list[Any] = []
                if "sleeve" in body:
                    raw_sl = body.get("sleeve")
                    if raw_sl in (None, "", "auto"):
                        updates.append("sleeve = NULL")
                    elif str(raw_sl) in analytics.SLEEVE_OPTIONS:
                        updates.append("sleeve = ?")
                        params_m.append(str(raw_sl))
                    else:
                        raise ValueError("Invalid sleeve selection.")
                if "tax_tag" in body:
                    raw_tt = body.get("tax_tag")
                    if raw_tt in (None, "", "auto"):
                        updates.append("tax_tag = NULL")
                    elif str(raw_tt) in analytics.TAX_TAG_OPTIONS:
                        updates.append("tax_tag = ?")
                        params_m.append(str(raw_tt))
                    else:
                        raise ValueError("Invalid tax_tag selection.")
                if not updates:
                    raise ValueError("Nothing to update.")
                with db._DB_LOCK, db.get_conn() as conn:
                    account_id = body.get("account_id")
                    if account_id and account_id != "all":
                        cur = conn.execute(
                            f"UPDATE positions SET {', '.join(updates)} WHERE account_id = ? AND symbol = ?",
                            [*params_m, account_id, sym],
                        )
                    else:
                        cur = conn.execute(
                            f"UPDATE positions SET {', '.join(updates)} WHERE symbol = ?",
                            [*params_m, sym],
                        )
                    if cur.rowcount == 0:
                        raise KeyError(f"Position {sym} not found.")
                self._send_json({"ok": True, "symbol": sym})
                return

            if path == "/api/settings":
                allowed_pct = ("margin_rate_annual", "tax_rate_ordinary", "tax_rate_qualified", "tax_rate_roc", "tax_rate_treasury")
                updated: dict[str, str] = {}
                for k in allowed_pct:
                    if k not in body:
                        continue
                    val = body.get(k)
                    if k == "margin_rate_annual" and (val is None or str(val).strip() == ""):
                        db.set_setting(k, "")
                        updated[k] = ""
                        continue
                    parsed = parse_float(val)
                    if parsed is None or parsed < 0 or parsed > 60:
                        raise ValueError(f"Invalid value for {k} (must be between 0 and 60).")
                    s_val = str(round(parsed, 2))
                    db.set_setting(k, s_val)
                    updated[k] = s_val
                if "dividend_projection_mode" in body:
                    pm = str(body.get("dividend_projection_mode") or "latest").strip().lower()
                    if pm not in analytics.PROJECTION_MODES:
                        raise ValueError("dividend_projection_mode must be latest, recent3, or ttm_capped.")
                    db.set_setting("dividend_projection_mode", pm)
                    updated["dividend_projection_mode"] = pm
                if "portfolio_name" in body:
                    pname = str(body.get("portfolio_name") or "").strip()[:48]
                    db.set_setting("portfolio_name", pname)
                    updated["portfolio_name"] = pname
                self._send_json({"ok": True, "updated": updated})
                return

            if path == "/api/reports/layout":
                self._send_json({"ok": True, "layout": analytics.save_reports_layout(body)})
                return

            if path.startswith("/api/transactions/") and path.endswith("/tags"):
                tx_id = urllib.parse.unquote(path[len("/api/transactions/") : -len("/tags")]).strip("/")
                tags = body.get("tags")
                if not isinstance(tags, list):
                    raise ValueError("tags must be a list of strings.")
                clean_tags = [str(t).strip() for t in tags if str(t).strip()][:12]
                with db._DB_LOCK, db.get_conn() as conn:
                    cur = conn.execute(
                        "UPDATE transactions SET tags = ? WHERE id = ?",
                        (json.dumps(clean_tags), tx_id),
                    )
                    if cur.rowcount == 0:
                        raise KeyError("Transaction not found.")
                self._send_json({"ok": True, "id": tx_id, "tags": clean_tags})
                return

            if path == "/api/connections/schedule":
                enabled = bool(body.get("enabled", True))
                weekdays_only = bool(body.get("weekdays_only", True))
                times = config.parse_schedule_times(body.get("times_et"))
                db.set_setting("schedule_enabled", "true" if enabled else "false")
                db.set_setting("schedule_weekdays_only", "true" if weekdays_only else "false")
                db.set_setting("schedule_times", json.dumps(times))
                if "quote_refresh_interval_min" in body:
                    try:
                        q_interval = int(body.get("quote_refresh_interval_min"))
                    except (TypeError, ValueError) as exc:
                        raise ValueError("Invalid quote_refresh_interval_min (must be 0, 5, 15, 30, or 60).") from exc
                    if q_interval not in (0, 5, 15, 30, 60):
                        raise ValueError("quote_refresh_interval_min must be 0, 5, 15, 30, or 60.")
                    db.set_setting("quote_refresh_interval_min", str(q_interval))
                else:
                    try:
                        q_interval = int(db.get_setting("quote_refresh_interval_min", "15") or "15")
                    except ValueError:
                        q_interval = 15
                quote_note = (
                    f"Live quotes: every {q_interval}m (4 AM–8 PM ET)"
                    if q_interval > 0
                    else "Live quotes: off"
                )
                base_msg = (
                    f"Updated sync schedule: {', '.join(times)} ET ({'Mon-Fri' if weekdays_only else 'Daily'})"
                    if enabled
                    else "Paused automatic sync schedule"
                )
                db.log_sync_event(
                    "schedule",
                    "info",
                    f"{base_msg} · {quote_note}",
                )
                self._send_json({"ok": True, "connections": analytics.get_connections()})
                return

            if path == "/api/connections/market-providers":
                t_key = body["tiingo_api_key"] if "tiingo_api_key" in body else None
                f_key = body["finnhub_api_key"] if "finnhub_api_key" in body else None
                status = market_data.save_api_provider_keys(
                    tiingo_key=str(t_key) if t_key is not None else None,
                    finnhub_key=str(f_key) if f_key is not None else None,
                )
                changed: list[str] = []
                if "tiingo_api_key" in body:
                    changed.append("Tiingo " + ("saved" if status["tiingo"]["connected"] else "cleared"))
                if "finnhub_api_key" in body:
                    changed.append("Finnhub " + ("saved" if status["finnhub"]["connected"] else "cleared"))
                if changed:
                    db.log_sync_event("market_data", "info", f"Updated API keys: {', '.join(changed)}")
                self._send_json({"ok": True, "market_providers": status})
                return

            if path == "/api/backups/settings":
                res = backups.update_backup_settings(
                    enabled=body.get("enabled"),
                    retain_count=body.get("retain_count"),
                )
                self._send_json({"ok": True, **res})
                return

            if path == "/api/connections/accounts":
                selected = body.get("selected_accounts")
                if not isinstance(selected, list):
                    raise ValueError("selected_accounts must be a list.")
                db.set_setting("simplefin_selected_accounts", json.dumps([str(s) for s in selected]))
                self._send_json({"ok": True})
                return

            if path == "/api/calculator/config":
                calculator.save_calculator_config(body)
                self._send_json({"ok": True, **calculator.get_calculator_payload(body.get("account_id"))})
                return

            if path == "/api/experimental/goals":
                self._send_json(experimental.save_goals(body))
                return

            if path == "/api/experimental/rebalancer":
                self._send_json(experimental.save_rebalance_targets(body))
                return

            self._send_json({"error": f"Unknown endpoint {path}"}, status=404)
        except KeyError as exc:
            self._send_json({"error": str(exc)}, status=404)
        except PermissionError as exc:
            self._send_json({"error": str(exc)}, status=403)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, status=400)
        except Exception as exc:
            self._send_internal_error(exc)

    def do_DELETE(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        try:
            if path.startswith("/api/") and not self._check_csrf():
                return
            admin_sess = self._require_admin() if path.startswith("/api/") else None
            if path.startswith("/api/") and admin_sess is None:
                return
            if path.startswith("/api/users/"):
                raw_uid = urllib.parse.unquote(path.split("/api/users/", 1)[1]).strip("/")
                try:
                    uid = int(raw_uid)
                except ValueError as exc:
                    raise ValueError("Invalid user ID.") from exc
                deleted = auth.delete_user(uid, acting_user_id=admin_sess.get("user_id") if admin_sess else None)
                db.log_sync_event("auth", "info", f"Deleted user '{deleted['username']}'")
                self._send_json({"ok": True, "users": auth.list_users()})
                return
            if path == "/api/connections/simplefin":
                db.set_setting("simplefin_access_url", None)
                db.set_setting("simplefin_available_accounts", "[]")
                db.log_sync_event("simplefin", "info", "Disconnected SimpleFIN Bridge credentials")
                self._send_json({"ok": True})
                return

            if path.startswith("/api/snapshots/"):
                date_s = urllib.parse.unquote(path.split("/api/snapshots/", 1)[1]).strip("/")
                q = self._query_params()
                res = analytics.delete_snapshot(q.get("account_id"), date_s)
                self._send_json(res)
                return

            if path.startswith("/api/backups/"):
                fn = urllib.parse.unquote(path.split("/api/backups/", 1)[1]).strip("/")
                backups.delete_backup(fn)
                self._send_json({
                    "ok": True,
                    "backups": backups.list_backups(),
                    "settings": backups.get_backup_settings(),
                })
                return

            if path.startswith("/api/transactions/"):
                tx_id = urllib.parse.unquote(path.split("/api/transactions/", 1)[1]).strip("/")
                with db._DB_LOCK, db.get_conn() as conn:
                    cur = conn.execute("DELETE FROM transactions WHERE id = ?", (tx_id,))
                    if cur.rowcount == 0:
                        raise KeyError("Transaction not found.")
                self._send_json({"ok": True})
                return

            self._send_json({"error": f"Unknown endpoint {path}"}, status=404)
        except KeyError as exc:
            self._send_json({"error": str(exc)}, status=404)
        except PermissionError as exc:
            self._send_json({"error": str(exc)}, status=403)
        except ValueError as exc:
            self._send_json({"error": str(exc)}, status=400)
        except Exception as exc:
            self._send_internal_error(exc)


def _check_data_dir_writable() -> None:
    """Fail fast with clear chown/user guidance if DATA_DIR or DB file is not writable."""
    data_dir = config.DATA_DIR
    uid_info = ""
    chown_hint = "chown -R 1000:1000 ./data"
    if hasattr(os, "getuid") and hasattr(os, "getgid"):
        uid, gid = os.getuid(), os.getgid()
        uid_info = f" (running as UID:GID {uid}:{gid})"
        chown_hint = f"chown -R {uid}:{gid} {data_dir}"
    try:
        data_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        msg = (
            f"[Startup] Cannot create data directory '{data_dir}'{uid_info}: {exc}. "
            f"Fix permissions (e.g. '{chown_hint}') or set matching Docker 'user:' (e.g. \"99:100\" on Unraid)."
        )
        print(msg, file=sys.stderr, flush=True)
        raise PermissionError(msg) from exc

    if not os.access(data_dir, os.W_OK | os.X_OK):
        msg = (
            f"[Startup] Data directory '{data_dir}' is not writable{uid_info}. "
            f"Fix permissions (e.g. '{chown_hint}') or set matching Docker 'user:' (e.g. \"99:100\" on Unraid)."
        )
        print(msg, file=sys.stderr, flush=True)
        raise PermissionError(msg)

    if config.DB_PATH.exists() and not os.access(config.DB_PATH, os.W_OK):
        msg = (
            f"[Startup] Database file '{config.DB_PATH}' is not writable{uid_info}. "
            f"Fix permissions (e.g. '{chown_hint}') or set matching Docker 'user:' (e.g. \"99:100\" on Unraid)."
        )
        print(msg, file=sys.stderr, flush=True)
        raise PermissionError(msg)


def bootstrap() -> None:
    """Initialize SQLite schema and seed from Sure snapshot if empty."""
    _check_data_dir_writable()
    if config.TRUST_PROXY == "auto" and not config.TRUSTED_PROXY_NETWORKS:
        print(
            "[Config] TRUST_PROXY=auto now trusts loopback only. "
            "Set TRUSTED_PROXIES=<proxy-ip-or-cidr> if running behind a reverse proxy.",
            flush=True,
        )
    db.init_db()
    auth.migrate_legacy_auth_if_needed()
    auth.bootstrap_auth_from_env()
    db.seed_from_sure_if_empty()
    try:
        backups.ensure_daily_backup()
    except Exception as exc:
        print(f"[Backup] Startup auto-backup warning: {exc}", flush=True)


def main() -> None:
    if "--reset-auth" in sys.argv:
        db.init_db()
        auth.reset_auth()
        print("Yield Engine access lock has been reset (disabled).", flush=True)
        return
    bootstrap()
    scheduler.start_scheduler()
    server = ThreadingHTTPServer((config.HOST, config.PORT), DashboardHandler)
    scheme = "http"
    if config.TLS_CERT_FILE or config.TLS_KEY_FILE:
        if not (config.TLS_CERT_FILE and config.TLS_KEY_FILE):
            raise RuntimeError("Both TLS_CERT_FILE and TLS_KEY_FILE must be set to enable direct HTTPS.")
        cert_p = Path(config.TLS_CERT_FILE)
        key_p = Path(config.TLS_KEY_FILE)
        if not cert_p.is_file() or not key_p.is_file():
            raise FileNotFoundError(f"TLS certificate/key file not found: {cert_p}, {key_p}")
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=str(cert_p), keyfile=str(key_p))
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        scheme = "https"
    print(
        f"Yield Engine listening at {scheme}://{config.HOST}:{config.PORT}",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Yield Engine server...", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
