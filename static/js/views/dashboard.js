import {
  apiFetch,
  beginViewRender,
  escapeHtml,
  fmtDateShort,
  fmtMoney,
  fmtPct,
  fmtQty,
  fmtRelativeTime,
  openCsvImportModal,
  openPositionModal,
  showToast,
  sleeveBadgeClass,
  state,
  switchTab,
  typeBadgeClass,
  updateTopSyncPill,
  withPreservedFocus,
} from "../app.js";
import { hideTooltip, showTooltip } from "../charts.js";
import { IconInfo } from "../icons.js";

let sortState = { col: "market_value", dir: "desc" };
let stressShockPct = -20;
let dashOpenTips = new Set();
let lastFetch = { key: "", data: null };
let aprTimer = null;

const DASH_TIPS = {
  balance_sheet: "Gross Value is total holdings at current prices. Net Equity equals Gross Value minus Margin Used plus cash; Equity % is Net Equity ÷ Gross Value (higher means more buffer above a margin call).",
  performance: "Day Change tracks today's live market move. Total Gain is unrealized price P&L vs. cost basis, while Total Return adds cumulative dividends and realized gains/losses.",
  margin_carry: "Compares projected monthly distributions against estimated monthly margin interest. The drawdown simulator holds T-Bill collateral steady while stressing equities/ETFs against a 30% maintenance threshold.",
  sleeves: "Groups holdings by strategy role so you can compare how much capital each sleeve uses vs. how much projected income it generates. Hover any bar color for details, or click a sleeve to filter Positions.",
};

