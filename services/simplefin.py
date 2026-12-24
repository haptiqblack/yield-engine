"""SimpleFIN Bridge client for read-only Robinhood account & holdings sync."""

from __future__ import annotations

import base64
import ipaddress
import json
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any

import config
import db
from services.parser import (
    compute_fingerprint,
    normalize_symbol,
    parse_float,
    parse_transaction_record,
)


def get_effective_access_url() -> tuple[str, bool]:
    """Return (access_url, managed_by_env), preferring SIMPLEFIN_ACCESS_URL env override."""
    env_url = (config.SIMPLEFIN_ACCESS_URL or "").strip()
    if env_url:
        return env_url, True
    return ((db.get_setting("simplefin_access_url") or "").strip(), False)


def mask_access_url(url: str | None) -> str:
    """Mask Basic Auth credentials inside a SimpleFIN Access URL for UI display."""
    if not url:
        return ""
    try:
        parsed = urllib.parse.urlparse(url)
        host = parsed.hostname or ""
        if parsed.port:
            host = f"{host}:{parsed.port}"
        auth = "***:***@" if (parsed.username or parsed.password) else ""
        return f"{parsed.scheme}://{auth}{host}{parsed.path}"
    except Exception:
        return "***"


def _host_is_allowed(hostname: str) -> bool:
    """Check hostname against SIMPLEFIN_ALLOWED_HOSTS patterns."""
    host = (hostname or "").strip().lower().rstrip(".")
    if not host:
        return False
    for pattern in config.SIMPLEFIN_ALLOWED_HOSTS:
        pat = pattern.strip().lower().rstrip(".")
        if not pat:
            continue
        if pat.startswith("."):
            suffix = pat[1:]
            if host == suffix or host.endswith(pat):
                return True
        elif host == pat:
            return True
    return False


def _validate_public_dns(hostname: str, port: int) -> None:
    """Resolve hostname and ensure every returned address is globally routable."""
    host = (hostname or "").strip().rstrip(".")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise ValueError(f"SimpleFIN host '{host}' must be a hostname, not an IP address literal.")

    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise RuntimeError(f"DNS lookup failed for SimpleFIN host '{host}': {exc}") from exc
    if not infos:
        raise RuntimeError(f"No DNS records found for SimpleFIN host '{host}'.")

    for info in infos:
        sockaddr = info[4]
        raw_ip = sockaddr[0]
        try:
            ip = ipaddress.ip_address(raw_ip)
        except ValueError as exc:
            raise ValueError(f"Invalid IP address resolved for SimpleFIN host '{host}': {raw_ip}") from exc
        if not ip.is_global or ip.is_multicast:
            raise ValueError(
                f"SimpleFIN host '{host}' resolved to a disallowed non-public IP address ({raw_ip})."
            )


def validate_simplefin_url(
    url: str,
    *,
    label: str = "SimpleFIN URL",
    check_dns: bool = True,
) -> urllib.parse.ParseResult:
    """Validate that a SimpleFIN URL uses HTTPS, an allowlisted host, and public DNS."""
    clean = (url or "").strip()
    parsed = urllib.parse.urlparse(clean)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError(f"{label} must use https:// with a valid hostname.")
    if not _host_is_allowed(parsed.hostname):
        raise ValueError(
            f"{label} host '{parsed.hostname}' is not in SIMPLEFIN_ALLOWED_HOSTS."
        )
    if check_dns:
        _validate_public_dns(parsed.hostname, parsed.port or 443)
    return parsed


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse HTTP redirects during one-time SimpleFIN claim token exchange."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            "Redirects are not allowed for SimpleFIN claim requests.",
            headers,
            fp,
        )


