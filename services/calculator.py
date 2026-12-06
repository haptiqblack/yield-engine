"""Paycheck Calculator & ETF Watchlist persistence, quote enrichment, and refresh service."""

from __future__ import annotations

import json
import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from copy import deepcopy
from typing import Any

import config
import db
from services import analytics, market_data
from services.parser import normalize_symbol as _parser_normalize_symbol
from services.parser import parse_float

CALCULATOR_SETTING_KEY = "paycheck_calculator_config"

BUCKET_PALETTE: list[str] = [
    "#3b82f6",
    "#06b6d4",
    "#10b981",
    "#a855f7",
    "#f59e0b",
    "#ec4899",
    "#6366f1",
    "#14b8a6",
]

DEFAULT_ASSET_TYPES: list[dict[str, str]] = [
    {"id": "core-anchor", "name": "Core / Anchor", "color": "#3b82f6"},
    {"id": "factor-tilt", "name": "Factor / Tilt", "color": "#a855f7"},
    {"id": "high-yield-weekly", "name": "High-Yield / Weekly", "color": "#f59e0b"},
    {"id": "hedge-global", "name": "Hedge / Global", "color": "#06b6d4"},
    {"id": "cash-collateral", "name": "Cash / Collateral", "color": "#10b981"},
]

_LEGACY_TYPE_FALLBACK: dict[str, str] = {
    "Foundation": "Core / Anchor",
    "Strategic Tilts": "Factor / Tilt",
    "Diversifiers": "Hedge / Global",
}

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_SLUG_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_EXCHANGE_PREFIX_RE = re.compile(r"^[A-Z0-9_-]+:")

_DEFAULT_GROWTH_WATCHLIST: list[dict[str, Any]] = []

_DEFAULT_DIVIDENDS_WATCHLIST: list[dict[str, Any]] = []

_DEFAULT_SYMBOL_TYPE_MAP: dict[str, str] = {}


def default_calculator_config() -> dict[str, Any]:
    """Return default Paycheck Calculator configuration."""
    return {
        "paycheck_amount": 1000.0,
        "buckets": [
            {
                "id": "dividends",
                "name": "Income / Dividends",
                "color": "#3b82f6",
                "weight_pct": 50.0,
                "assets": [],
            },
            {
                "id": "growth",
                "name": "Core / Growth",
                "color": "#06b6d4",
                "weight_pct": 50.0,
                "assets": [],
            },
        ],
        "checklist": {
            "checked_keys": [],
            "updated_at": None,
        },
        "asset_types": deepcopy(DEFAULT_ASSET_TYPES),
        "asset_type_map": {},
        "watchlist": {
            "growth": deepcopy(_DEFAULT_GROWTH_WATCHLIST),
            "dividends": deepcopy(_DEFAULT_DIVIDENDS_WATCHLIST),
        },
    }


def _normalize_symbol(raw: Any) -> str:
    """Normalize tickers, stripping Google Finance exchange prefixes like BATS:TDAQ."""
    text = str(raw or "").strip().upper()
    if not text:
        return ""
    if _EXCHANGE_PREFIX_RE.match(text):
        text = text.split(":", 1)[1].strip()
    sym = _parser_normalize_symbol(text)
    cleaned = re.sub(r"[^A-Z0-9.\-]", "", sym)
    return cleaned[:16]


def _clamp_pct(val: Any, default: float = 0.0, max_pct: float = 1000.0) -> float:
    parsed = parse_float(val, default)
    if parsed is None:
        return default
    return round(max(0.0, min(max_pct, float(parsed))), 2)


def _slugify_bucket_id(raw_id: Any, name: str, used_ids: set[str]) -> str:
    base_raw = str(raw_id or name or "bucket").strip().lower()
    slug = _SLUG_NON_ALNUM_RE.sub("-", base_raw).strip("-") or "bucket"
    cand = slug
    idx = 2
    while cand in used_ids:
        cand = f"{slug}-{idx}"
        idx += 1
    used_ids.add(cand)
    return cand


