// Global Cmd/Ctrl+K command palette for navigation, held ticker search, and quick actions
import {
  apiFetch,
  escapeHtml,
  fmtMoney,
  fmtPct,
  openAddTransactionModal,
  openCsvImportModal,
  openPositionModal,
  openSyncHistoryModal,
  renderCurrentTab,
  switchTab,
  syncBodyScrollLock,
} from "./app.js";
import {
  IconArrowsClockwise,
  IconArrowsLeftRight,
  IconArrowsOut,
  IconBookOpenText,
  IconCalculator,
  IconCalendarBlank,
  IconChartBar,
  IconChartLineUp,
  IconClockCounterClockwise,
  IconDownloadSimple,
  IconEye,
  IconGearSix,
  IconMagnifyingGlass,
  IconPlugsConnected,
  IconPulse,
  IconSquaresFour,
  IconStack,
  IconX,
} from "./icons.js";

const VIEWS = [
  // Overview
  { id: "dashboard", label: "Dashboard", hint: "Overview · Balance sheet, margin carry & sleeves", keywords: "overview home summary portfolio equity", icon: IconSquaresFour },
  { id: "reports", label: "Reports Board", hint: "Overview · Custom drag-and-drop visual board", keywords: "overview charts widgets analytics", icon: IconChartBar },
  { id: "performance", label: "Performance & Risk", lab: true, hint: "Overview · TWR, XIRR, benchmarks, Beta, Sharpe & drawdown", keywords: "overview lab snowball alpha sortino volatility heatmap", icon: IconPulse },
  // Portfolio
  { id: "positions", label: "Positions", hint: "Portfolio · Holdings, cost basis, House Money % & DRIP", keywords: "portfolio holdings stocks etfs", icon: IconStack },
  { id: "diversification", label: "Diversification & X-Ray", lab: true, hint: "Portfolio · Sectors, fees, look-through & ETF overlap", keywords: "portfolio lab snowball xray hhi expense ratio", icon: IconChartBar },
  { id: "rebalancer", label: "Rebalancer", lab: true, hint: "Portfolio · Target weights, drift bars & orders", keywords: "portfolio lab snowball rebalance drift topup", icon: IconArrowsLeftRight },
  // Income
  { id: "dividends", label: "Dividends", hint: "Income · Monthly progress, projections & by-symbol log", keywords: "income yield distributions drip", icon: IconCalendarBlank },
  { id: "calendar", label: "Calendar", hint: "Income · Scheduled & received payout calendar", keywords: "income dividend ex-date pay-date month", icon: IconCalendarBlank },
  { id: "tax", label: "Tax & Form 4952", hint: "Income · After-tax carry, brackets, MDIV & tax tags", keywords: "income tax 4952 mdiv roc qualified ordinary treasury", icon: IconBookOpenText },
  { id: "quality", label: "Quality & YoY", lab: true, hint: "Income · YoY monthly chart, DPS trend & health score", keywords: "income lab snowball safety consistency volatility", icon: IconChartLineUp },
  // Accounting
  { id: "cashflow", label: "Cash Flow", hint: "Accounting · Operating flow & margin velocity", keywords: "accounting spending net flow debt", icon: IconChartLineUp },
  { id: "monthclose", label: "Month Close", hint: "Accounting · Monthly equity bridge & checkpoints", keywords: "accounting reconcile waterfall statement", icon: IconPulse },
  { id: "transactions", label: "Transactions", hint: "Accounting · Buys, sells, interest, fees & CSV import", keywords: "accounting trades activity orders", icon: IconArrowsLeftRight },
  { id: "ledger", label: "Ledger", hint: "Accounting · Collapsible monthly reconciliation log", keywords: "accounting audit tags", icon: IconBookOpenText },
  // Plan
  { id: "allocator", label: "Paycheck Allocator", hint: "Plan · Bucket splits & payday buy checklist", keywords: "plan calculator paycheck orders", icon: IconCalculator },
  { id: "watchlist", label: "Watchlist", hint: "Plan · 52-week dip scanner & ETF watchlist", keywords: "plan scanner sparklines etfs", icon: IconMagnifyingGlass },
  { id: "forecast", label: "Forecast & Goals", lab: true, hint: "Plan · 1–40Y DRIP compounding & FIRE goal tracker", keywords: "plan lab snowball fire retirement passive income", icon: IconChartLineUp },
  // Settings
  { id: "connections", label: "Settings & Connections", hint: "SimpleFIN sync, backups & access lock", keywords: "settings auth backup sync", icon: IconPlugsConnected },
];

