"""Yahoo Finance market quotes & dividend metadata enrichment service."""

from __future__ import annotations

import email.utils
import json
import re
import statistics
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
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

    closes: dict[str, float] = {}
    result_list = ((data.get("chart") or {}).get("result") or []) if data else []
    if result_list:
        res = result_list[0]
        timestamps = res.get("timestamp") or []
        closes_raw = ((res.get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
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
    if not closes:
        t_map = fetch_tiingo_monthly_closes(symbol, years=5)
        closes = {mk: v["close"] for mk, v in t_map.items() if v.get("close", 0) > 0}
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

    tiingo_rescued = 0
    finnhub_rescued = 0
    if failed:
        t_batch = fetch_tiingo_iex_batch_quotes(failed)
        if t_batch:
            still_failed: list[str] = []
            for sym in failed:
                if sym in t_batch:
                    results[sym] = t_batch[sym]
                    tiingo_rescued += 1
                else:
                    still_failed.append(sym)
            failed = still_failed

    if failed:
        fh_targets = failed[:10]
        remaining_after = failed[10:]
        still_failed_fh: list[str] = []
        for sym in fh_targets:
            fq = fetch_finnhub_quote(sym)
            if fq:
                results[sym] = fq
                finnhub_rescued += 1
            else:
                still_failed_fh.append(sym)
        failed = still_failed_fh + remaining_after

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
        # Only update sync timestamps and snapshots when at least one quote actually refreshed.
        if results:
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

    if results:
        db.set_setting("last_market_sync_at", now_iso)
    duration_ms = int((time.monotonic() - t0) * 1000)
    status = "success" if not failed else ("warning" if results else "error")
    mode_lbl = "extended/intraday quotes" if fast else "quotes & dividends"
    msg = f"Refreshed {mode_lbl} for {len(results)}/{len(target_symbols)} symbols"
    if tiingo_rescued or finnhub_rescued:
        parts_r: list[str] = []
        if tiingo_rescued:
            parts_r.append(f"{tiingo_rescued} Tiingo IEX")
        if finnhub_rescued:
            parts_r.append(f"{finnhub_rescued} Finnhub")
        msg += f" (rescued: {', '.join(parts_r)})"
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
_NEWS_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_SEARCH_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_VOLATILITY_CACHE: tuple[float, dict[str, Any]] | None = None
_CACHE_TTL_SECONDS = 900.0  # 15 minutes
_SEARCH_CACHE_TTL_SECONDS = 300.0  # 5 minutes

FINNHUB_PROFILE_CACHE_KEY = "finnhub_profile_cache_v1"
PROFILE_CACHE_TTL_SECONDS = 30 * 86400  # 30 days

_PROVIDER_LOCK = threading.Lock()
_PROVIDER_CALLS: dict[str, list[float]] = {"tiingo": [], "finnhub": []}
TIINGO_MAX_PER_HOUR = 40   # 20% buffer under Starter cap (50/hr)
TIINGO_MAX_PER_DAY = 800   # 20% buffer under Starter cap (1,000/day)
FINNHUB_MAX_PER_MIN = 48   # 20% buffer under Free cap (60/min)

_ETF_UNDERLYING_MAP: dict[str, dict[str, Any]] = {
    **{
        s: {"ticker": "QQQ", "query": "Nasdaq 100 OR QQQ", "label": "Nasdaq-100 (QQQ)"}
        for s in ("QQQI", "JEPQ", "GPIQ", "TDAQ", "QDTE", "YMAG")
    },
    **{
        s: {"ticker": "SPY", "query": "S&P 500 OR SPY", "label": "S&P 500 (SPY)"}
        for s in ("SPYI", "JEPI", "GPIX", "XPAY", "XDTE", "ISPY", "FEPI")
    },
    **{
        s: {"ticker": "IWM", "query": "Russell 2000 OR IWM", "label": "Russell 2000 (IWM)"}
        for s in ("IWMI", "RDTE", "IWM")
    },
    **{
        s: {
            "ticker": "SGOV",
            "query": "Treasury bills OR Federal Reserve rates",
            "label": "T-Bills & Fed Rates",
            "use_market_news": True,
        }
        for s in ("SGOV", "CSHI", "USFR", "BIL", "SHV", "TBIL", "CLIP")
    },
    **{
        s: {"ticker": "IBIT", "query": "Bitcoin ETF OR crypto market", "label": "Bitcoin & Crypto"}
        for s in ("BTCI", "BLOX", "BITO", "YBIT", "CONY", "MSTY")
    },
    **{
        s: {"ticker": "SMH", "query": "semiconductor stocks OR NVDA", "label": "Semiconductors (SMH)"}
        for s in ("CHPY", "SMH", "SOXX", "SOXL")
    },
    **{
        s: {"ticker": "SCHD", "query": "dividend ETF OR dividend stocks", "label": "Dividend Equities"}
        for s in ("SCHD", "VYM", "DGRO", "DIVO", "VIG")
    },
    **{
        s: {"ticker": "GLD", "query": "gold price OR gold ETF", "label": "Gold (GLD)"}
        for s in ("IAUI", "GLD", "GLDM", "GDX")
    },
}


def _mask_api_key(raw: str) -> str:
    val = (raw or "").strip()
    if not val:
        return ""
    if len(val) >= 6:
        return f"••••{val[-4:]}"
    return "••••"


def _prune_provider_calls(provider: str, now_ts: float) -> list[float]:
    window = 86400.0 if provider == "tiingo" else 60.0
    cutoff = now_ts - window
    kept = [t for t in _PROVIDER_CALLS.get(provider, []) if t >= cutoff]
    _PROVIDER_CALLS[provider] = kept
    return kept


def _can_call_provider(provider: str) -> bool:
    now_ts = time.time()
    with _PROVIDER_LOCK:
        kept = _prune_provider_calls(provider, now_ts)
        if provider == "tiingo":
            hr_cutoff = now_ts - 3600.0
            hr_cnt = sum(1 for t in kept if t >= hr_cutoff)
            return hr_cnt < TIINGO_MAX_PER_HOUR and len(kept) < TIINGO_MAX_PER_DAY
        if provider == "finnhub":
            return len(kept) < FINNHUB_MAX_PER_MIN
        return False


def _record_provider_call(provider: str) -> None:
    now_ts = time.time()
    with _PROVIDER_LOCK:
        kept = _prune_provider_calls(provider, now_ts)
        kept.append(now_ts)


def _is_provider_key_env(provider: str) -> bool:
    if provider == "tiingo":
        return bool((config.TIINGO_API_KEY or "").strip())
    if provider == "finnhub":
        return bool((config.FINNHUB_API_KEY or "").strip())
    return False


def _get_provider_key(provider: str) -> str:
    if provider == "tiingo":
        env_k = (config.TIINGO_API_KEY or "").strip()
        return env_k if env_k else (db.get_setting("tiingo_api_key", "") or "").strip()
    if provider == "finnhub":
        env_k = (config.FINNHUB_API_KEY or "").strip()
        return env_k if env_k else (db.get_setting("finnhub_api_key", "") or "").strip()
    return ""


def get_api_providers_status() -> dict[str, Any]:
    """Return masked configuration and live sliding-window quota status for optional API keys."""
    tiingo_raw = _get_provider_key("tiingo")
    finnhub_raw = _get_provider_key("finnhub")
    tiingo_flag = (db.get_setting("tiingo_news_enabled", "auto") or "auto").strip().lower()
    if not tiingo_raw:
        t_news_status = "untested"
    elif tiingo_flag == "true":
        t_news_status = "enabled"
    elif tiingo_flag == "false":
        t_news_status = "starter_only"
    else:
        t_news_status = "untested"

    now_ts = time.time()
    with _PROVIDER_LOCK:
        t_calls = list(_prune_provider_calls("tiingo", now_ts))
        f_calls = list(_prune_provider_calls("finnhub", now_ts))
    hr_cutoff = now_ts - 3600.0
    t_used_hr = sum(1 for t in t_calls if t >= hr_cutoff)
    return {
        "tiingo": {
            "connected": bool(tiingo_raw),
            "managed_by_env": _is_provider_key_env("tiingo"),
            "masked_key": _mask_api_key(tiingo_raw),
            "news_status": t_news_status,
            "used_hour": t_used_hr,
            "limit_hour": TIINGO_MAX_PER_HOUR,
            "used_day": len(t_calls),
            "limit_day": TIINGO_MAX_PER_DAY,
        },
        "finnhub": {
            "connected": bool(finnhub_raw),
            "managed_by_env": _is_provider_key_env("finnhub"),
            "masked_key": _mask_api_key(finnhub_raw),
            "used_min": len(f_calls),
            "limit_min": FINNHUB_MAX_PER_MIN,
        },
    }


def save_api_provider_keys(
    tiingo_key: str | None = None,
    finnhub_key: str | None = None,
) -> dict[str, Any]:
    """Persist or clear optional Tiingo / Finnhub API keys without touching omitted providers."""
    if tiingo_key is not None:
        clean_t = str(tiingo_key).strip()
        old_t = _get_provider_key("tiingo")
        db.set_setting("tiingo_api_key", clean_t)
        if clean_t != old_t:
            db.set_setting("tiingo_news_enabled", "auto")
    if finnhub_key is not None:
        db.set_setting("finnhub_api_key", str(finnhub_key).strip())
    _NEWS_CACHE.clear()
    return get_api_providers_status()


def test_api_provider_key(provider: str, key_override: str | None = None) -> dict[str, Any]:
    """Validate a Tiingo or Finnhub API key and detect Tiingo News tier support."""
    prov = (provider or "").strip().lower()
    if prov not in ("tiingo", "finnhub"):
        raise ValueError("Provider must be 'tiingo' or 'finnhub'.")
    key = (key_override or "").strip() or _get_provider_key(prov)
    if not key:
        raise ValueError(f"Enter or save a {prov.title()} API key first.")

    if prov == "tiingo":
        test_url = f"https://api.tiingo.com/api/test?token={urllib.parse.quote(key)}"
        req = urllib.request.Request(test_url, headers=_HEADERS)
        _record_provider_call("tiingo")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise ValueError("Tiingo rejected this API key (HTTP 401/403).") from exc
            if exc.code == 429:
                raise ValueError("Tiingo rate limit reached (HTTP 429). Wait before retrying.") from exc
            raise ValueError(f"Tiingo test failed (HTTP {exc.code}).") from exc
        except Exception as exc:
            raise ValueError(f"Could not reach Tiingo API: {exc}") from exc

        msg_ok = str(data.get("message") or "Authenticated") if isinstance(data, dict) else "Authenticated"
        news_supported = False
        plan_note = "Starter Free (EOD + IEX; News requires paid tier)"
        probe_url = f"https://api.tiingo.com/tiingo/news?tickers=SPY&limit=1&token={urllib.parse.quote(key)}"
        probe_req = urllib.request.Request(probe_url, headers=_HEADERS)
        _record_provider_call("tiingo")
        try:
            with urllib.request.urlopen(probe_req, timeout=10) as resp:
                if resp.status == 200:
                    news_supported = True
                    plan_note = "Power+ (EOD + IEX + News)"
                    if not (key_override or "").strip():
                        db.set_setting("tiingo_news_enabled", "true")
        except urllib.error.HTTPError as exc:
            if exc.code in (402, 403):
                news_supported = False
                if not (key_override or "").strip():
                    db.set_setting("tiingo_news_enabled", "false")
            elif exc.code == 429:
                plan_note = "Key valid (News probe hit rate limit)"
        except Exception:
            plan_note = "Key valid (News endpoint unreachable)"

        return {
            "ok": True,
            "provider": "tiingo",
            "news_supported": news_supported,
            "plan_note": plan_note,
            "message": f"Tiingo connected ({msg_ok}) — {plan_note}.",
            "market_providers": get_api_providers_status(),
        }

    # Finnhub validation
    q_url = f"https://finnhub.io/api/v1/quote?symbol=SPY&token={urllib.parse.quote(key)}"
    req = urllib.request.Request(q_url, headers=_HEADERS)
    _record_provider_call("finnhub")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            raise ValueError("Finnhub rejected this API key (HTTP 401/403).") from exc
        if exc.code == 429:
            raise ValueError("Finnhub rate limit reached (HTTP 429). Wait a minute and retry.") from exc
        raise ValueError(f"Finnhub test failed (HTTP {exc.code}).") from exc
    except Exception as exc:
        raise ValueError(f"Could not reach Finnhub API: {exc}") from exc

    if isinstance(data, dict) and data.get("error"):
        raise ValueError(f"Finnhub error: {data['error']}")
    price_val = data.get("c") if isinstance(data, dict) else None
    plan_note = "Free / Standard (60 req/min · Company & Market News)"
    px_msg = f"SPY quote ${float(price_val):.2f}" if isinstance(price_val, (int, float)) and price_val > 0 else "API responded"
    return {
        "ok": True,
        "provider": "finnhub",
        "plan_note": plan_note,
        "message": f"Finnhub connected ({px_msg}) — {plan_note}.",
        "market_providers": get_api_providers_status(),
    }


def _fetch_tiingo_eod_history(symbol: str, years: int = 2) -> tuple[list[tuple[str, float]], list[dict[str, Any]]]:
    """Fallback daily split-adjusted history & divCash events from Tiingo EOD API."""
    sym = (symbol or "").strip().upper()
    if not sym or sym.startswith("^"):
        return [], []

    key = _get_provider_key("tiingo")
    if not key or not _can_call_provider("tiingo"):
        return [], []

    start_d = (config.now_eastern().date() - timedelta(days=365 * max(1, years) + 14)).isoformat()
    tsym = urllib.parse.quote(sym.replace(".", "-"))
    url = f"https://api.tiingo.com/tiingo/daily/{tsym}/prices?startDate={start_d}&token={urllib.parse.quote(key)}"
    req = urllib.request.Request(url, headers=_HEADERS)
    _record_provider_call("tiingo")
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        if not isinstance(rows, list):
            return [], []

        pairs: list[tuple[str, float]] = []
        divs: list[dict[str, Any]] = []
        for r in rows:
            d_str = str(r.get("date") or "")[:10]
            px = r.get("adjClose") if r.get("adjClose") is not None else r.get("close")
            if d_str and px is not None:
                try:
                    fv = float(px)
                    if fv > 0:
                        pairs.append((d_str, round(fv, 4)))
                except Exception:
                    pass
            dc = r.get("divCash")
            if d_str and dc is not None:
                try:
                    dv = float(dc)
                    if dv > 0:
                        divs.append({"date": d_str, "amount": round(dv, 6)})
                except Exception:
                    pass
        pairs.sort(key=lambda x: x[0])
        divs.sort(key=lambda x: x["date"])
        return pairs, divs
    except Exception:
        return [], []


def fetch_tiingo_iex_batch_quotes(symbols: list[str]) -> dict[str, dict[str, Any]]:
    """Fetch live US prices for up to 100 symbols in ONE Tiingo IEX batch request."""
    clean = sorted({str(s).strip().upper() for s in (symbols or []) if s and str(s).strip() and not str(s).startswith("^")})
    if not clean:
        return {}
    key = _get_provider_key("tiingo")
    if not key or not _can_call_provider("tiingo"):
        return {}

    out: dict[str, dict[str, Any]] = {}
    for start in range(0, len(clean), 100):
        chunk = clean[start : start + 100]
        if not _can_call_provider("tiingo"):
            break
        tickers_param = ",".join(s.replace(".", "-") for s in chunk)
        url = f"https://api.tiingo.com/iex/?tickers={urllib.parse.quote(tickers_param)}&token={urllib.parse.quote(key)}"
        req = urllib.request.Request(url, headers=_HEADERS)
        _record_provider_call("tiingo")
        try:
            with urllib.request.urlopen(req, timeout=12) as resp:
                rows = json.loads(resp.read().decode("utf-8"))
            if not isinstance(rows, list):
                continue
            orig_map = {s.replace(".", "-"): s for s in chunk}
            for r in rows:
                t_raw = str(r.get("ticker") or "").strip().upper()
                sym = orig_map.get(t_raw, t_raw)
                px = r.get("tngoLast") or r.get("last") or r.get("mid") or r.get("prevClose")
                if px is None:
                    continue
                try:
                    price = float(px)
                    if price <= 0:
                        continue
                    prev_raw = r.get("prevClose")
                    prev_close = float(prev_raw) if (prev_raw is not None and float(prev_raw) > 0) else price
                except Exception:
                    continue
                day_chg = round(price - prev_close, 4)
                day_chg_pct = round((day_chg / prev_close * 100.0) if prev_close > 0 else 0.0, 4)
                out[sym] = {
                    "symbol": sym,
                    "name": "",
                    "price": round(price, 4),
                    "prev_close": round(prev_close, 4),
                    "day_change": day_chg,
                    "day_change_pct": day_chg_pct,
                    "currency": "USD",
                    "dividends": [],
                    "source": "tiingo_iex",
                }
        except Exception:
            continue
    return out


def fetch_finnhub_quote(symbol: str) -> dict[str, Any] | None:
    """Fetch a single real-time US quote from Finnhub /api/v1/quote."""
    sym = (symbol or "").strip().upper()
    if not sym or sym.startswith("^"):
        return None
    key = _get_provider_key("finnhub")
    if not key or not _can_call_provider("finnhub"):
        return None
    url = f"https://finnhub.io/api/v1/quote?symbol={urllib.parse.quote(_yahoo_ticker(sym))}&token={urllib.parse.quote(key)}"
    req = urllib.request.Request(url, headers=_HEADERS)
    _record_provider_call("finnhub")
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if not isinstance(data, dict):
            return None
        c = data.get("c")
        if c is None or float(c) <= 0:
            return None
        price = float(c)
        pc = data.get("pc")
        prev_close = float(pc) if (pc is not None and float(pc) > 0) else price
        day_chg = round(price - prev_close, 4)
        day_chg_pct = round((day_chg / prev_close * 100.0) if prev_close > 0 else 0.0, 4)
        return {
            "symbol": sym,
            "name": "",
            "price": round(price, 4),
            "prev_close": round(prev_close, 4),
            "day_change": day_chg,
            "day_change_pct": day_chg_pct,
            "currency": "USD",
            "dividends": [],
            "source": "finnhub",
        }
    except Exception:
        return None


def fetch_tiingo_monthly_closes(symbol: str, years: int = 5) -> dict[str, dict[str, float]]:
    """Fetch split-adjusted monthly closes + dividend totals from Tiingo EOD API."""
    sym = (symbol or "").strip().upper()
    if not sym or sym.startswith("^"):
        return {}
    key = _get_provider_key("tiingo")
    if not key or not _can_call_provider("tiingo"):
        return {}
    start_d = (config.now_eastern().date() - timedelta(days=365 * max(1, years) + 31)).isoformat()
    tsym = urllib.parse.quote(sym.replace(".", "-"))
    url = (
        f"https://api.tiingo.com/tiingo/daily/{tsym}/prices"
        f"?startDate={start_d}&resampleFreq=monthly&token={urllib.parse.quote(key)}"
    )
    req = urllib.request.Request(url, headers=_HEADERS)
    _record_provider_call("tiingo")
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        if not isinstance(rows, list):
            return {}
        out: dict[str, dict[str, float]] = {}
        for r in rows:
            d_str = str(r.get("date") or "")[:7]
            px = r.get("adjClose") if r.get("adjClose") is not None else r.get("close")
            if not d_str or px is None:
                continue
            try:
                val = float(px)
                if val <= 0:
                    continue
                dv = float(r.get("divCash") or 0.0)
                out[d_str] = {"close": round(val, 4), "div": round(max(0.0, dv), 6)}
            except Exception:
                continue
        return out
    except Exception:
        return {}


def _normalize_finnhub_sector(industry: str) -> str:
    txt = (industry or "").strip().lower()
    if not txt:
        return ""
    rules = [
        (("semiconductor", "software", "technology", "it services", "computer", "hardware"), "Technology"),
        (("bank", "financial", "insurance", "capital markets", "asset management", "credit"), "Financials"),
        (("health", "biotech", "pharma", "medical", "life sciences"), "Healthcare"),
        (("energy", "oil", "gas", "petroleum", "pipeline"), "Energy"),
        (("utility", "utilities", "electric", "water"), "Utilities"),
        (("real estate", "reit", "property"), "Real Estate / REIT"),
        (("media", "communication", "telecom", "entertainment", "interactive"), "Communication Services"),
        (("retail", "auto", "apparel", "hotel", "restaurant", "consumer discretionary", "leisure"), "Consumer Discretionary"),
        (("food", "beverage", "household", "tobacco", "consumer products", "grocery"), "Consumer Staples"),
        (("aerospace", "defense", "industrial", "machinery", "building", "transport", "airline", "logistics"), "Industrials"),
        (("chemical", "mining", "metal", "steel", "paper", "material"), "Materials"),
    ]
    for keys, label in rules:
        if any(k in txt for k in keys):
            return label
    return industry.strip()[:40]


def get_finnhub_profiles(symbols: list[str], max_live: int = 8) -> dict[str, dict[str, Any]]:
    """Return 30-day cached Finnhub profile2 sector/region data for stock tickers."""
    clean = sorted({str(s).strip().upper() for s in (symbols or []) if s and str(s).strip() and not str(s).startswith("^")})
    if not clean:
        return {}
    now_ts = time.time()
    cache: dict[str, dict[str, Any]] = {}
    try:
        raw = db.get_setting(FINNHUB_PROFILE_CACHE_KEY, "")
        if raw:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                cache = parsed
    except Exception:
        cache = {}

    out: dict[str, dict[str, Any]] = {}
    missing: list[str] = []
    for sym in clean:
        entry = cache.get(sym)
        if isinstance(entry, dict) and (now_ts - float(entry.get("fetched_ts") or 0.0)) < PROFILE_CACHE_TTL_SECONDS:
            if not entry.get("not_found") and entry.get("sector"):
                out[sym] = entry
        else:
            missing.append(sym)

    key = _get_provider_key("finnhub")
    dirty = False
    if key and missing:
        for sym in missing[:max_live]:
            if not _can_call_provider("finnhub"):
                break
            url = (
                f"https://finnhub.io/api/v1/stock/profile2"
                f"?symbol={urllib.parse.quote(_yahoo_ticker(sym))}&token={urllib.parse.quote(key)}"
            )
            req = urllib.request.Request(url, headers=_HEADERS)
            _record_provider_call("finnhub")
            try:
                with urllib.request.urlopen(req, timeout=8) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                ind = str((data or {}).get("finnhubIndustry") or "").strip() if isinstance(data, dict) else ""
                country = str((data or {}).get("country") or "").strip().upper() if isinstance(data, dict) else ""
                if ind or (isinstance(data, dict) and data.get("name")):
                    sector = _normalize_finnhub_sector(ind) or "Multi-Sector / Thematic"
                    rec = {
                        "name": str(data.get("name") or sym).strip(),
                        "industry": ind,
                        "sector": sector,
                        "country": country,
                        "region": "United States" if country in ("US", "USA", "") else "International",
                        "exchange": str(data.get("exchange") or "").strip(),
                        "market_cap": data.get("marketCapitalization"),
                        "fetched_ts": now_ts,
                    }
                    cache[sym] = rec
                    out[sym] = rec
                else:
                    cache[sym] = {"not_found": True, "fetched_ts": now_ts}
                dirty = True
            except Exception:
                continue

    if dirty:
        try:
            db.set_setting(FINNHUB_PROFILE_CACHE_KEY, json.dumps(cache))
        except Exception:
            pass
    return out


def search_symbols(query: str, limit: int = 8) -> list[dict[str, Any]]:
    """Autocomplete ticker search using Finnhub /search (when configured) with Yahoo Search fallback."""
    q_raw = (query or "").strip()
    if len(q_raw) < 1:
        return []
    q_key = f"{q_raw.upper()}:{limit}"
    now_mono = time.monotonic()
    cached = _SEARCH_CACHE.get(q_key)
    if cached and (now_mono - cached[0]) < _SEARCH_CACHE_TTL_SECONDS:
        return cached[1]

    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    allow_dots = "." in q_raw

    fh_key = _get_provider_key("finnhub")
    if fh_key and _can_call_provider("finnhub"):
        url = f"https://finnhub.io/api/v1/search?q={urllib.parse.quote(q_raw)}&token={urllib.parse.quote(fh_key)}"
        req = urllib.request.Request(url, headers=_HEADERS)
        _record_provider_call("finnhub")
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            for r in (data.get("result") or []) if isinstance(data, dict) else []:
                sym = str(r.get("symbol") or "").strip().upper()
                if not sym or sym in seen or (not allow_dots and "." in sym):
                    continue
                qtype = str(r.get("type") or "Equity").strip()
                if qtype and qtype.lower() not in ("common stock", "etp", "etf", "adr", "equity", "reit", "closed-end fund"):
                    continue
                seen.add(sym)
                items.append({
                    "symbol": sym,
                    "name": str(r.get("description") or sym).strip().title(),
                    "type": "ETF" if "et" in qtype.lower() else qtype,
                    "exchange": "US",
                    "source": "finnhub",
                })
                if len(items) >= limit:
                    break
        except Exception:
            items = []

    if not items:
        url = (
            f"https://query1.finance.yahoo.com/v1/finance/search"
            f"?q={urllib.parse.quote(q_raw)}&quotesCount={max(10, limit)}&newsCount=0"
        )
        req = urllib.request.Request(url, headers=_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            for r in (data.get("quotes") or []) if isinstance(data, dict) else []:
                sym = str(r.get("symbol") or "").strip().upper()
                qtype = str(r.get("quoteType") or "").strip().upper()
                if not sym or sym in seen or (not allow_dots and "." in sym):
                    continue
                if qtype and qtype not in ("EQUITY", "ETF", "MUTUALFUND"):
                    continue
                seen.add(sym)
                items.append({
                    "symbol": sym,
                    "name": str(r.get("shortname") or r.get("longname") or sym).strip(),
                    "type": "ETF" if qtype == "ETF" else ("Fund" if qtype == "MUTUALFUND" else "Stock"),
                    "exchange": str(r.get("exchDisp") or r.get("exchange") or "").strip(),
                    "source": "yahoo",
                })
                if len(items) >= limit:
                    break
        except Exception:
            pass

    if items:
        _SEARCH_CACHE[q_key] = (now_mono, items)
    return items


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

    # Fallback to Tiingo EOD (if key configured & under quota), then local DB
    if not daily_pairs:
        t_pairs, t_divs = _fetch_tiingo_eod_history(sym, years=2)
        if t_pairs:
            daily_pairs = t_pairs
        if not ex_divs and t_divs:
            ex_divs = t_divs

    # Fallback to local market_dividends / market_quotes if Yahoo & Tiingo returned nothing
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


def _parse_rss_datetime_iso(raw_dt: str | None) -> str | None:
    if not raw_dt:
        return None
    try:
        dt = email.utils.parsedate_to_datetime(raw_dt.strip())
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(config.eastern_tz(dt)).isoformat()
    except Exception:
        return None


def _fetch_finnhub_company_news(symbol: str, days: int = 30, limit: int = 12) -> list[dict[str, Any]]:
    key = _get_provider_key("finnhub")
    sym = (symbol or "").strip().upper()
    if not key or not sym or not _can_call_provider("finnhub"):
        return []
    today_d = config.now_eastern().date()
    from_d = (today_d - timedelta(days=max(1, days))).isoformat()
    url = (
        f"https://finnhub.io/api/v1/company-news?symbol={urllib.parse.quote(_yahoo_ticker(sym))}"
        f"&from={from_d}&to={today_d.isoformat()}&token={urllib.parse.quote(key)}"
    )
    req = urllib.request.Request(url, headers=_HEADERS)
    _record_provider_call("finnhub")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        if not isinstance(rows, list):
            return []
        out: list[dict[str, Any]] = []
        for n in rows:
            title = (n.get("headline") or "").strip()
            link = (n.get("url") or "").strip()
            if not title or not link:
                continue
            pub_iso = None
            ts = n.get("datetime")
            if ts:
                try:
                    dt = datetime.fromtimestamp(int(ts), timezone.utc)
                    pub_iso = dt.astimezone(config.eastern_tz(dt)).isoformat()
                except Exception:
                    pub_iso = None
            out.append({
                "title": title,
                "publisher": (n.get("source") or "Finnhub").strip(),
                "published_at": pub_iso,
                "url": link,
                "source": "finnhub",
            })
        out.sort(key=lambda x: x.get("published_at") or "", reverse=True)
        return out[:limit]
    except Exception:
        return []


def _fetch_finnhub_market_news(limit: int = 12) -> list[dict[str, Any]]:
    key = _get_provider_key("finnhub")
    if not key or not _can_call_provider("finnhub"):
        return []
    url = f"https://finnhub.io/api/v1/news?category=general&token={urllib.parse.quote(key)}"
    req = urllib.request.Request(url, headers=_HEADERS)
    _record_provider_call("finnhub")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        if not isinstance(rows, list):
            return []
        out: list[dict[str, Any]] = []
        for n in rows:
            title = (n.get("headline") or "").strip()
            link = (n.get("url") or "").strip()
            if not title or not link:
                continue
            pub_iso = None
            ts = n.get("datetime")
            if ts:
                try:
                    dt = datetime.fromtimestamp(int(ts), timezone.utc)
                    pub_iso = dt.astimezone(config.eastern_tz(dt)).isoformat()
                except Exception:
                    pub_iso = None
            out.append({
                "title": title,
                "publisher": (n.get("source") or "Finnhub").strip(),
                "published_at": pub_iso,
                "url": link,
                "source": "finnhub",
            })
        out.sort(key=lambda x: x.get("published_at") or "", reverse=True)
        return out[:limit]
    except Exception:
        return []


def _fetch_tiingo_news(tickers: list[str], limit: int = 12) -> list[dict[str, Any]]:
    key = _get_provider_key("tiingo")
    flag = (db.get_setting("tiingo_news_enabled", "auto") or "auto").strip().lower()
    clean_syms = [s.strip().upper().replace(".", "-") for s in (tickers or []) if s and s.strip()]
    if not key or flag == "false" or not clean_syms or not _can_call_provider("tiingo"):
        return []
    url = (
        f"https://api.tiingo.com/tiingo/news?tickers={urllib.parse.quote(','.join(clean_syms[:6]))}"
        f"&limit={max(1, min(25, limit))}&sortBy=publishedDate&token={urllib.parse.quote(key)}"
    )
    req = urllib.request.Request(url, headers=_HEADERS)
    _record_provider_call("tiingo")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        if not isinstance(rows, list):
            return []
        out: list[dict[str, Any]] = []
        for n in rows:
            title = (n.get("title") or "").strip()
            link = (n.get("url") or "").strip()
            if not title or not link:
                continue
            pub_raw = (n.get("publishedDate") or "").strip()
            pub_iso = None
            if pub_raw:
                try:
                    dt = datetime.fromisoformat(pub_raw.replace("Z", "+00:00"))
                    pub_iso = dt.astimezone(config.eastern_tz(dt)).isoformat()
                except Exception:
                    pub_iso = None
            pub_name = (n.get("source") or urllib.parse.urlparse(link).netloc or "Tiingo").strip()
            out.append({
                "title": title,
                "publisher": pub_name,
                "published_at": pub_iso,
                "url": link,
                "source": "tiingo",
            })
        if out and flag == "auto":
            try:
                db.set_setting("tiingo_news_enabled", "true")
            except Exception:
                pass
        return out[:limit]
    except urllib.error.HTTPError as exc:
        if exc.code in (402, 403):
            try:
                db.set_setting("tiingo_news_enabled", "false")
            except Exception:
                pass
        return []
    except Exception:
        return []


def _fetch_yahoo_rss_news(symbol: str, limit: int = 12) -> list[dict[str, Any]]:
    sym = (symbol or "").strip().upper()
    if not sym:
        return []
    ysym = urllib.parse.quote(_yahoo_ticker(sym))
    url = f"https://feeds.finance.yahoo.com/rss/2.0/headline?s={ysym}&region=US&lang=en-US"
    req = urllib.request.Request(url, headers=_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            xml_bytes = resp.read()
        root = ET.fromstring(xml_bytes)
        out: list[dict[str, Any]] = []
        for item in root.findall(".//item"):
            title = (item.findtext("title") or "").strip()
            link = (item.findtext("link") or "").strip()
            if not title or not link:
                continue
            pub_iso = _parse_rss_datetime_iso(item.findtext("pubDate"))
            src_el = item.findtext("source")
            pub_name = (src_el or "Yahoo Finance").strip()
            out.append({
                "title": title,
                "publisher": pub_name,
                "published_at": pub_iso,
                "url": link,
                "source": "yahoo_rss",
            })
        out.sort(key=lambda x: x.get("published_at") or "", reverse=True)
        return out[:limit]
    except Exception:
        return []


def _fetch_google_news_rss(query: str, limit: int = 12) -> list[dict[str, Any]]:
    q = (query or "").strip()
    if not q:
        return []
    url = (
        f"https://news.google.com/rss/search?q={urllib.parse.quote(q)}"
        "&hl=en-US&gl=US&ceid=US:en"
    )
    req = urllib.request.Request(url, headers=_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            xml_bytes = resp.read()
        root = ET.fromstring(xml_bytes)
        out: list[dict[str, Any]] = []
        for item in root.findall(".//item"):
            title = (item.findtext("title") or "").strip()
            link = (item.findtext("link") or "").strip()
            if not title or not link:
                continue
            src_el = (item.findtext("source") or "").strip()
            publisher = src_el or "Google News"
            if src_el and title.endswith(f" - {src_el}"):
                title = title[: -(len(src_el) + 3)].strip()
            pub_iso = _parse_rss_datetime_iso(item.findtext("pubDate"))
            out.append({
                "title": title,
                "publisher": publisher,
                "published_at": pub_iso,
                "url": link,
                "source": "google_rss",
            })
        out.sort(key=lambda x: x.get("published_at") or "", reverse=True)
        return out[:limit]
    except Exception:
        return []


def _fetch_yahoo_search_news(symbol: str, limit: int = 12) -> list[dict[str, Any]]:
    sym = (symbol or "").strip().upper()
    if not sym:
        return []
    ysym = urllib.parse.quote(_yahoo_ticker(sym))
    hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]
    for host in hosts:
        url = f"https://{host}/v1/finance/search?q={ysym}&quotesCount=0&newsCount={max(limit, 12)}"
        req = urllib.request.Request(url, headers=_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            out: list[dict[str, Any]] = []
            for n in data.get("news") or []:
                title = (n.get("title") or "").strip()
                link = (n.get("link") or "").strip()
                if not title or not link:
                    continue
                pub_ts = n.get("providerPublishTime")
                pub_iso = None
                if pub_ts:
                    try:
                        dt = datetime.fromtimestamp(int(pub_ts), timezone.utc)
                        pub_iso = dt.astimezone(config.eastern_tz(dt)).isoformat()
                    except Exception:
                        pub_iso = None
                out.append({
                    "title": title,
                    "publisher": (n.get("publisher") or urllib.parse.urlparse(link).netloc or "Yahoo Finance").strip(),
                    "published_at": pub_iso,
                    "url": link,
                    "source": "yahoo",
                })
            out.sort(key=lambda x: x.get("published_at") or "", reverse=True)
            return out[:limit]
        except Exception:
            continue
    return []


def fetch_symbol_news(
    symbol: str,
    limit: int = 12,
    mode: str = "ticker",
    force_refresh: bool = False,
    portfolio_symbols: list[str] | None = None,
) -> dict[str, Any]:
    """Fetch deduplicated, recency-sorted news from Finnhub, Tiingo (if enabled), Yahoo & Google RSS."""
    sym = (symbol or "").strip().upper()
    norm_mode = (mode or "ticker").strip().lower()
    if norm_mode not in ("ticker", "underlying", "portfolio"):
        norm_mode = "ticker"

    top_syms = [s.strip().upper() for s in (portfolio_symbols or []) if s and s.strip()][:5]
    if not top_syms and sym:
        top_syms = [sym]

    if norm_mode == "portfolio":
        cache_key = f"portfolio:{','.join(top_syms)}"
        ctx_label = f"Portfolio ({', '.join(top_syms[:3])})" if top_syms else "Portfolio"
    elif norm_mode == "underlying":
        u_info = _ETF_UNDERLYING_MAP.get(sym)
        cache_key = f"underlying:{sym}"
        ctx_label = f"{sym} → {u_info['label']}" if u_info else f"{sym} & Market"
    else:
        cache_key = f"ticker:{sym}"
        ctx_label = sym or "Market"

    now_mono = time.monotonic()
    if not force_refresh:
        cached = _NEWS_CACHE.get(cache_key)
        if cached and (now_mono - cached[0]) < _CACHE_TTL_SECONDS:
            return cached[1]

    tasks: list[tuple[str, Any, tuple[Any, ...]]] = []
    if norm_mode == "portfolio":
        tasks.append(("finnhub_mkt", _fetch_finnhub_market_news, (10,)))
        for s in top_syms[:2]:
            tasks.append((f"finnhub_{s}", _fetch_finnhub_company_news, (s, 14, 6)))
        if top_syms:
            tasks.append(("tiingo_port", _fetch_tiingo_news, (top_syms, 12)))
        for s in top_syms[:3]:
            tasks.append((f"yrss_{s}", _fetch_yahoo_rss_news, (s, 6)))
        if top_syms:
            g_q = " OR ".join(top_syms[:3]) + " ETF when:14d"
            tasks.append(("grss_port", _fetch_google_news_rss, (g_q, 10)))
    elif norm_mode == "underlying":
        u_info = _ETF_UNDERLYING_MAP.get(sym)
        if u_info and u_info.get("use_market_news"):
            tasks.append(("finnhub_mkt", _fetch_finnhub_market_news, (10,)))
            tasks.append(("grss_und", _fetch_google_news_rss, (f"{u_info['query']} when:14d", 10)))
            if sym:
                tasks.append(("yrss_sym", _fetch_yahoo_rss_news, (sym, 6)))
        elif u_info:
            u_tkr = u_info["ticker"]
            tasks.append(("finnhub_und", _fetch_finnhub_company_news, (u_tkr, 14, 10)))
            tasks.append(("tiingo_und", _fetch_tiingo_news, ([u_tkr], 10)))
            tasks.append(("yrss_und", _fetch_yahoo_rss_news, (u_tkr, 8)))
            tasks.append(("grss_und", _fetch_google_news_rss, (f"{u_info['query']} when:14d", 10)))
        else:
            tasks.append(("finnhub_mkt", _fetch_finnhub_market_news, (10,)))
            q_fb = f"{sym} stock OR market when:14d" if sym else "stock market when:7d"
            tasks.append(("grss_und", _fetch_google_news_rss, (q_fb, 10)))
    else:
        if sym:
            tasks.append(("finnhub_co", _fetch_finnhub_company_news, (sym, 30, 12)))
            tasks.append(("tiingo_co", _fetch_tiingo_news, ([sym], 12)))
            tasks.append(("yrss_co", _fetch_yahoo_rss_news, (sym, 10)))
            tasks.append(("grss_co", _fetch_google_news_rss, (f'"{sym}" ETF OR stock when:30d', 10)))
            tasks.append(("ysearch_co", _fetch_yahoo_search_news, (sym, 10)))

    raw_items: list[dict[str, Any]] = []
    if tasks:
        with ThreadPoolExecutor(max_workers=5) as pool:
            futs = [pool.submit(fn, *args) for _, fn, args in tasks]
            for fut in as_completed(futs):
                try:
                    res = fut.result()
                    if res:
                        raw_items.extend(res)
                except Exception:
                    continue

    # Deduplicate by normalized title & URL, preferring keyed APIs over RSS/search
    source_rank = {"finnhub": 0, "tiingo": 1, "yahoo_rss": 2, "google_rss": 3, "yahoo": 4}
    raw_items.sort(key=lambda x: source_rank.get(x.get("source") or "yahoo", 9))

    seen_titles: set[str] = set()
    seen_urls: set[str] = set()
    deduped: list[dict[str, Any]] = []
    now_et = config.now_eastern()

    for it in raw_items:
        title = (it.get("title") or "").strip()
        url = (it.get("url") or "").strip()
        if not title or not url:
            continue
        norm_t = re.sub(r"[^a-z0-9]+", "", title.lower())[:72]
        clean_u = url.split("?", 1)[0].rstrip("/").lower()
        if (norm_t and norm_t in seen_titles) or (clean_u and clean_u in seen_urls):
            continue
        if norm_t:
            seen_titles.add(norm_t)
        if clean_u:
            seen_urls.add(clean_u)

        age_days: float | None = None
        pub_iso = it.get("published_at")
        if pub_iso:
            try:
                pub_dt = datetime.fromisoformat(pub_iso.replace("Z", "+00:00"))
                age_days = round(max(0.0, (now_et - pub_dt).total_seconds() / 86400.0), 1)
            except Exception:
                age_days = None

        deduped.append({
            "title": title,
            "publisher": it.get("publisher") or "Market News",
            "published_at": pub_iso,
            "url": url,
            "source": it.get("source") or "yahoo",
            "age_days": age_days,
            "is_stale": bool(age_days is not None and age_days > 30.0),
        })

    # Strictly sort by publish timestamp descending (timestamped items first)
    deduped.sort(key=lambda x: (x.get("published_at") is not None, x.get("published_at") or ""), reverse=True)
    final_items = deduped[:limit]
    sources_used = sorted({str(it.get("source") or "") for it in final_items if it.get("source")})

    payload = {
        "symbol": sym,
        "mode": norm_mode,
        "context_label": ctx_label,
        "sources_used": sources_used,
        "fetched_at": config.utc_iso(),
        "items": final_items,
    }
    if final_items:
        _NEWS_CACHE[cache_key] = (now_mono, payload)
    return payload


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


def fetch_volatility_indices() -> dict[str, Any]:
    """Fetch 2-year daily closes for ^VIX and ^VXN with regime analysis and cached offline fallback."""
    global _VOLATILITY_CACHE
    now_mono = time.monotonic()
    if _VOLATILITY_CACHE and (now_mono - _VOLATILITY_CACHE[0]) < _CACHE_TTL_SECONDS:
        return _VOLATILITY_CACHE[1]

    specs = [
        {
            "symbol": "^VIX",
            "key": "vix",
            "label": "VIX",
            "subtitle": "S&P 500 insurance price",
            "cheap_threshold": 15.0,
            "expensive_threshold": 22.0,
        },
        {
            "symbol": "^VXN",
            "key": "vxn",
            "label": "VXN",
            "subtitle": "Nasdaq 100 insurance price",
            "cheap_threshold": 18.0,
            "expensive_threshold": 26.0,
        },
    ]

    raw_by_sym: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        futs = {pool.submit(fetch_yahoo_daily_history, sp["symbol"], "2y"): sp["symbol"] for sp in specs}
        for fut in as_completed(futs):
            sym = futs[fut]
            try:
                raw_by_sym[sym] = fut.result() or {}
            except Exception:
                raw_by_sym[sym] = {}

    indices: list[dict[str, Any]] = []
    latest_dates: list[str] = []
    for sp in specs:
        hist = raw_by_sym.get(sp["symbol"]) or {}
        closes = [
            {"date": str(pt["date"]), "close": round(float(pt["close"]), 2)}
            for pt in (hist.get("daily_closes") or [])
            if pt.get("date") and pt.get("close") is not None
        ]
        vals = [pt["close"] for pt in closes]
        latest = vals[-1] if vals else None
        prev_close = vals[-2] if len(vals) >= 2 else latest
        change = round(latest - prev_close, 2) if (latest is not None and prev_close is not None) else None
        change_pct = (
            round((change / prev_close) * 100.0, 2)
            if (change is not None and prev_close is not None and prev_close > 0)
            else 0.0
        )
        close_date = closes[-1]["date"] if closes else hist.get("close_date")
        if close_date:
            latest_dates.append(str(close_date))

        low_2y = round(min(vals), 2) if vals else None
        high_2y = round(max(vals), 2) if vals else None
        median_2y = round(float(statistics.median(vals)), 2) if vals else None
        percentile_2y = (
            round((sum(1 for v in vals if v <= latest) / len(vals)) * 100.0, 1)
            if (vals and latest is not None)
            else None
        )

        if latest is None:
            regime, regime_label = "unknown", "Unavailable"
        elif latest < sp["cheap_threshold"]:
            regime, regime_label = "cheap", "Cheap"
        elif latest >= sp["expensive_threshold"]:
            regime, regime_label = "elevated", "Elevated"
        else:
            regime, regime_label = "normal", "Normal"

        indices.append({
            "key": sp["key"],
            "symbol": sp["symbol"],
            "label": sp["label"],
            "subtitle": sp["subtitle"],
            "latest": latest,
            "prev_close": prev_close,
            "change": change,
            "change_pct": change_pct,
            "close_date": close_date,
            "low_2y": low_2y,
            "high_2y": high_2y,
            "median_2y": median_2y,
            "percentile_2y": percentile_2y,
            "cheap_threshold": sp["cheap_threshold"],
            "expensive_threshold": sp["expensive_threshold"],
            "regime": regime,
            "regime_label": regime_label,
            "daily_closes": closes,
        })

    regimes = [idx["regime"] for idx in indices if idx["regime"] != "unknown"]
    if regimes and all(r == "cheap" for r in regimes):
        overall_regime = "cheap"
        overall_label = "Cheap"
        guidance_title = "Cheap volatility window"
        guidance_sub = (
            "Option insurance is inexpensive today relative to its 2-year range; "
            "covered-call premiums tend to be leaner."
        )
    elif regimes and ("elevated" in regimes) and ("cheap" not in regimes):
        overall_regime = "elevated"
        overall_label = "Elevated"
        guidance_title = "Elevated volatility stretch"
        guidance_sub = (
            "Option insurance is expensive today; options-income premiums and roll credits "
            "are typically richer."
        )
    else:
        overall_regime = "normal"
        overall_label = "Normal"
        guidance_title = "A normal day to roll"
        guidance_sub = "Insurance is neither cheap nor expensive today."

    has_data = any(bool(idx["daily_closes"]) for idx in indices)
    if has_data:
        payload: dict[str, Any] = {
            "empty": False,
            "as_of": max(latest_dates) if latest_dates else None,
            "overall_regime": overall_regime,
            "overall_label": overall_label,
            "guidance_title": guidance_title,
            "guidance_sub": guidance_sub,
            "indices": indices,
            "stale": False,
            "cached_at": config.utc_iso(),
        }
        _VOLATILITY_CACHE = (now_mono, payload)
        try:
            db.set_setting("reports_volatility_cache_v1", json.dumps(payload))
        except Exception:
            pass
        return payload

    # Offline fallback from last persisted cache
    try:
        raw_cached = db.get_setting("reports_volatility_cache_v1")
        if raw_cached:
            saved = json.loads(raw_cached)
            if isinstance(saved, dict) and any(bool(i.get("daily_closes")) for i in (saved.get("indices") or [])):
                saved["stale"] = True
                return saved
    except Exception:
        pass

    return {
        "empty": True,
        "as_of": None,
        "overall_regime": "normal",
        "overall_label": "Unavailable",
        "guidance_title": "Volatility data unavailable",
        "guidance_sub": "Could not load VIX or VXN history right now. Try again shortly.",
        "indices": indices,
        "stale": False,
    }


def fetch_watchlist_symbol_metrics(symbol: str) -> dict[str, Any] | None:
    """Fetch live price, 52W range, % off 52W high, TTM yield, and 52W weekly sparkline."""
    sym = symbol.strip().upper()
    if not sym:
        return None
    ysym = urllib.parse.quote(_yahoo_ticker(sym))
    res, _ = _fetch_yahoo_chart(ysym, "range=1y&interval=1d&events=div")
    if not res:
        # Fallback to Tiingo EOD (+ optional Finnhub live price overlay)
        t_pairs, t_divs = _fetch_tiingo_eod_history(sym, years=1)
        if not t_pairs:
            return None
        daily_bars_t = [(date.fromisoformat(d_s), float(c_v)) for d_s, c_v in t_pairs]
        price = daily_bars_t[-1][1]
        prev_close = daily_bars_t[-2][1] if len(daily_bars_t) >= 2 else price
        fq = fetch_finnhub_quote(sym)
        if fq and fq.get("price"):
            price = float(fq["price"])
            prev_close = float(fq.get("prev_close") or prev_close)
        day_chg = round(price - prev_close, 4)
        day_chg_pct = round((day_chg / prev_close * 100.0) if prev_close > 0 else 0.0, 4)
        close_vals_t = [c for _, c in daily_bars_t]
        w52_high = max(max(close_vals_t), price)
        w52_low = min(min(close_vals_t), price)
        pct_from_high = round(((price - w52_high) / w52_high) * 100.0, 2) if w52_high > 0 else None
        weekly_map_t: dict[tuple[int, int], tuple[date, float]] = {}
        for d_b, c_b in daily_bars_t:
            iso = d_b.isocalendar()
            weekly_map_t[(iso.year, iso.week)] = (d_b, c_b)
        spark_t = [
            {"date": d_b.isoformat(), "close": round(c_b, 4)}
            for _, (d_b, c_b) in sorted(weekly_map_t.items(), key=lambda kv: kv[1][0])
        ][-53:]
        cutoff_1y_t = (config.now_eastern().date() - timedelta(days=365)).isoformat()
        ttm_dps_t = sum(float(ev["amount"]) for ev in t_divs if ev["date"] >= cutoff_1y_t)
        fwd_y_t = round((ttm_dps_t / price) * 100.0, 2) if (ttm_dps_t > 0 and price > 0) else 0.0
        return {
            "symbol": sym,
            "name": sym,
            "price": round(price, 4),
            "prev_close": round(prev_close, 4),
            "day_change": day_chg,
            "day_change_pct": day_chg_pct,
            "week52_high": round(w52_high, 4),
            "week52_low": round(w52_low, 4),
            "pct_from_high": pct_from_high,
            "forward_yield": fwd_y_t,
            "sparkline": spark_t,
            "updated_at": config.utc_iso(),
        }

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
