import {
  apiFetch,
  beginViewRender,
  closeModal,
  escapeHtml,
  fmtDateShort,
  fmtMoney,
  fmtRelativeTime,
  fmtSyncKind,
  fmtSyncStatus,
  openCsvImportModal,
  openModal,
  refreshAuthStatus,
  showAuthGate,
  showSyncToast,
  showToast,
  state,
  withPreservedFocus,
} from "../app.js";
import { enhanceLiquidGlass, openGlassSlideConfirm } from "../liquid-glass.js";
import {
  IconCaretDown,
  IconCaretRight,
  IconInfo,
  IconInfoDuotone,
  IconPulseDuotone,
  IconX,
} from "../icons.js";

let showSecTip = false;
let showBackupTip = false;
let showSfAccounts = false;

const SEC_TIP = "Passwords are salted and hashed locally with PBKDF2-SHA256 (600,000 iterations). Sessions use HttpOnly cookies with IP login rate-limiting. Primary Admins have full access; Read-Only viewers can inspect dashboards and export reports without modifying settings or data. Run python app.py --reset-auth to clear all accounts if locked out.";
const BACKUP_TIP = "Online WAL-safe SQLite snapshots stored in data/backups/ (excluded from GitHub). Auto-backups run once per day before syncing and rotate automatically. Restoring always takes a safety backup first.";

const SETTINGS_SECTIONS = [
  { id: "connections", label: "Connections", subtitle: "SimpleFIN Bridge, sync schedule & market quotes" },
  { id: "csv", label: "CSV Import", subtitle: "Import brokerage activity, cost basis & historical snapshots" },
  { id: "backups", label: "Database Backups", subtitle: "Automated WAL-safe SQLite snapshots & restore" },
  { id: "users", label: "Users", subtitle: "Primary admin account, read-only viewers, profiles & security" },
  { id: "events", label: "Event Log", subtitle: "Sync history, auth activity & system logs" },
];

function fmtBytes(bytes) {
  const b = Number(bytes || 0);
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function fmtNextRunEt(val) {
  if (!val) return "Pending";
  const m = /^(\d{4}-\d{2}-\d{2})\s+(.+)$/.exec(String(val).trim());
  return m ? `${fmtDateShort(m[1])} (${m[2]})` : String(val);
}

function getInitials(displayName, username) {
  const label = String(displayName || username || "YE").trim();
  const parts = label.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return label.slice(0, 2).toUpperCase() || "YE";
}

function renderAvatarEl(userLike, sizeClass = "user-avatar-sm") {
  const avatar = String(userLike?.avatar_data || "").trim();
  const label = userLike?.display_name || userLike?.username || "User";
  if (avatar) {
    return `<div class="user-avatar ${sizeClass} has-photo"><img src="${escapeHtml(avatar)}" alt="${escapeHtml(label)}" /></div>`;
  }
  return `<div class="user-avatar ${sizeClass}">${escapeHtml(getInitials(userLike?.display_name, userLike?.username))}</div>`;
}

async function resizeImageFileToAvatarDataUrl(file) {
  if (!file) return "";
  if (!String(file.type || "").startsWith("image/")) {
    throw new Error("Please select a PNG, JPEG, or WebP image file.");
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error("Selected image is too large (max 10 MB before resize).");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image file."));
      el.src = objectUrl;
    });
    const size = 160;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas image resizing is unavailable.");
    const sw = img.naturalWidth || img.width;
    const sh = img.naturalHeight || img.height;
    const side = Math.min(sw, sh);
    const sx = Math.max(0, (sw - side) / 2);
    const sy = Math.max(0, (sh - side) / 2);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);

    let dataUrl = canvas.toDataURL("image/webp", 0.85);
    if (!dataUrl.startsWith("data:image/webp")) {
      dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function wireAvatarPicker({ fileInput, previewEl, removeBtn, onChange }) {
  if (!fileInput || !previewEl) return;
  const syncPreview = (dataUrl, fallbackName) => {
    if (dataUrl) {
      previewEl.classList.add("has-photo");
      previewEl.innerHTML = `<img src="${escapeHtml(dataUrl)}" alt="Profile preview" />`;
      if (removeBtn) removeBtn.classList.remove("hidden");
    } else {
      previewEl.classList.remove("has-photo");
      previewEl.textContent = getInitials(fallbackName, fallbackName || "YE");
      if (removeBtn) removeBtn.classList.add("hidden");
    }
  };

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resizeImageFileToAvatarDataUrl(file);
      syncPreview(dataUrl);
      onChange(dataUrl);
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      fileInput.value = "";
    }
  });

  if (removeBtn) {
    removeBtn.addEventListener("click", () => {
      syncPreview("", "");
      onChange("");
    });
  }
}

