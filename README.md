<p align="left">
  <img src="static/icons/icon-192.png" alt="Yield Engine" width="64" height="64" />
</p>

# Yield Engine

**Yield Engine** is a self-hosted, local-first, zero-dependency Python (3.12+/3.13) + SQLite portfolio analytics dashboard built for margin-backed income investing, cash-flow velocity, distribution tracking, and full ledger reconciliation.

## Key Highlights

- **Zero External Python Dependencies:** Runs entirely on the Python standard library and SQLite—no Node build step or third-party pip packages required.
- **Modern Dark-Mode UI:** Clean bento-style metric cards, interactive charts, Privacy Mode dollar masking, and an ultrawide layout toggle.
- **Margin-Aware Analytics:** Live tracking for Equity %, Capital Structure (Equity vs. Margin with maintenance threshold marker), Monthly Carry & Coverage, and an interactive Drawdown Stress-Test Simulator.
- **Production-Ready Self-Hosting:** Automated daily WAL-safe SQLite backups, optional PBKDF2-SHA256 authentication lock, reverse-proxy/HTTPS hardening, and Docker Compose support.

---

## Views & Capabilities

1. **Dashboard** — Portfolio Balance Sheet (Gross Portfolio Value, Net Portfolio Value, Margin Used, Equity %, and Capital Structure bar), Portfolio Performance (Day Change, Total Gain, Total Return), Margin Carry & Drawdown Stress-Test Simulator, Strategy Sleeve Breakdown (Capital % vs. Income %), Account Cards, Top Positions, and Recent Transactions.
2. **Positions** — Sortable holdings table with Sleeve and Return Status filters, Dividends Received and Recovered % ("House Money") progress bars, `Net Winner` / `Net Drag` indicators, DRIP toggles, and inline editing for Cost Basis, Strategy Sleeve, and Tax Character.
3. **Transactions** — Multi-filter, paginated activity log with a transaction details modal, custom tags, manual `+ Add Transaction` entry, CSV import with dry-run preview, and CSV export.
4. **Cash Flow** — Portfolio Income, Expenses & Withdrawals, Margin Cost & implied APR, Contributions, Capital Deployed, Net Operating Cash Flow, Margin Velocity ("Why Did Margin Change?") decomposition, and an interactive diverging daily bar chart.
5. **Dividends** — Historical and projected income KPIs, tax-aware income & Form 4952 margin interest / manufactured dividend (`MDIV`) tracking, Next 12M Projected and Trailing 12M charts, expandable per-symbol breakdown with inline tax tag overrides, and an interactive Dividend Calendar.
6. **Month Close** — Monthly balance sheet, Equity Change Bridge waterfall, 24-month backfilled net equity trend, statement checkpoint editor, and margin carry summary.
7. **Ledger** — Collapsible month-by-month grouped transaction ledger that reconciles 1-to-1 with Cash Flow and Month Close.
8. **Connections** — Read-only SimpleFIN Bridge integration, account filtering and provider notice isolation, configurable post-market-close US Eastern sync schedule (default `16:30 ET`, Mon–Fri), CSV history import, historical snapshot backfill, automated database backups, and sync logs.

---

## Quick Start

### Local (Python 3.12+ / 3.13)

**macOS / Linux / Windows (CLI):**

```bash
python app.py
```

**Windows Launchers:**

Double-click `start_yield_engine.bat` (or `start_dashboard.bat`), or run in PowerShell:

```powershell
.\start_dashboard.ps1
```

Then open **http://127.0.0.1:8420** in your browser.

### Docker / Docker Compose

Ideal for Docker hosts, home servers, and Unraid. You can pull the pre-built image from GitHub Container Registry (`ghcr.io/haptiqblack/yield-engine:latest`) or build locally from source:

```bash
docker compose up -d --build
```

Or run the pre-built image directly:

```bash
docker run -d --name yield-engine -p 127.0.0.1:8420:8420 -v ./data:/app/data ghcr.io/haptiqblack/yield-engine:latest
```

For LAN or Unraid access, publish `-p 8420:8420` and set `AUTH_USERNAME` / `AUTH_PASSWORD` (or use the one-time `SETUP_TOKEN` printed in container logs on first boot to complete Initial Admin Setup in the UI).

The Docker image runs as non-root (`UID 1000:1000`). If upgrading from an older root-owned `./data` bind mount, run `chown -R 1000:1000 ./data` once on the host—or on Unraid (`nobody:users`), set `user: "99:100"` in `docker-compose.yml` to match your `appdata` permissions.

Mount `./data` to `/app/data` to persist `portfolio.db`, backups, and connection settings across container rebuilds.

---

## Data Sources & Importing

### SimpleFIN Bridge (Read-Only Sync)