class _SafeSimplefinRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Allow up to 2 redirects only to validated HTTPS allowlisted SimpleFIN hosts."""

    max_redirections = 2

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        validate_simplefin_url(resolved, label="SimpleFIN redirect URL", check_dns=True)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


def decode_setup_token(setup_token: str) -> str:
    """Base64-decode a SimpleFIN Setup Token into its claim URL."""
    token = "".join(setup_token.strip().split())
    if not token:
        raise ValueError("Setup token cannot be empty.")
    # Pad base64 if needed
    padded = token + "=" * ((4 - len(token) % 4) % 4)
    try:
        decoded_bytes = base64.b64decode(padded, validate=False)
        claim_url = decoded_bytes.decode("utf-8").strip()
    except Exception as exc:
        raise ValueError(f"Invalid Base64 SimpleFIN setup token: {exc}") from exc

    validate_simplefin_url(claim_url, label="Decoded SimpleFIN claim URL", check_dns=False)
    return claim_url


def claim_setup_token(setup_token: str) -> dict[str, Any]:
    """Exchange a one-time SimpleFIN Setup Token for a persistent Access URL."""
    claim_url = decode_setup_token(setup_token)
    validate_simplefin_url(claim_url, label="SimpleFIN claim URL", check_dns=True)
    req = urllib.request.Request(
        claim_url,
        data=b"",
        method="POST",
        headers={
            "User-Agent": "YieldEngine/1.0",
            "Content-Length": "0",
        },
    )
    opener = urllib.request.build_opener(_NoRedirectHandler)
    try:
        with opener.open(req, timeout=20) as resp:
            body = resp.read().decode("utf-8").strip()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="ignore")[:300]
        if exc.code == 403:
            raise ValueError(
                "SimpleFIN claim token expired or already claimed (HTTP 403). Please generate a fresh Setup Token."
            ) from exc
        if 300 <= exc.code < 400:
            raise ValueError("SimpleFIN claim endpoint returned a disallowed redirect.") from exc
        raise RuntimeError(f"SimpleFIN claim failed (HTTP {exc.code}): {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Network error contacting SimpleFIN: {exc.reason}") from exc

    validate_simplefin_url(body, label="SimpleFIN Access URL", check_dns=True)

    db.set_setting("simplefin_access_url", body)
    db.log_sync_event(
        "simplefin_claim",
        "success",
        "Claimed SimpleFIN Bridge read-only Access URL",
        {"masked_url": mask_access_url(body)},
    )
    return {"ok": True, "masked_url": mask_access_url(body)}


def fetch_simplefin_accounts(
    access_url: str,
    start_date_unix: int | None = None,
    include_pending: bool = True,
    account_ids: list[str] | None = None,
    timeout: int = 90,
    retries: int = 1,
) -> dict[str, Any]:
    """Query SimpleFIN /accounts using explicit Basic Auth header."""
    parsed = validate_simplefin_url(access_url.strip(), label="SimpleFIN Access URL", check_dns=True)

    host = parsed.hostname or ""
    if parsed.port:
        host = f"{host}:{parsed.port}"
    base_path = parsed.path.rstrip("/")
    endpoint = f"{parsed.scheme}://{host}{base_path}/accounts"

    params: list[tuple[str, str]] = []
    for aid in account_ids or []:
        s_aid = str(aid).strip()
        if s_aid:
            params.append(("account", s_aid))
    if start_date_unix is not None:
        params.append(("start-date", str(int(start_date_unix))))
    if include_pending:
        params.append(("pending", "1"))
    if params:
        endpoint = f"{endpoint}?{urllib.parse.urlencode(params)}"

    username = urllib.parse.unquote(parsed.username or "")
    password = urllib.parse.unquote(parsed.password or "")
    creds = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")

    req = urllib.request.Request(
        endpoint,
        method="GET",
        headers={
            "Authorization": f"Basic {creds}",
            "Accept": "application/json",
            "User-Agent": "YieldEngine/1.0",
        },
    )
    opener = urllib.request.build_opener(_SafeSimplefinRedirectHandler)
    for attempt in range(retries + 1):
        try:
            with opener.open(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="ignore")[:300]
            if exc.code == 403:
                raise RuntimeError(
                    "SimpleFIN rejected Access URL (HTTP 403 — access may have been revoked)."
                ) from exc
            raise RuntimeError(f"SimpleFIN /accounts HTTP {exc.code}: {detail}") from exc
        except (TimeoutError, OSError, urllib.error.URLError) as exc:
            if attempt < retries:
                time.sleep(3)
                continue
            if isinstance(exc, TimeoutError) or (
                isinstance(exc, urllib.error.URLError) and isinstance(exc.reason, TimeoutError)
            ):
                raise RuntimeError(
                    f"SimpleFIN timed out after {timeout}s while refreshing upstream brokerage accounts."
                ) from exc
            reason = getattr(exc, "reason", exc)
            raise RuntimeError(f"SimpleFIN network error: {reason}") from exc
    raise RuntimeError("SimpleFIN request failed.")


def _resolve_target_account_ids(selected_filters: list[str]) -> list[str]:
    """Resolve SimpleFIN external account IDs matching the user's selected filters."""
    if not selected_filters:
        return []

    norm_filters = [str(f).strip().lower() for f in selected_filters if str(f).strip()]
    if not norm_filters:
        return []

    def _matches(ext_id: str, name: str, org: str) -> bool:
        combined = f"{org} {name}".lower()
        nl = name.lower()
        el = ext_id.lower()
        return any(fl == el or fl == nl or fl in nl or fl in combined for fl in norm_filters)

    target_ids: list[str] = []
    seen: set[str] = set()

    avail_raw = db.get_setting("simplefin_available_accounts", "[]")
    try:
        avail_list = json.loads(avail_raw or "[]")
    except json.JSONDecodeError:
        avail_list = []

    if isinstance(avail_list, list):
        for a in avail_list:
            if not isinstance(a, dict):
                continue
            ext_id = str(a.get("external_id") or "").strip()
            if not ext_id or ext_id in seen:
                continue
            if a.get("selected") or _matches(ext_id, str(a.get("name") or ""), str(a.get("institution") or "")):
                seen.add(ext_id)
                target_ids.append(ext_id)

    if not target_ids:
        with db.get_conn() as conn:
            rows = conn.execute(
                "SELECT external_id, name, institution FROM accounts "
                "WHERE is_active = 1 AND external_id IS NOT NULL AND external_id != ''"
            ).fetchall()
        for r in rows:
            ext_id = str(r["external_id"] or "").strip()
            if not ext_id or ext_id in seen:
                continue
            if _matches(ext_id, str(r["name"] or ""), str(r["institution"] or "")):
                seen.add(ext_id)
                target_ids.append(ext_id)

    return target_ids


