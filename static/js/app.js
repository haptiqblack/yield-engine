// Core SPA state, API helpers, formatters, modals, and tab router

import { renderDashboard } from "./views/dashboard.js";
import { renderPositions } from "./views/positions.js";
import { renderTransactions } from "./views/transactions.js";
import { renderCashFlow } from "./views/cashflow.js";
import { renderDividends } from "./views/dividends.js";
import { renderMonthClose } from "./views/monthclose.js";
import { renderLedger } from "./views/ledger.js";
import { renderReports } from "./views/reports.js";
import { renderCalculator } from "./views/calculator.js";
import { renderExperimentalView } from "./views/experimental.js";
import { renderConnections } from "./views/connections.js";
import { hideTooltip } from "./charts.js";
import { initCommandPalette } from "./command-palette.js";
import { enhanceLiquidGlass, initLiquidGlass, syncNavLenses, syncSegmentedLens } from "./liquid-glass.js";
import {
  IconArrowsIn,
  IconArrowsOut,
  IconEye,
  IconEyeSlash,
  IconLockSimple,
  IconLockSimpleOpen,
} from "./icons.js";

export const NAV_CATEGORIES = [
  {
    id: "overview",
    label: "Overview",
    defaultSub: "dashboard",
    items: [
      { id: "dashboard", label: "Dashboard", hint: "Balance sheet, margin carry & sleeves", keywords: "home summary portfolio equity" },
      { id: "reports", label: "Reports Board", hint: "Custom drag-and-drop visual board", keywords: "charts widgets command board" },
      { id: "performance", label: "Performance & Risk", lab: true, hint: "TWR, XIRR, benchmarks, Beta, Sharpe & drawdown", keywords: "lab snowball alpha sortino volatility heatmap" },
    ],
  },
  {
    id: "portfolio",
    label: "Portfolio",
    defaultSub: "positions",
    items: [
      { id: "positions", label: "Positions", hint: "Holdings, cost basis, House Money % & DRIP", keywords: "holdings stocks etfs" },
      { id: "diversification", label: "Diversification & X-Ray", lab: true, hint: "Asset class, sector, fees, look-through & overlap", keywords: "lab snowball xray concentration hhi expense ratio" },
      { id: "rebalancer", label: "Rebalancer", lab: true, hint: "Target weights, drift bars & trade orders", keywords: "lab snowball rebalance drift topup" },
    ],
  },
  {
    id: "income",
    label: "Income",
    defaultSub: "dividends",
    items: [
      { id: "dividends", label: "Dividends", hint: "Monthly progress, projections & by-symbol log", keywords: "yield distributions drip payout" },
      { id: "calendar", label: "Calendar", hint: "Scheduled & received payout calendar", keywords: "ex-date pay-date month" },
      { id: "tax", label: "Tax & Form 4952", hint: "After-tax carry, brackets, MDIV & tax tags", keywords: "4952 mdiv roc qualified ordinary treasury" },
      { id: "quality", label: "Quality & YoY", lab: true, hint: "YoY monthly chart, DPS trend & health score", keywords: "lab snowball safety consistency volatility" },
    ],
  },
  {
    id: "accounting",
    label: "Accounting",
    defaultSub: "cashflow",
    items: [
      { id: "cashflow", label: "Cash Flow", hint: "Operating income, outflows & margin velocity", keywords: "spending net flow debt" },
      { id: "monthclose", label: "Month Close", hint: "Equity change waterfall & checkpoints", keywords: "reconcile statement bridge" },
      { id: "transactions", label: "Transactions", hint: "Buys, sells, interest, fees & CSV import", keywords: "trades activity orders" },
      { id: "ledger", label: "Ledger", hint: "Collapsible monthly reconciliation log", keywords: "audit accounting tags" },
    ],
  },
  {
    id: "plan",
    label: "Plan",
    defaultSub: "allocator",
    items: [
      { id: "allocator", label: "Paycheck Allocator", hint: "Bucket splits & payday buy checklist", keywords: "calculator paycheck orders" },
      { id: "watchlist", label: "Watchlist", hint: "52-week dip scanner & ETF watchlist", keywords: "scanner sparklines etfs" },
      { id: "forecast", label: "Forecast & Goals", lab: true, hint: "1–40Y DRIP compounding & FIRE goal tracker", keywords: "lab snowball fire retirement passive income" },
    ],
  },
];

const NAV_CAT_MAP = new Map(NAV_CATEGORIES.map((c) => [c.id, c]));
const SUBTAB_TO_CAT = new Map();
for (const cat of NAV_CATEGORIES) {
  for (const item of cat.items) {
    SUBTAB_TO_CAT.set(item.id, cat.id);
  }
}

const LEGACY_ALIASES = {
  calculator: "allocator",
  experimental: "performance",
};

const NAV_MEMORY_KEY = "ye_nav_memory_v1";
const ACCT_MEMORY_KEY = "ye_account_id";

