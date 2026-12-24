"""Portfolio analytics and Ledger reconciliation engine for all 8 dashboard tabs."""

from __future__ import annotations

import json
from collections import defaultdict
from datetime import date, timedelta
from typing import Any

import config
import db
from services import market_data
from services.market_data import _add_months, _shift_business_day
from services.simplefin import get_effective_access_url, mask_access_url

SLEEVE_OPTIONS: list[str] = [
    "Monthly Income",
    "Weekly Income",
    "T-Bill Collateral",
    "Core Growth",
    "Individual Stocks",
]

SLEEVE_COLORS: dict[str, str] = {
    "Monthly Income": "#3b82f6",
    "Weekly Income": "#a855f7",
    "T-Bill Collateral": "#10b981",
    "Core Growth": "#06b6d4",
    "Individual Stocks": "#f59e0b",
}

TAX_TAG_OPTIONS: list[str] = [
    "ROC / 1256",
    "Qualified",
    "Ordinary",
    "Treasury",
]

_TBILL_SYMBOLS = {"SGOV", "CSHI", "BIL", "SHV", "USFR", "TFLO", "BOXX", "CLIP", "TBIL", "VBIL"}
_TREASURY_TAX_SYMBOLS = {"SGOV", "BIL", "SHV", "USFR", "TFLO", "TBIL", "VBIL"}
_WEEKLY_INCOME_SYMBOLS = {
    "CHPY", "BLOX", "XDTE", "QDTE", "RDTE", "YMAG", "YMAX", "ULTY",
    "MSTY", "NVDY", "TSLY", "CONY", "PLTY", "LFGY", "GPTY", "WPAY", "MAGY",
}
_MONTHLY_INCOME_SYMBOLS = {
    "QQQI", "SPYI", "XPAY", "TDAQ", "IWMI", "ROCQ", "IAUI",
    "JEPI", "JEPQ", "SPYT", "QQQT", "QYLD", "RYLD", "XYLD", "DIVO", "GPIX", "GPIQ", "BTCI",
}
_CORE_GROWTH_SYMBOLS = {
    "VOO", "SCHD", "QQQM", "SPMO", "VXUS", "VTI", "SPY", "QQQ",
    "VUG", "VGT", "SCHG", "VYM", "DGRO", "VIG", "COPX",
}
_ROC_1256_SYMBOLS = {
    "QQQI", "SPYI", "IWMI", "IAUI", "XPAY", "ROCQ", "TDAQ",
    "CSHI", "BTCI", "GPIX", "GPIQ", "SPYT", "QQQT",
}
_ORDINARY_DIV_SYMBOLS = {
    "CHPY", "BLOX", "IRM", "O", "MAIN", "STAG", "JEPI", "JEPQ",
    "NVDY", "TSLY", "QYLD", "RYLD", "XYLD", "ULTY", "MSTY", "CONY", "YMAX", "YMAG",
}


def auto_classify_sleeve(symbol: str, name: str = "", cadence: str = "", forward_yield: float | None = None) -> str:
    """Classify a holding into one of the five Paycheck-to-Portfolio strategy sleeves."""
    sym = (symbol or "").strip().upper()
    nl = (name or "").lower()
    if sym in _TBILL_SYMBOLS or "treasury" in nl or "t-bill" in nl:
        return "T-Bill Collateral"
    if sym in _WEEKLY_INCOME_SYMBOLS or cadence == "Weekly":
        return "Weekly Income"
    if sym in _MONTHLY_INCOME_SYMBOLS or (cadence == "Monthly" and (forward_yield or 0.0) >= 6.0):
        return "Monthly Income"
    if sym in _CORE_GROWTH_SYMBOLS or any(k in nl for k in ("index", "s&p 500", "nasdaq 100", "momentum etf", "dividend equity")):
        return "Core Growth"
    return "Individual Stocks"


def auto_classify_tax_tag(symbol: str, name: str = "") -> str:
    """Classify default dividend tax character for a holding."""
    sym = (symbol or "").strip().upper()
    nl = (name or "").lower()
    if sym in _TREASURY_TAX_SYMBOLS or "0-3 month treasury" in nl:
        return "Treasury"
    if sym in _ROC_1256_SYMBOLS or "neos" in nl or "tappalpha" in nl or "roundhill" in nl:
        return "ROC / 1256"
    if sym in _ORDINARY_DIV_SYMBOLS or "yieldmax" in nl or "crypto income" in nl or "reit" in nl:
        return "Ordinary"
    return "Qualified"


LEDGER_CATEGORIES: list[str] = [
    "Dividend",
    "Dividend Reinvestment",
    "Capital Gain Distribution",
    "Interest",
    "Stock Purchase",
    "Stock Sale",
    "Options",
    "Split",
    "Contribution",
    "Withdrawal",
    "Transfer",
    "Fee",
    "Margin Interest",
    "Tax",
    "Debit Card",
    "Other",
]


def classify_ledger_bucket(tx_type: str, amount: float) -> str:
    """Classify a transaction into P2P's canonical cash-flow/ledger bucket.

    Buckets:
      - 'income': Dividend, Capital Gain Distribution, positive Interest
      - 'expense': Withdrawal, Margin Interest, Fee, Tax, Debit Card, negative Interest/Other/Transfer
      - 'capital': Stock Purchase, Dividend Reinvestment, Options (outflow)
      - 'contribution': Contribution, positive Transfer/Other
      - 'sale': Stock Sale, Options (proceeds inflow)
      - 'split': Split (non-cash)
    """
    t = (tx_type or "").strip()
    amt = float(amount or 0.0)
    if t == "Split":
        return "split"
    if t in ("Dividend", "Capital Gain Distribution"):
        return "income"
    if t == "Interest":
        return "income" if amt >= 0 else "expense"
    if t in ("Stock Purchase", "Dividend Reinvestment"):
        return "capital"
    if t == "Stock Sale":
        return "sale"
    if t == "Options":
        return "capital" if amt < 0 else "sale"
    if t == "Contribution":
        return "contribution"
    if t in ("Withdrawal", "Margin Interest", "Fee", "Tax", "Debit Card"):
        return "expense"
    if t == "Transfer":
        if abs(amt) < 0.005:
            return "split"
        return "contribution" if amt >= 0 else "expense"
    if t == "Other":
        return "contribution" if amt >= 0 else "expense"
    return "income" if amt >= 0 else "expense"


def _parse_tags(raw: str | None) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return [str(x) for x in parsed if str(x).strip()] if isinstance(parsed, list) else []
    except Exception:
        return []


def _resolve_account_filter(conn: Any, account_id: str | None) -> tuple[list[dict[str, Any]], list[str]]:
    all_accounts = [
        dict(r)
        for r in conn.execute("SELECT * FROM accounts WHERE is_active = 1 ORDER BY name ASC").fetchall()
    ]
    if not account_id or account_id == "all":
        return all_accounts, [a["id"] for a in all_accounts]
    filtered = [a for a in all_accounts if a["id"] == account_id]
    return all_accounts, ([filtered[0]["id"]] if filtered else [])


PROJECTION_MODES = ("latest", "recent3", "ttm_capped")


def _get_projection_mode() -> str:
    mode = (db.get_setting("dividend_projection_mode", "latest") or "latest").strip().lower()
    return mode if mode in PROJECTION_MODES else "latest"


def _select_annual_dps(annual_latest: Any, recent_avg: Any, ttm_capped: Any, mode: str) -> float:
    if mode == "ttm_capped":
        return float(ttm_capped or annual_latest or 0.0)
    if mode == "recent3":
        return float(recent_avg or annual_latest or 0.0)
    return float(annual_latest or 0.0)


def _hidden_accounts_summary() -> list[dict[str, Any]]:
    raw = db.get_setting("simplefin_available_accounts", "[]")
    try:
        items = json.loads(raw or "[]")
        return [a for a in items if isinstance(a, dict) and not a.get("selected")]
    except Exception:
        return []


def _enriched_positions(conn: Any, account_ids: list[str], include_closed: bool = False) -> list[dict[str, Any]]:
    if not account_ids:
        return []
    proj_mode = _get_projection_mode()
    placeholders = ",".join("?" for _ in account_ids)
    share_clause = "" if include_closed else "AND p.shares > 0"
    rows = conn.execute(
        f"""
        SELECT
            p.*,
            a.name AS account_name,
            a.institution AS institution,
            q.day_change AS q_day_change,
            q.day_change_pct AS q_day_change_pct,
            q.prev_close AS q_prev_close,
            q.name AS q_name,
            q.updated_at AS q_updated_at,
            dm.cadence AS div_cadence,
            dm.periods_per_year AS div_periods,
            dm.annual_div_per_share AS div_annual_dps,
            dm.ttm_capped_dps AS div_ttm_capped_dps,
            dm.recent_avg_dps AS div_recent_avg_dps,
            dm.last_div_per_share AS div_last_dps,
            dm.next_ex_date AS div_next_ex_date,
            dm.next_pay_date AS div_next_pay_date,
            dm.forward_yield AS div_forward_yield
        FROM positions p
        JOIN accounts a ON a.id = p.account_id
        LEFT JOIN market_quotes q ON q.symbol = p.symbol
        LEFT JOIN dividend_meta dm ON dm.symbol = p.symbol
        WHERE p.account_id IN ({placeholders}) {share_clause}
        ORDER BY p.market_value DESC
        """,
        account_ids,
    ).fetchall()

    # Dividend sums, MDIV share, tx counts, and DRIP detection per symbol
    tx_stats_rows = conn.execute(
        f"""
        SELECT symbol,
               COUNT(*) AS tx_count,
               SUM(CASE WHEN type IN ('Dividend', 'Capital Gain Distribution') THEN 1 ELSE 0 END) AS div_count,
               COALESCE(SUM(CASE WHEN type IN ('Dividend', 'Capital Gain Distribution') THEN amount ELSE 0 END), 0) AS all_time_div,
               COALESCE(SUM(CASE WHEN type IN ('Dividend', 'Capital Gain Distribution') THEN COALESCE(mdiv_amount, 0) ELSE 0 END), 0) AS all_time_mdiv,
               SUM(CASE WHEN type = 'Dividend Reinvestment' THEN 1 ELSE 0 END) AS drip_count
        FROM transactions
        WHERE account_id IN ({placeholders}) AND symbol != ''
        GROUP BY symbol
        """,
        account_ids,
    ).fetchall()
    stats_by_sym = {r["symbol"]: dict(r) for r in tx_stats_rows}

    total_gross = sum(float(r["market_value"] or 0.0) for r in rows)
    result: list[dict[str, Any]] = []

    for r in rows:
        sym = r["symbol"]
        shares = float(r["shares"] or 0.0)
        price = float(r["price"] or 0.0)
        mv = round(float(r["market_value"] or (shares * price)), 2)
        day_chg_unit = r["q_day_change"]
        day_chg_pct = r["q_day_change_pct"]
        day_chg = round(float(day_chg_unit) * shares, 2) if day_chg_unit is not None else None

        cost_basis = round(float(r["cost_basis"]), 2) if r["cost_basis"] is not None else None
        avg_cost = (
            float(r["avg_cost"])
            if r["avg_cost"] is not None
            else (round(cost_basis / shares, 4) if (cost_basis and shares > 0) else None)
        )
        realized = round(float(r["realized_gain"] or 0.0), 2)
        s_stats = stats_by_sym.get(sym, {})
        divs_received = round(float(s_stats.get("all_time_div") or 0.0), 2)
        mdiv_all_time = round(float(s_stats.get("all_time_mdiv") or 0.0), 2)
        tx_count = int(s_stats.get("tx_count") or 0)
        div_count = int(s_stats.get("div_count") or 0)
        drip_mode = (r["drip_mode"] or "auto").lower()
        if drip_mode == "on":
            drip_enabled = True
        elif drip_mode == "off":
            drip_enabled = False
        else:
            drip_enabled = int(s_stats.get("drip_count") or 0) > 0

        total_gain = round(mv - cost_basis, 2) if cost_basis is not None else None
        total_gain_pct = (
            round((total_gain / cost_basis * 100.0), 2)
            if (total_gain is not None and cost_basis and cost_basis > 0)
            else None
        )
        total_return = (
            round(total_gain + divs_received + realized, 2)
            if total_gain is not None
            else None
        )
        total_return_pct = (
            round((total_return / cost_basis * 100.0), 2)
            if (total_return is not None and cost_basis and cost_basis > 0)
            else None
        )

        # House Money & NAV Erosion Split
        capital_recovered_pct = (
            round((divs_received / cost_basis * 100.0), 2)
            if (cost_basis is not None and cost_basis > 0)
            else None
        )
        nav_offset_pct = (
            round(min(999.9, divs_received / abs(total_gain) * 100.0), 1)
            if (total_gain is not None and total_gain < 0)
            else None
        )
        if total_gain is None or total_return is None:
            true_return_status = None
        elif total_gain >= 0:
            true_return_status = "Growth + Income"
        elif total_return >= 0:
            true_return_status = "Net Winner"
        else:
            true_return_status = "Net Drag"

        annual_dps = _select_annual_dps(
            r["div_annual_dps"],
            r["div_recent_avg_dps"] if "div_recent_avg_dps" in r.keys() else None,
            r["div_ttm_capped_dps"] if "div_ttm_capped_dps" in r.keys() else None,
            proj_mode,
        )
        proj_annual_div = round(annual_dps * shares, 2) if annual_dps > 0 else 0.0
        yoc = (
            round((proj_annual_div / cost_basis * 100.0), 2)
            if (cost_basis and cost_basis > 0 and proj_annual_div > 0)
            else None
        )

        display_name = r["name"] or r["q_name"] or sym
        if display_name.upper() == sym and r["q_name"]:
            display_name = r["q_name"]

        cadence_val = r["div_cadence"] or "—"
        if price > 0 and annual_dps > 0:
            fwd_yield_val = round((annual_dps / price * 100.0), 2)
        elif r["div_forward_yield"] is not None:
            fwd_yield_val = round(float(r["div_forward_yield"]), 2)
        else:
            fwd_yield_val = None
        raw_sleeve = r["sleeve"] if "sleeve" in r.keys() else None
        raw_tax_tag = r["tax_tag"] if "tax_tag" in r.keys() else None
        sleeve_val = raw_sleeve or auto_classify_sleeve(sym, display_name, cadence_val, fwd_yield_val)
        tax_tag_val = raw_tax_tag or auto_classify_tax_tag(sym, display_name)

        result.append(
            {
                "id": r["id"],
                "account_id": r["account_id"],
                "account_name": r["account_name"],
                "institution": r["institution"],
                "symbol": sym,
                "name": display_name,
                "shares": round(shares, 6),
                "price": round(price, 4),
                "market_value": round(mv, 2),
                "allocation_pct": round((mv / total_gross * 100.0) if total_gross > 0 else 0.0, 2),
                "day_change": day_chg,
                "day_change_pct": round(float(day_chg_pct), 2) if day_chg_pct is not None else None,
                "cost_basis": round(cost_basis, 2) if cost_basis is not None else None,
                "avg_cost": round(avg_cost, 4) if avg_cost is not None else None,
                "cost_basis_source": r["cost_basis_source"],
                "total_gain": total_gain,
                "total_gain_pct": total_gain_pct,
                "total_return": total_return,
                "total_return_pct": total_return_pct,
                "dividends_received": divs_received,
                "mdiv_all_time": mdiv_all_time,
                "capital_recovered_pct": capital_recovered_pct,
                "nav_offset_pct": nav_offset_pct,
                "true_return_status": true_return_status,
                "realized_gain": round(realized, 2),
                "drip_mode": drip_mode,
                "drip_enabled": drip_enabled,
                "sleeve": sleeve_val,
                "sleeve_is_custom": bool(raw_sleeve),
                "tax_tag": tax_tag_val,
                "tax_tag_is_custom": bool(raw_tax_tag),
                "tx_count": tx_count,
                "dividend_count": div_count,
                "cadence": cadence_val,
                "forward_yield": fwd_yield_val,
                "yield_on_cost": yoc,
                "proj_annual_div": proj_annual_div,
                "next_ex_date": r["div_next_ex_date"],
                "next_pay_date": r["div_next_pay_date"],
                "updated_at": r["q_updated_at"] or r["updated_at"],
            }
        )
    return result