[SimpleFIN Bridge](https://beta-bridge.simplefin.org) is an optional third-party read-only aggregator (~$1.50/mo). You can also use Yield Engine completely free with CSV imports or manual transaction entry.

1. Open the **Connections** tab in Yield Engine.
2. Generate an App **Setup Token** in SimpleFIN Bridge (`beta-bridge.simplefin.org`).
3. Paste the token into **SimpleFIN Bridge (Read-Only)** and click **Connect & Sync Now**.
4. SimpleFIN syncs read-only balances, positions, broker cost basis, and recent transactions (~44 days on initial sync), while the built-in scheduler automatically refreshes on your configured ET schedule.

### Brokerage Activity & Positions CSV Import

1. Export an **Account Activity CSV** from your brokerage (Robinhood Activity exports are auto-detected, and other brokerages can use generic **Positions / Cost Basis CSV** or **Generic Transactions CSV** formats).
2. Click **Import CSV** anywhere in Yield Engine and run **Preview (Dry Run)** first to verify parsed rows, coalesced `CDIV+MDIV` dividends (for Robinhood), merged split-lot executions, and duplicate skipping against synced transactions.
3. Click **Import CSV** to backfill dividend, realized gain, and `MDIV` history while keeping broker-reported cost basis intact.

---

## Configuration

Yield Engine can be configured via environment variables (for example in `docker-compose.yml` or your shell):

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Bind address for the HTTP/HTTPS server. |
| `PORT` | `8420` | Listening port. |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Directory for `portfolio.db` and automated snapshots. |
| `TRUST_PROXY` | `false` | Fallback proxy header mode when `TRUSTED_PROXIES` is empty (`false` ignores proxy headers, `true` trusts all peers, `auto` trusts loopback only). |
| `TRUSTED_PROXIES` | _(empty)_ | Comma-separated IP/CIDR allowlist of trusted reverse proxies (e.g. `127.0.0.1,172.17.0.1`). When set, allowlist trust is enabled automatically regardless of `TRUST_PROXY`. |
| `FORCE_SECURE_COOKIE` | `false` | Set `true` if an HTTPS proxy does not forward `X-Forwarded-Proto: https`. |
| `TLS_CERT_FILE` | _(empty)_ | Path to PEM certificate chain for direct TLS termination. |
| `TLS_KEY_FILE` | _(empty)_ | Path to PEM private key for direct TLS termination. |
| `AUTH_USERNAME` | _(empty)_ | Optional first-boot username to pre-seed the Access Lock. |
| `AUTH_PASSWORD` | _(empty)_ | Optional first-boot password to pre-seed the Access Lock. |
| `AUTH_SETUP_TOKEN` | _(empty)_ | Optional explicit setup token for first-boot UI setup on non-loopback binds (auto-generated and logged if unset). |
| `ALLOW_UNAUTHENTICATED_REMOTE` | `false` | Escape hatch to allow unlocked access on non-loopback binds (not recommended). |
| `SIMPLEFIN_ALLOWED_HOSTS` | `beta-bridge.simplefin.org,bridge.simplefin.org,.simplefin.org` | Comma-separated HTTPS hostnames/suffixes permitted for SimpleFIN claim and Access URLs. |
| `SIMPLEFIN_ACCESS_URL` | _(empty)_ | Optional env override for SimpleFIN Access URL (kept out of SQLite and backups). |
| `TIINGO_API_KEY` | _(empty)_ | Optional env override for Tiingo API key (kept out of SQLite and backups). |
| `FINNHUB_API_KEY` | _(empty)_ | Optional env override for Finnhub API key (kept out of SQLite and backups). |

---

## Security & Remote Access

### Access Lock

- **Enable in the UI:** On local loopback (`127.0.0.1`), go to **Connections → Security & Access Lock** (or click the padlock icon in the top bar) to configure a local username and password (`PBKDF2-SHA256`, `600,000` iterations, `HttpOnly` session cookies, and IP rate-limiting).
- **First Boot on Docker / Unraid (non-loopback bind):** Anonymous access is blocked until an admin account exists. Either set `AUTH_USERNAME` and `AUTH_PASSWORD` before first boot, or paste the one-time `SETUP_TOKEN` printed in the container logs into the Initial Admin Setup screen.
- **Password Recovery:** Stop the server and run `python app.py --reset-auth` on the host machine to clear the access lock without affecting portfolio data.

### HTTPS & Reverse Proxies

When exposing Yield Engine beyond localhost, always serve it over HTTPS so session cookies and tokens stay encrypted in transit:

- **Tailscale Serve:** Run `tailscale serve --bg 8420` for a private `https://<machine>.<tailnet>.ts.net` endpoint with automatic TLS certificates and no open router ports.
- **Reverse Proxy (Nginx Proxy Manager / Caddy / Traefik / Cloudflare Tunnel):** Forward traffic to `http://<host-ip>:8420` and set `TRUSTED_PROXIES` to your reverse proxy's IP or CIDR (for example `127.0.0.1,172.17.0.1`, or `172.18.0.0/16` for a dedicated Docker proxy network). Setting `TRUSTED_PROXIES` enables allowlist proxy trust automatically—even with `TRUST_PROXY=false`—so Yield Engine only honors `X-Forwarded-Proto: https`, `Strict-Transport-Security`, `Secure` cookies, and client IPs from allowlisted proxies.
- **Direct TLS:** Set `TLS_CERT_FILE` and `TLS_KEY_FILE` to terminate TLS directly in Python.

---

## Automated Database Backups & Data Privacy

- **Daily Pre-Sync Snapshots:** Yield Engine creates an online, WAL-safe SQLite snapshot (`sqlite3.Connection.backup()`) in `data/backups/` once per US Eastern day on startup and prior to SimpleFIN syncs.
- **In-App Management:** Use **Connections → Automated Database Backups** to run **Backup Now**, configure snapshot retention (`Keep last N snapshots`, default `14`), **Download** a scrubbed snapshot (stored credentials and active sessions are stripped and `VACUUM`ed out by default; append `?include_secrets=1` for a raw DR export), or **Restore** an earlier snapshot (a `pre_restore` safety backup is automatically saved first and active sessions are cleared).
- **Git Hygiene:** `.gitignore` strictly excludes `data/`, `*.db`, `*.db-*`, `*.sqlite*`, `*.csv`, `.env*`, and certificate/key files (`*.pem`, `*.key`, `*.crt`), and `backup_to_github.bat` performs a pre-commit audit so personal financial data stays local.

---

## License

Yield Engine is open-source software licensed under the [MIT License](LICENSE).

---

## Disclaimer

Yield Engine is provided for informational, bookkeeping, and personal portfolio-tracking purposes only and does not constitute financial, investment, or tax advice.