function loadNavMemory() {
  const fallback = {
    lastCategory: "overview",
    lastSubTab: Object.fromEntries(NAV_CATEGORIES.map((c) => [c.id, c.defaultSub])),
  };
  try {
    const raw = localStorage.getItem(NAV_MEMORY_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    const out = { ...fallback, lastSubTab: { ...fallback.lastSubTab } };
    if (parsed?.lastCategory && NAV_CAT_MAP.has(parsed.lastCategory)) {
      out.lastCategory = parsed.lastCategory;
    }
    if (parsed?.lastSubTab && typeof parsed.lastSubTab === "object") {
      for (const cat of NAV_CATEGORIES) {
        const val = parsed.lastSubTab[cat.id];
        if (val && cat.items.some((it) => it.id === val)) {
          out.lastSubTab[cat.id] = val;
        }
      }
    }
    return out;
  } catch {
    return fallback;
  }
}

const navMemory = loadNavMemory();

function saveNavMemory() {
  try {
    localStorage.setItem(NAV_MEMORY_KEY, JSON.stringify(navMemory));
  } catch { /* ignore */ }
}

function loadSavedAccountId() {
  try {
    return localStorage.getItem(ACCT_MEMORY_KEY) || "all";
  } catch {
    return "all";
  }
}

function persistAccountId(val) {
  try {
    localStorage.setItem(ACCT_MEMORY_KEY, String(val || "all"));
  } catch { /* ignore */ }
}

const _initialAccountId = loadSavedAccountId();
let _accountIdInternal = _initialAccountId;

export const state = {
  category: navMemory.lastCategory,
  tab: navMemory.lastSubTab[navMemory.lastCategory] || "dashboard",
  settingsSection: "connections",
  get accountId() {
    return _accountIdInternal;
  },
  set accountId(val) {
    _accountIdInternal = String(val || "all");
    persistAccountId(_accountIdInternal);
  },
  sleeveFilter: "all",
  privacy: localStorage.getItem("rh_privacy") === "1",
  wide: localStorage.getItem("rh_wide") === "1",
  logoStyle: localStorage.getItem("ye_logo_style") === "solid" ? "solid" : "dark",
  renderSeq: 0,
  syncMeta: {
    last_sync: null,
    last_market_sync: null,
    has_relevant_warnings: false,
  },
  auth: {
    enabled: false,
    authenticated: true,
    user_id: null,
    username: null,
    display_name: "",
    role: "admin",
    avatar_data: "",
    active_sessions: 0,
  },
};

export function openSettingsSection(section = "connections") {
  state.settingsSection = section || "connections";
  switchTab("connections");
}

const SLEEVE_OPTIONS = [
  "Monthly Income",
  "Weekly Income",
  "T-Bill Collateral",
  "Core Growth",
  "Individual Stocks",
];

const TAX_TAG_OPTIONS = ["ROC / 1256", "Qualified", "Ordinary", "Treasury"];

const TABS = {
  dashboard: renderDashboard,
  reports: renderReports,
  performance: (root, opts) => renderExperimentalView(root, { ...opts, subTab: "performance" }),
  positions: renderPositions,
  diversification: (root, opts) => renderExperimentalView(root, { ...opts, subTab: "diversification" }),
  rebalancer: (root, opts) => renderExperimentalView(root, { ...opts, subTab: "rebalancer" }),
  dividends: (root, opts) => renderDividends(root, { ...opts, mode: "overview" }),
  calendar: (root, opts) => renderDividends(root, { ...opts, mode: "calendar" }),
  tax: (root, opts) => renderDividends(root, { ...opts, mode: "tax" }),
  quality: (root, opts) => renderExperimentalView(root, { ...opts, subTab: "divquality" }),
  cashflow: renderCashFlow,
  monthclose: renderMonthClose,
  transactions: renderTransactions,
  ledger: renderLedger,
  allocator: (root, opts) => renderCalculator(root, { ...opts, section: "allocator" }),
  watchlist: (root, opts) => renderCalculator(root, { ...opts, section: "watchlist" }),
  forecast: (root, opts) => renderExperimentalView(root, { ...opts, subTab: "forecast" }),
  connections: renderConnections,
};

function resolveRoute(rawInput) {
  const clean = String(rawInput || "").replace(/^#/, "").trim().toLowerCase();
  if (!clean) return null;
  if (clean === "connections" || clean === "settings") {
    return { category: "connections", tab: "connections" };
  }
  if (clean.includes("/")) {
    const [rawCat, rawSub] = clean.split("/", 2);
    const catId = rawCat.trim();
    const subId = LEGACY_ALIASES[rawSub?.trim()] || rawSub?.trim();
    if (catId === "connections" || catId === "settings") {
      return { category: "connections", tab: "connections" };
    }
    const catObj = NAV_CAT_MAP.get(catId);
    if (catObj) {
      if (subId && catObj.items.some((it) => it.id === subId)) {
        return { category: catObj.id, tab: subId };
      }
      const remembered = navMemory.lastSubTab[catObj.id];
      return { category: catObj.id, tab: catObj.items.some((it) => it.id === remembered) ? remembered : catObj.defaultSub };
    }
    if (subId && SUBTAB_TO_CAT.has(subId)) {
      return { category: SUBTAB_TO_CAT.get(subId), tab: subId };
    }
    return null;
  }
  const aliased = LEGACY_ALIASES[clean] || clean;
  if (NAV_CAT_MAP.has(aliased)) {
    const catObj = NAV_CAT_MAP.get(aliased);
    const remembered = navMemory.lastSubTab[aliased];
    return { category: aliased, tab: catObj.items.some((it) => it.id === remembered) ? remembered : catObj.defaultSub };
  }
  if (SUBTAB_TO_CAT.has(aliased)) {
    return { category: SUBTAB_TO_CAT.get(aliased), tab: aliased };
  }
  return null;
}

function renderCategorySubnav(prevCategory) {
  const wrap = document.getElementById("category-subnav-wrap");
  const nav = document.getElementById("category-subnav");
  if (!wrap || !nav) return;

  const catObj = NAV_CAT_MAP.get(state.category);
  if (!catObj) {
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden");

  const existingCat = nav.dataset.catId || "";
  if (existingCat !== catObj.id || !nav.querySelector("button[data-subtab]")) {
    nav.dataset.catId = catObj.id;
    nav.innerHTML = catObj.items
      .map((item) => {
        const active = item.id === state.tab;
        return `<button type="button" role="tab" aria-selected="${active ? "true" : "false"}" data-subtab="${escapeHtml(item.id)}" class="${active ? "active" : ""}"><span>${escapeHtml(item.label)}</span>${item.lab ? `<span class="subnav-lab-pill">LAB</span>` : ""}</button>`;
      })
      .join("");
    nav.querySelectorAll("button[data-subtab]").forEach((btn) => {
      btn.onclick = () => switchTab(btn.dataset.subtab);
    });
    delete nav.dataset.lgMounted;
    syncSegmentedLens(nav, { immediate: true });
  } else {
    nav.querySelectorAll("button[data-subtab]").forEach((btn) => {
      const active = btn.dataset.subtab === state.tab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    syncSegmentedLens(nav, { immediate: prevCategory !== catObj.id });
  }
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function fmtMoney(val, { signed = false, decimals = 2 } = {}) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
  if (state.privacy) return "•••••";
  const num = Number(val);
  const abs = Math.abs(num).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  if (num < 0) return `-$${abs}`;
  if (signed && num > 0) return `+$${abs}`;
  return `$${abs}`;
}

export function fmtPct(val, { signed = false } = {}) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
  const num = Number(val);
  const abs = Math.abs(num).toFixed(2);
  if (num < 0) return `-${abs}%`;
  if (signed && num > 0) return `+${abs}%`;
  return `${abs}%`;
}

export function fmtQty(val) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
  const num = Number(val);
  return num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

export function fmtDateShort(iso) {
  if (!iso) return "—";
  const s = String(iso).slice(0, 10);
  const parts = s.split("-");
  if (parts.length !== 3) return s;
  const dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function todayEasternIso() {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch { /* fallback below */ }
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export function beginViewRender(tabName) {
  const mySeq = ++state.renderSeq;
  return {
    mySeq,
    isCurrent: () => mySeq === state.renderSeq && state.tab === tabName,
  };
}

export function fmtSyncKind(kind) {
  const map = {
    simplefin: "SimpleFIN",
    simplefin_claim: "SimpleFIN",
    market_data: "Market Quotes",
    csv_import: "CSV Import",
    backup: "Backup",
    scheduler: "Scheduler",
    auth: "Security",
    seed: "Seed",
  };
  const key = String(kind || "").trim().toLowerCase();
  return map[key] || (kind ? String(kind).replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "—");
}

export function fmtSyncStatus(status) {
  const key = String(status || "").trim().toLowerCase();
  if (!key) return "—";
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function fmtRelativeTime(iso) {
  if (!iso) return "Never";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return `${days}d ago`;
}

export function typeBadgeClass(txType) {
  switch (txType) {
    case "Stock Purchase":
    case "Tax":
    case "Debit Card":
      return "badge-red";
    case "Dividend":
    case "Capital Gain Distribution":
    case "Contribution":
      return "badge-green";
    case "Dividend Reinvestment":
      return "badge-cyan";
    case "Withdrawal":
    case "Margin Interest":
    case "Fee":
      return "badge-amber";
    case "Stock Sale":
    case "Transfer":
      return "badge-blue";
    case "Interest":
    case "Options":
      return "badge-purple";
    default:
      return "badge-gray";
  }
}

export function cadenceBadgeClass(cadence) {
  switch ((cadence || "").toLowerCase()) {
    case "weekly":
      return "badge-green";
    case "monthly":
      return "badge-blue";
    case "quarterly":
      return "badge-purple";
    case "semi-annual":
    case "annual":
      return "badge-amber";
    default:
      return "badge-gray";
  }
}

export function sleeveBadgeClass(sleeve) {
  switch (sleeve) {
    case "Monthly Income":
      return "badge-blue";
    case "Weekly Income":
      return "badge-purple";
    case "T-Bill Collateral":
      return "badge-green";
    case "Core Growth":
      return "badge-cyan";
    case "Individual Stocks":
      return "badge-amber";
    default:
      return "badge-gray";
  }
}

export function taxTagBadgeClass(tag) {
  switch (tag) {
    case "ROC / 1256":
      return "badge-green";
    case "Qualified":
      return "badge-blue";
    case "Ordinary":
      return "badge-amber";
    case "Treasury":
      return "badge-cyan";
    default:
      return "badge-gray";
  }
}

export async function withPreservedFocus(root, fn) {
  const scrollY = scrollLocked ? lockedScrollY : window.scrollY;
  const active = document.activeElement;
  const overlayOpen = hasBlockingOverlayOpen();
  const activeId = !overlayOpen && active && root && root.contains(active) ? active.id : "";
  const selStart = active && typeof active.selectionStart === "number" ? active.selectionStart : null;
  const selEnd = active && typeof active.selectionEnd === "number" ? active.selectionEnd : null;
  const prevMinH = root ? root.style.minHeight : "";
  if (root && root.offsetHeight > 0) {
    root.style.minHeight = `${root.offsetHeight}px`;
  }
  try {
    await fn();
  } finally {
    if (root) {
      requestAnimationFrame(() => {
        if (root.isConnected) root.style.minHeight = prevMinH;
      });
    }
  }
  if (!hasBlockingOverlayOpen()) {
    if (activeId && root) {
      const next = root.querySelector(`#${CSS.escape(activeId)}`);
      if (next) {
        next.focus({ preventScroll: true });
        if (selStart !== null && typeof next.setSelectionRange === "function") {
          try {
            next.setSelectionRange(selStart, selEnd ?? selStart);
          } catch {
            /* ignore non-text inputs */
          }
        }
      }
    }
    window.scrollTo({ top: scrollY, behavior: "instant" });
  }
}

export function showToast(message, variant = "info") {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast ${variant}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.classList.add("toast-leaving");
    setTimeout(() => el.remove(), 180);
  }, 4320);
}

export function showSyncToast(res, fallbackMsg = "Sync finished.") {
  const sfMsg = String(res?.results?.simplefin?.message || "").trim();
  const qMsg = String(res?.results?.market_data?.message || "").trim();
  const parts = [];
  if (sfMsg) parts.push(sfMsg);
  if (qMsg && !parts.includes(qMsg)) parts.push(qMsg);
  const msg = parts.join("; ") || String(res?.message || "").trim() || fallbackMsg;
  const st = String(res?.status || "").toLowerCase();
  const variant = st === "error"
    ? "error"
    : (st === "partial" || st === "warning" || st === "busy")
      ? "warn"
      : "success";
  showToast(msg, variant);
}

export async function apiFetch(url, options = {}) {
  const opts = { ...options };
  const method = String(opts.method || "GET").toUpperCase();
  opts.headers = { ...(opts.headers || {}) };
  if (method === "POST" || method === "PUT" || method === "DELETE") {
    opts.headers["X-Requested-With"] = "YieldEngine";
  }
  if (opts.body && typeof opts.body !== "string") {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.body);
  }
  const resp = await fetch(url, opts);
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!resp.ok) {
    if (resp.status === 401 && data?.auth_required) {
      const setupReq = Boolean(data?.setup_required);
      state.auth = {
        ...state.auth,
        enabled: !setupReq,
        authenticated: false,
        setup_required: setupReq,
        setup_token_required: Boolean(data?.setup_token_required),
      };
      updateAuthUI();
      showAuthGate(
        setupReq
          ? ""
          : "Session expired or signed out. Please sign in to continue."
      );
    }
    throw new Error(data?.error || `HTTP ${resp.status}`);
  }
  return data;
}

let modalCloseTimer = null;
let modalOpenSeq = 0;
let modalReturnFocusEl = null;
let scrollLocked = false;
let lockedScrollY = 0;
let scrollGuardCleanup = null;

function hasBlockingOverlayOpen() {
  const overlay = document.getElementById("modal-overlay");
  const cmd = document.getElementById("cmd-palette-overlay");
  const sheet = document.getElementById("mobile-more-sheet");
  const gate = document.getElementById("auth-gate");
  return Boolean(
    (overlay && overlay.classList.contains("is-open"))
    || (cmd && cmd.classList.contains("is-open"))
    || (sheet && sheet.classList.contains("is-open"))
    || (gate && !gate.classList.contains("hidden"))
  );
}

function canScrollInDirection(el, deltaY) {
  if (!el || el === document.body || el === document.documentElement) return false;
  const style = window.getComputedStyle(el);
  const oy = style.overflowY;
  if ((oy === "auto" || oy === "scroll" || oy === "overlay") && el.scrollHeight > el.clientHeight + 1) {
    if (deltaY < 0 && el.scrollTop > 0) return true;
    if (deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
  }
  return false;
}

function findScrollableAncestorInsideOverlay(target, deltaY) {
  const overlayRoot = target?.closest?.("#modal-overlay, #cmd-palette-overlay, #mobile-more-sheet, #auth-gate");
  if (!overlayRoot) return null;
  let cur = target;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (canScrollInDirection(cur, deltaY)) return cur;
    if (cur === overlayRoot) break;
    cur = cur.parentElement;
  }
  return null;
}

function attachScrollGuard() {
  if (scrollGuardCleanup) return;
  let lastTouchY = null;

  const onWheel = (e) => {
    if (!scrollLocked) return;
    if (!findScrollableAncestorInsideOverlay(e.target, e.deltaY)) {
      e.preventDefault();
    }
  };

  const onTouchStart = (e) => {
    if (e.touches && e.touches.length === 1) {
      lastTouchY = e.touches[0].clientY;
    }
  };

  const onTouchMove = (e) => {
    if (!scrollLocked || !e.touches || e.touches.length !== 1) return;
    const curY = e.touches[0].clientY;
    const deltaY = lastTouchY === null ? 0 : lastTouchY - curY;
    lastTouchY = curY;
    if (!findScrollableAncestorInsideOverlay(e.target, deltaY)) {
      e.preventDefault();
    }
  };

  const onKeyDown = (e) => {
    if (!scrollLocked) return;
    const scrollKeys = new Set(["Space", " ", "PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"]);
    if (!scrollKeys.has(e.key)) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/i.test(t.tagName))) return;
    if (t?.closest?.("#modal-overlay, #cmd-palette-overlay, #mobile-more-sheet, #auth-gate")) {
      const hasScrollable = findScrollableAncestorInsideOverlay(t, e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home" ? -1 : 1);
      if (hasScrollable) return;
    }
    e.preventDefault();
  };

  const onScrollClamp = () => {
    if (!scrollLocked) return;
    if (Math.abs(window.scrollY - lockedScrollY) > 1) {
      window.scrollTo({ top: lockedScrollY, behavior: "instant" });
    }
  };

  document.addEventListener("wheel", onWheel, { passive: false });
  document.addEventListener("touchstart", onTouchStart, { passive: true });
  document.addEventListener("touchmove", onTouchMove, { passive: false });
  document.addEventListener("keydown", onKeyDown, { capture: true });
  window.addEventListener("scroll", onScrollClamp, { passive: true });

  scrollGuardCleanup = () => {
    document.removeEventListener("wheel", onWheel);
    document.removeEventListener("touchstart", onTouchStart);
    document.removeEventListener("touchmove", onTouchMove);
    document.removeEventListener("keydown", onKeyDown, { capture: true });
    window.removeEventListener("scroll", onScrollClamp);
  };
}

export function syncBodyScrollLock() {
  const shouldLock = hasBlockingOverlayOpen();
  if (shouldLock && !scrollLocked) {
    lockedScrollY = window.scrollY || document.documentElement.scrollTop || 0;
    const sbw = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
    document.documentElement.style.setProperty("--scrollbar-comp", `${sbw}px`);
    document.documentElement.classList.add("scroll-locked");
    document.body.classList.add("scroll-locked");
    scrollLocked = true;
    attachScrollGuard();
  } else if (!shouldLock && scrollLocked) {
    scrollLocked = false;
    if (scrollGuardCleanup) {
      scrollGuardCleanup();
      scrollGuardCleanup = null;
    }
    document.documentElement.classList.remove("scroll-locked");
    document.body.classList.remove("scroll-locked");
    document.documentElement.style.setProperty("--scrollbar-comp", "0px");
    if (Math.abs(window.scrollY - lockedScrollY) > 1) {
      window.scrollTo({ top: lockedScrollY, behavior: "instant" });
    }
  }
}

export function openModal(title, html, onMount) {
  hideTooltip();
  if (modalCloseTimer) {
    clearTimeout(modalCloseTimer);
    modalCloseTimer = null;
  }
  const overlay = document.getElementById("modal-overlay");
  const wasOpen = Boolean(overlay && overlay.classList.contains("is-open"));
  if (!wasOpen) {
    const active = document.activeElement;
    modalReturnFocusEl = active && active !== document.body ? active : null;
  }
  modalOpenSeq += 1;
  document.getElementById("modal-title").textContent = title;
  const body = document.getElementById("modal-body");
  body.innerHTML = html;
  body.scrollTop = 0;
  overlay.classList.remove("hidden");
  void overlay.offsetWidth;
  overlay.classList.add("is-open");
  syncBodyScrollLock();
  if (onMount) onMount(body);
  enhanceLiquidGlass(body);
  const card = overlay.querySelector(".modal-card");
  if (card && !overlay.contains(document.activeElement)) {
    if (!card.hasAttribute("tabindex")) card.setAttribute("tabindex", "-1");
    card.focus({ preventScroll: true });
  }
}

export function closeModal() {
  const overlay = document.getElementById("modal-overlay");
  if (!overlay || overlay.classList.contains("hidden")) return;
  modalOpenSeq += 1;
  if (modalCloseTimer) {
    clearTimeout(modalCloseTimer);
    modalCloseTimer = null;
  }
  const returnEl = modalReturnFocusEl;
  modalReturnFocusEl = null;
  overlay.classList.remove("is-open");
  syncBodyScrollLock();
  if (returnEl && returnEl.isConnected && !overlay.contains(returnEl)) {
    try {
      returnEl.focus({ preventScroll: true });
    } catch { /* ignore */ }
  }
  modalCloseTimer = setTimeout(() => {
    modalCloseTimer = null;
    overlay.classList.add("hidden");
    document.getElementById("modal-body").innerHTML = "";
  }, 190);
}

export async function openSyncHistoryModal() {
  openModal("Sync History", `<div class="modal-loading"><span class="spinner-ring"></span><span>Loading sync history…</span></div>`);
  const reqSeq = modalOpenSeq;
  try {
    const data = await apiFetch("/api/sync-history");
    if (reqSeq !== modalOpenSeq) return;
    const rows = (data.logs || []).map((l) => {
      const badge = l.status === "success" ? "badge-green" : l.status === "warning" ? "badge-amber" : l.status === "error" ? "badge-red" : "badge-blue";
      return `
        <tr>
          <td>${new Date(l.timestamp).toLocaleString()}</td>
          <td><span class="badge badge-gray">${escapeHtml(fmtSyncKind(l.kind))}</span></td>
          <td><span class="badge ${badge}">${escapeHtml(fmtSyncStatus(l.status))}</span></td>
          <td style="white-space:normal;">${escapeHtml(l.message)}</td>
          <td class="num muted">${l.duration_ms ? `${(l.duration_ms / 1000).toFixed(1)}s` : "—"}</td>
        </tr>
      `;
    }).join("");
    openModal(
      "Sync History",
      `
        <p class="muted" style="margin:0; font-size:13px;">View recent synchronization activity for your brokerage accounts</p>
        <div class="table-scroll">
          <table class="data-table">
            <thead><tr><th>Date</th><th>Type</th><th>Status</th><th>Details</th><th class="num">Duration</th></tr></thead>
            <tbody>${rows || `<tr><td colspan="5" class="empty-state">No sync history yet.</td></tr>`}</tbody>
          </table>
        </div>
      `
    );
  } catch (err) {
    if (reqSeq === modalOpenSeq) closeModal();
    showToast(err.message, "error");
  }
}

export function openAddTransactionModal(defaultType = "Contribution", accounts = [], onSuccess) {
  const today = todayEasternIso();
  const acctOpts = accounts
    .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`)
    .join("");
  openModal(
    defaultType === "Contribution" ? "Add Contribution / Cash Flow" : "Add Transaction",
    `
      <form id="tx-form" class="form-grid">
        <div class="form-field">
          <label>Date</label>
          <input type="date" name="date" value="${today}" required />
        </div>
        <div class="form-field">
          <label>Type</label>
          <select name="type">
            ${["Contribution", "Withdrawal", "Dividend", "Capital Gain Distribution", "Stock Purchase", "Stock Sale", "Dividend Reinvestment", "Options", "Margin Interest", "Interest", "Fee", "Tax", "Debit Card", "Transfer", "Other"]
              .map((t) => `<option value="${t}" ${t === defaultType ? "selected" : ""}>${t}</option>`)
              .join("")}
          </select>
        </div>
        <div class="form-field">
          <label>Account</label>
          <select name="account_id">${acctOpts}</select>
        </div>
        <div class="form-field">
          <label>Symbol (optional)</label>
          <input type="text" name="symbol" placeholder="e.g. QQQI" />
        </div>
        <div class="form-field">
          <label>Amount ($)</label>
          <input type="number" step="0.01" name="amount" required placeholder="0.00" />
        </div>
        <div class="form-field">
          <label>Quantity (optional)</label>
          <input type="number" step="0.000001" name="quantity" placeholder="0" />
        </div>
        <div class="form-field full">
          <label>Description</label>
          <input type="text" name="description" required placeholder="e.g. ACH deposit into Brokerage" />
        </div>
        <div class="form-field full" style="flex-direction:row; justify-content:flex-end; gap:8px; margin-top:6px;">
          <button type="button" class="btn" id="tx-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Save Transaction</button>
        </div>
      </form>
    `,
    (body) => {
      body.querySelector("#tx-cancel").onclick = closeModal;
      body.querySelector("#tx-form").onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const payload = Object.fromEntries(fd.entries());
        try {
          await apiFetch("/api/transactions", { method: "POST", body: payload });
          closeModal();
          showToast("Transaction saved.", "success");
          if (onSuccess) onSuccess();
          else renderCurrentTab();
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    }
  );
}

export function openCsvImportModal(accounts = [], onSuccess) {
  const acctOpts = accounts
    .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`)
    .join("");
  openModal(
    "Import CSV (Brokerage Activity / Cost Basis / Transactions)",
    `
      <div class="form-grid">
        <div class="form-field">
          <label>Target Account</label>
          <select id="csv-account">${acctOpts}</select>
        </div>
        <div class="form-field">
          <label>CSV Format</label>
          <select id="csv-mode">
            <option value="auto">Auto-Detect (Recommended)</option>
            <option value="robinhood">Robinhood Account Activity CSV</option>
            <option value="positions">Positions / Cost Basis CSV</option>
            <option value="transactions">Generic Transactions CSV</option>
          </select>
        </div>
      </div>
      <div id="csv-dropzone" class="dropzone">
        <strong>Drop your .csv file here</strong> or click to browse
        <div class="dim" style="font-size:12px;margin-top:4px;">Supports Robinhood Activity exports, generic Positions / Cost Basis CSVs, and Transaction CSVs</div>
        <input id="csv-file-input" type="file" accept=".csv,text/csv" style="display:none" />
      </div>
      <div class="form-field">
        <label>Or paste CSV contents directly</label>
        <textarea id="csv-paste" rows="5" placeholder="Activity Date,Process Date,Settle Date,Instrument,Description,Trans Code,Quantity,Price,Amount"></textarea>
      </div>
      <label class="filter-field" style="cursor:pointer;">
        <input type="checkbox" id="csv-recompute" checked />
        <span>Backfill missing cost basis via FIFO (broker-reported SimpleFIN cost basis stays protected)</span>
      </label>
      <div id="csv-dryrun-out" class="hidden"></div>
      <div style="display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn" id="csv-cancel">Cancel</button>
        <button type="button" class="btn" id="csv-preview">Preview (Dry Run)</button>
        <button type="button" class="btn btn-primary" id="csv-submit">Import CSV</button>
      </div>
    `,
    (body) => {
      const dz = body.querySelector("#csv-dropzone");
      const fi = body.querySelector("#csv-file-input");
      const ta = body.querySelector("#csv-paste");
      const dryOut = body.querySelector("#csv-dryrun-out");
      let loadedFilename = "pasted.csv";

      const readFileObj = (file) => {
        if (!file) return;
        loadedFilename = file.name;
        const reader = new FileReader();
        reader.onload = () => {
          ta.value = String(reader.result || "");
          dz.innerHTML = `<strong>Loaded:</strong> ${escapeHtml(file.name)} (${Math.round(file.size / 1024)} KB)`;
          dryOut.className = "hidden";
          dryOut.innerHTML = "";
        };
        reader.readAsText(file);
      };

      dz.onclick = () => fi.click();
      fi.onchange = (e) => readFileObj(e.target.files?.[0]);
      dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("dragover"); };
      dz.ondragleave = () => dz.classList.remove("dragover");
      dz.ondrop = (e) => {
        e.preventDefault();
        dz.classList.remove("dragover");
        readFileObj(e.dataTransfer.files?.[0]);
      };

      const runCsv = async (isDryRun) => {
        const csvText = ta.value;
        if (!csvText.trim()) {
          showToast("Please select or paste a CSV first.", "warn");
          return null;
        }
        return await apiFetch("/api/import/csv", {
          method: "POST",
          body: {
            csv_text: csvText,
            filename: loadedFilename,
            account_id: body.querySelector("#csv-account").value,
            mode: body.querySelector("#csv-mode").value,
            recompute_basis: body.querySelector("#csv-recompute").checked,
            dry_run: isDryRun,
          },
        });
      };

      body.querySelector("#csv-cancel").onclick = closeModal;

      body.querySelector("#csv-preview").onclick = async () => {
        const btn = body.querySelector("#csv-preview");
        btn.disabled = true;
        btn.textContent = "Checking…";
        try {
          const res = await runCsv(true);
          if (!res) return;
          const co = res.coalesce || {};
          const samples = (res.sample_new_rows || []).slice(0, 6).map((s) => `
            <div>• ${fmtDateShort(s.date)} — <span class="badge ${typeBadgeClass(s.type)}">${escapeHtml(s.type)}</span> <strong>${escapeHtml(s.symbol || "—")}</strong> <span class="num">${fmtMoney(s.amount, { signed: true })}</span></div>
          `).join("");
          dryOut.className = "dryrun-box";
          dryOut.innerHTML = `
            <div><strong>Dry-Run Preview (${escapeHtml(res.format)})</strong> — Range: ${res.date_range?.min ? fmtDateShort(res.date_range.min) : "—"} to ${res.date_range?.max ? fmtDateShort(res.date_range.max) : "—"}</div>
            <div>Raw rows: <strong>${res.rows_processed}</strong>; Coalesced: <strong>${co.coalesced_dividend_groups || 0}</strong> CDIV+MDIV pairs &amp; <strong>${co.coalesced_trade_groups || 0}</strong> split orders</div>
            <div>Ready to add: <strong class="pos">${res.inserted}</strong> new; Safely skipped/matched: <strong>${res.skipped_duplicates}</strong> (${res.enriched_existing} matched existing)</div>
            ${samples ? `<div style="display:flex; flex-direction:column; gap:3px; padding-top:4px; border-top:1px solid var(--border);">${samples}</div>` : ""}
          `;
        } catch (err) {
          showToast(err.message, "error");
        } finally {
          btn.disabled = false;
          btn.textContent = "Preview (Dry Run)";
        }
      };

      body.querySelector("#csv-submit").onclick = async () => {
        const btn = body.querySelector("#csv-submit");
        btn.disabled = true;
        btn.textContent = "Importing…";
        try {
          const res = await runCsv(false);
          if (!res) return;
          closeModal();
          showToast(res.message, "success");
          if (onSuccess) onSuccess();
          else renderCurrentTab();
        } catch (err) {
          showToast(err.message, "error");
          btn.disabled = false;
          btn.textContent = "Import CSV";
        }
      };
    }
  );
}