def _compute_sleeves(positions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group active positions into the five Paycheck-to-Portfolio strategy sleeves."""
    active = [p for p in positions if (p.get("shares") or 0) > 0]
    total_mv = sum(float(p["market_value"] or 0.0) for p in active)
    total_income = sum(float(p["proj_annual_div"] or 0.0) for p in active)

    buckets: dict[str, dict[str, Any]] = {
        name: {
            "name": name,
            "color": SLEEVE_COLORS[name],
            "count": 0,
            "market_value": 0.0,
            "cost_basis": 0.0,
            "basis_count": 0,
            "proj_annual_div": 0.0,
            "total_gain": 0.0,
            "dividends_received": 0.0,
            "total_return": 0.0,
            "symbols": [],
        }
        for name in SLEEVE_OPTIONS
    }

    for p in active:
        sl = p.get("sleeve") if p.get("sleeve") in buckets else "Individual Stocks"
        b = buckets[sl]
        b["count"] += 1
        b["market_value"] += float(p["market_value"] or 0.0)
        b["proj_annual_div"] += float(p["proj_annual_div"] or 0.0)
        b["dividends_received"] += float(p["dividends_received"] or 0.0)
        b["symbols"].append(p["symbol"])
        if p["cost_basis"] is not None:
            b["cost_basis"] += float(p["cost_basis"])
            b["basis_count"] += 1
            b["total_gain"] += float(p["total_gain"] or 0.0)
            b["total_return"] += float(p["total_return"] or 0.0)

    out: list[dict[str, Any]] = []
    for name in SLEEVE_OPTIONS:
        b = buckets[name]
        mv = round(b["market_value"], 2)
        cb = round(b["cost_basis"], 2) if b["basis_count"] > 0 else None
        ann_div = round(b["proj_annual_div"], 2)
        tot_ret = round(b["total_return"], 2) if b["basis_count"] > 0 else None
        out.append(
            {
                "name": name,
                "color": b["color"],
                "count": b["count"],
                "market_value": mv,
                "cost_basis": cb,
                "capital_pct": round((mv / total_mv * 100.0) if total_mv > 0 else 0.0, 2),
                "proj_annual_div": ann_div,
                "proj_monthly_div": round(ann_div / 12.0, 2),
                "income_pct": round((ann_div / total_income * 100.0) if total_income > 0 else 0.0, 2),
                "sleeve_yield": round((ann_div / mv * 100.0) if mv > 0 else 0.0, 2),
                "total_gain": round(b["total_gain"], 2) if b["basis_count"] > 0 else None,
                "dividends_received": round(b["dividends_received"], 2),
                "total_return": tot_ret,
                "total_return_pct": round((tot_ret / cb * 100.0) if (tot_ret is not None and cb and cb > 0) else 0.0, 2) if tot_ret is not None else None,
                "symbols": b["symbols"],
            }
        )
    return out


def _resolve_margin_rate_and_cost(
    conn: Any,
    account_ids: list[str],
    margin_used: float,
) -> dict[str, Any]:
    """Determine effective annual margin APR (%) and estimated monthly margin interest cost."""
    raw_rate = (db.get_setting("margin_rate_annual", "") or "").strip()
    custom_rate: float | None = None
    if raw_rate:
        try:
            parsed = float(raw_rate)
            if 0.0 <= parsed <= 35.0:
                custom_rate = parsed
        except ValueError:
            custom_rate = None

    last_billed: float | None = None
    last_billed_date: str | None = None
    if account_ids:
        ph = ",".join("?" for _ in account_ids)
        row_m = conn.execute(
            f"""
            SELECT date, amount FROM transactions
            WHERE account_id IN ({ph}) AND type = 'Margin Interest'
            ORDER BY date DESC, created_at DESC LIMIT 1
            """,
            account_ids,
        ).fetchone()
        if row_m:
            last_billed = round(abs(float(row_m["amount"] or 0.0)), 2)
            last_billed_date = row_m["date"]

    if custom_rate is not None:
        eff_rate = round(custom_rate, 2)
        rate_is_custom = True
    elif last_billed and margin_used > 0:
        est = (last_billed * 12.0 / margin_used) * 100.0
        eff_rate = round(max(2.0, min(14.0, est)), 2)
        rate_is_custom = False
    else:
        eff_rate = 5.25
        rate_is_custom = False

    est_monthly_cost = round(max(0.0, margin_used * (eff_rate / 100.0) / 12.0), 2)
    return {
        "effective_rate_pct": eff_rate,
        "rate_is_custom": rate_is_custom,
        "est_monthly_margin_cost": est_monthly_cost,
        "est_annual_margin_cost": round(est_monthly_cost * 12.0, 2),
        "last_billed_margin_interest": last_billed,
        "last_billed_date": last_billed_date,
    }


def _compute_margin_analytics(
    conn: Any,
    positions: list[dict[str, Any]],
    account_ids: list[str],
    gross_value: float,
    net_equity: float,
    margin_used: float,
    available_cash: float,
) -> dict[str, Any]:
    """Compute Margin Carry Metrics and Drawdown Stress-Test Scenarios."""
    rate_info = _resolve_margin_rate_and_cost(conn, account_ids, margin_used)
    est_annual_div = round(sum(float(p["proj_annual_div"] or 0.0) for p in positions), 2)
    est_monthly_div = round(est_annual_div / 12.0, 2)
    est_monthly_cost = rate_info["est_monthly_margin_cost"]

    net_monthly_carry = round(est_monthly_div - est_monthly_cost, 2)
    net_annual_carry = round(est_annual_div - rate_info["est_annual_margin_cost"], 2)
    coverage_ratio = round(est_monthly_div / est_monthly_cost, 2) if est_monthly_cost > 0 else None
    portfolio_fwd_yield = round((est_annual_div / gross_value * 100.0) if gross_value > 0 else 0.0, 2)
    carry_spread_pct = round(portfolio_fwd_yield - rate_info["effective_rate_pct"], 2)

    tbill_value = round(
        sum(float(p["market_value"] or 0.0) for p in positions if p.get("sleeve") == "T-Bill Collateral"),
        2,
    )
    risk_value = round(max(0.0, gross_value - tbill_value), 2)
    net_debt = margin_used - available_cash

    # Maintenance cushion model: 30% blended ETF/equity maintenance, ~0% shock on T-Bill ETFs
    scenarios = []
    for shock_pct in (0, -10, -20, -30, -40):
        shocked_risk = risk_value * (1.0 + shock_pct / 100.0)
        shocked_gross = round(tbill_value + shocked_risk, 2)
        shocked_equity = round(shocked_gross - net_debt, 2)
        shocked_eq_pct = round((shocked_equity / shocked_gross * 100.0) if shocked_gross > 0 else 100.0, 1)
        est_maint_req = round(shocked_gross * 0.30, 2)
        excess_equity = round(shocked_equity - est_maint_req, 2)
        if margin_used <= 0 or net_debt <= 0:
            status = "Safe"
        elif shocked_equity <= est_maint_req or shocked_eq_pct < 30.0:
            status = "Margin Call Risk"
        elif shocked_eq_pct < 38.0 or excess_equity < 5000.0:
            status = "Watch"
        else:
            status = "Safe"
        scenarios.append(
            {
                "shock_pct": shock_pct,
                "label": "Current" if shock_pct == 0 else f"{shock_pct}%",
                "shocked_gross": shocked_gross,
                "shocked_equity": shocked_equity,
                "shocked_equity_pct": shocked_eq_pct,
                "est_maint_req": est_maint_req,
                "excess_equity": excess_equity,
                "status": status,
            }
        )

    return {
        "est_annual_div": est_annual_div,
        "est_monthly_div": est_monthly_div,
        "est_monthly_margin_cost": est_monthly_cost,
        "est_annual_margin_cost": rate_info["est_annual_margin_cost"],
        "last_billed_margin_interest": rate_info["last_billed_margin_interest"],
        "last_billed_date": rate_info["last_billed_date"],
        "effective_margin_rate_pct": rate_info["effective_rate_pct"],
        "rate_is_custom": rate_info["rate_is_custom"],
        "projection_mode": _get_projection_mode(),
        "net_monthly_carry": net_monthly_carry,
        "net_annual_carry": net_annual_carry,
        "interest_coverage_ratio": coverage_ratio,
        "portfolio_fwd_yield_pct": portfolio_fwd_yield,
        "carry_spread_pct": carry_spread_pct,
        "tbill_collateral_value": tbill_value,
        "risk_assets_value": risk_value,
        "margin_used": round(margin_used, 2),
        "available_cash": round(available_cash, 2),
        "net_debt": round(net_debt, 2),
        "maint_pct_assumption": 30.0,
        "scenarios": scenarios,
    }


def _compute_margin_velocity(
    contributions: float,
    portfolio_income: float,
    cash_withdrawals: float,
    margin_cost: float,
    fees: float,
    taxes: float,
    other_charges: float,
    stock_purchases: float,
    options_bought: float,
    drip_purchases: float,
    stock_sales: float,
    options_sales: float,
) -> dict[str, Any]:
    """Separate Living Cash Flow vs New Investing Flow to explain why margin grew or shrank."""
    living_inflows = round(contributions + portfolio_income, 2)
    margin_and_fees = round(margin_cost + fees + taxes + other_charges, 2)
    living_outflows = round(-(cash_withdrawals + margin_and_fees), 2)
    living_net = round(living_inflows + living_outflows, 2)

    capital_deployed = round(stock_purchases + options_bought + drip_purchases, 2)
    investing_sales = round(stock_sales + options_sales, 2)
    investing_net = round(investing_sales - capital_deployed, 2)

    net_cash_flow = round(living_net + investing_net, 2)
    implied_margin_change = round(-net_cash_flow, 2)

    if abs(implied_margin_change) < 1.0:
        driver = "Margin stayed flat (cash balanced)"
    elif implied_margin_change > 0:
        if living_net >= 0:
            driver = "New investing & DRIP drove margin growth (living cash flow was positive)"
        elif abs(investing_net) >= abs(living_net):
            driver = "Both investing & withdrawals added margin (investing was larger)"
        else:
            driver = "Living withdrawals & margin charges exceeded inflows"
    else:
        if living_net > 0 and investing_net >= 0:
            driver = "Contributions, dividends & sales paid down margin"
        elif living_net > 0:
            driver = "Paychecks & dividends outpaced spending & buys, reducing margin"
        else:
            driver = "Security sales funded withdrawals and paid down margin"

    return {
        "living_inflows": living_inflows,
        "contributions": round(contributions, 2),
        "portfolio_income": round(portfolio_income, 2),
        "living_outflows": living_outflows,
        "cash_withdrawals": round(-cash_withdrawals, 2),
        "margin_and_fees": round(-margin_and_fees, 2),
        "living_net": living_net,
        "investing_buys": round(-capital_deployed, 2),
        "investing_sales": investing_sales,
        "investing_net": investing_net,
        "net_cash_flow": net_cash_flow,
        "implied_margin_change": implied_margin_change,
        "primary_driver": driver,
    }


def _portfolio_performance_summary(
    conn: Any,
    positions: list[dict[str, Any]],
    account_ids: list[str],
) -> dict[str, Any]:
    gross_value = round(sum(p["market_value"] for p in positions), 2)
    day_items = [p["day_change"] for p in positions if p["day_change"] is not None]
    day_change = round(sum(day_items), 2) if day_items else None
    prev_gross = (gross_value - day_change) if day_change is not None else None
    day_change_pct = (
        round((day_change / prev_gross * 100.0), 2)
        if (day_change is not None and prev_gross and prev_gross > 0)
        else None
    )

    with_basis = [p for p in positions if p["cost_basis"] is not None]
    has_full_basis = len(positions) > 0 and len(with_basis) == len(positions)
    has_any_basis = len(with_basis) > 0

    total_gain = None
    total_gain_pct = None
    total_return = None
    total_return_pct = None
    total_cost_basis = None

    if has_any_basis and account_ids:
        total_cost_basis = round(sum(p["cost_basis"] for p in with_basis), 2)
        covered_mv = round(sum(p["market_value"] for p in with_basis), 2)
        total_gain = round(covered_mv - total_cost_basis, 2)
        total_gain_pct = (
            round((total_gain / total_cost_basis * 100.0), 2)
            if total_cost_basis > 0
            else None
        )
        placeholders = ",".join("?" for _ in account_ids)
        if has_full_basis:
            div_row = conn.execute(
                f"""
                SELECT COALESCE(SUM(amount), 0) AS s FROM transactions
                WHERE account_id IN ({placeholders})
                  AND type IN ('Dividend', 'Capital Gain Distribution', 'Interest')
                  AND amount > 0
                """,
                account_ids,
            ).fetchone()
            all_divs = float(div_row["s"] or 0.0) if div_row else 0.0
            realized_sum = sum(float(p["realized_gain"] or 0.0) for p in positions)

            closed_pos_row = conn.execute(
                f"""
                SELECT COALESCE(SUM(realized_gain), 0) AS s FROM positions
                WHERE account_id IN ({placeholders}) AND shares <= 0
                """,
                account_ids,
            ).fetchone()
            realized_sum += float(closed_pos_row["s"] or 0.0) if closed_pos_row else 0.0

            existing_syms = {
                r["symbol"]
                for r in conn.execute(
                    f"SELECT DISTINCT symbol FROM positions WHERE account_id IN ({placeholders}) AND symbol != ''",
                    account_ids,
                ).fetchall()
            }
            tx_closed_rows = conn.execute(
                f"""
                SELECT date, type, symbol, amount, quantity, price, fee
                FROM transactions
                WHERE account_id IN ({placeholders})
                  AND symbol != ''
                  AND type IN ('Stock Purchase', 'Dividend Reinvestment', 'Stock Sale')
                ORDER BY date ASC, created_at ASC, id ASC
                """,
                account_ids,
            ).fetchall()
            lots: dict[str, list[list[float]]] = defaultdict(list)
            for tx in tx_closed_rows:
                sym = (tx["symbol"] or "").strip().upper()
                if not sym or sym in existing_syms:
                    continue
                ttype = tx["type"]
                qty = float(tx["quantity"] or 0.0)
                amt = float(tx["amount"] or 0.0)
                px = float(tx["price"] or 0.0)
                fee = float(tx["fee"] or 0.0)
                if qty <= 0:
                    if px > 0 and abs(amt) > 0:
                        qty = abs(amt) / px
                    else:
                        continue
                if ttype in ("Stock Purchase", "Dividend Reinvestment"):
                    total_cost = abs(amt) + abs(fee)
                    lots[sym].append([qty, total_cost / qty])
                elif ttype == "Stock Sale":
                    proceeds_per_unit = (abs(amt) - abs(fee)) / qty
                    rem = qty
                    while rem > 1e-8 and lots[sym]:
                        take = min(rem, lots[sym][0][0])
                        realized_sum += take * (proceeds_per_unit - lots[sym][0][1])
                        lots[sym][0][0] -= take
                        rem -= take
                        if lots[sym][0][0] <= 1e-8:
                            lots[sym].pop(0)

            opt_row = conn.execute(
                f"""
                SELECT COALESCE(SUM(amount), 0) AS s FROM transactions
                WHERE account_id IN ({placeholders}) AND type = 'Options'
                """,
                account_ids,
            ).fetchone()
            realized_sum += float(opt_row["s"] or 0.0) if opt_row else 0.0
        else:
            cov_syms = [p["symbol"] for p in with_basis if p.get("symbol")]
            if cov_syms:
                sym_ph = ",".join("?" for _ in cov_syms)
                div_row = conn.execute(
                    f"""
                    SELECT COALESCE(SUM(amount), 0) AS s FROM transactions
                    WHERE account_id IN ({placeholders})
                      AND symbol IN ({sym_ph})
                      AND type IN ('Dividend', 'Capital Gain Distribution')
                      AND amount > 0
                    """,
                    [*account_ids, *cov_syms],
                ).fetchone()
                all_divs = float(div_row["s"] or 0.0) if div_row else 0.0
            else:
                all_divs = 0.0
            realized_sum = sum(float(p["realized_gain"] or 0.0) for p in with_basis)

        total_return = round(total_gain + all_divs + realized_sum, 2)
        total_return_pct = (
            round((total_return / total_cost_basis * 100.0), 2)
            if total_cost_basis > 0
            else None
        )

    return {
        "gross_value": gross_value,
        "day_change": day_change,
        "day_change_pct": day_change_pct,
        "total_cost_basis": total_cost_basis,
        "total_gain": total_gain,
        "total_gain_pct": total_gain_pct,
        "total_return": total_return,
        "total_return_pct": total_return_pct,
        "has_full_cost_basis": has_full_basis,
        "has_any_cost_basis": has_any_basis,
        "basis_coverage_count": len(with_basis),
        "positions_count": len(positions),
    }


def get_dashboard(account_id: str | None = None) -> dict[str, Any]:
    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        selected_accts = [a for a in all_accounts if a["id"] in sel_ids]
        positions = _enriched_positions(conn, sel_ids)
        perf = _portfolio_performance_summary(conn, positions, sel_ids)

        gross_value = round(sum(float(a["gross_value"] or 0.0) for a in selected_accts), 2) or perf["gross_value"]
        if gross_value > 0 and abs(gross_value - float(perf["gross_value"] or 0.0)) <= 0.10:
            perf["gross_value"] = gross_value
        net_equity = round(sum(float(a["net_equity"] or 0.0) for a in selected_accts), 2)
        margin_used = round(sum(float(a["margin_used"] or 0.0) for a in selected_accts), 2)
        available_cash = round(sum(float(a["available_cash"] or 0.0) for a in selected_accts), 2)
        equity_pct = round((net_equity / gross_value * 100.0) if gross_value > 0 else 100.0, 1)

        placeholders = ",".join("?" for _ in sel_ids) if sel_ids else "''"
        recent_tx = (
            [
                dict(r)
                for r in conn.execute(
                    f"""
                    SELECT t.*, a.name AS account_name
                    FROM transactions t
                    JOIN accounts a ON a.id = t.account_id
                    WHERE t.account_id IN ({placeholders})
                    ORDER BY t.date DESC, t.created_at DESC
                    LIMIT 10
                    """,
                    sel_ids,
                ).fetchall()
            ]
            if sel_ids
            else []
        )

        last_sync = db.get_setting("last_sync_at")
        last_market = db.get_setting("last_market_sync_at")

        margin_analytics = _compute_margin_analytics(
            conn, positions, sel_ids, gross_value, net_equity, margin_used, available_cash
        )
        sleeves = _compute_sleeves(positions)
        last_warn_raw = db.get_setting("simplefin_last_warnings", "{}")
        try:
            warn_obj = json.loads(last_warn_raw or "{}")
            relevant_warnings = warn_obj.get("relevant") or []
        except Exception:
            relevant_warnings = []

        acct_cards = []
        for a in selected_accts:
            gv = float(a["gross_value"] or 0.0)
            ne = float(a["net_equity"] or 0.0)
            mu = float(a["margin_used"] or 0.0)
            pos_count = sum(1 for p in positions if p["account_id"] == a["id"])
            acct_cards.append(
                {
                    "id": a["id"],
                    "name": a["name"],
                    "institution": a["institution"],
                    "account_mask": a["account_mask"],
                    "net_equity": round(ne, 2),
                    "gross_value": round(gv, 2),
                    "margin_used": round(mu, 2),
                    "available_cash": round(float(a["available_cash"] or 0.0), 2),
                    "equity_pct": round((ne / gv * 100.0) if gv > 0 else 100.0, 1),
                    "positions_count": pos_count,
                    "is_margin": bool(a["is_margin"]),
                    "source": a["source"],
                    "last_synced_at": a["last_synced_at"],
                }
            )

    return {
        "portfolio_name": (db.get_setting("portfolio_name", "") or "").strip(),
        "accounts": all_accounts,
        "account_cards": acct_cards,
        "balance_sheet": {
            "gross_value": gross_value,
            "net_equity": net_equity,
            "margin_used": margin_used,
            "equity_pct": equity_pct,
            "unique_positions": len({p["symbol"] for p in positions}),
            "available_cash": available_cash,
            "last_sync": last_sync,
            "last_market_sync": last_market,
            "has_relevant_warnings": bool(relevant_warnings),
        },
        "performance": perf,
        "margin_analytics": margin_analytics,
        "sleeves": sleeves,
        "sleeve_options": SLEEVE_OPTIONS,
        "tax_tag_options": TAX_TAG_OPTIONS,
        "top_positions": positions[:9],
        "total_positions_count": len(positions),
        "recent_transactions": recent_tx,
    }


def get_positions(account_id: str | None = None, include_closed: bool = False) -> dict[str, Any]:
    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        positions = _enriched_positions(conn, sel_ids, include_closed=include_closed)
        active = [p for p in positions if p["shares"] > 0]
        perf = _portfolio_performance_summary(conn, active, sel_ids)
        sleeves = _compute_sleeves(active)
        top_pos = max(positions, key=lambda p: p["market_value"], default=None)

    all_time_divs = round(sum(p["dividends_received"] for p in active), 2)
    net_winners = sum(1 for p in active if p["true_return_status"] == "Net Winner")
    net_drags = sum(1 for p in active if p["true_return_status"] == "Net Drag")

    return {
        "accounts": all_accounts,
        "as_of": config.now_eastern().date().isoformat(),
        "summary": {
            "total_value": perf["gross_value"],
            "positions_count": len(active),
            "unique_symbols": len({p["symbol"] for p in active}),
            "top_position": {
                "symbol": top_pos["symbol"],
                "value": top_pos["market_value"],
            }
            if top_pos
            else None,
            "day_change": perf["day_change"],
            "day_change_pct": perf["day_change_pct"],
            "total_gain": perf["total_gain"],
            "total_gain_pct": perf["total_gain_pct"],
            "total_return": perf["total_return"],
            "total_return_pct": perf["total_return_pct"],
            "total_cost_basis": perf["total_cost_basis"],
            "has_any_cost_basis": perf["has_any_cost_basis"],
            "basis_coverage_count": perf["basis_coverage_count"],
            "all_time_divs_active": all_time_divs,
            "net_winners_count": net_winners,
            "net_drags_count": net_drags,
        },
        "sleeves": sleeves,
        "sleeve_options": SLEEVE_OPTIONS,
        "tax_tag_options": TAX_TAG_OPTIONS,
        "positions": positions,
        "last_updated": db.get_setting("last_market_sync_at") or db.get_setting("last_sync_at"),
    }


def get_position_detail(symbol: str, account_id: str | None = None) -> dict[str, Any]:
    sym = symbol.strip().upper()
    with db.get_conn() as conn:
        _, sel_ids = _resolve_account_filter(conn, account_id)
        positions = _enriched_positions(conn, sel_ids, include_closed=True)
        match = next((p for p in positions if p["symbol"] == sym), None)
        if not match:
            raise KeyError(f"Position {sym} not found.")
        placeholders = ",".join("?" for _ in sel_ids)
        txs = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT * FROM transactions
                WHERE account_id IN ({placeholders}) AND symbol = ?
                ORDER BY date DESC, created_at DESC
                LIMIT 60
                """,
                [*sel_ids, sym],
            ).fetchall()
        ]
        payouts = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT * FROM transactions
                WHERE account_id IN ({placeholders}) AND symbol = ?
                  AND type IN ('Dividend', 'Capital Gain Distribution')
                ORDER BY date DESC, created_at DESC
                """,
                [*sel_ids, sym],
            ).fetchall()
        ]
    return {"position": match, "transactions": txs, "payouts": payouts}


def get_transactions(filters: dict[str, Any]) -> dict[str, Any]:
    account_id = filters.get("account_id")
    tx_type = filters.get("type") or "all"
    symbol = (filters.get("symbol") or "").strip().upper()
    search = (filters.get("search") or "").strip().lower()
    start_date = filters.get("start_date") or ""
    end_date = filters.get("end_date") or ""
    sort_by = filters.get("sort_by") or "date"
    sort_dir = "ASC" if str(filters.get("sort_dir") or "desc").lower() == "asc" else "DESC"
    limit_val = filters.get("limit")
    page = max(1, int(filters.get("page") or 1))
    page_size = min(1000, max(10, int(limit_val or filters.get("page_size") or 50)))

    sort_col_map = {
        "date": "t.date",
        "type": "t.type",
        "symbol": "t.symbol",
        "amount": "t.amount",
        "quantity": "t.quantity",
        "price": "t.price",
    }
    order_col = sort_col_map.get(sort_by, "t.date")

    type_filter_sql = {
        "Buy": "t.type IN ('Stock Purchase', 'Dividend Reinvestment')",
        "Sell": "t.type = 'Stock Sale'",
        "Dividend": "t.type IN ('Dividend', 'Capital Gain Distribution')",
        "Interest": "t.type = 'Interest'",
        "Margin Interest": "t.type = 'Margin Interest'",
        "Fees & Taxes": "t.type IN ('Fee', 'Tax')",
        "Transfer": "t.type = 'Transfer'",
        "Deposit": "t.type = 'Contribution'",
        "Withdrawal": "t.type = 'Withdrawal'",
        "Debit Card": "t.type = 'Debit Card'",
        "Other": "t.type = 'Other'",
        "Options": "(t.type = 'Options' OR t.strike IS NOT NULL)",
    }

    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        if not sel_ids:
            return {
                "accounts": all_accounts,
                "hidden_accounts": _hidden_accounts_summary(),
                "transactions": [],
                "totals_by_type": [],
                "total": 0,
                "page": 1,
                "total_pages": 1,
            }

        placeholders = ",".join("?" for _ in sel_ids)
        where = [f"t.account_id IN ({placeholders})"]
        params: list[Any] = list(sel_ids)

        if tx_type and tx_type != "all":
            if tx_type in type_filter_sql:
                where.append(type_filter_sql[tx_type])
            else:
                where.append("t.type = ?")
                params.append(tx_type)
        if symbol:
            where.append("UPPER(t.symbol) LIKE ?")
            params.append(f"%{symbol}%")
        if search:
            where.append("(LOWER(t.description) LIKE ? OR LOWER(t.symbol) LIKE ? OR LOWER(t.type) LIKE ?)")
            params.extend([f"%{search}%", f"%{search}%", f"%{search}%"])
        if start_date:
            where.append("t.date >= ?")
            params.append(start_date)
        if end_date:
            where.append("t.date <= ?")
            params.append(end_date)

        where_sql = " AND ".join(where)
        cnt_row = conn.execute(f"SELECT COUNT(*) AS c FROM transactions t WHERE {where_sql}", params).fetchone()
        total = int(cnt_row["c"] if cnt_row else 0)
        total_pages = max(1, (total + page_size - 1) // page_size)
        page = min(page, total_pages)
        offset = 0 if limit_val else (page - 1) * page_size

        rows = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT t.*, a.name AS account_name
                FROM transactions t
                JOIN accounts a ON a.id = t.account_id
                WHERE {where_sql}
                ORDER BY {order_col} {sort_dir}, t.created_at DESC
                LIMIT ? OFFSET ?
                """,
                [*params, page_size, offset],
            ).fetchall()
        ]

    # Totals by type over the loaded rows (matching P2P's "Loaded rows only" summary)
    by_t: dict[str, dict[str, Any]] = {}
    for r in rows:
        t_label = r["type"]
        entry = by_t.setdefault(t_label, {"type": t_label, "count": 0, "total": 0.0})
        entry["count"] += 1
        entry["total"] += float(r["amount"] or 0.0)
    totals_by_type = [
        {"type": v["type"], "count": v["count"], "total": round(v["total"], 2)}
        for v in sorted(by_t.values(), key=lambda x: abs(x["total"]), reverse=True)
    ]

    return {
        "accounts": all_accounts,
        "hidden_accounts": _hidden_accounts_summary(),
        "type_options": [
            "all", "Buy", "Sell", "Dividend", "Interest", "Margin Interest",
            "Fees & Taxes", "Transfer", "Deposit", "Withdrawal", "Debit Card", "Other", "Options",
        ],
        "transactions": rows,
        "totals_by_type": totals_by_type,
        "total": total,
        "loaded_count": len(rows),
        "page": page,
        "page_size": page_size,
        "total_pages": total_pages,
    }


