"""SQLite persistence layer, schema initialization, and Sure seed bootstrap."""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

import config
from services.parser import (
    compute_fingerprint,
    normalize_symbol,
    parse_float,
    parse_transaction_record,
)

_DB_LOCK = threading.RLock()


@contextmanager
def get_conn() -> Iterator[sqlite3.Connection]:
    """Open a thread-safe WAL SQLite connection with foreign keys enabled."""
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(config.DB_PATH), timeout=20.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    conn.execute("PRAGMA busy_timeout=15000;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    """Create schema tables and default settings if they do not exist."""
    with _DB_LOCK, get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT
            );

            CREATE TABLE IF NOT EXISTS accounts (
                id TEXT PRIMARY KEY,
                external_id TEXT,
                name TEXT NOT NULL,
                institution TEXT DEFAULT 'Brokerage',
                account_mask TEXT DEFAULT '',
                net_equity REAL DEFAULT 0,
                gross_value REAL DEFAULT 0,
                margin_used REAL DEFAULT 0,
                available_cash REAL DEFAULT 0,
                is_active INTEGER DEFAULT 1,
                is_margin INTEGER DEFAULT 1,
                source TEXT DEFAULT 'manual',
                last_synced_at TEXT
            );

            CREATE TABLE IF NOT EXISTS positions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id TEXT NOT NULL,
                symbol TEXT NOT NULL,
                name TEXT,
                shares REAL NOT NULL DEFAULT 0,
                price REAL NOT NULL DEFAULT 0,
                market_value REAL NOT NULL DEFAULT 0,
                cost_basis REAL,
                avg_cost REAL,
                cost_basis_source TEXT,
                realized_gain REAL DEFAULT 0,
                drip_mode TEXT DEFAULT 'auto',
                sleeve TEXT,
                tax_tag TEXT,
                updated_at TEXT,
                UNIQUE(account_id, symbol),
                FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS transactions (
                id TEXT PRIMARY KEY,
                external_id TEXT,
                fingerprint TEXT UNIQUE,
                account_id TEXT NOT NULL,
                date TEXT NOT NULL,
                type TEXT NOT NULL,
                symbol TEXT DEFAULT '',
                strike REAL,
                expiration TEXT,
                description TEXT NOT NULL,
                amount REAL NOT NULL,
                quantity REAL,
                price REAL,
                fee REAL DEFAULT 0,
                tags TEXT DEFAULT '[]',
                settlement_date TEXT,
                realized_pl REAL,
                mdiv_amount REAL DEFAULT 0,
                source TEXT DEFAULT 'manual',
                is_manual INTEGER DEFAULT 0,
                created_at TEXT,
                FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_tx_acct_date ON transactions(account_id, date DESC);
            CREATE INDEX IF NOT EXISTS idx_tx_type ON transactions(type);
            CREATE INDEX IF NOT EXISTS idx_tx_symbol ON transactions(symbol);

            CREATE TABLE IF NOT EXISTS market_quotes (
                symbol TEXT PRIMARY KEY,
                name TEXT,
                price REAL,
                prev_close REAL,
                day_change REAL,
                day_change_pct REAL,
                currency TEXT DEFAULT 'USD',
                updated_at TEXT
            );

            CREATE TABLE IF NOT EXISTS market_dividends (
                symbol TEXT NOT NULL,
                ex_date TEXT NOT NULL,
                amount REAL NOT NULL,
                PRIMARY KEY(symbol, ex_date)
            );

            CREATE TABLE IF NOT EXISTS dividend_meta (
                symbol TEXT PRIMARY KEY,
                cadence TEXT,
                periods_per_year REAL,
                annual_div_per_share REAL,
                ttm_capped_dps REAL DEFAULT 0,
                recent_avg_dps REAL DEFAULT 0,
                last_div_per_share REAL,
                last_ex_date TEXT,
                next_ex_date TEXT,
                next_pay_date TEXT,
                forward_yield REAL,
                updated_at TEXT
            );

            CREATE TABLE IF NOT EXISTS portfolio_snapshots (
                account_id TEXT NOT NULL,
                date TEXT NOT NULL,
                gross_value REAL NOT NULL DEFAULT 0,
                net_equity REAL NOT NULL DEFAULT 0,
                margin_used REAL NOT NULL DEFAULT 0,
                available_cash REAL NOT NULL DEFAULT 0,
                equity_pct REAL NOT NULL DEFAULT 100,
                source TEXT DEFAULT 'sync',
                PRIMARY KEY(account_id, date),
                FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS historical_prices (
                symbol TEXT NOT NULL,
                month_key TEXT NOT NULL,
                close_price REAL NOT NULL,
                updated_at TEXT,
                PRIMARY KEY(symbol, month_key)
            );

            CREATE TABLE IF NOT EXISTS sync_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                kind TEXT NOT NULL,
                status TEXT NOT NULL,
                message TEXT NOT NULL,
                details TEXT,
                duration_ms INTEGER DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS auth_users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                display_name TEXT DEFAULT '',
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'readonly',
                avatar_data TEXT DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS auth_sessions (
                token_hash TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                user_id INTEGER,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                user_agent TEXT DEFAULT ''
            );

            CREATE INDEX IF NOT EXISTS idx_auth_sessions_exp ON auth_sessions(expires_at);

            CREATE TABLE IF NOT EXISTS watchlist_metrics (
                symbol TEXT PRIMARY KEY,
                name TEXT,
                price REAL,
                prev_close REAL,
                day_change REAL,
                day_change_pct REAL,
                week52_high REAL,
                week52_low REAL,
                pct_from_high REAL,
                forward_yield REAL,
                sparkline_json TEXT DEFAULT '[]',
                updated_at TEXT
            );
            """
        )

        defaults = {
            "schedule_enabled": "true",
            "schedule_times": json.dumps(config.DEFAULT_SCHEDULE_TIMES),
            "schedule_weekdays_only": "true",
            "quote_refresh_interval_min": "15",
            "privacy_mode_default": "false",
            "simplefin_selected_accounts": json.dumps([]),
            "margin_rate_annual": "",
            "tax_rate_ordinary": "24",
            "tax_rate_qualified": "15",
            "tax_rate_roc": "0",
            "tax_rate_treasury": "24",
            "dividend_projection_mode": "latest",
            "portfolio_name": "",
            "auth_enabled": "false",
            "auth_username": "",
            "auth_password_hash": "",
            "backup_auto_enabled": "true",
            "backup_retain_count": "14",
            "backup_last_at": "",
        }
        for k, v in defaults.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)", (k, v)
            )

        # Idempotent schema migrations for existing SQLite databases
        pos_cols = {r["name"] for r in conn.execute("PRAGMA table_info(positions)").fetchall()}
        if "drip_mode" not in pos_cols:
            conn.execute("ALTER TABLE positions ADD COLUMN drip_mode TEXT DEFAULT 'auto'")
        if "sleeve" not in pos_cols:
            conn.execute("ALTER TABLE positions ADD COLUMN sleeve TEXT")
        if "tax_tag" not in pos_cols:
            conn.execute("ALTER TABLE positions ADD COLUMN tax_tag TEXT")

        tx_cols = {r["name"] for r in conn.execute("PRAGMA table_info(transactions)").fetchall()}
        if "tags" not in tx_cols:
            conn.execute("ALTER TABLE transactions ADD COLUMN tags TEXT DEFAULT '[]'")
        if "settlement_date" not in tx_cols:
            conn.execute("ALTER TABLE transactions ADD COLUMN settlement_date TEXT")
        if "realized_pl" not in tx_cols:
            conn.execute("ALTER TABLE transactions ADD COLUMN realized_pl REAL")
        if "mdiv_amount" not in tx_cols:
            conn.execute("ALTER TABLE transactions ADD COLUMN mdiv_amount REAL DEFAULT 0")

        snap_cols = {r["name"] for r in conn.execute("PRAGMA table_info(portfolio_snapshots)").fetchall()}
        if "source" not in snap_cols:
            conn.execute("ALTER TABLE portfolio_snapshots ADD COLUMN source TEXT DEFAULT 'sync'")

        dm_cols = {r["name"] for r in conn.execute("PRAGMA table_info(dividend_meta)").fetchall()}
        if "ttm_capped_dps" not in dm_cols:
            conn.execute("ALTER TABLE dividend_meta ADD COLUMN ttm_capped_dps REAL DEFAULT 0")
        if "recent_avg_dps" not in dm_cols:
            conn.execute("ALTER TABLE dividend_meta ADD COLUMN recent_avg_dps REAL DEFAULT 0")

        sess_cols = {r["name"] for r in conn.execute("PRAGMA table_info(auth_sessions)").fetchall()}
        if "user_id" not in sess_cols:
            conn.execute("ALTER TABLE auth_sessions ADD COLUMN user_id INTEGER")

    config.restrict_file_permissions(config.DB_PATH, 0o600)
    for suffix in ("-wal", "-shm"):
        config.restrict_file_permissions(Path(f"{config.DB_PATH}{suffix}"), 0o600)