export async function openPositionModal(symbol, onSaved) {
  openModal(symbol, `<div class="modal-loading"><span class="spinner-ring"></span><span>Loading ${escapeHtml(symbol)} details…</span></div>`);
  const reqSeq = modalOpenSeq;
  try {
    const data = await apiFetch(`/api/positions/${encodeURIComponent(symbol)}?account_id=${encodeURIComponent(state.accountId)}`);
    if (reqSeq !== modalOpenSeq) return;
    const p = data.position;
    const payouts = data.payouts || [];
    const signCls = (v) => (v === null || v === undefined ? "muted" : v >= 0 ? "pos" : "neg");

    const payoutsHtml = payouts.slice(0, 25).map((t) => `
      <tr>
        <td>${fmtDateShort(t.date)}</td>
        <td style="white-space:normal;">${escapeHtml(t.description)}</td>
        <td class="num pos"><strong>${fmtMoney(t.amount, { signed: true })}</strong></td>
      </tr>
    `).join("");

    const txRows = (data.transactions || []).slice(0, 15).map((t) => `
      <tr>
        <td>${fmtDateShort(t.date)}</td>
        <td><span class="badge ${typeBadgeClass(t.type)}">${escapeHtml(t.type)}</span></td>
        <td class="num">${t.quantity ? fmtQty(t.quantity) : "—"}</td>
        <td class="num">${t.price ? fmtMoney(t.price) : "—"}</td>
        <td class="num ${t.amount >= 0 ? "pos" : "neg"}">${fmtMoney(t.amount, { signed: true })}</td>
      </tr>
    `).join("");

    const pctLabel = p.day_change_pct !== null ? ` (${fmtPct(p.day_change_pct, { signed: true })})` : "";
    openModal(
      `${p.symbol}${pctLabel}`,
      `
        <div class="section-label" style="margin-bottom:-6px;">Position Summary</div>
        <div class="kpi-grid-3">
          <div class="kpi-card">
            <span class="kpi-label">Shares</span>
            <span class="kpi-value" style="font-size:18px;">${fmtQty(p.shares)}</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">Price</span>
            <span class="kpi-value" style="font-size:18px;">${fmtMoney(p.price)}</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">Market Value</span>
            <span class="kpi-value" style="font-size:18px;">${fmtMoney(p.market_value)}</span>
          </div>
        </div>

        <div class="kpi-grid-4">
          <div class="kpi-card">
            <span class="kpi-label">Today's Change ($)</span>
            <span class="kpi-value ${signCls(p.day_change)}" style="font-size:18px;">${fmtMoney(p.day_change, { signed: true })}</span>
          </div>
          <div class="kpi-card">
            <span class="kpi-label">Today's Change (%)</span>
            <span class="kpi-value ${signCls(p.day_change_pct)}" style="font-size:18px;">${fmtPct(p.day_change_pct, { signed: true })}</span>
          </div>
        </div>

        <div class="card" style="padding:14px;">
          <div class="card-header" style="margin-bottom:10px;">
            <span class="section-label" style="margin:0;">Cost Basis & Unrealized Gain</span>
            <button type="button" class="btn btn-sm" id="btn-toggle-edit-basis">Edit Cost Basis</button>
          </div>
          <div class="kpi-grid-4">
            <div><div class="kpi-label">Cost Basis</div><strong class="num">${fmtMoney(p.cost_basis)}</strong></div>
            <div><div class="kpi-label">Avg Cost/Share</div><strong class="num">${fmtMoney(p.avg_cost)}</strong></div>
            <div><div class="kpi-label">Unrealized Gain ($)</div><strong class="num ${signCls(p.total_gain)}">${fmtMoney(p.total_gain, { signed: true })}</strong></div>
            <div><div class="kpi-label">Unrealized Gain (%)</div><strong class="num ${signCls(p.total_gain_pct)}">${fmtPct(p.total_gain_pct, { signed: true })}</strong></div>
          </div>

          <form id="basis-form" class="form-grid hidden" style="margin-top:12px; padding-top:12px; border-top:1px solid var(--border); display:none;">
            <div class="form-field">
              <label>Total Cost Basis ($)</label>
              <input type="number" step="0.01" id="inp-cb" value="${p.cost_basis ?? ""}" placeholder="e.g. 23333.40" />
            </div>
            <div class="form-field">
              <label>Average Cost / Share ($)</label>
              <input type="number" step="0.0001" id="inp-ac" value="${p.avg_cost ?? ""}" placeholder="e.g. 53.91" />
            </div>
            <div class="form-field">
              <label>Realized Gain ($)</label>
              <input type="number" step="0.01" id="inp-rg" value="${p.realized_gain ?? 0}" />
            </div>
            <div class="form-field" style="justify-content:flex-end;">
              <div style="display:flex; gap:8px; justify-content:flex-end;">
                <button type="button" id="btn-clear-cb" class="btn btn-danger btn-sm">Clear</button>
                <button type="submit" class="btn btn-primary btn-sm">Save Basis</button>
              </div>
            </div>
          </form>
        </div>

        <div class="card" style="padding:14px;">
          <div class="card-header" style="margin-bottom:10px;">
            <span class="section-label" style="margin:0;">Income, House Money & Classification</span>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <span class="muted" style="font-size:12px;">DRIP:</span>
              <div class="segmented" id="drip-seg">
                ${["auto", "on", "off"].map((m) => `<button type="button" data-drip="${m}" class="${p.drip_mode === m ? "active" : ""}">${m[0].toUpperCase() + m.slice(1)}</button>`).join("")}
              </div>
            </div>
          </div>
          <div class="kpi-grid-4">
            <div>
              <div class="kpi-label">All-Time Divs</div>
              <strong class="num pos">${fmtMoney(p.dividends_received)}</strong>
              <div><button type="button" class="btn btn-sm" id="btn-view-payouts" style="margin-top:4px; padding:2px 8px; font-size:11px;">View payouts (${payouts.length})</button></div>
            </div>
            <div>
              <div class="kpi-label">Capital Recovered</div>
              <strong class="num">${p.capital_recovered_pct !== null ? fmtPct(p.capital_recovered_pct) : "—"}</strong>
              ${p.capital_recovered_pct !== null ? `<div><span class="progress-mini"><span style="width:${Math.min(100, p.capital_recovered_pct)}%"></span></span></div>` : ""}
            </div>
            <div><div class="kpi-label">Realized Gain</div><strong class="num ${signCls(p.realized_gain)}">${fmtMoney(p.realized_gain, { signed: true })}</strong></div>
            <div>
              <div class="kpi-label">True Total Return</div>
              <strong class="num ${signCls(p.total_return)}">${fmtMoney(p.total_return, { signed: true })} (${fmtPct(p.total_return_pct, { signed: true })})</strong>
              ${p.true_return_status ? `<div><span class="badge ${p.true_return_status === "Net Drag" ? "badge-red" : "badge-green"}">${escapeHtml(p.true_return_status)}</span></div>` : ""}
            </div>
          </div>
          ${p.nav_offset_pct !== null ? `<div class="breakdown-note" style="margin-top:8px;">NAV Recovery Note: Dividends received have offset <strong>${p.nav_offset_pct.toFixed(1)}%</strong> of unrealized price decline${p.mdiv_all_time > 0 ? ` (includes ${fmtMoney(p.mdiv_all_time)} MDIV ordinary payouts)` : ""}.</div>` : ""}
          <div class="form-grid" style="margin-top:12px; padding-top:12px; border-top:1px solid var(--border);">
            <div class="form-field">
              <label>Strategy Sleeve ${p.sleeve_is_custom ? "(Custom)" : "(Auto)"}</label>
              <select id="pos-sleeve-sel">
                ${SLEEVE_OPTIONS.map((s) => `<option value="${escapeHtml(s)}" ${p.sleeve === s ? "selected" : ""}>${escapeHtml(s)}</option>`).join("")}
                <option value="auto">Reset to Auto-Detect</option>
              </select>
            </div>
            <div class="form-field">
              <label>Tax Character ${p.tax_tag_is_custom ? "(Custom)" : "(Auto)"}</label>
              <select id="pos-tax-sel">
                ${TAX_TAG_OPTIONS.map((t) => `<option value="${escapeHtml(t)}" ${p.tax_tag === t ? "selected" : ""}>${escapeHtml(t)}</option>`).join("")}
                <option value="auto">Reset to Auto-Detect</option>
              </select>
            </div>
          </div>
          <div id="payouts-drawer" style="display:none; margin-top:12px; padding-top:10px; border-top:1px solid var(--border);">
            <div class="table-scroll">
              <table class="data-table">
                <thead><tr><th>Date</th><th>Description</th><th class="num">Amount</th></tr></thead>
                <tbody>${payoutsHtml || `<tr><td colspan="3" class="muted">No dividend payouts recorded yet.</td></tr>`}</tbody>
              </table>
            </div>
          </div>
        </div>

        <div class="card" style="padding:12px 14px;">
          <div class="section-label">Account Information</div>
          <div class="kpi-grid-3" style="font-size:12px;">
            <div><span class="muted">Account:</span> <strong>${escapeHtml(p.account_name)}</strong></div>
            <div><span class="muted">Institution:</span> <strong>${escapeHtml(p.institution)}</strong></div>
            <div><span class="muted">Transaction Count:</span> <strong>${p.tx_count} transactions</strong></div>
          </div>
        </div>

        <div>
          <div class="section-label">Recent Activity for ${escapeHtml(p.symbol)}</div>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>Date</th><th>Type</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th></tr></thead>
              <tbody>${txRows || `<tr><td colspan="5" class="empty-state">No synced transactions for this symbol yet.</td></tr>`}</tbody>
            </table>
          </div>
        </div>
      `,
      (body) => {
        const bf = body.querySelector("#basis-form");
        body.querySelector("#btn-toggle-edit-basis").onclick = () => {
          bf.style.display = bf.style.display === "none" ? "grid" : "none";
        };
        const pd = body.querySelector("#payouts-drawer");
        body.querySelector("#btn-view-payouts").onclick = () => {
          pd.style.display = pd.style.display === "none" ? "block" : "none";
        };
        body.querySelectorAll("#drip-seg button").forEach((btn) => {
          btn.onclick = async () => {
            const mode = btn.dataset.drip;
            try {
              await apiFetch(`/api/positions/${encodeURIComponent(p.symbol)}/drip`, {
                method: "PUT",
                body: { account_id: p.account_id, drip_mode: mode },
              });
              body.querySelectorAll("#drip-seg button").forEach((b) => b.classList.toggle("active", b.dataset.drip === mode));
              showToast(`Set DRIP for ${p.symbol} to ${mode.toUpperCase()}`, "success");
              if (onSaved) onSaved();
            } catch (err) {
              showToast(err.message, "error");
            }
          };
        });
        const slSel = body.querySelector("#pos-sleeve-sel");
        if (slSel) {
          slSel.onchange = async () => {
            try {
              await apiFetch(`/api/positions/${encodeURIComponent(p.symbol)}/meta`, {
                method: "PUT",
                body: { account_id: p.account_id, sleeve: slSel.value },
              });
              showToast(`Updated sleeve for ${p.symbol}`, "success");
              if (onSaved) onSaved();
            } catch (err) {
              showToast(err.message, "error");
            }
          };
        }
        const txSel = body.querySelector("#pos-tax-sel");
        if (txSel) {
          txSel.onchange = async () => {
            try {
              await apiFetch(`/api/positions/${encodeURIComponent(p.symbol)}/meta`, {
                method: "PUT",
                body: { account_id: p.account_id, tax_tag: txSel.value },
              });
              showToast(`Updated tax character for ${p.symbol}`, "success");
              if (onSaved) onSaved();
            } catch (err) {
              showToast(err.message, "error");
            }
          };
        }

        const cbInp = body.querySelector("#inp-cb");
        const acInp = body.querySelector("#inp-ac");
        cbInp.oninput = () => {
          const v = parseFloat(cbInp.value);
          if (!Number.isNaN(v) && p.shares > 0) acInp.value = (v / p.shares).toFixed(4);
        };
        acInp.oninput = () => {
          const v = parseFloat(acInp.value);
          if (!Number.isNaN(v) && p.shares > 0) cbInp.value = (v * p.shares).toFixed(2);
        };
        body.querySelector("#btn-clear-cb").onclick = async () => {
          try {
            await apiFetch(`/api/positions/${encodeURIComponent(p.symbol)}/cost-basis`, {
              method: "PUT",
              body: { account_id: p.account_id, clear: true },
            });
            closeModal();
            showToast(`Cleared cost basis for ${p.symbol}`, "info");
            if (onSaved) onSaved();
            else renderCurrentTab();
          } catch (err) {
            showToast(err.message, "error");
          }
        };
        bf.onsubmit = async (e) => {
          e.preventDefault();
          try {
            await apiFetch(`/api/positions/${encodeURIComponent(p.symbol)}/cost-basis`, {
              method: "PUT",
              body: {
                account_id: p.account_id,
                cost_basis: cbInp.value ? Number(cbInp.value) : null,
                avg_cost: acInp.value ? Number(acInp.value) : null,
                realized_gain: body.querySelector("#inp-rg").value ? Number(body.querySelector("#inp-rg").value) : 0,
              },
            });
            closeModal();
            showToast(`Updated cost basis for ${p.symbol}`, "success");
            if (onSaved) onSaved();
            else renderCurrentTab();
          } catch (err) {
            showToast(err.message, "error");
          }
        };
      }
    );
  } catch (err) {
    if (reqSeq === modalOpenSeq) closeModal();
    showToast(err.message, "error");
  }
}