def get_transaction_detail(tx_id: str) -> dict[str, Any]:
    with db.get_conn() as conn:
        row = conn.execute(
            """
            SELECT t.*, a.name AS account_name, a.institution AS institution
            FROM transactions t
            JOIN accounts a ON a.id = t.account_id
            WHERE t.id = ?
            """,
            (tx_id,),
        ).fetchone()
        if not row:
            raise KeyError("Transaction not found.")
        tx = dict(row)
        tx["tags"] = _parse_tags(tx.get("tags"))

        # Nearest snapshot on or before transaction date
        snap = conn.execute(
            """
            SELECT date, gross_value, net_equity, margin_used, available_cash
            FROM portfolio_snapshots
            WHERE account_id = ? AND date <= ?
            ORDER BY date DESC LIMIT 1
            """,
            (tx["account_id"], tx["date"][:10]),
        ).fetchone()
        if not snap:
            snap = conn.execute(
                """
                SELECT date, gross_value, net_equity, margin_used, available_cash
                FROM portfolio_snapshots
                WHERE account_id = ?
                ORDER BY date ASC LIMIT 1
                """,
                (tx["account_id"],),
            ).fetchone()

    return {
        "transaction": tx,
        "snapshot_ref": dict(snap) if snap else None,
    }


def get_cashflow(
    account_id: str | None = None,
    range_key: str = "mtd",
    start_date: str | None = None,
    end_date: str | None = None,
    category: str = "all",
) -> dict[str, Any]:
    today = config.now_eastern().date()
    end_d = date.fromisoformat(end_date) if end_date else today
    label_map = {
        "7d": ("7-Day Cash Flow", 6),
        "30d": ("30-Day Cash Flow", 29),
        "90d": ("90-Day Cash Flow", 89),
    }

    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        if not sel_ids:
            return {"accounts": all_accounts, "kpis": {}, "breakdowns": {}, "daily_series": [], "transactions": []}

        placeholders = ",".join("?" for _ in sel_ids)
        if range_key == "custom" and start_date:
            start_d = date.fromisoformat(start_date)
            title = "Custom Cash Flow"
        elif start_date and range_key not in ("7d", "30d", "90d", "mtd", "last_month", "ytd", "all"):
            start_d = date.fromisoformat(start_date)
            title = "Custom Cash Flow"
        elif range_key == "mtd":
            start_d = date(today.year, today.month, 1)
            end_d = today
            title = "Month-to-Date Cash Flow"
        elif range_key == "last_month":
            cur_first = date(today.year, today.month, 1)
            end_d = cur_first - timedelta(days=1)
            start_d = date(end_d.year, end_d.month, 1)
            title = f"{start_d.strftime('%B %Y')} Cash Flow"
        elif range_key == "ytd":
            start_d = date(end_d.year, 1, 1)
            title = "Year-to-Date Cash Flow"
        elif range_key == "all":
            min_row = conn.execute(
                f"SELECT MIN(date) AS md FROM transactions WHERE account_id IN ({placeholders})",
                sel_ids,
            ).fetchone()
            start_d = date.fromisoformat(min_row["md"]) if (min_row and min_row["md"]) else (end_d - timedelta(days=29))
            title = "All-Time Cash Flow"
        else:
            title, span = label_map.get(range_key, ("30-Day Cash Flow", 29))
            start_d = end_d - timedelta(days=span)

        start_iso = start_d.isoformat()
        end_iso = end_d.isoformat()

        rows = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT t.*, a.name AS account_name
                FROM transactions t
                JOIN accounts a ON a.id = t.account_id
                WHERE t.account_id IN ({placeholders})
                  AND t.date >= ? AND t.date <= ?
                ORDER BY t.date DESC, t.created_at DESC
                """,
                [*sel_ids, start_iso, end_iso],
            ).fetchall()
        ]

        margin_used = sum(
            float(a["margin_used"] or 0.0) for a in all_accounts if a["id"] in sel_ids
        )

    dividends_dist = 0.0
    interest_inc = 0.0
    withdrawals = 0.0
    margin_cost = 0.0
    mint_count = 0
    fees = 0.0
    taxes = 0.0
    other_charges = 0.0
    contributions = 0.0
    stock_purchases = 0.0
    options_bought = 0.0
    drip_purchases = 0.0
    stock_sales = 0.0
    options_sales = 0.0

    daily_map: dict[str, dict[str, Any]] = {}
    cur = start_d
    while cur <= end_d:
        ds = cur.isoformat()
        daily_map[ds] = {"date": ds, "income": 0.0, "outflow": 0.0, "net": 0.0}
        cur += timedelta(days=1)

    filtered_rows: list[dict[str, Any]] = []
    for r in rows:
        amt = float(r["amount"] or 0.0)
        ttype = r["type"]
        bucket = classify_ledger_bucket(ttype, amt)
        ds = r["date"][:10]

        if ttype in ("Dividend", "Capital Gain Distribution"):
            dividends_dist += abs(amt)
        elif ttype == "Interest" and amt >= 0:
            interest_inc += abs(amt)
        elif ttype == "Withdrawal":
            withdrawals += abs(amt)
        elif ttype == "Margin Interest":
            margin_cost += abs(amt)
            mint_count += 1
        elif ttype == "Fee":
            fees += abs(amt)
        elif ttype == "Tax":
            taxes += abs(amt)
        elif bucket == "expense":
            other_charges += abs(amt)
        elif bucket == "contribution":
            contributions += abs(amt)
        elif ttype == "Stock Purchase":
            stock_purchases += abs(amt)
        elif ttype == "Dividend Reinvestment":
            drip_purchases += abs(amt)
        elif ttype == "Options" and amt < 0:
            options_bought += abs(amt)
        elif ttype == "Stock Sale":
            stock_sales += abs(amt)
        elif ttype == "Options" and amt >= 0:
            options_sales += abs(amt)

        if bucket == "income" and ds in daily_map:
            daily_map[ds]["income"] += abs(amt)
            daily_map[ds]["net"] += abs(amt)
        elif bucket == "expense" and ds in daily_map:
            daily_map[ds]["outflow"] += abs(amt)
            daily_map[ds]["net"] -= abs(amt)

        # Category filter for Transaction Details
        include = False
        if category in ("", "all"):
            include = True
        elif category == "portfolio_income":
            include = bucket == "income"
        elif category == "expenses_withdrawals":
            include = bucket == "expense"
        elif category == "trading_activity":
            include = ttype in ("Stock Purchase", "Stock Sale", "Options")
        elif category == "contribution":
            include = bucket == "contribution"
        elif category == "capital_deployed":
            include = bucket == "capital"
        elif category == ttype:
            include = True
        if include:
            filtered_rows.append(r)

    portfolio_income = round(dividends_dist + interest_inc, 2)
    expenses_withdrawals = round(withdrawals + margin_cost + fees + taxes + other_charges, 2)
    expenses_excl_withdrawals = round(margin_cost + fees + taxes + other_charges, 2)
    net_operating = round(portfolio_income - expenses_withdrawals, 2)
    capital_deployed = round(stock_purchases + options_bought + drip_purchases, 2)
    net_external_funding = round(contributions - withdrawals, 2)

    days_count = max(1, (end_d - start_d).days + 1)
    effective_days = max(days_count, mint_count * 30)
    est_margin_rate = None
    if margin_cost > 0 and margin_used > 0:
        annualized_interest = margin_cost * (365.0 / effective_days)
        est_margin_rate = round((annualized_interest / margin_used) * 100.0, 1)

    net_trading_flow = round(stock_sales + options_sales - stock_purchases - options_bought, 2)

    daily_series = [
        {
            "date": k,
            "income": round(v["income"], 2),
            "outflow": round(v["outflow"], 2),
            "net": round(v["net"], 2),
        }
        for k, v in sorted(daily_map.items())
    ]

    margin_velocity = _compute_margin_velocity(
        contributions=contributions,
        portfolio_income=portfolio_income,
        cash_withdrawals=withdrawals,
        margin_cost=margin_cost,
        fees=fees,
        taxes=taxes,
        other_charges=other_charges,
        stock_purchases=stock_purchases,
        options_bought=options_bought,
        drip_purchases=drip_purchases,
        stock_sales=stock_sales,
        options_sales=options_sales,
    )

    return {
        "accounts": all_accounts,
        "title": title,
        "start_date": start_iso,
        "end_date": end_iso,
        "days": days_count,
        "kpis": {
            "portfolio_income": portfolio_income,
            "expenses_withdrawals": round(-expenses_withdrawals, 2),
            "margin_cost": round(-margin_cost, 2),
            "est_margin_rate_pct": est_margin_rate,
            "contributions": round(contributions, 2),
            "cash_withdrawals": round(-withdrawals, 2),
            "trading_activity": net_trading_flow,
            "capital_deployed": capital_deployed,
            "stock_sales": round(stock_sales, 2),
            "net_operating_cash_flow": net_operating,
        },
        "margin_velocity": margin_velocity,
        "breakdowns": {
            "portfolio_income": {
                "dividends_distributions": round(dividends_dist, 2),
                "interest": round(interest_inc, 2),
                "total": portfolio_income,
                "note": "Dividends, fund distributions and interest credited during this period. Closed-option gains appear under Trading activity.",
            },
            "expenses_withdrawals": {
                "cash_withdrawals": round(-withdrawals, 2),
                "margin_interest": round(-margin_cost, 2),
                "fees": round(-fees, 2),
                "taxes": round(-taxes, 2),
                "other_charges": round(-other_charges, 2),
                "expenses_excl_withdrawals": round(-expenses_excl_withdrawals, 2),
                "total": round(-expenses_withdrawals, 2),
                "note": "Trading fees are included with the trades that incurred them.",
            },
            "margin_cost": {
                "margin_interest": round(-margin_cost, 2),
                "est_rate_pct": est_margin_rate,
                "note": "Margin interest is included in Expenses & withdrawals. The estimated rate can differ from your broker's stated rate due to timing or balance tiers.",
            },
            "contributions": {
                "contributions": round(contributions, 2),
                "cash_withdrawals": round(-withdrawals, 2),
                "net_external_funding": net_external_funding,
                "note": "Contributions are deposits from outside your portfolio.",
            },
            "cash_withdrawals": {
                "cash_withdrawals": round(-withdrawals, 2),
                "expenses_excl_withdrawals": round(-expenses_excl_withdrawals, 2),
                "total_expenses": round(-expenses_withdrawals, 2),
                "note": "Withdrawals include bank transfers, checks and cash payments. They are already counted in the expense total.",
            },
            "trading_activity": {
                "stock_purchases": round(-stock_purchases, 2),
                "stock_sales": round(stock_sales, 2),
                "options_activity": round(options_sales - options_bought, 2),
                "net_trading_flow": net_trading_flow,
                "note": "Net cash flow from stock and option trades (sales plus option credits minus purchases).",
            },
            "capital_deployed": {
                "stock_purchases": round(stock_purchases, 2),
                "options_bought": round(options_bought, 2),
                "dividend_reinvestment": round(drip_purchases, 2),
                "total": capital_deployed,
                "note": "Investment purchases are separate from operating cash flow.",
            },
            "net_operating": {
                "portfolio_income": portfolio_income,
                "expenses_withdrawals": round(-expenses_withdrawals, 2),
                "total": net_operating,
                "note": "Trading activity and contributions are tracked separately.",
            },
        },
        "daily_series": daily_series,
        "transactions": filtered_rows,
    }


def _project_symbol_events_12m(
    pos: dict[str, Any],
    meta: dict[str, Any],
    today: date,
    horizon_end: date,
    proj_mode: str = "latest",
    paid_dates: list[date] | None = None,
) -> list[dict[str, Any]]:
    """Project upcoming 12 months of dividend payments for one held symbol."""
    shares = float(pos["shares"] or 0.0)
    if shares <= 0:
        return []
    cadence = meta.get("cadence") or "—"
    periods = float(meta.get("periods_per_year") or 0.0)
    annual_dps = _select_annual_dps(
        meta.get("annual_div_per_share"),
        meta.get("recent_avg_dps"),
        meta.get("ttm_capped_dps"),
        proj_mode,
    )
    if periods <= 0 or annual_dps <= 0:
        return []

    start_ex_str = meta.get("last_ex_date") or meta.get("next_ex_date")
    if not start_ex_str:
        return []
    try:
        anchor = date.fromisoformat(str(start_ex_str)[:10])
    except ValueError:
        return []

    per_payout = (annual_dps / periods) * shares
    pay_lag = 1 if cadence == "Weekly" else 2
    step_months = {"Monthly": 1, "Quarterly": 3, "Semi-Annual": 6}.get(cadence, 12)
    confirmed_dates = paid_dates or []

    def _already_paid_in_cycle(pay_d: date) -> bool:
        for pd in confirmed_dates:
            diff = abs((pay_d - pd).days)
            if cadence == "Weekly":
                if diff <= 4:
                    return True
            elif cadence == "Monthly":
                if (pd.year == pay_d.year and pd.month == pay_d.month) or diff <= 14:
                    return True
            elif cadence == "Quarterly":
                if diff <= 45:
                    return True
            elif cadence == "Semi-Annual":
                if diff <= 90:
                    return True
            else:
                if diff <= 180:
                    return True
        return False

    events = []
    n = 0
    while n < 260:
        cur_ex = (anchor + timedelta(days=7 * n)) if cadence == "Weekly" else _add_months(anchor, step_months * n)
        ex_bd = _shift_business_day(cur_ex, 0)
        pay_bd = _shift_business_day(ex_bd, pay_lag)
        if pay_bd > horizon_end and cur_ex > horizon_end:
            break
        if pay_bd >= today and pay_bd <= horizon_end and not _already_paid_in_cycle(pay_bd):
            events.append(
                {
                    "symbol": pos["symbol"],
                    "ex_date": ex_bd.isoformat(),
                    "pay_date": pay_bd.isoformat(),
                    "amount": round(per_payout, 2),
                    "cadence": cadence,
                    "is_projected": True,
                }
            )
        n += 1
    return events


def _get_tax_rates() -> dict[str, float]:
    def _num(key: str, default: float) -> float:
        raw = db.get_setting(key, str(default))
        try:
            return max(0.0, min(60.0, float(raw or default)))
        except ValueError:
            return default

    return {
        "ROC / 1256": _num("tax_rate_roc", 0.0),
        "Qualified": _num("tax_rate_qualified", 15.0),
        "Ordinary": _num("tax_rate_ordinary", 24.0),
        "Treasury": _num("tax_rate_treasury", 24.0),
    }


def _extract_mdiv_amount(tx: dict[str, Any]) -> float:
    val = float(tx.get("mdiv_amount") or 0.0)
    if val > 0:
        return round(val, 2)
    desc = (tx.get("description") or "").lower()
    if desc.startswith("manufactured div"):
        return round(abs(float(tx.get("amount") or 0.0)), 2)
    return 0.0


def get_dividends(account_id: str | None = None) -> dict[str, Any]:
    today = config.now_eastern().date()
    one_year_ago = today - timedelta(days=365)
    cur_year = today.year
    ytd_start = f"{cur_year}-01-01"
    cur_month_start = date(today.year, today.month, 1)
    horizon_end = _add_months(cur_month_start, 12) - timedelta(days=1)

    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        if not sel_ids:
            return {
                "accounts": all_accounts,
                "current_month": {},
                "historical": {},
                "projections": {},
                "by_symbol": [],
                "by_account": [],
            }

        selected_accts = [a for a in all_accounts if a["id"] in sel_ids]
        margin_used = round(sum(float(a["margin_used"] or 0.0) for a in selected_accts), 2)
        rate_info = _resolve_margin_rate_and_cost(conn, sel_ids, margin_used)

        positions = _enriched_positions(conn, sel_ids, include_closed=False)
        pos_by_sym = {p["symbol"]: p for p in positions}

        placeholders = ",".join("?" for _ in sel_ids)
        div_txs = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT t.*, a.name AS account_name
                FROM transactions t
                JOIN accounts a ON a.id = t.account_id
                WHERE t.account_id IN ({placeholders})
                  AND t.type IN ('Dividend', 'Capital Gain Distribution')
                ORDER BY t.date DESC, t.created_at DESC
                """,
                sel_ids,
            ).fetchall()
        ]
        ytd_extra_rows = conn.execute(
            f"""
            SELECT type, amount FROM transactions
            WHERE account_id IN ({placeholders})
              AND date >= ?
              AND type IN ('Margin Interest', 'Interest')
            """,
            [*sel_ids, ytd_start],
        ).fetchall()
        drip_rows = conn.execute(
            f"""
            SELECT symbol, date FROM transactions
            WHERE account_id IN ({placeholders}) AND type = 'Dividend Reinvestment' AND symbol != ''
            """,
            sel_ids,
        ).fetchall()
        latest_row = conn.execute(
            f"SELECT MAX(date) AS md FROM transactions WHERE account_id IN ({placeholders})",
            sel_ids,
        ).fetchone()
        meta_rows = {
            r["symbol"]: dict(r)
            for r in conn.execute("SELECT * FROM dividend_meta").fetchall()
        }

    latest_activity_date = latest_row["md"] if latest_row else None
    drip_dates_by_sym: dict[str, list[date]] = defaultdict(list)
    for dr in drip_rows:
        try:
            drip_dates_by_sym[dr["symbol"]].append(date.fromisoformat(dr["date"][:10]))
        except Exception:
            pass

    def _is_drip_paid(sym: str, pay_d: date) -> bool:
        for dd in drip_dates_by_sym.get(sym, []):
            if abs((dd - pay_d).days) <= 3:
                return True
        return False

    trailing_months: list[dict[str, Any]] = []
    for i in range(-11, 1):
        m_start = _add_months(cur_month_start, i)
        mk = m_start.strftime("%Y-%m")
        trailing_months.append(
            {"month": mk, "label": m_start.strftime("%b %Y"), "amount": 0.0, "count": 0}
        )
    t12_map = {m["month"]: m for m in trailing_months}

    all_time_total = 0.0
    ttm_total = 0.0
    active_months_ttm: set[str] = set()
    by_sym_txs: dict[str, list[dict[str, Any]]] = defaultdict(list)
    by_acct_totals: dict[str, dict[str, float]] = defaultdict(lambda: {"ttm": 0.0, "all_time": 0.0})

    ytd_total_div = 0.0
    ytd_mdiv_total = 0.0
    ytd_ordinary_div_est = 0.0
    ytd_mdiv_by_sym: dict[str, float] = defaultdict(float)

    for tx in div_txs:
        amt = abs(float(tx["amount"] or 0.0))
        d_str = tx["date"][:10]
        try:
            d = date.fromisoformat(d_str)
        except ValueError:
            continue
        mk = d_str[:7]
        sym = tx["symbol"] or "OTHER"
        all_time_total += amt
        by_sym_txs[sym].append(tx)
        by_acct_totals[tx["account_name"]]["all_time"] += amt
        if d >= one_year_ago:
            ttm_total += amt
            active_months_ttm.add(mk)
            by_acct_totals[tx["account_name"]]["ttm"] += amt
        if mk in t12_map:
            t12_map[mk]["amount"] += amt
            t12_map[mk]["count"] += 1
        if d.year == cur_year:
            ytd_total_div += amt
            mdiv_val = _extract_mdiv_amount(tx)
            ytd_mdiv_total += mdiv_val
            if mdiv_val > 0:
                ytd_mdiv_by_sym[sym] += mdiv_val
            pos_ref = pos_by_sym.get(sym)
            tag = pos_ref["tax_tag"] if pos_ref else auto_classify_tax_tag(sym, "")
            if tag in ("Ordinary", "Treasury"):
                ytd_ordinary_div_est += amt
            else:
                ytd_ordinary_div_est += mdiv_val

    for m in trailing_months:
        m["amount"] = round(m["amount"], 2)

    months_active = len(active_months_ttm)
    monthly_avg = round(ttm_total / 12.0, 2)

    proj_months: list[dict[str, Any]] = []
    proj_map: dict[str, dict[str, Any]] = {}
    for i in range(0, 12):
        m_start = _add_months(cur_month_start, i)
        mk = m_start.strftime("%Y-%m")
        entry = {
            "month": mk,
            "label": m_start.strftime("%b %Y"),
            "received": 0.0,
            "projected": 0.0,
            "total": 0.0,
            "is_current_month": i == 0,
        }
        proj_months.append(entry)
        proj_map[mk] = entry

    cur_mk = cur_month_start.strftime("%Y-%m")
    if cur_mk in t12_map:
        proj_map[cur_mk]["received"] = t12_map[cur_mk]["amount"]

    calendar_events: list[dict[str, Any]] = []
    paid_dates_by_sym: dict[str, list[date]] = defaultdict(list)
    for tx in div_txs:
        sym = tx["symbol"]
        try:
            pay_d = date.fromisoformat(tx["date"][:10])
            if sym:
                paid_dates_by_sym[sym].append(pay_d)
            drip_flag = _is_drip_paid(sym, pay_d)
        except Exception:
            drip_flag = False
        meta = meta_rows.get(sym, {})
        calendar_events.append(
            {
                "symbol": sym,
                "date": tx["date"][:10],
                "amount": round(abs(float(tx["amount"] or 0.0)), 2),
                "cadence": meta.get("cadence") or "—",
                "is_projected": False,
                "drip_received": drip_flag,
                "description": tx["description"],
            }
        )

    proj_mode = _get_projection_mode()
    est_annual_income = 0.0
    est_annual_drip_runrate = 0.0
    dated_cur_month_syms: set[str] = {
        ev["symbol"] for ev in calendar_events if ev["date"].startswith(cur_mk)
    }
    undated_scheduled: list[dict[str, Any]] = []
    for sym, pos in pos_by_sym.items():
        meta = meta_rows.get(sym, {})
        pos_proj_ann = float(pos["proj_annual_div"] or 0.0)
        est_annual_income += pos_proj_ann
        pos_mv = float(pos["market_value"] or 0.0)
        if pos_proj_ann > 0:
            if pos_mv > 0:
                ann_yield = min(2.0, pos_proj_ann / pos_mv)
                periods_yr = max(1.0, float(meta.get("periods_per_year") or 12.0))
                est_annual_drip_runrate += pos_proj_ann * ((1.0 + ann_yield / periods_yr) ** periods_yr)
            else:
                est_annual_drip_runrate += pos_proj_ann
        proj_evs = _project_symbol_events_12m(
            pos,
            meta,
            today,
            horizon_end,
            proj_mode=proj_mode,
            paid_dates=paid_dates_by_sym.get(sym),
        )
        for ev in proj_evs:
            mk = ev["pay_date"][:7]
            if mk in proj_map:
                proj_map[mk]["projected"] += ev["amount"]
            if mk == cur_mk:
                dated_cur_month_syms.add(ev["symbol"])
            calendar_events.append(
                {
                    "symbol": ev["symbol"],
                    "date": ev["pay_date"],
                    "ex_date": ev["ex_date"],
                    "amount": ev["amount"],
                    "is_projected": True,
                    "drip_received": False,
                    "cadence": ev["cadence"],
                    "description": f"Projected {ev['cadence']} dividend ({ev['symbol']})",
                }
            )
        if pos_proj_ann > 0 and not meta.get("next_pay_date") and sym not in dated_cur_month_syms:
            undated_scheduled.append(
                {
                    "symbol": sym,
                    "cadence": meta.get("cadence") or "—",
                    "amount": round(pos_proj_ann / max(1.0, float(meta.get("periods_per_year") or 12.0)), 2),
                    "reason": "Pay date not yet announced",
                }
            )

    for m in proj_months:
        m["received"] = round(m["received"], 2)
        m["projected"] = round(m["projected"], 2)
        m["total"] = round(m["received"] + m["projected"], 2)

    next_month_start = _add_months(cur_month_start, 1)
    days_in_cur_month = (next_month_start - cur_month_start).days
    cur_rec_events = [
        e for e in calendar_events if not e["is_projected"] and e["date"].startswith(cur_mk)
    ]
    cur_proj_events = sorted(
        [e for e in calendar_events if e["is_projected"] and e["date"].startswith(cur_mk)],
        key=lambda e: (e["date"], -float(e["amount"] or 0.0)),
    )
    cur_entry = proj_map[cur_mk]
    cur_rec = cur_entry["received"]
    cur_proj = cur_entry["projected"]
    cur_tot = cur_entry["total"]
    cur_pct = round(min(100.0, max(0.0, (cur_rec / cur_tot * 100.0))) if cur_tot > 0 else 0.0, 1)
    cur_cash_rec = round(
        sum(float(e["amount"] or 0.0) for e in cur_rec_events if not e.get("drip_received")), 2
    )
    cur_drip_rec = round(
        sum(float(e["amount"] or 0.0) for e in cur_rec_events if e.get("drip_received")), 2
    )
    next_ev = cur_proj_events[0] if cur_proj_events else None
    current_month = {
        "month": cur_mk,
        "label": cur_month_start.strftime("%B %Y"),
        "short_label": cur_month_start.strftime("%b %Y"),
        "received": cur_rec,
        "cash_received": cur_cash_rec,
        "drip_received": cur_drip_rec,
        "projected": cur_proj,
        "total": cur_tot,
        "received_count": len(cur_rec_events),
        "projected_count": len(cur_proj_events),
        "pct_received": cur_pct,
        "day_of_month": today.day,
        "days_in_month": days_in_cur_month,
        "month_elapsed_pct": round(
            min(100.0, max(0.0, (today.day / days_in_cur_month) * 100.0)), 1
        ),
        "next_payout": (
            {
                "symbol": next_ev["symbol"],
                "date": next_ev["date"],
                "amount": next_ev["amount"],
            }
            if next_ev
            else None
        ),
    }

    est_annual_income = round(est_annual_income, 2)
    est_annual_drip_runrate = round(est_annual_drip_runrate, 2)
    drip_uplift_annual = round(est_annual_drip_runrate - est_annual_income, 2)
    est_monthly_income = round(est_annual_income / 12.0, 2)

    total_mv = sum(p["market_value"] for p in positions)
    forward_yield = round((est_annual_income / total_mv * 100.0) if total_mv > 0 else 0.0, 2)

    basis_holdings = [p for p in positions if p["cost_basis"] and p["cost_basis"] > 0]
    if basis_holdings:
        cov_basis = sum(float(p["cost_basis"]) for p in basis_holdings)
        cov_proj = sum(float(p["proj_annual_div"] or 0.0) for p in basis_holdings)
        yield_on_cost = round((cov_proj / cov_basis * 100.0), 2) if cov_basis > 0 else None
    else:
        yield_on_cost = None

    all_symbols = set(by_sym_txs.keys()) | {
        s for s, p in pos_by_sym.items() if (p["proj_annual_div"] or 0) > 0
    }
    by_symbol_rows = []
    for sym in all_symbols:
        tx_list = sorted(by_sym_txs.get(sym, []), key=lambda x: x["date"], reverse=True)
        pos = pos_by_sym.get(sym)
        meta = meta_rows.get(sym, {})

        all_time_sym = round(sum(abs(float(t["amount"] or 0.0)) for t in tx_list), 2)
        mdiv_all_sym = round(sum(_extract_mdiv_amount(t) for t in tx_list), 2)
        ttm_list = [t for t in tx_list if date.fromisoformat(t["date"][:10]) >= one_year_ago]
        ttm_sym = round(sum(abs(float(t["amount"] or 0.0)) for t in ttm_list), 2)
        mdiv_ttm_sym = round(sum(_extract_mdiv_amount(t) for t in ttm_list), 2)
        pay_count_12m = len(ttm_list)
        avg_pay = (
            round((ttm_sym / pay_count_12m), 2)
            if pay_count_12m > 0
            else (
                round(float(meta.get("last_div_per_share") or 0.0) * float(pos["shares"] or 0.0), 2)
                if pos and meta.get("last_div_per_share")
                else 0.0
            )
        )
        last_tx = tx_list[0] if tx_list else None
        last_payment = round(abs(float(last_tx["amount"] or 0.0)), 2) if last_tx else avg_pay
        last_pay_date = last_tx["date"][:10] if last_tx else meta.get("next_pay_date")

        proj_annual = float(pos["proj_annual_div"] or 0.0) if pos else 0.0
        fwd_y = pos["forward_yield"] if pos else None
        sym_yoc = (
            round((proj_annual / pos["cost_basis"] * 100.0), 2)
            if (pos and pos["cost_basis"] and pos["cost_basis"] > 0 and proj_annual > 0)
            else None
        )
        cadence = (pos["cadence"] if pos else meta.get("cadence")) or "—"
        tag = pos["tax_tag"] if pos else auto_classify_tax_tag(sym, "")
        sleeve = pos["sleeve"] if pos else auto_classify_sleeve(sym, "", cadence, fwd_y)

        by_symbol_rows.append(
            {
                "symbol": sym,
                "name": pos["name"] if pos else sym,
                "cadence": cadence,
                "tax_tag": tag,
                "sleeve": sleeve,
                "ttm": ttm_sym,
                "all_time": all_time_sym,
                "mdiv_ttm": mdiv_ttm_sym,
                "mdiv_all_time": mdiv_all_sym,
                "cost_basis": pos["cost_basis"] if pos else None,
                "total_gain": pos["total_gain"] if pos else None,
                "total_return": pos["total_return"] if pos else None,
                "capital_recovered_pct": pos["capital_recovered_pct"] if pos else None,
                "nav_offset_pct": pos["nav_offset_pct"] if pos else None,
                "true_return_status": pos["true_return_status"] if pos else None,
                "yoc": sym_yoc,
                "yield": fwd_y,
                "proj_annual": round(proj_annual, 2),
                "payments_12m": pay_count_12m,
                "avg_payment": avg_pay,
                "last_payment": last_payment,
                "last_payment_date": last_pay_date,
                "ex_date": meta.get("next_ex_date") or meta.get("last_ex_date"),
                "pay_date": meta.get("next_pay_date") or last_pay_date,
                "history": [
                    {
                        "date": t["date"][:10],
                        "type": "DRIP" if _is_drip_paid(sym, date.fromisoformat(t["date"][:10])) else "Cash Dividend",
                        "amount": round(abs(float(t["amount"] or 0.0)), 2),
                        "mdiv_amount": _extract_mdiv_amount(t),
                        "description": t["description"],
                        "account": t["account_name"],
                    }
                    for t in tx_list
                ],
            }
        )

    by_symbol_rows.sort(key=lambda r: (r["ttm"], r["proj_annual"]), reverse=True)

    # Tax-Aware Projection Breakdown & Form 4952 Summary
    tax_rates = _get_tax_rates()
    proj_tax_buckets: dict[str, dict[str, Any]] = {
        tag: {"tag": tag, "proj_annual": 0.0, "tax_rate_pct": tax_rates[tag], "symbols": []}
        for tag in TAX_TAG_OPTIONS
    }
    for p in positions:
        ann = float(p["proj_annual_div"] or 0.0)
        if ann <= 0:
            continue
        t = p["tax_tag"] if p["tax_tag"] in proj_tax_buckets else "Qualified"
        proj_tax_buckets[t]["proj_annual"] += ann
        proj_tax_buckets[t]["symbols"].append(p["symbol"])

    total_tax_drag = 0.0
    projected_by_tax_tag = []
    for tag in TAX_TAG_OPTIONS:
        b = proj_tax_buckets[tag]
        pa = round(b["proj_annual"], 2)
        tax_amt = round(pa * (b["tax_rate_pct"] / 100.0), 2)
        total_tax_drag += tax_amt
        projected_by_tax_tag.append(
            {
                "tag": tag,
                "proj_annual": pa,
                "proj_monthly": round(pa / 12.0, 2),
                "pct_of_income": round((pa / est_annual_income * 100.0) if est_annual_income > 0 else 0.0, 1),
                "tax_rate_pct": b["tax_rate_pct"],
                "est_tax_annual": tax_amt,
                "after_tax_annual": round(pa - tax_amt, 2),
                "symbol_count": len(b["symbols"]),
                "symbols": b["symbols"],
            }
        )

    after_tax_annual = round(est_annual_income - total_tax_drag, 2)
    after_tax_monthly = round(after_tax_annual / 12.0, 2)
    effective_tax_rate = round((total_tax_drag / est_annual_income * 100.0) if est_annual_income > 0 else 0.0, 1)
    est_monthly_margin_cost = rate_info["est_monthly_margin_cost"]
    after_tax_monthly_carry = round(after_tax_monthly - est_monthly_margin_cost, 2)

    ytd_margin_int = round(
        sum(abs(float(r["amount"] or 0.0)) for r in ytd_extra_rows if r["type"] == "Margin Interest"),
        2,
    )
    ytd_interest_inc = round(
        sum(float(r["amount"] or 0.0) for r in ytd_extra_rows if r["type"] == "Interest" and float(r["amount"] or 0.0) > 0),
        2,
    )
    ytd_ord_inv_inc = round(ytd_ordinary_div_est + ytd_interest_inc, 2)
    deductible_margin_est = round(min(ytd_margin_int, ytd_ord_inv_inc), 2)
    mdiv_share_pct = round((ytd_mdiv_total / ytd_total_div * 100.0) if ytd_total_div > 0 else 0.0, 1)
    mdiv_top = [
        {"symbol": sym, "mdiv_ytd": round(amt, 2)}
        for sym, amt in sorted(ytd_mdiv_by_sym.items(), key=lambda kv: kv[1], reverse=True)[:8]
    ]

    by_account_rows = [
        {
            "account": name,
            "ttm": round(vals["ttm"], 2),
            "all_time": round(vals["all_time"], 2),
        }
        for name, vals in sorted(by_acct_totals.items())
    ]

    return {
        "accounts": all_accounts,
        "as_of": today.isoformat(),
        "latest_activity_date": latest_activity_date,
        "tax_tag_options": TAX_TAG_OPTIONS,
        "current_month": current_month,
        "historical": {
            "ttm_income": round(ttm_total, 2),
            "months_active": months_active,
            "monthly_avg": monthly_avg,
            "dividend_symbols": len([r for r in by_symbol_rows if r["ttm"] > 0]),
            "total_payments": len(div_txs),
            "all_time_income": round(all_time_total, 2),
        },
        "projections": {
            "est_annual_income": est_annual_income,
            "est_annual_drip_runrate": est_annual_drip_runrate,
            "drip_uplift_annual": drip_uplift_annual,
            "est_monthly_income": est_monthly_income,
            "yield_on_cost": yield_on_cost,
            "yoc_basis_count": len(basis_holdings),
            "total_holdings_count": len(positions),
            "forward_yield": forward_yield,
            "projection_mode": proj_mode,
        },
        "tax_analytics": {
            "rates": {
                "ordinary": tax_rates["Ordinary"],
                "qualified": tax_rates["Qualified"],
                "roc": tax_rates["ROC / 1256"],
                "treasury": tax_rates["Treasury"],
            },
            "projected_by_tax_tag": projected_by_tax_tag,
            "est_pretax_monthly": est_monthly_income,
            "est_after_tax_monthly": after_tax_monthly,
            "est_annual_tax_drag": round(total_tax_drag, 2),
            "effective_tax_rate_pct": effective_tax_rate,
            "est_monthly_margin_cost": est_monthly_margin_cost,
            "est_after_tax_monthly_carry": after_tax_monthly_carry,
            "form_4952": {
                "year": cur_year,
                "ytd_margin_interest": ytd_margin_int,
                "ytd_total_dividends": round(ytd_total_div, 2),
                "ytd_interest_income": ytd_interest_inc,
                "ytd_mdiv_amount": round(ytd_mdiv_total, 2),
                "ytd_mdiv_pct": mdiv_share_pct,
                "ytd_ordinary_investment_income_est": ytd_ord_inv_inc,
                "deductible_margin_interest_est": deductible_margin_est,
                "coverage_pct": round((ytd_ord_inv_inc / ytd_margin_int * 100.0) if ytd_margin_int > 0 else 100.0, 1),
                "mdiv_symbols_top": mdiv_top,
            },
        },
        "projected_12m": proj_months,
        "trailing_12m": trailing_months,
        "by_symbol": by_symbol_rows,
        "by_account": by_account_rows,
        "calendar_events": sorted(calendar_events, key=lambda e: e["date"]),
        "undated_scheduled": undated_scheduled,
    }


