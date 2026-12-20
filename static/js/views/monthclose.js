import { apiFetch, beginViewRender, escapeHtml, fmtDateShort, fmtMoney, fmtPct, openCheckpointModal, showToast, state, withPreservedFocus } from "../app.js";
import { renderAreaTrendChart, renderWaterfallBridgeChart } from "../charts.js";
import { IconCalendarBlank, IconCaretLeft, IconCaretRight, IconInfo } from "../icons.js";

function fmtMonthKey(mk) {
  if (!mk) return "";
  const parts = String(mk).split("-").map(Number);
  if (parts.length !== 2 || !parts[0] || !parts[1]) return String(mk);
  const dt = new Date(parts[0], parts[1] - 1, 1);
  return dt.toLocaleDateString("en-US", { month: "short", year: "numeric" });
}

let mcState = {
  month: "",
  trendRange: "3M",
  openTips: new Set(),
};

let lastFetch = { key: "", data: null };

export async function renderMonthClose(root, { reuseData = false } = {}) {
  const qs = new URLSearchParams({
    account_id: state.accountId,
    trend_range: mcState.trendRange,
  });
  if (mcState.month) qs.set("month", mcState.month);
  const fetchKey = qs.toString();
  const { isCurrent } = beginViewRender("monthclose");
  let data;
  if (reuseData && lastFetch.key === fetchKey && lastFetch.data) {
    data = lastFetch.data;
  } else {
    data = await apiFetch(`/api/month-close?${fetchKey}`);
    if (!isCurrent()) return;
    lastFetch = { key: fetchKey, data };
  }
  const k = data.kpis || {};
  const bs = data.balance_sheet || {};
  const br = data.bridge || {};
  const mv = data.margin_velocity || {};
  const carry = data.margin_carry_summary || {};
  const months = data.available_months || [data.month];
  const curIdx = months.indexOf(data.month);

  const acctOpts = `<option value="all">All Accounts (${data.accounts.length})</option>` +
    data.accounts.map((a) => `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");

  const monthOpts = months.map((m) => `<option value="${escapeHtml(m)}" ${m === data.month ? "selected" : ""}>${escapeHtml(fmtMonthKey(m))}</option>`).join("");

  const signCls = (v) => (v === null || v === undefined ? "muted" : v >= 0 ? "pos" : "neg");

  const tips = {
    closing_equity: "Net account equity at the end of the selected period. Calculated as total assets minus total liabilities (including margin).",
    total_change: `Closing account value minus opening account value. Both balance snapshots are needed.${k.total_change_pct !== null && k.total_change_pct !== undefined ? ` (${fmtPct(k.total_change_pct, { signed: true })} change)` : ""}`,
    equity_pct: "Percentage of the portfolio funded by your own capital. Calculated as net equity divided by total assets. 100% = no margin, 50% = 2x leveraged.",
    market_other: "The equity change left after the other bridge lines (Closing − Opening − Contributions − Net Operating).",
    balance_sheet: "Month-end snapshot: Assets − Liabilities = Net Equity",
    bridge: "Monthly equity waterfall: Opening Equity + Contributions + Net Operating Cash Flow + Market & Other = Closing Equity.",
    trend: "Tracks month-end Net Equity over time using live sync snapshots, manual balance checkpoints, and reconstructed historical pricing.",
  };

  const missingOpeningNote = !br.has_opening
    ? `<div class="banner">
        <span>Opening balance snapshot prior to ${escapeHtml(fmtDateShort(data.period_start))} is not recorded yet. Click <strong>Backfill History</strong> to reconstruct from CSV + historical closes or <strong>+ Add Checkpoint</strong> to enter a statement balance.</span>
      </div>`
    : (bs.closing_source === "estimated" || bs.opening_source === "estimated")
    ? `<div class="notice-muted" style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
        <span>Some balance checkpoints for this month are <strong>Estimated</strong> from historical CSV trades & Yahoo monthly closes. You can refine any month-end with your exact statement numbers via <strong>+ Add Checkpoint</strong>.</span>
        <span class="badge badge-blue">Estimated Snapshot Active</span>
      </div>`
    : "";

  const kpiTip = (key) => mcState.openTips.has(key)
    ? `<div class="breakdown-box"><div class="breakdown-note">${escapeHtml(tips[key])}</div></div>`
    : "";

  root.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">Month Close</h1>
          <span class="page-date-pill">
            ${IconCalendarBlank({ size: 16 })}
            ${escapeHtml(data.month_label || fmtMonthKey(data.month))}
          </span>
        </div>
        <p class="page-subtitle">Monthly equity reconciliation</p>
      </div>
      <div class="page-actions">
        <select id="mc-acct">${acctOpts}</select>
        <div style="display:flex; align-items:center; gap:6px;">
          <button class="btn btn-sm" id="mc-prev" ${curIdx >= months.length - 1 ? "disabled" : ""} aria-label="Previous month">
            ${IconCaretLeft({ size: 16 })}
          </button>
          <select id="mc-month">${monthOpts}</select>
          <button class="btn btn-sm" id="mc-next" ${curIdx <= 0 ? "disabled" : ""} aria-label="Next month">
            ${IconCaretRight({ size: 16 })}
          </button>
        </div>
        <button class="btn btn-sm" id="mc-backfill" title="Reconstruct past month-end snapshots from CSV + Yahoo Finance closes">Backfill History</button>
        <button class="btn btn-primary btn-sm" id="mc-add-checkpoint">+ Add Checkpoint</button>
      </div>
    </div>

    ${missingOpeningNote}

    <div class="kpi-grid-4">
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Closing Equity</span>
          <button type="button" class="info-btn ${mcState.openTips.has("closing_equity") ? "active" : ""}" data-mctip="closing_equity" title="${escapeHtml(tips.closing_equity)}" aria-label="Toggle closing equity explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value">${fmtMoney(k.closing_equity)}</span>
        ${kpiTip("closing_equity")}
      </div>
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Total Change in Account Value</span>
          <button type="button" class="info-btn ${mcState.openTips.has("total_change") ? "active" : ""}" data-mctip="total_change" title="${escapeHtml(tips.total_change)}" aria-label="Toggle total value change explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value ${signCls(k.total_change)}">${fmtMoney(k.total_change, { signed: true })}</span>
        ${k.total_change_pct !== null && k.total_change_pct !== undefined ? `<span class="kpi-sub ${signCls(k.total_change_pct)}">${fmtPct(k.total_change_pct, { signed: true })}</span>` : ""}
        ${kpiTip("total_change")}
      </div>
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Equity %</span>
          <button type="button" class="info-btn ${mcState.openTips.has("equity_pct") ? "active" : ""}" data-mctip="equity_pct" title="${escapeHtml(tips.equity_pct)}" aria-label="Toggle equity percentage explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value warn-text">${k.equity_pct !== null && k.equity_pct !== undefined ? `${k.equity_pct.toFixed(1)}%` : "—"}</span>
        ${kpiTip("equity_pct")}
      </div>
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Market & Other</span>
          <button type="button" class="info-btn ${mcState.openTips.has("market_other") ? "active" : ""}" data-mctip="market_other" title="${escapeHtml(tips.market_other)}" aria-label="Toggle market and other explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value ${signCls(k.market_and_other)}">${fmtMoney(k.market_and_other, { signed: true })}</span>
        ${kpiTip("market_other")}
      </div>
    </div>

    <div class="month-split">
      <div class="card">
        <div class="card-header">
          <div style="display:flex; align-items:center; gap:8px;">
            <h3 class="card-title">Balance Sheet</h3>
            <button type="button" class="info-btn ${mcState.openTips.has("balance_sheet") ? "active" : ""}" data-mctip="balance_sheet" title="${escapeHtml(tips.balance_sheet)}" aria-label="Toggle balance sheet explanation">${IconInfo({ size: 16 })}</button>
          </div>
          <span class="muted" style="font-size:12px;">${escapeHtml(data.month_label)}</span>
        </div>
        ${kpiTip("balance_sheet")}
        <div style="display:flex; flex-direction:column; gap:14px;">
          <div style="display:flex; justify-content:space-between;">
            <span class="muted">Assets</span>
            <strong class="pos num">${fmtMoney(bs.assets)}</strong>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span class="muted">Liabilities (Margin)</span>
            <strong class="${(bs.liabilities_margin || 0) < 0 ? "neg" : "muted"} num">${bs.liabilities_margin !== null ? fmtMoney(bs.liabilities_margin) : "—"}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; padding-top:12px; border-top:1px solid var(--border);">
            <strong>Net Equity</strong>
            <strong class="num" style="font-size:17px;">${fmtMoney(bs.net_equity)}</strong>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span class="muted">Equity %</span>
            <strong class="warn-text num">${bs.equity_pct !== null && bs.equity_pct !== undefined ? `${bs.equity_pct.toFixed(1)}%` : "—"}</strong>
          </div>
          <div style="padding-top:12px; border-top:1px solid var(--border); font-size:12px; display:flex; flex-direction:column; gap:5px;" class="muted">
            <div>Contributions: <strong class="pos num">${fmtMoney(br.contributions, { signed: true })}</strong></div>
            <div>Net Operating (Income + Expenses): <strong class="${signCls(br.net_operating)} num">${fmtMoney(br.net_operating, { signed: true })}</strong> <span class="dim">(Inc ${fmtMoney(br.income, { signed: true })} / Exp ${fmtMoney(br.expenses)})</span></div>
            <div style="margin-top:4px; padding-top:6px; border-top:1px dashed var(--border);">
              <div>Margin Velocity: Living Net <strong class="${signCls(mv.living_net)} num">${fmtMoney(mv.living_net, { signed: true })}</strong>, Investing Net <strong class="num">${fmtMoney(mv.investing_net, { signed: true })}</strong></div>
              <div>Implied Margin Δ: <strong class="${(mv.implied_margin_change || 0) <= 0 ? "pos" : "warn-text"} num">${fmtMoney(mv.implied_margin_change, { signed: true })}</strong>${mv.actual_margin_change !== null && mv.actual_margin_change !== undefined ? ` <span class="dim">(Recorded Δ ${fmtMoney(mv.actual_margin_change, { signed: true })})</span>` : ""}</div>
              <div>Run-Rate Carry: <strong class="${signCls(carry.net_monthly_carry)} num">${fmtMoney(carry.net_monthly_carry, { signed: true })}/mo</strong> <span class="dim">(${fmtMoney(carry.est_monthly_div)} divs vs ${fmtMoney(-(carry.est_monthly_margin_cost || 0))} margin @ ${carry.effective_rate_pct ?? 5.25}%)</span></div>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <div class="card-title-row">
              <h3 class="card-title">Equity Change Bridge</h3>
              <button type="button" class="info-btn ${mcState.openTips.has("bridge") ? "active" : ""}" data-mctip="bridge" title="${escapeHtml(tips.bridge)}" aria-label="Toggle equity bridge explanation">${IconInfo({ size: 16 })}</button>
            </div>
            <p class="page-subtitle">${escapeHtml(fmtDateShort(data.period_start))} – ${escapeHtml(fmtDateShort(data.period_end))}</p>
          </div>
        </div>
        ${mcState.openTips.has("bridge") ? `<div style="margin-bottom:10px;">${kpiTip("bridge")}</div>` : ""}
        <div id="mc-bridge" class="chart-box" data-height="230"></div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title-row">
          <h3 class="card-title">Net Equity Trend</h3>
          <button type="button" class="info-btn ${mcState.openTips.has("trend") ? "active" : ""}" data-mctip="trend" title="${escapeHtml(tips.trend)}" aria-label="Toggle net equity trend explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <div class="segmented">
          ${["3M", "6M", "1Y", "ALL"].map((r) => `<button data-tr="${r}" class="${mcState.trendRange === r ? "active" : ""}">${r}</button>`).join("")}
        </div>
      </div>
      ${mcState.openTips.has("trend") ? `<div style="margin-bottom:10px;">${kpiTip("trend")}</div>` : ""}
      <div id="mc-trend" class="chart-box" data-height="240"></div>
    </div>
  `;

  renderWaterfallBridgeChart(root.querySelector("#mc-bridge"), br, fmtMoney);
  renderAreaTrendChart(root.querySelector("#mc-trend"), data.trend, fmtMoney);

  const reloadMc = async () => {
    try {
      await withPreservedFocus(root, () => renderMonthClose(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelector("#mc-acct").onchange = (e) => { state.accountId = e.target.value; reloadMc(); };
  root.querySelector("#mc-month").onchange = (e) => { mcState.month = e.target.value; reloadMc(); };
  root.querySelector("#mc-prev").onclick = () => {
    if (curIdx < months.length - 1) { mcState.month = months[curIdx + 1]; reloadMc(); }
  };
  root.querySelector("#mc-next").onclick = () => {
    if (curIdx > 0) { mcState.month = months[curIdx - 1]; reloadMc(); }
  };
  root.querySelectorAll("button[data-tr]").forEach((btn) => {
    btn.onclick = () => { mcState.trendRange = btn.dataset.tr; reloadMc(); };
  });
  root.querySelectorAll("button[data-mctip]").forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.mctip;
      if (mcState.openTips.has(key)) mcState.openTips.delete(key);
      else mcState.openTips.add(key);
      withPreservedFocus(root, () => renderMonthClose(root, { reuseData: true }));
    };
  });

  const bfBtn = root.querySelector("#mc-backfill");
  if (bfBtn) {
    bfBtn.onclick = async () => {
      bfBtn.disabled = true;
      bfBtn.textContent = "Backfilling…";
      try {
        const res = await apiFetch("/api/snapshots/backfill", {
          method: "POST",
          body: { account_id: state.accountId, months: 24, fetch_prices: true },
        });
        mcState.trendRange = "ALL";
        showToast(res.message || "Historical snapshots reconstructed.", "success");
        if (isCurrent()) await reloadMc();
      } catch (err) {
        showToast(err.message, "error");
        if (bfBtn.isConnected) {
          bfBtn.disabled = false;
          bfBtn.textContent = "Backfill History";
        }
      }
    };
  }
  const cpBtn = root.querySelector("#mc-add-checkpoint");
  if (cpBtn) {
    cpBtn.onclick = () =>
      openCheckpointModal(data.accounts, data.period_end, reloadMc);
  }
}