def _normalize_weights_100(items: list[dict[str, Any]], respect_locked: bool = False) -> None:
    """Normalize a list of {weight_pct, ...} items so weights sum to exactly 100.00%."""
    if not items:
        return
    total_all = sum(float(x.get("weight_pct") or 0.0) for x in items)
    if abs(total_all - 100.0) < 0.01:
        return

    if respect_locked:
        locked_items = [x for x in items if x.get("locked")]
        unlocked_items = [x for x in items if not x.get("locked")]
        locked_sum = sum(float(x.get("weight_pct") or 0.0) for x in locked_items)
        if unlocked_items and locked_sum <= 100.0:
            target_pool = unlocked_items
            target_total = round(100.0 - locked_sum, 2)
        else:
            target_pool = items
            target_total = 100.0
    else:
        target_pool = items
        target_total = 100.0

    pool_sum = sum(float(x.get("weight_pct") or 0.0) for x in target_pool)
    if pool_sum <= 0:
        even = round(target_total / len(target_pool), 2)
        for idx, item in enumerate(target_pool):
            item["weight_pct"] = round(target_total - even * (len(target_pool) - 1), 2) if idx == 0 else even
        return

    running = 0.0
    max_idx = 0
    max_val = -1.0
    for idx, item in enumerate(target_pool):
        cur = float(item.get("weight_pct") or 0.0)
        if cur > max_val:
            max_val = cur
            max_idx = idx
        scaled = round((cur / pool_sum) * target_total, 2)
        item["weight_pct"] = scaled
        running += scaled
    diff = round(target_total - running, 2)
    if diff != 0:
        target_pool[max_idx]["weight_pct"] = round(
            max(0.0, min(100.0, target_pool[max_idx]["weight_pct"] + diff)), 2
        )


def _sanitize_asset_types(raw_types: Any) -> list[dict[str, str]]:
    if not isinstance(raw_types, list):
        return deepcopy(DEFAULT_ASSET_TYPES)
    used_ids: set[str] = set()
    used_names: set[str] = set()
    cleaned: list[dict[str, str]] = []
    for idx, t in enumerate(raw_types):
        if not isinstance(t, dict):
            continue
        name = str(t.get("name") or "").strip()[:40]
        if not name:
            continue
        lower_name = name.lower()
        if lower_name in used_names:
            continue
        used_names.add(lower_name)
        tid = _slugify_bucket_id(t.get("id"), name, used_ids)
        color = str(t.get("color") or "").strip()
        if not _HEX_COLOR_RE.match(color):
            color = BUCKET_PALETTE[idx % len(BUCKET_PALETTE)]
        cleaned.append({"id": tid, "name": name, "color": color})
    return cleaned if cleaned else deepcopy(DEFAULT_ASSET_TYPES)


def _sanitize_watchlist_items(
    raw_items: Any,
    valid_type_names: set[str],
    migrate_legacy: bool = False,
) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list):
        return []
    seen: set[str] = set()
    cleaned: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        sym = _normalize_symbol(item.get("symbol"))
        if not sym or sym in seen:
            continue
        seen.add(sym)
        name = str(item.get("name") or sym).strip()[:120]
        er = parse_float(item.get("expense_ratio"))
        if er is not None:
            er = round(max(0.0, min(20.0, float(er))), 4)
        cat = str(item.get("category") or "").strip()
        if migrate_legacy and cat in _LEGACY_TYPE_FALLBACK:
            cat = _DEFAULT_SYMBOL_TYPE_MAP.get(sym, _LEGACY_TYPE_FALLBACK[cat])
        if cat not in valid_type_names:
            cat = ""
        ey = parse_float(item.get("est_yield"))
        if ey is not None:
            ey = round(max(0.0, min(200.0, float(ey))), 2)
        cleaned.append(
            {
                "symbol": sym,
                "name": name or sym,
                "expense_ratio": er,
                "category": cat,
                "est_yield": ey,
            }
        )
    return cleaned