def get_month_close(
    account_id: str | None = None,
    month_key: str | None = None,
    trend_range: str = "3M",
) -> dict[str, Any]:
    today = config.now_eastern().date()
    target_mk = month_key or today.strftime("%Y-%m")

    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        if not sel_ids:
            return {"accounts": all_accounts}

        placeholders = ",".join("?" for _ in sel_ids)
        tx_months = [
            r["mk"]
            for r in conn.execute(
                f"SELECT DISTINCT substr(date, 1, 7) AS mk FROM transactions WHERE account_id IN ({placeholders}) ORDER BY mk DESC",
                sel_ids,
            ).fetchall()
            if r["mk"]
        ]
        snap_rows = [
            dict(r)
            for r in conn.execute(
                f"""
                SELECT date,
                       SUM(gross_value) AS gross_value,
                       SUM(net_equity) AS net_equity,
                       SUM(margin_used) AS margin_used,
                       SUM(available_cash) AS available_cash,
                       CASE
                         WHEN MIN(CASE WHEN COALESCE(source, 'sync') IN ('sync', 'manual') THEN 0 ELSE 1 END) = 0
                         THEN MAX(CASE WHEN source = 'manual' THEN 'manual' ELSE 'sync' END)
                         ELSE 'estimated'
                       END AS source
                FROM portfolio_snapshots
                WHERE account_id IN ({placeholders})
                GROUP BY date
                ORDER BY date ASC
                """,
                sel_ids,
            ).fetchall()
        ]
        selected_accts = [a for a in all_accounts if a["id"] in sel_ids]
        positions = _enriched_positions(conn, sel_ids, include_closed=False)

        snap_months = [s["date"][:7] for s in snap_rows if s.get("date")]
        cur_mk = today.strftime("%Y-%m")
        avail_months = sorted({*tx_months, *snap_months, cur_mk}, reverse=True)
        if target_mk not in avail_months:
            avail_months.insert(0, target_mk)
            avail_months = sorted(set(avail_months), reverse=True)

        m_start = f"{target_mk}-01"
        y, mo = (int(x) for x in target_mk.split("-"))
        m_end_date = _add_months(date(y, mo, 1), 1) - timedelta(days=1)
        m_end = min(m_end_date, today).isoformat() if target_mk == cur_mk else m_end_date.isoformat()

        m_txs = conn.execute(
            f"""
            SELECT type, amount FROM transactions
            WHERE account_id IN ({placeholders}) AND date >= ? AND date <= ?
            """,
            [*sel_ids, m_start, m_end],
        ).fetchall()

        cur_margin = round(sum(float(a["margin_used"] or 0.0) for a in selected_accts), 2)
        rate_info = _resolve_margin_rate_and_cost(conn, sel_ids, cur_margin)

    # Canonical Ledger buckets + Margin Velocity breakdown
    income_total = 0.0
    expense_total = 0.0  # negative
    contributions = 0.0
    dividends_dist = 0.0
    interest_inc = 0.0
    withdrawals = 0.0
    margin_cost = 0.0
    fees = 0.0
    taxes = 0.0
    other_charges = 0.0
    stock_purchases = 0.0
    drip_purchases = 0.0
    options_bought = 0.0
    stock_sales = 0.0
    options_sales = 0.0

    for t in m_txs:
        amt = float(t["amount"] or 0.0)
        ttype = t["type"]
        bucket = classify_ledger_bucket(ttype, amt)
        if bucket == "income":
            income_total += abs(amt)
        elif bucket == "expense":
            expense_total -= abs(amt)
        elif bucket == "contribution":
            contributions += abs(amt)

        if ttype in ("Dividend", "Capital Gain Distribution"):
            dividends_dist += abs(amt)
        elif ttype == "Interest" and amt >= 0:
            interest_inc += abs(amt)
        elif ttype == "Withdrawal":
            withdrawals += abs(amt)
        elif ttype == "Margin Interest":
            margin_cost += abs(amt)
        elif ttype == "Fee":
            fees += abs(amt)
        elif ttype == "Tax":
            taxes += abs(amt)
        elif bucket == "expense":
            other_charges += abs(amt)
        elif ttype == "Stock Purchase":
            stock_purchases += abs(amt)
        elif ttype == "Dividend Reinvestment":
            drip_purchases += abs(amt)
        elif ttype == "Options" and amt < 0:
            options_bought += abs(amt)
        elif ttype == "Stock Sale":
            stock_sales += abs(amt)
        elif ttype == "Options" and amt >= 0:
            options_sales += abs(amt)

    net_operating = round(income_total + expense_total, 2)
    margin_velocity = _compute_margin_velocity(
        contributions=contributions,
        portfolio_income=dividends_dist + interest_inc,
        cash_withdrawals=withdrawals,
        margin_cost=margin_cost,
        fees=fees,
        taxes=taxes,
        other_charges=other_charges,
        stock_purchases=stock_purchases,
        options_bought=options_bought,
        drip_purchases=drip_purchases,
        stock_sales=stock_sales,
        options_sales=options_sales,
    )

    prior_snaps = [s for s in snap_rows if s["date"] < m_start]
    month_snaps = [s for s in snap_rows if m_start <= s["date"] <= m_end]

    if target_mk == cur_mk:
        closing_assets = round(sum(float(a["gross_value"] or 0.0) for a in selected_accts), 2)
        closing_margin = round(sum(float(a["margin_used"] or 0.0) for a in selected_accts), 2)
        closing_equity = round(sum(float(a["net_equity"] or 0.0) for a in selected_accts), 2)
        closing_source = "sync"
    elif month_snaps:
        last_s = month_snaps[-1]
        closing_assets = round(float(last_s["gross_value"]), 2)
        closing_margin = round(float(last_s["margin_used"]), 2)
        closing_equity = round(float(last_s["net_equity"]), 2)
        closing_source = last_s.get("source") or "sync"
    else:
        closing_assets = None
        closing_margin = None
        closing_equity = None
        closing_source = None

    equity_pct = (
        round((closing_equity / closing_assets * 100.0), 1)
        if (closing_equity is not None and closing_assets and closing_assets > 0)
        else None
    )

    opening_equity = round(float(prior_snaps[-1]["net_equity"]), 2) if prior_snaps else None
    opening_margin = round(float(prior_snaps[-1]["margin_used"]), 2) if prior_snaps else None
    opening_date = prior_snaps[-1]["date"] if prior_snaps else None
    opening_source = (prior_snaps[-1].get("source") or "sync") if prior_snaps else None

    if opening_margin is not None and closing_margin is not None:
        margin_velocity["actual_margin_change"] = round(closing_margin - opening_margin, 2)
        margin_velocity["opening_margin"] = opening_margin
        margin_velocity["closing_margin"] = closing_margin
    else:
        margin_velocity["actual_margin_change"] = None
        margin_velocity["opening_margin"] = opening_margin
        margin_velocity["closing_margin"] = closing_margin

    if opening_equity is not None and closing_equity is not None:
        total_change = round(closing_equity - opening_equity, 2)
        total_change_pct = round((total_change / opening_equity * 100.0), 2) if opening_equity != 0 else None
        market_and_other = round(closing_equity - opening_equity - contributions - net_operating, 2)
    else:
        total_change = None
        total_change_pct = None
        market_and_other = None

    cutoff_days = {"3M": 92, "6M": 183, "1Y": 365}.get(trend_range.upper())
    cutoff_iso = (today - timedelta(days=cutoff_days)).isoformat() if cutoff_days else "0000-01-01"
    trend_series = [
        {
            "date": s["date"],
            "net_equity": round(float(s["net_equity"]), 2),
            "gross_value": round(float(s["gross_value"]), 2),
            "margin_used": round(float(s["margin_used"]), 2),
            "source": s.get("source") or "sync",
        }
        for s in snap_rows
        if s["date"] >= cutoff_iso
    ]

    est_monthly_div = round(sum(float(p["proj_annual_div"] or 0.0) for p in positions) / 12.0, 2)
    est_monthly_margin = rate_info["est_monthly_margin_cost"]

    return {
        "accounts": all_accounts,
        "month": target_mk,
        "month_label": date(y, mo, 1).strftime("%b %Y") + (" (MTD)" if target_mk == cur_mk else ""),
        "available_months": avail_months,
        "period_start": m_start,
        "period_end": m_end,
        "kpis": {
            "closing_equity": closing_equity,
            "total_change": total_change,
            "total_change_pct": total_change_pct,
            "equity_pct": equity_pct,
            "market_and_other": market_and_other,
        },
        "balance_sheet": {
            "assets": closing_assets,
            "liabilities_margin": round(-closing_margin, 2) if closing_margin is not None else None,
            "net_equity": closing_equity,
            "equity_pct": equity_pct,
            "closing_source": closing_source,
            "opening_source": opening_source,
        },
        "bridge": {
            "has_opening": opening_equity is not None,
            "opening_date": opening_date,
            "closing_date": m_end,
            "opening": opening_equity,
            "contributions": round(contributions, 2),
            "net_operating": net_operating,
            "income": round(income_total, 2),
            "expenses": round(expense_total, 2),
            "market_and_other": market_and_other,
            "closing": closing_equity,
            "opening_source": opening_source,
            "closing_source": closing_source,
        },
        "margin_velocity": margin_velocity,
        "margin_carry_summary": {
            "est_monthly_div": est_monthly_div,
            "est_monthly_margin_cost": est_monthly_margin,
            "net_monthly_carry": round(est_monthly_div - est_monthly_margin, 2),
            "effective_rate_pct": rate_info["effective_rate_pct"],
        },
        "has_estimated_snapshots": any(s.get("source") == "estimated" for s in snap_rows),
        "trend": trend_series,
    }


