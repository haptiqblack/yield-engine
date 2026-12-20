"""Experimental (Lab) analytics service — strictly isolated from core tables.

All read queries are strictly read-only against existing tables. Any user
preferences or cached benchmark series are stored exclusively in the existing
`settings` key/value table under namespaced `exp_*` keys.
"""

from __future__ import annotations

import json
import math
import statistics
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, timedelta
from typing import Any

import config
import db
from services.analytics import _enriched_positions, _resolve_account_filter, get_dashboard, get_dividends
from services.market_data import _HEADERS, _yahoo_bar_to_et_date, _yahoo_ticker

KEY_REBALANCE = "exp_rebalance_targets_v1"
KEY_GOALS = "exp_goals_v1"
KEY_BENCH_CACHE = "exp_benchmark_cache_v1"
KEY_META_CACHE = "exp_meta_cache_v1"

RISK_FREE_RATE_ANNUAL = 0.0425  # 4.25% T-bill baseline

BENCHMARKS: dict[str, str] = {
    "SPY": "S&P 500 (SPY)",
    "QQQ": "Nasdaq-100 (QQQ)",
    "SCHD": "US Dividend Equity (SCHD)",
    "VTI": "Total US Market (VTI)",
    "JEPI": "Equity Premium Income (JEPI)",
}

_RANGE_MONTHS = {
    "3m": 3,
    "6m": 6,
    "1y": 12,
    "2y": 24,
    "all": None,
}

_CATEGORY_COLORS = [
    "#8ddcdc",
    "#34c77b",
    "#a59ad1",
    "#e2a93b",
    "#5b9fe5",
    "#e55b5b",
    "#f472b6",
    "#94a3b8",
    "#2dd4bf",
    "#fb923c",
]

# Approximate constituent weights for ETF look-through / X-Ray & overlap estimation.
# Weights represent top/representative holdings (normalized or partial % of fund NAV).
_NDX100_TOP: list[tuple[str, float]] = [
    ("AAPL", 8.9),
    ("MSFT", 8.1),
    ("NVDA", 7.8),
    ("AMZN", 5.6),
    ("AVGO", 4.6),
    ("META", 4.1),
    ("GOOGL", 2.9),
    ("GOOG", 2.8),
    ("TSLA", 3.3),
    ("COST", 2.6),
    ("NFLX", 2.4),
    ("AMD", 1.7),
    ("PEP", 1.5),
    ("PLTR", 1.5),
    ("TMUS", 1.4),
]

_SP500_TOP: list[tuple[str, float]] = [
    ("AAPL", 7.0),
    ("MSFT", 6.4),
    ("NVDA", 6.2),
    ("AMZN", 3.9),
    ("META", 2.6),
    ("GOOGL", 2.1),
    ("GOOG", 1.7),
    ("BRK.B", 1.7),
    ("AVGO", 1.8),
    ("TSLA", 1.9),
    ("JPM", 1.4),
    ("LLY", 1.4),
    ("V", 1.1),
    ("XOM", 1.1),
    ("UNH", 1.0),
]

_SPMO_TOP: list[tuple[str, float]] = [
    ("NVDA", 9.8),
    ("META", 9.5),
    ("AVGO", 8.9),
    ("AMZN", 7.8),
    ("PLTR", 4.6),
    ("JPM", 4.1),
    ("LLY", 3.9),
    ("COST", 3.5),
    ("NFLX", 3.2),
    ("MSFT", 2.8),
    ("AAPL", 2.4),
]

_SCHD_TOP: list[tuple[str, float]] = [
    ("ABBV", 4.3),
    ("CVX", 4.2),
    ("PEP", 4.1),
    ("BMY", 4.1),
    ("BLK", 4.0),
    ("CSCO", 4.0),
    ("KO", 4.0),
    ("HD", 3.9),
    ("TXN", 3.9),
    ("VZ", 3.9),
    ("AMGN", 3.8),
    ("MRK", 3.7),
]

_SEMI_TOP: list[tuple[str, float]] = [
    ("NVDA", 14.5),
    ("AVGO", 12.0),
    ("AMD", 9.0),
    ("TSM", 8.0),
    ("ASML", 7.0),
    ("QCOM", 6.5),
    ("TXN", 6.0),
    ("AMAT", 5.5),
    ("MU", 5.0),
    ("INTC", 4.0),
]

_CRYPTO_TOP: list[tuple[str, float]] = [
    ("MSTR", 12.0),
    ("COIN", 11.0),
    ("HOOD", 8.0),
    ("MARA", 5.5),
    ("RIOT", 4.5),
    ("CLSK", 4.0),
    ("NVDA", 4.0),
]

_TBILL_TOP: list[tuple[str, float]] = [("US-TBILL", 100.0)]