def _sanitize_config(
    raw: dict[str, Any],
    base: dict[str, Any] | None = None,
    migrate_legacy: bool = False,
) -> dict[str, Any]:
    """Validate and normalize partial or full Paycheck Calculator configuration."""
    fallback = deepcopy(base or default_calculator_config())
    if not isinstance(raw, dict):
        raise ValueError("Configuration payload must be a JSON object.")

    paycheck_raw = raw.get("paycheck_amount", fallback["paycheck_amount"])
    paycheck_val = parse_float(paycheck_raw)
    if paycheck_val is None or paycheck_val < 0:
        raise ValueError("paycheck_amount must be a non-negative number.")
    paycheck_amount = round(min(100_000_000.0, float(paycheck_val)), 2)

    raw_types = raw.get("asset_types", fallback.get("asset_types", DEFAULT_ASSET_TYPES))
    asset_types = _sanitize_asset_types(raw_types)
    valid_type_names = {t["name"] for t in asset_types}

    raw_buckets = raw.get("buckets", fallback["buckets"])
    if not isinstance(raw_buckets, list) or len(raw_buckets) == 0:
        raise ValueError("At least one allocation bucket is required.")

    used_ids: set[str] = set()
    buckets: list[dict[str, Any]] = []
    for idx, b in enumerate(raw_buckets):
        if not isinstance(b, dict):
            continue
        name = str(b.get("name") or "").strip()[:60]
        if not name:
            name = f"Bucket {idx + 1}"
        bid = _slugify_bucket_id(b.get("id"), name, used_ids)
        color = str(b.get("color") or "").strip()
        if not _HEX_COLOR_RE.match(color):
            color = BUCKET_PALETTE[idx % len(BUCKET_PALETTE)]
        weight_pct = _clamp_pct(b.get("weight_pct"), 0.0, 100.0)

        seen_syms: set[str] = set()
        assets: list[dict[str, Any]] = []
        for a in b.get("assets") or []:
            if not isinstance(a, dict):
                continue
            sym = _normalize_symbol(a.get("symbol"))
            if not sym or sym in seen_syms:
                continue
            seen_syms.add(sym)
            assets.append(
                {
                    "symbol": sym,
                    "weight_pct": _clamp_pct(a.get("weight_pct"), 0.0, 100.0),
                    "locked": bool(a.get("locked", False)),
                }
            )
        _normalize_weights_100(assets, respect_locked=True)

        buckets.append(
            {
                "id": bid,
                "name": name,
                "color": color,
                "weight_pct": weight_pct,
                "assets": assets,
            }
        )

    if not buckets:
        raise ValueError("At least one valid allocation bucket is required.")

    _normalize_weights_100(buckets, respect_locked=False)

    raw_chk = raw.get("checklist", fallback["checklist"])
    if not isinstance(raw_chk, dict):
        raw_chk = fallback["checklist"]
    raw_keys = raw_chk.get("checked_keys") or []
    seen_keys: set[str] = set()
    checked_keys: list[str] = []
    if isinstance(raw_keys, list):
        for k in raw_keys:
            ks = str(k or "").strip()
            if not ks or ":" not in ks or ks in seen_keys:
                continue
            b_part, s_part = ks.split(":", 1)
            norm_s = _normalize_symbol(s_part)
            if b_part in used_ids and norm_s:
                norm_k = f"{b_part}:{norm_s}"
                if norm_k not in seen_keys:
                    seen_keys.add(norm_k)
                    checked_keys.append(norm_k)

    checklist = {
        "checked_keys": checked_keys,
        "updated_at": config.utc_iso() if "checklist" in raw else raw_chk.get("updated_at"),
    }

    raw_wl = raw.get("watchlist", fallback["watchlist"])
    if not isinstance(raw_wl, dict):
        raw_wl = fallback["watchlist"]

    watchlist = {
        "growth": _sanitize_watchlist_items(
            raw_wl.get("growth", fallback["watchlist"]["growth"]),
            valid_type_names,
            migrate_legacy=migrate_legacy,
        ),
        "dividends": _sanitize_watchlist_items(
            raw_wl.get("dividends", fallback["watchlist"]["dividends"]),
            valid_type_names,
            migrate_legacy=migrate_legacy,
        ),
    }

    raw_type_map = raw.get("asset_type_map", fallback.get("asset_type_map", {}))
    asset_type_map: dict[str, str] = {}
    if isinstance(raw_type_map, dict):
        for k, v in raw_type_map.items():
            sym = _normalize_symbol(k)
            tname = str(v or "").strip()
            if sym and tname in valid_type_names:
                asset_type_map[sym] = tname

    return {
        "paycheck_amount": paycheck_amount,
        "buckets": buckets,
        "checklist": checklist,
        "asset_types": asset_types,
        "asset_type_map": asset_type_map,
        "watchlist": watchlist,
    }