def upsert_snapshot(
    account_id: str | None,
    date_str: str,
    gross_value: float | None = None,
    net_equity: float | None = None,
    margin_used: float | None = None,
    available_cash: float = 0.0,
    source: str = "manual",
) -> dict[str, Any]:
    """Create or update a month-end or daily balance snapshot checkpoint."""
    d_obj = date.fromisoformat(date_str.strip()[:10])
    d_iso = d_obj.isoformat()
    avail = float(available_cash or 0.0)

    if gross_value is not None and margin_used is not None and net_equity is None:
        net_equity = round(float(gross_value) - float(margin_used) + avail, 2)
    elif gross_value is not None and net_equity is not None and margin_used is None:
        margin_used = round(max(0.0, float(gross_value) - float(net_equity) + avail), 2)
    elif net_equity is not None and margin_used is not None and gross_value is None:
        gross_value = round(float(net_equity) + float(margin_used) - avail, 2)
    elif gross_value is not None and net_equity is not None and margin_used is not None:
        gross_value = round(float(gross_value), 2)
        net_equity = round(float(net_equity), 2)
        margin_used = round(float(margin_used), 2)
    else:
        raise ValueError("Provide at least two of gross_value, net_equity, or margin_used.")

    eq_pct = round((net_equity / gross_value * 100.0) if gross_value > 0 else 100.0, 2)

    with db._DB_LOCK, db.get_conn() as conn:
        if not account_id or account_id == "all":
            row_a = conn.execute("SELECT id FROM accounts WHERE is_active = 1 LIMIT 1").fetchone()
            if not row_a:
                raise ValueError("No active account found.")
            acct_id = str(row_a["id"])
        else:
            acct_id = account_id

        conn.execute(
            """
            INSERT OR REPLACE INTO portfolio_snapshots(
                account_id, date, gross_value, net_equity, margin_used, available_cash, equity_pct, source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (acct_id, d_iso, round(gross_value, 2), round(net_equity, 2), round(margin_used, 2), round(avail, 2), eq_pct, source),
        )

    return {
        "ok": True,
        "snapshot": {
            "account_id": acct_id,
            "date": d_iso,
            "gross_value": round(gross_value, 2),
            "net_equity": round(net_equity, 2),
            "margin_used": round(margin_used, 2),
            "available_cash": round(avail, 2),
            "equity_pct": eq_pct,
            "source": source,
        },
    }


def delete_snapshot(account_id: str | None, date_str: str) -> dict[str, Any]:
    """Delete a snapshot checkpoint for a specific date."""
    d_iso = date.fromisoformat(date_str.strip()[:10]).isoformat()
    with db._DB_LOCK, db.get_conn() as conn:
        if not account_id or account_id == "all":
            cur = conn.execute("DELETE FROM portfolio_snapshots WHERE date = ?", (d_iso,))
        else:
            cur = conn.execute(
                "DELETE FROM portfolio_snapshots WHERE account_id = ? AND date = ?",
                (account_id, d_iso),
            )
        if cur.rowcount == 0:
            raise KeyError(f"Snapshot for {d_iso} not found.")
    return {"ok": True, "date": d_iso}


def backfill_historical_snapshots(
    account_id: str | None = None,
    months: int = 24,
    fetch_prices: bool = True,
) -> dict[str, Any]:
    """Reconstruct historical month-end snapshots from holdings, transactions & monthly closes."""
    today = config.now_eastern().date()
    cur_month_start = date(today.year, today.month, 1)
    months = max(1, min(60, int(months or 24)))

    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        if not sel_ids:
            raise ValueError("No active account found.")
        acct_id = sel_ids[0]
        acct = next((a for a in all_accounts if a["id"] == acct_id), all_accounts[0])

        pos_rows = conn.execute(
            "SELECT symbol, shares, price FROM positions WHERE account_id = ?",
            (acct_id,),
        ).fetchall()
        tx_rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT date, type, symbol, amount, quantity, price
                FROM transactions
                WHERE account_id = ?
                ORDER BY date DESC, created_at DESC, id DESC
                """,
                (acct_id,),
            ).fetchall()
        ]
        existing_snaps = {
            r["date"]: (r["source"] or "sync")
            for r in conn.execute(
                "SELECT date, COALESCE(source, 'sync') AS source FROM portfolio_snapshots WHERE account_id = ?",
                (acct_id,),
            ).fetchall()
        }

    if not tx_rows:
        return {"ok": True, "created": 0, "skipped_existing": len(existing_snaps), "message": "No transactions to reconstruct history from."}

    earliest_d = date.fromisoformat(tx_rows[-1]["date"][:10])
    earliest_month_start = date(earliest_d.year, earliest_d.month, 1)

    # Build target month-ends in descending chronological order (newest completed month first)
    target_month_ends: list[date] = []
    for i in range(1, months + 1):
        m_start = _add_months(cur_month_start, -i)
        if m_start < earliest_month_start:
            break
        m_end = _add_months(m_start, 1) - timedelta(days=1)
        target_month_ends.append(m_end)

    if not target_month_ends:
        return {"ok": True, "created": 0, "skipped_existing": len(existing_snaps), "message": "History starts in the current month."}

    # Gather all symbols ever touched so closed historical positions (e.g. QQQ, TSLY, KLIP) price cleanly
    all_symbols = {p["symbol"] for p in pos_rows if p["symbol"]} | {
        (t["symbol"] or "").strip().upper() for t in tx_rows if (t["symbol"] or "").strip()
    }

    hist_prices: dict[str, dict[str, float]] = {}
    if fetch_prices:
        hist_prices = market_data.ensure_historical_monthly_prices(list(all_symbols))
    else:
        with db.get_conn() as conn:
            for r in conn.execute("SELECT symbol, month_key, close_price FROM historical_prices").fetchall():
                hist_prices.setdefault(r["symbol"], {})[r["month_key"]] = float(r["close_price"])

    cur_price_map = {p["symbol"]: float(p["price"] or 0.0) for p in pos_rows if p["symbol"] and float(p["price"] or 0.0) > 0}
    tx_prices_by_sym: dict[str, list[tuple[str, float]]] = defaultdict(list)
    mint_by_mk: dict[str, float] = defaultdict(float)

    for t in tx_rows:
        sym = (t["symbol"] or "").strip().upper()
        px = t["price"]
        if sym and px and float(px) > 0:
            tx_prices_by_sym[sym].append((t["date"][:10], float(px)))
        if t["type"] == "Margin Interest":
            mint_by_mk[t["date"][:7]] += abs(float(t["amount"] or 0.0))

    def _lookup_price(sym: str, m_end: date) -> float:
        mk = m_end.strftime("%Y-%m")
        ym = hist_prices.get(sym, {})
        if mk in ym:
            return ym[mk]
        # Nearest cached month within ±2 months
        for off in (-1, 1, -2, 2):
            alt_mk = _add_months(date(m_end.year, m_end.month, 1), off).strftime("%Y-%m")
            if alt_mk in ym:
                return ym[alt_mk]
        # Fallback: nearest recorded execution price for this ticker
        obs = tx_prices_by_sym.get(sym, [])
        if obs:
            m_iso = m_end.isoformat()
            on_or_before = [p for d_s, p in obs if d_s <= m_iso]
            if on_or_before:
                return on_or_before[0]  # tx_rows is newest-first
            return obs[-1][1]
        return cur_price_map.get(sym, 0.0)

    # Backward share & cash-flow replay starting from today's exact positions & margin
    shares_map: dict[str, float] = defaultdict(float)
    for p in pos_rows:
        if p["symbol"]:
            shares_map[p["symbol"]] = float(p["shares"] or 0.0)

    running_margin = float(acct.get("margin_used") or 0.0)
    full_sync_cutoff = "2026-08-31"
    tx_idx = 0
    n_tx = len(tx_rows)

    created_snaps: list[tuple[str, float, float, float, float, float, str]] = []
    skipped_existing = 0

    for m_end in target_month_ends:
        m_iso = m_end.isoformat()
        mk = m_end.strftime("%Y-%m")
        period_cash_flow = 0.0

        while tx_idx < n_tx and tx_rows[tx_idx]["date"][:10] > m_iso:
            t = tx_rows[tx_idx]
            tx_idx += 1
            sym = (t["symbol"] or "").strip().upper()
            ttype = t["type"]
            qty = float(t["quantity"] or 0.0)
            amt = float(t["amount"] or 0.0)

            # Accumulate net cash flow after m_end (to walk margin backward in post-Aug window)
            if ttype != "Split" and not (ttype == "Transfer" and abs(amt) < 0.005):
                period_cash_flow += amt

            if sym and qty != 0:
                if ttype in ("Stock Purchase", "Dividend Reinvestment", "Transfer", "Split"):
                    shares_map[sym] = max(0.0, shares_map[sym] - qty)
                elif ttype == "Stock Sale":
                    shares_map[sym] = max(0.0, shares_map[sym] + qty)

        # Estimate month-end gross portfolio value from shares * price
        gross_est = 0.0
        for sym, sh in shares_map.items():
            if sh <= 1e-6:
                continue
            px = _lookup_price(sym, m_end)
            if px > 0:
                gross_est += sh * px
        gross_est = round(gross_est, 2)

        # Estimate margin_used at m_end
        running_margin = max(0.0, running_margin + period_cash_flow)
        if m_iso >= full_sync_cutoff:
            est_margin = round(min(gross_est * 0.72, running_margin), 2)
        elif mint_by_mk.get(mk, 0.0) > 0:
            # Robinhood Gold margin formula (~5.2% above $1k free tier)
            mint_amt = mint_by_mk[mk]
            est_margin = round(min(gross_est * 0.65, max(0.0, (mint_amt * 12.0 / 0.052) + 1000.0)), 2)
        else:
            est_margin = 0.0

        net_eq_est = round(gross_est - est_margin, 2)
        eq_pct_est = round((net_eq_est / gross_est * 100.0) if gross_est > 0 else 100.0, 2)

        existing_src = existing_snaps.get(m_iso)
        if existing_src in ("sync", "manual"):
            skipped_existing += 1
            continue

        created_snaps.append((m_iso, gross_est, net_eq_est, est_margin, 0.0, eq_pct_est, "estimated"))

    if created_snaps:
        with db._DB_LOCK, db.get_conn() as conn:
            for row_s in created_snaps:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO portfolio_snapshots(
                        account_id, date, gross_value, net_equity, margin_used, available_cash, equity_pct, source
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (acct_id, *row_s),
                )

    return {
        "ok": True,
        "account_id": acct_id,
        "created": len(created_snaps),
        "skipped_existing": skipped_existing,
        "earliest_date": created_snaps[-1][0] if created_snaps else None,
        "latest_date": created_snaps[0][0] if created_snaps else None,
        "snapshots_total": len(created_snaps) + len(existing_snaps),
        "prices_cached_symbols": len(hist_prices),
        "message": f"Reconstructed {len(created_snaps)} historical month-end snapshot(s) ({skipped_existing} existing kept).",
    }