def _resolve_local_account(
    conn: Any,
    sf_acct: dict[str, Any],
    selected_filters: list[str],
) -> tuple[str, bool]:
    """Determine local account ID and whether this SimpleFIN account should sync."""
    sf_id = str(sf_acct.get("id") or "")
    sf_name = str(sf_acct.get("name") or "")
    org_name = str((sf_acct.get("org") or {}).get("name") or "")
    combined_name = f"{org_name} {sf_name}".lower()

    # Check if selected by filter list; if no filter is saved yet, default to accounts with holdings
    selected = False
    if not selected_filters:
        selected = bool(sf_acct.get("holdings"))
    else:
        for f in selected_filters:
            fl = f.strip().lower()
            if not fl:
                continue
            if fl == sf_id.lower() or fl == sf_name.lower() or fl in sf_name.lower() or fl in combined_name:
                selected = True
                break

    row = conn.execute(
        "SELECT id FROM accounts WHERE external_id = ? OR id = ?", (sf_id, sf_id)
    ).fetchone()
    if row:
        return str(row["id"]), selected

    if sf_name:
        row_by_name = conn.execute(
            "SELECT id FROM accounts WHERE lower(name) = lower(?) LIMIT 1", (sf_name,)
        ).fetchone()
        if row_by_name:
            return str(row_by_name["id"]), selected

    return (sf_id or str(uuid.uuid4())), selected


