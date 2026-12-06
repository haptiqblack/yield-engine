// Modular Reports Board (Command Board) view

import {
  apiFetch as api,
  beginViewRender,
  escapeHtml,
  fmtDateShort,
  fmtMoney,
  fmtPct,
  fmtQty,
  showToast,
  state,
} from "../app.js";
import {
  renderReportsAccountValueChart,
  renderReportsGroupedBarChart,
  renderReportsNext12Chart,
  renderReportsPriceMAChart,
  renderReportsSparklineChart,
  renderReportsStackedBarChart,
} from "../charts.js";
import {
  IconCaretLeft,
  IconCaretRight,
  IconDotsSixVertical,
  IconDownloadSimple,
  IconSlidersHorizontal,
  IconX,
} from "../icons.js";

const PRICE_CARD_IDS = ["price_ma_1", "price_ma_2", "price_ma_3", "price_ma_4"];

const GRIP_SVG = IconDotsSixVertical({ size: 16, className: "rb-grip-icon" });

let activeDragCleanup = null;
let landedTimerId = null;

const boardState = {
  period: "1y",
  customizeOpen: false,
  selectedMonth: null,
  selectedNext12Month: null,
  selectedMonthFilter: "both", // both | cash | drip
  focusedSymbol: null,
  slot1Symbol: null,
  comingUpExpanded: false,
  next12Expanded: false,
  holdingsExpanded: false,
  acctValRange: "1y", // 3m | 6m | 1y | 2y | all
  acctValMode: "net", // net | gross
  priceCardOpts: {}, // { [cardId]: { tf: '1y'|'6m'|'90d'|'30d', show50: true, show100: false, show200: true } }
  priceCache: {}, // { [symbol]: data }
  newsCache: {}, // { [symbol]: items }
  estimatorResult: null,
  estimatorForm: { symbol: "QQQI", mode: "amount", value: "10000" },
  landedIds: [],
};

function getPriceOpts(cardId) {
  if (!boardState.priceCardOpts[cardId]) {
    boardState.priceCardOpts[cardId] = {
      tf: "1y",
      show50: true,
      show100: false,
      show200: true,
    };
  }
  return boardState.priceCardOpts[cardId];
}