export async function renderDashboard(root, { reuseData = false } = {}) {
  const fetchKey = state.accountId;
  const { isCurrent } = beginViewRender("dashboard");
  let data;
  if (reuseData && lastFetch.key === fetchKey && lastFetch.data) {
    data = lastFetch.data;
  } else {
    data = await apiFetch(`/api/dashboard?account_id=${encodeURIComponent(state.accountId)}`);
    if (!isCurrent()) return;
    lastFetch = { key: fetchKey, data };
  }
  const bs = data.balance_sheet;
  const perf = data.performance;
  const ma = data.margin_analytics || {};
  const sleeves = data.sleeves || [];
  updateTopSyncPill(bs.last_sync, bs.has_relevant_warnings, bs.last_market_sync);

  const signCls = (v) => (v === null || v === undefined ? "muted" : v >= 0 ? "pos" : "neg");

  const acctOpts = `<option value="all" ${state.accountId === "all" ? "selected" : ""}>All Accounts (${data.accounts.length})</option>` +
    data.accounts.map((a) => `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");

  const basisBanner = !perf.has_full_cost_basis
    ? `<div class="banner">
        <span>Cost basis not yet imported (${perf.basis_coverage_count}/${perf.positions_count} positions covered). Import your Brokerage Activity / Cost Basis CSV or click any holding to set cost basis.</span>
        <div style="display:flex;gap:8px;">
          <button class="btn btn-sm" id="dash-import-btn">Import CSV</button>
        </div>
      </div>`
    : "";

  const topSorted = [...(data.top_positions || [])].sort((a, b) => {
    const dir = sortState.dir === "asc" ? 1 : -1;
    const va = a[sortState.col];
    const vb = b[sortState.col];
    if (typeof va === "string" || typeof vb === "string") {
      return dir * String(va || "").localeCompare(String(vb || ""));
    }
    return dir * ((Number(va ?? -1e15)) - (Number(vb ?? -1e15)));
  });

  const thSort = (col, label, isNum = true) => {
    const arrow = sortState.col === col ? (sortState.dir === "asc" ? " ↑" : " ↓") : " ⇅";
    return `<th class="sortable ${isNum ? "num" : ""}" data-sort="${col}">${label}${arrow}</th>`;
  };

  const acctCardsHtml = (data.account_cards || []).map((a) => `
    <div class="account-card">
      <div class="account-card-head">
        <div style="min-width:0;">
          <div style="font-weight:600; font-size:14px;">${escapeHtml(a.name)}</div>
          <div class="muted" style="font-size:12px;">${a.account_mask ? `Account •••• ${escapeHtml(a.account_mask)}` : escapeHtml(a.institution)}</div>
        </div>
        <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px; flex-shrink:0;">
          <span class="badge badge-green">${escapeHtml(a.institution)}</span>
          ${a.is_margin ? `<span class="badge badge-amber">Margin</span>` : ""}
        </div>
      </div>
      <div class="account-card-metrics">
        <div>
          <div class="kpi-label">Net Equity</div>
          <div style="font-size:17px; font-weight:700;" class="num">${fmtMoney(a.net_equity)}</div>
        </div>
        <div>
          <div class="kpi-label">Equity %</div>
          <div style="font-size:17px; font-weight:700;" class="num warn-text">${(a.equity_pct ?? 100).toFixed(1)}%</div>
        </div>
        <div>
          <div class="kpi-label">Gross Portfolio Value</div>
          <div style="font-size:15px; font-weight:600;" class="num">${fmtMoney(a.gross_value)}</div>
        </div>
        <div>
          <div class="kpi-label">Margin Used</div>
          <div style="font-size:15px; font-weight:600;" class="num ${Number(a.margin_used || 0) > 0 ? "neg" : "muted"}">${fmtMoney(a.margin_used)}</div>
        </div>
      </div>
      <div class="account-card-foot">
        <span>${a.positions_count} pos, ${fmtMoney(a.available_cash)} cash (${fmtRelativeTime(a.last_synced_at)})</span>
        <button class="btn btn-sm" data-nav="positions">View</button>
      </div>
    </div>
  `).join("");

  const posRowsHtml = topSorted.map((p) => `
    <tr class="clickable" data-symbol="${escapeHtml(p.symbol)}">
      <td>
        <div class="ticker-cell">
          <div style="display:flex; align-items:center; gap:6px;">
            <span class="ticker-sym">${escapeHtml(p.symbol)}</span>
            ${p.drip_enabled ? `<span class="drip-pill" title="DRIP enabled (${escapeHtml(p.drip_mode)})">DRIP${p.drip_mode === "auto" ? " (Auto)" : ""}</span>` : ""}
          </div>
          <span class="ticker-sub">${escapeHtml(p.name)}</span>
        </div>
      </td>
      <td class="num ${signCls(p.day_change)}">${fmtMoney(p.day_change, { signed: true })}</td>
      <td class="num ${signCls(p.day_change_pct)}">${fmtPct(p.day_change_pct, { signed: true })}</td>
      <td class="num ${signCls(p.total_gain)}">${fmtMoney(p.total_gain, { signed: true })}</td>
      <td class="num ${signCls(p.total_gain_pct)}">${fmtPct(p.total_gain_pct, { signed: true })}</td>
      <td class="num"><strong>${fmtMoney(p.market_value)}</strong></td>
      <td class="num muted">${fmtPct(p.allocation_pct)}</td>
    </tr>
  `).join("");

  const txRowsHtml = (data.recent_transactions || []).map((t) => `
    <tr>
      <td>${fmtDateShort(t.date)}</td>
      <td><span class="badge ${typeBadgeClass(t.type)}">${escapeHtml(t.type)}</span></td>
      <td><strong>${escapeHtml(t.symbol || "—")}</strong></td>
      <td class="num">${t.strike ? fmtMoney(t.strike) : "—"}</td>
      <td>${t.expiration ? fmtDateShort(t.expiration) : "—"}</td>
      <td class="desc-cell" title="${escapeHtml(t.description)}">${escapeHtml(t.description)}</td>
      <td class="num ${t.amount >= 0 ? "pos" : "neg"}"><strong>${fmtMoney(t.amount, { signed: true })}</strong></td>
      <td class="num">${t.quantity ? fmtQty(t.quantity) : "—"}</td>
      <td class="num">${t.fee ? fmtMoney(t.fee) : "—"}</td>
      <td class="num ${t.realized_pl !== null && t.realized_pl !== undefined ? (t.realized_pl >= 0 ? "pos" : "neg") : "muted"}">${t.realized_pl !== null && t.realized_pl !== undefined ? fmtMoney(t.realized_pl, { signed: true }) : "—"}</td>
    </tr>
  `).join("");

  const sleeveCapSegs = sleeves.filter((s) => s.capital_pct > 0).map((s) =>
    `<div class="sleeve-bar-seg" data-sleeve="${escapeHtml(s.name)}" data-bar="capital" style="width:${s.capital_pct}%; background:${s.color};">${s.capital_pct >= 10 ? `${s.capital_pct.toFixed(0)}%` : ""}</div>`
  ).join("");
  const sleeveIncSegs = sleeves.filter((s) => s.income_pct > 0).map((s) =>
    `<div class="sleeve-bar-seg" data-sleeve="${escapeHtml(s.name)}" data-bar="income" style="width:${s.income_pct}%; background:${s.color};">${s.income_pct >= 10 ? `${s.income_pct.toFixed(0)}%` : ""}</div>`
  ).join("");
  const sleeveLegendChips = sleeves.filter((s) => s.count > 0).map((s) => `
    <button type="button" class="sleeve-legend-chip" data-sleeve="${escapeHtml(s.name)}" data-bar="legend">
      <span class="sleeve-dot" style="background:${s.color};"></span>
      <strong>${escapeHtml(s.name)}</strong>
      <span class="sleeve-stats">${s.capital_pct.toFixed(1)}% cap, ${s.income_pct.toFixed(1)}% inc</span>
    </button>
  `).join("");
  const activeSleeves = sleeves.filter((s) => s.count > 0);
  const sleeveRowsHtml = activeSleeves.map((s) => `
    <tr class="clickable" data-sleeve-nav="${escapeHtml(s.name)}" title="Click to filter Positions by ${escapeHtml(s.name)}">
      <td>
        <div style="display:flex; align-items:center; gap:7px;">
          <span class="sleeve-dot" style="background:${s.color};"></span>
          <span class="badge ${sleeveBadgeClass(s.name)}">${escapeHtml(s.name)}</span>
          <span class="muted" style="font-size:12px;">(${s.count})</span>
        </div>
      </td>
      <td class="num"><strong>${fmtMoney(s.market_value)}</strong></td>
      <td class="num">${s.capital_pct.toFixed(1)}%</td>
      <td class="num pos">${fmtMoney(s.proj_annual_div)}/yr</td>
      <td class="num"><strong>${s.income_pct.toFixed(1)}%</strong></td>
      <td class="num">${s.sleeve_yield.toFixed(1)}%</td>
      <td class="num ${signCls(s.total_return)}">${fmtMoney(s.total_return, { signed: true })}</td>
    </tr>
  `).join("");

  const sleeveTotalCount = activeSleeves.reduce((acc, s) => acc + Number(s.count || 0), 0);
  const sleeveTotalValue = activeSleeves.reduce((acc, s) => acc + Number(s.market_value || 0), 0);
  const sleeveTotalCapPct = activeSleeves.reduce((acc, s) => acc + Number(s.capital_pct || 0), 0);
  const sleeveTotalProjInc = activeSleeves.reduce((acc, s) => acc + Number(s.proj_annual_div || 0), 0);
  const sleeveTotalIncPct = activeSleeves.reduce((acc, s) => acc + Number(s.income_pct || 0), 0);
  const sleeveBlendedYield = sleeveTotalValue > 0 ? (sleeveTotalProjInc / sleeveTotalValue) * 100 : 0;
  const hasSleeveReturn = activeSleeves.some((s) => s.total_return !== null && s.total_return !== undefined);
  const sleeveTotalReturn = hasSleeveReturn
    ? activeSleeves.reduce((acc, s) => acc + Number(s.total_return || 0), 0)
    : null;
  const sleeveTotalRowHtml = activeSleeves.length > 0
    ? `
      <tr class="total-row">
        <td><strong>Total</strong> <span class="muted" style="font-size:12px;">(${sleeveTotalCount})</span></td>
        <td class="num"><strong>${fmtMoney(sleeveTotalValue)}</strong></td>
        <td class="num">${sleeveTotalCapPct.toFixed(1)}%</td>
        <td class="num pos">${fmtMoney(sleeveTotalProjInc)}/yr</td>
        <td class="num"><strong>${sleeveTotalIncPct.toFixed(1)}%</strong></td>
        <td class="num">${sleeveBlendedYield.toFixed(1)}%</td>
        <td class="num ${signCls(sleeveTotalReturn)}">${fmtMoney(sleeveTotalReturn, { signed: true })}</td>
      </tr>
    `
    : "";

  const tipBtn = (key) => {
    const isOpen = dashOpenTips.has(key);
    return `<button type="button" class="info-btn ${isOpen ? "active" : ""}" data-dtip="${key}" title="${escapeHtml(DASH_TIPS[key])}" aria-label="Toggle ${escapeHtml(key.replaceAll("_", " "))} explanation">${IconInfo({ size: 16 })}</button>`;
  };
  const tipBox = (key) => dashOpenTips.has(key)
    ? `<div class="breakdown-box" style="margin-bottom:12px;"><div class="breakdown-note">${escapeHtml(DASH_TIPS[key])}</div></div>`
    : "";

  const grossVal = Number(bs.gross_value || 0);
  const marginVal = Number(bs.margin_used || 0);
  const eqPct = Number(bs.equity_pct ?? 100);
  const eqBarPct = grossVal > 0 ? Math.max(0, Math.min(100, eqPct)) : 100;
  const marginSharePct = grossVal > 0 ? Math.max(0, Math.min(100, (marginVal / grossVal) * 100)) : 0;
  const eqTone = eqPct >= 50 ? "pos" : eqPct >= 35 ? "warn" : "neg";
  const eqStatusLabel = marginVal <= 0 ? "Unlevered" : eqPct >= 50 ? "Healthy Buffer" : eqPct >= 35 ? "Moderate Margin" : "Low Equity Buffer";
  const eqStatusCls = marginVal <= 0 ? "badge-blue" : eqPct >= 50 ? "badge-green" : eqPct >= 35 ? "badge-amber" : "badge-red";
  const eqCaption = marginVal > 0 ? `${(eqPct - 30) >= 0 ? "+" : ""}${(eqPct - 30).toFixed(1)} pts above 30% floor` : "No margin leverage";
  const marginCaption = grossVal > 0 && marginVal > 0 ? `${marginSharePct.toFixed(1)}% of gross value` : "No margin borrowed";

  const perfState = (val) => {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "neutral";
    const num = Number(val);
    return num > 0 ? "pos" : num < 0 ? "neg" : "neutral";
  };

  const deltaPill = (pctVal, { show = true, fallback = null } = {}) => {
    if (!show) {
      return fallback ? `<span class="delta-pill neutral">${escapeHtml(fallback)}</span>` : "";
    }
    if (pctVal === null || pctVal === undefined || Number.isNaN(Number(pctVal))) {
      return `<span class="delta-pill neutral">—</span>`;
    }
    const num = Number(pctVal);
    const cls = num > 0 ? "pos" : num < 0 ? "neg" : "neutral";
    const arrow = num > 0 ? "▲" : num < 0 ? "▼" : "";
    return `<span class="delta-pill ${cls}">${arrow ? `<span class="delta-arrow">${arrow}</span>` : ""}${fmtPct(num, { signed: true })}</span>`;
  };

  const dayState = perfState(perf.day_change);
  const gainState = perfState(perf.total_gain);
  const retState = perfState(perf.total_return);

  const computeScenario = (shockPct) => {
    const tbill = Number(ma.tbill_collateral_value || 0);
    const risk = Number(ma.risk_assets_value || 0);
    const marginUsed = Number(ma.margin_used || 0);
    const debt = Number(ma.net_debt ?? marginUsed);
    const sGross = tbill + risk * (1 + shockPct / 100);
    const sEq = sGross - debt;
    const sEqPct = sGross > 0 ? (sEq / sGross) * 100 : 100;
    const estMaint = sGross * ((ma.maint_pct_assumption || 30) / 100);
    const excess = sEq - estMaint;
    const status = (marginUsed <= 0 || debt <= 0)
      ? "Safe"
      : (sEq <= estMaint || sEqPct < 30)
      ? "Margin Call Risk"
      : (sEqPct < 38 || excess < 5000)
      ? "Watch"
      : "Safe";
    return { sGross, sEq, sEqPct, estMaint, excess, status };
  };
  const sc = computeScenario(stressShockPct);
  const scBadge = sc.status === "Safe" ? "badge-green" : sc.status === "Watch" ? "badge-amber" : "badge-red";

  const portfolioName = String(data.portfolio_name || "").trim();
  const isReadOnly = Boolean(state.auth?.enabled && state.auth?.role === "readonly");

  root.innerHTML = `
    <div class="page-header">
      <div class="dash-title-row" id="dash-title-wrap">
        <h1 class="page-title">Portfolio</h1>
        ${
          portfolioName
            ? `<span class="dash-name-sep" aria-hidden="true">·</span>
               <button type="button" class="dash-portfolio-name ${isReadOnly ? "is-readonly" : ""}" id="dash-edit-name-btn" ${isReadOnly ? "disabled" : 'title="Click to rename portfolio"'}>${escapeHtml(portfolioName)}</button>`
            : (!isReadOnly
                ? `<button type="button" class="dash-add-name-btn" id="dash-edit-name-btn" title="Add a name next to Portfolio">+ Add Name</button>`
                : "")
        }
      </div>
      <div class="page-actions">
        <select id="dash-acct" aria-label="Select account to view">${acctOpts}</select>
        <button class="btn btn-sm" id="dash-import-csv-top">Import CSV</button>
      </div>
    </div>

    ${basisBanner}

    <section class="card hero-panel">
      <div class="hero-top">
        <div class="hero-primary">
          <div class="hero-eyebrow-row">
            <span class="hero-label">Net Portfolio Value</span>
            ${tipBtn("balance_sheet")}
            <span class="badge ${eqStatusCls} summary-status-badge">${escapeHtml(eqStatusLabel)}</span>
          </div>
          <div class="hero-main-row">
            <div class="hero-net-val">${fmtMoney(bs.net_equity)}</div>
            <div class="hero-day-change tone-${dayState}">
              <span class="hero-day-lbl">Day</span>
              <strong class="num">${fmtMoney(perf.day_change, { signed: true })}</strong>
              ${deltaPill(perf.day_change_pct)}
            </div>
          </div>
          <div class="hero-sub-returns">
            <span class="hero-return-item">
              <span class="muted">Total Gain</span>
              <strong class="num tone-${gainState}">${fmtMoney(perf.total_gain, { signed: true })}</strong>
              ${deltaPill(perf.total_gain_pct, { show: perf.has_any_cost_basis, fallback: "No basis" })}
            </span>
            <span class="hero-return-item">
              <span class="muted">Total Return</span>
              <strong class="num tone-${retState}">${fmtMoney(perf.total_return, { signed: true })}</strong>
              ${deltaPill(perf.total_return_pct, { show: perf.has_any_cost_basis })}
            </span>
            ${tipBtn("performance")}
          </div>
          ${tipBox("balance_sheet")}
          ${tipBox("performance")}
        </div>

        ${grossVal > 0 ? `
          <div class="hero-capital-block">
            <div class="bs-structure-head">
              <span>Capital Structure</span>
              <div class="bs-structure-legend">
                <span class="bs-legend-item"><span class="bs-legend-dot eq"></span>Equity <strong>${eqBarPct.toFixed(1)}%</strong></span>
                <span class="bs-legend-item"><span class="bs-legend-dot margin"></span>Margin <strong>${marginSharePct.toFixed(1)}%</strong></span>
              </div>
            </div>
            <div class="bs-structure-track">
              <div class="bs-structure-eq" style="width:${eqBarPct.toFixed(2)}%;"></div>
              ${marginSharePct > 0 ? `<div class="bs-structure-margin" style="width:${marginSharePct.toFixed(2)}%;"></div>` : ""}
              <span class="bs-structure-floor" title="30% estimated maintenance margin threshold"></span>
            </div>
            <div class="hero-capital-caption">${escapeHtml(eqCaption)}</div>
          </div>
        ` : ""}
      </div>

      <div class="hero-ledger">
        <div class="hero-ledger-item">
          <span class="hero-ledger-label">Gross Value</span>
          <span class="hero-ledger-val">${fmtMoney(bs.gross_value)}</span>
        </div>
        <div class="hero-ledger-item">
          <span class="hero-ledger-label">Margin Used</span>
          <span class="hero-ledger-val">${fmtMoney(bs.margin_used)}</span>
        </div>
        <div class="hero-ledger-item">
          <span class="hero-ledger-label">Equity %</span>
          <span class="hero-ledger-val tone-${eqTone}">${eqPct.toFixed(1)}%</span>
        </div>
        <div class="hero-ledger-item">
          <span class="hero-ledger-label">Available Cash</span>
          <span class="hero-ledger-val">${fmtMoney(bs.available_cash)}</span>
        </div>
        <div class="hero-ledger-item">
          <span class="hero-ledger-label">Positions</span>
          <span class="hero-ledger-val">${bs.unique_positions}</span>
        </div>
        <div class="hero-ledger-item">
          <span class="hero-ledger-label">Last Sync</span>
          <span class="hero-ledger-val">${fmtRelativeTime(bs.last_sync || bs.last_market_sync)}</span>
          <span class="hero-ledger-sub">${bs.last_market_sync ? `Quotes ${fmtRelativeTime(bs.last_market_sync)}` : "Sync for quotes"}</span>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <div class="card-title-row">
            <h2 class="card-title">Margin Carry</h2>
            ${tipBtn("margin_carry")}
            <span class="badge badge-blue">${ma.projection_mode === "ttm_capped" ? "T12M Capped" : ma.projection_mode === "recent3" ? "3-Payout Avg" : "Latest Run-Rate"}</span>
          </div>
          <p class="page-subtitle">Projected distributions vs. margin interest and drawdown buffer</p>
        </div>
        <div id="margin-apr-controls" style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <div class="rate-stepper">
            <span class="rate-stepper-label">
              <span class="sleeve-dot" style="background:#f59e0b; margin:0;"></span>
              Margin APR
            </span>
            <div class="stepper-ctrl">
              <button type="button" class="stepper-btn" id="apr-step-down" aria-label="Decrease Margin APR">−</button>
              <span class="stepper-val-wrap">
                <input type="number" class="stepper-input wide" step="0.05" min="0" max="35" id="margin-apr-inp" value="${(ma.effective_margin_rate_pct ?? 5.25).toFixed(2)}" />
                <span class="stepper-pct">%</span>
              </span>
              <button type="button" class="stepper-btn" id="apr-step-up" aria-label="Increase Margin APR">+</button>
            </div>
          </div>
          ${ma.rate_is_custom ? `<button type="button" class="pill-btn" id="margin-apr-auto" title="Auto-estimate from latest Margin Interest charge">Auto</button>` : ""}
        </div>
      </div>
      <div class="carry-grid">
        <div class="carry-subpanel">
          <div class="section-label" style="margin:0;">Monthly Carry & Coverage</div>
          <div class="kpi-grid-3" style="gap:10px;">
            <div>
              <div class="kpi-label">Est. Monthly Divs</div>
              <strong class="num pos" style="font-size:17px;">${fmtMoney(ma.est_monthly_div)}</strong>
              <div class="kpi-sub">${fmtPct(ma.portfolio_fwd_yield_pct)} fwd yield</div>
            </div>
            <div>
              <div class="kpi-label">Est. Margin Cost</div>
              <strong class="num neg" style="font-size:17px;">${fmtMoney(-(ma.est_monthly_margin_cost || 0))}</strong>
              <div class="kpi-sub">${ma.rate_is_custom ? "Custom" : "Est."} ${ma.effective_margin_rate_pct ?? 5.25}% APR</div>
            </div>
            <div>
              <div class="kpi-label">Net Monthly Carry</div>
              <strong class="num ${signCls(ma.net_monthly_carry)}" style="font-size:17px;">${fmtMoney(ma.net_monthly_carry, { signed: true })}</strong>
              <div class="kpi-sub">${fmtMoney(ma.net_annual_carry, { signed: true })}/yr</div>
            </div>
          </div>
          <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:10px; padding-top:8px; border-top:1px solid var(--border); font-size:12px;">
            <span>Coverage Ratio: <strong class="num ${(ma.interest_coverage_ratio || 0) >= 2 ? "pos" : "warn-text"}">${ma.interest_coverage_ratio ? `${ma.interest_coverage_ratio.toFixed(2)}x` : "N/A"}</strong></span>
            <span>Carry Spread: <strong class="num ${signCls(ma.carry_spread_pct)}">${fmtPct(ma.carry_spread_pct, { signed: true })}</strong> vs margin</span>
            ${ma.last_billed_margin_interest ? `<span class="muted">Last bill: ${fmtMoney(-ma.last_billed_margin_interest)} (${fmtDateShort(ma.last_billed_date)})</span>` : ""}
          </div>
        </div>

        <div class="carry-subpanel">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <span class="section-label" style="margin:0;">Drawdown Simulator (T-Bills Held Stable)</span>
            <span id="stress-status-badge" class="badge ${scBadge}">${escapeHtml(sc.status)}</span>
          </div>
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
            ${[0, -10, -20, -30, -40].map((v) => `<button type="button" class="pill-btn ${stressShockPct === v ? "active" : ""}" data-shock="${v}">${v === 0 ? "Current" : `${v}%`}</button>`).join("")}
            <input type="range" id="stress-slider" min="-50" max="0" step="5" value="${stressShockPct}" style="flex:1; min-width:90px;" />
            <strong id="stress-pct-lbl" class="num" style="min-width:44px; text-align:right;">${stressShockPct === 0 ? "0%" : `${stressShockPct}%`}</strong>
          </div>
          <div class="kpi-grid-4" style="gap:10px;">
            <div><div class="kpi-label">Shocked Gross</div><strong id="stress-gross" class="num">${fmtMoney(sc.sGross)}</strong></div>
            <div><div class="kpi-label">Shocked Equity</div><strong id="stress-eq" class="num ${sc.sEq >= 0 ? "" : "neg"}">${fmtMoney(sc.sEq)}</strong></div>
            <div><div class="kpi-label">Equity %</div><strong id="stress-eqpct" class="num warn-text">${sc.sEqPct.toFixed(1)}%</strong></div>
            <div><div class="kpi-label">Maint. Cushion</div><strong id="stress-excess" class="num ${sc.excess >= 0 ? "pos" : "neg"}">${fmtMoney(sc.excess, { signed: true })}</strong></div>
          </div>
          <div class="breakdown-note">Holds T-Bill Collateral (${fmtMoney(ma.tbill_collateral_value)}) flat while stressing ${fmtMoney(ma.risk_assets_value)} in equities/ETFs against ${fmtMoney(ma.margin_used)} debt & 30% est. maintenance threshold.</div>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-header">
        <div>
          <div class="card-title-row">
            <h2 class="card-title">Strategy Sleeves</h2>
            ${tipBtn("sleeves")}
          </div>
          <p class="page-subtitle">Capital allocation vs. projected dividend contribution (hover bars for details, or click any sleeve to filter Positions)</p>
        </div>
      </div>
      ${tipBox("sleeves")}
      <div style="display:flex; flex-direction:column; gap:14px; margin-bottom:16px;">
        <div>
          <div class="sleeve-bar-head">
            <span><strong>Capital Allocation</strong> <span class="muted">(${fmtMoney(bs.gross_value)})</span></span>
            <span class="sleeve-bar-hint">Hover color for details or click to filter</span>
          </div>
          <div class="sleeve-bar-track">${sleeveCapSegs}</div>
        </div>
        <div>
          <div class="sleeve-bar-head">
            <span><strong>Projected Annual Income</strong> <span class="muted">(${fmtMoney(ma.est_annual_div)}/yr, ${fmtMoney(ma.est_monthly_div)}/mo)</span></span>
          </div>
          <div class="sleeve-bar-track">${sleeveIncSegs}</div>
        </div>
        <div class="sleeve-legend">
          ${sleeveLegendChips}
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>Sleeve</th>
              <th class="num">Value</th>
              <th class="num">% Capital</th>
              <th class="num">Proj. Income</th>
              <th class="num">% Income</th>
              <th class="num">Sleeve Yield</th>
              <th class="num">Total Return</th>
            </tr>
          </thead>
          <tbody>${sleeveRowsHtml}${sleeveTotalRowHtml}</tbody>
        </table>
      </div>
    </section>

    <section>
      <div class="card-header" style="margin-bottom:10px;">
        <h2 class="card-title">Your Accounts</h2>
        <button class="btn btn-sm" data-nav="connections">Manage Connections</button>
      </div>
      <div class="accounts-grid">${acctCardsHtml}</div>
    </section>

    <section class="dash-split">
      <div class="card" style="padding:0; overflow:hidden;">
        <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
          <div>
            <h3 class="card-title">Top Positions</h3>
          </div>
          <div style="display:flex; align-items:center; gap:10px;">
            <span class="pos" style="font-size:11px;">● Prices ${bs.last_market_sync ? fmtRelativeTime(bs.last_market_sync) : "from snapshot"}</span>
            <button class="btn btn-sm" data-nav="positions">View All</button>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                ${thSort("symbol", "Holding", false)}
                ${thSort("day_change", "Day Chg $")}
                ${thSort("day_change_pct", "Day Chg %")}
                ${thSort("total_gain", "Total Gain $")}
                ${thSort("total_gain_pct", "Total Gain %")}
                ${thSort("market_value", "Value")}
                ${thSort("allocation_pct", "% Portfolio")}
              </tr>
            </thead>
            <tbody>
              <tr class="total-row">
                <td>Portfolio Total</td>
                <td class="num ${signCls(perf.day_change)}">${fmtMoney(perf.day_change, { signed: true })}</td>
                <td class="num ${signCls(perf.day_change_pct)}">${fmtPct(perf.day_change_pct, { signed: true })}</td>
                <td class="num ${signCls(perf.total_gain)}">${fmtMoney(perf.total_gain, { signed: true })}</td>
                <td class="num ${signCls(perf.total_gain_pct)}">${fmtPct(perf.total_gain_pct, { signed: true })}</td>
                <td class="num">${fmtMoney(perf.gross_value)}</td>
                <td class="num">100.00%</td>
              </tr>
              ${posRowsHtml}
            </tbody>
          </table>
        </div>
        <div style="padding:10px 16px; border-top:1px solid var(--border); display:flex; justify-content:space-between; align-items:center;">
          <button class="btn btn-sm" data-nav="positions" style="width:100%;">
            <span>View All ${data.total_positions_count} Positions</span>
          </button>
        </div>
      </div>

      <div class="card" style="padding:0; overflow:hidden;">
        <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
          <h3 class="card-title">Recent Transactions</h3>
          <button class="btn btn-sm" data-nav="transactions">View All</button>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Type</th>
                <th>Symbol</th>
                <th class="num">Strike</th>
                <th>Exp</th>
                <th>Description</th>
                <th class="num">Amount</th>
                <th class="num">Units</th>
                <th class="num">Fee</th>
                <th class="num">P/L</th>
              </tr>
            </thead>
            <tbody>
              ${txRowsHtml || `<tr><td colspan="10" class="empty-state">No recent transactions.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;

  root.querySelector("#dash-acct").onchange = async (e) => {
    state.accountId = e.target.value;
    try {
      await withPreservedFocus(root, () => renderDashboard(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  root.querySelectorAll("[data-nav]").forEach((el) => {
    el.onclick = () => switchTab(el.dataset.nav);
  });
  const impTop = root.querySelector("#dash-import-csv-top");
  if (impTop) impTop.onclick = () => openCsvImportModal(data.accounts, () => withPreservedFocus(root, () => renderDashboard(root)));
  const impBan = root.querySelector("#dash-import-btn");
  if (impBan) impBan.onclick = () => openCsvImportModal(data.accounts, () => withPreservedFocus(root, () => renderDashboard(root)));

  const editNameBtn = root.querySelector("#dash-edit-name-btn");
  const titleWrap = root.querySelector("#dash-title-wrap");
  if (editNameBtn && titleWrap && !isReadOnly) {
    editNameBtn.onclick = () => {
      titleWrap.innerHTML = `
        <h1 class="page-title">Portfolio</h1>
        <form id="dash-name-form" class="dash-name-form">
          <input type="text" id="dash-name-input" maxlength="48" value="${escapeHtml(portfolioName)}" placeholder="Portfolio name (blank to clear)" aria-label="Portfolio name" />
          <button type="submit" class="btn btn-primary btn-sm" id="dash-name-save">Save</button>
          <button type="button" class="btn btn-sm" id="dash-name-cancel">Cancel</button>
        </form>
      `;
      const inp = titleWrap.querySelector("#dash-name-input");
      inp?.focus({ preventScroll: true });
      inp?.select();
      const cancelEdit = () => renderDashboard(root, { reuseData: true });
      titleWrap.querySelector("#dash-name-cancel").onclick = cancelEdit;
      inp?.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          cancelEdit();
        }
      });
      titleWrap.querySelector("#dash-name-form").onsubmit = async (ev) => {
        ev.preventDefault();
        const saveBtn = titleWrap.querySelector("#dash-name-save");
        const nextName = String(inp?.value || "").trim();
        if (saveBtn) saveBtn.disabled = true;
        try {
          const res = await apiFetch("/api/settings", {
            method: "PUT",
            body: { portfolio_name: nextName },
          });
          const savedName = res?.updated?.portfolio_name ?? nextName;
          if (lastFetch.data) lastFetch.data.portfolio_name = savedName;
          showToast(savedName ? `Portfolio named "${savedName}".` : "Portfolio name cleared.", "success");
          await renderDashboard(root, { reuseData: true });
        } catch (err) {
          showToast(err.message, "error");
          if (saveBtn) saveBtn.disabled = false;
        }
      };
    };
  }

  root.querySelectorAll("th.sortable").forEach((th) => {
    th.onclick = () => {
      const col = th.dataset.sort;
      if (sortState.col === col) {
        sortState.dir = sortState.dir === "asc" ? "desc" : "asc";
      } else {
        sortState = { col, dir: col === "symbol" ? "asc" : "desc" };
      }
      withPreservedFocus(root, () => renderDashboard(root, { reuseData: true }));
    };
  });

  root.querySelectorAll("tr[data-symbol]").forEach((tr) => {
    tr.onclick = () => openPositionModal(tr.dataset.symbol, () => withPreservedFocus(root, () => renderDashboard(root)));
  });

  root.querySelectorAll("tr[data-sleeve-nav]").forEach((tr) => {
    tr.onclick = () => {
      state.sleeveFilter = tr.dataset.sleeveNav;
      hideTooltip();
      switchTab("positions");
    };
  });

  const sleeveMap = new Map(sleeves.map((s) => [s.name, s]));
  const buildSleeveTooltip = (s, barKind) => {
    const syms = s.symbols || [];
    const shownSyms = syms.slice(0, 6).map((t) => escapeHtml(t)).join(", ") + (syms.length > 6 ? ` +${syms.length - 6} more` : "");
    const retText = s.total_return !== null && s.total_return !== undefined ? fmtMoney(s.total_return, { signed: true }) : "—";
    const retCls = s.total_return !== null && s.total_return !== undefined ? (s.total_return >= 0 ? "pos" : "neg") : "muted";
    const capFocus = barKind === "capital";
    const incFocus = barKind === "income";
    return `
      <div style="display:flex; align-items:center; gap:7px; margin-bottom:6px;">
        <span class="sleeve-dot" style="background:${s.color};"></span>
        <strong>${escapeHtml(s.name)}</strong>
        <span class="muted">(${s.count} holding${s.count === 1 ? "" : "s"})</span>
      </div>
      <div style="display:flex; flex-direction:column; gap:3px;">
        <div class="breakdown-row">
          <span class="muted">${capFocus ? "Capital Share:" : "Portfolio Capital:"}</span>
          <strong>${s.capital_pct.toFixed(1)}% (${fmtMoney(s.market_value)})</strong>
        </div>
        <div class="breakdown-row">
          <span class="muted">${incFocus ? "Income Share:" : "Projected Income:"}</span>
          <strong class="pos">${s.income_pct.toFixed(1)}% (${fmtMoney(s.proj_annual_div)}/yr, ${fmtMoney(s.proj_monthly_div)}/mo)</strong>
        </div>
        <div class="breakdown-row">
          <span class="muted">Sleeve Yield:</span>
          <strong>${s.sleeve_yield.toFixed(1)}%</strong>
        </div>
        <div class="breakdown-row">
          <span class="muted">Total Return:</span>
          <strong class="${retCls}">${retText}</strong>
        </div>
      </div>
      ${shownSyms ? `<div class="muted" style="margin-top:6px; padding-top:5px; border-top:1px solid var(--border); font-size:11.5px;">Holdings: ${shownSyms}</div>` : ""}
      <div class="dim" style="margin-top:4px; font-size:11px;">Click to filter Positions</div>
    `;
  };

  root.querySelectorAll(".sleeve-bar-seg, .sleeve-legend-chip").forEach((el) => {
    const name = el.dataset.sleeve;
    const barKind = el.dataset.bar || "legend";
    const sl = sleeveMap.get(name);
    if (!sl) return;
    el.addEventListener("mouseenter", (e) => showTooltip(e, buildSleeveTooltip(sl, barKind)));
    el.addEventListener("mousemove", (e) => showTooltip(e, buildSleeveTooltip(sl, barKind)));
    el.addEventListener("mouseleave", hideTooltip);
    el.onclick = () => {
      state.sleeveFilter = name;
      hideTooltip();
      switchTab("positions");
    };
  });

  root.querySelectorAll("button[data-dtip]").forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.dtip;
      if (dashOpenTips.has(k)) dashOpenTips.delete(k);
      else dashOpenTips.add(k);
      withPreservedFocus(root, () => renderDashboard(root, { reuseData: true }));
    };
  });

  const aprInp = root.querySelector("#margin-apr-inp");
  const saveApr = async () => {
    if (!isCurrent() || !aprInp || !aprInp.isConnected) return;
    try {
      await apiFetch("/api/settings", { method: "PUT", body: { margin_rate_annual: aprInp.value } });
      showToast("Updated margin APR setting.", "success");
      if (isCurrent()) await withPreservedFocus(root, () => renderDashboard(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  if (aprInp) {
    aprInp.onchange = () => { clearTimeout(aprTimer); saveApr(); };
    aprInp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); aprInp.blur(); } };
  }
  const aprDown = root.querySelector("#apr-step-down");
  const aprUp = root.querySelector("#apr-step-up");
  if (aprDown && aprInp) {
    aprDown.onclick = () => {
      const next = Math.max(0, Math.round((Number(aprInp.value || 0) - 0.25) * 100) / 100);
      aprInp.value = next.toFixed(2);
      clearTimeout(aprTimer);
      aprTimer = setTimeout(saveApr, 320);
    };
  }
  if (aprUp && aprInp) {
    aprUp.onclick = () => {
      const next = Math.min(35, Math.round((Number(aprInp.value || 0) + 0.25) * 100) / 100);
      aprInp.value = next.toFixed(2);
      clearTimeout(aprTimer);
      aprTimer = setTimeout(saveApr, 320);
    };
  }
  const aprAuto = root.querySelector("#margin-apr-auto");
  if (aprAuto) {
    aprAuto.onclick = async () => {
      try {
        await apiFetch("/api/settings", { method: "PUT", body: { margin_rate_annual: "" } });
        showToast("Reset margin APR to auto-estimate.", "info");
        if (isCurrent()) await withPreservedFocus(root, () => renderDashboard(root));
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  }

  const updateStressDom = (val) => {
    stressShockPct = Number(val);
    const s = computeScenario(stressShockPct);
    root.querySelector("#stress-pct-lbl").textContent = `${stressShockPct}%`;
    root.querySelector("#stress-slider").value = String(stressShockPct);
    root.querySelector("#stress-gross").textContent = fmtMoney(s.sGross);
    const eqEl = root.querySelector("#stress-eq");
    eqEl.textContent = fmtMoney(s.sEq);
    eqEl.className = `num ${s.sEq >= 0 ? "" : "neg"}`;
    root.querySelector("#stress-eqpct").textContent = `${s.sEqPct.toFixed(1)}%`;
    const exEl = root.querySelector("#stress-excess");
    exEl.textContent = fmtMoney(s.excess, { signed: true });
    exEl.className = `num ${s.excess >= 0 ? "pos" : "neg"}`;
    const badge = root.querySelector("#stress-status-badge");
    badge.textContent = s.status;
    badge.className = `badge ${s.status === "Safe" ? "badge-green" : s.status === "Watch" ? "badge-amber" : "badge-red"}`;
    root.querySelectorAll("button[data-shock]").forEach((b) =>
      b.classList.toggle("active", Number(b.dataset.shock) === stressShockPct)
    );
  };
  root.querySelectorAll("button[data-shock]").forEach((b) => {
    b.onclick = () => updateStressDom(b.dataset.shock);
  });
  const slider = root.querySelector("#stress-slider");
  if (slider) slider.oninput = (e) => updateStressDom(e.target.value);
}