def get_ledger(filters: dict[str, Any]) -> dict[str, Any]:
    account_id = filters.get("account_id")
    tx_type = filters.get("type")
    categories_raw = (filters.get("categories") or "").strip()
    symbol = (filters.get("symbol") or "").strip().upper()
    search = (filters.get("search") or "").strip().lower()
    start_date = filters.get("start_date") or ""
    end_date = filters.get("end_date") or ""

    cat_list: list[str] = []
    if categories_raw:
        for item in categories_raw.split(","):
            c = item.strip()
            if c == "Contribution / Deposit":
                c = "Contribution"
            if c:
                cat_list.append(c)

    with db.get_conn() as conn:
        all_accounts, sel_ids = _resolve_account_filter(conn, account_id)
        if not sel_ids:
            return {
                "accounts": all_accounts,
                "hidden_accounts": _hidden_accounts_summary(),
                "categories": LEDGER_CATEGORIES,
                "kpis": {},
                "months": [],
            }

        placeholders = ",".join("?" for _ in sel_ids)
        where = [f"t.account_id IN ({placeholders})"]
        params: list[Any] = list(sel_ids)

        if cat_list:
            c_ph = ",".join("?" for _ in cat_list)
            where.append(f"t.type IN ({c_ph})")
            params.extend(cat_list)
        elif tx_type and tx_type != "all":
            where.append("t.type = ?")
            params.append(tx_type)
        if symbol:
            where.append("UPPER(t.symbol) LIKE ?")
            params.append(f"%{symbol}%")
        if search:
            where.append(
                "(LOWER(t.description) LIKE ? OR LOWER(t.symbol) LIKE ? OR LOWER(t.type) LIKE ? OR CAST(t.amount AS TEXT) LIKE ?)"
            )
            params.extend([f"%{search}%", f"%{search}%", f"%{search}%", f"%{search}%"])
        if start_date:
            where.append("t.date >= ?")
            params.append(start_date)
        if end_date:
            where.append("t.date <= ?")
            params.append(end_date)

        rows = []
        for r in conn.execute(
            f"""
            SELECT t.*, a.name AS account_name, a.institution AS institution
            FROM transactions t
            JOIN accounts a ON a.id = t.account_id
            WHERE {' AND '.join(where)}
            ORDER BY t.date DESC, t.created_at DESC
            """,
            params,
        ).fetchall():
            d = dict(r)
            d["tags"] = _parse_tags(d.get("tags"))
            d["ledger_bucket"] = classify_ledger_bucket(d["type"], float(d["amount"] or 0.0))
            rows.append(d)

    total_inflows = 0.0
    inflows_count = 0
    total_expenses = 0.0
    expenses_count = 0
    capital_deployed = 0.0
    capital_count = 0

    by_month: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        amt = float(r["amount"] or 0.0)
        bucket = r["ledger_bucket"]
        if bucket in ("income", "contribution", "sale"):
            total_inflows += abs(amt)
            inflows_count += 1
        elif bucket == "expense":
            total_expenses -= abs(amt)
            expenses_count += 1
        elif bucket == "capital":
            capital_deployed -= abs(amt)
            capital_count += 1
        mk = r["date"][:7]
        by_month[mk].append(r)

    net_cash_movement = round(total_inflows + total_expenses + capital_deployed, 2)

    months = []
    for mk in sorted(by_month.keys(), reverse=True):
        entries = by_month[mk]
        y, mo = (int(x) for x in mk.split("-"))
        m_label = date(y, mo, 1).strftime("%B %Y")

        m_inflows = 0.0
        m_expenses = 0.0
        m_capital = 0.0
        m_income = 0.0
        m_income_cnt = 0
        m_exp_cnt = 0
        m_cap_cnt = 0
        m_contrib = 0.0
        m_contrib_cnt = 0

        for e in entries:
            amt = float(e["amount"] or 0.0)
            b = e["ledger_bucket"]
            if b == "income":
                m_inflows += abs(amt)
                m_income += abs(amt)
                m_income_cnt += 1
            elif b == "contribution":
                m_inflows += abs(amt)
                m_contrib += abs(amt)
                m_contrib_cnt += 1
            elif b == "sale":
                m_inflows += abs(amt)
            elif b == "expense":
                m_expenses -= abs(amt)
                m_exp_cnt += 1
            elif b == "capital":
                m_capital -= abs(amt)
                m_cap_cnt += 1

        months.append(
            {
                "month_key": mk,
                "month_label": m_label,
                "count": len(entries),
                "inflows": round(m_inflows, 2),
                "expenses": round(m_expenses, 2),
                "capital_deployed": round(m_capital, 2),
                "net_cash_movement": round(m_inflows + m_expenses + m_capital, 2),
                "breakdown": {
                    "income": round(m_income, 2),
                    "income_count": m_income_cnt,
                    "expenses": round(m_expenses, 2),
                    "expenses_count": m_exp_cnt,
                    "capital_activity": round(m_capital, 2),
                    "capital_count": m_cap_cnt,
                    "contributions": round(m_contrib, 2),
                    "contributions_count": m_contrib_cnt,
                },
                "entries": entries,
            }
        )

    return {
        "accounts": all_accounts,
        "hidden_accounts": _hidden_accounts_summary(),
        "categories": LEDGER_CATEGORIES,
        "kpis": {
            "total_inflows": round(total_inflows, 2),
            "inflows_count": inflows_count,
            "total_expenses": round(total_expenses, 2),
            "expenses_count": expenses_count,
            "capital_deployed": round(capital_deployed, 2),
            "capital_count": capital_count,
            "net_cash_movement": net_cash_movement,
            "total_entries": len(rows),
        },
        "months": months,
    }