export async function openTransactionDetailModal(txId, onUpdated) {
  openModal("Transaction Details", `<div class="modal-loading"><span class="spinner-ring"></span><span>Loading transaction…</span></div>`);
  const reqSeq = modalOpenSeq;
  try {
    const data = await apiFetch(`/api/transactions/${encodeURIComponent(txId)}`);
    if (reqSeq !== modalOpenSeq) return;
    const t = data.transaction;
    const snap = data.snapshot_ref;
    const tags = t.tags || [];

    openModal(
      "Transaction Details",
      `
        <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
          <span class="badge ${typeBadgeClass(t.type)}">${escapeHtml(t.type)}</span>
          <strong class="num ${t.amount >= 0 ? "pos" : "neg"}" style="font-size:20px;">${fmtMoney(t.amount, { signed: true })}</strong>
        </div>
        <div class="card" style="padding:12px 14px; font-size:13px;">
          <div><strong>Description:</strong> ${escapeHtml(t.description)}</div>
        </div>
        <div class="kpi-grid-4">
          <div class="kpi-card" style="padding:10px;">
            <span class="kpi-label">Trade Date</span>
            <strong>${fmtDateShort(t.date)}</strong>
          </div>
          <div class="kpi-card" style="padding:10px;">
            <span class="kpi-label">Settlement Date</span>
            <strong>${t.settlement_date ? fmtDateShort(t.settlement_date) : fmtDateShort(t.date)}</strong>
          </div>
          <div class="kpi-card" style="padding:10px;">
            <span class="kpi-label">Account</span>
            <strong>${escapeHtml(t.account_name)}</strong>
          </div>
          <div class="kpi-card" style="padding:10px;">
            <span class="kpi-label">Institution</span>
            <strong>${escapeHtml(t.institution)}</strong>
          </div>
        </div>
        <div class="card" style="padding:12px 14px;">
          <div class="section-label">Financials</div>
          <div class="kpi-grid-4">
            <div><div class="kpi-label">Cash Impact</div><strong class="num ${t.amount >= 0 ? "pos" : "neg"}">${fmtMoney(t.amount, { signed: true })}</strong></div>
            <div><div class="kpi-label">Symbol</div><strong>${escapeHtml(t.symbol || "—")}</strong></div>
            <div><div class="kpi-label">Units</div><strong class="num">${t.quantity ? fmtQty(t.quantity) : "0.0000"}</strong></div>
            <div><div class="kpi-label">Price per Unit</div><strong class="num">${t.price ? fmtMoney(t.price) : "—"}</strong></div>
          </div>
        </div>
        <div class="card" style="padding:12px 14px;">
          <div class="section-label">Tags</div>
          <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;" id="tx-det-tags">
            ${tags.map((tg) => `<span class="tag-chip">${escapeHtml(tg)}</span>`).join("") || `<span class="muted" style="font-size:12px;">No tags</span>`}
          </div>
          <form id="tx-tag-form" style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
            <input type="text" id="tx-tag-inp" placeholder="Comma-separated tags (e.g. Margin, Tax-2026)" value="${escapeHtml(tags.join(", "))}" style="flex:1; min-width:0;" />
            <button type="submit" class="btn btn-sm btn-primary">Save Tags</button>
          </form>
        </div>
        <div class="card" style="padding:12px 14px;">
          <div class="section-label">Snapshot Reference (${snap ? fmtDateShort(snap.date) : "Unavailable"})</div>
          ${
            snap
              ? `<div class="kpi-grid-3" style="font-size:12px;">
                  <div><span class="muted">Gross Value:</span> <strong class="num">${fmtMoney(snap.gross_value)}</strong></div>
                  <div><span class="muted">Net Equity:</span> <strong class="num">${fmtMoney(snap.net_equity)}</strong></div>
                  <div><span class="muted">Cash Balance:</span> <strong class="num">${fmtMoney(snap.available_cash)}</strong></div>
                </div>`
              : `<div class="muted" style="font-size:12px;">No historical balance snapshot recorded for this date yet.</div>`
          }
        </div>
        <div style="display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="btn btn-sm" id="tx-det-goto">View in Transactions</button>
        </div>
      `,
      (body) => {
        body.querySelector("#tx-tag-form").onsubmit = async (e) => {
          e.preventDefault();
          const newTags = body.querySelector("#tx-tag-inp").value.split(",").map((s) => s.trim()).filter(Boolean);
          try {
            await apiFetch(`/api/transactions/${encodeURIComponent(t.id)}/tags`, {
              method: "PUT",
              body: { tags: newTags },
            });
            closeModal();
            showToast("Saved tags.", "success");
            if (onUpdated) onUpdated();
          } catch (err) {
            showToast(err.message, "error");
          }
        };
        body.querySelector("#tx-det-goto").onclick = () => {
          closeModal();
          switchTab("transactions");
        };
      }
    );
  } catch (err) {
    if (reqSeq === modalOpenSeq) closeModal();
    showToast(err.message, "error");
  }
}

