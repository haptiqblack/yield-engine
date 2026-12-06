"""Symbol normalization and transaction parsing helpers."""

from __future__ import annotations

import hashlib
import re
from typing import Any

SYMBOL_ALIASES: dict[str, str] = {
    "CRYPTO:BLOX": "BLOX",
    "SPCXBUSD": "SPCX",
    "MSFTBUSD": "MSFT",
}

# Populated dynamically from synced brokerage positions and market quotes via known_name_map.
ASSET_NAME_TO_SYMBOL: dict[str, str] = {}

_TRADE_RE = re.compile(
    r"(?P<verb>buy|sell)\s+(?P<qty>[\d,]+(?:\.\d+)?)\s+shares?\s+of\s+(?P<asset>.+?)\s+for\s+\$(?P<price>[\d,]+(?:\.\d+)?)\s*(?:each|total)?",
    re.IGNORECASE,
)
_DRIP_RE = re.compile(
    r"dividend\s+reinvestment\s+purchase\s+of\s+(?P<qty>[\d,]+(?:\.\d+)?)\s+shares?\s+of\s+(?P<asset>.+?)\s+for\s+\$(?P<amount>[\d,]+(?:\.\d+)?)",
    re.IGNORECASE,
)
_CASH_DIV_RE = re.compile(
    r"cash\s+dividend\s+of\s+\$(?P<amount>[\d,]+(?:\.\d+)?)\s+from\s+(?P<asset>[A-Za-z0-9.:_-]+)",
    re.IGNORECASE,
)
_AMOUNT_RE = re.compile(r"\$([\d,]+(?:\.\d+)?)")
_PREFIX_STRIP_RE = re.compile(
    r"^(?:Buy Shares of(?:\s+.*?)?\s+for Each|Dividend Reinvestment|Dividend|Invesco|Robinhood)\s*-\s*",
    re.IGNORECASE,
)


def parse_float(val: Any, default: float | None = None) -> float | None:
    """Safely parse numeric strings with $, commas, or parentheses."""
    if val is None or val == "":
        return default
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).strip()
    if not s or s in ("-", "--", "N/A", "null", "None"):
        return default
    neg = False
    if s.startswith("(") and s.endswith(")"):
        neg = True
        s = s[1:-1]
    s = s.replace("$", "").replace(",", "").replace("%", "").strip()
    try:
        num = float(s)
        return -num if neg else num
    except ValueError:
        return default


def normalize_symbol(raw_symbol: str | None, name: str = "") -> str:
    """Normalize aggregator ticker aliases to canonical market ticker symbols."""
    if not raw_symbol:
        return ""
    sym = str(raw_symbol).strip().upper()
    if sym in SYMBOL_ALIASES:
        return SYMBOL_ALIASES[sym]
    if sym.startswith("CRYPTO:"):
        sym = sym.split(":", 1)[1].strip()
    if sym.endswith("BUSD") and len(sym) > 4:
        base = sym[:-4]
        if base.isalpha():
            return base
    return sym


def resolve_symbol_from_asset_text(
    asset_text: str,
    known_name_map: dict[str, str] | None = None,
) -> str:
    """Resolve an asset string (ticker or full fund name) to a canonical symbol."""
    cleaned = " ".join(str(asset_text or "").strip().split())
    if not cleaned:
        return ""
    upper = cleaned.upper()
    if upper in SYMBOL_ALIASES:
        return SYMBOL_ALIASES[upper]

    # Exact short ticker check (e.g., QQQI, VOO, BRK.B)
    if re.fullmatch(r"[A-Z]{1,6}(?:[.:-][A-Z]{1,5})?", upper) and " " not in upper:
        return normalize_symbol(upper)

    if upper in ASSET_NAME_TO_SYMBOL:
        return ASSET_NAME_TO_SYMBOL[upper]

    if known_name_map:
        if upper in known_name_map:
            return known_name_map[upper]
        for k, sym in known_name_map.items():
            if len(k) >= 6 and (k in upper or upper in k):
                return sym

    for k, sym in ASSET_NAME_TO_SYMBOL.items():
        if k in upper or upper in k:
            return sym

    return ""


def clean_description(raw_desc: str) -> str:
    """Remove redundant aggregator payee prefix for clean UI display."""
    text = " ".join(str(raw_desc or "").strip().split())
    cleaned = _PREFIX_STRIP_RE.sub("", text).strip()
    if cleaned and cleaned[0].islower():
        cleaned = cleaned[0].upper() + cleaned[1:]
    return cleaned or text