const QUICK_ACTIONS = [
  { id: "sync", label: "Sync All Data", hint: "Refresh SimpleFIN & live quotes", keywords: "refresh fetch update", icon: IconArrowsClockwise },
  { id: "csv", label: "Import CSV", hint: "Upload broker activity CSV", keywords: "robinhood upload basis", icon: IconDownloadSimple },
  { id: "tx", label: "Add Transaction", hint: "Record manual cash flow or trade", keywords: "new contribution interest dividend", icon: IconArrowsLeftRight },
  { id: "history", label: "View Sync History", hint: "Recent SimpleFIN & quote runs", keywords: "logs runs timing", icon: IconClockCounterClockwise },
  { id: "privacy", label: "Toggle Privacy Mode", hint: "Mask or show dollar balances", keywords: "hide mask blur balances", icon: IconEye },
  { id: "wide", label: "Toggle Full-Width Layout", hint: "Expand or constrain page width", keywords: "ultrawide layout", icon: IconArrowsOut },
  { id: "settings", label: "Open Settings & Connections", hint: "Manage sync schedule & backups", keywords: "gear preferences", icon: IconGearSix },
];

const CACHE_TTL_MS = 60_000;
let cachedPositions = null;
let cachedPositionsAt = 0;
let cachedAccounts = null;
let cachedAccountsAt = 0;

let overlayEl = null;
let inputEl = null;
let listEl = null;
let isOpen = false;
let query = "";
let activeIdx = 0;
let renderedItems = [];
let keydownBound = false;

async function ensurePositions({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedPositions && now - cachedPositionsAt < CACHE_TTL_MS) {
    return cachedPositions;
  }
  try {
    const data = await apiFetch("/api/positions?account_id=all&include_closed=0");
    cachedPositions = Array.isArray(data?.positions) ? data.positions : [];
    cachedPositionsAt = Date.now();
  } catch {
    cachedPositions = cachedPositions || [];
  }
  return cachedPositions;
}

async function ensureAccounts() {
  const now = Date.now();
  if (cachedAccounts && now - cachedAccountsAt < CACHE_TTL_MS) {
    return cachedAccounts;
  }
  try {
    const data = await apiFetch("/api/dashboard?account_id=all");
    cachedAccounts = Array.isArray(data?.accounts) ? data.accounts : [];
    cachedAccountsAt = Date.now();
  } catch {
    cachedAccounts = cachedAccounts || [];
  }
  return cachedAccounts;
}

function mountPaletteShell() {
  overlayEl = document.getElementById("cmd-palette-overlay");
  if (!overlayEl) {
    overlayEl = document.createElement("div");
    overlayEl.id = "cmd-palette-overlay";
    overlayEl.className = "modal-overlay cmd-overlay hidden";
    overlayEl.setAttribute("role", "dialog");
    overlayEl.setAttribute("aria-modal", "true");
    overlayEl.setAttribute("aria-label", "Command palette");
    document.body.appendChild(overlayEl);
  }
  if (!overlayEl.dataset.mounted) {
    overlayEl.innerHTML = `
      <div class="modal-card cmd-card">
        <div class="cmd-input-row">
          <span class="cmd-search-icon">${IconMagnifyingGlass({ size: 20 })}</span>
          <input id="cmd-palette-input" class="cmd-input" type="text" placeholder="Jump to view, search holding symbol, or run action..." autocomplete="off" spellcheck="false" aria-label="Search views, holdings, and actions" />
          <button type="button" id="cmd-palette-close" class="icon-btn" aria-label="Close command palette">
            ${IconX({ size: 16 })}
          </button>
        </div>
        <div id="cmd-palette-list" class="cmd-list" role="listbox" aria-label="Command palette results"></div>
        <div class="cmd-footer">
          <span>Arrows to navigate</span>
          <span>Enter to select</span>
          <span>Esc to close</span>
        </div>
      </div>
    `;
    overlayEl.dataset.mounted = "1";
    let backdropDown = false;
    overlayEl.addEventListener("mousedown", (e) => {
      backdropDown = e.target === overlayEl;
    });
    overlayEl.addEventListener("click", (e) => {
      if (e.target === overlayEl && backdropDown) closeCommandPalette();
      backdropDown = false;
    });
    document.getElementById("cmd-palette-close")?.addEventListener("click", closeCommandPalette);
  }
  inputEl = document.getElementById("cmd-palette-input");
  listEl = document.getElementById("cmd-palette-list");
  if (inputEl && !inputEl.dataset.bound) {
    inputEl.dataset.bound = "1";
    inputEl.addEventListener("input", () => {
      query = inputEl.value;
      activeIdx = 0;
      renderResults();
    });
    inputEl.addEventListener("keydown", handleInputKeydown);
  }
}