def get_calculator_config() -> dict[str, Any]:
    """Load persisted calculator configuration or return default configuration."""
    raw = db.get_setting(CALCULATOR_SETTING_KEY)
    if not raw:
        return default_calculator_config()
    try:
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            return default_calculator_config()
        migrate_legacy = "asset_types" not in parsed
        return _sanitize_config(parsed, base=default_calculator_config(), migrate_legacy=migrate_legacy)
    except Exception:
        return default_calculator_config()


def save_calculator_config(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate and persist updated calculator configuration."""
    current = get_calculator_config()
    cleaned = _sanitize_config(payload, base=current)
    db.set_setting(CALCULATOR_SETTING_KEY, json.dumps(cleaned))
    return cleaned


def reset_calculator_config() -> dict[str, Any]:
    """Restore default Paycheck Calculator configuration."""
    cleaned = default_calculator_config()
    db.set_setting(CALCULATOR_SETTING_KEY, json.dumps(cleaned))
    return cleaned


def _collect_all_config_symbols(cfg: dict[str, Any]) -> list[str]:
    syms: set[str] = set()
    for b in cfg.get("buckets") or []:
        for a in b.get("assets") or []:
            if a.get("symbol"):
                syms.add(a["symbol"])
    wl = cfg.get("watchlist") or {}
    for list_key in ("growth", "dividends"):
        for item in wl.get(list_key) or []:
            if item.get("symbol"):
                syms.add(item["symbol"])
    return sorted(syms)


def _parse_sparkline(raw_json: str | None) -> list[dict[str, Any]]:
    if not raw_json:
        return []
    try:
        parsed = json.loads(raw_json)
        if isinstance(parsed, list):
            return parsed
    except Exception:
        pass
    return []


def get_calculator_payload(account_id: str | None = None) -> dict[str, Any]:
    """Return calculator config merged with live positions, quotes, dividend yields, and 52W metrics."""
    cfg = get_calculator_config()
    config_symbols = _collect_all_config_symbols(cfg)

    watchlist_lookup: dict[str, dict[str, Any]] = {}
    for list_key in ("dividends", "growth"):
        for item in (cfg.get("watchlist") or {}).get(list_key) or []:
            watchlist_lookup.setdefault(item["symbol"], item)

    with db.get_conn() as conn:
        _, sel_ids = analytics._resolve_account_filter(conn, account_id)

        pos_map: dict[str, dict[str, Any]] = {}
        portfolio_symbols: list[dict[str, Any]] = []
        if sel_ids:
            ph = ",".join("?" for _ in sel_ids)
            pos_rows = conn.execute(
                f"""
                SELECT symbol,
                       MAX(name) AS name,
                       SUM(shares) AS shares,
                       MAX(price) AS price,
                       SUM(market_value) AS market_value,
                       MAX(sleeve) AS sleeve
                FROM positions
                WHERE account_id IN ({ph}) AND shares > 0
                GROUP BY symbol
                ORDER BY market_value DESC
                """,
                sel_ids,
            ).fetchall()
            for r in pos_rows:
                d = dict(r)
                sym = str(d["symbol"] or "").upper()
                if not sym:
                    continue
                pos_map[sym] = d
                portfolio_symbols.append(
                    {
                        "symbol": sym,
                        "name": d.get("name") or sym,
                        "shares": round(float(d.get("shares") or 0.0), 4),
                        "price": round(float(d.get("price") or 0.0), 4),
                        "market_value": round(float(d.get("market_value") or 0.0), 2),
                        "sleeve": d.get("sleeve") or analytics.auto_classify_sleeve(sym, d.get("name") or ""),
                    }
                )

        all_syms = sorted(set(config_symbols) | set(pos_map.keys()))
        mq_map: dict[str, dict[str, Any]] = {}
        dm_map: dict[str, dict[str, Any]] = {}
        wm_map: dict[str, dict[str, Any]] = {}

        if all_syms:
            ph = ",".join("?" for _ in all_syms)
            for r in conn.execute(f"SELECT * FROM market_quotes WHERE symbol IN ({ph})", all_syms).fetchall():
                mq_map[r["symbol"]] = dict(r)
            for r in conn.execute(f"SELECT * FROM dividend_meta WHERE symbol IN ({ph})", all_syms).fetchall():
                dm_map[r["symbol"]] = dict(r)
            for r in conn.execute(f"SELECT * FROM watchlist_metrics WHERE symbol IN ({ph})", all_syms).fetchall():
                wm_map[r["symbol"]] = dict(r)

        stats_row = conn.execute(
            "SELECT MAX(updated_at) AS last_updated, COUNT(*) AS cnt FROM watchlist_metrics"
        ).fetchone()
        watchlist_last_updated = stats_row["last_updated"] if stats_row else None
        watchlist_cached_count = int(stats_row["cnt"] or 0) if stats_row else 0

    quotes: dict[str, dict[str, Any]] = {}
    for sym in all_syms:
        mq = mq_map.get(sym) or {}
        dm = dm_map.get(sym) or {}
        wm = wm_map.get(sym) or {}
        pos = pos_map.get(sym) or {}
        wl = watchlist_lookup.get(sym) or {}

        mq_ts = str(mq.get("updated_at") or "")
        wm_ts = str(wm.get("updated_at") or "")
        mq_price = parse_float(mq.get("price"))
        wm_price = parse_float(wm.get("price"))
        pos_price = parse_float(pos.get("price"))

        # Prefer freshest non-zero live quote
        if mq_price and mq_price > 0 and (not wm_price or mq_ts >= wm_ts):
            price = mq_price
            day_change = parse_float(mq.get("day_change"))
            day_change_pct = parse_float(mq.get("day_change_pct"))
            quote_updated_at = mq_ts or wm_ts or None
        elif wm_price and wm_price > 0:
            price = wm_price
            day_change = parse_float(wm.get("day_change"))
            day_change_pct = parse_float(wm.get("day_change_pct"))
            quote_updated_at = wm_ts or None
        elif pos_price and pos_price > 0:
            price = pos_price
            day_change = parse_float(mq.get("day_change"))
            day_change_pct = parse_float(mq.get("day_change_pct"))
            quote_updated_at = mq_ts or None
        else:
            price = None
            day_change = None
            day_change_pct = None
            quote_updated_at = None

        w52_high = parse_float(wm.get("week52_high"))
        w52_low = parse_float(wm.get("week52_low"))
        pct_from_high = parse_float(wm.get("pct_from_high"))
        if price is not None and price > 0 and w52_high is not None and w52_high > 0:
            w52_high = max(w52_high, price)
            if w52_low is not None and w52_low > 0:
                w52_low = min(w52_low, price)
            pct_from_high = round(((price - w52_high) / w52_high) * 100.0, 2)

        dm_yield = parse_float(dm.get("forward_yield"))
        wm_yield = parse_float(wm.get("forward_yield"))
        manual_yield = parse_float(wl.get("est_yield"))

        if dm_yield is not None and dm_yield > 0:
            forward_yield = round(dm_yield, 2)
            yield_source = "portfolio"
        elif wm_yield is not None and wm_yield > 0:
            forward_yield = round(wm_yield, 2)
            yield_source = "yahoo"
        elif manual_yield is not None and manual_yield > 0:
            forward_yield = round(manual_yield, 2)
            yield_source = "manual"
        else:
            forward_yield = None
            yield_source = None

        held_shares = round(float(pos.get("shares") or 0.0), 4)
        held_value = round(float(pos.get("market_value") or 0.0), 2)
        display_name = wl.get("name") or mq.get("name") or wm.get("name") or pos.get("name") or sym

        quotes[sym] = {
            "symbol": sym,
            "name": display_name,
            "price": round(price, 4) if price is not None else None,
            "day_change": round(day_change, 4) if day_change is not None else None,
            "day_change_pct": round(day_change_pct, 2) if day_change_pct is not None else None,
            "week52_high": round(w52_high, 4) if w52_high is not None else None,
            "week52_low": round(w52_low, 4) if w52_low is not None else None,
            "pct_from_high": pct_from_high,
            "forward_yield": forward_yield,
            "yield_source": yield_source,
            "cadence": dm.get("cadence") or None,
            "annual_div_per_share": parse_float(dm.get("annual_div_per_share")),
            "sparkline": _parse_sparkline(wm.get("sparkline_json")),
            "is_held": held_shares > 0,
            "held_shares": held_shares,
            "held_value": held_value,
            "updated_at": quote_updated_at,
        }

    return {
        "config": cfg,
        "quotes": quotes,
        "portfolio_symbols": portfolio_symbols,
        "watchlist_last_updated": watchlist_last_updated,
        "watchlist_cached_count": watchlist_cached_count,
        "bucket_palette": BUCKET_PALETTE,
        "asset_types": cfg["asset_types"],
        "watchlist_categories": [t["name"] for t in cfg["asset_types"]],
    }


def refresh_watchlist_metrics(
    symbols: list[str] | None = None,
    account_id: str | None = None,
) -> dict[str, Any]:
    """Fetch 1Y Yahoo quotes, 52W ranges, TTM yields, and weekly sparklines for calculator symbols."""
    started = time.perf_counter()
    cfg = get_calculator_config()
    if symbols:
        target = sorted({s for s in (_normalize_symbol(x) for x in symbols) if s})
    else:
        target = _collect_all_config_symbols(cfg)

    results: list[dict[str, Any]] = []
    failed: list[str] = []

    if target:
        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = {pool.submit(market_data.fetch_watchlist_symbol_metrics, sym): sym for sym in target}
            for fut in as_completed(futs):
                sym = futs[fut]
                try:
                    item = fut.result()
                    if item:
                        results.append(item)
                    else:
                        failed.append(sym)
                except Exception:
                    failed.append(sym)

    if results:
        with db._DB_LOCK, db.get_conn() as conn:
            for item in results:
                conn.execute(
                    """
                    INSERT INTO watchlist_metrics(
                        symbol, name, price, prev_close, day_change, day_change_pct,
                        week52_high, week52_low, pct_from_high, forward_yield,
                        sparkline_json, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(symbol) DO UPDATE SET
                        name = COALESCE(NULLIF(excluded.name, ''), watchlist_metrics.name),
                        price = excluded.price,
                        prev_close = excluded.prev_close,
                        day_change = excluded.day_change,
                        day_change_pct = excluded.day_change_pct,
                        week52_high = excluded.week52_high,
                        week52_low = excluded.week52_low,
                        pct_from_high = excluded.pct_from_high,
                        forward_yield = excluded.forward_yield,
                        sparkline_json = excluded.sparkline_json,
                        updated_at = excluded.updated_at
                    """,
                    (
                        item["symbol"],
                        item["name"],
                        item["price"],
                        item["prev_close"],
                        item["day_change"],
                        item["day_change_pct"],
                        item["week52_high"],
                        item["week52_low"],
                        item["pct_from_high"],
                        item["forward_yield"],
                        json.dumps(item.get("sparkline") or []),
                        item["updated_at"],
                    ),
                )

    duration_ms = int((time.perf_counter() - started) * 1000)
    payload = get_calculator_payload(account_id=account_id)
    return {
        "ok": True,
        "updated": len(results),
        "failed": sorted(failed),
        "duration_ms": duration_ms,
        **payload,
    }