def compute_fingerprint(
    account_id: str,
    date_str: str,
    tx_type: str,
    symbol: str,
    amount: float,
    quantity: float | None,
    description: str,
    occurrence: int = 0,
) -> str:
    """Deterministic SHA-256 fingerprint for idempotent deduplication."""
    norm_desc = re.sub(r"\s+", " ", (description or "").strip().lower())[:64]
    qty_s = f"{round(quantity, 6)}" if quantity is not None else ""
    payload = (
        f"{account_id}|{date_str}|{tx_type}|{symbol or ''}|"
        f"{round(amount, 2):.2f}|{qty_s}|{norm_desc}|{occurrence}"
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def parse_transaction_record(
    raw_tx: dict[str, Any],
    account_id: str,
    source: str = "sure",
    known_name_map: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Parse a raw Sure or SimpleFIN transaction into canonical schema fields."""
    raw_name = str(raw_tx.get("name") or raw_tx.get("description") or "").strip()
    desc = clean_description(raw_name)
    lower = raw_name.lower()

    date_str = str(raw_tx.get("date") or "")[:10]
    raw_amt = parse_float(raw_tx.get("amount"), 0.0) or 0.0
    classification = str(raw_tx.get("classification") or "").lower()
    category = str(raw_tx.get("category") or "").lower()

    tx_type = "Other"
    symbol = ""
    qty: float | None = None
    price: float | None = None
    strike: float | None = None
    expiration: str | None = None
    signed_amount = raw_amt

    # 1. Check DRIP first (contains both "dividend" and "purchase")
    m_drip = _DRIP_RE.search(raw_name)
    if m_drip:
        tx_type = "Dividend Reinvestment"
        qty = parse_float(m_drip.group("qty"))
        asset = m_drip.group("asset").strip()
        symbol = resolve_symbol_from_asset_text(asset, known_name_map)
        amt = parse_float(m_drip.group("amount"), abs(raw_amt)) or abs(raw_amt)
        signed_amount = -abs(amt)
        if qty and qty > 0:
            price = round(abs(amt) / qty, 6)

    # 2. Check explicit buy/sell trades BEFORE dividend keywords (avoids SCHD payee trap!)
    elif m_trade := _TRADE_RE.search(raw_name):
        verb = m_trade.group("verb").lower()
        qty = parse_float(m_trade.group("qty"))
        price = parse_float(m_trade.group("price"))
        asset = m_trade.group("asset").strip()
        symbol = resolve_symbol_from_asset_text(asset, known_name_map)
        amt = abs(raw_amt) if raw_amt != 0 else ((qty or 0.0) * (price or 0.0))
        if verb == "buy":
            tx_type = "Stock Purchase"
            signed_amount = -abs(amt)
        else:
            tx_type = "Stock Sale"
            signed_amount = abs(amt)

    # 3. Cash dividend
    elif m_div := _CASH_DIV_RE.search(raw_name):
        tx_type = "Dividend"
        symbol = resolve_symbol_from_asset_text(m_div.group("asset"), known_name_map)
        amt = parse_float(m_div.group("amount"), abs(raw_amt)) or abs(raw_amt)
        signed_amount = abs(amt)

    # 4. Margin interest
    elif "margin used" in lower or "margin interest" in lower or category == "margin interest":
        tx_type = "Margin Interest"
        signed_amount = -abs(raw_amt)

    # 5. Withdrawals / outbound transfers
    elif (
        "transfer to " in lower
        or "withdrawal" in lower
        or "withdraw " in lower
    ):
        tx_type = "Withdrawal"
        signed_amount = -abs(raw_amt)

    # 6. Contributions / ACH deposits / inbound transfers / CC cashback transfers
    elif (
        "ach deposit" in lower
        or "transfer of $" in lower
        or "into robinhood brokerage" in lower
        or "cashback rewards" in lower
        or "cc rewards" in category
        or "deposit" in lower
    ):
        tx_type = "Contribution"
        signed_amount = abs(raw_amt)

    # 7. Interest / stock lending
    elif "stock lending" in lower or "interest" in lower:
        tx_type = "Interest"
        signed_amount = abs(raw_amt)

    # 8. Fees
    elif "gold fee" in lower or "fee" in lower:
        tx_type = "Fee"
        signed_amount = -abs(raw_amt)

    # 9. Fallback classification
    else:
        if classification == "income" or raw_amt > 0:
            if "dividend" in category or "dividend" in lower:
                tx_type = "Dividend"
            else:
                tx_type = "Contribution"
            signed_amount = abs(raw_amt)
        else:
            tx_type = "Withdrawal" if raw_tx.get("is_transfer") else "Fee"
            signed_amount = -abs(raw_amt)

    return {
        "external_id": str(raw_tx.get("id") or ""),
        "account_id": account_id,
        "date": date_str,
        "type": tx_type,
        "symbol": symbol,
        "strike": strike,
        "expiration": expiration,
        "description": desc,
        "amount": round(signed_amount, 4),
        "quantity": qty,
        "price": price,
        "fee": 0.0,
        "source": source,
    }