export function openTagEditorModal(txId, currentTags = [], onSaved) {
  openModal(
    "Edit Transaction Tags",
    `
      <form id="tag-edit-form" style="display:flex; flex-direction:column; gap:12px;">
        <div class="form-field">
          <label>Tags (comma-separated)</label>
          <input type="text" id="tag-edit-inp" value="${escapeHtml((currentTags || []).join(", "))}" placeholder="e.g. Margin Interest, Tax Deductible" />
        </div>
        <div style="display:flex; justify-content:flex-end; gap:8px;">
          <button type="button" class="btn btn-sm" id="tag-cancel">Cancel</button>
          <button type="submit" class="btn btn-sm btn-primary">Save</button>
        </div>
      </form>
    `,
    (body) => {
      body.querySelector("#tag-cancel").onclick = closeModal;
      body.querySelector("#tag-edit-form").onsubmit = async (e) => {
        e.preventDefault();
        const tags = body.querySelector("#tag-edit-inp").value.split(",").map((s) => s.trim()).filter(Boolean);
        try {
          await apiFetch(`/api/transactions/${encodeURIComponent(txId)}/tags`, {
            method: "PUT",
            body: { tags },
          });
          closeModal();
          showToast("Updated tags.", "success");
          if (onSaved) onSaved();
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    }
  );
}

export function openCheckpointModal(accounts = [], defaultDate = "", onSaved) {
  const acctOpts = accounts
    .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`)
    .join("");
  const dVal = defaultDate || todayEasternIso();
  openModal(
    "Add / Edit Balance Checkpoint",
    `
      <p class="muted" style="margin:0; font-size:13px;">Enter any two balance sheet values from your monthly brokerage statement and the third will calculate automatically.</p>
      <form id="snap-form" class="form-grid">
        <div class="form-field">
          <label>Checkpoint Date (e.g. Month-End)</label>
          <input type="date" id="snap-date" value="${escapeHtml(dVal)}" required />
        </div>
        <div class="form-field">
          <label>Account</label>
          <select id="snap-acct">${acctOpts}</select>
        </div>
        <div class="form-field">
          <label>Gross Portfolio Value ($ Assets)</label>
          <input type="number" step="0.01" id="snap-gross" placeholder="e.g. 105420.00" />
        </div>
        <div class="form-field">
          <label>Margin Used ($ Liability)</label>
          <input type="number" step="0.01" id="snap-margin" placeholder="e.g. 39486.25" />
        </div>
        <div class="form-field">
          <label>Net Account Equity ($)</label>
          <input type="number" step="0.01" id="snap-equity" placeholder="e.g. 65933.75" />
        </div>
        <div class="form-field">
          <label>Available Cash ($ optional)</label>
          <input type="number" step="0.01" id="snap-cash" value="0" />
        </div>
        <div class="form-field full" style="flex-direction:row; justify-content:flex-end; gap:8px; margin-top:6px;">
          <button type="button" class="btn" id="snap-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Save Checkpoint</button>
        </div>
      </form>
    `,
    (body) => {
      const gInp = body.querySelector("#snap-gross");
      const mInp = body.querySelector("#snap-margin");
      const eInp = body.querySelector("#snap-equity");
      const cInp = body.querySelector("#snap-cash");
      const syncFrom = (changed) => {
        const g = parseFloat(gInp.value);
        const m = parseFloat(mInp.value);
        const e = parseFloat(eInp.value);
        const c = parseFloat(cInp.value) || 0;
        const hasG = !Number.isNaN(g);
        const hasM = !Number.isNaN(m);
        const hasE = !Number.isNaN(e);
        if (changed === "gross") {
          if (hasM) eInp.value = (g - m + c).toFixed(2);
          else if (hasE) mInp.value = Math.max(0, g - e + c).toFixed(2);
        } else if (changed === "margin") {
          if (hasG) eInp.value = (g - m + c).toFixed(2);
          else if (hasE) gInp.value = Math.max(0, e + m - c).toFixed(2);
        } else if (changed === "equity") {
          if (hasG) mInp.value = Math.max(0, g - e + c).toFixed(2);
          else if (hasM) gInp.value = Math.max(0, e + m - c).toFixed(2);
        } else if (changed === "cash") {
          if (hasG && hasM) eInp.value = (g - m + c).toFixed(2);
          else if (hasG && hasE) mInp.value = Math.max(0, g - e + c).toFixed(2);
          else if (hasE && hasM) gInp.value = Math.max(0, e + m - c).toFixed(2);
        }
      };
      gInp.oninput = () => syncFrom("gross");
      mInp.oninput = () => syncFrom("margin");
      eInp.oninput = () => syncFrom("equity");
      cInp.oninput = () => syncFrom("cash");

      body.querySelector("#snap-cancel").onclick = closeModal;
      body.querySelector("#snap-form").onsubmit = async (ev) => {
        ev.preventDefault();
        try {
          await apiFetch("/api/snapshots", {
            method: "POST",
            body: {
              account_id: body.querySelector("#snap-acct").value,
              date: body.querySelector("#snap-date").value,
              gross_value: gInp.value ? Number(gInp.value) : null,
              margin_used: mInp.value ? Number(mInp.value) : null,
              net_equity: eInp.value ? Number(eInp.value) : null,
              available_cash: cInp.value ? Number(cInp.value) : 0,
            },
          });
          closeModal();
          showToast("Balance checkpoint saved.", "success");
          if (onSaved) onSaved();
        } catch (err) {
          showToast(err.message, "error");
        }
      };
    }
  );
}

export function updateTopSyncPill(syncIso, hasRelevantWarnings = false, marketSyncIso = undefined) {
  if (syncIso !== undefined) state.syncMeta.last_sync = syncIso;
  if (marketSyncIso !== undefined) state.syncMeta.last_market_sync = marketSyncIso;
  state.syncMeta.has_relevant_warnings = Boolean(hasRelevantWarnings);

  const sfIso = state.syncMeta.last_sync;
  const mktIso = state.syncMeta.last_market_sync;
  const sfTs = sfIso ? new Date(sfIso).getTime() : 0;
  const mktTs = mktIso ? new Date(mktIso).getTime() : 0;
  const latestIso = (Number.isFinite(mktTs) && mktTs > (Number.isFinite(sfTs) ? sfTs : 0)) ? mktIso : (sfIso || mktIso);

  const pill = document.getElementById("sync-age-pill");
  const txt = document.getElementById("sync-age-text");
  if (pill && txt) {
    if (!latestIso) {
      txt.textContent = "Not synced";
      pill.className = "status-pill status-warn topbar-dd-trigger";
      pill.title = "No sync recorded yet — click for sync options";
    } else {
      txt.textContent = fmtRelativeTime(latestIso);
      const ageHrs = (Date.now() - new Date(latestIso).getTime()) / 3600000;
      pill.className = (ageHrs > 26 || state.syncMeta.has_relevant_warnings)
        ? "status-pill status-warn topbar-dd-trigger"
        : "status-pill status-ok topbar-dd-trigger";
      pill.title = `Last sync: ${new Date(latestIso).toLocaleString()}${state.syncMeta.has_relevant_warnings ? " (Sync warning — see Settings)" : ""}`;
    }
  }

  const sfEl = document.getElementById("sync-pop-sf-time");
  if (sfEl) {
    sfEl.textContent = sfIso ? fmtRelativeTime(sfIso) : "Never";
    sfEl.title = sfIso ? new Date(sfIso).toLocaleString() : "Not synced yet";
  }
  const mktEl = document.getElementById("sync-pop-mkt-time");
  if (mktEl) {
    mktEl.textContent = mktIso ? fmtRelativeTime(mktIso) : "Never";
    mktEl.title = mktIso ? new Date(mktIso).toLocaleString() : "Not synced yet";
  }
}

async function refreshSyncStatus() {
  try {
    const res = await apiFetch("/api/sync-status");
    updateTopSyncPill(res.last_sync ?? null, Boolean(res.has_relevant_warnings), res.last_market_sync ?? null);
  } catch { /* ignore */ }
}

function closeTopbarPopovers() {
  const pairs = [
    ["sync-menu-wrap", "sync-popover", "sync-age-pill"],
    ["lock-menu-wrap", "lock-popover", "btn-auth-lock"],
    ["profile-menu-wrap", "profile-popover", "avatar-pill"],
  ];
  for (const [wrapId, popId, btnId] of pairs) {
    document.getElementById(wrapId)?.classList.remove("is-open");
    document.getElementById(popId)?.classList.add("hidden");
    document.getElementById(btnId)?.setAttribute("aria-expanded", "false");
  }
}

const MOBILE_MORE_TABS = new Set(["connections"]);
let sheetCloseTimer = null;

function openMobileMoreSheet() {
  const sheet = document.getElementById("mobile-more-sheet");
  const backdrop = document.getElementById("mobile-more-backdrop");
  const btn = document.getElementById("mobile-more-btn");
  if (sheetCloseTimer) {
    clearTimeout(sheetCloseTimer);
    sheetCloseTimer = null;
  }
  if (sheet) sheet.classList.remove("hidden");
  if (backdrop) backdrop.classList.remove("hidden");
  if (sheet) void sheet.offsetWidth;
  if (sheet) sheet.classList.add("is-open");
  if (backdrop) backdrop.classList.add("is-open");
  if (btn) btn.setAttribute("aria-expanded", "true");
  syncBodyScrollLock();
}

function closeMobileMoreSheet() {
  const sheet = document.getElementById("mobile-more-sheet");
  const backdrop = document.getElementById("mobile-more-backdrop");
  const btn = document.getElementById("mobile-more-btn");
  if (!sheet || sheet.classList.contains("hidden")) return;
  if (sheetCloseTimer) {
    clearTimeout(sheetCloseTimer);
    sheetCloseTimer = null;
  }
  sheet.classList.remove("is-open");
  if (backdrop) backdrop.classList.remove("is-open");
  if (btn) btn.setAttribute("aria-expanded", "false");
  syncBodyScrollLock();
  sheetCloseTimer = setTimeout(() => {
    sheetCloseTimer = null;
    sheet.classList.add("hidden");
    if (backdrop) backdrop.classList.add("hidden");
  }, 220);
}

export function switchTab(tabName) {
  const prevCategory = state.category;
  const fallbackCat = NAV_CAT_MAP.has(navMemory.lastCategory) ? navMemory.lastCategory : "overview";
  const fallback = {
    category: fallbackCat,
    tab: navMemory.lastSubTab[fallbackCat] || NAV_CAT_MAP.get(fallbackCat).defaultSub,
  };
  const resolved = resolveRoute(tabName) || fallback;
  state.category = resolved.category;
  state.tab = resolved.tab;

  if (resolved.category !== "connections" && NAV_CAT_MAP.has(resolved.category)) {
    navMemory.lastCategory = resolved.category;
    navMemory.lastSubTab[resolved.category] = resolved.tab;
    saveNavMemory();
  }

  const nextHash = resolved.category === "connections" ? "#connections" : `#${resolved.category}/${resolved.tab}`;
  if (location.hash !== nextHash) {
    history.replaceState(null, "", nextHash);
  }

  document.querySelectorAll("#main-nav .nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.cat === resolved.category);
  });
  const connBtn = document.getElementById("btn-connections");
  if (connBtn) {
    connBtn.classList.toggle("active", resolved.category === "connections");
    connBtn.setAttribute("aria-pressed", resolved.category === "connections" ? "true" : "false");
  }
  document.querySelectorAll("#mobile-nav .mobile-nav-btn[data-cat]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.cat === resolved.category);
  });
  document.querySelectorAll("#mobile-more-sheet .mobile-sheet-btn[data-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === resolved.tab);
  });
  const moreBtn = document.getElementById("mobile-more-btn");
  if (moreBtn) {
    moreBtn.classList.toggle("active", MOBILE_MORE_TABS.has(resolved.tab));
  }

  renderCategorySubnav(prevCategory);
  syncNavLenses();
  closeTopbarPopovers();
  closeModal();
  closeMobileMoreSheet();
  hideTooltip();
  renderCurrentTab({ animate: true, scrollTop: true });
}