def get_connections() -> dict[str, Any]:
    settings = db.get_all_settings()
    access_url, sf_managed_by_env = get_effective_access_url()
    schedule_enabled = settings.get("schedule_enabled", "true").lower() == "true"
    weekdays_only = settings.get("schedule_weekdays_only", "true").lower() == "true"
    schedule_times = config.parse_schedule_times(
        json.loads(settings.get("schedule_times", json.dumps(config.DEFAULT_SCHEDULE_TIMES)))
    )
    next_run_utc = (
        config.next_scheduled_run(schedule_times, weekdays_only=weekdays_only)
        if schedule_enabled
        else None
    )

    try:
        available_sf = json.loads(settings.get("simplefin_available_accounts", "[]"))
    except json.JSONDecodeError:
        available_sf = []

    try:
        selected_sf = json.loads(settings.get("simplefin_selected_accounts", "[]"))
    except json.JSONDecodeError:
        selected_sf = []

    try:
        quote_interval = int(settings.get("quote_refresh_interval_min", "15") or "15")
    except ValueError:
        quote_interval = 15
    if quote_interval not in (0, 5, 15, 30, 60):
        quote_interval = 15

    try:
        warn_obj = json.loads(settings.get("simplefin_last_warnings", "{}"))
        if not isinstance(warn_obj, dict):
            warn_obj = {}
    except json.JSONDecodeError:
        warn_obj = {}

    with db.get_conn() as conn:
        accounts = [dict(r) for r in conn.execute("SELECT * FROM accounts ORDER BY name ASC").fetchall()]
        pos_stats = conn.execute(
            """
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN cost_basis IS NOT NULL THEN 1 ELSE 0 END) AS with_basis
            FROM positions WHERE shares > 0
            """
        ).fetchone()
        tx_stats = conn.execute(
            "SELECT COUNT(*) AS total, MIN(date) AS min_date, MAX(date) AS max_date FROM transactions"
        ).fetchone()
        snap_stats = conn.execute("SELECT COUNT(*) AS c FROM portfolio_snapshots").fetchone()
        quotes_row = conn.execute("SELECT COUNT(*) AS c FROM market_quotes").fetchone()
        logs = [
            dict(r)
            for r in conn.execute("SELECT * FROM sync_logs ORDER BY id DESC LIMIT 40").fetchall()
        ]

    from services import market_data  # local import avoids circularity

    return {
        "simplefin": {
            "connected": bool(access_url),
            "managed_by_env": sf_managed_by_env,
            "masked_url": mask_access_url(access_url),
            "available_accounts": available_sf,
            "selected_accounts": selected_sf,
            "targeted_sync_active": len(selected_sf) > 0,
            "relevant_warnings": warn_obj.get("relevant") or [],
            "unrelated_warnings": warn_obj.get("unrelated") or [],
            "warnings_checked_at": warn_obj.get("checked_at"),
            "last_upstream_at": settings.get("simplefin_last_upstream_at"),
        },
        "market_providers": market_data.get_api_providers_status(),
        "accounts": accounts,
        "schedule": {
            "enabled": schedule_enabled,
            "times_et": schedule_times,
            "weekdays_only": weekdays_only,
            "quote_refresh_interval_min": quote_interval,
            "next_run_utc": config.utc_iso(next_run_utc) if next_run_utc else None,
            "next_run_et": (
                next_run_utc.astimezone(config.eastern_tz(next_run_utc)).strftime("%Y-%m-%d %H:%M %Z")
                if next_run_utc
                else None
            ),
            "last_sync_at": settings.get("last_sync_at"),
            "last_market_sync_at": settings.get("last_market_sync_at"),
        },
        "data_health": {
            "positions_total": int(pos_stats["total"] or 0) if pos_stats else 0,
            "positions_with_cost_basis": int(pos_stats["with_basis"] or 0) if pos_stats else 0,
            "transactions_total": int(tx_stats["total"] or 0) if tx_stats else 0,
            "earliest_transaction": tx_stats["min_date"] if tx_stats else None,
            "latest_transaction": tx_stats["max_date"] if tx_stats else None,
            "snapshots_total": int(snap_stats["c"] or 0) if snap_stats else 0,
            "quotes_cached": int(quotes_row["c"] or 0) if quotes_row else 0,
        },
        "logs": logs,
    }


# ---------------------------------------------------------------------------
# Reports Board (Command Board) Analytics & Layout Persistence
# ---------------------------------------------------------------------------

DEFAULT_REPORTS_BOARD_CARDS: list[dict[str, Any]] = [
    {"id": "monthly_dividends", "title": "Monthly Dividends: Cash vs DRIP", "visible": True, "size": "L"},
    {"id": "selected_month", "title": "Selected month", "visible": True, "size": "M"},
    {"id": "dividends_vs_margin", "title": "Dividends vs margin interest", "visible": True, "size": "M"},
    {"id": "coming_up", "title": "Coming up", "visible": True, "size": "M"},
    {"id": "next_12_months", "title": "Next 12 months", "visible": True, "size": "M"},
    {"id": "account_value", "title": "Account value", "visible": True, "size": "L"},
    {"id": "net_equity", "title": "Net equity", "visible": True, "size": "M"},
    {"id": "margin_used", "title": "Margin used (borrowed)", "visible": True, "size": "M"},
    {"id": "holdings", "title": "Holdings", "visible": True, "size": "L"},
    {"id": "total_return_by_holding", "title": "Total return by holding", "visible": True, "size": "M"},
    {"id": "price_ma_1", "title": "Price and moving averages", "visible": True, "size": "L", "symbol": None},
    {"id": "top_payers", "title": "Top payers", "visible": True, "size": "M"},
    {"id": "news", "title": "News", "visible": True, "size": "M"},
    {"id": "volatility_index", "title": "Volatility index", "visible": True, "size": "M"},
    # Hidden by default
    {"id": "net_spread", "title": "Net spread", "visible": False, "size": "S"},
    {"id": "income_estimator", "title": "Income estimator", "visible": False, "size": "M"},
    {"id": "balance_sheet", "title": "Balance sheet", "visible": False, "size": "M"},
    {"id": "options_by_underlying", "title": "Options by underlying", "visible": False, "size": "M"},
    {"id": "price_ma_2", "title": "Price and moving averages 2", "visible": False, "size": "L", "symbol": None},
    {"id": "price_ma_3", "title": "Price and moving averages 3", "visible": False, "size": "L", "symbol": None},
    {"id": "price_ma_4", "title": "Price and moving averages 4", "visible": False, "size": "L", "symbol": None},
]


def _default_reports_layout() -> dict[str, Any]:
    return {
        "cards": [dict(c) for c in DEFAULT_REPORTS_BOARD_CARDS],
        "margin_figures_enabled": True,
    }


def get_reports_layout() -> dict[str, Any]:
    raw = db.get_setting("reports_board_layout")
    if not raw:
        return _default_reports_layout()
    try:
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            return _default_reports_layout()
        default_map = {c["id"]: dict(c) for c in DEFAULT_REPORTS_BOARD_CARDS}
        saved_cards = parsed.get("cards") or []
        seen: set[str] = set()
        merged: list[dict[str, Any]] = []
        for item in saved_cards:
            cid = str(item.get("id") or "")
            if cid in default_map and cid not in seen:
                base = dict(default_map[cid])
                base["visible"] = bool(item.get("visible", base["visible"]))
                sz = str(item.get("size") or base["size"]).upper()
                base["size"] = sz if sz in ("S", "M", "L") else base["size"]
                if cid.startswith("price_ma_"):
                    sym = item.get("symbol")
                    base["symbol"] = str(sym).upper() if sym else None
                merged.append(base)
                seen.add(cid)
        for c in DEFAULT_REPORTS_BOARD_CARDS:
            if c["id"] not in seen:
                merged.append(dict(c))
        return {
            "cards": merged,
            "margin_figures_enabled": bool(parsed.get("margin_figures_enabled", True)),
        }
    except Exception:
        return _default_reports_layout()


def save_reports_layout(payload: dict[str, Any]) -> dict[str, Any]:
    if payload.get("reset"):
        layout = _default_reports_layout()
    else:
        default_map = {c["id"]: dict(c) for c in DEFAULT_REPORTS_BOARD_CARDS}
        raw_cards = payload.get("cards") or []
        seen: set[str] = set()
        cards: list[dict[str, Any]] = []
        for item in raw_cards:
            cid = str(item.get("id") or "")
            if cid in default_map and cid not in seen:
                base = dict(default_map[cid])
                base["visible"] = bool(item.get("visible", base["visible"]))
                sz = str(item.get("size") or base["size"]).upper()
                base["size"] = sz if sz in ("S", "M", "L") else base["size"]
                if cid.startswith("price_ma_"):
                    sym = item.get("symbol")
                    base["symbol"] = str(sym).upper() if sym else None
                cards.append(base)
                seen.add(cid)
        for c in DEFAULT_REPORTS_BOARD_CARDS:
            if c["id"] not in seen:
                cards.append(dict(c))
        layout = {
            "cards": cards,
            "margin_figures_enabled": bool(payload.get("margin_figures_enabled", True)),
        }
    db.set_setting("reports_board_layout", json.dumps(layout))
    return layout