export async function renderConnections(root) {
  const { isCurrent } = beginViewRender("connections");

  const authStatus = await apiFetch("/api/auth/status");
  if (!isCurrent()) return;

  const authLocked = Boolean(authStatus?.enabled);
  const httpsActive = Boolean(authStatus?.transport_secure);
  const isReadOnly = Boolean(authLocked && authStatus?.role === "readonly");

  const visibleSections = isReadOnly
    ? SETTINGS_SECTIONS.filter((s) => s.id === "users")
    : SETTINGS_SECTIONS;

  let activeSection = isReadOnly ? "users" : (state.settingsSection || "connections");
  if (!visibleSections.some((s) => s.id === activeSection)) {
    activeSection = visibleSections[0].id;
  }
  state.settingsSection = activeSection;

  let data = null;
  let bakData = null;
  let usersList = [];

  if (!isReadOnly) {
    const [connRes, bakRes, usersRes] = await Promise.all([
      apiFetch("/api/connections"),
      apiFetch("/api/backups"),
      authLocked ? apiFetch("/api/users") : Promise.resolve({ users: [] }),
    ]);
    if (!isCurrent()) return;
    data = connRes;
    bakData = bakRes;
    usersList = usersRes?.users || [];
  }

  const sectionMeta = visibleSections.find((s) => s.id === activeSection) || visibleSections[0];
  const subnavHtml = `
    <div class="settings-subnav-wrap">
      <div class="segmented settings-subnav" id="settings-subnav" role="tablist" aria-label="Settings sections">
        ${visibleSections.map((s) => `
          <button
            type="button"
            role="tab"
            aria-selected="${s.id === activeSection ? "true" : "false"}"
            data-settings-sec="${escapeHtml(s.id)}"
            class="${s.id === activeSection ? "active" : ""}"
          >${escapeHtml(s.label)}</button>
        `).join("")}
      </div>
    </div>
  `;

  const headerActionsHtml = activeSection === "connections" && !isReadOnly
    ? `<div class="page-actions">
         <button class="btn btn-sm" id="conn-quotes-btn">Refresh Quotes</button>
         <button class="btn btn-primary btn-sm" id="conn-sync-btn">Sync Now</button>
       </div>`
    : "";

  let sectionBodyHtml = "";

  const fmtLocalDateTime = (iso) => {
    if (!iso) return "Never";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  };

  if (activeSection === "connections" && data) {
    const sf = data.simplefin;
    const sched = data.schedule;
    const health = data.data_health;
    const times = sched.times_et || ["16:30"];
    const slot1 = times[0] || "16:30";
    const slot2 = times[1] || "";
    const quoteInterval = Number(sched.quote_refresh_interval_min ?? 15);
    const sfAccts = sf.available_accounts || [];
    const visibleSfAccts = sfAccts.filter((a) => a.selected);
    const sfSummaryText = sfAccts.length > 0
      ? (visibleSfAccts.length > 0 ? visibleSfAccts.map((a) => a.name).join(", ") : "None selected")
      : "No accounts synced yet";

    const sfInfoBoxHtml = `
      <div class="sync-info-box">
        <div class="sync-info-title">
          ${IconInfoDuotone({ size: 20, color: "#8ddcdc" })}
          <span>How SimpleFIN Refresh Works (~24h Upstream Cache)</span>
        </div>
        <div>
          SimpleFIN Bridge (via MX) pulls new balances, holdings, and transactions from your brokerage roughly <strong>once every 24 hours</strong>. Clicking <strong>Sync Now</strong> or <strong>Sync All</strong> again inside that window returns SimpleFIN's latest cached snapshot rather than forcing a fresh brokerage scrape.
        </div>
        <div class="sync-meta-rows">
          <div class="sync-meta-row">
            <span>Account Sync Scope</span>
            <strong>${visibleSfAccts.length > 0 ? `Selected Only (${visibleSfAccts.length} of ${sfAccts.length || visibleSfAccts.length})` : "All Discovered Accounts"}</strong>
          </div>
          <div class="sync-meta-row">
            <span>Last Bridge Poll</span>
            <strong>${fmtRelativeTime(sched.last_sync_at)}${sched.last_sync_at ? ` <span class="muted" style="font-weight:400;">(${escapeHtml(fmtLocalDateTime(sched.last_sync_at))})</span>` : ""}</strong>
          </div>
          <div class="sync-meta-row">
            <span>Last Upstream Brokerage Snapshot</span>
            <strong>${sf.last_upstream_at ? `${fmtRelativeTime(sf.last_upstream_at)} <span class="muted" style="font-weight:400;">(${escapeHtml(fmtLocalDateTime(sf.last_upstream_at))})</span>` : `<span class="muted" style="font-weight:400;">Recorded on next sync</span>`}</strong>
          </div>
          <div class="sync-meta-row">
            <span>Upstream Portal</span>
            <span>
              <a href="https://beta-bridge.simplefin.org" target="_blank" rel="noopener noreferrer" class="sync-info-link">beta-bridge.simplefin.org</a>
              <span class="muted"> (Check status or manually refresh)</span>
            </span>
          </div>
        </div>
      </div>
    `;

    const sfAccountsHtml = sfAccts.length > 0
      ? sfAccts.map((a) => `
        <label style="display:flex; align-items:center; justify-content:space-between; padding:8px 10px; border:1px solid var(--border); border-radius:8px; cursor:pointer; gap:10px;">
          <span style="display:flex; align-items:center; gap:8px;">
            <input type="checkbox" class="sf-acct-cb" value="${escapeHtml(a.name)}" ${a.selected ? "checked" : ""} />
            <span>
              <strong>${escapeHtml(a.name)}</strong>
              <span class="badge ${a.selected ? "badge-green" : "badge-gray"}" style="margin-left:6px;">${a.selected ? "Visible" : "Hidden"}</span>
            </span>
          </span>
          <span class="num">${fmtMoney(a.balance)} (${a.holdings_count} pos)</span>
        </label>
      `).join("")
      : `<div class="muted" style="font-size:12px;">All discovered accounts appear here after your first SimpleFIN sync.</div>`;

    const relWarns = sf.relevant_warnings || [];
    const unrelWarns = sf.unrelated_warnings || [];
    const warningsHtml = `
      ${relWarns.length > 0 ? `
        <div class="banner" style="margin-top:4px;">
          <div><strong>Brokerage Warning:</strong> ${relWarns.map((w) => escapeHtml(w)).join("; ")}</div>
        </div>
      ` : ""}
      ${unrelWarns.length > 0 ? `
        <details class="notice-muted">
          <summary style="cursor:pointer; font-weight:500;">${unrelWarns.length} unrelated SimpleFIN institution notice(s) ignored for selected accounts</summary>
          <ul style="margin:6px 0 0; padding-left:18px; display:flex; flex-direction:column; gap:3px;">
            ${unrelWarns.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}
          </ul>
        </details>
      ` : ""}
    `;

    const mp = data?.market_providers || {};
    const fh = mp.finnhub || {};
    const tg = mp.tiingo || {};
    const tgNewsBadge =
      tg.news_status === "enabled"
        ? `<span class="badge badge-green">Power+ · News On</span>`
        : tg.news_status === "starter_only"
        ? `<span class="badge badge-blue">Starter · EOD/IEX</span>`
        : tg.connected
        ? `<span class="badge badge-gray">News Untested</span>`
        : "";
    const mpHtml = `
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Market Data &amp; News API Keys</h3>
            <p class="page-subtitle">Optional Tiingo &amp; Finnhub keys for richer headlines, EOD fallback, and quota-safe routing</p>
          </div>
          <span class="badge badge-gray">Keys stored locally in SQLite</span>
        </div>

        <div class="provider-key-grid">
          <div class="provider-key-card">
            <div class="provider-key-head">
              <div>
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                  <strong>Finnhub</strong>
                  <span class="badge ${fh.connected ? "badge-green" : "badge-gray"}">${fh.connected ? "Connected" : "Not Configured"}</span>
                </div>
                <div class="muted" style="font-size:12px; margin-top:2px;">Primary News Engine (60 req/min free) · Company &amp; general market headlines</div>
              </div>
            </div>
            <div class="provider-quota-row">
              <span>${fh.connected ? `Key saved: <code>${escapeHtml(fh.masked_key || "••••")}</code>` : "No key saved"}</span>
              <span class="num muted">Safety budget: ${fh.used_min ?? 0} / ${fh.limit_min ?? 48} min</span>
            </div>
            <div class="provider-key-row">
              <input type="password" id="mp-finnhub-key" autocomplete="off" placeholder="${fh.connected ? "Paste new key to replace…" : "Paste Finnhub API key…"}" />
              <button type="button" class="btn btn-sm" id="mp-finnhub-test">Test</button>
              <button type="button" class="btn btn-primary btn-sm" id="mp-finnhub-save">Save</button>
              ${fh.connected ? `<button type="button" class="btn btn-danger btn-sm" id="mp-finnhub-clear">Clear</button>` : ""}
            </div>
            <div id="mp-finnhub-msg" class="provider-test-msg muted"></div>
          </div>

          <div class="provider-key-card">
            <div class="provider-key-head">
              <div>
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                  <strong>Tiingo</strong>
                  <span class="badge ${tg.connected ? "badge-green" : "badge-gray"}">${tg.connected ? "Connected" : "Not Configured"}</span>
                  ${tgNewsBadge}
                </div>
                <div class="muted" style="font-size:12px; margin-top:2px;">Clean EOD Price Fallback &amp; Tiingo News on Power+ (50 req/hr · 1,000/day free)</div>
              </div>
            </div>
            <div class="provider-quota-row">
              <span>${tg.connected ? `Key saved: <code>${escapeHtml(tg.masked_key || "••••")}</code>` : "No key saved"}</span>
              <span class="num muted">Budget: ${tg.used_hour ?? 0}/${tg.limit_hour ?? 40} hr · ${tg.used_day ?? 0}/${tg.limit_day ?? 800} day</span>
            </div>
            <div class="provider-key-row">
              <input type="password" id="mp-tiingo-key" autocomplete="off" placeholder="${tg.connected ? "Paste new key to replace…" : "Paste Tiingo API key…"}" />
              <button type="button" class="btn btn-sm" id="mp-tiingo-test">Test</button>
              <button type="button" class="btn btn-primary btn-sm" id="mp-tiingo-save">Save</button>
              ${tg.connected ? `<button type="button" class="btn btn-danger btn-sm" id="mp-tiingo-clear">Clear</button>` : ""}
            </div>
            <div id="mp-tiingo-msg" class="provider-test-msg muted"></div>
          </div>
        </div>

        <div class="sync-info-box" style="margin-top:14px;">
          <div class="sync-info-title">
            ${IconInfoDuotone({ size: 18, color: "#8ddcdc" })}
            <span>Smart Quota Routing (20% Safety Buffer)</span>
          </div>
          <ul class="sync-info-list">
            <li><strong>Headlines:</strong> Yahoo RSS + Google News RSS + <strong>Finnhub</strong> (Company &amp; Market News) + <strong>Tiingo News</strong> (auto-enabled on Power+, auto-skipped on Starter).</li>
            <li><strong>Live Quotes:</strong> Yahoo Finance primary; <strong>Tiingo IEX Batch</strong> rescues any missed tickers in <strong>1 single request</strong> (+ Finnhub quote secondary backup).</li>
            <li><strong>Daily Charts, Benchmarks &amp; Backfill:</strong> Yahoo primary; <strong>Tiingo EOD</strong> provides split-adjusted daily/monthly fallback for Price &amp; MA, Watchlist 52W metrics, Month Close &amp; Performance &amp; Risk [LAB].</li>
            <li><strong>Stock Sectors &amp; Ticker Search:</strong> <strong>Finnhub</strong> powers Watchlist symbol autocomplete and 30-day cached <code>profile2</code> sector/region enrichment in Diversification &amp; X-Ray [LAB].</li>
            <li><strong>In-Memory Guards:</strong> Hard safety caps pause keyed calls at <strong>48/min</strong> (Finnhub) and <strong>40/hr · 800/day</strong> (Tiingo), seamlessly falling back to Yahoo/RSS without errors.</li>
          </ul>
        </div>
      </div>
    `;

    sectionBodyHtml = `
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Sync Schedule</h3>
            <p class="page-subtitle">
              Last synced: <strong>${fmtRelativeTime(sched.last_sync_at)}</strong>,
              Last market quote refresh: <strong>${fmtRelativeTime(sched.last_market_sync_at)}</strong>
            </p>
          </div>
          <span class="badge ${sched.enabled ? "badge-green" : "badge-gray"}">
            ${sched.enabled ? `Next: ${escapeHtml(fmtNextRunEt(sched.next_run_et))}` : "Auto-sync paused"}
          </span>
        </div>

        <form id="sched-form" class="form-grid">
          <div class="form-field">
            <label>Sync #1 (US Eastern Time — Market Close = 16:00 ET)</label>
            <input type="time" id="sched-t1" value="${escapeHtml(slot1)}" required />
          </div>
          <div class="form-field">
            <label>Optional Sync #2 (US Eastern Time)</label>
            <input type="time" id="sched-t2" value="${escapeHtml(slot2)}" />
          </div>
          <div class="form-field full">
            <label for="sched-quote-interval">Live Market Quotes Auto-Refresh (Pre-Market, Regular &amp; After-Hours: 4:00 AM – 8:00 PM ET, Mon–Fri)</label>
            <select id="sched-quote-interval">
              <option value="0" ${quoteInterval === 0 ? "selected" : ""}>Off (Scheduled / Manual Only)</option>
              <option value="5" ${quoteInterval === 5 ? "selected" : ""}>Every 5 minutes (Near-live, ~396 req/hr)</option>
              <option value="15" ${quoteInterval === 15 ? "selected" : ""}>Every 15 minutes — Recommended (~132 req/hr)</option>
              <option value="30" ${quoteInterval === 30 ? "selected" : ""}>Every 30 minutes (~66 req/hr)</option>
              <option value="60" ${quoteInterval === 60 ? "selected" : ""}>Every 60 minutes (~33 req/hr)</option>
            </select>
          </div>
          <div class="form-field" style="flex-direction:row; align-items:center; gap:16px; flex-wrap:wrap;">
            <label style="display:flex; align-items:center; gap:6px; cursor:pointer;">
              <input type="checkbox" class="lg-switch" id="sched-enabled" ${sched.enabled ? "checked" : ""} />
              Enable daily auto-sync
            </label>
            <label style="display:flex; align-items:center; gap:6px; cursor:pointer;">
              <input type="checkbox" class="lg-switch" id="sched-weekdays" ${sched.weekdays_only ? "checked" : ""} />
              Weekdays only (Mon–Fri)
            </label>
          </div>
          <div class="form-field" style="align-items:flex-end; justify-content:center;">
            <button type="submit" class="btn btn-primary btn-sm">Save Schedule</button>
          </div>
        </form>
      </div>

      <div class="dash-split">
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">SimpleFIN Bridge</h3>
              <p class="page-subtitle">Direct read-only brokerage sync via SimpleFIN Bridge</p>
            </div>
            <span class="badge ${sf.connected ? "badge-green" : "badge-amber"}">${sf.connected ? "Active" : "Awaiting Token"}</span>
          </div>

          ${
            sf.connected
              ? `<div style="display:flex; flex-direction:column; gap:12px;">
                  <div class="muted" style="font-size:12px;">Access URL: <code style="word-break:break-all; overflow-wrap:anywhere;">${escapeHtml(sf.masked_url)}</code></div>
                  <button type="button" id="sf-accts-toggle" style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px 10px; width:100%; padding:9px 12px; background:var(--bg); border:1px solid var(--border); border-radius:8px; color:var(--text); cursor:pointer; text-align:left;">
                    <span style="display:flex; align-items:center; gap:8px; font-size:13px;">
                      ${showSfAccounts ? IconCaretDown({ size: 16 }) : IconCaretRight({ size: 16 })}
                      <strong>Linked Accounts</strong>
                      <span class="muted" style="font-size:12px;">(${sfAccts.length > 0 ? `${visibleSfAccts.length} visible of ${sfAccts.length}` : "default"})</span>
                    </span>
                    <span class="muted" style="font-size:12px; max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(sfSummaryText)}</span>
                  </button>
                  ${showSfAccounts ? `
                    <div style="display:flex; flex-direction:column; gap:8px; max-height:280px; overflow-y:auto; padding-right:2px;">
                      ${sfAccountsHtml}
                    </div>
                  ` : ""}
                  ${warningsHtml}
                  ${sfInfoBoxHtml}
                  <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap;">
                    <button class="btn btn-danger btn-sm" id="sf-disconnect">Disconnect Token</button>
                    ${showSfAccounts && sfAccts.length > 0 ? `
                      <div style="display:flex; gap:8px; flex-wrap:wrap;">
                        <button type="button" class="btn btn-sm" id="sf-discover-btn" title="Query all institutions in SimpleFIN Bridge to discover new accounts">Discover All Accounts</button>
                        <button class="btn btn-sm" id="sf-save-accts">Save Account Selection</button>
                      </div>
                    ` : ""}
                  </div>
                </div>`
              : `<form id="sf-claim-form" style="display:flex; flex-direction:column; gap:10px;">
                  <p class="muted" style="margin:0; font-size:13px;">
                    In SimpleFIN Bridge, go to <strong>Apps → New Connection</strong>, generate a <strong>Setup Token</strong>, and paste it below. Your token is claimed once via HTTPS POST and stored locally as an encrypted-transport Basic Auth Access URL.
                  </p>
                  <input type="text" id="sf-token-input" placeholder="Paste Base64 SimpleFIN Setup Token here…" required />
                  <div style="display:flex; justify-content:flex-end;">
                    <button type="submit" class="btn btn-primary btn-sm" id="sf-claim-btn">Connect & Sync Now</button>
                  </div>
                  ${sfInfoBoxHtml}
                </form>`
          }
        </div>

        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">Market Quotes</h3>
              <p class="page-subtitle">Yahoo Finance intraday pricing, Day Change & dividend schedules</p>
            </div>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <span class="badge ${quoteInterval > 0 ? "badge-green" : "badge-blue"}">${quoteInterval > 0 ? `Live: Every ${quoteInterval}m (4 AM–8 PM ET)` : "On-Demand + Scheduled"}</span>
              <button type="button" class="btn btn-sm" id="conn-quotes-card-btn">Refresh Quotes</button>
            </div>
          </div>

          <div class="sync-stat-grid">
            <div class="sync-stat-tile">
              <span class="kpi-label">Last Quote Sync</span>
              <span class="sync-stat-val">${fmtRelativeTime(sched.last_market_sync_at)}</span>
              <span class="kpi-sub">${sched.last_market_sync_at ? escapeHtml(fmtLocalDateTime(sched.last_market_sync_at)) : "Click Refresh Quotes to fetch"}</span>
            </div>
            <div class="sync-stat-tile">
              <span class="kpi-label">Tracked Market Quotes</span>
              <span class="sync-stat-val">${health.quotes_cached ?? health.positions_total} symbols</span>
              <span class="kpi-sub">${health.positions_total} active positions</span>
            </div>
          </div>

          <div class="sync-info-box">
            <div class="sync-info-title">
              ${IconPulseDuotone({ size: 20, color: "#34c77b" })}
              <span>Exchange & Market Data Sync Cadence</span>
            </div>
            <ul class="sync-info-list">
              <li><strong>Extended &amp; Intraday Auto-Refresh:</strong> ${quoteInterval > 0 ? `Every <strong>${quoteInterval} minutes</strong> across pre-market, regular, and after-hours trading (<strong>4:00 AM – 8:00 PM ET</strong>, Mon–Fri) using Yahoo Finance extended-hours 5m feeds.` : `Paused (manual &amp; scheduled only).`}</li>
              <li><strong>On-Demand (Immediate):</strong> Clicking <strong>Refresh Quotes</strong> or <strong>Sync All</strong> queries Yahoo Finance directly for fresh prices right away—unlike SimpleFIN's ~24h brokerage cache.</li>
              <li><strong>Post-Market Full Refresh:</strong> Runs at <strong>${escapeHtml(times.join(", "))} ET</strong> (${sched.weekdays_only ? "Mon–Fri" : "Daily"}), with next run <strong>${sched.enabled ? escapeHtml(fmtNextRunEt(sched.next_run_et)) : "Paused"}</strong>, updating ex-dividend dates, payout cadence, and forward yields.</li>
            </ul>
          </div>
        </div>
      </div>
      ${mpHtml}
    `;
  } else if (activeSection === "csv" && data) {
    const health = data.data_health;
    sectionBodyHtml = `
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">CSV Import</h3>
            <p class="page-subtitle">Seed historical activity and cost basis / average cost</p>
          </div>
          <button class="btn btn-sm" id="conn-recompute-btn" title="Replay FIFO lots across stored transactions">Recompute FIFO</button>
        </div>

        <div style="display:flex; flex-direction:column; gap:12px;">
          <div class="kpi-grid-3" style="gap:10px;">
            <div class="kpi-card" style="padding:12px;">
              <span class="kpi-label">Cost Basis Coverage</span>
              <span class="kpi-value" style="font-size:18px;">${health.positions_with_cost_basis} / ${health.positions_total}</span>
            </div>
            <div class="kpi-card" style="padding:12px;">
              <span class="kpi-label">Synced Transactions</span>
              <span class="kpi-value" style="font-size:18px;">${health.transactions_total}</span>
            </div>
            <div class="kpi-card" style="padding:12px;">
              <span class="kpi-label">Snapshots / Earliest Tx</span>
              <span class="kpi-value" style="font-size:15px;">${health.snapshots_total ?? 1} (${health.earliest_transaction ? fmtDateShort(health.earliest_transaction) : "—"})</span>
            </div>
          </div>

          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button class="btn btn-primary" style="flex:1;" id="conn-import-csv-btn">Upload Brokerage / Cost Basis CSV…</button>
            <button class="btn" id="conn-backfill-btn" title="Reconstruct 24 months of historical month-end snapshots">Backfill 24M Snapshots</button>
          </div>
        </div>
      </div>
    `;
  } else if (activeSection === "backups" && bakData) {
    const bakCfg = bakData?.settings || { enabled: true, retain_count: 14, last_backup_at: null };
    const bakList = bakData?.backups || [];
    const bakReasonBadge = (reason) => {
      if (reason === "auto_daily") return `<span class="badge badge-green">Auto Daily</span>`;
      if (reason === "pre_restore") return `<span class="badge badge-amber">Safety Pre-Restore</span>`;
      return `<span class="badge badge-blue">Manual</span>`;
    };
    const bakRowsHtml = bakList.map((b) => `
      <tr>
        <td class="mono" style="font-size:12px;">${escapeHtml(b.filename)}</td>
        <td class="muted">${fmtRelativeTime(b.created_at)} <span class="dim">(${fmtDateShort(b.date_et)} ${escapeHtml(b.time_et)} ET)</span></td>
        <td>${bakReasonBadge(b.reason)}</td>
        <td class="num">${fmtBytes(b.size_bytes)}</td>
        <td class="num">
          <div style="display:inline-flex; gap:6px;">
            <a class="btn btn-sm" href="/api/backups/${encodeURIComponent(b.filename)}/download">Download</a>
            <button type="button" class="btn btn-sm" data-bak-restore="${escapeHtml(b.filename)}">Restore</button>
            <button type="button" class="btn btn-danger btn-sm" data-bak-del="${escapeHtml(b.filename)}" title="Delete backup" aria-label="Delete backup ${escapeHtml(b.filename)}">${IconX({ size: 14 })}</button>
          </div>
        </td>
      </tr>
    `).join("");

    sectionBodyHtml = `
      <div class="card" id="backups-card">
        <div class="card-header">
          <div>
            <div class="card-title-row">
              <h3 class="card-title">Database Backups</h3>
              <button type="button" class="info-btn ${showBackupTip ? "active" : ""}" id="bak-info-btn" title="${escapeHtml(BACKUP_TIP)}" aria-label="Toggle automated backup explanation">${IconInfo({ size: 16 })}</button>
            </div>
            <p class="page-subtitle">
              Local snapshots in <code>data/backups/</code>, Latest: <strong>${bakCfg.last_backup_at ? fmtRelativeTime(bakCfg.last_backup_at) : "None yet"}</strong>
            </p>
          </div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span class="badge ${bakCfg.enabled ? "badge-green" : "badge-gray"}">
              ${bakCfg.enabled ? `Auto-Backup On (${bakList.length} saved)` : `Auto-Backup Paused (${bakList.length} saved)`}
            </span>
            <button type="button" class="btn btn-primary btn-sm" id="bak-now-btn">Backup Now</button>
          </div>
        </div>

        ${showBackupTip ? `<div class="breakdown-box" style="margin-bottom:12px;"><div class="breakdown-note">${escapeHtml(BACKUP_TIP)}</div></div>` : ""}

        <form id="bak-settings-form" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; padding:10px 12px; border-radius:8px; background:var(--bg); border:1px solid var(--border); margin-bottom:14px;">
          <div style="display:flex; align-items:center; gap:16px; flex-wrap:wrap;">
            <label style="display:flex; align-items:center; gap:7px; font-size:13px; cursor:pointer;">
              <input type="checkbox" class="lg-switch" id="bak-auto-cb" ${bakCfg.enabled ? "checked" : ""} />
              Enable daily pre-sync auto-backup
            </label>
            <label style="display:inline-flex; align-items:center; gap:7px; font-size:13px;">
              <span class="muted">Keep last:</span>
              <input type="number" id="bak-retain-inp" min="1" max="90" value="${bakCfg.retain_count ?? 14}" style="width:66px;" />
              <span class="muted">snapshots</span>
            </label>
          </div>
          <button type="submit" class="btn btn-sm" id="bak-save-cfg">Save Backup Policy</button>
        </form>

        <div class="table-scroll" style="max-height:360px; overflow-y:auto;">
          <table class="data-table no-sticky-col">
            <thead><tr><th>Snapshot File</th><th>Created</th><th>Type</th><th class="num">Size</th><th class="num">Actions</th></tr></thead>
            <tbody>${bakRowsHtml || `<tr><td colspan="5" class="empty-state">No backups created yet. Click Backup Now to save one.</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    `;
  } else if (activeSection === "users") {
    const adminCount = usersList.filter((u) => u.role === "admin").length;
    const usersRowsHtml = usersList.map((u) => {
      const isSelf = Number(u.id) === Number(authStatus.user_id);
      const isLastAdmin = u.role === "admin" && adminCount <= 1;
      const roleBadge = u.role === "admin"
        ? `<span class="badge badge-green">Primary Admin</span>`
        : `<span class="badge badge-blue">Read-Only</span>`;
      const nameMain = u.display_name ? `${escapeHtml(u.display_name)}` : `@${escapeHtml(u.username)}`;
      const sessLabel = `${u.active_sessions ?? 0} session${(u.active_sessions ?? 0) === 1 ? "" : "s"}`;
      return `
        <div class="user-row">
          <div class="user-row-main">
            ${renderAvatarEl(u, "user-avatar-sm")}
            <div style="min-width:0;">
              <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <strong style="font-size:14px;">${nameMain}</strong>
                ${roleBadge}
                ${isSelf ? `<span class="badge badge-gray">You</span>` : ""}
              </div>
              <div class="muted" style="font-size:12px;">@${escapeHtml(u.username)} · ${sessLabel}</div>
            </div>
          </div>
          <div class="user-row-actions">
            <button type="button" class="btn btn-sm" data-user-edit="${u.id}">Edit</button>
            ${!isSelf && !isLastAdmin ? `<button type="button" class="btn btn-danger btn-sm" data-user-del="${u.id}">Delete</button>` : ""}
          </div>
        </div>
      `;
    }).join("");

    sectionBodyHtml = `
      <div class="card" id="security-card">
        <div class="card-header">
          <div>
            <div class="card-title-row">
              <h3 class="card-title">${authLocked ? "My Profile & Security" : "Access Lock Setup"}</h3>
              <button type="button" class="info-btn ${showSecTip ? "active" : ""}" id="sec-info-btn" title="${escapeHtml(SEC_TIP)}" aria-label="Toggle security and access lock explanation">${IconInfo({ size: 16 })}</button>
            </div>
            <p class="page-subtitle">
              ${authLocked
                ? "Manage your profile picture, display name, password, and active sessions"
                : "Create your primary admin account to protect Yield Engine with a sign-in screen"}
            </p>
          </div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span class="badge ${httpsActive ? "badge-green" : "badge-gray"}" title="${httpsActive ? "HTTPS detected — session cookies carry the Secure flag and HSTS is active" : "Plain HTTP on local machine/LAN. Use Tailscale Serve or Nginx Proxy Manager for remote HTTPS."}">
              ${httpsActive ? "HTTPS Encrypted" : "HTTP (Local LAN)"}
            </span>
            <span class="badge ${authLocked ? (isReadOnly ? "badge-blue" : "badge-green") : "badge-amber"}">
              ${authLocked ? (isReadOnly ? "Read-Only Viewer" : "Primary Admin") : "Unlocked (Local Only)"}
            </span>
          </div>
        </div>

        ${showSecTip ? `<div class="breakdown-box" style="margin-bottom:14px;"><div class="breakdown-note">${escapeHtml(SEC_TIP)}</div></div>` : ""}

        ${
          !authLocked
            ? `<form id="sec-setup-form" style="display:flex; flex-direction:column; gap:16px;">
                <div class="profile-avatar-editor">
                  <div class="user-avatar user-avatar-lg" id="setup-avatar-preview">YE</div>
                  <div style="display:flex; flex-direction:column; gap:6px;">
                    <div style="font-size:13px; font-weight:600;">Profile Picture (optional)</div>
                    <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
                      <label class="btn btn-sm" style="cursor:pointer;">
                        Upload Photo
                        <input type="file" id="setup-avatar-file" accept="image/png,image/jpeg,image/webp,image/gif" style="display:none;" />
                      </label>
                      <button type="button" class="btn btn-sm hidden" id="setup-avatar-clear">Remove</button>
                      <span class="muted" style="font-size:12px;">Auto-cropped to 160×160</span>
                    </div>
                  </div>
                </div>
                <div class="form-grid">
                  <div class="form-field">
                    <label for="sec-setup-user">Primary Username (no spaces)</label>
                    <input type="text" id="sec-setup-user" autocomplete="username" placeholder="e.g. admin" minlength="2" maxlength="40" required />
                  </div>
                  <div class="form-field">
                    <label for="sec-setup-display">Display Name (optional)</label>
                    <input type="text" id="sec-setup-display" placeholder="e.g. Portfolio Owner" maxlength="60" />
                  </div>
                  <div class="form-field">
                    <label for="sec-setup-pw">Password (min 8 characters)</label>
                    <input type="password" id="sec-setup-pw" autocomplete="new-password" placeholder="At least 8 characters" minlength="8" required />
                  </div>
                  <div class="form-field">
                    <label for="sec-setup-pw2">Confirm Password</label>
                    <input type="password" id="sec-setup-pw2" autocomplete="new-password" placeholder="Re-enter password" minlength="8" required />
                  </div>
                  <div class="form-field full" style="align-items:flex-end;">
                    <button type="submit" class="btn btn-primary" id="sec-setup-btn">Create Primary Admin &amp; Enable Lock</button>
                  </div>
                </div>
              </form>`
            : `<div style="display:flex; flex-direction:column; gap:16px;">
                <form id="sec-profile-form" class="carry-subpanel" style="gap:14px;">
                  <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
                    <div class="profile-avatar-editor">
                      ${renderAvatarEl(authStatus, "user-avatar-lg").replace('<div class="user-avatar', '<div id="my-avatar-preview" class="user-avatar')}
                      <div style="display:flex; flex-direction:column; gap:6px;">
                        <div style="font-size:14px; font-weight:600;">
                          ${escapeHtml(authStatus.display_name || authStatus.username || "")}
                          <span class="muted" style="font-weight:400;">(@${escapeHtml(authStatus.username || "")})</span>
                        </div>
                        <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
                          <label class="btn btn-sm" style="cursor:pointer;">
                            Change Photo
                            <input type="file" id="my-avatar-file" accept="image/png,image/jpeg,image/webp,image/gif" style="display:none;" />
                          </label>
                          <button type="button" class="btn btn-sm ${authStatus.avatar_data ? "" : "hidden"}" id="my-avatar-clear">Remove</button>
                        </div>
                      </div>
                    </div>
                    <div style="display:flex; gap:8px; flex-wrap:wrap;">
                      <button type="button" class="btn btn-sm" id="sec-revoke-btn">Sign Out Other Devices (${authStatus.active_sessions ?? 1})</button>
                      <button type="button" class="btn btn-sm" id="sec-logout-btn">Sign Out</button>
                    </div>
                  </div>
                  <div style="display:flex; gap:10px; align-items:flex-end; flex-wrap:wrap;">
                    <div class="form-field" style="flex:1; min-width:200px;">
                      <label for="my-display-name">Display Name</label>
                      <input type="text" id="my-display-name" value="${escapeHtml(authStatus.display_name || "")}" placeholder="Optional display name" maxlength="60" />
                    </div>
                    <button type="submit" class="btn btn-primary btn-sm" id="sec-profile-btn">Save Profile</button>
                  </div>
                </form>

                <div class="${isReadOnly ? "" : "carry-grid"}">
                  <form id="sec-change-form" class="carry-subpanel">
                    <div class="section-label" style="margin:0;">Update My Username or Password</div>
                    <div class="form-field">
                      <label for="sec-cur-pw">Current Password</label>
                      <input type="password" id="sec-cur-pw" autocomplete="current-password" required />
                    </div>
                    <div class="form-field">
                      <label for="sec-new-user">Username</label>
                      <input type="text" id="sec-new-user" autocomplete="username" value="${escapeHtml(authStatus.username || "")}" minlength="2" maxlength="40" required />
                    </div>
                    <div class="form-field">
                      <label for="sec-new-pw">New Password (leave blank to keep current)</label>
                      <input type="password" id="sec-new-pw" autocomplete="new-password" placeholder="Min 8 characters" />
                    </div>
                    <div class="form-field">
                      <label for="sec-new-pw2">Confirm New Password</label>
                      <input type="password" id="sec-new-pw2" autocomplete="new-password" placeholder="Repeat new password" />
                    </div>
                    <div style="display:flex; justify-content:flex-end;">
                      <button type="submit" class="btn btn-primary btn-sm" id="sec-change-btn">Save Credentials</button>
                    </div>
                  </form>

                  ${!isReadOnly ? `
                    <form id="sec-disable-form" class="carry-subpanel" style="justify-content:space-between;">
                      <div style="display:flex; flex-direction:column; gap:10px;">
                        <div class="section-label" style="margin:0;">Disable Access Lock</div>
                        <p class="breakdown-note" style="margin:0;">Removes the sign-in screen and deletes all user accounts so anyone on the host or LAN can open Yield Engine without a password.</p>
                        <div class="form-field">
                          <label for="sec-dis-pw">Confirm Current Password</label>
                          <input type="password" id="sec-dis-pw" autocomplete="current-password" required />
                        </div>
                      </div>
                      <div style="display:flex; justify-content:flex-end;">
                        <button type="submit" class="btn btn-danger btn-sm" id="sec-disable-btn">Disable Access Lock</button>
                      </div>
                    </form>
                  ` : ""}
                </div>
              </div>`
        }
        <div class="breakdown-note" style="margin-top:12px; padding-top:10px; border-top:1px solid var(--border);">
          <strong>Remote Access &amp; HTTPS:</strong> When accessing outside your home network, put Yield Engine behind <strong>Tailscale Serve</strong>, <strong>Nginx Proxy Manager</strong>, <strong>Caddy</strong>, or <strong>Cloudflare Tunnel</strong> so login cookies stay TLS-encrypted. Set <code>TRUSTED_PROXIES=&lt;proxy-ip-or-cidr&gt;</code> (for example your reverse proxy container IP) so <code>X-Forwarded-Proto: https</code> and client IPs are only trusted from that proxy.
        </div>
      </div>

      ${authLocked && !isReadOnly ? `
        <div class="card" id="users-mgmt-card">
          <div class="card-header">
            <div>
              <h3 class="card-title">User Accounts</h3>
              <p class="page-subtitle">Add a read-only viewer or secondary account with its own credentials and profile picture</p>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="users-add-btn">+ Add User</button>
          </div>
          <div class="user-list">
            ${usersRowsHtml || `<div class="empty-state">No users found.</div>`}
          </div>
        </div>
      ` : ""}
    `;
  } else if (activeSection === "events" && data) {
    const logsHtml = (data.logs || []).map((l) => {
      const badge = l.status === "success" ? "badge-green" : l.status === "warning" ? "badge-amber" : l.status === "error" ? "badge-red" : "badge-blue";
      let acctInfo = "—";
      try {
        const det = typeof l.details === "string" ? JSON.parse(l.details) : l.details;
        if (det && Array.isArray(det.accounts)) acctInfo = `${det.accounts.length}`;
        else if (det && det.updated !== undefined) acctInfo = `${det.updated} sym`;
      } catch { /* ignore */ }
      return `
        <tr>
          <td class="muted">${fmtRelativeTime(l.timestamp)} <span class="dim">(${new Date(l.timestamp).toLocaleTimeString()})</span></td>
          <td><span class="badge badge-gray">${escapeHtml(fmtSyncKind(l.kind))}</span></td>
          <td><span class="badge ${badge}">${escapeHtml(fmtSyncStatus(l.status))}</span></td>
          <td class="num">${escapeHtml(acctInfo)}</td>
          <td class="num muted">${l.duration_ms ? `${(l.duration_ms / 1000).toFixed(1)}s` : "—"}</td>
          <td>${escapeHtml(l.message)}</td>
        </tr>
      `;
    }).join("");

    sectionBodyHtml = `
      <div class="card" style="padding:0; overflow:hidden;">
        <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
          <div>
            <h3 class="card-title">Event Log</h3>
            <p class="page-subtitle">Latest 50 sync, backup, schedule, and authentication events</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead><tr><th>When</th><th>Type</th><th>Status</th><th class="num">Accounts</th><th class="num">Duration</th><th>Details</th></tr></thead>
            <tbody>${logsHtml || `<tr><td colspan="6" class="empty-state">No events logged yet.</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Settings</h1>
        <p class="page-subtitle">${escapeHtml(sectionMeta.subtitle)}</p>
      </div>
      ${headerActionsHtml}
    </div>
    ${subnavHtml}
    ${sectionBodyHtml}
  `;

  enhanceLiquidGlass(root);

  const reloadConn = async () => {
    if (!isCurrent()) return;
    try {
      await withPreservedFocus(root, () => renderConnections(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelectorAll("#settings-subnav button[data-settings-sec]").forEach((btn) => {
    btn.onclick = () => {
      const nextSec = btn.dataset.settingsSec;
      if (nextSec && nextSec !== state.settingsSection) {
        state.settingsSection = nextSec;
        reloadConn();
      }
    };
  });

  // --- Connections Section Listeners ---
  const syncBtn = root.querySelector("#conn-sync-btn");
  if (syncBtn) {
    syncBtn.onclick = async () => {
      syncBtn.disabled = true;
      syncBtn.textContent = "Syncing…";
      try {
        const res = await apiFetch("/api/sync", { method: "POST", body: { mode: "all" } });
        showSyncToast(res);
        await reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        await reloadConn();
      }
    };
  }

  const runQuotesRefresh = async (btn) => {
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = "Refreshing…";
    try {
      const res = await apiFetch("/api/sync", { method: "POST", body: { mode: "quotes" } });
      showSyncToast(res, "Quotes updated.");
      await reloadConn();
    } catch (err) {
      showToast(err.message, "error");
      await reloadConn();
    }
  };
  const topQuotesBtn = root.querySelector("#conn-quotes-btn");
  if (topQuotesBtn) topQuotesBtn.onclick = () => runQuotesRefresh(topQuotesBtn);
  const cardQuotesBtn = root.querySelector("#conn-quotes-card-btn");
  if (cardQuotesBtn) cardQuotesBtn.onclick = () => runQuotesRefresh(cardQuotesBtn);

  const schedForm = root.querySelector("#sched-form");
  if (schedForm) {
    schedForm.onsubmit = async (e) => {
      e.preventDefault();
      const timesEt = [root.querySelector("#sched-t1").value, root.querySelector("#sched-t2").value].filter(Boolean);
      try {
        await apiFetch("/api/connections/schedule", {
          method: "PUT",
          body: {
            enabled: root.querySelector("#sched-enabled").checked,
            weekdays_only: root.querySelector("#sched-weekdays").checked,
            times_et: timesEt,
            quote_refresh_interval_min: Number(root.querySelector("#sched-quote-interval").value),
          },
        });
        showToast("Sync schedule saved.", "success");
        await reloadConn();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  const claimForm = root.querySelector("#sf-claim-form");
  if (claimForm) {
    claimForm.onsubmit = async (e) => {
      e.preventDefault();
      const btn = root.querySelector("#sf-claim-btn");
      btn.disabled = true;
      btn.textContent = "Connecting…";
      try {
        const res = await apiFetch("/api/connections/simplefin/claim", {
          method: "POST",
          body: { setup_token: root.querySelector("#sf-token-input").value, auto_sync: true },
        });
        const syncStatus = String(res?.sync?.status || "").toLowerCase();
        const syncMsg = res?.sync?.results?.simplefin?.message || res?.sync?.message || "";
        if (syncStatus === "error" || syncStatus === "partial" || syncStatus === "warning") {
          showToast(
            `SimpleFIN connected, but initial sync reported an issue${syncMsg ? `: ${syncMsg}` : "."}`,
            "warn"
          );
        } else {
          showToast(syncMsg || "SimpleFIN connected!", "success");
        }
        await reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        if (btn.isConnected) {
          btn.disabled = false;
          btn.textContent = "Connect & Sync Now";
        }
      }
    };
  }

  const discBtn = root.querySelector("#sf-disconnect");
  if (discBtn) {
    discBtn.onclick = () => {
      openGlassSlideConfirm({
        title: "Disconnect SimpleFIN Bridge",
        message: "Local portfolio history stays intact, but automatic brokerage syncing will pause until you connect a new token.",
        slideLabel: "Slide to disconnect",
        confirmLabel: "Disconnecting…",
        tone: "danger",
        onConfirm: async () => {
          discBtn.disabled = true;
          try {
            await apiFetch("/api/connections/simplefin", { method: "DELETE" });
            showToast("SimpleFIN disconnected.", "info");
            await reloadConn();
          } catch (err) {
            showToast(err.message, "error");
            if (discBtn.isConnected) discBtn.disabled = false;
            throw err;
          }
        },
      });
    };
  }

  const sfToggle = root.querySelector("#sf-accts-toggle");
  if (sfToggle) {
    sfToggle.onclick = () => {
      showSfAccounts = !showSfAccounts;
      reloadConn();
    };
  }

  const saveAcctsBtn = root.querySelector("#sf-save-accts");
  if (saveAcctsBtn) {
    saveAcctsBtn.onclick = async () => {
      const cbs = Array.from(root.querySelectorAll(".sf-acct-cb:checked")).map((c) => c.value);
      saveAcctsBtn.disabled = true;
      try {
        await apiFetch("/api/connections/accounts", {
          method: "PUT",
          body: { selected_accounts: cbs },
        });
        showToast("Saved account selection. Click Sync Now to apply.", "success");
        await reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        if (saveAcctsBtn.isConnected) saveAcctsBtn.disabled = false;
      }
    };
  }

  const discoverBtn = root.querySelector("#sf-discover-btn");
  if (discoverBtn) {
    discoverBtn.onclick = async () => {
      discoverBtn.disabled = true;
      discoverBtn.textContent = "Discovering…";
      try {
        const res = await apiFetch("/api/sync", { method: "POST", body: { mode: "simplefin", discover_all: true } });
        showSyncToast(res, "Discovered SimpleFIN accounts.");
        await reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        await reloadConn();
      }
    };
  }

  // --- Market Data & News API Key Listeners ---
  const wireProviderControls = (provider, label) => {
    const inp = root.querySelector(`#mp-${provider}-key`);
    const testBtn = root.querySelector(`#mp-${provider}-test`);
    const saveBtn = root.querySelector(`#mp-${provider}-save`);
    const clearBtn = root.querySelector(`#mp-${provider}-clear`);
    const msgEl = root.querySelector(`#mp-${provider}-msg`);
    if (!inp || !testBtn || !saveBtn) return;

    testBtn.onclick = async () => {
      testBtn.disabled = true;
      testBtn.textContent = "Testing…";
      if (msgEl) {
        msgEl.className = "provider-test-msg muted";
        msgEl.textContent = `Testing ${label} API key…`;
      }
      try {
        const res = await apiFetch("/api/connections/market-providers/test", {
          method: "POST",
          body: { provider, api_key: inp.value.trim() || undefined },
        });
        if (msgEl) {
          msgEl.className = "provider-test-msg pos";
          msgEl.textContent = res.message || `${label} connected.`;
        }
        showToast(`${label} API check succeeded.`, "success");
        // Refresh badge/quota if testing saved key
        if (!inp.value.trim()) await reloadConn();
      } catch (err) {
        if (msgEl) {
          msgEl.className = "provider-test-msg neg";
          msgEl.textContent = err.message;
        }
        showToast(err.message, "error");
      } finally {
        if (testBtn.isConnected) {
          testBtn.disabled = false;
          testBtn.textContent = "Test";
        }
      }
    };

    saveBtn.onclick = async () => {
      const val = inp.value.trim();
      if (!val) {
        showToast(`Paste a ${label} API key before saving.`, "warn");
        return;
      }
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving…";
      try {
        const body = provider === "tiingo" ? { tiingo_api_key: val } : { finnhub_api_key: val };
        await apiFetch("/api/connections/market-providers", { method: "PUT", body });
        showToast(`${label} API key saved.`, "success");
        await reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        if (saveBtn.isConnected) {
          saveBtn.disabled = false;
          saveBtn.textContent = "Save";
        }
      }
    };

    if (clearBtn) {
      clearBtn.onclick = async () => {
        clearBtn.disabled = true;
        try {
          const body = provider === "tiingo" ? { tiingo_api_key: "" } : { finnhub_api_key: "" };
          await apiFetch("/api/connections/market-providers", { method: "PUT", body });
          showToast(`${label} API key cleared.`, "info");
          await reloadConn();
        } catch (err) {
          showToast(err.message, "error");
          if (clearBtn.isConnected) clearBtn.disabled = false;
        }
      };
    }
  };
  wireProviderControls("finnhub", "Finnhub");
  wireProviderControls("tiingo", "Tiingo");

  // --- CSV Import Section Listeners ---
  const importCsvBtn = root.querySelector("#conn-import-csv-btn");
  if (importCsvBtn && data) {
    importCsvBtn.onclick = () => openCsvImportModal(data.accounts, reloadConn);
  }

  const recBtn = root.querySelector("#conn-recompute-btn");
  if (recBtn) {
    recBtn.onclick = async () => {
      recBtn.disabled = true;
      recBtn.textContent = "Recomputing…";
      try {
        const res = await apiFetch("/api/positions/recompute-basis", { method: "POST", body: { force: false } });
        showToast(`FIFO matched ${res.stats.matched_positions} positions (${res.stats.partial_history_positions} partial).`, "info");
        await reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        if (recBtn.isConnected) {
          recBtn.disabled = false;
          recBtn.textContent = "Recompute FIFO";
        }
      }
    };
  }

  const bfBtn = root.querySelector("#conn-backfill-btn");
  if (bfBtn) {
    bfBtn.onclick = async () => {
      bfBtn.disabled = true;
      bfBtn.textContent = "Backfilling…";
      try {
        const res = await apiFetch("/api/snapshots/backfill", { method: "POST", body: { months: 24, fetch_prices: true } });
        showToast(res.message || "Snapshots reconstructed.", "success");
        await reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        if (bfBtn.isConnected) {
          bfBtn.disabled = false;
          bfBtn.textContent = "Backfill 24M Snapshots";
        }
      }
    };
  }

  // --- Users & Security Section Listeners ---
  const secInfoBtn = root.querySelector("#sec-info-btn");
  if (secInfoBtn) {
    secInfoBtn.onclick = () => {
      showSecTip = !showSecTip;
      reloadConn();
    };
  }

  let setupAvatarData = "";
  const setupForm = root.querySelector("#sec-setup-form");
  if (setupForm) {
    wireAvatarPicker({
      fileInput: root.querySelector("#setup-avatar-file"),
      previewEl: root.querySelector("#setup-avatar-preview"),
      removeBtn: root.querySelector("#setup-avatar-clear"),
      onChange: (val) => { setupAvatarData = val; },
    });

    setupForm.onsubmit = async (e) => {
      e.preventDefault();
      const user = root.querySelector("#sec-setup-user").value.trim();
      const displayName = root.querySelector("#sec-setup-display").value.trim();
      const pw = root.querySelector("#sec-setup-pw").value;
      const pw2 = root.querySelector("#sec-setup-pw2").value;
      if (pw.length < 8) {
        showToast("Password must be at least 8 characters.", "error");
        return;
      }
      if (pw !== pw2) {
        showToast("Passwords do not match.", "error");
        return;
      }
      const btn = root.querySelector("#sec-setup-btn");
      btn.disabled = true;
      try {
        await apiFetch("/api/auth/setup", {
          method: "POST",
          body: {
            username: user,
            display_name: displayName,
            password: pw,
            avatar_data: setupAvatarData,
          },
        });
        await refreshAuthStatus();
        showToast("Primary admin created — your dashboard is now protected.", "success");
        reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    };
  }

  let myAvatarData = authStatus.avatar_data || "";
  const profileForm = root.querySelector("#sec-profile-form");
  if (profileForm) {
    wireAvatarPicker({
      fileInput: root.querySelector("#my-avatar-file"),
      previewEl: root.querySelector("#my-avatar-preview"),
      removeBtn: root.querySelector("#my-avatar-clear"),
      onChange: (val) => { myAvatarData = val; },
    });

    profileForm.onsubmit = async (e) => {
      e.preventDefault();
      const btn = root.querySelector("#sec-profile-btn");
      btn.disabled = true;
      try {
        await apiFetch("/api/auth/profile", {
          method: "PUT",
          body: {
            display_name: root.querySelector("#my-display-name").value.trim(),
            avatar_data: myAvatarData,
          },
        });
        await refreshAuthStatus();
        showToast("Profile updated.", "success");
        reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    };
  }

  const revokeBtn = root.querySelector("#sec-revoke-btn");
  if (revokeBtn) {
    revokeBtn.onclick = async () => {
      try {
        const res = await apiFetch("/api/auth/revoke-sessions", { method: "POST", body: { include_current: false } });
        await refreshAuthStatus();
        showToast(`Signed out ${res.revoked || 0} other session(s).`, "info");
        reloadConn();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  const logoutBtn = root.querySelector("#sec-logout-btn");
  if (logoutBtn) {
    logoutBtn.onclick = async () => {
      try {
        await apiFetch("/api/auth/logout", { method: "POST" });
      } catch { /* ignore */ }
      state.auth = { ...state.auth, authenticated: false };
      await refreshAuthStatus();
      root.innerHTML = "";
      showAuthGate("Signed out. Enter your credentials to unlock.");
    };
  }

  const changeForm = root.querySelector("#sec-change-form");
  if (changeForm) {
    changeForm.onsubmit = async (e) => {
      e.preventDefault();
      const curPw = root.querySelector("#sec-cur-pw").value;
      const newUser = root.querySelector("#sec-new-user").value.trim();
      const newPw = root.querySelector("#sec-new-pw").value;
      const newPw2 = root.querySelector("#sec-new-pw2").value;
      if (newPw && newPw.length < 8) {
        showToast("New password must be at least 8 characters.", "error");
        return;
      }
      if (newPw !== newPw2) {
        showToast("New passwords do not match.", "error");
        return;
      }
      const btn = root.querySelector("#sec-change-btn");
      btn.disabled = true;
      try {
        await apiFetch("/api/auth/change-password", {
          method: "POST",
          body: {
            current_password: curPw,
            new_username: newUser,
            new_password: newPw || null,
          },
        });
        await refreshAuthStatus();
        showToast("Updated credentials and refreshed active session.", "success");
        reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    };
  }

  const disableForm = root.querySelector("#sec-disable-form");
  if (disableForm) {
    disableForm.onsubmit = async (e) => {
      e.preventDefault();
      const curPw = root.querySelector("#sec-dis-pw").value;
      const btn = root.querySelector("#sec-disable-btn");
      btn.disabled = true;
      try {
        await apiFetch("/api/auth/disable", { method: "POST", body: { current_password: curPw } });
        await refreshAuthStatus();
        showToast("Access lock disabled.", "info");
        reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    };
  }

  const openUserModal = (existingUser = null) => {
    const isEdit = Boolean(existingUser);
    let modalAvatar = existingUser?.avatar_data || "";
    const curRole = existingUser?.role || "readonly";
    openModal(
      isEdit ? `Edit User (@${existingUser.username})` : "Add User",
      `
        <form id="user-modal-form" style="display:flex; flex-direction:column; gap:14px;">
          <div class="profile-avatar-editor">
            ${renderAvatarEl(existingUser || { username: "U" }, "user-avatar-lg").replace('<div class="user-avatar', '<div id="um-avatar-preview" class="user-avatar')}
            <div style="display:flex; flex-direction:column; gap:6px;">
              <div style="font-size:13px; font-weight:600;">Profile Picture (optional)</div>
              <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
                <label class="btn btn-sm" style="cursor:pointer;">
                  Upload Photo
                  <input type="file" id="um-avatar-file" accept="image/png,image/jpeg,image/webp,image/gif" style="display:none;" />
                </label>
                <button type="button" class="btn btn-sm ${modalAvatar ? "" : "hidden"}" id="um-avatar-clear">Remove</button>
              </div>
            </div>
          </div>
          <div class="form-grid">
            <div class="form-field">
              <label for="um-username">Username (no spaces)</label>
              <input type="text" id="um-username" value="${escapeHtml(existingUser?.username || "")}" placeholder="e.g. viewer" minlength="2" maxlength="40" required />
            </div>
            <div class="form-field">
              <label for="um-display">Display Name (optional)</label>
              <input type="text" id="um-display" value="${escapeHtml(existingUser?.display_name || "")}" placeholder="e.g. Partner / Guest" maxlength="60" />
            </div>
            <div class="form-field full">
              <label for="um-role">Access Role</label>
              <select id="um-role">
                <option value="readonly" ${curRole === "readonly" ? "selected" : ""}>Read-Only (View dashboards &amp; export reports only)</option>
                <option value="admin" ${curRole === "admin" ? "selected" : ""}>Primary Admin (Full settings, sync, imports &amp; user management)</option>
              </select>
            </div>
            <div class="form-field">
              <label for="um-pw">${isEdit ? "New Password (leave blank to keep)" : "Password (min 8 characters)"}</label>
              <input type="password" id="um-pw" autocomplete="new-password" placeholder="${isEdit ? "Leave blank to keep current" : "At least 8 characters"}" ${isEdit ? "" : 'minlength="8" required'} />
            </div>
            <div class="form-field">
              <label for="um-pw2">Confirm Password</label>
              <input type="password" id="um-pw2" autocomplete="new-password" placeholder="Repeat password" ${isEdit ? "" : 'minlength="8" required'} />
            </div>
          </div>
          <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:4px;">
            <button type="button" class="btn" id="um-cancel">Cancel</button>
            <button type="submit" class="btn btn-primary" id="um-save">${isEdit ? "Save Changes" : "Create User"}</button>
          </div>
        </form>
      `,
      (body) => {
        wireAvatarPicker({
          fileInput: body.querySelector("#um-avatar-file"),
          previewEl: body.querySelector("#um-avatar-preview"),
          removeBtn: body.querySelector("#um-avatar-clear"),
          onChange: (val) => { modalAvatar = val; },
        });
        body.querySelector("#um-cancel").onclick = closeModal;
        body.querySelector("#user-modal-form").onsubmit = async (e) => {
          e.preventDefault();
          const username = body.querySelector("#um-username").value.trim();
          const displayName = body.querySelector("#um-display").value.trim();
          const role = body.querySelector("#um-role").value;
          const pw = body.querySelector("#um-pw").value;
          const pw2 = body.querySelector("#um-pw2").value;
          if (pw && pw.length < 8) {
            showToast("Password must be at least 8 characters.", "error");
            return;
          }
          if (pw !== pw2) {
            showToast("Passwords do not match.", "error");
            return;
          }
          const btn = body.querySelector("#um-save");
          btn.disabled = true;
          try {
            if (isEdit) {
              const payload = {
                username,
                display_name: displayName,
                role,
                avatar_data: modalAvatar,
              };
              if (pw) payload.password = pw;
              await apiFetch(`/api/users/${existingUser.id}`, { method: "PUT", body: payload });
              await refreshAuthStatus();
              showToast(`Updated user '${username}'.`, "success");
            } else {
              await apiFetch("/api/users", {
                method: "POST",
                body: {
                  username,
                  display_name: displayName,
                  role,
                  password: pw,
                  avatar_data: modalAvatar,
                },
              });
              showToast(`Created ${role} user '${username}'.`, "success");
            }
            closeModal();
            reloadConn();
          } catch (err) {
            showToast(err.message, "error");
            btn.disabled = false;
          }
        };
      }
    );
  };

  const addUserBtn = root.querySelector("#users-add-btn");
  if (addUserBtn) {
    addUserBtn.onclick = () => openUserModal(null);
  }

  root.querySelectorAll("button[data-user-edit]").forEach((btn) => {
    btn.onclick = () => {
      const uid = Number(btn.dataset.userEdit);
      const target = usersList.find((u) => Number(u.id) === uid);
      if (target) openUserModal(target);
    };
  });

  root.querySelectorAll("button[data-user-del]").forEach((btn) => {
    btn.onclick = () => {
      const uid = Number(btn.dataset.userDel);
      const target = usersList.find((u) => Number(u.id) === uid);
      if (!target) return;
      openGlassSlideConfirm({
        title: "Delete User Account",
        message: `Remove user "@${target.username}" and revoke all their active sessions?`,
        slideLabel: "Slide to delete",
        confirmLabel: "Deleting…",
        tone: "danger",
        onConfirm: async () => {
          try {
            await apiFetch(`/api/users/${uid}`, { method: "DELETE" });
            showToast(`Deleted user '@${target.username}'.`, "info");
            await reloadConn();
          } catch (err) {
            showToast(err.message, "error");
            throw err;
          }
        },
      });
    };
  });

  // --- Database Backups Section Listeners ---
  const bakInfoBtn = root.querySelector("#bak-info-btn");
  if (bakInfoBtn) {
    bakInfoBtn.onclick = () => {
      showBackupTip = !showBackupTip;
      reloadConn();
    };
  }

  const bakNowBtn = root.querySelector("#bak-now-btn");
  if (bakNowBtn) {
    bakNowBtn.onclick = async () => {
      bakNowBtn.disabled = true;
      bakNowBtn.textContent = "Backing up…";
      try {
        const res = await apiFetch("/api/backups", { method: "POST", body: {} });
        showToast(`Saved backup ${res?.backup?.filename || ""}`, "success");
        reloadConn();
      } catch (err) {
        showToast(err.message, "error");
        bakNowBtn.disabled = false;
        bakNowBtn.textContent = "Backup Now";
      }
    };
  }

  const bakForm = root.querySelector("#bak-settings-form");
  if (bakForm) {
    bakForm.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await apiFetch("/api/backups/settings", {
          method: "PUT",
          body: {
            enabled: root.querySelector("#bak-auto-cb").checked,
            retain_count: Number(root.querySelector("#bak-retain-inp").value || 14),
          },
        });
        showToast(
          `Saved backup policy${res?.pruned ? ` (pruned ${res.pruned} old)` : ""}.`,
          "success"
        );
        reloadConn();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  root.querySelectorAll("button[data-bak-restore]").forEach((btn) => {
    btn.onclick = () => {
      const fn = btn.dataset.bakRestore;
      openGlassSlideConfirm({
        title: "Restore Database Backup",
        message: `Restore database from "${fn}"? A safety snapshot will be created first. Note: users, settings, and API keys revert to the snapshot, and all active sign-in sessions will be cleared.`,
        slideLabel: "Slide to restore",
        confirmLabel: "Restoring…",
        tone: "warn",
        onConfirm: async () => {
          btn.disabled = true;
          btn.textContent = "Restoring…";
          try {
            const res = await apiFetch(`/api/backups/${encodeURIComponent(fn)}/restore`, { method: "POST", body: {} });
            await refreshAuthStatus();
            showToast(`Restored ${fn} (safety backup: ${res.safety_backup})`, "success");
            if ((state.auth?.enabled || state.auth?.setup_required) && !state.auth?.authenticated) {
              const viewRoot = document.getElementById("view-root");
              if (viewRoot) viewRoot.innerHTML = "";
              showAuthGate("Database restored — please sign in again to continue.");
              return;
            }
            await reloadConn();
          } catch (err) {
            showToast(err.message, "error");
            if (btn.isConnected) {
              btn.disabled = false;
              btn.textContent = "Restore";
            }
            throw err;
          }
        },
      });
    };
  });

  root.querySelectorAll("button[data-bak-del]").forEach((btn) => {
    btn.onclick = () => {
      const fn = btn.dataset.bakDel;
      openGlassSlideConfirm({
        title: "Delete Backup Snapshot",
        message: `Permanently delete backup snapshot "${fn}"? This cannot be undone.`,
        slideLabel: "Slide to delete",
        confirmLabel: "Deleting…",
        tone: "danger",
        onConfirm: async () => {
          try {
            await apiFetch(`/api/backups/${encodeURIComponent(fn)}`, { method: "DELETE" });
            showToast(`Deleted backup ${fn}.`, "info");
            await reloadConn();
          } catch (err) {
            showToast(err.message, "error");
            throw err;
          }
        },
      });
    };
  });
}