let tabRenderSeq = 0;

export async function renderCurrentTab({ animate = false, scrollTop = false, reuseData = false } = {}) {
  const root = document.getElementById("view-root");
  const renderer = TABS[state.tab] || renderDashboard;
  const myNavSeq = ++tabRenderSeq;
  const bar = document.getElementById("tab-loading-bar");
  const barTimer = setTimeout(() => {
    if (myNavSeq === tabRenderSeq && bar) bar.classList.add("active");
  }, 90);
  try {
    await renderer(root, { reuseData });
    if (myNavSeq === tabRenderSeq) {
      enhanceLiquidGlass(root);
      if (scrollTop) {
        window.scrollTo({ top: 0, left: 0, behavior: "instant" });
      }
      if (animate && root) {
        root.classList.remove("view-enter");
        void root.offsetWidth;
        root.classList.add("view-enter");
      }
    }
  } catch (err) {
    if (myNavSeq === tabRenderSeq) {
      if (scrollTop) {
        window.scrollTo({ top: 0, left: 0, behavior: "instant" });
      }
      root.innerHTML = `<div class="card"><div class="neg">Failed to load view: ${escapeHtml(err.message)}</div></div>`;
    }
  } finally {
    clearTimeout(barTimer);
    if (myNavSeq === tabRenderSeq && bar) bar.classList.remove("active");
  }
}

const LOCKED_SVG = IconLockSimple({ size: 16 });
const UNLOCKED_SVG = IconLockSimpleOpen({ size: 16 });