# Curated taxonomy for common ETFs and equities (approximate ER %, sector, region, look-through).
SECURITY_TAXONOMY: dict[str, dict[str, Any]] = {
    # Options / High-Income ETFs
    "QQQI": {
        "asset_class": "Options Income ETF",
        "sector": "Technology / Nasdaq-100",
        "region": "United States",
        "expense_ratio": 0.68,
        "index_family": "NDX100",
        "is_etf": True,
        "top_holdings": _NDX100_TOP,
    },
    "SPYI": {
        "asset_class": "Options Income ETF",
        "sector": "Broad US Market / S&P 500",
        "region": "United States",
        "expense_ratio": 0.68,
        "index_family": "SP500",
        "is_etf": True,
        "top_holdings": _SP500_TOP,
    },
    "XPAY": {
        "asset_class": "Options Income ETF",
        "sector": "Broad US Market / S&P 500",
        "region": "United States",
        "expense_ratio": 0.49,
        "index_family": "SP500",
        "is_etf": True,
        "top_holdings": _SP500_TOP,
    },
    "TDAQ": {
        "asset_class": "Options Income ETF",
        "sector": "Technology / Nasdaq-100",
        "region": "United States",
        "expense_ratio": 0.68,
        "index_family": "NDX100",
        "is_etf": True,
        "top_holdings": _NDX100_TOP,
    },
    "IWMI": {
        "asset_class": "Options Income ETF",
        "sector": "Small Cap / Russell 2000",
        "region": "United States",
        "expense_ratio": 0.68,
        "index_family": "RUT2000",
        "is_etf": True,
        "top_holdings": [],
    },
    "CHPY": {
        "asset_class": "Options Income ETF",
        "sector": "Semiconductors",
        "region": "United States",
        "expense_ratio": 0.99,
        "index_family": "SEMI",
        "is_etf": True,
        "top_holdings": _SEMI_TOP,
    },
    "BLOX": {
        "asset_class": "Options Income ETF",
        "sector": "Crypto / Digital Assets",
        "region": "Global / Commodities",
        "expense_ratio": 0.95,
        "index_family": "CRYPTO",
        "is_etf": True,
        "top_holdings": _CRYPTO_TOP,
    },
    "IAUI": {
        "asset_class": "Commodity / Gold",
        "sector": "Precious Metals",
        "region": "Global / Commodities",
        "expense_ratio": 0.78,
        "index_family": "GOLD",
        "is_etf": True,
        "top_holdings": [("GOLD", 100.0)],
    },
    "JEPI": {
        "asset_class": "Options Income ETF",
        "sector": "Broad US Market / S&P 500",
        "region": "United States",
        "expense_ratio": 0.35,
        "index_family": "SP500",
        "is_etf": True,
        "top_holdings": _SP500_TOP[:10],
    },
    "JEPQ": {
        "asset_class": "Options Income ETF",
        "sector": "Technology / Nasdaq-100",
        "region": "United States",
        "expense_ratio": 0.35,
        "index_family": "NDX100",
        "is_etf": True,
        "top_holdings": _NDX100_TOP,
    },
    "ROCQ": {
        "asset_class": "Options Income ETF",
        "sector": "Technology / Nasdaq-100",
        "region": "United States",
        "expense_ratio": 0.68,
        "index_family": "NDX100",
        "is_etf": True,
        "top_holdings": _NDX100_TOP,
    },
    "DIVO": {
        "asset_class": "Dividend Equity ETF",
        "sector": "US Dividend / Value",
        "region": "United States",
        "expense_ratio": 0.56,
        "index_family": "DIV",
        "is_etf": True,
        "top_holdings": [("AAPL", 5.2), ("MSFT", 5.1), ("HD", 4.8), ("V", 4.7), ("CVX", 4.5), ("JPM", 4.4)],
    },
    # T-Bill / Cash-Like
    "SGOV": {
        "asset_class": "T-Bill / Cash-Like",
        "sector": "Short-Term Treasuries",
        "region": "Cash / US Treasuries",
        "expense_ratio": 0.09,
        "index_family": "TBILL",
        "is_etf": True,
        "top_holdings": _TBILL_TOP,
    },
    "CSHI": {
        "asset_class": "T-Bill / Cash-Like",
        "sector": "Short-Term Treasuries",
        "region": "Cash / US Treasuries",
        "expense_ratio": 0.38,
        "index_family": "TBILL",
        "is_etf": True,
        "top_holdings": _TBILL_TOP,
    },
    "BIL": {
        "asset_class": "T-Bill / Cash-Like",
        "sector": "Short-Term Treasuries",
        "region": "Cash / US Treasuries",
        "expense_ratio": 0.14,
        "index_family": "TBILL",
        "is_etf": True,
        "top_holdings": _TBILL_TOP,
    },
    "USFR": {
        "asset_class": "T-Bill / Cash-Like",
        "sector": "Short-Term Treasuries",
        "region": "Cash / US Treasuries",
        "expense_ratio": 0.15,
        "index_family": "TBILL",
        "is_etf": True,
        "top_holdings": _TBILL_TOP,
    },
    # Core & Dividend Equity ETFs
    "VOO": {
        "asset_class": "Core Equity ETF",
        "sector": "Broad US Market / S&P 500",
        "region": "United States",
        "expense_ratio": 0.03,
        "index_family": "SP500",
        "is_etf": True,
        "top_holdings": _SP500_TOP,
    },
    "SPY": {
        "asset_class": "Core Equity ETF",
        "sector": "Broad US Market / S&P 500",
        "region": "United States",
        "expense_ratio": 0.09,
        "index_family": "SP500",
        "is_etf": True,
        "top_holdings": _SP500_TOP,
    },
    "VTI": {
        "asset_class": "Core Equity ETF",
        "sector": "Broad US Market / S&P 500",
        "region": "United States",
        "expense_ratio": 0.03,
        "index_family": "SP500",
        "is_etf": True,
        "top_holdings": _SP500_TOP,
    },
    "QQQM": {
        "asset_class": "Core Equity ETF",
        "sector": "Technology / Nasdaq-100",
        "region": "United States",
        "expense_ratio": 0.15,
        "index_family": "NDX100",
        "is_etf": True,
        "top_holdings": _NDX100_TOP,
    },
    "QQQ": {
        "asset_class": "Core Equity ETF",
        "sector": "Technology / Nasdaq-100",
        "region": "United States",
        "expense_ratio": 0.20,
        "index_family": "NDX100",
        "is_etf": True,
        "top_holdings": _NDX100_TOP,
    },
    "SCHG": {
        "asset_class": "Core Equity ETF",
        "sector": "Technology / Nasdaq-100",
        "region": "United States",
        "expense_ratio": 0.04,
        "index_family": "NDX100",
        "is_etf": True,
        "top_holdings": _NDX100_TOP[:12],
    },
    "SPMO": {
        "asset_class": "Core Equity ETF",
        "sector": "Momentum / Large Cap",
        "region": "United States",
        "expense_ratio": 0.13,
        "index_family": "SPMO",
        "is_etf": True,
        "top_holdings": _SPMO_TOP,
    },
    "SCHD": {
        "asset_class": "Dividend Equity ETF",
        "sector": "US Dividend / Value",
        "region": "United States",
        "expense_ratio": 0.06,
        "index_family": "SCHD100",
        "is_etf": True,
        "top_holdings": _SCHD_TOP,
    },
    "VXUS": {
        "asset_class": "International Equity",
        "sector": "International Developed/EM",
        "region": "International",
        "expense_ratio": 0.07,
        "index_family": "INTL",
        "is_etf": True,
        "top_holdings": [("TSM", 2.3), ("NOVO", 1.1), ("ASML", 1.0), ("SAP", 0.9), ("TM", 0.8)],
    },
    "SPCX": {
        "asset_class": "Specialty ETF",
        "sector": "Multi-Sector / Thematic",
        "region": "United States",
        "expense_ratio": 0.95,
        "index_family": "THEMATIC",
        "is_etf": True,
        "top_holdings": [],
    },
    # Individual Equities & REITs
    "TSLA": {"asset_class": "Individual Equity", "sector": "Consumer Discretionary", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "GOOGL": {"asset_class": "Individual Equity", "sector": "Communication Services", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "GOOG": {"asset_class": "Individual Equity", "sector": "Communication Services", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "NVDA": {"asset_class": "Individual Equity", "sector": "Semiconductors", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "AMD": {"asset_class": "Individual Equity", "sector": "Semiconductors", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "AVGO": {"asset_class": "Individual Equity", "sector": "Semiconductors", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "PLTR": {"asset_class": "Individual Equity", "sector": "Technology / Software", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "MSFT": {"asset_class": "Individual Equity", "sector": "Technology / Software", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "AAPL": {"asset_class": "Individual Equity", "sector": "Technology / Software", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "META": {"asset_class": "Individual Equity", "sector": "Communication Services", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "AMZN": {"asset_class": "Individual Equity", "sector": "Consumer Discretionary", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "NFLX": {"asset_class": "Individual Equity", "sector": "Communication Services", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "BRK.B": {"asset_class": "Individual Equity", "sector": "Financials", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "IRM": {"asset_class": "Individual Equity", "sector": "Real Estate / REIT", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "O": {"asset_class": "Individual Equity", "sector": "Real Estate / REIT", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
    "MAIN": {"asset_class": "Individual Equity", "sector": "Financials", "region": "United States", "expense_ratio": 0.0, "index_family": "DIRECT", "is_etf": False, "top_holdings": []},
}


def _safe_round(val: float | None, digits: int = 2) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, digits)


def _load_json_setting(key: str, default: Any) -> Any:
    raw = db.get_setting(key)
    if not raw:
        return default
    try:
        parsed = json.loads(raw)
        return parsed if parsed is not None else default
    except Exception:
        return default


def _save_json_setting(key: str, payload: Any) -> None:
    db.set_setting(key, json.dumps(payload))


def _load_calculator_expense_ratios() -> dict[str, float]:
    """Read-only lookup of user-entered expense ratios from the Calculator watchlist."""
    out: dict[str, float] = {}
    raw = db.get_setting("paycheck_calculator_config")
    if not raw:
        return out
    try:
        cfg = json.loads(raw)
        wl = cfg.get("watchlist") or {}
        for grp in ("dividends", "growth"):
            for item in wl.get(grp) or []:
                sym = str(item.get("symbol") or "").strip().upper()
                er = item.get("expense_ratio")
                if sym and er is not None:
                    try:
                        val = float(er)
                        if val >= 0:
                            out[sym] = val
                    except (TypeError, ValueError):
                        pass
    except Exception:
        pass
    return out


def _classify_security(symbol: str, name: str, sleeve: str, calc_er: dict[str, float]) -> dict[str, Any]:
    sym = symbol.strip().upper()
    if sym in SECURITY_TAXONOMY:
        info = dict(SECURITY_TAXONOMY[sym])
        if sym in calc_er and info.get("expense_ratio") is None:
            info["expense_ratio"] = calc_er[sym]
        info["taxonomy_source"] = "curated"
        return info

    nm = (name or "").lower()
    sl = (sleeve or "").lower()
    er = calc_er.get(sym)

    if "t-bill" in sl or "treasury" in nm or "t-bill" in nm or "tbill" in nm:
        return {
            "asset_class": "T-Bill / Cash-Like",
            "sector": "Short-Term Treasuries",
            "region": "Cash / US Treasuries",
            "expense_ratio": er if er is not None else 0.15,
            "index_family": "TBILL",
            "is_etf": True,
            "top_holdings": _TBILL_TOP,
            "taxonomy_source": "inferred",
        }
    if "intl" in nm or "international" in nm or "ex-us" in nm or "emerging" in nm:
        return {
            "asset_class": "International Equity",
            "sector": "International Developed/EM",
            "region": "International",
            "expense_ratio": er if er is not None else 0.15,
            "index_family": "INTL",
            "is_etf": "etf" in nm or "fund" in nm,
            "top_holdings": [],
            "taxonomy_source": "inferred",
        }
    if "gold" in nm or "silver" in nm or "commodity" in nm:
        return {
            "asset_class": "Commodity / Gold",
            "sector": "Precious Metals",
            "region": "Global / Commodities",
            "expense_ratio": er if er is not None else 0.50,
            "index_family": "GOLD",
            "is_etf": True,
            "top_holdings": [],
            "taxonomy_source": "inferred",
        }
    if "crypto" in nm or "bitcoin" in nm or "blockchain" in nm or "digital" in nm:
        return {
            "asset_class": "Options Income ETF" if "income" in nm else "Crypto / Digital Assets",
            "sector": "Crypto / Digital Assets",
            "region": "Global / Commodities",
            "expense_ratio": er if er is not None else 0.85,
            "index_family": "CRYPTO",
            "is_etf": True,
            "top_holdings": [],
            "taxonomy_source": "inferred",
        }
    if "reit" in nm or "real estate" in nm or "property" in nm:
        return {
            "asset_class": "Individual Equity",
            "sector": "Real Estate / REIT",
            "region": "United States",
            "expense_ratio": er if er is not None else 0.0,
            "index_family": "DIRECT",
            "is_etf": "etf" in nm,
            "top_holdings": [],
            "taxonomy_source": "inferred",
        }
    is_etf_like = any(tok in nm for tok in ("etf", "fund", "trust", "index", "income", "yieldmax", "neos", "roundhill"))
    if is_etf_like or "income" in sl:
        if "nasdaq" in nm or "ndx" in nm or "100" in nm:
            return {
                "asset_class": "Options Income ETF" if ("income" in sl or "income" in nm or "option" in nm) else "Core Equity ETF",
                "sector": "Technology / Nasdaq-100",
                "region": "United States",
                "expense_ratio": er if er is not None else 0.65,
                "index_family": "NDX100",
                "is_etf": True,
                "top_holdings": _NDX100_TOP,
                "taxonomy_source": "inferred",
            }
        if "s&p" in nm or "500" in nm:
            return {
                "asset_class": "Options Income ETF" if ("income" in sl or "income" in nm or "option" in nm) else "Core Equity ETF",
                "sector": "Broad US Market / S&P 500",
                "region": "United States",
                "expense_ratio": er if er is not None else 0.50,
                "index_family": "SP500",
                "is_etf": True,
                "top_holdings": _SP500_TOP,
                "taxonomy_source": "inferred",
            }
        return {
            "asset_class": "Options Income ETF" if ("income" in sl or "income" in nm) else "Specialty ETF",
            "sector": "Multi-Sector / Thematic",
            "region": "United States",
            "expense_ratio": er if er is not None else 0.50,
            "index_family": "OTHER_ETF",
            "is_etf": True,
            "top_holdings": [],
            "taxonomy_source": "inferred",
        }
    return {
        "asset_class": "Individual Equity",
        "sector": "Multi-Sector / Thematic",
        "region": "United States",
        "expense_ratio": er if er is not None else 0.0,
        "index_family": "DIRECT",
        "is_etf": False,
        "top_holdings": [],
        "taxonomy_source": "inferred",
    }


# ---------------------------------------------------------------------------
# Benchmark fetching & caching
# ---------------------------------------------------------------------------

def fetch_benchmark_monthly_closes(symbol: str, range_str: str = "5y", timeout: int = 8) -> dict[str, dict[str, float]]:
    """Fetch monthly closes + dividends {YYYY-MM: {close, div}} from Yahoo Finance."""
    ysym = urllib.parse.quote(_yahoo_ticker(symbol))
    hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]
    data = None
    for host in hosts:
        url = (
            f"https://{host}/v8/finance/chart/{ysym}"
            f"?range={urllib.parse.quote(range_str)}&interval=1mo&events=div"
        )
        req = urllib.request.Request(url, headers=_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            break
        except Exception:
            continue

    if not data:
        from services import market_data  # local import avoids circularity
        return market_data.fetch_tiingo_monthly_closes(symbol, years=5)
    result_list = (data.get("chart") or {}).get("result") or []
    if not result_list:
        from services import market_data
        return market_data.fetch_tiingo_monthly_closes(symbol, years=5)
    res = result_list[0]
    timestamps = res.get("timestamp") or []
    closes_raw = ((res.get("indicators") or {}).get("quote") or [{}])[0].get("close") or []
    out: dict[str, dict[str, float]] = {}
    for ts, c in zip(timestamps, closes_raw):
        if c is None or ts is None:
            continue
        try:
            mk = _yahoo_bar_to_et_date(int(ts)).strftime("%Y-%m")
            val = float(c)
            if val > 0:
                out[mk] = {"close": round(val, 4), "div": 0.0}
        except Exception:
            continue

    div_events = ((res.get("events") or {}).get("dividends") or {}).values()
    for ev in div_events:
        try:
            ts = ev.get("date")
            amt = float(ev.get("amount") or 0.0)
            if ts is None or amt <= 0:
                continue
            mk = _yahoo_bar_to_et_date(int(ts)).strftime("%Y-%m")
            if mk in out:
                out[mk]["div"] = round(out[mk]["div"] + amt, 6)
        except Exception:
            continue
    if not out:
        from services import market_data
        return market_data.fetch_tiingo_monthly_closes(symbol, years=5)
    return out


def refresh_benchmark_cache() -> dict[str, Any]:
    """Fetch & cache all 5 benchmark monthly total-return series in parallel."""
    cache = _load_json_setting(KEY_BENCH_CACHE, {"updated_at": None, "series": {}})
    series_map = dict(cache.get("series") or {})
    updated: list[str] = []
    failed: list[str] = []

    with ThreadPoolExecutor(max_workers=5) as pool:
        futs = {pool.submit(fetch_benchmark_monthly_closes, sym, "5y", 8): sym for sym in BENCHMARKS}
        for fut in as_completed(futs):
            sym = futs[fut]
            try:
                res = fut.result()
                if res:
                    series_map[sym] = res
                    updated.append(sym)
                else:
                    failed.append(sym)
            except Exception:
                failed.append(sym)

    now_iso = config.utc_iso()
    _save_json_setting(KEY_BENCH_CACHE, {"updated_at": now_iso, "series": series_map})
    return {
        "ok": True,
        "updated": sorted(updated),
        "failed": sorted(failed),
        "updated_at": now_iso,
        "message": f"Refreshed {len(updated)}/{len(BENCHMARKS)} benchmarks.",
    }


def _get_benchmark_series(symbol: str) -> tuple[dict[str, dict[str, float]], str | None]:
    sym = symbol.upper() if symbol.upper() in BENCHMARKS else "SPY"
    cache = _load_json_setting(KEY_BENCH_CACHE, {"updated_at": None, "series": {}})
    series_map = dict(cache.get("series") or {})
    updated_at = cache.get("updated_at")
    if sym in series_map and series_map[sym]:
        return series_map[sym], updated_at

    # Attempt quick single fetch; fall back gracefully if offline
    try:
        fetched = fetch_benchmark_monthly_closes(sym, "5y", timeout=6)
        if fetched:
            series_map[sym] = fetched
            now_iso = config.utc_iso()
            _save_json_setting(KEY_BENCH_CACHE, {"updated_at": now_iso, "series": series_map})
            return fetched, now_iso
    except Exception:
        pass
    return {}, updated_at


# ---------------------------------------------------------------------------
# Sub-Tab 1: Performance & Risk (TWR, XIRR, Benchmarks, Beta, Sharpe, Sortino, DD)
# ---------------------------------------------------------------------------

def _solve_xirr(cashflows: list[tuple[date, float]]) -> float | None:
    """Solve annualized XIRR for dated cashflows [(date, amount)]. Returns fraction (e.g. 0.12)."""
    if len(cashflows) < 2:
        return None
    has_pos = any(cf > 0 for _, cf in cashflows)
    has_neg = any(cf < 0 for _, cf in cashflows)
    if not (has_pos and has_neg):
        return None
    d0 = cashflows[0][0]
    span_days = (cashflows[-1][0] - d0).days
    if span_days < 30:
        return None

    times = [(d - d0).days / 365.25 for d, _ in cashflows]
    cfs = [float(cf) for _, cf in cashflows]

    def npv(rate: float) -> float:
        base = 1.0 + rate
        if base <= 1e-6:
            return float("inf")
        total = 0.0
        for cf, t in zip(cfs, times):
            try:
                total += cf / (base ** t)
            except OverflowError:
                return float("inf") if cf > 0 else float("-inf")
        return total

    def dnpv(rate: float) -> float:
        base = 1.0 + rate
        if base <= 1e-6:
            return float("nan")
        total = 0.0
        for cf, t in zip(cfs, times):
            if t == 0:
                continue
            try:
                total += -t * cf / (base ** (t + 1.0))
            except OverflowError:
                return float("nan")
        return total

    # Newton-Raphson first
    rate = 0.10
    for _ in range(50):
        f = npv(rate)
        df = dnpv(rate)
        if not math.isfinite(f) or not math.isfinite(df) or abs(df) < 1e-12:
            break
        if abs(f) < 1e-6:
            if -0.95 < rate < 10.0:
                return rate
            break
        step = f / df
        next_r = max(-0.94, min(9.9, rate - step))
        if abs(next_r - rate) < 1e-7:
            if abs(npv(next_r)) < 1e-2:
                return next_r
            break
        rate = next_r

    # Bracketed bisection fallback on [-0.95, 10.0]
    lo, hi = -0.95, 10.0
    f_lo = npv(lo)
    f_hi = npv(hi)
    if not (math.isfinite(f_lo) and math.isfinite(f_hi)):
        return None
    if f_lo * f_hi > 0:
        # Try scanning intermediate points for sign change
        grid = [-0.9, -0.75, -0.5, -0.25, -0.1, 0.0, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0]
        found = False
        prev_r = grid[0]
        prev_f = npv(prev_r)
        for g in grid[1:]:
            fg = npv(g)
            if math.isfinite(prev_f) and math.isfinite(fg) and prev_f * fg <= 0:
                lo, hi, f_lo, f_hi = prev_r, g, prev_f, fg
                found = True
                break
            prev_r, prev_f = g, fg
        if not found:
            return None

    for _ in range(90):
        mid = 0.5 * (lo + hi)
        fm = npv(mid)
        if not math.isfinite(fm):
            return None
        if abs(fm) < 1e-6 or (hi - lo) < 1e-7:
            return mid
        if f_lo * fm <= 0:
            hi, f_hi = mid, fm
        else:
            lo, f_lo = mid, fm
    return 0.5 * (lo + hi)


def _month_short_label(iso_date: str) -> str:
    try:
        dt = date.fromisoformat(iso_date[:10])
        return dt.strftime("%b %y")
    except ValueError:
        return iso_date[:7]


def get_performance(
    account_id: str | None = None,
    range_key: str = "1y",
    benchmark: str = "SPY",
) -> dict[str, Any]:
    rk = range_key.lower() if range_key and range_key.lower() in _RANGE_MONTHS else "1y"
    bench_sym = benchmark.upper() if benchmark and benchmark.upper() in BENCHMARKS else "SPY"

    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        positions = _enriched_positions(conn, sel_ids, include_closed=False)
        ph = ",".join("?" for _ in sel_ids) if sel_ids else "''"

        snap_rows = (
            conn.execute(
                f"""
                SELECT date,
                       SUM(net_equity) AS net_equity,
                       SUM(gross_value) AS gross_value,
                       SUM(margin_used) AS margin_used
                FROM portfolio_snapshots
                WHERE account_id IN ({ph})
                GROUP BY date
                ORDER BY date ASC
                """,
                sel_ids,
            ).fetchall()
            if sel_ids
            else []
        )

        cf_rows = (
            conn.execute(
                f"""
                SELECT date, type, amount
                FROM transactions
                WHERE account_id IN ({ph})
                  AND type IN ('Contribution', 'Withdrawal')
                ORDER BY date ASC
                """,
                sel_ids,
            ).fetchall()
            if sel_ids
            else []
        )

    # Collapse daily snapshots to month-end (latest date per YYYY-MM)
    month_end_map: dict[str, dict[str, Any]] = {}
    for r in snap_rows:
        ds = str(r["date"])[:10]
        mk = ds[:7]
        month_end_map[mk] = {
            "date": ds,
            "month": mk,
            "net_equity": float(r["net_equity"] or 0.0),
            "gross_value": float(r["gross_value"] or 0.0),
            "margin_used": float(r["margin_used"] or 0.0),
        }
    all_month_snaps = [month_end_map[k] for k in sorted(month_end_map.keys())]

    # Expense ratio summary from curated taxonomy + calculator watchlist
    calc_er = _load_calculator_expense_ratios()
    total_gv = sum(float(p.get("market_value") or 0.0) for p in positions)
    est_annual_fees = 0.0
    for p in positions:
        mv = float(p.get("market_value") or 0.0)
        info = _classify_security(p["symbol"], p.get("name") or "", p.get("sleeve") or "", calc_er)
        er = float(info.get("expense_ratio") or 0.0)
        est_annual_fees += mv * (er / 100.0)
    weighted_er_pct = (est_annual_fees / total_gv * 100.0) if total_gv > 0 else 0.0

    bench_data, bench_updated_at = _get_benchmark_series(bench_sym)
    bench_available = bool(bench_data)

    if len(all_month_snaps) < 2:
        return {
            "accounts": all_accounts,
            "range": rk,
            "benchmark": bench_sym,
            "benchmark_label": BENCHMARKS[bench_sym],
            "benchmarks": [{"symbol": k, "label": v} for k, v in BENCHMARKS.items()],
            "benchmark_available": bench_available,
            "benchmark_updated_at": bench_updated_at,
            "insufficient_data": True,
            "kpis": {
                "twr_cum_pct": None,
                "twr_annual_pct": None,
                "xirr_annual_pct": None,
                "xirr_note": "Needs at least 2 monthly snapshots",
                "benchmark_cum_pct": None,
                "alpha_pct": None,
                "beta": None,
                "correlation": None,
                "volatility_pct": None,
                "sharpe_ratio": None,
                "sortino_ratio": None,
                "max_drawdown_pct": None,
                "max_dd_peak_date": None,
                "max_dd_trough_date": None,
                "recovered": False,
                "weighted_expense_ratio_pct": _safe_round(weighted_er_pct, 2),
                "est_annual_fees": _safe_round(est_annual_fees, 2),
                "periods_count": len(all_month_snaps),
                "risk_free_rate_pct": round(RISK_FREE_RATE_ANNUAL * 100.0, 2),
            },
            "comparison_series": [],
            "drawdown_series": [],
            "monthly_returns_matrix": [],
        }

    # Filter snapshots by selected range while keeping an opening anchor point
    months_back = _RANGE_MONTHS[rk]
    if months_back is not None:
        end_dt = date.fromisoformat(all_month_snaps[-1]["date"])
        cutoff_dt = end_dt - timedelta(days=int(round(months_back * 30.44)))
        cutoff_str = cutoff_dt.isoformat()
        in_range = [s for s in all_month_snaps if s["date"] >= cutoff_str]
        # Prepend the snapshot immediately prior to cutoff as opening value if available
        if in_range:
            first_idx = all_month_snaps.index(in_range[0])
            if first_idx > 0:
                snaps = [all_month_snaps[first_idx - 1]] + in_range
            else:
                snaps = in_range
        else:
            snaps = all_month_snaps[-2:]
        if len(snaps) < 2:
            snaps = all_month_snaps[-2:]
    else:
        snaps = all_month_snaps

    ext_cfs: list[tuple[date, float]] = []
    for r in cf_rows:
        try:
            d = date.fromisoformat(str(r["date"])[:10])
            amt = float(r["amount"] or 0.0)
            if abs(amt) > 0:
                ext_cfs.append((d, amt))
        except ValueError:
            continue

    # Chain-link period returns (Modified Dietz)
    period_records: list[dict[str, Any]] = []
    cum_twr = 1.0
    cum_bench = 1.0
    peak_p = 1.0
    peak_b = 1.0
    peak_p_date = snaps[0]["date"]
    max_dd = 0.0
    max_dd_peak = snaps[0]["date"]
    max_dd_trough = snaps[0]["date"]

    comparison_series: list[dict[str, Any]] = [
        {
            "date": snaps[0]["date"],
            "label": _month_short_label(snaps[0]["date"]),
            "portfolio_pct": 0.0,
            "benchmark_pct": 0.0 if bench_available else None,
        }
    ]
    drawdown_series: list[dict[str, Any]] = [
        {
            "date": snaps[0]["date"],
            "label": _month_short_label(snaps[0]["date"]),
            "portfolio_dd_pct": 0.0,
            "benchmark_dd_pct": 0.0 if bench_available else None,
        }
    ]

    p_monthly_rets: list[float] = []
    b_aligned_rets: list[float] = []
    p_aligned_rets: list[float] = []

    for i in range(1, len(snaps)):
        prev_s = snaps[i - 1]
        cur_s = snaps[i]
        d_prev = date.fromisoformat(prev_s["date"])
        d_cur = date.fromisoformat(cur_s["date"])
        v0 = prev_s["net_equity"]
        v1 = cur_s["net_equity"]
        cf_sum = sum(amt for d, amt in ext_cfs if d_prev < d <= d_cur)

        denom = v0 + 0.5 * cf_sum
        if v0 > 0 and denom > 0:
            r_p = (v1 - v0 - cf_sum) / denom
            r_p = max(-0.95, min(3.0, r_p))
        else:
            r_p = 0.0

        cum_twr *= (1.0 + r_p)
        p_monthly_rets.append(r_p)

        r_b: float | None = None
        if bench_available:
            prev_mk = prev_s["month"]
            cur_mk = cur_s["month"]
            b0 = bench_data.get(prev_mk)
            b1 = bench_data.get(cur_mk)
            if b0 and b1 and b0.get("close", 0) > 0:
                r_b = (float(b1["close"]) + float(b1.get("div") or 0.0)) / float(b0["close"]) - 1.0
                cum_bench *= (1.0 + r_b)
                p_aligned_rets.append(r_p)
                b_aligned_rets.append(r_b)

        # Drawdown tracking on TWR wealth index
        if cum_twr >= peak_p:
            peak_p = cum_twr
            peak_p_date = cur_s["date"]
        dd_p = (cum_twr / peak_p - 1.0) * 100.0 if peak_p > 0 else 0.0
        if dd_p < max_dd:
            max_dd = dd_p
            max_dd_peak = peak_p_date
            max_dd_trough = cur_s["date"]

        dd_b: float | None = None
        if bench_available:
            if cum_bench >= peak_b:
                peak_b = cum_bench
            dd_b = round((cum_bench / peak_b - 1.0) * 100.0, 2) if peak_b > 0 else 0.0

        period_records.append(
            {
                "month": cur_s["month"],
                "date": cur_s["date"],
                "ret_p": r_p,
                "ret_b": r_b,
            }
        )
        comparison_series.append(
            {
                "date": cur_s["date"],
                "label": _month_short_label(cur_s["date"]),
                "portfolio_pct": _safe_round((cum_twr - 1.0) * 100.0, 2),
                "benchmark_pct": _safe_round((cum_bench - 1.0) * 100.0, 2) if bench_available else None,
            }
        )
        drawdown_series.append(
            {
                "date": cur_s["date"],
                "label": _month_short_label(cur_s["date"]),
                "portfolio_dd_pct": _safe_round(dd_p, 2),
                "benchmark_dd_pct": _safe_round(dd_b, 2) if bench_available else None,
            }
        )

    twr_cum_pct = (cum_twr - 1.0) * 100.0
    start_dt = date.fromisoformat(snaps[0]["date"])
    end_dt = date.fromisoformat(snaps[-1]["date"])
    span_days = max(1, (end_dt - start_dt).days)
    twr_ann_pct = ((cum_twr ** (365.25 / span_days)) - 1.0) * 100.0 if span_days >= 365 and cum_twr > 0 else None

    # XIRR (investor perspective: initial equity & deposits negative, withdrawals & ending equity positive)
    xirr_cfs: list[tuple[date, float]] = [(start_dt, -snaps[0]["net_equity"])]
    for d, amt in ext_cfs:
        if start_dt < d <= end_dt:
            xirr_cfs.append((d, -amt))
    xirr_cfs.append((end_dt, snaps[-1]["net_equity"]))
    xirr_val = _solve_xirr(xirr_cfs)
    xirr_note = "Annualized money-weighted return" if xirr_val is not None else ("Needs >= 30 days of history" if span_days < 30 else "Insufficient cash-flow variation")

    bench_cum_pct = ((cum_bench - 1.0) * 100.0) if (bench_available and len(b_aligned_rets) > 0) else None
    alpha_pct = (twr_cum_pct - bench_cum_pct) if bench_cum_pct is not None else None

    # Risk metrics (computed when >= 3 monthly return periods exist)
    beta_val: float | None = None
    corr_val: float | None = None
    if len(p_aligned_rets) >= 3 and len(b_aligned_rets) >= 3:
        mean_p = statistics.mean(p_aligned_rets)
        mean_b = statistics.mean(b_aligned_rets)
        cov = sum((xp - mean_p) * (xb - mean_b) for xp, xb in zip(p_aligned_rets, b_aligned_rets)) / (len(p_aligned_rets) - 1)
        var_b = sum((xb - mean_b) ** 2 for xb in b_aligned_rets) / (len(b_aligned_rets) - 1)
        var_p = sum((xp - mean_p) ** 2 for xp in p_aligned_rets) / (len(p_aligned_rets) - 1)
        if var_b > 1e-12:
            beta_val = cov / var_b
        if var_b > 1e-12 and var_p > 1e-12:
            corr_val = cov / math.sqrt(var_b * var_p)

    vol_pct: float | None = None
    sharpe_val: float | None = None
    sortino_val: float | None = None
    if len(p_monthly_rets) >= 3:
        rf_m = (1.0 + RISK_FREE_RATE_ANNUAL) ** (1.0 / 12.0) - 1.0
        mean_rp = statistics.mean(p_monthly_rets)
        std_rp = statistics.stdev(p_monthly_rets)
        ann_vol = std_rp * math.sqrt(12.0)
        vol_pct = ann_vol * 100.0
        excess_ann = (mean_rp - rf_m) * 12.0
        if ann_vol > 1e-9:
            sharpe_val = excess_ann / ann_vol
        downside_sq = [(min(0.0, r - rf_m)) ** 2 for r in p_monthly_rets]
        downside_dev = math.sqrt(sum(downside_sq) / len(downside_sq)) * math.sqrt(12.0)
        if downside_dev > 1e-9:
            sortino_val = excess_ann / downside_dev

    recovered = bool(drawdown_series[-1]["portfolio_dd_pct"] >= -0.05)

    # Full-history Monthly Returns Heatmap (always uses all available month-end snapshots)
    heat_by_year: dict[int, dict[int, float]] = {}
    for i in range(1, len(all_month_snaps)):
        prev_s = all_month_snaps[i - 1]
        cur_s = all_month_snaps[i]
        d_prev = date.fromisoformat(prev_s["date"])
        d_cur = date.fromisoformat(cur_s["date"])
        cf_sum = sum(amt for d, amt in ext_cfs if d_prev < d <= d_cur)
        v0 = prev_s["net_equity"]
        v1 = cur_s["net_equity"]
        denom = v0 + 0.5 * cf_sum
        if v0 > 0 and denom > 0:
            r_p = max(-0.95, min(3.0, (v1 - v0 - cf_sum) / denom))
            heat_by_year.setdefault(d_cur.year, {})[d_cur.month] = r_p

    monthly_returns_matrix: list[dict[str, Any]] = []
    for yr in sorted(heat_by_year.keys(), reverse=True):
        m_map = heat_by_year[yr]
        ytd_factor = 1.0
        months_out: dict[str, float | None] = {}
        for m in range(1, 13):
            if m in m_map:
                ytd_factor *= (1.0 + m_map[m])
                months_out[str(m)] = _safe_round(m_map[m] * 100.0, 2)
            else:
                months_out[str(m)] = None
        monthly_returns_matrix.append(
            {
                "year": yr,
                "months": months_out,
                "ytd_pct": _safe_round((ytd_factor - 1.0) * 100.0, 2),
            }
        )

    return {
        "accounts": all_accounts,
        "range": rk,
        "start_date": snaps[0]["date"],
        "end_date": snaps[-1]["date"],
        "span_days": span_days,
        "benchmark": bench_sym,
        "benchmark_label": BENCHMARKS[bench_sym],
        "benchmarks": [{"symbol": k, "label": v} for k, v in BENCHMARKS.items()],
        "benchmark_available": bench_available and len(b_aligned_rets) > 0,
        "benchmark_updated_at": bench_updated_at,
        "insufficient_data": False,
        "kpis": {
            "twr_cum_pct": _safe_round(twr_cum_pct, 2),
            "twr_annual_pct": _safe_round(twr_ann_pct, 2),
            "xirr_annual_pct": _safe_round(xirr_val * 100.0, 2) if xirr_val is not None else None,
            "xirr_note": xirr_note,
            "benchmark_cum_pct": _safe_round(bench_cum_pct, 2),
            "alpha_pct": _safe_round(alpha_pct, 2),
            "beta": _safe_round(beta_val, 2),
            "correlation": _safe_round(corr_val, 2),
            "volatility_pct": _safe_round(vol_pct, 2),
            "sharpe_ratio": _safe_round(sharpe_val, 2),
            "sortino_ratio": _safe_round(sortino_val, 2),
            "max_drawdown_pct": _safe_round(max_dd, 2),
            "max_dd_peak_date": max_dd_peak,
            "max_dd_trough_date": max_dd_trough,
            "recovered": recovered,
            "weighted_expense_ratio_pct": _safe_round(weighted_er_pct, 2),
            "est_annual_fees": _safe_round(est_annual_fees, 2),
            "periods_count": len(p_monthly_rets),
            "risk_free_rate_pct": round(RISK_FREE_RATE_ANNUAL * 100.0, 2),
        },
        "comparison_series": comparison_series,
        "drawdown_series": drawdown_series,
        "monthly_returns_matrix": monthly_returns_matrix,
    }


# ---------------------------------------------------------------------------
# Sub-Tab 2: Long-Term Forecast & Goals (FIRE / Income Goal)
# ---------------------------------------------------------------------------

def get_forecast_baseline(account_id: str | None = None) -> dict[str, Any]:
    dash = get_dashboard(account_id)
    divs = get_dividends(account_id)
    bs = dash["balance_sheet"]
    ma = dash.get("margin_analytics") or {}
    proj = divs.get("projections") or {}

    cutoff = (config.now_eastern().date() - timedelta(days=183)).isoformat()
    with db.get_conn() as conn:
        _, sel_ids = _resolve_account_filter(conn, account_id)
        ph = ",".join("?" for _ in sel_ids) if sel_ids else "''"
        contrib_row = (
            conn.execute(
                f"""
                SELECT COALESCE(SUM(amount), 0) AS total
                FROM transactions
                WHERE account_id IN ({ph})
                  AND type = 'Contribution'
                  AND date >= ?
                  AND amount > 0
                """,
                [*sel_ids, cutoff],
            ).fetchone()
            if sel_ids
            else None
        )
    avg_contrib_6m = round(float(contrib_row["total"] or 0.0) / 6.0, 2) if contrib_row else 0.0
    default_contrib = avg_contrib_6m if avg_contrib_6m > 0 else 1000.0

    saved_goals = _load_json_setting(KEY_GOALS, {})
    goals = {
        "horizon_years": int(saved_goals.get("horizon_years", 10)),
        "monthly_contribution": float(saved_goals.get("monthly_contribution", default_contrib)),
        "drip_pct": float(saved_goals.get("drip_pct", 100.0)),
        "price_growth_pct": float(saved_goals.get("price_growth_pct", 3.0)),
        "div_growth_pct": float(saved_goals.get("div_growth_pct", 2.0)),
        "include_margin_cost": bool(saved_goals.get("include_margin_cost", True)),
        "target_monthly_income": float(saved_goals.get("target_monthly_income", 3000.0)),
        "target_portfolio_value": float(saved_goals.get("target_portfolio_value", 250000.0)),
    }

    return {
        "accounts": dash["accounts"],
        "baseline": {
            "net_equity": _safe_round(bs.get("net_equity", 0.0), 2),
            "gross_value": _safe_round(bs.get("gross_value", 0.0), 2),
            "margin_used": _safe_round(bs.get("margin_used", 0.0), 2),
            "available_cash": _safe_round(bs.get("available_cash", 0.0), 2),
            "est_annual_div": _safe_round(proj.get("est_annual_income") or ma.get("est_annual_div", 0.0), 2),
            "est_monthly_div": _safe_round(proj.get("est_monthly_income") or ma.get("est_monthly_div", 0.0), 2),
            "forward_yield_pct": _safe_round(ma.get("portfolio_fwd_yield_pct") or proj.get("forward_yield", 0.0), 2),
            "est_monthly_margin_cost": _safe_round(ma.get("est_monthly_margin_cost", 0.0), 2),
            "effective_margin_rate_pct": _safe_round(ma.get("effective_margin_rate_pct", 5.25), 2),
            "avg_monthly_contribution_6m": _safe_round(avg_contrib_6m, 2),
        },
        "goals": goals,
    }


def save_goals(payload: dict[str, Any]) -> dict[str, Any]:
    def clamp_float(val: Any, lo: float, hi: float, default: float) -> float:
        try:
            f = float(val)
        except (TypeError, ValueError):
            return default
        if not math.isfinite(f):
            return default
        return max(lo, min(hi, f))

    horizon = int(round(clamp_float(payload.get("horizon_years"), 1, 40, 10)))
    goals = {
        "horizon_years": horizon,
        "monthly_contribution": round(clamp_float(payload.get("monthly_contribution"), 0, 1_000_000, 1000), 2),
        "drip_pct": round(clamp_float(payload.get("drip_pct"), 0, 100, 100), 1),
        "price_growth_pct": round(clamp_float(payload.get("price_growth_pct"), -20, 40, 3.0), 2),
        "div_growth_pct": round(clamp_float(payload.get("div_growth_pct"), -20, 40, 2.0), 2),
        "include_margin_cost": bool(payload.get("include_margin_cost", True)),
        "target_monthly_income": round(clamp_float(payload.get("target_monthly_income"), 0, 1_000_000, 3000), 2),
        "target_portfolio_value": round(clamp_float(payload.get("target_portfolio_value"), 0, 100_000_000, 250000), 2),
    }
    _save_json_setting(KEY_GOALS, goals)
    return {"ok": True, "goals": goals}


# ---------------------------------------------------------------------------
# Sub-Tab 3: Portfolio Rebalancer (Targets & Drift)
# ---------------------------------------------------------------------------

def get_rebalancer(account_id: str | None = None) -> dict[str, Any]:
    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        positions = _enriched_positions(conn, sel_ids, include_closed=False)
        acct_rows = (
            conn.execute(
                f"SELECT COALESCE(SUM(available_cash), 0) AS cash FROM accounts WHERE id IN ({','.join('?' for _ in sel_ids)})",
                sel_ids,
            ).fetchone()
            if sel_ids
            else None
        )
    available_cash = float(acct_rows["cash"] or 0.0) if acct_rows else 0.0

    # Aggregate same symbol across multiple accounts if viewing "all"
    by_sym: dict[str, dict[str, Any]] = {}
    for p in positions:
        sym = p["symbol"]
        mv = float(p.get("market_value") or 0.0)
        sh = float(p.get("shares") or 0.0)
        cb = p.get("cost_basis")
        if sym not in by_sym:
            by_sym[sym] = {
                "symbol": sym,
                "name": p.get("name") or sym,
                "sleeve": p.get("sleeve") or "Other",
                "shares": sh,
                "price": float(p.get("price") or 0.0),
                "market_value": mv,
                "cost_basis_sum": float(cb) if cb is not None else 0.0,
                "has_basis": cb is not None,
                "forward_yield": float(p.get("forward_yield") or 0.0),
            }
        else:
            agg = by_sym[sym]
            agg["shares"] += sh
            agg["market_value"] += mv
            if cb is not None:
                agg["cost_basis_sum"] += float(cb)
                agg["has_basis"] = True

    total_mv = sum(item["market_value"] for item in by_sym.values())
    saved = _load_json_setting(KEY_REBALANCE, {})
    saved_targets = dict(saved.get("targets") or {})
    saved_locked = set(saved.get("locked") or [])
    saved_settings = dict(saved.get("settings") or {})

    use_saved = any(sym in saved_targets for sym in by_sym)
    out_positions: list[dict[str, Any]] = []
    for sym, item in sorted(by_sym.items(), key=lambda kv: kv[1]["market_value"], reverse=True):
        cur_pct = (item["market_value"] / total_mv * 100.0) if total_mv > 0 else 0.0
        tgt_pct = float(saved_targets[sym]) if (use_saved and sym in saved_targets) else round(cur_pct, 2)
        avg_cost = (item["cost_basis_sum"] / item["shares"]) if (item["has_basis"] and item["shares"] > 0) else None
        below_avg = bool(avg_cost is not None and item["price"] > 0 and item["price"] < avg_cost)
        out_positions.append(
            {
                "symbol": sym,
                "name": item["name"],
                "sleeve": item["sleeve"],
                "shares": _safe_round(item["shares"], 4),
                "price": _safe_round(item["price"], 4),
                "avg_cost": _safe_round(avg_cost, 4),
                "market_value": _safe_round(item["market_value"], 2),
                "current_pct": _safe_round(cur_pct, 2),
                "target_pct": _safe_round(tgt_pct, 2),
                "locked": sym in saved_locked,
                "forward_yield": _safe_round(item["forward_yield"], 2),
                "below_avg_cost": below_avg,
            }
        )

    return {
        "accounts": all_accounts,
        "total_gross_value": _safe_round(total_mv, 2),
        "available_cash": _safe_round(available_cash, 2),
        "has_saved_targets": use_saved,
        "settings": {
            "mode": str(saved_settings.get("mode") or "topup"),
            "cash_to_deploy": _safe_round(float(saved_settings.get("cash_to_deploy", max(1000.0, available_cash))), 2),
            "whole_shares": bool(saved_settings.get("whole_shares", False)),
            "dip_boost": bool(saved_settings.get("dip_boost", False)),
        },
        "positions": out_positions,
    }


def save_rebalance_targets(payload: dict[str, Any]) -> dict[str, Any]:
    raw_targets = payload.get("targets")
    if not isinstance(raw_targets, dict):
        raise ValueError("targets must be an object mapping symbol -> percentage.")
    clean_targets: dict[str, float] = {}
    for sym, val in raw_targets.items():
        s = str(sym or "").strip().upper()
        if not s:
            continue
        try:
            f = float(val)
        except (TypeError, ValueError):
            continue
        if math.isfinite(f):
            clean_targets[s] = round(max(0.0, min(100.0, f)), 2)

    raw_locked = payload.get("locked") or []
    clean_locked = sorted({str(s).strip().upper() for s in raw_locked if str(s).strip()})

    raw_settings = payload.get("settings") or {}
    mode = str(raw_settings.get("mode") or "topup").lower()
    if mode not in ("topup", "full"):
        mode = "topup"
    try:
        cash = max(0.0, float(raw_settings.get("cash_to_deploy", 1000.0)))
    except (TypeError, ValueError):
        cash = 1000.0

    saved = {
        "targets": clean_targets,
        "locked": clean_locked,
        "settings": {
            "mode": mode,
            "cash_to_deploy": round(cash, 2),
            "whole_shares": bool(raw_settings.get("whole_shares", False)),
            "dip_boost": bool(raw_settings.get("dip_boost", False)),
        },
    }
    _save_json_setting(KEY_REBALANCE, saved)
    return {"ok": True, "saved": saved}


# ---------------------------------------------------------------------------
# Sub-Tab 4: Diversification, Expense Ratio & ETF X-Ray / Overlap
# ---------------------------------------------------------------------------

def _group_breakdown(rows: list[dict[str, Any]], key: str, total_mv: float) -> list[dict[str, Any]]:
    buckets: dict[str, dict[str, Any]] = {}
    for r in rows:
        name = str(r.get(key) or "Other")
        b = buckets.setdefault(name, {"name": name, "value": 0.0, "count": 0, "symbols": []})
        b["value"] += float(r["market_value"] or 0.0)
        b["count"] += 1
        b["symbols"].append(r["symbol"])
    ordered = sorted(buckets.values(), key=lambda x: x["value"], reverse=True)
    out = []
    for idx, b in enumerate(ordered):
        out.append(
            {
                "name": b["name"],
                "value": _safe_round(b["value"], 2),
                "pct": _safe_round((b["value"] / total_mv * 100.0) if total_mv > 0 else 0.0, 2),
                "count": b["count"],
                "symbols": b["symbols"],
                "color": _CATEGORY_COLORS[idx % len(_CATEGORY_COLORS)],
            }
        )
    return out


def get_diversification(account_id: str | None = None) -> dict[str, Any]:
    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        positions = _enriched_positions(conn, sel_ids, include_closed=False)

    calc_er = _load_calculator_expense_ratios()

    # Aggregate by symbol
    agg_map: dict[str, dict[str, Any]] = {}
    for p in positions:
        sym = p["symbol"]
        mv = float(p.get("market_value") or 0.0)
        if sym not in agg_map:
            agg_map[sym] = {
                "symbol": sym,
                "name": p.get("name") or sym,
                "sleeve": p.get("sleeve") or "Other",
                "market_value": mv,
            }
        else:
            agg_map[sym]["market_value"] += mv

    total_mv = sum(x["market_value"] for x in agg_map.values())
    enriched_rows: list[dict[str, Any]] = []
    etf_items: list[dict[str, Any]] = []

    classified_map: dict[str, dict[str, Any]] = {}
    inferred_stocks: list[str] = []
    for sym, item in agg_map.items():
        info = _classify_security(sym, item["name"], item["sleeve"], calc_er)
        classified_map[sym] = info
        if info.get("taxonomy_source") == "inferred" and not info.get("is_etf"):
            inferred_stocks.append(sym)

    finnhub_enriched_count = 0
    if inferred_stocks:
        from services import market_data  # local import avoids circularity
        fh_profiles = market_data.get_finnhub_profiles(inferred_stocks, max_live=8)
        for sym, prof in fh_profiles.items():
            if sym in classified_map and prof.get("sector"):
                classified_map[sym]["sector"] = prof["sector"]
                classified_map[sym]["region"] = prof.get("region") or classified_map[sym]["region"]
                classified_map[sym]["taxonomy_source"] = "finnhub"
                finnhub_enriched_count += 1

    est_annual_fees = 0.0
    for sym, item in sorted(agg_map.items(), key=lambda kv: kv[1]["market_value"], reverse=True):
        info = classified_map[sym]
        mv = item["market_value"]
        pct = (mv / total_mv * 100.0) if total_mv > 0 else 0.0
        er = float(info.get("expense_ratio") or 0.0)
        annual_fee = mv * (er / 100.0)
        est_annual_fees += annual_fee
        row = {
            "symbol": sym,
            "name": item["name"],
            "market_value": _safe_round(mv, 2),
            "weight_pct": _safe_round(pct, 2),
            "asset_class": info["asset_class"],
            "sector": info["sector"],
            "region": info["region"],
            "expense_ratio": _safe_round(er, 2),
            "annual_fee": _safe_round(annual_fee, 2),
            "index_family": info.get("index_family") or "OTHER",
            "is_etf": bool(info.get("is_etf")),
            "taxonomy_source": info.get("taxonomy_source") or "inferred",
        }
        enriched_rows.append(row)
        if row["is_etf"]:
            wmap = {u_sym: float(u_w) for u_sym, u_w in (info.get("top_holdings") or [])}
            etf_items.append(
                {
                    "symbol": sym,
                    "name": item["name"],
                    "market_value": _safe_round(mv, 2),
                    "weight_pct": _safe_round(pct, 2),
                    "index_family": row["index_family"],
                    "expense_ratio": row["expense_ratio"],
                    "holdings_map": wmap,
                }
            )

    # Concentration metrics (HHI & Effective Positions)
    weights_sorted = sorted([(r["market_value"] or 0.0) / total_mv for r in enriched_rows], reverse=True) if total_mv > 0 else []
    top1_pct = (weights_sorted[0] * 100.0) if len(weights_sorted) >= 1 else 0.0
    top5_pct = sum(weights_sorted[:5]) * 100.0
    top10_pct = sum(weights_sorted[:10]) * 100.0
    hhi = sum((w * 100.0) ** 2 for w in weights_sorted)
    eff_n = (1.0 / sum(w ** 2 for w in weights_sorted)) if weights_sorted and sum(w ** 2 for w in weights_sorted) > 0 else 0.0

    # ETF Look-Through underlying stock exposure
    lt_map: dict[str, dict[str, Any]] = {}
    for sym, item in agg_map.items():
        info = _classify_security(sym, item["name"], item["sleeve"], calc_er)
        mv = item["market_value"]
        if not info.get("is_etf"):
            entry = lt_map.setdefault(
                sym,
                {"symbol": sym, "direct_value": 0.0, "indirect_value": 0.0, "sources": []},
            )
            entry["direct_value"] += mv
        else:
            for u_sym, u_w in info.get("top_holdings") or []:
                if u_sym in ("US-TBILL", "GOLD"):
                    continue
                contrib = mv * (float(u_w) / 100.0)
                entry = lt_map.setdefault(
                    u_sym,
                    {"symbol": u_sym, "direct_value": 0.0, "indirect_value": 0.0, "sources": []},
                )
                entry["indirect_value"] += contrib
                entry["sources"].append(
                    {
                        "etf": sym,
                        "etf_weight_pct": _safe_round(float(u_w), 1),
                        "contrib_value": _safe_round(contrib, 2),
                        "contrib_pct": _safe_round((contrib / total_mv * 100.0) if total_mv > 0 else 0.0, 2),
                    }
                )

    lookthrough_rows = []
    for sym, e in lt_map.items():
        tot_v = e["direct_value"] + e["indirect_value"]
        if tot_v < 1.0:
            continue
        sources = sorted(e["sources"], key=lambda s: s["contrib_value"] or 0.0, reverse=True)
        lookthrough_rows.append(
            {
                "symbol": sym,
                "direct_value": _safe_round(e["direct_value"], 2),
                "direct_pct": _safe_round((e["direct_value"] / total_mv * 100.0) if total_mv > 0 else 0.0, 2),
                "indirect_value": _safe_round(e["indirect_value"], 2),
                "indirect_pct": _safe_round((e["indirect_value"] / total_mv * 100.0) if total_mv > 0 else 0.0, 2),
                "total_value": _safe_round(tot_v, 2),
                "total_pct": _safe_round((tot_v / total_mv * 100.0) if total_mv > 0 else 0.0, 2),
                "sources": sources,
            }
        )
    lookthrough_rows.sort(key=lambda r: r["total_value"] or 0.0, reverse=True)

    # Pairwise ETF overlap (top overlapping pairs)
    overlap_pairs: list[dict[str, Any]] = []
    for i in range(len(etf_items)):
        for j in range(i + 1, len(etf_items)):
            a = etf_items[i]
            b = etf_items[j]
            ma = a["holdings_map"]
            mb = b["holdings_map"]
            shared = sorted(set(ma.keys()) & set(mb.keys()))
            if not shared:
                continue
            raw_overlap = sum(min(ma[s], mb[s]) for s in shared)
            # Scale relative to the smaller tracked top-holdings sum so partial maps stay meaningful
            denom_a = sum(ma.values())
            denom_b = sum(mb.values())
            norm_denom = min(denom_a, denom_b) if (denom_a > 0 and denom_b > 0) else 100.0
            est_overlap_pct = min(100.0, (raw_overlap / norm_denom) * 100.0)
            if a["index_family"] == b["index_family"] and a["index_family"] not in ("DIRECT", "OTHER_ETF"):
                est_overlap_pct = max(est_overlap_pct, 92.0)
            if est_overlap_pct < 3.0:
                continue
            overlap_pairs.append(
                {
                    "etf_a": a["symbol"],
                    "etf_b": b["symbol"],
                    "same_family": a["index_family"] == b["index_family"] and a["index_family"] != "OTHER_ETF",
                    "index_family_a": a["index_family"],
                    "index_family_b": b["index_family"],
                    "overlap_pct": _safe_round(est_overlap_pct, 1),
                    "shared_count": len(shared),
                    "shared_symbols": sorted(shared, key=lambda s: min(ma[s], mb[s]), reverse=True)[:8],
                    "combined_value": _safe_round((a["market_value"] or 0.0) + (b["market_value"] or 0.0), 2),
                }
            )
    overlap_pairs.sort(key=lambda x: (x["overlap_pct"] or 0.0, x["combined_value"] or 0.0), reverse=True)

    return {
        "accounts": all_accounts,
        "total_gross_value": _safe_round(total_mv, 2),
        "positions_count": len(enriched_rows),
        "etf_count": len(etf_items),
        "asset_classes": _group_breakdown(enriched_rows, "asset_class", total_mv),
        "sectors": _group_breakdown(enriched_rows, "sector", total_mv),
        "regions": _group_breakdown(enriched_rows, "region", total_mv),
        "concentration": {
            "top1_pct": _safe_round(top1_pct, 2),
            "top5_pct": _safe_round(top5_pct, 2),
            "top10_pct": _safe_round(top10_pct, 2),
            "hhi": _safe_round(hhi, 0),
            "effective_positions": _safe_round(eff_n, 1),
        },
        "expense_summary": {
            "weighted_er_pct": _safe_round((est_annual_fees / total_mv * 100.0) if total_mv > 0 else 0.0, 2),
            "est_annual_fees": _safe_round(est_annual_fees, 2),
            "est_monthly_fees": _safe_round(est_annual_fees / 12.0, 2),
            "holdings": sorted(enriched_rows, key=lambda r: r["annual_fee"] or 0.0, reverse=True),
        },
        "lookthrough_holdings": lookthrough_rows[:25],
        "etf_items": etf_items,
        "etf_overlap_pairs": overlap_pairs[:20],
        "finnhub_enriched_count": finnhub_enriched_count,
        "note": "Sector, region, expense ratio, and ETF look-through weights use curated approximate index profiles (plus 30-day cached Finnhub profile2 enrichment for individual stocks when a Finnhub key is configured).",
    }


# ---------------------------------------------------------------------------
# Sub-Tab 5: Dividend Growth & Quality (YoY + Experimental Health Score)
# ---------------------------------------------------------------------------

_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
_EXPECTED_BY_CADENCE = {
    "Weekly": 52,
    "Monthly": 12,
    "Quarterly": 4,
    "Semi-Annual": 2,
    "Annual": 1,
}


def get_dividend_quality(account_id: str | None = None) -> dict[str, Any]:
    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        positions = _enriched_positions(conn, sel_ids, include_closed=False)
        ph = ",".join("?" for _ in sel_ids) if sel_ids else "''"

        div_txs = (
            conn.execute(
                f"""
                SELECT date, symbol, amount, type
                FROM transactions
                WHERE account_id IN ({ph})
                  AND type IN ('Dividend', 'Capital Gain Distribution')
                ORDER BY date ASC
                """,
                sel_ids,
            ).fetchall()
            if sel_ids
            else []
        )
        mkt_div_rows = conn.execute(
            "SELECT symbol, ex_date, amount FROM market_dividends ORDER BY ex_date ASC"
        ).fetchall()

    # YoY Monthly Dividend Totals
    ym_totals: dict[int, dict[int, float]] = {}
    tx_by_sym: dict[str, list[tuple[date, float]]] = {}
    for r in div_txs:
        ds = str(r["date"])[:10]
        amt = abs(float(r["amount"] or 0.0))
        if amt <= 0:
            continue
        try:
            dt = date.fromisoformat(ds)
        except ValueError:
            continue
        ym_totals.setdefault(dt.year, {})
        ym_totals[dt.year][dt.month] = ym_totals[dt.year].get(dt.month, 0.0) + amt
        sym = str(r["symbol"] or "").strip().upper()
        if sym:
            tx_by_sym.setdefault(sym, []).append((dt, amt))

    years = sorted(ym_totals.keys())[-4:]  # Show up to last 4 calendar years
    cur_yr = years[-1] if years else config.now_eastern().year
    prev_yr = years[-2] if len(years) >= 2 else None

    annual_totals = {
        str(y): _safe_round(sum(ym_totals[y].values()), 2)
        for y in years
    }
    by_month = []
    for m in range(1, 13):
        vals = {str(y): _safe_round(ym_totals.get(y, {}).get(m, 0.0), 2) for y in years}
        yoy_pct: float | None = None
        if prev_yr is not None:
            v_cur = ym_totals.get(cur_yr, {}).get(m, 0.0)
            v_prev = ym_totals.get(prev_yr, {}).get(m, 0.0)
            if v_prev > 0 and v_cur > 0:
                yoy_pct = (v_cur / v_prev - 1.0) * 100.0
        by_month.append(
            {
                "month": m,
                "label": _MONTH_NAMES[m - 1],
                "values": vals,
                "yoy_pct": _safe_round(yoy_pct, 1),
            }
        )

    mkt_by_sym: dict[str, list[tuple[date, float]]] = {}
    for r in mkt_div_rows:
        try:
            d = date.fromisoformat(str(r["ex_date"])[:10])
            amt = float(r["amount"] or 0.0)
            if amt > 0:
                mkt_by_sym.setdefault(r["symbol"], []).append((d, amt))
        except ValueError:
            continue

    one_yr_ago = config.now_eastern().date() - timedelta(days=365)
    # Deduplicate active positions by symbol
    pos_by_sym: dict[str, dict[str, Any]] = {}
    for p in positions:
        sym = p["symbol"]
        mv = float(p.get("market_value") or 0.0)
        if sym not in pos_by_sym or mv > float(pos_by_sym[sym].get("market_value") or 0.0):
            pos_by_sym[sym] = p

    holdings_quality: list[dict[str, Any]] = []
    scores_weighted_sum = 0.0
    scores_weight_total = 0.0
    growing_cnt = 0
    stable_cnt = 0
    declining_cnt = 0

    for sym, p in sorted(pos_by_sym.items(), key=lambda kv: float(kv[1].get("market_value") or 0.0), reverse=True):
        mv = float(p.get("market_value") or 0.0)
        cadence = p.get("cadence") or "—"
        fwd_yield = p.get("forward_yield")
        proj_annual = float(p.get("proj_annual_div") or 0.0)
        events = mkt_by_sym.get(sym, [])
        event_source = "market"
        if len(events) < 2 and sym in tx_by_sym:
            # Fallback to user dollar payments (rough stability/consistency proxy)
            sh = max(1e-6, float(p.get("shares") or 1.0))
            events = [(d, a / sh) for d, a in tx_by_sym[sym]]
            event_source = "activity"

        if not events and proj_annual <= 0 and (fwd_yield is None or float(fwd_yield) <= 0):
            continue

        events_12m = [(d, a) for d, a in events if d >= one_yr_ago]
        expected_12m = _EXPECTED_BY_CADENCE.get(cadence, max(1, len(events_12m)))
        pays_12m = len(events_12m)
        consistency_pct = min(100.0, (pays_12m / expected_12m * 100.0)) if expected_12m > 0 else 0.0

        # DPS Trend: recent 3 payouts avg vs prior 3 payouts avg
        dps_trend_pct: float | None = None
        if len(events) >= 6:
            recent_avg = statistics.mean([a for _, a in events[-3:]])
            prior_avg = statistics.mean([a for _, a in events[-6:-3]])
            if prior_avg > 0:
                dps_trend_pct = (recent_avg / prior_avg - 1.0) * 100.0
        elif len(events) >= 2:
            if events[0][1] > 0:
                dps_trend_pct = (events[-1][1] / events[0][1] - 1.0) * 100.0

        if dps_trend_pct is None:
            trend_label = "Insufficient"
        elif dps_trend_pct > 2.0:
            trend_label = "Growing"
            growing_cnt += 1
        elif dps_trend_pct < -2.0:
            trend_label = "Declining"
            declining_cnt += 1
        else:
            trend_label = "Stable"
            stable_cnt += 1

        # Coefficient of variation (volatility of payout per share)
        dps_cv_pct: float | None = None
        if len(events_12m) >= 3:
            vals = [a for _, a in events_12m]
            mean_v = statistics.mean(vals)
            if mean_v > 0:
                dps_cv_pct = (statistics.stdev(vals) / mean_v) * 100.0

        # Transparent 0-100 Experimental Health Score
        # 1) Total Return Health (0-35)
        tr_pct = p.get("total_return_pct")
        if tr_pct is None:
            s_tr = 20.0
        elif tr_pct >= 15:
            s_tr = 35.0
        elif tr_pct >= 5:
            s_tr = 28.0 + (tr_pct - 5.0) * 0.7
        elif tr_pct >= 0:
            s_tr = 22.0 + tr_pct * 1.2
        elif tr_pct >= -10:
            s_tr = max(6.0, 22.0 + tr_pct * 1.6)
        else:
            s_tr = 4.0

        # 2) NAV / Price Retention (0-20)
        gain_pct = p.get("total_gain_pct")
        if gain_pct is None:
            s_nav = 12.0
        elif gain_pct >= 0:
            s_nav = 20.0
        elif gain_pct >= -5:
            s_nav = 16.0
        elif gain_pct >= -15:
            s_nav = 11.0
        elif gain_pct >= -25:
            s_nav = 6.0
        else:
            s_nav = 2.0

        # 3) DPS Trend Stability (0-25)
        if dps_trend_pct is None:
            s_trend = 14.0
        elif dps_trend_pct >= 5:
            s_trend = 25.0
        elif dps_trend_pct >= 0:
            s_trend = 20.0 + dps_trend_pct
        elif dps_trend_pct >= -5:
            s_trend = 15.0 + (dps_trend_pct + 5.0)
        elif dps_trend_pct >= -15:
            s_trend = max(5.0, 15.0 + (dps_trend_pct + 5.0))
        else:
            s_trend = 3.0

        # 4) Payout Consistency & Smoothness (0-20)
        s_cons = (consistency_pct / 100.0) * 12.0
        if dps_cv_pct is None:
            s_smooth = 5.0
        elif dps_cv_pct <= 5:
            s_smooth = 8.0
        elif dps_cv_pct <= 15:
            s_smooth = 6.0
        elif dps_cv_pct <= 30:
            s_smooth = 3.5
        else:
            s_smooth = 1.5
        s_payout = min(20.0, s_cons + s_smooth)

        health_score = round(min(100.0, max(0.0, s_tr + s_nav + s_trend + s_payout)), 1)
        if health_score >= 75:
            health_band = "Strong"
        elif health_score >= 55:
            health_band = "Fair"
        else:
            health_band = "Watch"

        if mv > 0:
            scores_weighted_sum += health_score * mv
            scores_weight_total += mv

        holdings_quality.append(
            {
                "symbol": sym,
                "name": p.get("name") or sym,
                "sleeve": p.get("sleeve") or "Other",
                "market_value": _safe_round(mv, 2),
                "cadence": cadence,
                "forward_yield": _safe_round(fwd_yield, 2),
                "total_gain_pct": _safe_round(gain_pct, 2),
                "total_return_pct": _safe_round(tr_pct, 2),
                "payments_12m": pays_12m,
                "expected_12m": expected_12m,
                "consistency_pct": _safe_round(consistency_pct, 0),
                "dps_trend_pct": _safe_round(dps_trend_pct, 1),
                "trend_label": trend_label,
                "dps_cv_pct": _safe_round(dps_cv_pct, 1),
                "health_score": health_score,
                "health_band": health_band,
                "score_breakdown": {
                    "total_return": round(s_tr, 1),
                    "nav_retention": round(s_nav, 1),
                    "dps_trend": round(s_trend, 1),
                    "consistency": round(s_payout, 1),
                },
                "event_source": event_source,
            }
        )

    weighted_health = (scores_weighted_sum / scores_weight_total) if scores_weight_total > 0 else None

    return {
        "accounts": all_accounts,
        "yoy": {
            "years": years,
            "current_year": cur_yr,
            "prior_year": prev_yr,
            "annual_totals": annual_totals,
            "by_month": by_month,
        },
        "summary": {
            "weighted_health_score": _safe_round(weighted_health, 1),
            "tracked_count": len(holdings_quality),
            "growing_count": growing_cnt,
            "stable_count": stable_cnt,
            "declining_count": declining_cnt,
        },
        "holdings": holdings_quality,
        "note": "Experimental Health Score blends Total Return (35 pts), NAV Retention (20 pts), DPS Trend (25 pts), and Payout Consistency/Smoothness (20 pts).",
    }