function filterItems(qRaw) {
  const q = qRaw.trim().toLowerCase();
  const matchText = (text) => !q || String(text || "").toLowerCase().includes(q);

  const views = VIEWS.filter((v) => matchText(`${v.label} ${v.hint} ${v.keywords}`)).map((v) => ({
    kind: "view",
    id: v.id,
    label: v.label,
    lab: Boolean(v.lab),
    hint: v.hint,
    iconHtml: v.icon({ size: 16 }),
    run: () => switchTab(v.id),
  }));

  const posSource = cachedPositions || [];
  const holdings = posSource
    .filter((p) => matchText(`${p.symbol} ${p.name || ""} ${p.sleeve || ""}`))
    .slice(0, q ? 8 : 5)
    .map((p) => {
      const chg = p.day_change_pct;
      const chgCls = chg === null || chg === undefined ? "muted" : chg >= 0 ? "pos" : "neg";
      const chgStr = chg === null || chg === undefined ? "" : fmtPct(chg, { signed: true });
      return {
        kind: "holding",
        id: p.symbol,
        label: p.symbol,
        hint: p.name || p.sleeve || "Holding",
        metaHtml: `<span class="num">${fmtMoney(p.market_value)}</span>${chgStr ? `<span class="num ${chgCls}">${chgStr}</span>` : ""}`,
        iconHtml: IconStack({ size: 16 }),
        run: () => openPositionModal(p.symbol, () => renderCurrentTab({ reuseData: false })),
      };
    });

  const actions = QUICK_ACTIONS.filter((a) => matchText(`${a.label} ${a.hint} ${a.keywords}`)).map((a) => ({
    kind: "action",
    id: a.id,
    label: a.label,
    hint: a.hint,
    iconHtml: a.icon({ size: 16 }),
    run: async () => {
      if (a.id === "sync") document.getElementById("btn-sync-all")?.click();
      else if (a.id === "privacy") document.getElementById("btn-privacy")?.click();
      else if (a.id === "wide") document.getElementById("btn-wide")?.click();
      else if (a.id === "history") openSyncHistoryModal();
      else if (a.id === "settings") switchTab("connections");
      else if (a.id === "csv") {
        const accounts = await ensureAccounts();
        openCsvImportModal(accounts, () => renderCurrentTab({ reuseData: false }));
      } else if (a.id === "tx") {
        const accounts = await ensureAccounts();
        openAddTransactionModal("Contribution", accounts, () => renderCurrentTab({ reuseData: false }));
      }
    },
  }));

  return { views, holdings, actions };
}