function updateAuthUI() {
  const lockBtn = document.getElementById("btn-auth-lock");
  const lockPopStatus = document.getElementById("lock-pop-status");
  const lockPopHttps = document.getElementById("lock-pop-https");
  const lockPopUser = document.getElementById("lock-pop-user");
  const lockActionIcon = document.getElementById("lock-action-icon");
  const lockActionLabel = document.getElementById("lock-action-label");
  const profSignoutSec = document.getElementById("profile-signout-section");
  const profSignoutIcon = document.getElementById("profile-signout-icon");
  const avatar = document.getElementById("avatar-pill");
  const popAvatar = document.getElementById("profile-pop-avatar");
  const popName = document.getElementById("profile-pop-name");
  const popSub = document.getElementById("profile-pop-sub");
  const popRole = document.getElementById("profile-pop-role");

  const enabled = Boolean(state.auth?.enabled);
  const httpsActive = Boolean(state.auth?.transport_secure);
  const isReadOnly = Boolean(enabled && state.auth?.role === "readonly");
  document.body.classList.toggle("role-readonly", isReadOnly);

  if (lockBtn) {
    lockBtn.classList.toggle("locked", enabled);
    lockBtn.innerHTML = enabled ? LOCKED_SVG : UNLOCKED_SVG;
    const roleLabel = isReadOnly ? "Read-Only" : "Primary Admin";
    const label = enabled
      ? `Protected (${state.auth.username || "user"}, ${roleLabel}) — Security & Access`
      : "Access Lock Off — Security & Access";
    lockBtn.title = label;
    lockBtn.setAttribute("aria-label", label);
  }
  if (lockPopStatus) {
    lockPopStatus.className = enabled ? "badge badge-green" : "badge badge-amber";
    lockPopStatus.textContent = enabled ? "Locked" : "Unlocked";
  }
  if (lockPopHttps) {
    lockPopHttps.className = httpsActive ? "badge badge-green" : "badge badge-gray";
    lockPopHttps.textContent = httpsActive ? "HTTPS" : "HTTP (Local)";
  }
  if (lockPopUser) {
    lockPopUser.textContent = (enabled && state.auth?.username) ? `@${state.auth.username}` : "Local Only";
  }
  if (lockActionIcon) lockActionIcon.innerHTML = enabled ? LOCKED_SVG : UNLOCKED_SVG;
  if (lockActionLabel) lockActionLabel.textContent = enabled ? "Sign Out" : "Enable Access Lock";
  if (profSignoutSec) profSignoutSec.classList.toggle("hidden", !enabled);
  if (profSignoutIcon) profSignoutIcon.innerHTML = LOCKED_SVG;

  const displayLabel = (enabled && state.auth?.username)
    ? (state.auth.display_name || state.auth.username)
    : "Yield Engine";
  const parts = displayLabel.trim().split(/\s+/).filter(Boolean);
  const initials = (enabled && state.auth?.username)
    ? (parts.length >= 2 ? `${parts[0][0]}${parts[1][0]}`.toUpperCase() : displayLabel.slice(0, 2).toUpperCase())
    : "YE";

  if (avatar) {
    if (enabled && state.auth?.username) {
      const roleLabel = isReadOnly ? "Read-Only" : "Primary Admin";
      if (state.auth.avatar_data) {
        avatar.classList.add("has-photo");
        avatar.innerHTML = `<img src="${escapeHtml(state.auth.avatar_data)}" alt="${escapeHtml(displayLabel)}" class="avatar-pill-img" />`;
      } else {
        avatar.classList.remove("has-photo");
        avatar.textContent = initials || "YE";
      }
      avatar.title = `${displayLabel} (${roleLabel}) — Profile & Settings`;
    } else {
      avatar.classList.remove("has-photo");
      avatar.textContent = "YE";
      avatar.title = "Profile & Settings";
    }
  }

  if (popAvatar) {
    if (enabled && state.auth?.avatar_data) {
      popAvatar.classList.add("has-photo");
      popAvatar.innerHTML = `<img src="${escapeHtml(state.auth.avatar_data)}" alt="${escapeHtml(displayLabel)}" />`;
    } else {
      popAvatar.classList.remove("has-photo");
      popAvatar.textContent = initials || "YE";
    }
  }
  if (popName) popName.textContent = displayLabel;
  if (popSub) {
    popSub.textContent = (enabled && state.auth?.username)
      ? `@${state.auth.username}`
      : "Local Mode (Unlocked)";
  }
  if (popRole) {
    if (!enabled) {
      popRole.className = "badge badge-gray";
      popRole.textContent = "Unlocked";
    } else if (isReadOnly) {
      popRole.className = "badge badge-blue";
      popRole.textContent = "Read-Only";
    } else {
      popRole.className = "badge badge-green";
      popRole.textContent = "Admin";
    }
  }
}

export function showAuthGate(message = "") {
  document.body.classList.add("auth-locked");
  hideTooltip();
  closeModal();
  const gate = document.getElementById("auth-gate");
  const subtitleEl = document.getElementById("auth-gate-subtitle");
  const loginForm = document.getElementById("auth-login-form");
  const setupForm = document.getElementById("auth-setup-form");
  const forgotNote = document.getElementById("auth-forgot-note");
  const errEl = document.getElementById("auth-error");
  const setupErrEl = document.getElementById("auth-setup-error");
  const isSetup = Boolean(state.auth?.setup_required);

  if (gate) gate.classList.remove("hidden");
  if (loginForm) loginForm.classList.toggle("hidden", isSetup);
  if (setupForm) setupForm.classList.toggle("hidden", !isSetup);
  if (forgotNote) forgotNote.classList.toggle("hidden", isSetup);
  if (subtitleEl) {
    subtitleEl.textContent = isSetup
      ? "Complete initial admin setup to protect your portfolio"
      : "Enter your credentials to unlock your portfolio";
  }

  const activeErrEl = isSetup ? setupErrEl : errEl;
  const otherErrEl = isSetup ? errEl : setupErrEl;
  if (otherErrEl) {
    otherErrEl.textContent = "";
    otherErrEl.classList.add("hidden");
  }
  if (activeErrEl) {
    if (message) {
      activeErrEl.textContent = message;
      activeErrEl.classList.remove("hidden");
    } else {
      activeErrEl.textContent = "";
      activeErrEl.classList.add("hidden");
    }
  }
  syncBodyScrollLock();
  const focusId = isSetup ? "auth-setup-token" : "auth-username";
  setTimeout(() => document.getElementById(focusId)?.focus({ preventScroll: true }), 40);
}

export function hideAuthGate() {
  document.body.classList.remove("auth-locked");
  const gate = document.getElementById("auth-gate");
  const errEl = document.getElementById("auth-error");
  const setupErrEl = document.getElementById("auth-setup-error");
  const pwEl = document.getElementById("auth-password");
  const spwEl = document.getElementById("auth-setup-password");
  const spw2El = document.getElementById("auth-setup-password2");
  const stokEl = document.getElementById("auth-setup-token");
  if (gate) gate.classList.add("hidden");
  for (const el of [errEl, setupErrEl]) {
    if (el) {
      el.textContent = "";
      el.classList.add("hidden");
    }
  }
  if (pwEl) pwEl.value = "";
  if (spwEl) spwEl.value = "";
  if (spw2El) spw2El.value = "";
  if (stokEl) stokEl.value = "";
  syncBodyScrollLock();
}

export async function refreshAuthStatus() {
  try {
    const status = await apiFetch("/api/auth/status");
    state.auth = status;
    updateAuthUI();
    return status;
  } catch {
    return state.auth;
  }
}

