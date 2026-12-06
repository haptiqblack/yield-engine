"""CSV importer for Robinhood Activity, Positions/Cost Basis, and generic transaction CSVs."""

from __future__ import annotations

import csv
import io
import re
import sqlite3
import uuid
from collections import Counter, defaultdict
from datetime import datetime
from typing import Any

import config
import db
from services.parser import (
    compute_fingerprint,
    normalize_symbol,
    parse_float,
    resolve_symbol_from_asset_text,
)

_OPTION_DESC_RE = re.compile(
    r"\b(\d{1,2}/\d{1,2}/\d{2,4})\s+(?:Call|Put)\s+\$?([\d,]+(?:\.\d+)?)",
    re.IGNORECASE,
)
_RDPD_RE = re.compile(r"(R/D\s+[\d-]+\s+P/D\s+[\d-]+)", re.IGNORECASE)


def _parse_date(raw: str | None) -> str | None:
    if not raw:
        return None
    s = str(raw).strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%Y/%m/%d", "%b %d, %Y", "%B %d, %Y"):
        try:
            return datetime.strptime(s[:10] if fmt == "%Y-%m-%d" and len(s) >= 10 else s, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def _parse_rh_qty(raw: str | None) -> tuple[float | None, bool]:
    """Parse Robinhood quantity strings, handling trailing 'S' surrender/expiration markers."""
    if not raw:
        return (None, False)
    s = str(raw).strip()
    if not s:
        return (None, False)
    is_surrender = s.upper().endswith("S")
    cleaned = s[:-1].strip() if is_surrender else s
    return (parse_float(cleaned), is_surrender)


def _normalize_header(h: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", h.strip().lower()).strip("_")


def _detect_format(headers: list[str], mode: str) -> str:
    if mode in ("robinhood", "positions", "transactions"):
        return mode
    norm = {_normalize_header(h) for h in headers}
    if "trans_code" in norm and ("activity_date" in norm or "instrument" in norm):
        return "robinhood"
    has_sym_col = "symbol" in norm or "holding" in norm or "ticker" in norm
    has_basis_col = any(
        k in norm
        for k in (
            "cost_basis",
            "total_cost",
            "avg_cost",
            "average_cost",
            "cost_per_share",
            "average_cost_basis",
        )
    )
    has_p2p_positions_cols = "value" in norm and ("total_gain" in norm or "total_gain_$" in norm or "shares_units_contracts" in norm)
    if has_sym_col and (has_basis_col or has_p2p_positions_cols) and "trans_code" not in norm and "date" not in norm:
        return "positions"
    return "transactions"


def _map_rh_trans_code(code: str, desc: str, amt: float) -> str:
    c = code.strip().upper()
    dl = desc.lower()
    if c in ("BUY", "BOT"):
        return "Dividend Reinvestment" if ("reinvest" in dl or "drip" in dl) else "Stock Purchase"
    if c in ("SELL", "SLD"):
        return "Stock Sale"
    if c in ("CDIV", "MDIV", "DIV", "RDIV"):
        if "reinvest" in dl:
            return "Dividend Reinvestment"
        return "Dividend"
    if c in ("SCAP", "CGD", "LTG", "STG"):
        return "Capital Gain Distribution"
    if c in ("DRIP",):
        return "Dividend Reinvestment"
    if c in ("MINT",):
        return "Margin Interest"
    if c in ("ACH", "RTP", "XFER", "WIRE", "CDEP", "XENT_CC", "DCF", "ITRF"):
        return "Contribution" if amt >= 0 else "Withdrawal"
    if c in ("ACATI", "ACATS", "REC"):
        if abs(amt) < 0.005:
            return "Transfer"
        return "Contribution" if amt > 0 else "Withdrawal"
    if c in ("INT", "SLIP", "GDBP", "GMPC"):
        return "Interest" if amt >= 0 else "Fee"
    if c in ("DTAX", "TAX", "WHLD", "BWH"):
        return "Tax"
    if c in ("DEBIT", "POS", "DC"):
        return "Debit Card"
    if c in ("GOLD", "AFEE", "FEE", "DFEE", "REG", "ADR"):
        return "Fee"
    if c in ("SPL", "SPR"):
        return "Split"
    if c in ("BTO", "BTC", "STO", "STC", "OEXP", "OASGN"):
        return "Options"
    if "capital gain" in dl or "cap gains" in dl:
        return "Capital Gain Distribution"
    if "dividend" in dl:
        return "Dividend" if amt >= 0 else "Dividend Reinvestment"
    if "margin" in dl and "interest" in dl:
        return "Margin Interest"
    if "tax" in dl or "withholding" in dl or "witholding" in dl:
        return "Tax"
    if "debit card" in dl:
        return "Debit Card"
    if "deposit" in dl or "transfer from" in dl or "transfer of $" in dl or "cash back" in dl:
        return "Contribution" if amt >= 0 else "Withdrawal"
    if "withdrawal" in dl or "transfer to" in dl:
        return "Withdrawal"
    return "Contribution" if amt >= 0 else "Fee"


def _map_generic_type(raw_type: str, desc: str, amt: float) -> str:
    t = (raw_type or "").strip().lower()
    if "reinvest" in t or "drip" in t:
        return "Dividend Reinvestment"
    if "capital gain" in t:
        return "Capital Gain Distribution"
    if "dividend" in t or t in ("cdiv", "mdiv"):
        return "Dividend"
    if "margin" in t:
        return "Margin Interest"
    if "option" in t:
        return "Options"
    if "purchase" in t or t == "buy":
        return "Stock Purchase"
    if "sale" in t or t == "sell":
        return "Stock Sale"
    if "contrib" in t or "deposit" in t:
        return "Contribution"
    if "withdraw" in t:
        return "Withdrawal"
    if "transfer" in t:
        return "Transfer"
    if "debit" in t:
        return "Debit Card"
    if "tax" in t:
        return "Tax"
    if "interest" in t or "lending" in t:
        return "Interest"
    if "split" in t:
        return "Split"
    if "fee" in t:
        return "Fee"
    if t == "other":
        return "Other"
    return _map_rh_trans_code("", desc, amt)


def _coalesce_robinhood_rows(
    raw_rows: list[dict[str, str]],
    get_col: Any,
    known_name_map: dict[str, str],
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Normalize Robinhood CSV rows and coalesce split Buy/Sell lots and CDIV+MDIV pairs."""
    parsed_items: list[dict[str, Any]] = []
    stats = {
        "raw_rows": 0,
        "coalesced_dividend_groups": 0,
        "mdiv_rows_merged": 0,
        "coalesced_trade_groups": 0,
        "trade_rows_merged": 0,
    }

    for idx, raw_row in enumerate(raw_rows):
        date_str = _parse_date(get_col(raw_row, "activity_date", "process_date", "settle_date"))
        if not date_str:
            continue
        stats["raw_rows"] += 1
        settlement_date = _parse_date(get_col(raw_row, "settle_date", "settlement_date"))
        instrument = get_col(raw_row, "instrument", "symbol")
        desc = get_col(raw_row, "description")
        code = get_col(raw_row, "trans_code", "type").strip().upper()
        qty, is_surrender = _parse_rh_qty(get_col(raw_row, "quantity", "qty", "units"))
        price = parse_float(get_col(raw_row, "price"))
        amt = parse_float(get_col(raw_row, "amount"), 0.0) or 0.0

        tx_type = _map_rh_trans_code(code, desc, amt)
        sym = normalize_symbol(instrument, desc) if instrument else resolve_symbol_from_asset_text(desc, known_name_map)
        clean_desc = " ".join(desc.split()) or f"{code} {sym}".strip()
        strike = None
        expiration = None
        if m_opt := _OPTION_DESC_RE.search(clean_desc):
            expiration = _parse_date(m_opt.group(1))
            strike = parse_float(m_opt.group(2))

        if tx_type in ("Stock Purchase", "Dividend Reinvestment", "Withdrawal", "Margin Interest", "Fee", "Tax", "Debit Card"):
            amt = -abs(amt)
        elif tx_type in ("Dividend", "Capital Gain Distribution", "Contribution", "Stock Sale", "Interest"):
            amt = abs(amt)
        elif tx_type in ("Split",):
            amt = 0.0
            if qty is not None and is_surrender:
                qty = -abs(qty)
        elif tx_type == "Transfer" and abs(amt) < 0.005:
            amt = 0.0

        parsed_items.append(
            {
                "_idx": idx,
                "date": date_str,
                "settlement_date": settlement_date,
                "code": code,
                "type": tx_type,
                "symbol": sym,
                "strike": strike,
                "expiration": expiration,
                "description": clean_desc,
                "amount": amt,
                "quantity": qty,
                "price": price,
                "fee": 0.0,
                "realized_pl": None,
                "mdiv_amount": abs(amt) if code == "MDIV" else 0.0,
                "is_drip": tx_type == "Dividend Reinvestment",
            }
        )

    div_buckets: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    trade_buckets: dict[tuple[Any, ...], list[dict[str, Any]]] = defaultdict(list)
    passthrough: list[dict[str, Any]] = []

    for item in parsed_items:
        code = item["code"]
        if code in ("CDIV", "MDIV") and item["type"] == "Dividend" and item["symbol"]:
            div_buckets[(item["date"], item["symbol"])].append(item)
        elif code in ("BUY", "BOT", "SELL", "SLD") and item["symbol"]:
            side = "BUY" if code in ("BUY", "BOT") else "SELL"
            px_key = round(float(item["price"]), 4) if item["price"] is not None else None
            trade_buckets[(item["date"], item["symbol"], side, px_key, item["is_drip"])].append(item)
        else:
            passthrough.append(item)

    merged: list[dict[str, Any]] = list(passthrough)

    for (d_str, sym), grp in div_buckets.items():
        if len(grp) == 1:
            merged.append(grp[0])
            continue
        stats["coalesced_dividend_groups"] += 1
        stats["mdiv_rows_merged"] += sum(1 for x in grp if x["code"] == "MDIV")
        grp_sorted = sorted(grp, key=lambda x: x["_idx"])
        total_amt = round(sum(abs(float(x["amount"] or 0.0)) for x in grp_sorted), 4)
        cdiv_amt = round(sum(abs(float(x["amount"] or 0.0)) for x in grp_sorted if x["code"] == "CDIV"), 4)
        mdiv_amt = round(sum(abs(float(x["amount"] or 0.0)) for x in grp_sorted if x["code"] == "MDIV"), 4)
        first = grp_sorted[0]
        rd_match = _RDPD_RE.search(first["description"])
        rd_suffix = f" ({rd_match.group(1)})" if rd_match else ""
        if cdiv_amt > 0 and mdiv_amt > 0:
            comb_desc = f"Cash + Manufactured Div ({sym}): CDIV ${cdiv_amt:.2f} + MDIV ${mdiv_amt:.2f}{rd_suffix}"
        else:
            comb_desc = first["description"]
        merged.append(
            {
                "_idx": first["_idx"],
                "date": d_str,
                "settlement_date": first["settlement_date"],
                "code": "CDIV+MDIV",
                "type": "Dividend",
                "symbol": sym,
                "strike": None,
                "expiration": None,
                "description": comb_desc,
                "amount": total_amt,
                "quantity": None,
                "price": None,
                "fee": 0.0,
                "realized_pl": None,
                "mdiv_amount": mdiv_amt,
            }
        )

    for key, grp in trade_buckets.items():
        if len(grp) == 1:
            merged.append(grp[0])
            continue
        stats["coalesced_trade_groups"] += 1
        stats["trade_rows_merged"] += len(grp)
        grp_sorted = sorted(grp, key=lambda x: x["_idx"])
        first = grp_sorted[0]
        sum_qty = round(sum(float(x["quantity"] or 0.0) for x in grp_sorted), 6)
        sum_amt = round(sum(float(x["amount"] or 0.0) for x in grp_sorted), 4)
        merged.append(
            {
                "_idx": first["_idx"],
                "date": first["date"],
                "settlement_date": first["settlement_date"],
                "code": first["code"],
                "type": first["type"],
                "symbol": first["symbol"],
                "strike": first["strike"],
                "expiration": first["expiration"],
                "description": first["description"],
                "amount": sum_amt,
                "quantity": sum_qty if sum_qty > 0 else first["quantity"],
                "price": first["price"],
                "fee": 0.0,
                "realized_pl": None,
                "mdiv_amount": 0.0,
            }
        )

    merged.sort(key=lambda x: x["_idx"])
    return merged, stats


def _find_cross_source_duplicate(
    conn: Any,
    account_id: str,
    date_str: str,
    settlement_date: str | None,
    tx_type: str,
    symbol: str,
    amount: float,
    quantity: float | None,
    exclude_ids: set[str] | None = None,
) -> sqlite3.Row | None:
    """Detect equivalent transactions already synced from Sure/SimpleFIN vs Robinhood CSV."""
    settle_cmp = settlement_date or date_str
    # Large ACH transfers can clear up to 4-5 business days (~7 calendar days) after initiation
    max_gap = 7 if (not symbol and tx_type in ("Contribution", "Withdrawal") and abs(amount) >= 1000.0) else 4
    rows = conn.execute(
        """
        SELECT id, source, symbol, date, quantity, price, strike, expiration,
               MIN(ABS(julianday(date) - julianday(?)), ABS(julianday(date) - julianday(?))) AS day_gap
        FROM transactions
        WHERE account_id = ?
          AND COALESCE(source, '') != 'csv_import'
          AND type = ?
          AND ABS(amount - ?) <= 0.05
          AND (ABS(julianday(date) - julianday(?)) <= ? OR ABS(julianday(date) - julianday(?)) <= 3)
        ORDER BY day_gap ASC, created_at ASC
        """,
        (date_str, settle_cmp, account_id, tx_type, amount, date_str, max_gap, settle_cmp),
    ).fetchall()
    for r in rows:
        if exclude_ids and r["id"] in exclude_ids:
            continue
        db_sym = (r["symbol"] or "").strip().upper()
        if symbol and db_sym and db_sym != symbol:
            continue
        if quantity is not None and r["quantity"] is not None:
            tol = max(0.005, abs(float(quantity)) * 0.002)
            if abs(float(r["quantity"]) - float(quantity)) > tol:
                continue
        return r
    return None


def recompute_cost_basis_from_transactions(
    account_id: str,
    force: bool = False,
) -> dict[str, Any]:
    """Compute FIFO realized gains and backfill missing cost basis from transaction history."""
    with db._DB_LOCK, db.get_conn() as conn:
        tx_rows = conn.execute(
            """
            SELECT date, type, symbol, amount, quantity, price, fee
            FROM transactions
            WHERE account_id = ? AND symbol IS NOT NULL AND symbol != ''
            ORDER BY date ASC, created_at ASC, id ASC
            """,
            (account_id,),
        ).fetchall()

        lots: dict[str, list[list[float]]] = defaultdict(list)  # sym -> [[qty, unit_cost], ...]
        realized: dict[str, float] = defaultdict(float)

        for tx in tx_rows:
            sym = normalize_symbol(tx["symbol"])
            if not sym:
                continue
            ttype = tx["type"]
            qty = parse_float(tx["quantity"])
            amt = float(tx["amount"] or 0.0)
            price = parse_float(tx["price"])
            fee = float(tx["fee"] or 0.0)

            if ttype in ("Stock Purchase", "Dividend Reinvestment"):
                if qty is None or qty <= 0:
                    if price and price > 0 and abs(amt) > 0:
                        qty = abs(amt) / price
                    else:
                        continue
                total_cost = abs(amt) + abs(fee)
                if total_cost <= 0 and price and price > 0:
                    total_cost = qty * price
                unit_cost = total_cost / qty if qty > 0 else 0.0
                lots[sym].append([qty, unit_cost])

            elif ttype == "Stock Sale":
                if qty is None or qty <= 0:
                    if price and price > 0 and abs(amt) > 0:
                        qty = abs(amt) / price
                    else:
                        continue
                proceeds = abs(amt) - abs(fee)
                sale_unit = proceeds / qty if qty > 0 else 0.0
                remaining = qty
                sym_lots = lots[sym]
                while remaining > 1e-8 and sym_lots:
                    lot = sym_lots[0]
                    take = min(remaining, lot[0])
                    realized[sym] += take * (sale_unit - lot[1])
                    lot[0] -= take
                    remaining -= take
                    if lot[0] <= 1e-8:
                        sym_lots.pop(0)

            elif ttype == "Split" and qty and qty > 0:
                total_existing = sum(l[0] for l in lots[sym])
                if total_existing > 0:
                    new_total = total_existing + qty
                    factor = new_total / total_existing
                    for l in lots[sym]:
                        l[0] *= factor
                        l[1] /= factor

        pos_rows = conn.execute(
            "SELECT id, symbol, shares, cost_basis, cost_basis_source FROM positions WHERE account_id = ?",
            (account_id,),
        ).fetchall()

        matched = 0
        skipped_partial = 0
        updated_realized = 0
        protected_broker_basis = 0
        now_iso = config.utc_iso()

        for p in pos_rows:
            sym = p["symbol"]
            live_shares = float(p["shares"] or 0.0)
            sym_lots = lots.get(sym, [])
            replayed_shares = sum(l[0] for l in sym_lots)
            replayed_basis = sum(l[0] * l[1] for l in sym_lots)
            rel_gain = round(realized.get(sym, 0.0), 4)

            if rel_gain != 0:
                conn.execute(
                    "UPDATE positions SET realized_gain = ? WHERE id = ?",
                    (rel_gain, p["id"]),
                )
                updated_realized += 1

            # Never overwrite broker-reported SimpleFIN basis, CSV positions, or manual overrides unless forced
            if not force and p["cost_basis"] is not None and p["cost_basis_source"] in ("manual", "csv_positions", "simplefin"):
                protected_broker_basis += 1
                continue

            if live_shares <= 0:
                continue

            tolerance = max(0.05, live_shares * 0.03)
            if abs(replayed_shares - live_shares) <= tolerance or (force and replayed_shares > 0):
                scale = (live_shares / replayed_shares) if (replayed_shares > 0 and abs(replayed_shares - live_shares) <= tolerance) else 1.0
                final_basis = round(replayed_basis * scale, 4)
                avg_cost = round(final_basis / live_shares, 6) if live_shares > 0 else None
                conn.execute(
                    """
                    UPDATE positions
                    SET cost_basis = ?, avg_cost = ?, cost_basis_source = 'csv_fifo', updated_at = ?
                    WHERE id = ?
                    """,
                    (final_basis, avg_cost, now_iso, p["id"]),
                )
                matched += 1
            elif replayed_shares > 0:
                skipped_partial += 1

    return {
        "matched_positions": matched,
        "partial_history_positions": skipped_partial,
        "realized_updated": updated_realized,
        "protected_broker_basis": protected_broker_basis,
    }


def import_csv_text(
    csv_text: str,
    account_id: str | None = None,
    filename: str = "upload.csv",
    mode: str = "auto",
    recompute_basis: bool = True,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Import Robinhood Activity, Positions/Cost Basis, or Generic Transactions CSV."""
    if not csv_text or not csv_text.strip():
        raise ValueError("CSV content is empty.")

    cleaned_text = csv_text.lstrip("\ufeff")
    reader = csv.DictReader(io.StringIO(cleaned_text))
    if not reader.fieldnames:
        raise ValueError("Could not read CSV column headers.")

    headers = list(reader.fieldnames)
    detected_format = _detect_format(headers, mode)
    header_map = {_normalize_header(h): h for h in headers}

    def get_col(row: dict[str, str], *candidates: str) -> str:
        for c in candidates:
            orig = header_map.get(c)
            if orig is not None and row.get(orig) is not None:
                return str(row[orig]).strip()
        return ""

    raw_rows = list(reader)
    now_iso = config.utc_iso()

    with db._DB_LOCK, db.get_conn() as conn:
        if not account_id:
            row_a = conn.execute("SELECT id FROM accounts WHERE is_active = 1 LIMIT 1").fetchone()
            if not row_a:
                raise ValueError("No active account found.")
            account_id = str(row_a["id"])

        pos_name_rows = conn.execute(
            "SELECT symbol, name FROM positions WHERE account_id = ?", (account_id,)
        ).fetchall()
        known_name_map = {
            r["name"].strip().upper(): r["symbol"] for r in pos_name_rows if r["name"]
        }
        quote_name_rows = conn.execute(
            "SELECT symbol, name FROM market_quotes WHERE name IS NOT NULL AND name != ''"
        ).fetchall()
        for qr in quote_name_rows:
            qname = str(qr["name"]).strip().upper()
            if qname and qname not in known_name_map:
                known_name_map[qname] = str(qr["symbol"]).strip().upper()

        rows_processed = 0
        inserted = 0
        skipped_dups = 0
        enriched_existing = 0
        positions_updated = 0
        occ_counter: Counter[str] = Counter()
        matched_db_ids: set[str] = set()
        sample_new_rows: list[dict[str, Any]] = []
        coalesce_stats: dict[str, int] = {}
        min_date: str | None = None
        max_date: str | None = None

        if detected_format == "positions":
            for raw_row in raw_rows:
                raw_sym = get_col(raw_row, "symbol", "ticker", "holding", "instrument")
                if not raw_sym or raw_sym.lower() in ("portfolio total", "total"):
                    continue
                rows_processed += 1
                name_val = get_col(raw_row, "name", "description", "security_name")
                sym = resolve_symbol_from_asset_text(raw_sym, known_name_map) or normalize_symbol(raw_sym, name_val)
                if not sym:
                    continue

                shares = parse_float(
                    get_col(raw_row, "shares", "quantity", "shares_contracts", "shares_units_contracts", "qty")
                )
                price = parse_float(get_col(raw_row, "price", "last_price", "current_price"))
                market_value = parse_float(get_col(raw_row, "value", "market_value"))
                total_gain = parse_float(get_col(raw_row, "total_gain", "total_gain_$", "unrealized_gain"))
                cost_basis = parse_float(
                    get_col(raw_row, "cost_basis", "total_cost", "total_cost_basis", "basis")
                )
                avg_cost = parse_float(
                    get_col(raw_row, "avg_cost", "average_cost", "cost_per_share", "average_cost_basis")
                )
                realized_gain = parse_float(get_col(raw_row, "realized_gain", "realized"))

                existing = conn.execute(
                    "SELECT id, shares, price, market_value FROM positions WHERE account_id = ? AND symbol = ?",
                    (account_id, sym),
                ).fetchone()

                eff_shares = shares if (shares is not None and shares > 0) else (float(existing["shares"]) if existing else 0.0)
                eff_mv = market_value if (market_value is not None and market_value > 0) else (
                    float(existing["market_value"]) if existing else (eff_shares * (price or 0.0))
                )
                if (cost_basis is None or cost_basis <= 0) and avg_cost and avg_cost > 0 and eff_shares > 0:
                    cost_basis = round(avg_cost * eff_shares, 4)
                if (cost_basis is None or cost_basis <= 0) and total_gain is not None and eff_mv > 0:
                    cost_basis = round(eff_mv - total_gain, 4)
                if (avg_cost is None or avg_cost <= 0) and cost_basis and cost_basis > 0 and eff_shares > 0:
                    avg_cost = round(cost_basis / eff_shares, 6)

                if not dry_run:
                    if existing:
                        updates = ["cost_basis = COALESCE(?, cost_basis)", "avg_cost = COALESCE(?, avg_cost)", "cost_basis_source = 'csv_positions'", "updated_at = ?"]
                        params: list[Any] = [cost_basis, avg_cost, now_iso]
                        if realized_gain is not None:
                            updates.append("realized_gain = ?")
                            params.append(realized_gain)
                        params.append(existing["id"])
                        conn.execute(f"UPDATE positions SET {', '.join(updates)} WHERE id = ?", params)
                    elif eff_shares > 0:
                        eff_price = price or 0.0
                        conn.execute(
                            """
                            INSERT INTO positions(
                                account_id, symbol, name, shares, price, market_value,
                                cost_basis, avg_cost, cost_basis_source, realized_gain, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'csv_positions', ?, ?)
                            """,
                            (
                                account_id,
                                sym,
                                name_val or sym,
                                eff_shares,
                                eff_price,
                                round(eff_shares * eff_price, 4),
                                cost_basis,
                                avg_cost,
                                realized_gain or 0.0,
                                now_iso,
                            ),
                        )
                if existing or eff_shares > 0:
                    positions_updated += 1

        else:
            normalized_records: list[dict[str, Any]] = []
            if detected_format == "robinhood":
                normalized_records, coalesce_stats = _coalesce_robinhood_rows(
                    raw_rows, get_col, known_name_map
                )
                rows_processed = coalesce_stats["raw_rows"]
            else:
                for raw_row in raw_rows:
                    date_str = _parse_date(get_col(raw_row, "date", "activity_date", "trade_date"))
                    if not date_str:
                        continue
                    settlement_date = _parse_date(get_col(raw_row, "settle_date", "settlement_date"))
                    rows_processed += 1
                    raw_type = get_col(raw_row, "type", "trans_code", "action", "category")
                    raw_sym = get_col(raw_row, "symbol", "instrument", "ticker")
                    desc = get_col(raw_row, "description", "notes", "name")
                    amt = parse_float(get_col(raw_row, "amount", "net_amount", "cash_impact"), 0.0) or 0.0
                    qty = parse_float(get_col(raw_row, "qty", "quantity", "shares", "units"))
                    price = parse_float(get_col(raw_row, "price"))
                    fee = parse_float(get_col(raw_row, "fee", "fees"), 0.0) or 0.0
                    realized_pl = parse_float(get_col(raw_row, "p_l", "realized_pl", "pl"))
                    strike = parse_float(get_col(raw_row, "strike"))
                    expiration = _parse_date(get_col(raw_row, "exp", "expiration"))
                    tx_type = _map_generic_type(raw_type, desc, amt)
                    sym = normalize_symbol(raw_sym, desc) if raw_sym else resolve_symbol_from_asset_text(desc, known_name_map)
                    clean_desc = " ".join(desc.split()) or f"{tx_type} {sym}".strip()
                    if tx_type in ("Stock Purchase", "Dividend Reinvestment", "Withdrawal", "Margin Interest", "Fee", "Tax", "Debit Card"):
                        amt = -abs(amt)
                    elif tx_type in ("Dividend", "Capital Gain Distribution", "Contribution", "Stock Sale", "Interest"):
                        amt = abs(amt)
                    elif tx_type == "Split":
                        amt = 0.0
                    normalized_records.append(
                        {
                            "date": date_str,
                            "settlement_date": settlement_date,
                            "type": tx_type,
                            "symbol": sym,
                            "strike": strike,
                            "expiration": expiration,
                            "description": clean_desc,
                            "amount": amt,
                            "quantity": qty,
                            "price": price,
                            "fee": fee,
                            "realized_pl": realized_pl,
                            "mdiv_amount": 0.0,
                        }
                    )

            for rec in normalized_records:
                date_str = rec["date"]
                min_date = date_str if min_date is None else min(min_date, date_str)
                max_date = date_str if max_date is None else max(max_date, date_str)
                tx_type = rec["type"]
                sym = rec["symbol"]
                amt = float(rec["amount"] or 0.0)
                qty = rec["quantity"]
                price = rec["price"]
                fee = float(rec["fee"] or 0.0)
                strike = rec["strike"]
                expiration = rec["expiration"]
                settlement_date = rec["settlement_date"]
                realized_pl = rec["realized_pl"]
                mdiv_amt = float(rec.get("mdiv_amount") or 0.0)
                clean_desc = rec["description"]

                base_fp = compute_fingerprint(
                    account_id, date_str, tx_type, sym, amt, qty, clean_desc, occurrence=0
                )
                occ = occ_counter[base_fp]
                occ_counter[base_fp] += 1
                fp = compute_fingerprint(
                    account_id, date_str, tx_type, sym, amt, qty, clean_desc, occurrence=occ
                )

                existing_fp = conn.execute(
                    "SELECT id FROM transactions WHERE fingerprint = ?", (fp,)
                ).fetchone()
                if existing_fp:
                    matched_db_ids.add(existing_fp["id"])
                    if not dry_run and mdiv_amt > 0:
                        conn.execute(
                            "UPDATE transactions SET mdiv_amount = ? WHERE id = ? AND COALESCE(mdiv_amount, 0) = 0",
                            (round(mdiv_amt, 4), existing_fp["id"]),
                        )
                    skipped_dups += 1
                    continue

                dup = _find_cross_source_duplicate(
                    conn, account_id, date_str, settlement_date, tx_type, sym, amt, qty,
                    exclude_ids=matched_db_ids,
                )
                if dup:
                    matched_db_ids.add(dup["id"])
                    enriched_existing += 1
                    if not dry_run:
                        conn.execute(
                            """
                            UPDATE transactions
                            SET quantity = COALESCE(quantity, ?),
                                price = COALESCE(price, ?),
                                strike = COALESCE(strike, ?),
                                expiration = COALESCE(expiration, ?),
                                settlement_date = COALESCE(settlement_date, ?),
                                mdiv_amount = CASE WHEN ? > 0 THEN ? ELSE COALESCE(mdiv_amount, 0) END
                            WHERE id = ?
                            """,
                            (qty, price, strike, expiration, settlement_date, round(mdiv_amt, 4), round(mdiv_amt, 4), dup["id"]),
                        )
                    skipped_dups += 1
                    continue

                if len(sample_new_rows) < 15:
                    sample_new_rows.append(
                        {
                            "date": date_str,
                            "type": tx_type,
                            "symbol": sym,
                            "amount": round(amt, 2),
                            "quantity": qty,
                            "description": clean_desc[:90],
                        }
                    )

                if not dry_run:
                    conn.execute(
                        """
                        INSERT INTO transactions(
                            id, external_id, fingerprint, account_id, date, type, symbol,
                            strike, expiration, description, amount, quantity, price, fee,
                            settlement_date, realized_pl, mdiv_amount, source, is_manual, created_at
                        ) VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'csv_import', 0, ?)
                        """,
                        (
                            str(uuid.uuid4()),
                            fp,
                            account_id,
                            date_str,
                            tx_type,
                            sym,
                            strike,
                            expiration,
                            clean_desc,
                            round(amt, 4),
                            qty,
                            price,
                            fee,
                            settlement_date,
                            realized_pl,
                            round(mdiv_amt, 4),
                            now_iso,
                        ),
                    )
                inserted += 1

    if dry_run:
        msg = (
            f"Dry run ({detected_format}): {rows_processed} raw row(s) -> "
            f"{inserted} would insert, {skipped_dups} duplicate(s) skipped ({enriched_existing} matched existing)"
        )
        return {
            "ok": True,
            "dry_run": True,
            "format": detected_format,
            "filename": filename,
            "rows_processed": rows_processed,
            "normalized_rows": len(normalized_records) if detected_format != "positions" else rows_processed,
            "inserted": inserted,
            "skipped_duplicates": skipped_dups,
            "enriched_existing": enriched_existing,
            "positions_updated": positions_updated,
            "coalesce": coalesce_stats,
            "date_range": {"min": min_date, "max": max_date},
            "sample_new_rows": sample_new_rows,
            "message": msg,
        }

    fifo_stats: dict[str, Any] = {}
    if detected_format != "positions" and recompute_basis and inserted > 0:
        fifo_stats = recompute_cost_basis_from_transactions(account_id, force=False)

    msg = (
        f"Imported {filename} ({detected_format}): "
        + (
            f"{positions_updated} positions updated"
            if detected_format == "positions"
            else f"{inserted} transactions added, {skipped_dups} duplicates skipped"
        )
    )
    db.log_sync_event(
        "csv_import",
        "success",
        msg,
        {
            "filename": filename,
            "format": detected_format,
            "rows_processed": rows_processed,
            "inserted": inserted,
            "skipped_duplicates": skipped_dups,
            "enriched_existing": enriched_existing,
            "positions_updated": positions_updated,
            "coalesce": coalesce_stats,
            "fifo": fifo_stats,
        },
    )
    return {
        "ok": True,
        "dry_run": False,
        "format": detected_format,
        "filename": filename,
        "rows_processed": rows_processed,
        "inserted": inserted,
        "skipped_duplicates": skipped_dups,
        "enriched_existing": enriched_existing,
        "positions_updated": positions_updated,
        "coalesce": coalesce_stats,
        "fifo": fifo_stats,
        "message": msg,
    }