function renderResults() {
  if (!listEl) return;
  const { views, holdings, actions } = filterItems(query);
  const groups = [];
  if (holdings.length > 0 && query.trim()) {
    groups.push({ title: "Holdings", items: holdings });
  }
  if (views.length > 0) {
    groups.push({ title: "Views", items: views });
  }
  if (holdings.length > 0 && !query.trim()) {
    groups.push({ title: "Holdings", items: holdings });
  }
  if (actions.length > 0) {
    groups.push({ title: "Actions", items: actions });
  }

  renderedItems = [];
  if (groups.length === 0) {
    listEl.innerHTML = `<div class="cmd-empty">No matching views, holdings, or actions for "${escapeHtml(query.trim())}"</div>`;
    return;
  }

  const html = groups
    .map((grp) => {
      const rows = grp.items
        .map((item) => {
          const idx = renderedItems.length;
          renderedItems.push(item);
          const isAct = idx === activeIdx;
          return `
            <button type="button" class="cmd-item ${isAct ? "is-active" : ""}" data-cmd-idx="${idx}" role="option" aria-selected="${isAct ? "true" : "false"}">
              <span class="cmd-item-icon">${item.iconHtml}</span>
              <span class="cmd-item-text">
                <span class="cmd-item-title">${escapeHtml(item.label)}${item.lab ? ` <span class="subnav-lab-pill">LAB</span>` : ""}</span>
                <span class="cmd-item-hint">${escapeHtml(item.hint)}</span>
              </span>
              ${item.metaHtml ? `<span class="cmd-item-meta">${item.metaHtml}</span>` : ""}
            </button>
          `;
        })
        .join("");
      return `
        <div class="cmd-group">
          <div class="cmd-group-label">${escapeHtml(grp.title)}</div>
          ${rows}
        </div>
      `;
    })
    .join("");

  listEl.innerHTML = html;
  listEl.querySelectorAll(".cmd-item").forEach((btn) => {
    btn.addEventListener("mouseenter", () => {
      const idx = Number(btn.dataset.cmdIdx);
      if (!Number.isNaN(idx) && idx !== activeIdx) {
        activeIdx = idx;
        updateActiveHighlight({ scrollIntoView: false });
      }
    });
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.cmdIdx);
      executeItem(idx);
    });
  });
}

function updateActiveHighlight({ scrollIntoView = true } = {}) {
  if (!listEl) return;
  const nodes = listEl.querySelectorAll(".cmd-item");
  nodes.forEach((n) => {
    const idx = Number(n.dataset.cmdIdx);
    const active = idx === activeIdx;
    n.classList.toggle("is-active", active);
    n.setAttribute("aria-selected", active ? "true" : "false");
    if (active && scrollIntoView && listEl) {
      const elTop = n.offsetTop;
      const elBottom = elTop + n.offsetHeight;
      if (elTop < listEl.scrollTop) {
        listEl.scrollTop = Math.max(0, elTop - 8);
      } else if (elBottom > listEl.scrollTop + listEl.clientHeight) {
        listEl.scrollTop = elBottom - listEl.clientHeight + 8;
      }
    }
  });
}

function executeItem(idx) {
  const item = renderedItems[idx];
  if (!item) return;
  closeCommandPalette();
  item.run();
}

function handleInputKeydown(e) {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (renderedItems.length > 0) {
      activeIdx = (activeIdx + 1) % renderedItems.length;
      updateActiveHighlight();
    }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (renderedItems.length > 0) {
      activeIdx = (activeIdx - 1 + renderedItems.length) % renderedItems.length;
      updateActiveHighlight();
    }
  } else if (e.key === "Enter") {
    e.preventDefault();
    executeItem(activeIdx);
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeCommandPalette();
  }
}

export function openCommandPalette() {
  const authGate = document.getElementById("auth-gate");
  if (authGate && !authGate.classList.contains("hidden")) return;
  mountPaletteShell();
  query = "";
  activeIdx = 0;
  if (inputEl) inputEl.value = "";
  isOpen = true;
  overlayEl.classList.remove("hidden");
  renderResults();
  overlayEl.classList.add("is-open");
  syncBodyScrollLock();
  requestAnimationFrame(() => {
    inputEl?.focus({ preventScroll: true });
  });
  ensurePositions().then(() => {
    if (isOpen) renderResults();
  });
}

export function closeCommandPalette() {
  if (!overlayEl || !isOpen) return;
  isOpen = false;
  overlayEl.classList.remove("is-open");
  syncBodyScrollLock();
  setTimeout(() => {
    if (!isOpen) overlayEl.classList.add("hidden");
  }, 160);
}

export function initCommandPalette() {
  const triggerBtn = document.getElementById("btn-cmd-palette");
  if (triggerBtn && !triggerBtn.dataset.bound) {
    triggerBtn.dataset.bound = "1";
    triggerBtn.addEventListener("click", () => openCommandPalette());
  }
  if (!keydownBound) {
    keydownBound = true;
    document.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (isOpen) closeCommandPalette();
        else openCommandPalette();
      } else if (e.key === "Escape" && isOpen) {
        e.preventDefault();
        closeCommandPalette();
      }
    });
  }
}