function buildFaviconDataUri(style) {
  const isSolid = style === "solid";
  const bg = isSolid ? "#8ddcdc" : "#111315";
  const fg = isSolid ? "#071315" : "#8ddcdc";
  const stroke = isSolid ? "rgba(255,255,255,0.28)" : "rgba(141,220,220,0.34)";
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<rect x="0.75" y="0.75" width="62.5" height="62.5" rx="15" fill="${bg}" stroke="${stroke}" stroke-width="1.5"/>` +
    `<g fill="${fg}">` +
    `<path d="M14.2 26.8 A18.5 18.5 0 0 1 48.2 22.8 L51.4 20.4 L49.8 30.2 L40.2 28.4 L43.3 26.2 A12.5 12.5 0 0 0 19.9 28.6 Z"/>` +
    `<path d="M14.2 26.8 A18.5 18.5 0 0 1 48.2 22.8 L51.4 20.4 L49.8 30.2 L40.2 28.4 L43.3 26.2 A12.5 12.5 0 0 0 19.9 28.6 Z" transform="rotate(180 32 32)"/>` +
    `<polygon points="32,25.5 38.5,32 32,38.5 25.5,32"/>` +
    `</g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function applyLogoStyle(style) {
  const next = style === "solid" ? "solid" : "dark";
  state.logoStyle = next;
  try {
    localStorage.setItem("ye_logo_style", next);
  } catch { /* ignore */ }
  const isDark = next === "dark";
  const title = isDark
    ? "Logo: Dark Housing (click for Solid)"
    : "Logo: Solid #8DDCDC (click for Dark Housing)";
  document.querySelectorAll("#brand-logo-toggle, [data-logo-toggle]").forEach((btn) => {
    btn.classList.toggle("is-dark-housing", isDark);
    btn.setAttribute("aria-pressed", isDark ? "false" : "true");
    btn.setAttribute("title", title);
  });
  const compactBrand = document.getElementById("brand-ye-compact");
  if (compactBrand) {
    compactBrand.classList.toggle("is-dark-housing", isDark);
  }
  const faviconLink = document.querySelector('link[rel="icon"]');
  if (faviconLink) {
    faviconLink.setAttribute("href", buildFaviconDataUri(next));
  }
}

async function initShell() {
  initLiquidGlass();
  initCommandPalette();
  applyLogoStyle(state.logoStyle);
  document.querySelectorAll("#brand-logo-toggle, [data-logo-toggle]").forEach((btn) => {
    btn.onclick = () => applyLogoStyle(state.logoStyle === "dark" ? "solid" : "dark");
  });
  document.querySelectorAll("a.brand-text, #brand-ye-compact").forEach((link) => {
    link.onclick = (e) => {
      e.preventDefault();
      switchTab("dashboard");
    };
  });
  if (state.wide) document.body.classList.add("wide-layout");

  const togglePopover = (wrapId, popId, btnId, onOpen) => {
    const wrap = document.getElementById(wrapId);
    const pop = document.getElementById(popId);
    const btn = document.getElementById(btnId);
    if (!wrap || !pop || !btn) return;
    btn.onclick = (e) => {
      e.stopPropagation();
      const willOpen = pop.classList.contains("hidden");
      closeTopbarPopovers();
      if (willOpen) {
        wrap.classList.add("is-open");
        pop.classList.remove("hidden");
        btn.setAttribute("aria-expanded", "true");
        if (onOpen) onOpen();
      }
    };
  };

  togglePopover("sync-menu-wrap", "sync-popover", "sync-age-pill", () => {
    refreshSyncStatus();
  });
  togglePopover("lock-menu-wrap", "lock-popover", "btn-auth-lock");
  togglePopover("profile-menu-wrap", "profile-popover", "avatar-pill");

  document.addEventListener("click", (e) => {
    const syncWrap = document.getElementById("sync-menu-wrap");
    const lockWrap = document.getElementById("lock-menu-wrap");
    const profWrap = document.getElementById("profile-menu-wrap");
    if (
      (syncWrap && syncWrap.contains(e.target))
      || (lockWrap && lockWrap.contains(e.target))
      || (profWrap && profWrap.contains(e.target))
    ) {
      return;
    }
    closeTopbarPopovers();
  });

  const lockSettingsBtn = document.getElementById("btn-lock-settings");
  if (lockSettingsBtn) {
    lockSettingsBtn.onclick = () => {
      closeTopbarPopovers();
      openSettingsSection("users");
    };
  }

  const connBtn = document.getElementById("btn-connections");
  if (connBtn) {
    connBtn.onclick = () => {
      closeTopbarPopovers();
      openSettingsSection("connections");
    };
  }

  const profileSettingsBtn = document.getElementById("btn-profile-settings");
  if (profileSettingsBtn) {
    profileSettingsBtn.onclick = () => {
      closeTopbarPopovers();
      openSettingsSection("users");
    };
  }

  document.querySelectorAll("#main-nav .nav-tab").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.cat || btn.dataset.tab);
  });

  document.querySelectorAll("#mobile-nav .mobile-nav-btn[data-cat]").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.cat);
  });

  document.querySelectorAll("#mobile-nav .mobile-nav-btn[data-tab]").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  document.querySelectorAll("#mobile-more-sheet .mobile-sheet-btn[data-tab]").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  const mobileMoreBtn = document.getElementById("mobile-more-btn");
  if (mobileMoreBtn) {
    mobileMoreBtn.onclick = () => {
      const sheet = document.getElementById("mobile-more-sheet");
      if (sheet && sheet.classList.contains("hidden")) openMobileMoreSheet();
      else closeMobileMoreSheet();
    };
  }
  document.getElementById("mobile-more-close")?.addEventListener("click", closeMobileMoreSheet);
  document.getElementById("mobile-more-backdrop")?.addEventListener("click", closeMobileMoreSheet);
  document.getElementById("mobile-sync-history-btn")?.addEventListener("click", () => {
    closeMobileMoreSheet();
    openSyncHistoryModal();
  });

  document.getElementById("btn-sync-history").onclick = () => {
    closeTopbarPopovers();
    openSyncHistoryModal();
  };

  const privacyBtn = document.getElementById("btn-privacy");
  const privacyIcon = document.getElementById("privacy-icon");
  const privacyStatePill = document.getElementById("privacy-pill-state");
  const syncPrivacyBtn = () => {
    privacyBtn.classList.toggle("active", state.privacy);
    privacyBtn.setAttribute("aria-pressed", state.privacy ? "true" : "false");
    privacyBtn.setAttribute("aria-checked", state.privacy ? "true" : "false");
    if (privacyIcon) privacyIcon.innerHTML = state.privacy ? IconEyeSlash({ size: 16 }) : IconEye({ size: 16 });
    if (privacyStatePill) {
      privacyStatePill.textContent = state.privacy ? "On" : "Off";
      privacyStatePill.classList.toggle("is-on", state.privacy);
    }
  };
  syncPrivacyBtn();
  privacyBtn.onclick = () => {
    state.privacy = !state.privacy;
    localStorage.setItem("rh_privacy", state.privacy ? "1" : "0");
    syncPrivacyBtn();
    renderCurrentTab({ animate: false, scrollTop: false, reuseData: true });
  };

  const wideBtn = document.getElementById("btn-wide");
  const wideIcon = document.getElementById("wide-icon");
  const wideStatePill = document.getElementById("wide-pill-state");
  const syncWideBtn = () => {
    wideBtn.classList.toggle("active", state.wide);
    wideBtn.setAttribute("aria-pressed", state.wide ? "true" : "false");
    wideBtn.setAttribute("aria-checked", state.wide ? "true" : "false");
    if (wideIcon) wideIcon.innerHTML = state.wide ? IconArrowsIn({ size: 16 }) : IconArrowsOut({ size: 16 });
    if (wideStatePill) {
      wideStatePill.textContent = state.wide ? "On" : "Off";
      wideStatePill.classList.toggle("is-on", state.wide);
    }
  };
  syncWideBtn();
  wideBtn.onclick = () => {
    state.wide = !state.wide;
    localStorage.setItem("rh_wide", state.wide ? "1" : "0");
    document.body.classList.toggle("wide-layout", state.wide);
    syncWideBtn();
    requestAnimationFrame(() => syncNavLenses());
    renderCurrentTab({ animate: false, scrollTop: false, reuseData: true });
  };

  const handleAuthAction = async () => {
    closeTopbarPopovers();
    if (state.auth?.enabled) {
      try {
        await apiFetch("/api/auth/logout", { method: "POST" });
      } catch { /* ignore */ }
      state.auth = { ...state.auth, authenticated: false };
      updateAuthUI();
      const root = document.getElementById("view-root");
      if (root) root.innerHTML = "";
      showAuthGate("Signed out. Enter your credentials to unlock.");
    } else {
      openSettingsSection("users");
    }
  };
  const lockActionBtn = document.getElementById("btn-lock-action");
  if (lockActionBtn) lockActionBtn.onclick = handleAuthAction;
  const profileSignoutBtn = document.getElementById("btn-profile-signout");
  if (profileSignoutBtn) profileSignoutBtn.onclick = handleAuthAction;

  const pwToggle = document.getElementById("auth-pw-toggle");
  const pwInput = document.getElementById("auth-password");
  if (pwToggle && pwInput) {
    pwToggle.onclick = () => {
      const showing = pwInput.type === "text";
      pwInput.type = showing ? "password" : "text";
      pwToggle.textContent = showing ? "Show" : "Hide";
    };
  }

  const loginForm = document.getElementById("auth-login-form");
  if (loginForm) {
    loginForm.onsubmit = async (e) => {
      e.preventDefault();
      const subBtn = document.getElementById("auth-submit-btn");
      const errEl = document.getElementById("auth-error");
      subBtn.disabled = true;
      subBtn.textContent = "Signing in…";
      if (errEl) errEl.classList.add("hidden");
      try {
        const res = await apiFetch("/api/auth/login", {
          method: "POST",
          body: {
            username: document.getElementById("auth-username").value.trim(),
            password: document.getElementById("auth-password").value,
            remember: document.getElementById("auth-remember").checked,
          },
        });
        state.auth = res.auth || { enabled: true, authenticated: true };
        updateAuthUI();
        hideAuthGate();
        refreshSyncStatus();
        const h = location.hash.replace(/^#/, "").toLowerCase();
        switchTab(resolveRoute(h) ? h : navMemory.lastCategory);
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message || "Sign-in failed.";
          errEl.classList.remove("hidden");
        }
      } finally {
        subBtn.disabled = false;
        subBtn.textContent = "Sign In";
      }
    };
  }

  const setupForm = document.getElementById("auth-setup-form");
  if (setupForm) {
    setupForm.onsubmit = async (e) => {
      e.preventDefault();
      const subBtn = document.getElementById("auth-setup-submit-btn");
      const errEl = document.getElementById("auth-setup-error");
      const token = document.getElementById("auth-setup-token").value.trim();
      const username = document.getElementById("auth-setup-username").value.trim();
      const displayName = document.getElementById("auth-setup-display").value.trim();
      const pw = document.getElementById("auth-setup-password").value;
      const pw2 = document.getElementById("auth-setup-password2").value;
      if (errEl) errEl.classList.add("hidden");
      if (pw.length < 8) {
        if (errEl) {
          errEl.textContent = "Password must be at least 8 characters.";
          errEl.classList.remove("hidden");
        }
        return;
      }
      if (pw !== pw2) {
        if (errEl) {
          errEl.textContent = "Passwords do not match.";
          errEl.classList.remove("hidden");
        }
        return;
      }
      subBtn.disabled = true;
      subBtn.textContent = "Creating Admin…";
      try {
        const res = await apiFetch("/api/auth/setup", {
          method: "POST",
          body: {
            username,
            display_name: displayName,
            password: pw,
            setup_token: token,
          },
        });
        state.auth = res.auth || { enabled: true, authenticated: true, setup_required: false };
        updateAuthUI();
        hideAuthGate();
        refreshSyncStatus();
        showToast("Primary admin created — your dashboard is now protected.", "success");
        const h = location.hash.replace(/^#/, "").toLowerCase();
        switchTab(resolveRoute(h) ? h : navMemory.lastCategory);
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message || "Initial setup failed.";
          errEl.classList.remove("hidden");
        }
      } finally {
        subBtn.disabled = false;
        subBtn.textContent = "Create Admin & Unlock";
      }
    };
  }

  const runTopbarSync = async (mode, triggerBtn) => {
    const syncBtns = [
      document.getElementById("btn-sync-all"),
      document.getElementById("btn-sync-market"),
      document.getElementById("btn-sync-simplefin"),
    ].filter(Boolean);
    const icon = triggerBtn?.querySelector(".icon-sync");
    syncBtns.forEach((b) => { b.disabled = true; });
    if (icon) icon.classList.add("spin");
    try {
      const res = await apiFetch("/api/sync", { method: "POST", body: { mode } });
      showSyncToast(res);
      await refreshSyncStatus();
      closeTopbarPopovers();
      await renderCurrentTab();
    } catch (err) {
      showToast(`Sync failed: ${err.message}`, "error");
      await refreshSyncStatus();
    } finally {
      syncBtns.forEach((b) => { b.disabled = false; });
      if (icon) icon.classList.remove("spin");
    }
  };

  const syncAllBtn = document.getElementById("btn-sync-all");
  if (syncAllBtn) syncAllBtn.onclick = () => runTopbarSync("all", syncAllBtn);
  const syncMktBtn = document.getElementById("btn-sync-market");
  if (syncMktBtn) syncMktBtn.onclick = () => runTopbarSync("quotes", syncMktBtn);
  const syncSfBtn = document.getElementById("btn-sync-simplefin");
  if (syncSfBtn) syncSfBtn.onclick = () => runTopbarSync("simplefin", syncSfBtn);

  document.getElementById("modal-close").onclick = closeModal;
  const modalOverlay = document.getElementById("modal-overlay");
  let modalMouseDownOnBackdrop = false;
  modalOverlay.addEventListener("mousedown", (e) => {
    modalMouseDownOnBackdrop = e.target === modalOverlay;
  });
  modalOverlay.onclick = (e) => {
    if (e.target === modalOverlay && modalMouseDownOnBackdrop) closeModal();
    modalMouseDownOnBackdrop = false;
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeTopbarPopovers();
      closeModal();
      closeMobileMoreSheet();
    }
  });

  window.addEventListener("hashchange", () => {
    if ((state.auth?.enabled || state.auth?.setup_required) && !state.auth?.authenticated) return;
    const h = location.hash.replace(/^#/, "").toLowerCase();
    const res = resolveRoute(h);
    if (res && (res.category !== state.category || res.tab !== state.tab)) switchTab(h);
  });

  await refreshAuthStatus();
  if ((state.auth?.enabled || state.auth?.setup_required) && !state.auth?.authenticated) {
    const root = document.getElementById("view-root");
    if (root) root.innerHTML = "";
    showAuthGate("");
    return;
  }

  refreshSyncStatus();
  const initialHash = location.hash.replace(/^#/, "").toLowerCase();
  switchTab(resolveRoute(initialHash) ? initialHash : navMemory.lastCategory);
}

document.addEventListener("DOMContentLoaded", initShell);