def get_reports_board(account_id: str | None = None, period: str = "1y") -> dict[str, Any]:
    """Compute all datasets for the modular Reports Board."""
    period_key = (period or "1y").lower().strip()
    if period_key not in ("3m", "6m", "1y", "ytd", "all"):
        period_key = "1y"

    today = config.now_eastern().date()
    cur_month_start = today.replace(day=1)
    cur_mk = cur_month_start.strftime("%Y-%m")

    with db.get_conn() as conn:
        accounts, sel_ids = _resolve_account_filter(conn, account_id)
        if not sel_ids:
            return {
                "accounts": accounts,
                "selected_account": account_id or "all",
                "period": period_key,
                "empty": True,
                "layout": get_reports_layout(),
            }

        placeholders = ",".join("?" * len(sel_ids))
        positions = _enriched_positions(conn, sel_ids, include_closed=False)
        tx_rows = conn.execute(
            f"""
            SELECT id, account_id, date, type, symbol, strike, expiration, description,
                   amount, quantity, price, realized_pl, mdiv_amount
            FROM transactions
            WHERE account_id IN ({placeholders})
            ORDER BY date ASC
            """,
            sel_ids,
        ).fetchall()
        snap_rows = conn.execute(
            f"""
            SELECT date,
                   SUM(gross_value) AS gross_value,
                   SUM(net_equity) AS net_equity,
                   SUM(margin_used) AS margin_used,
                   SUM(available_cash) AS available_cash
            FROM portfolio_snapshots
            WHERE account_id IN ({placeholders})
            GROUP BY date
            ORDER BY date ASC
            """,
            sel_ids,
        ).fetchall()
        meta_rows = {
            r["symbol"]: dict(r)
            for r in conn.execute("SELECT * FROM dividend_meta").fetchall()
        }

    # Determine range start date
    if period_key == "3m":
        start_month = _add_months(cur_month_start, -2)
        start_date_str = start_month.isoformat()
    elif period_key == "6m":
        start_month = _add_months(cur_month_start, -5)
        start_date_str = start_month.isoformat()
    elif period_key == "1y":
        start_month = _add_months(cur_month_start, -12)
        start_date_str = start_month.isoformat()
    elif period_key == "ytd":
        start_date_str = date(today.year, 1, 1).isoformat()
        start_month = date(today.year, 1, 1)
    else:  # 'all'
        min_tx_d = tx_rows[0]["date"][:10] if tx_rows else cur_month_start.isoformat()
        min_sn_d = snap_rows[0]["date"][:10] if snap_rows else min_tx_d
        earliest_d = min(min_tx_d, min_sn_d)
        start_date_str = earliest_d
        try:
            start_month = date.fromisoformat(earliest_d[:7] + "-01")
        except Exception:
            start_month = _add_months(cur_month_start, -12)

    latest_tx_date = tx_rows[-1]["date"][:10] if tx_rows else None

    # Build monthly skeleton from start_month through cur_month_start
    month_keys: list[str] = []
    m_cursor = start_month
    while m_cursor <= cur_month_start:
        month_keys.append(m_cursor.strftime("%Y-%m"))
        m_cursor = _add_months(m_cursor, 1)
    if not month_keys:
        month_keys = [cur_mk]

    # DRIP detection: Dividend Reinvestment within +/-3 days of Dividend
    drip_dates_by_sym: dict[str, list[date]] = defaultdict(list)
    for r in tx_rows:
        if r["type"] == "Dividend Reinvestment" and r["symbol"]:
            try:
                drip_dates_by_sym[r["symbol"]].append(date.fromisoformat(r["date"][:10]))
            except Exception:
                pass

    def _is_drip(sym: str, pay_d: date) -> bool:
        for dd in drip_dates_by_sym.get(sym, []):
            if abs((dd - pay_d).days) <= 3:
                return True
        return False

    monthly_cash: dict[str, float] = defaultdict(float)
    monthly_drip: dict[str, float] = defaultdict(float)
    monthly_margin_int: dict[str, float] = defaultdict(float)
    holding_div_by_month: dict[str, dict[str, dict[str, float]]] = defaultdict(
        lambda: defaultdict(lambda: {"cash": 0.0, "drip": 0.0, "total": 0.0})
    )
    holding_div_period: dict[str, float] = defaultdict(float)
    paid_dates_by_sym: dict[str, list[date]] = defaultdict(list)
    prior_month_div_by_sym: dict[str, float] = defaultdict(float)
    cur_month_div_by_sym: dict[str, float] = defaultdict(float)
    prev_mk = _add_months(cur_month_start, -1).strftime("%Y-%m")

    # Options summary in range
    opt_by_sym: dict[str, dict[str, Any]] = defaultdict(
        lambda: {"symbol": "", "realized_pl": 0.0, "closed_count": 0, "open_count": 0}
    )

    for r in tx_rows:
        d_str = r["date"][:10]
        mk = d_str[:7]
        ttype = r["type"]
        sym = (r["symbol"] or "").strip().upper()
        amt = float(r["amount"] or 0.0)

        if ttype in ("Dividend", "Capital Gain Distribution"):
            try:
                pay_d = date.fromisoformat(d_str)
                if sym:
                    paid_dates_by_sym[sym].append(pay_d)
            except Exception:
                pay_d = None
            val = abs(amt)
            if mk == prev_mk and sym:
                prior_month_div_by_sym[sym] += val
            if mk == cur_mk and sym:
                cur_month_div_by_sym[sym] += val

            if d_str >= start_date_str:
                drip_flag = bool(sym and pay_d and _is_drip(sym, pay_d))
                if drip_flag:
                    monthly_drip[mk] += val
                else:
                    monthly_cash[mk] += val
                if sym:
                    holding_div_period[sym] += val
                    entry = holding_div_by_month[mk][sym]
                    if drip_flag:
                        entry["drip"] += val
                    else:
                        entry["cash"] += val
                    entry["total"] += val

        elif ttype == "Margin Interest" and d_str >= start_date_str:
            monthly_margin_int[mk] += abs(amt)

        elif ttype == "Options" and d_str >= start_date_str:
            base_sym = sym.split(" ")[0] if sym else "OTHER"
            o = opt_by_sym[base_sym]
            o["symbol"] = base_sym
            rpl = r["realized_pl"]
            if rpl is not None:
                o["realized_pl"] += float(rpl)
                o["closed_count"] += 1
            else:
                o["open_count"] += 1

    # Projections for current month & next 12 months
    pos_by_sym = {p["symbol"]: p for p in positions}
    horizon_end = _add_months(cur_month_start, 12) - timedelta(days=1)
    proj_mode = _get_projection_mode()

    next12_months: list[dict[str, Any]] = []
    next12_map: dict[str, dict[str, Any]] = {}
    next12_sym_agg: dict[str, dict[str, dict[str, Any]]] = {}
    for i in range(12):
        ms = _add_months(cur_month_start, i)
        mk = ms.strftime("%Y-%m")
        entry = {
            "month": mk,
            "label": ms.strftime("%b %Y"),
            "short_label": ms.strftime("%b '%y"),
            "month_short": ms.strftime("%b"),
            "announced": 0.0,
            "estimated": 0.0,
            "total": 0.0,
            "items": [],
        }
        next12_months.append(entry)
        next12_map[mk] = entry
        next12_sym_agg[mk] = {}

    coming_up_by_sym: dict[str, dict[str, Any]] = {}
    for sym, pos in pos_by_sym.items():
        meta = meta_rows.get(sym, {})
        cadence_lbl = (meta.get("cadence") or "").strip() or "Monthly"
        proj_evs = _project_symbol_events_12m(
            pos,
            meta,
            today,
            horizon_end,
            proj_mode=proj_mode,
            paid_dates=paid_dates_by_sym.get(sym),
        )
        next_ex_str = meta.get("next_ex_date") or ""
        for ev in proj_evs:
            mk = ev["pay_date"][:7]
            amt = float(ev["amount"] or 0.0)
            is_announced = bool(next_ex_str and ev["ex_date"] <= next_ex_str)
            if mk in next12_map:
                if is_announced:
                    next12_map[mk]["announced"] += amt
                else:
                    next12_map[mk]["estimated"] += amt
                agg = next12_sym_agg[mk].setdefault(
                    sym,
                    {
                        "symbol": sym,
                        "pay_days": [],
                        "announced_count": 0,
                        "total_count": 0,
                        "est_income": 0.0,
                        "frequency": cadence_lbl,
                    },
                )
                agg["pay_days"].append(int(ev["pay_date"][8:10]))
                agg["total_count"] += 1
                if is_announced:
                    agg["announced_count"] += 1
                agg["est_income"] += amt
            if mk == cur_mk:
                cu = coming_up_by_sym.setdefault(
                    sym,
                    {
                        "symbol": sym,
                        "pay_days": [],
                        "prior_month": round(prior_month_div_by_sym.get(sym, 0.0), 2),
                        "received_cur": round(cur_month_div_by_sym.get(sym, 0.0), 2),
                        "still_due": 0.0,
                    },
                )
                cu["pay_days"].append(int(ev["pay_date"][8:10]))
                cu["still_due"] += amt

    coming_up_items: list[dict[str, Any]] = []
    for sym, cu in coming_up_by_sym.items():
        still_due = round(cu["still_due"], 2)
        cur_proj = round(cu["received_cur"] + still_due, 2)
        prior_val = cu["prior_month"]
        delta = round(cur_proj - prior_val, 2) if prior_val > 0 else None
        days_sorted = sorted(set(cu["pay_days"]))
        day_lbl = f"{cur_month_start.strftime('%b')} {', '.join(str(d) for d in days_sorted)}" if days_sorted else "—"
        coming_up_items.append({
            "symbol": sym,
            "pay_days_label": day_lbl,
            "prior_month": prior_val,
            "projected": cur_proj,
            "delta": delta,
            "still_due": still_due,
        })
    coming_up_items.sort(key=lambda x: x["still_due"], reverse=True)
    coming_up_total = round(sum(x["still_due"] for x in coming_up_items), 2)

    for nm in next12_months:
        mk = nm["month"]
        m_short = nm["month_short"]
        nm["announced"] = round(nm["announced"], 2)
        nm["estimated"] = round(nm["estimated"], 2)
        nm["total"] = round(nm["announced"] + nm["estimated"], 2)
        agg_items: list[dict[str, Any]] = []
        for sym, agg in next12_sym_agg[mk].items():
            days_sorted = sorted(set(agg["pay_days"]))
            pay_day_str = f"{m_short} {', '.join(str(d) for d in days_sorted)}" if days_sorted else "—"
            ann_cnt = agg["announced_count"]
            tot_cnt = agg["total_count"]
            if ann_cnt == tot_cnt and tot_cnt > 0:
                status_label = "Announced"
                status_kind = "announced"
            elif ann_cnt > 0:
                status_label = f"{ann_cnt} of {tot_cnt} announced"
                status_kind = "partial"
            else:
                status_label = "Estimated"
                status_kind = "estimated"
            agg_items.append({
                "symbol": sym,
                "pay_day": pay_day_str,
                "status_label": status_label,
                "status_kind": status_kind,
                "frequency": agg["frequency"],
                "est_income": round(agg["est_income"], 2),
            })
        agg_items.sort(key=lambda x: (-x["est_income"], x["symbol"]))
        nm["items"] = agg_items

    next12_total = round(sum(nm["total"] for nm in next12_months), 2)
    next12_avg = round(next12_total / 12.0, 2)

    # Estimate remaining margin interest for current month if we have prior month or carry data
    cur_margin_proj = 0.0
    prev_margin = monthly_margin_int.get(prev_mk, 0.0)
    cur_margin_so_far = monthly_margin_int.get(cur_mk, 0.0)
    if prev_margin > cur_margin_so_far:
        cur_margin_proj = round(prev_margin - cur_margin_so_far, 2)

    # Monthly cashflow series
    monthly_cashflow: list[dict[str, Any]] = []
    for mk in month_keys:
        dt_m = date.fromisoformat(mk + "-01")
        cash_v = round(monthly_cash.get(mk, 0.0), 2)
        drip_v = round(monthly_drip.get(mk, 0.0), 2)
        mi_v = round(monthly_margin_int.get(mk, 0.0), 2)
        proj_div_v = round(coming_up_total if mk == cur_mk else 0.0, 2)
        proj_mi_v = round(cur_margin_proj if mk == cur_mk else 0.0, 2)
        tot_div_v = round(cash_v + drip_v, 2)
        monthly_cashflow.append({
            "month": mk,
            "label": dt_m.strftime("%b %y"),
            "full_label": dt_m.strftime("%b %Y"),
            "cash_dividends": cash_v,
            "drip_dividends": drip_v,
            "total_dividends": tot_div_v,
            "projected_dividends": proj_div_v,
            "margin_interest": mi_v,
            "projected_margin_interest": proj_mi_v,
            "net_spread": round(tot_div_v - mi_v, 2),
            "is_current_month": mk == cur_mk,
        })

    # Per-month holding breakdown
    holding_breakdown_out: dict[str, list[dict[str, Any]]] = {}
    for mk in month_keys:
        rows_m = [
            {
                "symbol": sym,
                "cash": round(vals["cash"], 2),
                "drip": round(vals["drip"], 2),
                "total": round(vals["total"], 2),
            }
            for sym, vals in holding_div_by_month.get(mk, {}).items()
            if vals["total"] > 0
        ]
        rows_m.sort(key=lambda x: x["total"], reverse=True)
        holding_breakdown_out[mk] = rows_m

    # Account balances & snapshots
    total_net_equity = round(sum(float(a["net_equity"] or 0.0) for a in accounts if a["id"] in sel_ids), 2)
    total_margin_used = round(sum(float(a["margin_used"] or 0.0) for a in accounts if a["id"] in sel_ids), 2)
    total_cash = round(sum(float(a["available_cash"] or 0.0) for a in accounts if a["id"] in sel_ids), 2)

    all_snaps = [
        {
            "date": r["date"][:10],
            "gross_value": round(float(r["gross_value"] or 0.0), 2),
            "net_equity": round(float(r["net_equity"] or 0.0), 2),
            "margin_used": round(float(r["margin_used"] or 0.0), 2),
        }
        for r in snap_rows
    ]
    range_snaps = [s for s in all_snaps if s["date"] >= start_date_str]
    if not range_snaps and all_snaps:
        range_snaps = all_snaps[-30:]

    # Month-end snapshots for Account value bar chart
    month_end_snaps: dict[str, dict[str, Any]] = {}
    for s in all_snaps:
        mk = s["date"][:7]
        month_end_snaps[mk] = s
    account_value_monthly = []
    for mk in sorted(month_end_snaps.keys()):
        s = month_end_snaps[mk]
        dt_m = date.fromisoformat(mk + "-01")
        account_value_monthly.append({
            "month": mk,
            "label": dt_m.strftime("%b %y"),
            "date": s["date"],
            "net_equity": s["net_equity"],
            "margin_used": s["margin_used"],
            "gross_value": s["gross_value"],
        })

    # Signals KPIs
    total_div_range = round(sum(m["total_dividends"] for m in monthly_cashflow), 2)
    total_mi_range = round(sum(m["margin_interest"] for m in monthly_cashflow), 2)
    net_spread_range = round(total_div_range - total_mi_range, 2)
    coverage_mult = round(total_div_range / total_mi_range, 2) if total_mi_range > 0 else None

    # Paid per day: last full month (or current month if only 1 month)
    last_full_dt = _add_months(cur_month_start, -1)
    last_full_mk = last_full_dt.strftime("%Y-%m")
    last_full_days = (cur_month_start - last_full_dt).days
    last_full_div = round(monthly_cash.get(last_full_mk, 0.0) + monthly_drip.get(last_full_mk, 0.0), 2)
    paid_per_day = round(last_full_div / last_full_days, 2) if last_full_days > 0 else 0.0

    # Best full month in range
    full_months = [m for m in monthly_cashflow if not m["is_current_month"]] or monthly_cashflow
    best_m = max(full_months, key=lambda m: m["total_dividends"]) if full_months else None

    # Top 3 holdings share in range
    sorted_payers = sorted(holding_div_period.items(), key=lambda x: x[1], reverse=True)
    top3_sum = sum(v for _, v in sorted_payers[:3])
    top3_pct = round((top3_sum / total_div_range * 100.0) if total_div_range > 0 else 0.0)
    top3_names = [sym for sym, _ in sorted_payers[:3]]

    # Cur month received so far
    cur_received_so_far = round(monthly_cash.get(cur_mk, 0.0) + monthly_drip.get(cur_mk, 0.0), 2)
    cur_projected_total = round(cur_received_so_far + coming_up_total, 2)

    # Net value growth in range
    begin_eq = range_snaps[0]["net_equity"] if range_snaps else total_net_equity
    end_eq = total_net_equity if total_net_equity > 0 or not range_snaps else range_snaps[-1]["net_equity"]
    net_growth = round(end_eq - begin_eq, 2)

    # Holdings list sorted by market value desc
    total_mv = sum(float(p["market_value"] or 0.0) for p in positions)
    holdings_out = []
    for p in sorted(positions, key=lambda x: float(x["market_value"] or 0.0), reverse=True):
        mv = round(float(p["market_value"] or 0.0), 2)
        sym = p["symbol"]
        holdings_out.append({
            "symbol": sym,
            "name": p.get("name") or sym,
            "shares": round(float(p["shares"] or 0.0), 4),
            "avg_cost": round(float(p["avg_cost"] or 0.0), 2) if p.get("avg_cost") else None,
            "price": round(float(p["price"] or 0.0), 2),
            "market_value": mv,
            "weight_pct": round((mv / total_mv * 100.0) if total_mv > 0 else 0.0, 2),
            "period_dividends": round(holding_div_period.get(sym, 0.0), 2),
        })

    # Total return by holding (true return = price P/L + dividends + realized P/L)
    tr_items: list[dict[str, Any]] = []
    tr_sum = 0.0
    pg_sum = 0.0
    div_sum = 0.0
    winners_count = 0
    drags_count = 0
    covered_count = 0
    for p in positions:
        tr_val = p.get("total_return")
        pg_val = p.get("total_gain")
        dv_val = float(p.get("dividends_received") or 0.0)
        rg_val = float(p.get("realized_gain") or 0.0)
        cb_val = p.get("cost_basis")
        if tr_val is not None:
            tr_f = float(tr_val)
            tr_sum += tr_f
            covered_count += 1
            if tr_f > 0:
                winners_count += 1
            elif tr_f < 0:
                drags_count += 1
        if pg_val is not None:
            pg_sum += float(pg_val)
        div_sum += dv_val
        tr_items.append({
            "symbol": p["symbol"],
            "name": p.get("name") or p["symbol"],
            "market_value": round(float(p.get("market_value") or 0.0), 2),
            "cost_basis": round(float(cb_val), 2) if cb_val is not None else None,
            "price_gain": round(float(pg_val), 2) if pg_val is not None else None,
            "dividends_received": round(dv_val, 2),
            "realized_gain": round(rg_val, 2),
            "total_return": round(float(tr_val), 2) if tr_val is not None else None,
            "total_return_pct": round(float(p["total_return_pct"]), 2) if p.get("total_return_pct") is not None else None,
            "capital_recovered_pct": round(float(p["capital_recovered_pct"]), 2) if p.get("capital_recovered_pct") is not None else None,
            "status": p.get("true_return_status"),
        })
    tr_items.sort(
        key=lambda x: (
            x["total_return"] is not None,
            x["total_return"] if x["total_return"] is not None else -1e18,
            x["dividends_received"],
        ),
        reverse=True,
    )

    top_payers_out = [
        {"symbol": sym, "total_dividends": round(val, 2)}
        for sym, val in sorted_payers[:8]
        if val > 0
    ]

    # Options summary
    opt_list = sorted(opt_by_sym.values(), key=lambda x: abs(x["realized_pl"]), reverse=True)
    opt_realized = round(sum(o["realized_pl"] for o in opt_list), 2)
    opt_closed = sum(o["closed_count"] for o in opt_list)
    opt_open = sum(o["open_count"] for o in opt_list)

    selected_acct_name = (
        f"All Accounts ({len(sel_ids)})"
        if not account_id or account_id == "all"
        else next((a["name"] for a in accounts if a["id"] == account_id), account_id)
    )

    return {
        "empty": False,
        "accounts": accounts,
        "selected_account": account_id or "all",
        "period": period_key,
        "scope_meta": {
            "account_label": selected_acct_name,
            "since_date": start_date_str,
            "latest_tx_date": latest_tx_date,
            "latest_snapshot_date": all_snaps[-1]["date"] if all_snaps else today.isoformat(),
            "positions_count": len(holdings_out),
        },
        "signals": {
            "paid_per_day": paid_per_day,
            "paid_per_day_sub": f"{last_full_dt.strftime('%B')} dividends of ${last_full_div:,.2f} over {last_full_days} days",
            "best_month": best_m["total_dividends"] if best_m else 0.0,
            "best_month_sub": f"{best_m['label']}, the highest full month in this range" if best_m else "No full months in range",
            "interest_covered": coverage_mult,
            "interest_covered_sub": (
                f"Dividends are {coverage_mult:.2f}× margin interest in this range"
                if coverage_mult is not None
                else "No margin interest recorded in this range"
            ),
            "top_three_pct": top3_pct,
            "top_three_names": top3_names,
            "cur_month_name": cur_month_start.strftime("%B"),
            "cur_projected_total": cur_projected_total,
            "cur_received_so_far": cur_received_so_far,
            "cur_still_expected_count": len(coming_up_items),
            "net_value_growth": net_growth,
            "growth_begin_date": range_snaps[0]["date"] if range_snaps else start_date_str,
            "growth_end_date": today.isoformat(),
        },
        "monthly_cashflow": monthly_cashflow,
        "monthly_holding_dividends": holding_breakdown_out,
        "coming_up": {
            "month_label": cur_month_start.strftime("%b %Y"),
            "prior_month_short": _add_months(cur_month_start, -1).strftime("%b"),
            "cur_month_short": cur_month_start.strftime("%b"),
            "total_still_due": coming_up_total,
            "holdings_count": len(coming_up_items),
            "items": coming_up_items,
        },
        "next_12_months": {
            "total_12m": next12_total,
            "monthly_avg": next12_avg,
            "months": next12_months,
        },
        "account_value": {
            "daily_snapshots": all_snaps,
            "monthly_bars": account_value_monthly,
            "current_net_equity": total_net_equity,
            "current_margin_used": total_margin_used,
        },
        "holdings": holdings_out,
        "total_return_by_holding": {
            "summary": {
                "total_return_sum": round(tr_sum, 2),
                "price_gain_sum": round(pg_sum, 2),
                "dividends_sum": round(div_sum, 2),
                "winners_count": winners_count,
                "drags_count": drags_count,
                "covered_count": covered_count,
            },
            "items": tr_items,
        },
        "top_payers": top_payers_out,
        "net_spread": {
            "spread": net_spread_range,
            "multiplier": coverage_mult,
            "dividends": total_div_range,
            "margin_interest": total_mi_range,
        },
        "balance_sheet": {
            "net_equity": total_net_equity,
            "margin_used": total_margin_used,
            "cash": total_cash,
            "accounts_count": len(sel_ids),
        },
        "options_summary": {
            "realized_pl": opt_realized,
            "closed_count": opt_closed,
            "open_count": opt_open,
            "by_underlying": opt_list,
        },
        "layout": get_reports_layout(),
    }


def get_reports_price_series(symbol: str, account_id: str | None = None) -> dict[str, Any]:
    """Return daily price history, 50/100/200-day SMAs, 52W range, and user buy/paid markers for a holding."""
    sym = (symbol or "").strip().upper()
    if not sym:
        return {"symbol": "", "empty": True}

    from services import market_data  # local import avoids circularity

    hist = market_data.fetch_yahoo_daily_history(sym, "2y")
    with db.get_conn() as conn:
        _, sel_ids = _resolve_account_filter(conn, account_id)
        avg_cost = None
        buy_events: list[dict[str, Any]] = []
        paid_events: list[dict[str, Any]] = []
        if sel_ids:
            ph = ",".join("?" * len(sel_ids))
            pos_row = conn.execute(
                f"""
                SELECT SUM(shares) AS shares, SUM(cost_basis) AS cost_basis, AVG(avg_cost) AS avg_cost
                FROM positions
                WHERE account_id IN ({ph}) AND symbol = ? AND shares > 0
                """,
                [*sel_ids, sym],
            ).fetchone()
            if pos_row:
                sh = float(pos_row["shares"] or 0.0)
                cb = float(pos_row["cost_basis"] or 0.0)
                if sh > 0 and cb > 0:
                    avg_cost = round(cb / sh, 2)
                elif pos_row["avg_cost"]:
                    avg_cost = round(float(pos_row["avg_cost"]), 2)

            tx_rows = conn.execute(
                f"""
                SELECT date, type, amount, quantity, price
                FROM transactions
                WHERE account_id IN ({ph}) AND symbol = ?
                  AND type IN ('Stock Purchase', 'Dividend', 'Capital Gain Distribution')
                ORDER BY date ASC
                """,
                [*sel_ids, sym],
            ).fetchall()
            for t in tx_rows:
                d_str = t["date"][:10]
                if t["type"] == "Stock Purchase":
                    buy_events.append({
                        "date": d_str,
                        "type": t["type"],
                        "shares": round(float(t["quantity"] or 0.0), 4),
                        "price": round(float(t["price"] or 0.0), 2) if t["price"] else None,
                    })
                else:
                    paid_events.append({
                        "date": d_str,
                        "amount": round(abs(float(t["amount"] or 0.0)), 2),
                    })

    return {
        "empty": False,
        "symbol": sym,
        "avg_cost": avg_cost,
        "buy_events": buy_events,
        "paid_events": paid_events,
        **hist,
    }