def get_setting(key: str, default: str | None = None) -> str | None:
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else default


def set_setting(key: str, value: str | None) -> None:
    with _DB_LOCK, get_conn() as conn:
        if value is None:
            conn.execute("DELETE FROM settings WHERE key = ?", (key,))
        else:
            conn.execute(
                "INSERT INTO settings(key, value) VALUES(?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (key, value),
            )


def get_all_settings() -> dict[str, str]:
    with get_conn() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        return {r["key"]: r["value"] for r in rows}


def log_sync_event(
    kind: str,
    status: str,
    message: str,
    details: dict[str, Any] | str | None = None,
    duration_ms: int = 0,
) -> None:
    detail_str = json.dumps(details) if isinstance(details, dict) else details
    with _DB_LOCK, get_conn() as conn:
        conn.execute(
            "INSERT INTO sync_logs(timestamp, kind, status, message, details, duration_ms) "
            "VALUES(?, ?, ?, ?, ?, ?)",
            (config.utc_iso(), kind, status, message, detail_str, duration_ms),
        )


def _deduplicate_seed_holdings(raw_holdings: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate multi-day Sure holding rows and normalize ticker aliases."""
    best_by_symbol: dict[str, dict[str, Any]] = {}
    for h in raw_holdings:
        raw_ticker = str(h.get("ticker") or "").strip()
        raw_name = str(h.get("name") or raw_ticker).strip()
        sym = normalize_symbol(raw_ticker, raw_name)
        if not sym:
            continue
        date_str = str(h.get("date") or "")
        qty = parse_float(h.get("quantity"), 0.0) or 0.0
        price = parse_float(h.get("price"), 0.0) or 0.0
        amount = parse_float(h.get("amount"), qty * price) or 0.0
        # Prefer latest date; on tie prefer longer descriptive name over bare ticker
        existing = best_by_symbol.get(sym)
        is_descriptive = raw_name.upper() != sym and len(raw_name) > len(sym) + 1
        score = (date_str, 1 if is_descriptive else 0, len(raw_name))
        if existing is None or score > existing["_score"]:
            best_name = raw_name if is_descriptive else (existing["name"] if existing else raw_name)
            best_by_symbol[sym] = {
                "symbol": sym,
                "name": best_name,
                "shares": qty,
                "price": price,
                "market_value": amount,
                "avg_cost": parse_float(h.get("average_cost")),
                "date": date_str,
                "_score": score,
            }
        elif existing is not None and date_str == existing["date"] and is_descriptive:
            existing["name"] = raw_name

    cleaned = []
    for item in best_by_symbol.values():
        item.pop("_score", None)
        cleaned.append(item)
    return cleaned


def seed_from_sure_if_empty(seed_path: Path | None = None) -> bool:
    """Seed SQLite from Sure snapshot once when database has no accounts yet."""
    init_db()
    path = seed_path or config.SEED_PATH
    with _DB_LOCK, get_conn() as conn:
        count_row = conn.execute("SELECT COUNT(*) AS c FROM accounts").fetchone()
        if count_row and count_row["c"] > 0:
            return False
        if not path.exists():
            return False

        raw = json.loads(path.read_text(encoding="utf-8"))
        acct = raw.get("account") or {}
        account_id = str(acct.get("id") or config.DEFAULT_ACCOUNT_ID)
        acct_name = str(acct.get("name") or "Primary Brokerage Account")
        net_equity = parse_float(acct.get("balance"), 0.0) or 0.0
        captured_at = str(raw.get("captured_at") or config.utc_iso())

        holdings = _deduplicate_seed_holdings(raw.get("holdings") or [])
        gross_value = round(sum(h["market_value"] for h in holdings), 2)
        margin_used = round(max(0.0, gross_value - net_equity), 2)
        available_cash = round(max(0.0, net_equity - gross_value), 2)
        equity_pct = round((net_equity / gross_value * 100.0) if gross_value > 0 else 100.0, 2)

        conn.execute(
            """
            INSERT INTO accounts(
                id, external_id, name, institution, account_mask,
                net_equity, gross_value, margin_used, available_cash,
                is_active, is_margin, source, last_synced_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'seed', ?)
            """,
            (
                account_id,
                account_id,
                acct_name,
                str(acct.get("institution") or "Brokerage"),
                str(acct.get("account_mask") or ""),
                net_equity,
                gross_value,
                margin_used,
                available_cash,
                captured_at,
            ),
        )

        known_name_map: dict[str, str] = {}
        for h in holdings:
            if h["name"]:
                known_name_map[h["name"].upper()] = h["symbol"]
            cost_basis = (h["avg_cost"] * h["shares"]) if h["avg_cost"] else None
            conn.execute(
                """
                INSERT INTO positions(
                    account_id, symbol, name, shares, price, market_value,
                    cost_basis, avg_cost, cost_basis_source, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    account_id,
                    h["symbol"],
                    h["name"],
                    h["shares"],
                    h["price"],
                    h["market_value"],
                    cost_basis,
                    h["avg_cost"],
                    "sure" if cost_basis is not None else None,
                    captured_at,
                ),
            )

        occ_counter: Counter[str] = Counter()
        tx_inserted = 0
        for raw_tx in raw.get("transactions") or []:
            parsed = parse_transaction_record(
                raw_tx, account_id=account_id, source="seed", known_name_map=known_name_map
            )
            base_fp = compute_fingerprint(
                account_id,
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
                account_id,
                parsed["date"],
                parsed["type"],
                parsed["symbol"],
                parsed["amount"],
                parsed["quantity"],
                parsed["description"],
                occurrence=occ,
            )
            tx_id = str(raw_tx.get("id") or uuid.uuid4())
            conn.execute(
                """
                INSERT OR IGNORE INTO transactions(
                    id, external_id, fingerprint, account_id, date, type, symbol,
                    strike, expiration, description, amount, quantity, price, fee,
                    source, is_manual, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                """,
                (
                    tx_id,
                    parsed["external_id"],
                    fp,
                    account_id,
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
                    "seed",
                    captured_at,
                ),
            )
            tx_inserted += 1

        snap_date = str(raw.get("as_of_date") or config.now_eastern().date().isoformat())
        conn.execute(
            """
            INSERT OR REPLACE INTO portfolio_snapshots(
                account_id, date, gross_value, net_equity, margin_used, available_cash, equity_pct
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (account_id, snap_date, gross_value, net_equity, margin_used, available_cash, equity_pct),
        )

        conn.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES('last_sync_at', ?)",
            (captured_at,),
        )
        conn.execute(
            "INSERT INTO sync_logs(timestamp, kind, status, message, details, duration_ms) "
            "VALUES (?, 'seed', 'success', ?, ?, 0)",
            (
                config.utc_iso(),
                f"Seeded {len(holdings)} positions and {tx_inserted} transactions from Sure snapshot",
                json.dumps({"gross_value": gross_value, "net_equity": net_equity, "margin_used": margin_used}),
            ),
        )
    return True