def _deduplicate_sf_holdings(raw_holdings: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_sym: dict[str, dict[str, Any]] = {}
    for h in raw_holdings:
        raw_sym = str(h.get("symbol") or "").strip()
        desc = str(h.get("description") or raw_sym).strip()
        sym = normalize_symbol(raw_sym, desc)
        if not sym:
            continue
        shares = parse_float(h.get("shares"), 0.0) or 0.0
        market_val = parse_float(h.get("market_value"), 0.0) or 0.0
        purchase_price = parse_float(h.get("purchase_price"))
        cost_basis = parse_float(h.get("cost_basis"))
        if (cost_basis is None or cost_basis <= 0) and purchase_price and purchase_price > 0 and shares > 0:
            cost_basis = round(purchase_price * shares, 4)
        avg_cost = (
            round(cost_basis / shares, 6)
            if cost_basis and cost_basis > 0 and shares > 0
            else (purchase_price if purchase_price and purchase_price > 0 else None)
        )
        price = round(market_val / shares, 6) if shares > 0 else 0.0

        existing = by_sym.get(sym)
        is_descriptive = desc.upper() != sym and len(desc) > len(sym) + 1
        if existing is None or is_descriptive:
            by_sym[sym] = {
                "symbol": sym,
                "name": desc if is_descriptive else (existing["name"] if existing else desc),
                "shares": shares,
                "price": price,
                "market_value": market_val,
                "cost_basis": cost_basis if (cost_basis and cost_basis > 0) else None,
                "avg_cost": avg_cost,
            }
    return list(by_sym.values())


_UNRELATED_INST_KEYWORDS = (
    "chase",
    "citi",
    "citibank",
    "apple",
    "amex",
    "american express",
    "capital one",
    "bank of america",
    "bofa",
    "wells fargo",
    "discover",
    "fidelity",
    "schwab",
    "vanguard",
    "marcus",
    "ally",
    "sofi",
    "venmo",
    "paypal",
    "navy federal",
    "usaa",
    "us bank",
    "u.s. bank",
    "coinbase",
    "webull",
    "etrade",
    "e*trade",
    "merrill",
    "td bank",
    "pnc",
    "truist",
)


def _partition_simplefin_warnings(
    errors: list[Any],
    available_summary: list[dict[str, Any]],
) -> tuple[list[str], list[str]]:
    """Split SimpleFIN bridge warnings into selected-account notices vs unrelated/benign notices."""
    relevant: list[str] = []
    unrelated: list[str] = []
    selected_orgs = {
        str(a.get("institution") or "").strip().lower()
        for a in available_summary
        if a.get("selected") and a.get("institution")
    }
    selected_names = {
        str(a.get("name") or "").strip().lower()
        for a in available_summary
        if a.get("selected") and a.get("name")
    }
    unselected_orgs = {
        str(a.get("institution") or "").strip().lower()
        for a in available_summary
        if not a.get("selected") and a.get("institution")
    }
    unselected_names = {
        str(a.get("name") or "").strip().lower()
        for a in available_summary
        if not a.get("selected") and a.get("name")
    }

    for raw in errors or []:
        msg = str(raw).strip()
        if not msg:
            continue
        low = msg.lower()
        mentions_selected = any(org in low for org in selected_orgs if len(org) >= 3) or any(
            nm in low for nm in selected_names if len(nm) >= 4
        )
        if "exceeds limit of 90 days" in low:
            unrelated.append(msg)
            continue
        mentions_unselected = any(org in low for org in unselected_orgs if len(org) >= 3) or any(
            nm in low for nm in unselected_names if len(nm) >= 4
        )
        mentions_other_bank = any(kw in low for kw in _UNRELATED_INST_KEYWORDS if kw not in selected_orgs)
        if not mentions_selected and (mentions_unselected or mentions_other_bank):
            unrelated.append(msg)
        else:
            relevant.append(msg)
    return relevant, unrelated


def sync_simplefin(
    payload_override: dict[str, Any] | None = None,
    discover_all: bool = False,
) -> dict[str, Any]:
    """Fetch and persist accounts, holdings, and transactions from SimpleFIN."""
    t0 = time.monotonic()
    access_url, _ = get_effective_access_url()
    if not access_url and payload_override is None:
        return {"status": "skipped", "message": "SimpleFIN not connected yet."}

    sel_raw = db.get_setting("simplefin_selected_accounts", "[]")
    try:
        selected_filters = json.loads(sel_raw or "[]")
    except json.JSONDecodeError:
        selected_filters = []

    target_ids: list[str] = []
    if payload_override is None:
        start_dt = datetime.now(timezone.utc) - timedelta(days=44)
        start_ts = int(start_dt.timestamp())
        target_ids = [] if discover_all else _resolve_target_account_ids(selected_filters)
        payload = fetch_simplefin_accounts(
            access_url or "",
            start_date_unix=start_ts,
            account_ids=target_ids or None,
        )
        # Self-heal fallback if SimpleFIN account IDs rotated or targeted query returned empty
        if target_ids and not (payload.get("accounts") or []):
            target_ids = []
            payload = fetch_simplefin_accounts(access_url or "", start_date_unix=start_ts)
    else:
        payload = payload_override

    sf_errors = payload.get("errors") or []
    sf_accounts = payload.get("accounts") or []

    available_summary = []
    synced_accounts = 0
    positions_updated = 0
    tx_inserted = 0
    latest_upstream_ts: int | None = None
    now_iso = config.utc_iso()
    today_et = config.now_eastern().date().isoformat()

    with db._DB_LOCK, db.get_conn() as conn:
        for sf_acct in sf_accounts:
            sf_id = str(sf_acct.get("id") or "")
            sf_name = str(sf_acct.get("name") or "Account")
            org_name = str((sf_acct.get("org") or {}).get("name") or "Brokerage")
            bal = parse_float(sf_acct.get("balance"), 0.0) or 0.0
            avail_bal = parse_float(sf_acct.get("available-balance"))
            local_id, is_selected = _resolve_local_account(conn, sf_acct, selected_filters)

            available_summary.append(
                {
                    "external_id": sf_id,
                    "local_id": local_id,
                    "name": sf_name,
                    "institution": org_name,
                    "balance": bal,
                    "holdings_count": len(sf_acct.get("holdings") or []),
                    "selected": is_selected,
                }
            )
            if not is_selected:
                continue

            synced_accounts += 1
            raw_bd = sf_acct.get("balance-date")
            if raw_bd is not None:
                try:
                    bd_int = int(float(raw_bd))
                    if bd_int > 0:
                        latest_upstream_ts = max(latest_upstream_ts, bd_int) if latest_upstream_ts is not None else bd_int
                except (TypeError, ValueError):
                    pass
            holdings = _deduplicate_sf_holdings(sf_acct.get("holdings") or [])
            gross_value = round(sum(h["market_value"] for h in holdings), 2)
            if holdings:
                margin_used = round(max(0.0, gross_value - bal), 2)
                # Do not use SimpleFIN available-balance on brokerage accounts with holdings
                # because Robinhood reports Margin Buying Power there, not settled cash.
                available_cash = round(max(0.0, bal - gross_value), 2)
            else:
                margin_used = 0.0
                available_cash = round(avail_bal if avail_bal is not None else max(0.0, bal), 2)
            equity_pct = round((bal / gross_value * 100.0) if gross_value > 0 else 100.0, 2)

            conn.execute(
                """
                INSERT INTO accounts(
                    id, external_id, name, institution, account_mask,
                    net_equity, gross_value, margin_used, available_cash,
                    is_active, is_margin, source, last_synced_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'simplefin', ?)
                ON CONFLICT(id) DO UPDATE SET
                    external_id = excluded.external_id,
                    net_equity = excluded.net_equity,
                    gross_value = CASE WHEN excluded.gross_value > 0 THEN excluded.gross_value ELSE accounts.gross_value END,
                    margin_used = CASE WHEN excluded.gross_value > 0 THEN excluded.margin_used ELSE accounts.margin_used END,
                    available_cash = excluded.available_cash,
                    is_margin = excluded.is_margin,
                    source = 'simplefin',
                    last_synced_at = excluded.last_synced_at
                """,
                (
                    local_id,
                    sf_id,
                    sf_name if "(" in sf_name else f"{sf_name}",
                    org_name,
                    (m.group(1) if (m := re.search(r"\((\d{4})\)", sf_name)) else sf_id[-4:]),
                    bal,
                    gross_value,
                    margin_used,
                    available_cash,
                    1 if margin_used > 0 else 0,
                    now_iso,
                ),
            )

            known_name_map: dict[str, str] = {}
            for qr in conn.execute(
                "SELECT symbol, name FROM market_quotes WHERE name IS NOT NULL AND name != ''"
            ).fetchall():
                known_name_map[str(qr["name"]).strip().upper()] = str(qr["symbol"]).strip().upper()
            for pr in conn.execute(
                "SELECT symbol, name FROM positions WHERE account_id = ? AND name IS NOT NULL AND name != ''",
                (local_id,),
            ).fetchall():
                known_name_map[str(pr["name"]).strip().upper()] = str(pr["symbol"]).strip().upper()
            held_symbols: set[str] = set()
            if holdings:
                for h in holdings:
                    sym = h["symbol"]
                    held_symbols.add(sym)
                    if h["name"]:
                        known_name_map[h["name"].upper()] = sym

                    existing_pos = conn.execute(
                        "SELECT cost_basis, avg_cost, cost_basis_source FROM positions WHERE account_id = ? AND symbol = ?",
                        (local_id, sym),
                    ).fetchone()

                    # Preserve user-provided CSV/manual cost basis over blank or aggregator values
                    keep_existing_basis = (
                        existing_pos is not None
                        and existing_pos["cost_basis"] is not None
                        and existing_pos["cost_basis_source"] in ("manual", "csv_positions", "csv_fifo")
                    )
                    if keep_existing_basis:
                        cb = existing_pos["cost_basis"]
                        ac = existing_pos["avg_cost"]
                        cb_src = existing_pos["cost_basis_source"]
                    elif h["cost_basis"] is not None and h["cost_basis"] > 0:
                        cb = h["cost_basis"]
                        ac = h["avg_cost"]
                        cb_src = "simplefin"
                    elif existing_pos is not None:
                        cb = existing_pos["cost_basis"]
                        ac = existing_pos["avg_cost"]
                        cb_src = existing_pos["cost_basis_source"]
                    else:
                        cb = None
                        ac = None
                        cb_src = None

                    conn.execute(
                        """
                        INSERT INTO positions(
                            account_id, symbol, name, shares, price, market_value,
                            cost_basis, avg_cost, cost_basis_source, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(account_id, symbol) DO UPDATE SET
                            name = COALESCE(NULLIF(excluded.name, excluded.symbol), positions.name),
                            shares = excluded.shares,
                            price = excluded.price,
                            market_value = excluded.market_value,
                            cost_basis = excluded.cost_basis,
                            avg_cost = excluded.avg_cost,
                            cost_basis_source = excluded.cost_basis_source,
                            updated_at = excluded.updated_at
                        """,
                        (
                            local_id,
                            sym,
                            h["name"],
                            h["shares"],
                            h["price"],
                            h["market_value"],
                            cb,
                            ac,
                            cb_src,
                            now_iso,
                        ),
                    )
                    positions_updated += 1

                # Zero out shares for symbols no longer held in SimpleFIN's full holdings list
                current_rows = conn.execute(
                    "SELECT symbol FROM positions WHERE account_id = ? AND shares > 0",
                    (local_id,),
                ).fetchall()
                for cr in current_rows:
                    if cr["symbol"] not in held_symbols:
                        conn.execute(
                            "UPDATE positions SET shares = 0, market_value = 0, updated_at = ? "
                            "WHERE account_id = ? AND symbol = ?",
                            (now_iso, local_id, cr["symbol"]),
                        )

            # Parse and deduplicate transactions
            occ_counter: Counter[str] = Counter()
            for raw_tx in sf_acct.get("transactions") or []:
                posted = raw_tx.get("posted") or raw_tx.get("transacted_at")
                if isinstance(posted, (int, float)):
                    dt_str = datetime.fromtimestamp(posted, timezone.utc).date().isoformat()
                else:
                    dt_str = str(raw_tx.get("date") or today_et)[:10]

                tx_input = {
                    "id": raw_tx.get("id"),
                    "date": dt_str,
                    "name": raw_tx.get("description") or raw_tx.get("payee") or "",
                    "amount": raw_tx.get("amount"),
                }
                parsed = parse_transaction_record(
                    tx_input, account_id=local_id, source="simplefin", known_name_map=known_name_map
                )
                base_fp = compute_fingerprint(
                    local_id,
                    parsed["date"],
                    parsed["type"],
                    parsed["symbol"],
                    parsed["amount"],
                    parsed["quantity"],
                    parsed["description"],
                    occurrence=0,
                )
                occ = occ_counter[base_fp]
                occ_counter[base_fp] += 1
                fp = compute_fingerprint(
                    local_id,
                    parsed["date"],
                    parsed["type"],
                    parsed["symbol"],
                    parsed["amount"],
                    parsed["quantity"],
                    parsed["description"],
                    occurrence=occ,
                )
                # Also avoid duplicating if external_id already exists
                ext_id = str(raw_tx.get("id") or "")
                if ext_id:
                    exists = conn.execute(
                        "SELECT 1 FROM transactions WHERE account_id = ? AND (external_id = ? OR fingerprint = ?)",
                        (local_id, ext_id, fp),
                    ).fetchone()
                else:
                    exists = conn.execute(
                        "SELECT 1 FROM transactions WHERE fingerprint = ?", (fp,)
                    ).fetchone()
                if exists:
                    continue

                # Cross-source deduplication against seed / csv_import (±2d UTC/ET shift)
                equiv = conn.execute(
                    """
                    SELECT id, quantity FROM transactions
                    WHERE account_id = ? AND source != 'simplefin'
                      AND type = ? AND symbol = ?
                      AND ABS(amount - ?) <= 0.03
                      AND ABS(julianday(date) - julianday(?)) <= 2
                    ORDER BY ABS(julianday(date) - julianday(?)) ASC
                    LIMIT 1
                    """,
                    (
                        local_id,
                        parsed["type"],
                        parsed["symbol"],
                        parsed["amount"],
                        parsed["date"],
                        parsed["date"],
                    ),
                ).fetchone()
                if equiv and (
                    parsed["quantity"] is None
                    or equiv["quantity"] is None
                    or abs(float(equiv["quantity"]) - float(parsed["quantity"])) <= 0.002
                ):
                    conn.execute(
                        "UPDATE transactions SET external_id = COALESCE(NULLIF(?, ''), external_id), description = ?, source = 'simplefin' WHERE id = ?",
                        (ext_id, parsed["description"], equiv["id"]),
                    )
                    continue

                conn.execute(
                    """
                    INSERT OR IGNORE INTO transactions(
                        id, external_id, fingerprint, account_id, date, type, symbol,
                        strike, expiration, description, amount, quantity, price, fee,
                        source, is_manual, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'simplefin', 0, ?)
                    """,
                    (
                        str(uuid.uuid4()),
                        ext_id,
                        fp,
                        local_id,
                        parsed["date"],
                        parsed["type"],
                        parsed["symbol"],
                        parsed["strike"],
                        parsed["expiration"],
                        parsed["description"],
                        parsed["amount"],
                        parsed["quantity"],
                        parsed["price"],
                        parsed["fee"],
                        now_iso,
                    ),
                )
                tx_inserted += 1

            conn.execute(
                """
                INSERT OR REPLACE INTO portfolio_snapshots(
                    account_id, date, gross_value, net_equity, margin_used, available_cash, equity_pct, source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'sync')
                """,
                (local_id, today_et, gross_value, bal, margin_used, available_cash, equity_pct),
            )

    # Preserve previously discovered unselected accounts when performing a targeted sync
    stored_avail = available_summary
    if target_ids:
        try:
            prev_avail = json.loads(db.get_setting("simplefin_available_accounts", "[]") or "[]")
        except json.JSONDecodeError:
            prev_avail = []
        if isinstance(prev_avail, list) and prev_avail:
            by_ext = {str(a.get("external_id") or ""): a for a in available_summary if a.get("external_id")}
            merged: list[dict[str, Any]] = []
            seen_ext: set[str] = set()
            for item in prev_avail:
                if not isinstance(item, dict):
                    continue
                eid = str(item.get("external_id") or "")
                if eid in by_ext:
                    merged.append(by_ext[eid])
                    seen_ext.add(eid)
                else:
                    merged.append(item)
                    if eid:
                        seen_ext.add(eid)
            for eid, item in by_ext.items():
                if eid not in seen_ext:
                    merged.append(item)
            stored_avail = merged

    relevant_warnings, unrelated_warnings = _partition_simplefin_warnings(
        sf_errors, stored_avail
    )
    db.set_setting("simplefin_available_accounts", json.dumps(stored_avail))
    db.set_setting(
        "simplefin_last_warnings",
        json.dumps(
            {
                "relevant": relevant_warnings,
                "unrelated": unrelated_warnings,
                "checked_at": now_iso,
            }
        ),
    )
    db.set_setting("last_sync_at", now_iso)
    if latest_upstream_ts is not None:
        db.set_setting(
            "simplefin_last_upstream_at",
            config.utc_iso(datetime.fromtimestamp(latest_upstream_ts, timezone.utc)),
        )
    duration_ms = int((time.monotonic() - t0) * 1000)

    has_issue = bool(relevant_warnings) or synced_accounts == 0
    status = "warning" if has_issue else "success"
    msg = f"Synced {synced_accounts} SimpleFIN account(s), {positions_updated} positions, {tx_inserted} new transactions"
    if relevant_warnings:
        msg += f" ({len(relevant_warnings)} brokerage warning(s))"
    elif unrelated_warnings:
        msg += f" ({len(unrelated_warnings)} unrelated institution notice(s) ignored)"
    db.log_sync_event(
        "simplefin",
        status,
        msg,
        {
            "errors": sf_errors,
            "relevant_warnings": relevant_warnings,
            "unrelated_warnings": unrelated_warnings,
            "accounts": stored_avail,
            "targeted": bool(target_ids),
            "targeted_count": len(target_ids),
        },
        duration_ms=duration_ms,
    )
    return {
        "status": status,
        "message": msg,
        "accounts_synced": synced_accounts,
        "positions_updated": positions_updated,
        "transactions_inserted": tx_inserted,
        "targeted": bool(target_ids),
        "targeted_count": len(target_ids),
        "errors": sf_errors,
        "relevant_warnings": relevant_warnings,
        "unrelated_warnings": unrelated_warnings,
        "duration_ms": duration_ms,
    }
