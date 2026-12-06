"""Yahoo Finance market quotes & dividend metadata enrichment service."""

from __future__ import annotations

import json
import statistics
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from typing import Any

import config
import db

_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json",
}


def _yahoo_ticker(symbol: str) -> str:
    return symbol.replace(".", "-").strip().upper()


def _shift_business_day(d: date, offset_days: int = 0) -> date:
    cand = d + timedelta(days=offset_days)
    while cand.weekday() >= 5:
        cand += timedelta(days=1)
    return cand


def _add_months(d: date, months: int) -> date:
    month_idx = d.month - 1 + months
    year = d.year + month_idx // 12
    month = month_idx % 12 + 1
    # Clamp day to valid days in month
    if month == 12:
        next_m = date(year + 1, 1, 1)
    else:
        next_m = date(year, month + 1, 1)
    max_day = (next_m - timedelta(days=1)).day
    return date(year, month, min(d.day, max_day))


def _yahoo_bar_to_et_date(ts: int) -> date:
    return datetime.fromtimestamp(ts, timezone.utc).astimezone(config.eastern_tz()).date()


def fetch_yahoo_monthly_closes(symbol: str, range_str: str = "5y") -> dict[str, float]:
    """Fetch historical month-end closing prices {YYYY-MM: price} from Yahoo Finance."""
    ysym = urllib.parse.quote(_yahoo_ticker(symbol))
    hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]
    data = None
    for host in hosts:
        url = f"https://{host}/v8/finance/chart/{ysym}?range={urllib.parse.quote(range_str)}&interval=1mo"
        req = urllib.request.Request(url, headers=_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            break
        except Exception:
            continue

    if not data:
        return {}
    result_list = (data.get("chart") or {}).get("result") or []
    if not result_list:
        return {}
    res = result_list[0]
    timestamps = res.get("timestamp") or []
    closes_raw = ((res.get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
    closes: dict[str, float] = {}
    for ts, c in zip(timestamps, closes_raw):
        if c is None or ts is None:
            continue
        try:
            mk = _yahoo_bar_to_et_date(int(ts)).strftime("%Y-%m")
            val = float(c)
            if val > 0:
                closes[mk] = round(val, 4)
        except Exception:
            continue
    return closes


def ensure_historical_monthly_prices(symbols: list[str]) -> dict[str, dict[str, float]]:
    """Return cached monthly close prices {symbol: {YYYY-MM: price}}, fetching missing symbols."""
    target = sorted({s.strip().upper() for s in symbols if s and s.strip()})
    if not target:
        return {}

    with db.get_conn() as conn:
        rows = conn.execute(
            "SELECT symbol, month_key, close_price FROM historical_prices"
        ).fetchall()

    cached: dict[str, dict[str, float]] = {}
    for r in rows:
        cached.setdefault(r["symbol"], {})[r["month_key"]] = float(r["close_price"])

    missing = [s for s in target if len(cached.get(s, {})) == 0]
    if missing:
        fetched: dict[str, dict[str, float]] = {}
        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = {pool.submit(fetch_yahoo_monthly_closes, sym, "5y"): sym for sym in missing}
            for fut in as_completed(futs):
                sym = futs[fut]
                try:
                    res = fut.result()
                    if res:
                        fetched[sym] = res
                except Exception:
                    continue

        if fetched:
            now_iso = config.utc_iso()
            with db._DB_LOCK, db.get_conn() as conn:
                for sym, month_map in fetched.items():
                    cached.setdefault(sym, {}).update(month_map)
                    for mk, px in month_map.items():
                        conn.execute(
                            """
                            INSERT OR REPLACE INTO historical_prices(symbol, month_key, close_price, updated_at)
                            VALUES (?, ?, ?, ?)
                            """,
                            (sym, mk, px, now_iso),
                        )

    return cached


def _is_extended_hours_et(et_now: datetime | None = None) -> bool:
    """Return True during Mon-Fri pre-market (04:00-09:29) or after-hours (16:00-20:05) ET."""
    now = et_now or config.now_eastern()
    if now.weekday() >= 5:
        return False
    mins = now.hour * 60 + now.minute
    return (4 * 60 <= mins < 9 * 60 + 30) or (16 * 60 <= mins <= 20 * 60 + 5)


def _fetch_yahoo_chart(ysym: str, query: str) -> tuple[dict[str, Any] | None, Exception | None]:
    """Query Yahoo Finance v8 chart endpoint across primary/fallback hosts."""
    hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]
    last_err: Exception | None = None
    for host in hosts:
        url = f"https://{host}/v8/finance/chart/{ysym}?{query}"
        req = urllib.request.Request(url, headers=_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            result_list = (data.get("chart") or {}).get("result") or []
            if result_list:
                return result_list[0], None
        except Exception as exc:
            last_err = exc
            continue
    return None, last_err


def _extract_prepost_quote(res: dict[str, Any]) -> tuple[float | None, float | None, str, str]:
    """Extract live price (including pre/post-market bars) and prev_close from a 1d/5m chart result."""
    meta = res.get("meta") or {}
    timestamps = res.get("timestamp") or []
    closes_raw = ((res.get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
    valid_bars = [(int(ts), float(c)) for ts, c in zip(timestamps, closes_raw) if ts is not None and c is not None]

    reg_price = meta.get("regularMarketPrice")
    reg_ts = int(meta.get("regularMarketTime") or 0)
    price = float(reg_price) if reg_price is not None else (valid_bars[-1][1] if valid_bars else None)

    if meta.get("hasPrePostMarketData") and valid_bars:
        last_ts, last_close = valid_bars[-1]
        if last_ts > reg_ts:
            price = last_close

    prev_raw = meta.get("regularMarketPreviousClose") or meta.get("previousClose") or meta.get("chartPreviousClose")
    prev_close = float(prev_raw) if prev_raw is not None else price
    name = meta.get("longName") or meta.get("shortName") or ""
    currency = meta.get("currency") or "USD"
    return price, prev_close, name, currency


def fetch_yahoo_symbol(symbol: str, fast: bool = False) -> dict[str, Any] | None:
    """Fetch price bars (with pre/post-market support) and 1Y dividend events unless fast=True."""
    ysym = urllib.parse.quote(_yahoo_ticker(symbol))

    if fast:
        res, last_err = _fetch_yahoo_chart(ysym, "range=1d&interval=5m&includePrePost=true")
        if not res:
            return None
        price, prev_close, name, currency = _extract_prepost_quote(res)
        if price is None:
            return None
        if prev_close is None:
            prev_close = price
        day_change = round(price - prev_close, 4)
        day_change_pct = round((day_change / prev_close * 100.0) if prev_close > 0 else 0.0, 4)
        return {
            "symbol": symbol,
            "name": name,
            "price": round(price, 4),
            "prev_close": round(prev_close, 4),
            "day_change": day_change,
            "day_change_pct": day_change_pct,
            "currency": currency,
            "dividends": [],
            "error": str(last_err) if last_err else None,
        }

    res, last_err = _fetch_yahoo_chart(ysym, "range=1y&interval=1d&events=div")
    if not res:
        return None

    meta = res.get("meta") or {}
    timestamps = res.get("timestamp") or []
    closes_raw = ((res.get("indicators") or {}).get("quote") or [{}])[0].get("close") or []

    # Pair valid closes with Eastern trading dates
    daily_bars: list[tuple[date, float]] = []
    for ts, c in zip(timestamps, closes_raw):
        if c is None:
            continue
        bar_date = datetime.fromtimestamp(ts, timezone.utc).astimezone(config.eastern_tz()).date()
        if daily_bars and daily_bars[-1][0] == bar_date:
            daily_bars[-1] = (bar_date, float(c))
        else:
            daily_bars.append((bar_date, float(c)))

    reg_price = meta.get("regularMarketPrice")
    price = float(reg_price) if reg_price is not None else (daily_bars[-1][1] if daily_bars else None)
    if price is None:
        return None

    # Avoid Yahoo v8 chartPreviousClose bug (which is 1y ago when range=1y)
    prev_close = meta.get("regularMarketPreviousClose") or meta.get("previousClose")
    if prev_close is not None:
        prev_close = float(prev_close)
    elif len(daily_bars) >= 2:
        reg_time = meta.get("regularMarketTime")
        reg_date = (
            datetime.fromtimestamp(reg_time, timezone.utc).astimezone(config.eastern_tz()).date()
            if reg_time
            else daily_bars[-1][0]
        )
        if daily_bars[-1][0] == reg_date:
            prev_close = daily_bars[-2][1]
        else:
            prev_close = daily_bars[-1][1]
    elif daily_bars:
        prev_close = daily_bars[0][1]
    else:
        prev_close = price

    # Overlay live pre-market / after-hours price during extended US sessions
    if _is_extended_hours_et():
        ext_res, _ = _fetch_yahoo_chart(ysym, "range=1d&interval=5m&includePrePost=true")
        if ext_res:
            ext_price, ext_prev, _, _ = _extract_prepost_quote(ext_res)
            if ext_price is not None:
                price = ext_price
            if ext_prev is not None and meta.get("regularMarketPreviousClose") is None:
                prev_close = ext_prev

    day_change = round(price - prev_close, 4)
    day_change_pct = round((day_change / prev_close * 100.0) if prev_close > 0 else 0.0, 4)

    divs_raw = ((res.get("events") or {}).get("dividends") or {}).values()
    dividends: list[tuple[str, float]] = []
    for ev in divs_raw:
        ev_ts = ev.get("date")
        ev_amt = ev.get("amount")
        if ev_ts is None or ev_amt is None or float(ev_amt) <= 0:
            continue
        ev_date = datetime.fromtimestamp(ev_ts, timezone.utc).astimezone(config.eastern_tz()).date()
        dividends.append((ev_date.isoformat(), round(float(ev_amt), 6)))
    dividends.sort(key=lambda x: x[0])

    return {
        "symbol": symbol,
        "name": meta.get("longName") or meta.get("shortName") or "",
        "price": round(price, 4),
        "prev_close": round(prev_close, 4),
        "day_change": day_change,
        "day_change_pct": day_change_pct,
        "currency": meta.get("currency") or "USD",
        "dividends": dividends,
        "error": str(last_err) if last_err and not dividends else None,
    }


def _classify_cadence(dates: list[date]) -> tuple[str, float]:
    if len(dates) < 2:
        return ("—", 0.0)
    gaps = [(dates[i] - dates[i - 1]).days for i in range(1, len(dates)) if (dates[i] - dates[i - 1]).days > 0]
    if not gaps:
        return ("—", 0.0)
    # Use recent gaps so funds that switched from monthly to weekly (e.g. BLOX/CHPY) reflect current cadence
    recent_gaps = gaps[-6:]
    med = statistics.median(recent_gaps)
    if med <= 10:
        return ("Weekly", 52.0)
    if med <= 45:
        return ("Monthly", 12.0)
    if med <= 115:
        return ("Quarterly", 4.0)
    if med <= 220:
        return ("Semi-Annual", 2.0)
    return ("Annual", 1.0)


def compute_dividend_meta(
    symbol: str,
    price: float,
    shares: float,
    yahoo_divs: list[tuple[str, float]],
    user_div_txs: list[dict[str, Any]],
) -> dict[str, Any]:
    """Compute cadence, TTM/annualized DPS, forward yield, and next ex/pay dates."""
    today = config.now_eastern().date()
    one_year_ago = today - timedelta(days=365)

    # Prefer Yahoo per-share history when available; supplement from user transactions if sparse
    events: list[tuple[date, float]] = []
    for ds, amt in yahoo_divs:
        try:
            events.append((date.fromisoformat(ds), float(amt)))
        except ValueError:
            pass

    if len(events) < 2 and shares > 0 and user_div_txs:
        tx_events: list[tuple[date, float]] = []
        for tx in user_div_txs:
            try:
                d = date.fromisoformat(str(tx["date"])[:10])
                dps = abs(float(tx["amount"])) / shares
                if dps > 0:
                    tx_events.append((d, round(dps, 6)))
            except Exception:
                pass
        tx_events.sort(key=lambda x: x[0])
        if len(tx_events) > len(events):
            events = tx_events

    events.sort(key=lambda x: x[0])
    if not events:
        return {
            "symbol": symbol,
            "cadence": "—",
            "periods_per_year": 0.0,
            "annual_div_per_share": 0.0,
            "ttm_capped_dps": 0.0,
            "recent_avg_dps": 0.0,
            "last_div_per_share": 0.0,
            "last_ex_date": None,
            "next_ex_date": None,
            "next_pay_date": None,
            "forward_yield": 0.0,
        }

    cadence, periods_per_year = _classify_cadence([e[0] for e in events])
    if cadence == "—" and len(events) == 1:
        cadence, periods_per_year = ("Monthly", 12.0)

    last_date, last_dps = events[-1]
    span_days = (events[-1][0] - events[0][0]).days if len(events) >= 2 else 0
    n_periods = max(1, int(round(periods_per_year)))
    recent_ttm = [amt for d, amt in events if d >= one_year_ago]
    # Strictly cap to n_periods so 365d windows cannot double-count a 13th month or 53rd week
    capped = recent_ttm[-n_periods:]

    if span_days >= 280 and len(capped) >= max(1, int(n_periods * 0.78)):
        ttm_capped_dps = round((sum(capped) / len(capped)) * n_periods, 6)
    else:
        sample = [amt for _, amt in events[-min(4, len(events)):]]
        ttm_capped_dps = round(statistics.median(sample) * periods_per_year, 6)

    if cadence in ("Weekly", "Monthly"):
        last_k = [amt for _, amt in events[-min(3, len(events)):]]
        recent_avg_dps = round((sum(last_k) / len(last_k)) * periods_per_year, 6)
        annual_dps = round(last_dps * periods_per_year, 6)
    else:
        # Preserve full-year seasonal sum for Quarterly / Semi-Annual / Annual payers
        recent_avg_dps = ttm_capped_dps
        annual_dps = ttm_capped_dps

    forward_yield = round((annual_dps / price * 100.0) if price > 0 and annual_dps > 0 else 0.0, 2)

    # Project next ex-date and pay-date into the future (>= today)
    next_ex = last_date
    guard = 0
    while next_ex < today and guard < 60:
        guard += 1
        if cadence == "Weekly":
            next_ex = next_ex + timedelta(days=7)
        elif cadence == "Monthly":
            next_ex = _add_months(next_ex, 1)
        elif cadence == "Quarterly":
            next_ex = _add_months(next_ex, 3)
        elif cadence == "Semi-Annual":
            next_ex = _add_months(next_ex, 6)
        else:
            next_ex = _add_months(next_ex, 12)

    next_ex = _shift_business_day(next_ex, 0)
    pay_lag = 1 if cadence == "Weekly" else 2
    next_pay = _shift_business_day(next_ex, pay_lag)

    return {
        "symbol": symbol,
        "cadence": cadence,
        "periods_per_year": periods_per_year,
        "annual_div_per_share": annual_dps,
        "ttm_capped_dps": ttm_capped_dps,
        "recent_avg_dps": recent_avg_dps,
        "last_div_per_share": round(last_dps, 6),
        "last_ex_date": last_date.isoformat(),
        "next_ex_date": next_ex.isoformat(),
        "next_pay_date": next_pay.isoformat(),
        "forward_yield": forward_yield,
    }


def refresh_all_market_data(
    symbols: list[str] | None = None,
    fast: bool = False,
    quiet_log: bool = False,
) -> dict[str, Any]:
    """Fetch live quotes (& dividend histories unless fast=True) for all held positions."""
    t0 = time.monotonic()
    with db.get_conn() as conn:
        pos_rows = conn.execute(
            "SELECT account_id, symbol, shares, price FROM positions WHERE shares > 0"
        ).fetchall()
        tx_rows = (
            []
            if fast
            else conn.execute(
                "SELECT symbol, date, amount FROM transactions WHERE type = 'Dividend' ORDER BY date ASC"
            ).fetchall()
        )

    held_by_sym: dict[str, list[dict[str, Any]]] = {}
    for p in pos_rows:
        held_by_sym.setdefault(p["symbol"], []).append(dict(p))

    tx_by_sym: dict[str, list[dict[str, Any]]] = {}
    for t in tx_rows:
        if t["symbol"]:
            tx_by_sym.setdefault(t["symbol"], []).append(dict(t))

    target_symbols = sorted(set(symbols) if symbols else set(held_by_sym.keys()))
    if not target_symbols:
        return {"status": "skipped", "message": "No active symbols to refresh.", "updated": 0}

    results: dict[str, dict[str, Any]] = {}
    failed: list[str] = []

    workers = 4 if fast else 6
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(fetch_yahoo_symbol, sym, fast): sym for sym in target_symbols}
        for fut in as_completed(futs):
            sym = futs[fut]
            try:
                res = fut.result()
                if res:
                    results[sym] = res
                else:
                    failed.append(sym)
            except Exception:
                failed.append(sym)

    now_iso = config.utc_iso()
    today_et = config.now_eastern().date().isoformat()

    with db._DB_LOCK, db.get_conn() as conn:
        for sym, q in results.items():
            conn.execute(
                """
                INSERT INTO market_quotes(symbol, name, price, prev_close, day_change, day_change_pct, currency, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                    name = COALESCE(NULLIF(excluded.name, ''), market_quotes.name),
                    price = excluded.price,
                    prev_close = excluded.prev_close,
                    day_change = excluded.day_change,
                    day_change_pct = excluded.day_change_pct,
                    updated_at = excluded.updated_at
                """,
                (
                    sym,
                    q["name"],
                    q["price"],
                    q["prev_close"],
                    q["day_change"],
                    q["day_change_pct"],
                    q["currency"],
                    now_iso,
                ),
            )
            # Update position market values using latest quote
            max_shares = max((p["shares"] for p in held_by_sym.get(sym, [])), default=0.0)
            conn.execute(
                "UPDATE positions SET price = ?, market_value = ROUND(shares * ?, 4), updated_at = ? "
                "WHERE symbol = ? AND shares > 0",
                (q["price"], q["price"], now_iso, sym),
            )

            if fast:
                continue

            for ex_date, div_amt in q["dividends"]:
                conn.execute(
                    "INSERT OR REPLACE INTO market_dividends(symbol, ex_date, amount) VALUES (?, ?, ?)",
                    (sym, ex_date, div_amt),
                )

            meta = compute_dividend_meta(
                sym,
                q["price"],
                max_shares,
                q["dividends"],
                tx_by_sym.get(sym, []),
            )
            conn.execute(
                """
                INSERT INTO dividend_meta(
                    symbol, cadence, periods_per_year, annual_div_per_share,
                    ttm_capped_dps, recent_avg_dps,
                    last_div_per_share, last_ex_date, next_ex_date, next_pay_date,
                    forward_yield, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                    cadence = excluded.cadence,
                    periods_per_year = excluded.periods_per_year,
                    annual_div_per_share = excluded.annual_div_per_share,
                    ttm_capped_dps = excluded.ttm_capped_dps,
                    recent_avg_dps = excluded.recent_avg_dps,
                    last_div_per_share = excluded.last_div_per_share,
                    last_ex_date = excluded.last_ex_date,
                    next_ex_date = excluded.next_ex_date,
                    next_pay_date = excluded.next_pay_date,
                    forward_yield = excluded.forward_yield,
                    updated_at = excluded.updated_at
                """,
                (
                    sym,
                    meta["cadence"],
                    meta["periods_per_year"],
                    meta["annual_div_per_share"],
                    meta["ttm_capped_dps"],
                    meta["recent_avg_dps"],
                    meta["last_div_per_share"],
                    meta["last_ex_date"],
                    meta["next_ex_date"],
                    meta["next_pay_date"],
                    meta["forward_yield"],
                    now_iso,
                ),
            )

        # Even if Yahoo failed for some symbols, compute dividend_meta from user history if missing
        for sym in ([] if fast else failed):
            pos_list = held_by_sym.get(sym, [])
            if not pos_list:
                continue
            p_price = pos_list[0]["price"]
            p_shares = pos_list[0]["shares"]
            div_rows = conn.execute(
                "SELECT ex_date, amount FROM market_dividends WHERE symbol = ? ORDER BY ex_date ASC",
                (sym,),
            ).fetchall()
            meta = compute_dividend_meta(
                sym,
                p_price,
                p_shares,
                [(r["ex_date"], r["amount"]) for r in div_rows],
                tx_by_sym.get(sym, []),
            )
            conn.execute(
                """
                INSERT OR IGNORE INTO dividend_meta(
                    symbol, cadence, periods_per_year, annual_div_per_share,
                    ttm_capped_dps, recent_avg_dps,
                    last_div_per_share, last_ex_date, next_ex_date, next_pay_date,
                    forward_yield, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    sym,
                    meta["cadence"],
                    meta["periods_per_year"],
                    meta["annual_div_per_share"],
                    meta["ttm_capped_dps"],
                    meta["recent_avg_dps"],
                    meta["last_div_per_share"],
                    meta["last_ex_date"],
                    meta["next_ex_date"],
                    meta["next_pay_date"],
                    meta["forward_yield"],
                    now_iso,
                ),
            )

        # Recalculate account gross_value & net_equity while preserving margin_used / available_cash
        accounts = conn.execute("SELECT id, margin_used, available_cash FROM accounts WHERE is_active = 1").fetchall()
        for acct in accounts:
            row_sum = conn.execute(
                "SELECT COALESCE(SUM(market_value), 0) AS gv FROM positions WHERE account_id = ? AND shares > 0",
                (acct["id"],),
            ).fetchone()
            gross_val = round(float(row_sum["gv"] or 0.0), 2)
            margin_used = float(acct["margin_used"] or 0.0)
            avail_cash = float(acct["available_cash"] or 0.0)
            net_eq = round(gross_val - margin_used + avail_cash, 2)
            eq_pct = round((net_eq / gross_val * 100.0) if gross_val > 0 else 100.0, 2)
            conn.execute(
                "UPDATE accounts SET gross_value = ?, net_equity = ?, last_synced_at = ? WHERE id = ?",
                (gross_val, net_eq, now_iso, acct["id"]),
            )
            conn.execute(
                """
                INSERT OR REPLACE INTO portfolio_snapshots(
                    account_id, date, gross_value, net_equity, margin_used, available_cash, equity_pct, source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'sync')
                """,
                (acct["id"], today_et, gross_val, net_eq, margin_used, avail_cash, eq_pct),
            )

    db.set_setting("last_market_sync_at", now_iso)
    duration_ms = int((time.monotonic() - t0) * 1000)
    status = "success" if not failed else ("warning" if results else "error")
    mode_lbl = "extended/intraday quotes" if fast else "quotes & dividends"
    msg = f"Refreshed {mode_lbl} for {len(results)}/{len(target_symbols)} symbols"
    if failed:
        msg += f" (missed: {', '.join(failed[:5])})"
    if not quiet_log or status != "success":
        db.log_sync_event(
            "market_data",
            status,
            msg,
            {"updated": len(results), "failed": failed, "fast": fast},
            duration_ms=duration_ms,
        )
    return {
        "status": status,
        "message": msg,
        "updated": len(results),
        "failed": failed,
        "duration_ms": duration_ms,
    }


def recompute_all_dividend_meta() -> dict[str, Any]:
    """Recompute dividend_meta offline for all held positions from cached market_dividends and transactions."""
    now_iso = config.utc_iso()
    updated = 0
    with db._DB_LOCK, db.get_conn() as conn:
        pos_rows = conn.execute(
            "SELECT symbol, MAX(shares) AS shares, MAX(price) AS price FROM positions WHERE shares > 0 GROUP BY symbol"
        ).fetchall()
        tx_rows = conn.execute(
            "SELECT symbol, date, amount FROM transactions WHERE type = 'Dividend' ORDER BY date ASC"
        ).fetchall()
        tx_by_sym: dict[str, list[dict[str, Any]]] = {}
        for t in tx_rows:
            if t["symbol"]:
                tx_by_sym.setdefault(t["symbol"], []).append(dict(t))

        for p in pos_rows:
            sym = p["symbol"]
            div_rows = conn.execute(
                "SELECT ex_date, amount FROM market_dividends WHERE symbol = ? ORDER BY ex_date ASC",
                (sym,),
            ).fetchall()
            meta = compute_dividend_meta(
                sym,
                float(p["price"] or 0.0),
                float(p["shares"] or 0.0),
                [(r["ex_date"], r["amount"]) for r in div_rows],
                tx_by_sym.get(sym, []),
            )
            conn.execute(
                """
                INSERT INTO dividend_meta(
                    symbol, cadence, periods_per_year, annual_div_per_share,
                    ttm_capped_dps, recent_avg_dps,
                    last_div_per_share, last_ex_date, next_ex_date, next_pay_date,
                    forward_yield, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET
                    cadence = excluded.cadence,
                    periods_per_year = excluded.periods_per_year,
                    annual_div_per_share = excluded.annual_div_per_share,
                    ttm_capped_dps = excluded.ttm_capped_dps,
                    recent_avg_dps = excluded.recent_avg_dps,
                    last_div_per_share = excluded.last_div_per_share,
                    last_ex_date = excluded.last_ex_date,
                    next_ex_date = excluded.next_ex_date,
                    next_pay_date = excluded.next_pay_date,
                    forward_yield = excluded.forward_yield,
                    updated_at = excluded.updated_at
                """,
                (
                    sym,
                    meta["cadence"],
                    meta["periods_per_year"],
                    meta["annual_div_per_share"],
                    meta["ttm_capped_dps"],
                    meta["recent_avg_dps"],
                    meta["last_div_per_share"],
                    meta["last_ex_date"],
                    meta["next_ex_date"],
                    meta["next_pay_date"],
                    meta["forward_yield"],
                    now_iso,
                ),
            )
            updated += 1
    return {"updated": updated}


# ---------------------------------------------------------------------------
# Reports Board helpers: daily price + SMAs, symbol news, income estimator
# ---------------------------------------------------------------------------

_DAILY_HISTORY_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_NEWS_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_CACHE_TTL_SECONDS = 900.0  # 15 minutes


def _rolling_sma(closes: list[tuple[str, float]], window: int) -> list[dict[str, Any]]:
    if len(closes) < window:
        return []
    out: list[dict[str, Any]] = []
    running = sum(c for _, c in closes[:window])
    out.append({"date": closes[window - 1][0], "value": round(running / window, 4)})
    for i in range(window, len(closes)):
        running += closes[i][1] - closes[i - window][1]
        out.append({"date": closes[i][0], "value": round(running / window, 4)})
    return out


def fetch_yahoo_daily_history(symbol: str, range_str: str = "2y") -> dict[str, Any]:
    """Fetch daily split-adjusted closes, 50/100/200-day SMAs, 52W range, and ex-div events."""
    sym = symbol.strip().upper()
    if not sym:
        return {}
    cache_key = f"{sym}:{range_str}"
    now_mono = time.monotonic()
    cached = _DAILY_HISTORY_CACHE.get(cache_key)
    if cached and (now_mono - cached[0]) < _CACHE_TTL_SECONDS:
        return cached[1]

    ysym = urllib.parse.quote(_yahoo_ticker(sym))
    hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]
    data = None
    for host in hosts:
        url = (
            f"https://{host}/v8/finance/chart/{ysym}"
            f"?range={urllib.parse.quote(range_str)}&interval=1d&events=div"
        )
        req = urllib.request.Request(url, headers=_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            break
        except Exception:
            continue

    daily_pairs: list[tuple[str, float]] = []
    ex_divs: list[dict[str, Any]] = []

    if data:
        res_list = (data.get("chart") or {}).get("result") or []
        if res_list:
            res = res_list[0]
            timestamps = res.get("timestamp") or []
            quote = ((res.get("indicators") or {}).get("quote") or [{}])[0]
            closes_raw = quote.get("close") or []
            seen_dates: dict[str, float] = {}
            for ts, c in zip(timestamps, closes_raw):
                if ts is None or c is None:
                    continue
                try:
                    d_str = _yahoo_bar_to_et_date(int(ts)).isoformat()
                    val = float(c)
                    if val > 0:
                        seen_dates[d_str] = round(val, 4)
                except Exception:
                    continue
            daily_pairs = sorted(seen_dates.items(), key=lambda x: x[0])

            div_events = ((res.get("events") or {}).get("dividends") or {}).values()
            for ev in div_events:
                try:
                    ts = int(ev.get("date"))
                    amt = float(ev.get("amount") or 0.0)
                    if amt > 0:
                        ex_divs.append({
                            "date": _yahoo_bar_to_et_date(ts).isoformat(),
                            "amount": round(amt, 6),
                        })
                except Exception:
                    continue
            ex_divs.sort(key=lambda x: x["date"])

    # Fallback to local market_dividends / market_quotes if Yahoo returned nothing
    if not daily_pairs:
        with db.get_conn() as conn:
            q_row = conn.execute(
                "SELECT price, updated_at FROM market_quotes WHERE symbol = ?",
                (sym,),
            ).fetchone()
            if q_row and q_row["price"]:
                d_str = str(q_row["updated_at"] or config.now_eastern().date().isoformat())[:10]
                daily_pairs = [(d_str, round(float(q_row["price"]), 4))]
    if not ex_divs:
        with db.get_conn() as conn:
            d_rows = conn.execute(
                "SELECT ex_date, amount FROM market_dividends WHERE symbol = ? ORDER BY ex_date ASC",
                (sym,),
            ).fetchall()
            ex_divs = [
                {"date": r["ex_date"], "amount": round(float(r["amount"]), 6)}
                for r in d_rows
                if float(r["amount"] or 0.0) > 0
            ]

    latest_close = daily_pairs[-1][1] if daily_pairs else None
    close_date = daily_pairs[-1][0] if daily_pairs else None

    # 52-week high/low over last 365 calendar days
    w52_low = None
    w52_low_date = None
    w52_high = None
    w52_high_date = None
    if daily_pairs:
        cutoff_52w = (date.fromisoformat(daily_pairs[-1][0]) - timedelta(days=365)).isoformat()
        w52_pairs = [(d, c) for d, c in daily_pairs if d >= cutoff_52w] or daily_pairs
        low_pair = min(w52_pairs, key=lambda x: x[1])
        high_pair = max(w52_pairs, key=lambda x: x[1])
        w52_low, w52_low_date = low_pair[1], low_pair[0]
        w52_high, w52_high_date = high_pair[1], high_pair[0]

    sma50 = _rolling_sma(daily_pairs, 50)
    sma100 = _rolling_sma(daily_pairs, 100)
    sma200 = _rolling_sma(daily_pairs, 200)

    payload = {
        "symbol": sym,
        "latest_close": latest_close,
        "close_date": close_date,
        "week52_low": w52_low,
        "week52_low_date": w52_low_date,
        "week52_high": w52_high,
        "week52_high_date": w52_high_date,
        "daily_closes": [{"date": d, "close": c} for d, c in daily_pairs],
        "sma50": sma50,
        "sma100": sma100,
        "sma200": sma200,
        "latest_sma50": sma50[-1]["value"] if sma50 else None,
        "latest_sma100": sma100[-1]["value"] if sma100 else None,
        "latest_sma200": sma200[-1]["value"] if sma200 else None,
        "ex_div_events": ex_divs,
    }
    if daily_pairs:
        _DAILY_HISTORY_CACHE[cache_key] = (now_mono, payload)
    return payload


def fetch_symbol_news(symbol: str, limit: int = 12) -> list[dict[str, Any]]:
    """Fetch recent market news headlines for a ticker from Yahoo Finance search API."""
    sym = symbol.strip().upper()
    if not sym:
        return []
    now_mono = time.monotonic()
    cached = _NEWS_CACHE.get(sym)
    if cached and (now_mono - cached[0]) < _CACHE_TTL_SECONDS:
        return cached[1][:limit]

    ysym = urllib.parse.quote(_yahoo_ticker(sym))
    hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]
    items: list[dict[str, Any]] = []
    for host in hosts:
        url = f"https://{host}/v1/finance/search?q={ysym}&quotesCount=0&newsCount={max(limit, 12)}"
        req = urllib.request.Request(url, headers=_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            for n in data.get("news") or []:
                title = (n.get("title") or "").strip()
                link = (n.get("link") or "").strip()
                if not title or not link:
                    continue
                pub_ts = n.get("providerPublishTime")
                pub_iso = None
                if pub_ts:
                    try:
                        pub_iso = datetime.fromtimestamp(int(pub_ts), timezone.utc).astimezone(config.eastern_tz()).isoformat()
                    except Exception:
                        pub_iso = None
                items.append({
                    "title": title,
                    "publisher": (n.get("publisher") or urllib.parse.urlparse(link).netloc or "Market News").strip(),
                    "published_at": pub_iso,
                    "url": link,
                })
            break
        except Exception:
            continue

    items.sort(key=lambda x: x.get("published_at") or "", reverse=True)
    if items:
        _NEWS_CACHE[sym] = (now_mono, items)
    return items[:limit]


def estimate_dividend_income(symbol: str, mode: str = "amount", value: float = 10000.0) -> dict[str, Any]:
    """Estimate trailing-12-month dividend income for a ticker by dollar amount or share count."""
    sym = symbol.strip().upper()
    if not sym:
        raise ValueError("Symbol is required.")

    hist = fetch_yahoo_daily_history(sym, "2y")
    latest_close = hist.get("latest_close")
    close_date = hist.get("close_date")
    if not latest_close or latest_close <= 0:
        raise ValueError(f"Could not find a recent market close for {sym}.")

    ref_date = date.fromisoformat(close_date) if close_date else config.now_eastern().date()
    cutoff = (ref_date - timedelta(days=365)).isoformat()
    ttm_divs = [d for d in (hist.get("ex_div_events") or []) if d["date"] > cutoff]
    payment_count = len(ttm_divs)
    ttm_dps = round(sum(float(d["amount"]) for d in ttm_divs), 6)

    if mode == "shares":
        shares = max(0.0, float(value or 0.0))
    else:
        amt = max(0.0, float(value or 0.0))
        shares = float(int(amt // latest_close)) if latest_close > 0 else 0.0

    cost = round(shares * latest_close, 2)
    annual_income = round(shares * ttm_dps, 2)
    per_payment = round(annual_income / payment_count, 2) if payment_count > 0 else 0.0
    ttm_yield_pct = round((ttm_dps / latest_close) * 100.0, 2) if latest_close > 0 else 0.0

    if payment_count >= 45:
        cadence_label = "Weekly"
    elif payment_count >= 10:
        cadence_label = "Monthly"
    elif payment_count >= 3:
        cadence_label = "Quarterly"
    elif payment_count == 2:
        cadence_label = "Semi-Annual"
    elif payment_count == 1:
        cadence_label = "Annual"
    else:
        cadence_label = "None"

    return {
        "symbol": sym,
        "mode": "shares" if mode == "shares" else "amount",
        "input_value": round(float(value or 0.0), 4),
        "latest_close": round(float(latest_close), 4),
        "close_date": close_date,
        "shares": round(shares, 4),
        "cost": cost,
        "annual_income": annual_income,
        "per_payment": per_payment,
        "payment_count": payment_count,
        "cadence_label": cadence_label,
        "ttm_dps": round(ttm_dps, 4),
        "ttm_yield_pct": ttm_yield_pct,
    }


def fetch_watchlist_symbol_metrics(symbol: str) -> dict[str, Any] | None:
    """Fetch live price, 52W range, % off 52W high, TTM yield, and 52W weekly sparkline."""
    sym = symbol.strip().upper()
    if not sym:
        return None
    ysym = urllib.parse.quote(_yahoo_ticker(sym))
    res, _ = _fetch_yahoo_chart(ysym, "range=1y&interval=1d&events=div")
    if not res:
        return None

    meta = res.get("meta") or {}
    timestamps = res.get("timestamp") or []
    quote = ((res.get("indicators") or {}).get("quote") or [{}])[0]
    closes_raw = quote.get("close") or []
    highs_raw = quote.get("high") or []
    lows_raw = quote.get("low") or []

    daily_bars: list[tuple[date, float]] = []
    high_vals: list[float] = []
    low_vals: list[float] = []
    for ts, c, h, l in zip(timestamps, closes_raw, highs_raw, lows_raw):
        if ts is None:
            continue
        bar_date = datetime.fromtimestamp(int(ts), timezone.utc).astimezone(config.eastern_tz()).date()
        if c is not None and float(c) > 0:
            cf = float(c)
            if daily_bars and daily_bars[-1][0] == bar_date:
                daily_bars[-1] = (bar_date, cf)
            else:
                daily_bars.append((bar_date, cf))
        if h is not None and float(h) > 0:
            high_vals.append(float(h))
        if l is not None and float(l) > 0:
            low_vals.append(float(l))

    reg_price = meta.get("regularMarketPrice")
    price = float(reg_price) if reg_price is not None and float(reg_price) > 0 else (daily_bars[-1][1] if daily_bars else None)
    if price is None or price <= 0:
        return None

    prev_close = meta.get("regularMarketPreviousClose") or meta.get("previousClose")
    if prev_close is not None:
        prev_close = float(prev_close)
    elif len(daily_bars) >= 2:
        reg_time = meta.get("regularMarketTime")
        reg_date = (
            datetime.fromtimestamp(reg_time, timezone.utc).astimezone(config.eastern_tz()).date()
            if reg_time
            else daily_bars[-1][0]
        )
        prev_close = daily_bars[-2][1] if daily_bars[-1][0] == reg_date else daily_bars[-1][1]
    elif daily_bars:
        prev_close = daily_bars[0][1]
    else:
        prev_close = price

    if _is_extended_hours_et():
        ext_res, _ = _fetch_yahoo_chart(ysym, "range=1d&interval=5m&includePrePost=true")
        if ext_res:
            ext_price, ext_prev, _, _ = _extract_prepost_quote(ext_res)
            if ext_price is not None and ext_price > 0:
                price = ext_price
            if ext_prev is not None and meta.get("regularMarketPreviousClose") is None:
                prev_close = ext_prev

    if not prev_close or prev_close <= 0:
        prev_close = price

    day_change = round(price - prev_close, 4)
    day_change_pct = round((day_change / prev_close * 100.0) if prev_close > 0 else 0.0, 4)

    close_vals = [c for _, c in daily_bars]
    w52_candidates_high = high_vals or close_vals
    w52_candidates_low = low_vals or close_vals
    meta_high = meta.get("fiftyTwoWeekHigh")
    meta_low = meta.get("fiftyTwoWeekLow")

    week52_high = max(w52_candidates_high) if w52_candidates_high else price
    week52_low = min(w52_candidates_low) if w52_candidates_low else price
    if meta_high is not None and float(meta_high) > 0:
        week52_high = max(week52_high, float(meta_high))
    if meta_low is not None and float(meta_low) > 0:
        week52_low = min(week52_low, float(meta_low))
    week52_high = max(week52_high, price)
    week52_low = min(week52_low, price)

    pct_from_high = round(((price - week52_high) / week52_high) * 100.0, 2) if week52_high > 0 else None

    # Weekly downsample (~52 points) for sparkline
    weekly_map: dict[tuple[int, int], tuple[date, float]] = {}
    for d, c in daily_bars:
        iso = d.isocalendar()
        weekly_map[(iso.year, iso.week)] = (d, c)
    sparkline = [
        {"date": d.isoformat(), "close": round(c, 4)}
        for _, (d, c) in sorted(weekly_map.items(), key=lambda kv: kv[1][0])
    ][-53:]

    # Trailing 12M dividend yield from Yahoo dividend events
    today_et = config.now_eastern().date()
    cutoff_1y = today_et - timedelta(days=365)
    divs_raw = ((res.get("events") or {}).get("dividends") or {}).values()
    ttm_dps = 0.0
    for ev in divs_raw:
        ev_ts = ev.get("date")
        ev_amt = ev.get("amount")
        if ev_ts is None or ev_amt is None:
            continue
        try:
            amt = float(ev_amt)
            if amt <= 0:
                continue
            ev_date = datetime.fromtimestamp(int(ev_ts), timezone.utc).astimezone(config.eastern_tz()).date()
            if ev_date >= cutoff_1y:
                ttm_dps += amt
        except Exception:
            continue
    forward_yield = round((ttm_dps / price) * 100.0, 2) if (ttm_dps > 0 and price > 0) else 0.0

    return {
        "symbol": sym,
        "name": meta.get("longName") or meta.get("shortName") or "",
        "price": round(price, 4),
        "prev_close": round(prev_close, 4),
        "day_change": day_change,
        "day_change_pct": day_change_pct,
        "week52_high": round(week52_high, 4),
        "week52_low": round(week52_low, 4),
        "pct_from_high": pct_from_high,
        "forward_yield": forward_yield,
        "sparkline": sparkline,
        "updated_at": config.utc_iso(),
    }