function formatOxfordList(items) {
  if (!items || items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function downloadCsv(filename, headers, rows) {
  const esc = (v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [headers.map(esc).join(",")];
  for (const r of rows) {
    lines.push(r.map(esc).join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function cutoffForRange(latestDate, rangeKey) {
  if (!latestDate || rangeKey === "all") return null;
  const d = new Date(latestDate + "T00:00:00");
  const monthsBack =
    rangeKey === "3m" ? 3 : rangeKey === "6m" ? 6 : rangeKey === "1y" ? 12 : rangeKey === "2y" ? 24 : 999;
  d.setMonth(d.getMonth() - monthsBack);
  return d.toISOString().slice(0, 10);
}

function isRangeAvailable(list, rangeKey) {
  if (rangeKey === "all") return true;
  if (!list || list.length < 2) return false;
  const earliest = list[0].date;
  const latest = list[list.length - 1].date;
  const cutoff = cutoffForRange(latest, rangeKey);
  return Boolean(cutoff && earliest <= cutoff);
}

function filterSnapshotsByRange(list, rangeKey) {
  if (!list || list.length === 0 || rangeKey === "all") return list || [];
  const cutoff = cutoffForRange(list[list.length - 1].date, rangeKey);
  if (!cutoff) return list;
  const filtered = list.filter((x) => x.date >= cutoff);
  return filtered.length > 0 ? filtered : list;
}

function filterPriceSeriesByTimeframe(raw, tf) {
  const closes = raw?.daily_closes || [];
  if (!closes.length) {
    return {
      ...raw,
      filtered_closes: [],
      filtered_sma50: [],
      filtered_sma100: [],
      filtered_sma200: [],
      filtered_buys: [],
      filtered_ex_divs: [],
      filtered_paid: [],
    };
  }
  const lastDate = closes[closes.length - 1].date;
  const d = new Date(lastDate + "T00:00:00");
  if (tf === "30d") d.setDate(d.getDate() - 30);
  else if (tf === "90d") d.setDate(d.getDate() - 90);
  else if (tf === "6m") d.setMonth(d.getMonth() - 6);
  else d.setFullYear(d.getFullYear() - 1);
  const cutoff = d.toISOString().slice(0, 10);

  return {
    ...raw,
    filtered_closes: closes.filter((c) => c.date >= cutoff),
    filtered_sma50: (raw.sma50 || []).filter((p) => p.date >= cutoff),
    filtered_sma100: (raw.sma100 || []).filter((p) => p.date >= cutoff),
    filtered_sma200: (raw.sma200 || []).filter((p) => p.date >= cutoff),
    filtered_buys: (raw.buy_events || []).filter((b) => b.date >= cutoff),
    filtered_ex_divs: (raw.ex_div_events || []).filter((e) => e.date >= cutoff),
    filtered_paid: (raw.paid_events || []).filter((p) => p.date >= cutoff),
  };
}

export async function renderReports() {
  const { isCurrent } = beginViewRender("reports");
  const root = document.getElementById("view-root");
  root.innerHTML = `<div class="loading-state">Loading Reports Board…</div>`;

  let data;
  try {
    const qs = new URLSearchParams({
      account_id: state.accountId || "all",
      period: boardState.period,
    });
    data = await api(`/api/reports/board?${qs.toString()}`);
  } catch (err) {
    if (!isCurrent()) return;
    root.innerHTML = `<div class="empty-state">Failed to load Reports Board: ${escapeHtml(err.message)}</div>`;
    return;
  }
  if (!isCurrent()) return;

  if (data.empty) {
    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Reports</h1>
          <p class="page-subtitle">Connect an account or import transactions to populate the Reports Board.</p>
        </div>
      </div>
    `;
    return;
  }

  // Initialize defaults if unset or invalid for current range
  const monthList = data.monthly_cashflow || [];
  if (!boardState.selectedMonth || !monthList.some((m) => m.month === boardState.selectedMonth)) {
    const full = monthList.filter((m) => !m.is_current_month);
    boardState.selectedMonth = (full[full.length - 1] || monthList[monthList.length - 1])?.month || null;
  }
  const n12List = data.next_12_months?.months || [];
  if (!boardState.selectedNext12Month || !n12List.some((m) => m.month === boardState.selectedNext12Month)) {
    boardState.selectedNext12Month = n12List[0]?.month || null;
  }

  const defaultTopSymbol = data.holdings?.[0]?.symbol || "QQQI";
  if (!boardState.estimatorForm.symbol && defaultTopSymbol) {
    boardState.estimatorForm.symbol = defaultTopSymbol;
  }

  const layout = data.layout || { cards: [], margin_figures_enabled: true };
  if (!boardState.slot1Symbol) {
    const c1 = layout.cards.find((c) => c.id === "price_ma_1");
    boardState.slot1Symbol = boardState.focusedSymbol || c1?.symbol || defaultTopSymbol;
  } else if (boardState.focusedSymbol) {
    boardState.slot1Symbol = boardState.focusedSymbol;
  }

  async function persistLayout(reset = false) {
    try {
      const resp = await api("/api/reports/layout", {
        method: "PUT",
        body: reset ? { reset: true } : layout,
      });
      if (resp?.layout) {
        layout.cards = resp.layout.cards;
        layout.margin_figures_enabled = resp.layout.margin_figures_enabled;
      }
    } catch (err) {
      showToast(`Could not save board layout: ${err.message}`, "error");
    }
  }

  function getPriceCardSymbol(card) {
    if (card.id === "price_ma_1") {
      return boardState.slot1Symbol || card.symbol || defaultTopSymbol;
    }
    return card.symbol || defaultTopSymbol;
  }

  function getBoardContext() {
    const showMargin = layout.margin_figures_enabled !== false;
    const acctLabel = data.scope_meta.account_label;
    const snapDateLabel = fmtDateShort(data.scope_meta.latest_snapshot_date);
    const scopeText = `${escapeHtml(acctLabel)}, Since ${fmtDateShort(data.scope_meta.since_date)}${
      data.scope_meta.latest_tx_date ? `, Brokerage activity through ${fmtDateShort(data.scope_meta.latest_tx_date)}` : ""
    }`;
    const activeSym = boardState.slot1Symbol || defaultTopSymbol;
    const curMonthShort = data.coming_up?.cur_month_short || "Dec";
    return { showMargin, acctLabel, snapDateLabel, scopeText, activeSym, curMonthShort };
  }

  function updateCards(cardIds) {
    if (!isCurrent()) return;
    const ctx = getBoardContext();
    for (const cid of cardIds) {
      const card = layout.cards.find((c) => c.id === cid);
      if (card && card.visible) {
        hydrateCard(card, ctx.showMargin, ctx.activeSym, ctx.acctLabel, ctx.snapDateLabel, ctx.scopeText, ctx.curMonthShort);
      }
    }
  }

  function syncMonthSelection(nextMonth) {
    if (!nextMonth || nextMonth === boardState.selectedMonth) return;
    boardState.selectedMonth = nextMonth;
    updateCards(["monthly_dividends", "selected_month", "dividends_vs_margin", "account_value"]);
  }

  function renderFocusSlot() {
    const slot = document.getElementById("rb-focus-slot");
    if (!slot) return;
    const prevHeight = slot.offsetHeight;
    const prevBottom = slot.getBoundingClientRect().bottom;

    slot.innerHTML = boardState.focusedSymbol
      ? `
        <div class="rb-focus-banner">
          <span>Showing <strong>${escapeHtml(boardState.focusedSymbol)}</strong> across Coming up, Holdings, Top payers, Price &amp; Moving Averages, News, and Options.</span>
          <button type="button" id="rb-clear-focus" class="btn btn-secondary btn-sm">Show whole board</button>
        </div>
      `
      : "";

    const deltaH = slot.offsetHeight - prevHeight;
    if (prevBottom < 0 && deltaH !== 0) {
      window.scrollBy(0, deltaH);
    }

    document.getElementById("rb-clear-focus")?.addEventListener("click", () => {
      clearHoldingFocus();
    });
  }

  function syncHoldingFocus(sym) {
    if (!sym || sym === boardState.focusedSymbol) return;
    boardState.focusedSymbol = sym;
    boardState.slot1Symbol = sym;
    renderFocusSlot();
    updateCards(["coming_up", "holdings", "top_payers", "price_ma_1", "news", "options_by_underlying"]);
  }

  function clearHoldingFocus() {
    if (!boardState.focusedSymbol) return;
    boardState.focusedSymbol = null;
    renderFocusSlot();
    updateCards(["coming_up", "holdings", "top_payers", "price_ma_1", "options_by_underlying"]);
  }

  function updateSignalsMarginTile() {
    const showMargin = layout.margin_figures_enabled !== false;
    const sig = data.signals;
    const valEl = document.getElementById("rb-sig-cov-val");
    const subEl = document.getElementById("rb-sig-cov-sub");
    if (valEl) {
      valEl.textContent = !showMargin ? "Off" : sig.interest_covered !== null ? `${sig.interest_covered.toFixed(2)}×` : "—";
    }
    if (subEl) {
      subEl.textContent = !showMargin ? "Margin figures are switched off" : sig.interest_covered_sub;
    }
  }

  function renderCustomizeSlot() {
    const slot = document.getElementById("rb-customize-slot");
    const btn = document.getElementById("rb-customize-btn");
    if (btn) {
      btn.classList.toggle("btn-primary", boardState.customizeOpen);
      btn.classList.toggle("btn-secondary", !boardState.customizeOpen);
    }
    if (!slot) return;

    const showMargin = layout.margin_figures_enabled !== false;
    slot.innerHTML = boardState.customizeOpen
      ? `
        <section class="rb-customize-panel card" aria-label="Customize your board">
          <div class="rb-customize-head">
            <div>
              <strong>Customize your board</strong>
              <span class="muted" style="margin-left:8px; font-size:12px;">Click a card to turn it on or off, or use arrows to reorder.</span>
            </div>
            <div class="rb-customize-actions">
              <label class="rb-inline-ctrl">
                <span class="muted">Price card holding</span>
                <select id="rb-price-focus-select" class="select-sm">
                  <option value="">Choose a holding</option>
                  ${(data.holdings || [])
                    .map((h) => `<option value="${escapeHtml(h.symbol)}" ${layout.cards.find((c) => c.id === "price_ma_1")?.symbol === h.symbol ? "selected" : ""}>${escapeHtml(h.symbol)}</option>`)
                    .join("")}
                </select>
              </label>
              <button type="button" id="rb-margin-toggle" class="btn btn-secondary btn-sm" title="Switch margin figures off for an account that never borrows.">
                Margin figures: <strong>${showMargin ? "on" : "off"}</strong>
              </button>
              <button type="button" id="rb-reset-layout" class="btn btn-secondary btn-sm">Reset to the starting layout</button>
            </div>
          </div>
          <div class="rb-pill-grid">
            ${layout.cards
              .map(
                (c, idx) => `
                  <div class="rb-card-pill ${c.visible ? "is-on" : "is-off"}" data-cid="${escapeHtml(c.id)}">
                    <button type="button" class="rb-pill-toggle" data-cid="${escapeHtml(c.id)}" title="Toggle ${escapeHtml(c.title)}">
                      <span class="rb-pill-dot"></span>
                      <span class="rb-pill-label">${escapeHtml(c.title)}</span>
                    </button>
                    <div class="rb-pill-arrows">
                      <button type="button" class="rb-pill-move" data-cid="${escapeHtml(c.id)}" data-dir="-1" ${idx === 0 ? "disabled" : ""} title="Move earlier" aria-label="Move ${escapeHtml(c.title)} earlier">${IconCaretLeft({ size: 14 })}</button>
                      <button type="button" class="rb-pill-move" data-cid="${escapeHtml(c.id)}" data-dir="1" ${idx === layout.cards.length - 1 ? "disabled" : ""} title="Move later" aria-label="Move ${escapeHtml(c.title)} later">${IconCaretRight({ size: 14 })}</button>
                    </div>
                  </div>
                `
              )
              .join("")}
          </div>
        </section>
      `
      : "";

    if (!boardState.customizeOpen) return;

    document.getElementById("rb-margin-toggle")?.addEventListener("click", async () => {
      layout.margin_figures_enabled = !showMargin;
      renderCustomizeSlot();
      updateSignalsMarginTile();
      updateCards(["selected_month", "dividends_vs_margin", "account_value", "margin_used", "net_spread", "balance_sheet"]);
      await persistLayout();
    });

    document.getElementById("rb-reset-layout")?.addEventListener("click", async () => {
      await persistLayout(true);
      boardState.focusedSymbol = null;
      boardState.slot1Symbol = defaultTopSymbol;
      renderBoard();
    });

    document.getElementById("rb-price-focus-select")?.addEventListener("change", async (e) => {
      const sym = e.target.value || null;
      const c1 = layout.cards.find((x) => x.id === "price_ma_1");
      if (c1) {
        const wasHidden = !c1.visible;
        c1.symbol = sym;
        if (sym) {
          c1.visible = true;
          boardState.slot1Symbol = sym;
        }
        await persistLayout();
        if (wasHidden && c1.visible) {
          renderBoard();
        } else {
          updateCards(["price_ma_1", "news"]);
        }
      }
    });

    slot.querySelectorAll(".rb-pill-toggle").forEach((pillBtn) => {
      pillBtn.addEventListener("click", async () => {
        const cid = pillBtn.dataset.cid;
        const card = layout.cards.find((x) => x.id === cid);
        if (!card) return;
        card.visible = !card.visible;
        await persistLayout();
        renderBoard();
      });
    });

    slot.querySelectorAll(".rb-pill-move").forEach((moveBtn) => {
      moveBtn.addEventListener("click", async () => {
        const cid = moveBtn.dataset.cid;
        const dir = Number(moveBtn.dataset.dir);
        const idx = layout.cards.findIndex((x) => x.id === cid);
        const nextIdx = idx + dir;
        if (idx < 0 || nextIdx < 0 || nextIdx >= layout.cards.length) return;
        const tmp = layout.cards[idx];
        layout.cards[idx] = layout.cards[nextIdx];
        layout.cards[nextIdx] = tmp;
        await persistLayout();
        renderBoard();
      });
    });
  }

  async function loadPriceSeriesIfNeeded(sym) {
    if (!sym) return null;
    const key = `${sym}:${state.accountId || "all"}`;
    if (boardState.priceCache[key]) return boardState.priceCache[key];
    try {
      const qs = new URLSearchParams({ symbol: sym, account_id: state.accountId || "all" });
      const res = await api(`/api/reports/price-series?${qs.toString()}`);
      boardState.priceCache[key] = res;
      return res;
    } catch {
      return null;
    }
  }

  async function loadNewsIfNeeded(sym) {
    if (!sym) return [];
    if (boardState.newsCache[sym]) return boardState.newsCache[sym];
    try {
      const res = await api(`/api/reports/news?symbol=${encodeURIComponent(sym)}`);
      boardState.newsCache[sym] = res.items || [];
      return boardState.newsCache[sym];
    } catch {
      return [];
    }
  }

  function renderBoard() {
    if (!isCurrent()) return;
    if (activeDragCleanup) {
      activeDragCleanup();
      activeDragCleanup = null;
    }
    const { showMargin, acctLabel, snapDateLabel, scopeText, activeSym, curMonthShort } = getBoardContext();
    const sig = data.signals;

    const accountsOpts = [
      `<option value="all" ${state.accountId === "all" ? "selected" : ""}>All Accounts (${data.accounts.length})</option>`,
      ...data.accounts.map(
        (a) => `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`
      ),
    ].join("");

    const periods = [
      { id: "3m", label: "3 Months" },
      { id: "6m", label: "6 Months" },
      { id: "1y", label: "1 Year" },
      { id: "ytd", label: "YTD" },
      { id: "all", label: "All Time" },
    ];

    const visibleCards = layout.cards.filter((c) => c.visible);

    root.innerHTML = `
      <div class="rb-page">
        <div class="rb-header">
          <h1 class="page-title" style="margin:0;">Reports</h1>
          <button type="button" id="rb-customize-btn" class="btn ${boardState.customizeOpen ? "btn-primary" : "btn-secondary"} btn-sm rb-customize-btn">
            ${IconSlidersHorizontal({ size: 16 })}
            <span>Customize</span>
          </button>
        </div>

        <div class="rb-toolbar">
          <div class="rb-filters">
            <select id="rb-account-select" class="select-sm" aria-label="Select account to view">${accountsOpts}</select>
            <select id="rb-period-select" class="select-sm" aria-label="Period">
              ${periods.map((p) => `<option value="${p.id}" ${boardState.period === p.id ? "selected" : ""}>${p.label}</option>`).join("")}
            </select>
          </div>
          <p class="rb-helper-text">
            Drag a card by its title onto another card and the two trade places, each taking the size of its new spot. S, M and L size it. Customize switches cards on and off.
          </p>
        </div>

        <div id="rb-customize-slot"></div>

        <section class="rb-signals" aria-label="Signals">
          <div class="rb-signals-grid">
            <div class="rb-sig-card">
              <div class="rb-sig-label">PAID PER DAY</div>
              <div class="rb-sig-val">${fmtMoney(sig.paid_per_day)}</div>
              <div class="rb-sig-sub">${escapeHtml(sig.paid_per_day_sub)}</div>
            </div>
            <div class="rb-sig-card">
              <div class="rb-sig-label">BEST MONTH</div>
              <div class="rb-sig-val">${fmtMoney(sig.best_month)}</div>
              <div class="rb-sig-sub">${escapeHtml(sig.best_month_sub)}</div>
            </div>
            <div class="rb-sig-card">
              <div class="rb-sig-label">INTEREST COVERED</div>
              <div class="rb-sig-val" id="rb-sig-cov-val">${!showMargin ? "Off" : sig.interest_covered !== null ? `${sig.interest_covered.toFixed(2)}×` : "—"}</div>
              <div class="rb-sig-sub" id="rb-sig-cov-sub">${!showMargin ? "Margin figures are switched off" : escapeHtml(sig.interest_covered_sub)}</div>
            </div>
            <div class="rb-sig-card">
              <div class="rb-sig-label">TOP THREE HOLDINGS</div>
              <div class="rb-sig-val">${sig.top_three_pct}%</div>
              <div class="rb-sig-sub">${sig.top_three_names.length ? `${escapeHtml(formatOxfordList(sig.top_three_names))} paid ${sig.top_three_pct}% of dividends in this range` : "No dividends in this range"}</div>
            </div>
            <div class="rb-sig-card">
              <div class="rb-sig-label">PROJECTED FOR ${escapeHtml(sig.cur_month_name).toUpperCase()}</div>
              <div class="rb-sig-val">${fmtMoney(sig.cur_projected_total)}</div>
              <div class="rb-sig-sub">${fmtMoney(sig.cur_received_so_far)} received so far, ${sig.cur_still_expected_count} still expected</div>
            </div>
            <div class="rb-sig-card">
              <div class="rb-sig-label">NET VALUE GROWTH</div>
              <div class="rb-sig-val ${sig.net_value_growth >= 0 ? "pos" : "neg"}">${fmtMoney(sig.net_value_growth, { signed: true })}</div>
              <div class="rb-sig-sub">${fmtDateShort(sig.growth_begin_date)} to ${fmtDateShort(sig.growth_end_date)}. Includes deposits and withdrawals</div>
            </div>
          </div>
          <div class="rb-scope-foot">${scopeText}</div>
        </section>

        <div id="rb-focus-slot"></div>

        <div class="rb-grid" id="rb-board-grid">
          ${visibleCards.map((c) => renderCardShell(c, scopeText)).join("")}
        </div>
      </div>
    `;

    renderCustomizeSlot();
    renderFocusSlot();
    visibleCards.forEach((c) => hydrateCard(c, showMargin, activeSym, acctLabel, snapDateLabel, scopeText, curMonthShort));

    // Bind global controls
    document.getElementById("rb-customize-btn")?.addEventListener("click", () => {
      boardState.customizeOpen = !boardState.customizeOpen;
      renderCustomizeSlot();
    });

    document.getElementById("rb-account-select")?.addEventListener("change", (e) => {
      state.accountId = e.target.value;
      boardState.priceCache = {};
      renderReports();
    });

    document.getElementById("rb-period-select")?.addEventListener("change", (e) => {
      boardState.period = e.target.value;
      renderReports();
    });

    // Bind card chrome: size S/M/L (in place!), hide × (in place!), pointer drag-and-drop swap
    root.querySelectorAll(".rb-size-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const cid = btn.dataset.cid;
        const sz = btn.dataset.size;
        const card = layout.cards.find((x) => x.id === cid);
        if (!card || card.size === sz) return;
        card.size = sz;
        const cardEl = btn.closest(".rb-card");
        if (cardEl) {
          cardEl.classList.remove("rb-span-s", "rb-span-m", "rb-span-l");
          cardEl.classList.add(sz === "S" ? "rb-span-s" : sz === "L" ? "rb-span-l" : "rb-span-m");
          cardEl.querySelectorAll(".rb-size-btn").forEach((b) => {
            b.classList.toggle("active", b.dataset.size === sz);
          });
        }
        await persistLayout();
      });
    });

    root.querySelectorAll(".rb-hide-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const cid = btn.dataset.cid;
        const card = layout.cards.find((x) => x.id === cid);
        if (!card) return;
        card.visible = false;
        btn.closest(".rb-card")?.remove();
        if (boardState.customizeOpen) renderCustomizeSlot();
        await persistLayout();
      });
    });

    // Pointer-based drag-and-drop card swapping (matches P2P CommandBoard)
    const gridEl = document.getElementById("rb-board-grid");
    root.querySelectorAll(".rb-drag-handle").forEach((handle) => {
      handle.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        const srcId = handle.dataset.cid;
        const srcCardEl = handle.closest(".rb-card");
        const srcCard = layout.cards.find((x) => x.id === srcId);
        if (!srcCardEl || !srcCard || !gridEl) return;

        e.preventDefault();
        if (activeDragCleanup) {
          activeDragCleanup();
          activeDragCleanup = null;
        }

        const startX = e.clientX;
        const startY = e.clientY;
        let lastClientY = e.clientY;
        let dragging = false;
        let hoveredTargetId = null;
        let hoveredTargetEl = null;
        let overlayEl = null;
        let rafScrollId = null;

        const clearTargetHighlight = () => {
          if (hoveredTargetEl) {
            hoveredTargetEl.classList.remove("is-drop-target");
            hoveredTargetEl.querySelector(".rb-drop-note")?.remove();
          }
          hoveredTargetEl = null;
          hoveredTargetId = null;
        };

        const cleanup = () => {
          if (rafScrollId) {
            cancelAnimationFrame(rafScrollId);
            rafScrollId = null;
          }
          window.removeEventListener("pointermove", onPointerMove);
          window.removeEventListener("pointerup", onPointerUp);
          window.removeEventListener("pointercancel", onPointerCancel);
          window.removeEventListener("keydown", onKeyDown);
          clearTargetHighlight();
          srcCardEl.classList.remove("is-dragging");
          document.body.classList.remove("rb-is-moving");
          delete gridEl.dataset.moving;
          if (overlayEl) {
            overlayEl.remove();
            overlayEl = null;
          }
          if (activeDragCleanup === cleanup) {
            activeDragCleanup = null;
          }
        };

        const stepEdgeScroll = () => {
          if (!dragging) return;
          const vh = window.innerHeight;
          if (lastClientY < 80) {
            const delta = Math.ceil(((80 - lastClientY) / 80) * 14);
            window.scrollBy(0, -delta);
          } else if (lastClientY > vh - 80) {
            const delta = Math.ceil(((lastClientY - (vh - 80)) / 80) * 14);
            window.scrollBy(0, delta);
          }
          rafScrollId = requestAnimationFrame(stepEdgeScroll);
        };

        const onPointerMove = (ev) => {
          lastClientY = ev.clientY;
          if (!dragging) {
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
            dragging = true;
            document.body.classList.add("rb-is-moving");
            gridEl.dataset.moving = srcId;
            srcCardEl.classList.add("is-dragging");

            overlayEl = document.createElement("div");
            overlayEl.className = "rb-drag-tag";
            overlayEl.innerHTML = `${GRIP_SVG}<span class="rb-drag-tag-title">${escapeHtml(srcCard.title)}</span>`;
            document.body.appendChild(overlayEl);

            rafScrollId = requestAnimationFrame(stepEdgeScroll);
          }

          if (overlayEl) {
            overlayEl.style.transform = `translate3d(${Math.round(ev.clientX - 24)}px, ${Math.round(ev.clientY - 18)}px, 0)`;
          }

          let nextTargetEl = null;
          let nextTargetId = null;
          const cards = gridEl.querySelectorAll(".rb-card");
          for (const cEl of cards) {
            const cid = cEl.dataset.cid;
            if (cid === srcId) continue;
            const rect = cEl.getBoundingClientRect();
            if (ev.clientX >= rect.left && ev.clientX <= rect.right && ev.clientY >= rect.top && ev.clientY <= rect.bottom) {
              nextTargetEl = cEl;
              nextTargetId = cid;
              break;
            }
          }

          if (nextTargetId !== hoveredTargetId) {
            clearTargetHighlight();
            hoveredTargetId = nextTargetId;
            hoveredTargetEl = nextTargetEl;
            if (hoveredTargetEl && hoveredTargetId) {
              const targetCard = layout.cards.find((x) => x.id === hoveredTargetId);
              const sizeDiff = Boolean(targetCard && targetCard.size !== srcCard.size);
              hoveredTargetEl.classList.add("is-drop-target");
              const note = document.createElement("span");
              note.className = "rb-drop-note";
              note.setAttribute("aria-hidden", "true");
              note.innerHTML = `<span>Drop to trade places</span>${
                sizeDiff ? `<span class="rb-drop-sub">Each takes the size of its new spot</span>` : ""
              }`;
              hoveredTargetEl.appendChild(note);
            }
          }
        };

        const onKeyDown = (ev) => {
          if (ev.key === "Escape") {
            cleanup();
          }
        };

        const onPointerCancel = () => {
          cleanup();
        };

        const onPointerUp = async () => {
          const didDrag = dragging;
          const targetId = hoveredTargetId;
          cleanup();
          if (!didDrag || !targetId || targetId === srcId) return;

          const i1 = layout.cards.findIndex((x) => x.id === srcId);
          const i2 = layout.cards.findIndex((x) => x.id === targetId);
          if (i1 < 0 || i2 < 0) return;

          const s1 = layout.cards[i1].size;
          const s2 = layout.cards[i2].size;
          const tmp = layout.cards[i1];
          layout.cards[i1] = layout.cards[i2];
          layout.cards[i2] = tmp;
          // Each takes the size of its new spot
          layout.cards[i1].size = s1;
          layout.cards[i2].size = s2;

          boardState.landedIds = [srcId, targetId];
          if (landedTimerId) clearTimeout(landedTimerId);
          await persistLayout();
          renderBoard();
          landedTimerId = setTimeout(() => {
            boardState.landedIds = [];
            document.querySelectorAll(".rb-card.rb-card-landed").forEach((el) => el.classList.remove("rb-card-landed"));
          }, 1250);
        };

        activeDragCleanup = cleanup;
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
        window.addEventListener("keydown", onKeyDown);
      });
    });
  }

  function renderCardShell(card, scopeText) {
    const spanClass = card.size === "S" ? "rb-span-s" : card.size === "L" ? "rb-span-l" : "rb-span-m";
    const landedClass = boardState.landedIds.includes(card.id) ? "rb-card-landed" : "";
    return `
      <article class="card rb-card ${spanClass} ${landedClass}" data-cid="${escapeHtml(card.id)}">
        <div class="rb-card-head">
          <button type="button" class="rb-drag-handle" data-cid="${escapeHtml(card.id)}" title="Drag onto another card to trade places" aria-roledescription="sortable">
            ${GRIP_SVG}
            <h2 class="rb-card-title">${escapeHtml(card.title)}</h2>
          </button>
          <div class="rb-card-controls">
            <div class="rb-size-group" role="group" aria-label="Card size">
              ${["S", "M", "L"]
                .map(
                  (sz) =>
                    `<button type="button" class="rb-size-btn ${card.size === sz ? "active" : ""}" data-cid="${escapeHtml(card.id)}" data-size="${sz}">${sz}</button>`
                )
                .join("")}
            </div>
            <button type="button" class="rb-hide-btn" data-cid="${escapeHtml(card.id)}" title="Hide ${escapeHtml(card.title)}" aria-label="Hide ${escapeHtml(card.title)}">${IconX({ size: 14 })}</button>
          </div>
        </div>
        <div class="rb-card-body" id="rb-body-${escapeHtml(card.id)}"></div>
        <footer class="rb-card-foot" id="rb-foot-${escapeHtml(card.id)}">${scopeText}</footer>
      </article>
    `;
  }

  function hydrateCard(card, showMargin, activeSym, acctLabel, snapDateLabel, scopeText, curMonthShort) {
    const body = document.getElementById(`rb-body-${card.id}`);
    const foot = document.getElementById(`rb-foot-${card.id}`);
    if (!body) return;

    const selMonthObj =
      (data.monthly_cashflow || []).find((m) => m.month === boardState.selectedMonth) ||
      (data.monthly_cashflow || [])[0];

    if (card.id === "monthly_dividends") {
      const totalCashDrip = (data.monthly_cashflow || []).reduce((s, m) => s + Number(m.total_dividends || 0), 0);
      body.innerHTML = `
        <div class="rb-card-subrow">
          <span class="muted">Click any month. The selected month card and linked cards follow it.</span>
          <button type="button" class="rb-csv-link" id="rb-csv-monthly">${IconDownloadSimple({ size: 16 })}<span>CSV</span></button>
        </div>
        <div id="rb-chart-monthly" class="rb-chart-box" data-height="386" style="height:386px;"></div>
        <div class="rb-legend-row rb-legend-center">
          <span><i class="rb-dot" style="background:#8ddcdc;"></i> Cash Dividends</span>
          <span><i class="rb-dot" style="background:#34c77b;"></i> DRIP Dividends</span>
          <span><i class="rb-dot rb-dot-dashed"></i> Projected (rest of ${escapeHtml(curMonthShort)})</span>
        </div>
      `;
      if (foot) foot.innerHTML = `Cash + DRIP = ${fmtMoney(totalCashDrip)} received income (${scopeText})`;
      renderReportsStackedBarChart(
        document.getElementById("rb-chart-monthly"),
        data.monthly_cashflow,
        boardState.selectedMonth,
        (mk) => {
          syncMonthSelection(mk);
        },
        fmtMoney
      );
      document.getElementById("rb-csv-monthly")?.addEventListener("click", () => {
        const todayStr = new Date().toISOString().slice(0, 10);
        downloadCsv(
          `dividends-monthly-cash-vs-drip-${todayStr}.csv`,
          ["Month", "Cash Dividends", "DRIP Dividends", "Total Received", "Projected"],
          (data.monthly_cashflow || []).map((m) => [
            m.month,
            m.cash_dividends,
            m.drip_dividends,
            m.total_dividends,
            m.projected_dividends,
          ])
        );
      });
      return;
    }

    if (card.id === "selected_month") {
      const mk = selMonthObj?.month || "";
      const rawItems = (data.monthly_holding_dividends || {})[mk] || [];
      const f = boardState.selectedMonthFilter;
      const items = rawItems
        .map((it) => ({
          ...it,
          val: f === "cash" ? it.cash : f === "drip" ? it.drip : it.total,
        }))
        .filter((it) => it.val > 0)
        .sort((a, b) => b.val - a.val);
      const maxVal = Math.max(1, ...items.map((i) => i.val));

      const filterBtns = [
        { k: "both", l: "Both" },
        { k: "cash", l: "Cash" },
        { k: "drip", l: "DRIP" },
      ];

      body.innerHTML = `
        <div class="rb-hero-block">
          <div class="rb-k-lbl">Dividends ${escapeHtml(selMonthObj?.label || "")}</div>
          <div class="rb-hero-num">${fmtMoney(selMonthObj?.total_dividends || 0)}</div>
        </div>
        <div class="rb-kpi-strip">
          <div><div class="rb-k-lbl">Cash</div><div class="rb-sub-val">${fmtMoney(selMonthObj?.cash_dividends || 0)}</div></div>
          <div><div class="rb-k-lbl">DRIP</div><div class="rb-sub-val pos">${fmtMoney(selMonthObj?.drip_dividends || 0)}</div></div>
          ${
            showMargin
              ? `<div><div class="rb-k-lbl">Margin interest</div><div class="rb-sub-val neg">${fmtMoney(selMonthObj?.margin_interest || 0)}</div></div>
                 <div><div class="rb-k-lbl">Net spread</div><div class="rb-sub-val ${(selMonthObj?.net_spread || 0) >= 0 ? "pos" : "neg"}">${fmtMoney(selMonthObj?.net_spread || 0)}</div></div>`
              : ""
          }
        </div>
        <div class="rb-card-subrow" style="margin-top:6px;">
          <strong>${escapeHtml(selMonthObj?.full_label || "")} by Holding</strong>
          <div style="display:flex; gap:8px; align-items:center;">
            <div class="rb-seg">
              ${filterBtns
                .map((m) => `<button type="button" class="rb-seg-btn ${f === m.k ? "active" : ""}" data-smf="${m.k}">${m.l}</button>`)
                .join("")}
            </div>
            <button type="button" class="rb-csv-link" id="rb-csv-selmonth">${IconDownloadSimple({ size: 16 })}<span>CSV</span></button>
          </div>
        </div>
        <div class="rb-hbar-list rb-hbar-list-sm">
          ${
            items.length
              ? items
                  .map((it) => {
                    const cashPct = (it.cash / maxVal) * 100;
                    const dripPct = (it.drip / maxVal) * 100;
                    const singlePct = (it.val / maxVal) * 100;
                    return `
                      <div class="rb-hbar-row">
                        <span class="rb-hbar-sym">${escapeHtml(it.symbol)}</span>
                        <div class="rb-hbar-track">
                          ${
                            f === "both"
                              ? `<span class="rb-hbar-fill" style="width:${cashPct.toFixed(1)}%; background:#8ddcdc;"></span><span class="rb-hbar-fill" style="width:${dripPct.toFixed(1)}%; background:#34c77b;"></span>`
                              : `<span class="rb-hbar-fill" style="width:${singlePct.toFixed(1)}%; background:${f === "drip" ? "#34c77b" : "#8ddcdc"};"></span>`
                          }
                        </div>
                        <span class="rb-hbar-val">${fmtMoney(it.val)}</span>
                      </div>
                    `;
                  })
                  .join("")
              : `<div class="empty-state">No dividends in ${escapeHtml(selMonthObj?.full_label || "this month")}.</div>`
          }
        </div>
      `;
      if (foot) foot.textContent = `${acctLabel} — ${selMonthObj?.full_label || ""}`;
      body.querySelectorAll("[data-smf]").forEach((b) => {
        b.addEventListener("click", () => {
          const nextFilter = b.dataset.smf;
          if (nextFilter === boardState.selectedMonthFilter) return;
          const prevListScroll = body.querySelector(".rb-hbar-list")?.scrollTop || 0;
          boardState.selectedMonthFilter = nextFilter;
          updateCards(["selected_month"]);
          const nextList = document.querySelector("#rb-body-selected_month .rb-hbar-list");
          if (nextList) nextList.scrollTop = prevListScroll;
        });
      });
      document.getElementById("rb-csv-selmonth")?.addEventListener("click", () => {
        downloadCsv(
          `dividends-${mk}-${f}.csv`,
          ["Holding", "Cash", "DRIP", "Total"],
          items.map((it) => [it.symbol, it.cash, it.drip, it.total])
        );
      });
      return;
    }

    if (card.id === "dividends_vs_margin") {
      body.innerHTML = `
        <div class="rb-kpi-strip">
          <div><div class="rb-k-lbl">Dividends, ${escapeHtml(selMonthObj?.label || "")}</div><div class="rb-sub-val pos">${fmtMoney(selMonthObj?.total_dividends || 0)}</div></div>
          ${
            showMargin
              ? `<div><div class="rb-k-lbl">Margin interest</div><div class="rb-sub-val neg">${fmtMoney(selMonthObj?.margin_interest || 0)}</div></div>
                 <div><div class="rb-k-lbl">Net spread</div><div class="rb-sub-val ${(selMonthObj?.net_spread || 0) >= 0 ? "pos" : "neg"}">${fmtMoney(selMonthObj?.net_spread || 0)}</div></div>`
              : ""
          }
        </div>
        <div id="rb-chart-div-vs-mi" class="rb-chart-box" data-height="215" style="height:215px;"></div>
        <div class="rb-legend-row rb-legend-center">
          <span><i class="rb-dot" style="background:#34c77b;"></i> Dividends</span>
          ${showMargin ? `<span><i class="rb-dot" style="background:#e55b5b;"></i> Margin interest</span>` : ""}
          <span><i class="rb-dot rb-dot-dashed"></i> Projected (rest of ${escapeHtml(curMonthShort)})</span>
        </div>
      `;
      if (foot) foot.innerHTML = scopeText;
      renderReportsGroupedBarChart(
        document.getElementById("rb-chart-div-vs-mi"),
        data.monthly_cashflow,
        boardState.selectedMonth,
        showMargin,
        (mk) => {
          syncMonthSelection(mk);
        },
        fmtMoney
      );
      return;
    }

    if (card.id === "coming_up") {
      const cu = data.coming_up || {
        month_label: "",
        prior_month_short: "Prior",
        cur_month_short: "Cur",
        total_still_due: 0,
        holdings_count: 0,
        items: [],
      };
      const allItems = cu.items || [];
      let shown = boardState.comingUpExpanded ? allItems : allItems.slice(0, 7);
      if (!boardState.comingUpExpanded && boardState.focusedSymbol) {
        const focusedItem = allItems.find((it) => it.symbol === boardState.focusedSymbol);
        if (focusedItem && !shown.some((it) => it.symbol === focusedItem.symbol)) {
          shown = [...shown, focusedItem];
        }
      }
      body.innerHTML = `
        <div class="rb-coming-head">
          <div class="rb-k-lbl">Still due in ${escapeHtml(cu.month_label)}</div>
          <div class="rb-coming-val-row">
            <span class="rb-num-2xl">${fmtMoney(cu.total_still_due)}</span>
            <span class="muted">${cu.holdings_count} holdings</span>
          </div>
        </div>
        ${
          shown.length
            ? `
            <div class="table-wrap">
              <table class="data-table rb-compact-table rb-table-coming">
                <thead>
                  <tr>
                    <th>Holding</th>
                    <th>Est. pay day</th>
                    <th class="num">${escapeHtml(cu.prior_month_short || "Prior")}</th>
                    <th class="num">${escapeHtml(cu.cur_month_short || "Cur")} projected</th>
                    <th class="num">Change</th>
                    <th class="num">Still due</th>
                  </tr>
                </thead>
                <tbody>
                  ${shown
                    .map((it) => {
                      const focused = boardState.focusedSymbol === it.symbol;
                      let deltaHtml = `<span class="rb-same-pill">same</span>`;
                      if (it.delta !== null && it.delta !== undefined) {
                        if (it.delta > 0.01) deltaHtml = `<span class="pos">▲ ${fmtMoney(it.delta)}</span>`;
                        else if (it.delta < -0.01) deltaHtml = `<span class="neg">▼ ${fmtMoney(Math.abs(it.delta))}</span>`;
                      }
                      return `
                        <tr class="rb-click-row ${focused ? "is-focused" : ""}" data-focus-sym="${escapeHtml(it.symbol)}" aria-pressed="${focused ? "true" : "false"}">
                          <td><strong>${escapeHtml(it.symbol)}</strong></td>
                          <td class="muted">${escapeHtml(it.pay_days_label)}</td>
                          <td class="num muted">${fmtMoney(it.prior_month)}</td>
                          <td class="num">${fmtMoney(it.projected)}</td>
                          <td class="num">${deltaHtml}</td>
                          <td class="num"><strong>${fmtMoney(it.still_due)}</strong></td>
                        </tr>
                      `;
                    })
                    .join("")}
                </tbody>
              </table>
            </div>
            ${
              allItems.length > 7
                ? `<button type="button" class="btn btn-secondary btn-sm rb-expand-btn" id="rb-toggle-coming">${
                    boardState.comingUpExpanded ? "Show fewer" : `Show all ${allItems.length}`
                  }</button>`
                : ""
            }
          `
            : `<div class="empty-state">No remaining dividends scheduled for ${escapeHtml(cu.month_label)}.</div>`
        }
        <p class="rb-disclaimer">Projected dividend income is an estimate based on historical payments and declared dividends. Actual income may differ materially.</p>
      `;
      if (foot) foot.textContent = `${acctLabel} — Estimate for the open month`;
      body.querySelectorAll("[data-focus-sym]").forEach((tr) => {
        tr.addEventListener("click", () => {
          syncHoldingFocus(tr.dataset.focusSym);
        });
      });
      document.getElementById("rb-toggle-coming")?.addEventListener("click", () => {
        boardState.comingUpExpanded = !boardState.comingUpExpanded;
        updateCards(["coming_up"]);
      });
      return;
    }

    if (card.id === "next_12_months") {
      const n12 = data.next_12_months || { total_12m: 0, monthly_avg: 0, months: [] };
      const selN12 = (n12.months || []).find((m) => m.month === boardState.selectedNext12Month) || n12.months?.[0];
      const items = selN12?.items || [];
      const shown = boardState.next12Expanded ? items : items.slice(0, 7);

      body.innerHTML = `
        <div class="rb-kpi-strip">
          <div><div class="rb-k-lbl">Estimated income, next 12 months</div><div class="rb-num-2xl">${fmtMoney(n12.total_12m)}</div></div>
          <div><div class="rb-k-lbl">Monthly average</div><div class="rb-num-md">${fmtMoney(n12.monthly_avg)}</div></div>
        </div>
        <div id="rb-chart-next12" class="rb-chart-box" data-height="190" style="height:190px;"></div>
        <div class="rb-legend-row rb-legend-center">
          <span><i class="rb-dot" style="background:#34c77b;"></i> Announced</span>
          <span><i class="rb-dot" style="background:#8ddcdc;"></i> Estimated</span>
        </div>
        ${
          selN12
            ? `
            <div class="rb-card-subrow" style="margin-top:4px;">
              <strong>${escapeHtml(selN12.label)} still due</strong>
              <span class="muted">Total ${fmtMoney(selN12.total)}</span>
            </div>
            <div class="table-wrap">
              <table class="data-table rb-compact-table rb-table-n12">
                <thead>
                  <tr>
                    <th>Holding</th>
                    <th>Pay day</th>
                    <th>Status</th>
                    <th>Frequency</th>
                    <th class="num">Est. income</th>
                  </tr>
                </thead>
                <tbody>
                  ${shown
                    .map(
                      (it) => `
                      <tr>
                        <td><strong>${escapeHtml(it.symbol)}</strong></td>
                        <td class="muted">${escapeHtml(it.pay_day)}</td>
                        <td><span class="rb-status-badge is-${escapeHtml(it.status_kind || "estimated")}">${escapeHtml(it.status_label || "Estimated")}</span></td>
                        <td class="muted">${escapeHtml(it.frequency || "Monthly")}</td>
                        <td class="num"><strong>${fmtMoney(it.est_income)}</strong></td>
                      </tr>
                    `
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
            ${
              items.length > 7
                ? `<button type="button" class="btn btn-secondary btn-sm rb-expand-btn" id="rb-toggle-n12">${
                    boardState.next12Expanded ? "Show fewer" : `Show all ${items.length}`
                  }</button>`
                : ""
            }
          `
            : ""
        }
        <p class="rb-disclaimer">Projected dividend income is an estimate based on historical payments and declared dividends. Actual income may differ materially.</p>
      `;
      if (foot) foot.textContent = `${acctLabel} — Estimate for the next 12 months`;
      renderReportsNext12Chart(
        document.getElementById("rb-chart-next12"),
        n12.months,
        boardState.selectedNext12Month,
        (mk) => {
          if (!mk || mk === boardState.selectedNext12Month) return;
          boardState.selectedNext12Month = mk;
          updateCards(["next_12_months"]);
        },
        fmtMoney
      );
      document.getElementById("rb-toggle-n12")?.addEventListener("click", () => {
        boardState.next12Expanded = !boardState.next12Expanded;
        updateCards(["next_12_months"]);
      });
      return;
    }

    if (card.id === "account_value") {
      const barsAll = data.account_value?.monthly_bars || [];
      const rangeKeys = ["3m", "6m", "1y", "2y", "all"];
      const availMap = {};
      rangeKeys.forEach((rk) => {
        availMap[rk] = isRangeAvailable(barsAll, rk);
      });
      if (!availMap[boardState.acctValRange]) {
        boardState.acctValRange = "all";
      }
      const bars = filterSnapshotsByRange(barsAll, boardState.acctValRange);
      const beg = bars[0]?.net_equity ?? data.account_value?.current_net_equity ?? 0;
      const end = bars[bars.length - 1]?.net_equity ?? data.account_value?.current_net_equity ?? 0;
      const chg = end - beg;
      const selBar = bars.find((b) => b.month === boardState.selectedMonth) || bars[bars.length - 1];

      body.innerHTML = `
        <div class="rb-card-subrow">
          <div class="rb-seg">
            ${rangeKeys
              .map((r) => `<button type="button" class="rb-seg-btn ${boardState.acctValRange === r ? "active" : ""}" data-avr="${r}" ${!availMap[r] ? "disabled" : ""}>${r.toUpperCase()}</button>`)
              .join("")}
          </div>
          ${
            showMargin
              ? `<div class="rb-seg">
                  <button type="button" class="rb-seg-btn ${boardState.acctValMode === "net" ? "active" : ""}" data-avm="net">Net</button>
                  <button type="button" class="rb-seg-btn ${boardState.acctValMode === "gross" ? "active" : ""}" data-avm="gross">Gross</button>
                </div>`
              : ""
          }
        </div>
        <div class="rb-kpi-strip" style="margin-top:6px;">
          <div><div class="rb-k-lbl">Beginning net equity</div><div class="rb-stat-num">${fmtMoney(beg)}</div></div>
          <div><div class="rb-k-lbl">Ending net equity</div><div class="rb-stat-num">${fmtMoney(end)}</div></div>
          <div><div class="rb-k-lbl">Change</div><div class="rb-stat-num ${chg >= 0 ? "pos" : "neg"}">${fmtMoney(chg, { signed: true })}</div></div>
        </div>
        <div id="rb-chart-acctval" class="rb-chart-box" data-height="215" style="height:215px;"></div>
        <div class="rb-legend-row" style="justify-content:space-between;">
          <div style="display:flex; gap:14px;">
            <span><i class="rb-dot" style="background:#8ddcdc;"></i> Net equity (yours)</span>
            ${showMargin && boardState.acctValMode === "gross" ? `<span><i class="rb-dot" style="background:#e55b5b;"></i> Margin used (borrowed)</span>` : ""}
          </div>
          ${
            selBar
              ? `<span class="muted">${fmtDateShort(selBar.date)}: Net ${fmtMoney(selBar.net_equity)}${showMargin ? `, Margin ${fmtMoney(selBar.margin_used)}` : ""}</span>`
              : ""
          }
        </div>
      `;
      if (foot) foot.textContent = `${acctLabel} — Balances as of ${snapDateLabel}`;
      renderReportsAccountValueChart(
        document.getElementById("rb-chart-acctval"),
        bars,
        boardState.acctValMode,
        showMargin,
        selBar?.date,
        (bar) => {
          syncMonthSelection(bar.month);
        },
        fmtMoney
      );
      body.querySelectorAll("[data-avr]").forEach((b) => {
        b.addEventListener("click", () => {
          if (b.disabled || b.dataset.avr === boardState.acctValRange) return;
          boardState.acctValRange = b.dataset.avr;
          updateCards(["account_value"]);
        });
      });
      body.querySelectorAll("[data-avm]").forEach((b) => {
        b.addEventListener("click", () => {
          if (b.dataset.avm === boardState.acctValMode) return;
          boardState.acctValMode = b.dataset.avm;
          updateCards(["account_value"]);
        });
      });
      return;
    }

    if (card.id === "net_equity") {
      const snaps = filterSnapshotsByRange(data.account_value?.daily_snapshots || [], boardState.period);
      body.innerHTML = `
        <div class="rb-num-2xl">${fmtMoney(data.account_value?.current_net_equity || 0)}</div>
        <div id="rb-chart-neteq" class="rb-chart-box" data-height="170" style="height:170px;"></div>
      `;
      if (foot) foot.textContent = `${acctLabel} — Balances as of ${snapDateLabel}`;
      renderReportsSparklineChart(document.getElementById("rb-chart-neteq"), snaps, "net_equity", "#8ddcdc", fmtMoney);
      return;
    }

    if (card.id === "margin_used") {
      const snaps = filterSnapshotsByRange(data.account_value?.daily_snapshots || [], boardState.period);
      body.innerHTML = `
        <div class="rb-num-2xl neg">${showMargin ? fmtMoney(data.account_value?.current_margin_used || 0) : "Off"}</div>
        ${showMargin ? `<div id="rb-chart-margin" class="rb-chart-box" data-height="170" style="height:170px;"></div>` : `<div class="empty-state">Margin figures are switched off in Customize.</div>`}
      `;
      if (foot) foot.textContent = `${acctLabel} — Balances as of ${snapDateLabel}`;
      if (showMargin) {
        renderReportsSparklineChart(document.getElementById("rb-chart-margin"), snaps, "margin_used", "#e55b5b", fmtMoney);
      }
      return;
    }

    if (card.id === "holdings") {
      const allH = data.holdings || [];
      let shown = boardState.holdingsExpanded ? allH : allH.slice(0, 10);
      if (!boardState.holdingsExpanded && boardState.focusedSymbol) {
        const focusedH = allH.find((h) => h.symbol === boardState.focusedSymbol);
        if (focusedH && !shown.some((h) => h.symbol === focusedH.symbol)) {
          shown = [...shown, focusedH];
        }
      }
      const maxWt = Math.max(1, ...allH.map((h) => Number(h.weight_pct || 0)));
      body.innerHTML = `
        <div class="table-wrap">
          <table class="data-table rb-compact-table rb-table-holdings">
            <thead>
              <tr>
                <th>Holding</th>
                <th class="num">Shares</th>
                <th class="num">Avg cost</th>
                <th class="num">Price</th>
                <th></th>
                <th class="num">Value</th>
                <th class="num">Dividends</th>
              </tr>
            </thead>
            <tbody>
              ${shown
                .map((h) => {
                  const focused = boardState.focusedSymbol === h.symbol;
                  const barW = (Number(h.weight_pct || 0) / maxWt) * 100;
                  return `
                    <tr class="rb-click-row ${focused ? "is-focused" : ""}" data-focus-sym="${escapeHtml(h.symbol)}" aria-pressed="${focused ? "true" : "false"}">
                      <td><strong>${escapeHtml(h.symbol)}</strong></td>
                      <td class="num">${fmtQty(h.shares)}</td>
                      <td class="num muted">${h.avg_cost !== null ? fmtMoney(h.avg_cost) : "—"}</td>
                      <td class="num">${fmtMoney(h.price)}</td>
                      <td style="min-width:96px;">
                        <div class="rb-wt-track-plain"><div class="rb-wt-fill" style="width:${barW.toFixed(1)}%;"></div></div>
                      </td>
                      <td class="num"><strong>${fmtMoney(h.market_value)}</strong></td>
                      <td class="num">${fmtMoney(h.period_dividends)}</td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        </div>
        <div class="rb-card-subrow" style="margin-top:4px;">
          <span class="muted">${shown.length} of ${allH.length} shown, largest first</span>
          ${
            allH.length > 10
              ? `<button type="button" class="btn btn-secondary btn-sm" id="rb-toggle-holdings">${
                  boardState.holdingsExpanded ? "Show top 10" : `Show all ${allH.length}`
                }</button>`
              : ""
          }
        </div>
      `;
      if (foot) foot.textContent = `${allH.length} positions, as of ${snapDateLabel}, Dividends counted since ${fmtDateShort(data.scope_meta.since_date)}`;
      body.querySelectorAll("[data-focus-sym]").forEach((tr) => {
        tr.addEventListener("click", () => {
          syncHoldingFocus(tr.dataset.focusSym);
        });
      });
      document.getElementById("rb-toggle-holdings")?.addEventListener("click", () => {
        boardState.holdingsExpanded = !boardState.holdingsExpanded;
        updateCards(["holdings"]);
      });
      return;
    }

    if (PRICE_CARD_IDS.includes(card.id)) {
      const sym = getPriceCardSymbol(card);
      const opts = getPriceOpts(card.id);
      const cacheKey = `${sym}:${state.accountId || "all"}`;

      const renderPriceContent = (raw) => {
        if (!isCurrent()) return;
        const curBody = document.getElementById(`rb-body-${card.id}`);
        const curFoot = document.getElementById(`rb-foot-${card.id}`);
        if (!curBody) return;
        curBody.style.minHeight = "";
        if (!raw || raw.empty) {
          curBody.innerHTML = `<div class="empty-state">No price data for ${escapeHtml(sym)}.</div>`;
          return;
        }
        const filtered = filterPriceSeriesByTimeframe(raw, opts.tf);
        const low = raw.week52_low;
        const high = raw.week52_high;
        const cur = raw.latest_close;
        const posPct = low && high && high > low && cur ? Math.min(100, Math.max(0, ((cur - low) / (high - low)) * 100)) : 50;
        const showInlineClear = card.id === "price_ma_1" && Boolean(boardState.focusedSymbol);

        curBody.innerHTML = `
          <div class="rb-card-subrow">
            <div style="display:flex; align-items:baseline; gap:10px; flex-wrap:wrap;">
              <span class="rb-ticker-badge">${escapeHtml(sym)}</span>
              <span class="rb-num-2xl">${cur !== null ? fmtMoney(cur) : "—"}</span>
              ${raw.close_date ? `<span class="muted">Close on ${fmtDateShort(raw.close_date)}</span>` : ""}
            </div>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              ${showInlineClear ? `<button type="button" class="btn btn-secondary btn-sm rb-inline-clear-focus">Show whole board</button>` : ""}
              <label class="rb-inline-ctrl">
                <span class="muted">Holding</span>
                <select class="select-sm rb-price-sym-sel" data-cid="${escapeHtml(card.id)}" aria-label="Holding">
                  ${(data.holdings || [])
                    .map((h) => `<option value="${escapeHtml(h.symbol)}" ${h.symbol === sym ? "selected" : ""}>${escapeHtml(h.symbol)}</option>`)
                    .join("")}
                </select>
              </label>
            </div>
          </div>
          <div class="rb-52w-row">
            <div class="rb-52w-metric">
              <div class="rb-k-lbl">Avg Cost/Share</div>
              <div class="rb-stat-num">${raw.avg_cost ? fmtMoney(raw.avg_cost) : "—"}</div>
            </div>
            <div class="rb-52w-bar-wrap">
              <div class="rb-52w-labels">
                <div><div class="rb-k-lbl">52-week low</div><div class="rb-stat-num">${low ? fmtMoney(low) : "—"}</div></div>
                <div style="text-align:right;"><div class="rb-k-lbl">52-week high</div><div class="rb-stat-num">${high ? fmtMoney(high) : "—"}</div></div>
              </div>
              <div class="rb-52w-track"><span class="rb-52w-dot" style="left:${posPct.toFixed(1)}%;"></span></div>
              <div class="rb-52w-dates">
                <span>${raw.week52_low_date ? `Low on ${fmtDateShort(raw.week52_low_date)}` : ""}</span>
                <span>${raw.week52_high_date ? `High on ${fmtDateShort(raw.week52_high_date)}` : ""}</span>
              </div>
            </div>
          </div>
          <div class="rb-card-subrow" style="margin-top:4px;">
            <div class="rb-seg">
              ${[
                { k: "1y", l: "1 year" },
                { k: "6m", l: "6 months" },
                { k: "90d", l: "90 days" },
                { k: "30d", l: "30 days" },
              ]
                .map((t) => `<button type="button" class="rb-seg-btn ${opts.tf === t.k ? "active" : ""}" data-ptf="${t.k}">${t.l}</button>`)
                .join("")}
            </div>
            <div class="rb-ma-toggles">
              <button type="button" class="rb-ma-pill ${opts.show50 ? "active" : ""}" data-pma="show50"><i class="rb-dot" style="background:#f59e0b;"></i> 50-day</button>
              <button type="button" class="rb-ma-pill ${opts.show100 ? "active" : ""}" data-pma="show100"><i class="rb-dot" style="background:#a855f7;"></i> 100-day</button>
              <button type="button" class="rb-ma-pill ${opts.show200 ? "active" : ""}" data-pma="show200"><i class="rb-dot" style="background:#94a3b8;"></i> 200-day</button>
            </div>
          </div>
          <div id="rb-chart-${escapeHtml(card.id)}" class="rb-chart-box" data-height="225" style="height:225px;"></div>
          <div class="rb-legend-row" style="justify-content:space-between;">
            <div class="muted" style="font-size:12px;">
              50-day ${raw.latest_sma50 ? fmtMoney(raw.latest_sma50) : "—"},
              100-day ${raw.latest_sma100 ? fmtMoney(raw.latest_sma100) : "—"},
              200-day ${raw.latest_sma200 ? fmtMoney(raw.latest_sma200) : "—"}
            </div>
            <div class="muted" style="font-size:12px;">
              You bought (${filtered.filtered_buys.length}), Ex-dividend (${filtered.filtered_ex_divs.length}), Paid to you (${filtered.filtered_paid.length})
            </div>
          </div>
          <div class="rb-price-note">Daily market closes from Yahoo Finance, adjusted for share splits. Averages count market days.</div>
        `;
        if (curFoot) {
          curFoot.textContent = `${sym} — Closes through ${raw.close_date ? fmtDateShort(raw.close_date) : "latest close"}`;
        }
        renderReportsPriceMAChart(document.getElementById(`rb-chart-${card.id}`), filtered, opts, fmtMoney);

        curBody.querySelector(".rb-inline-clear-focus")?.addEventListener("click", () => {
          clearHoldingFocus();
        });
        curBody.querySelector(".rb-price-sym-sel")?.addEventListener("change", async (e) => {
          const nextSym = e.target.value;
          if (card.id === "price_ma_1") {
            boardState.slot1Symbol = nextSym;
            updateCards(["price_ma_1", "news"]);
          } else {
            card.symbol = nextSym;
            updateCards([card.id]);
            await persistLayout();
          }
        });
        curBody.querySelectorAll("[data-ptf]").forEach((b) => {
          b.addEventListener("click", () => {
            if (b.dataset.ptf === opts.tf) return;
            opts.tf = b.dataset.ptf;
            updateCards([card.id]);
          });
        });
        curBody.querySelectorAll("[data-pma]").forEach((b) => {
          b.addEventListener("click", () => {
            const k = b.dataset.pma;
            opts[k] = !opts[k];
            updateCards([card.id]);
          });
        });
      };

      if (boardState.priceCache[cacheKey]) {
        renderPriceContent(boardState.priceCache[cacheKey]);
      } else {
        if (body.offsetHeight > 0) body.style.minHeight = `${body.offsetHeight}px`;
        body.innerHTML = `<div class="loading-state" style="padding:24px;">Loading ${escapeHtml(sym)} price &amp; moving averages…</div>`;
        loadPriceSeriesIfNeeded(sym).then(renderPriceContent);
      }
      return;
    }

    if (card.id === "top_payers") {
      const payers = (data.top_payers || []).slice(0, 8);
      const maxP = Math.max(1, ...payers.map((p) => p.total_dividends));
      body.innerHTML = payers.length
        ? `<div class="rb-hbar-list-static rb-hbar-list-lg">
            ${payers
              .map((p) => {
                const focused = boardState.focusedSymbol === p.symbol;
                return `
                  <div class="rb-hbar-row rb-click-row ${focused ? "is-focused" : ""}" data-focus-sym="${escapeHtml(p.symbol)}" aria-pressed="${focused ? "true" : "false"}">
                    <span class="rb-hbar-sym">${escapeHtml(p.symbol)}</span>
                    <div class="rb-hbar-track-plain">
                      <span class="rb-hbar-fill" style="width:${((p.total_dividends / maxP) * 100).toFixed(1)}%; background:#34c77b;"></span>
                    </div>
                    <span class="rb-hbar-val">${fmtMoney(p.total_dividends)}</span>
                  </div>
                `;
              })
              .join("")}
          </div>`
        : `<div class="empty-state">No dividend payers in this range.</div>`;
      if (foot) foot.textContent = `${acctLabel} — Since ${fmtDateShort(data.scope_meta.since_date)}`;
      body.querySelectorAll("[data-focus-sym]").forEach((row) => {
        row.addEventListener("click", () => {
          syncHoldingFocus(row.dataset.focusSym);
        });
      });
      return;
    }

    if (card.id === "news") {
      const renderNewsContent = (items) => {
        if (!isCurrent()) return;
        const curBody = document.getElementById(`rb-body-${card.id}`);
        const curFoot = document.getElementById(`rb-foot-${card.id}`);
        if (!curBody) return;
        curBody.style.minHeight = "";
        if (!items.length) {
          curBody.innerHTML = `<div class="empty-state">No recent headlines found for ${escapeHtml(activeSym)}.</div>`;
          if (curFoot) curFoot.textContent = `${activeSym} — No recent headlines`;
          return;
        }
        curBody.innerHTML = `
          <div class="rb-news-list">
            ${items
              .map(
                (n) => `
                <a class="rb-news-item" href="${escapeHtml(n.url)}" target="_blank" rel="noopener noreferrer">
                  <div class="rb-news-title">${escapeHtml(n.title)}</div>
                  <div class="rb-news-meta">${escapeHtml(n.publisher)}${n.published_at ? `, ${fmtDateShort(n.published_at)}` : ""}</div>
                </a>
              `
              )
              .join("")}
          </div>
        `;
        if (curFoot && items[0]?.published_at) {
          curFoot.textContent = `${activeSym} — Newest headline ${fmtDateShort(items[0].published_at)}`;
        }
      };

      if (boardState.newsCache[activeSym]) {
        renderNewsContent(boardState.newsCache[activeSym]);
      } else {
        if (body.offsetHeight > 0) body.style.minHeight = `${body.offsetHeight}px`;
        body.innerHTML = `<div class="loading-state" style="padding:20px;">Loading news for ${escapeHtml(activeSym)}…</div>`;
        loadNewsIfNeeded(activeSym).then(renderNewsContent);
      }
      return;
    }

    if (card.id === "net_spread") {
      const ns = data.net_spread || {};
      body.innerHTML = showMargin
        ? `
          <div class="rb-k-lbl">Net spread (dividends minus margin interest)</div>
          <div class="rb-stat-num ${ns.spread >= 0 ? "pos" : "neg"}">${fmtMoney(ns.spread)}</div>
          <div class="muted" style="margin-bottom:8px;">${ns.multiplier !== null ? `Dividends are ${ns.multiplier.toFixed(2)}× margin interest` : "No margin interest in range"}</div>
          <div class="rb-ns-rows">
            <div class="rb-ns-row"><span>Dividends</span><strong class="pos">${fmtMoney(ns.dividends)}</strong></div>
            <div class="rb-ns-row"><span>Margin interest</span><strong class="neg">${fmtMoney(ns.margin_interest)}</strong></div>
          </div>
        `
        : `<div class="empty-state">Margin figures are switched off in Customize.</div>`;
      return;
    }

    if (card.id === "income_estimator") {
      const ef = boardState.estimatorForm;
      const res = boardState.estimatorResult;
      body.innerHTML = `
        <form id="rb-est-form" class="rb-est-form">
          <div class="rb-est-row">
            <label class="rb-est-field">
              <span>Symbol</span>
              <input type="text" id="rb-est-sym" value="${escapeHtml(ef.symbol)}" placeholder="QQQI" required />
            </label>
            <div class="rb-est-field">
              <span>Estimate by</span>
              <div class="rb-seg">
                <button type="button" class="rb-seg-btn ${ef.mode === "amount" ? "active" : ""}" data-estm="amount">Amount</button>
                <button type="button" class="rb-seg-btn ${ef.mode === "shares" ? "active" : ""}" data-estm="shares">Shares</button>
              </div>
            </div>
            <label class="rb-est-field">
              <span>${ef.mode === "shares" ? "Shares" : "Amount ($)"}</span>
              <input type="number" step="any" min="0" id="rb-est-val" value="${escapeHtml(ef.value)}" required />
            </label>
            <button type="submit" class="btn btn-primary btn-sm" style="align-self:flex-end;">Estimate</button>
          </div>
        </form>
        <div id="rb-est-output" class="rb-est-out">
          ${
            res
              ? `
                <div class="rb-big-kpi pos">${fmtMoney(res.annual_income)} <span class="muted" style="font-size:13px; font-weight:500;">a year</span></div>
                <div class="rb-est-grid">
                  <div><span class="muted">Each payment</span><strong>about ${fmtMoney(res.per_payment)}</strong></div>
                  <div><span class="muted">Pays</span><strong>${escapeHtml(res.cadence_label)}, ${res.payment_count} payments in last 12m</strong></div>
                  <div><span class="muted">Yield at the latest close</span><strong>${fmtPct(res.ttm_yield_pct)}</strong></div>
                  <div><span class="muted">${res.mode === "shares" ? "Cost" : "Buys"}</span><strong>${fmtQty(res.shares)} shares at ${fmtMoney(res.latest_close)} (${fmtMoney(res.cost)})</strong></div>
                </div>
              `
              : `<div class="muted" style="margin-top:8px;">Enter a ticker and amount or share count to estimate trailing-12-month dividend income.</div>`
          }
        </div>
      `;
      if (foot) foot.textContent = "Trailing 12-month split-adjusted Yahoo Finance distributions (Whole shares)";
      body.querySelectorAll("[data-estm]").forEach((b) => {
        b.addEventListener("click", () => {
          boardState.estimatorForm.mode = b.dataset.estm;
          hydrateCard(card, showMargin, activeSym, acctLabel, snapDateLabel, scopeText, curMonthShort);
        });
      });
      document.getElementById("rb-est-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const sym = document.getElementById("rb-est-sym")?.value.trim().toUpperCase();
        const val = document.getElementById("rb-est-val")?.value.trim();
        boardState.estimatorForm.symbol = sym;
        boardState.estimatorForm.value = val;
        const outEl = document.getElementById("rb-est-output");
        if (outEl) outEl.innerHTML = `<div class="muted">Estimating ${escapeHtml(sym)}…</div>`;
        try {
          const qs = new URLSearchParams({ symbol: sym, mode: boardState.estimatorForm.mode, value: val });
          boardState.estimatorResult = await api(`/api/reports/income-estimator?${qs.toString()}`);
          hydrateCard(card, showMargin, activeSym, acctLabel, snapDateLabel, scopeText, curMonthShort);
        } catch (err) {
          if (outEl) outEl.innerHTML = `<div class="neg">${escapeHtml(err.message)}</div>`;
        }
      });
      return;
    }

    if (card.id === "balance_sheet") {
      const bs = data.balance_sheet || {};
      body.innerHTML = `
        <div class="rb-bs-grid">
          <div class="rb-bs-cell"><div class="rb-k-lbl">Net equity</div><div class="rb-stat-num">${fmtMoney(bs.net_equity)}</div></div>
          <div class="rb-bs-cell"><div class="rb-k-lbl">Margin used (borrowed)</div><div class="rb-stat-num neg">${showMargin ? fmtMoney(bs.margin_used) : "Off"}</div></div>
          <div class="rb-bs-cell"><div class="rb-k-lbl">Cash</div><div class="rb-stat-num">${fmtMoney(bs.cash)}</div></div>
          <div class="rb-bs-cell"><div class="rb-k-lbl">Accounts</div><div class="rb-stat-num">${bs.accounts_count || 0}</div></div>
        </div>
      `;
      if (foot) foot.textContent = `${acctLabel} — Balances as of ${snapDateLabel}`;
      return;
    }

    if (card.id === "options_by_underlying") {
      const optRaw = data.options_summary || { realized_pl: 0, closed_count: 0, open_count: 0, by_underlying: [] };
      const focusSym = boardState.focusedSymbol;
      const filteredList = focusSym
        ? (optRaw.by_underlying || []).filter((o) => o.symbol === focusSym)
        : optRaw.by_underlying || [];
      const opt = focusSym
        ? {
            realized_pl: filteredList.reduce((s, o) => s + Number(o.realized_pl || 0), 0),
            closed_count: filteredList.reduce((s, o) => s + Number(o.closed_count || 0), 0),
            open_count: filteredList.reduce((s, o) => s + Number(o.open_count || 0), 0),
            by_underlying: filteredList,
          }
        : optRaw;
      body.innerHTML = `
        <div class="rb-kpi-strip">
          <div><div class="rb-k-lbl">Realized P/L</div><div class="rb-stat-num ${opt.realized_pl >= 0 ? "pos" : "neg"}">${fmtMoney(opt.realized_pl)}</div></div>
          <div><div class="rb-k-lbl">Closed</div><div class="rb-stat-num">${opt.closed_count}</div></div>
          <div><div class="rb-k-lbl">Open</div><div class="rb-stat-num">${opt.open_count}</div></div>
        </div>
        ${
          opt.by_underlying?.length
            ? `<div class="table-wrap" style="margin-top:8px;">
                <table class="data-table rb-compact-table">
                  <thead><tr><th>Underlying</th><th class="num">Closed</th><th class="num">Open</th><th class="num">Realized P/L</th></tr></thead>
                  <tbody>
                    ${opt.by_underlying
                      .map(
                        (o) => `<tr><td><strong>${escapeHtml(o.symbol)}</strong></td><td class="num">${o.closed_count}</td><td class="num">${o.open_count}</td><td class="num ${o.realized_pl >= 0 ? "pos" : "neg"}">${fmtMoney(o.realized_pl)}</td></tr>`
                      )
                      .join("")}
                  </tbody>
                </table>
              </div>`
            : `<p class="muted" style="margin:6px 0 0; font-size:12.5px;">${
                focusSym
                  ? `Settled trades opened in range: No closed option trades on ${escapeHtml(focusSym)}.`
                  : "Settled trades opened in range: No closed option trades in this range."
              }</p>`
        }
      `;
    }
  }

  renderBoard();
}
