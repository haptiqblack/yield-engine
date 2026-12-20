import {
  apiFetch,
  beginViewRender,
  escapeHtml,
  fmtDateShort,
  fmtMoney,
  openAddTransactionModal,
  showToast,
  state,
  typeBadgeClass,
  withPreservedFocus,
} from "../app.js";
import { renderDivergingBarChart } from "../charts.js";
import { IconCalendarBlank, IconInfo, IconX } from "../icons.js";

const DATE_RANGES = [
  { value: "mtd", label: "Month to Date" },
  { value: "7d", label: "Last 7 Days" },
  { value: "30d", label: "Last 30 Days" },
  { value: "90d", label: "Last 90 Days" },
  { value: "last_month", label: "Last Month" },
  { value: "ytd", label: "Year to Date" },
  { value: "all", label: "All Time" },
  { value: "custom", label: "Custom Range" },
];

const CATEGORY_OPTIONS = [
  { value: "all", label: "All Categories" },
  { value: "portfolio_income", label: "Portfolio Income" },
  { value: "expenses_withdrawals", label: "Expenses & Withdrawals" },
  { value: "trading_activity", label: "Trading Activity" },
  { value: "contribution", label: "Contributions" },
  { value: "capital_deployed", label: "Capital Deployed" },
];

let cfState = {
  range: "mtd",
  startDate: "",
  endDate: "",
  category: "all",
  showDetails: false,
  openBreakdowns: new Set(),
};

let lastFetch = { key: "", data: null };

function renderBreakdownPanel(key, title, rows, note) {
  return `
    <div class="breakdown-box">
      <div class="breakdown-box-head">
        <span>${escapeHtml(title)}</span>
        <button type="button" class="icon-btn" style="width:22px;height:22px;" data-close-bd="${key}" title="Close breakdown" aria-label="Close breakdown">${IconX({ size: 14 })}</button>
      </div>
      ${rows.map((r) => `
        <div class="breakdown-row ${r.total ? "total" : ""}">
          <span class="muted">${escapeHtml(r.label)}</span>
          <span class="${r.cls || ""}">${escapeHtml(r.value)}</span>
        </div>
      `).join("")}
      <div class="breakdown-note">${escapeHtml(note)}</div>
    </div>
  `;
}

function fmtDateSpan(startIso, endIso) {
  if (!startIso && !endIso) return "";
  if (!startIso || !endIso) return fmtDateShort(startIso || endIso);
  const s1Iso = String(startIso).slice(0, 10);
  const s2Iso = String(endIso).slice(0, 10);
  if (s1Iso === s2Iso) return fmtDateShort(s1Iso);
  const p1 = s1Iso.split("-").map(Number);
  const p2 = s2Iso.split("-").map(Number);
  if (p1.length !== 3 || p2.length !== 3) return `${startIso} – ${endIso}`;
  if (p1[0] === p2[0]) {
    const d1 = new Date(p1[0], p1[1] - 1, p1[2]);
    const s1 = d1.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    return `${s1} – ${fmtDateShort(endIso)}`;
  }
  return `${fmtDateShort(startIso)} – ${fmtDateShort(endIso)}`;
}

export async function renderCashFlow(root, { reuseData = false } = {}) {
  const qs = new URLSearchParams({
    account_id: state.accountId,
    range: cfState.range,
    category: cfState.category,
  });
  if (cfState.range === "custom") {
    if (cfState.startDate) qs.set("start_date", cfState.startDate);
    if (cfState.endDate) qs.set("end_date", cfState.endDate);
  }
  const fetchKey = qs.toString();
  const { isCurrent } = beginViewRender("cashflow");
  let data;
  if (reuseData && lastFetch.key === fetchKey && lastFetch.data) {
    data = lastFetch.data;
  } else {
    data = await apiFetch(`/api/cashflow?${fetchKey}`);
    if (!isCurrent()) return;
    lastFetch = { key: fetchKey, data };
  }
  const k = data.kpis || {};
  const bd = data.breakdowns || {};
  const mv = data.margin_velocity || {};
  const dateSpan = fmtDateSpan(data.start_date, data.end_date);

  const acctOpts = `<option value="all">All Accounts</option>` +
    data.accounts.map((a) => `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");

  const rangeOpts = DATE_RANGES.map((r) => `<option value="${r.value}" ${cfState.range === r.value ? "selected" : ""}>${r.label}</option>`).join("");
  const catOpts = CATEGORY_OPTIONS.map((c) => `<option value="${c.value}" ${cfState.category === c.value ? "selected" : ""}>${c.label}</option>`).join("");

  const cardBreakdowns = {
    portfolio_income: () => renderBreakdownPanel("portfolio_income", "Portfolio income breakdown", [
      { label: "Dividends & distributions", value: fmtMoney(bd.portfolio_income?.dividends_distributions, { signed: true }), cls: "pos" },
      { label: "Interest", value: fmtMoney(bd.portfolio_income?.interest, { signed: true }) },
      { label: "Portfolio income", value: fmtMoney(bd.portfolio_income?.total, { signed: true }), cls: "pos", total: true },
    ], bd.portfolio_income?.note || ""),

    expenses_withdrawals: () => renderBreakdownPanel("expenses_withdrawals", "Expenses & withdrawals breakdown", [
      { label: "Cash withdrawals", value: fmtMoney(bd.expenses_withdrawals?.cash_withdrawals), cls: "neg" },
      { label: "Margin interest", value: fmtMoney(bd.expenses_withdrawals?.margin_interest), cls: "neg" },
      { label: "Fees", value: fmtMoney(bd.expenses_withdrawals?.fees) },
      { label: "Taxes", value: fmtMoney(bd.expenses_withdrawals?.taxes) },
      { label: "Other non-trading charges", value: fmtMoney(bd.expenses_withdrawals?.other_charges) },
      { label: "Total expenses & withdrawals", value: fmtMoney(bd.expenses_withdrawals?.total), cls: "neg", total: true },
    ], bd.expenses_withdrawals?.note || ""),

    margin_cost: () => renderBreakdownPanel("margin_cost", "Margin cost breakdown", [
      { label: "Margin interest charged this period", value: fmtMoney(bd.margin_cost?.margin_interest), cls: "neg" },
      { label: "Estimated annualized borrowing rate", value: bd.margin_cost?.est_rate_pct ? `${bd.margin_cost.est_rate_pct}%` : "N/A" },
    ], bd.margin_cost?.note || ""),

    contributions: () => renderBreakdownPanel("contributions", "Contributions breakdown", [
      { label: "Contributions", value: fmtMoney(bd.contributions?.contributions, { signed: true }), cls: "pos" },
      { label: "Cash withdrawals", value: fmtMoney(bd.contributions?.cash_withdrawals), cls: "neg" },
      { label: "Net external funding", value: fmtMoney(bd.contributions?.net_external_funding, { signed: true }), cls: (bd.contributions?.net_external_funding || 0) >= 0 ? "pos" : "neg", total: true },
    ], bd.contributions?.note || ""),

    cash_withdrawals: () => renderBreakdownPanel("cash_withdrawals", "Cash withdrawals breakdown", [
      { label: "Cash withdrawals", value: fmtMoney(bd.cash_withdrawals?.cash_withdrawals), cls: "neg" },
      { label: "Expenses excluding withdrawals", value: fmtMoney(bd.cash_withdrawals?.expenses_excl_withdrawals), cls: "neg" },
      { label: "Total expenses & withdrawals", value: fmtMoney(bd.cash_withdrawals?.total_expenses), cls: "neg", total: true },
    ], bd.cash_withdrawals?.note || ""),

    trading_activity: () => {
      const sp = Number(bd.trading_activity?.stock_purchases || 0);
      const ss = Number(bd.trading_activity?.stock_sales || 0);
      const oa = Number(bd.trading_activity?.options_activity || 0);
      const ntf = Number(bd.trading_activity?.net_trading_flow ?? k.trading_activity ?? 0);
      return renderBreakdownPanel("trading_activity", "Trading Activity", [
        { label: "Stock purchases", value: fmtMoney(sp), cls: sp < 0 ? "neg" : "muted" },
        { label: "Stock sales", value: fmtMoney(ss, { signed: ss !== 0 }), cls: ss > 0 ? "pos" : "muted" },
        { label: "Options activity", value: fmtMoney(oa, { signed: oa !== 0 }), cls: oa > 0 ? "pos" : oa < 0 ? "neg" : "muted" },
        { label: "Net trading flow", value: fmtMoney(ntf, { signed: ntf !== 0 }), cls: ntf > 0 ? "pos" : ntf < 0 ? "neg" : "muted", total: true },
      ], bd.trading_activity?.note || "");
    },

    capital_deployed: () => renderBreakdownPanel("capital_deployed", "Capital deployed breakdown", [
      { label: "Stock purchases", value: fmtMoney(bd.capital_deployed?.stock_purchases) },
      { label: "Options bought", value: fmtMoney(bd.capital_deployed?.options_bought) },
      { label: "Dividend reinvestment", value: fmtMoney(bd.capital_deployed?.dividend_reinvestment) },
      { label: "Total capital deployed", value: fmtMoney(bd.capital_deployed?.total), total: true },
    ], bd.capital_deployed?.note || ""),

    net_operating: () => renderBreakdownPanel("net_operating", "Net operating cash flow", [
      { label: "Portfolio income", value: fmtMoney(bd.net_operating?.portfolio_income, { signed: true }), cls: "pos" },
      { label: "Expenses & withdrawals", value: fmtMoney(bd.net_operating?.expenses_withdrawals), cls: "neg" },
      { label: "Net operating cash flow", value: fmtMoney(bd.net_operating?.total, { signed: true }), cls: (bd.net_operating?.total || 0) >= 0 ? "pos" : "neg", total: true },
    ], bd.net_operating?.note || ""),

    margin_velocity: () => renderBreakdownPanel("margin_velocity", "How Margin Velocity works", [
      { label: "1. Living & Income Net", value: fmtMoney(mv.living_net, { signed: true }), cls: (mv.living_net || 0) >= 0 ? "pos" : "neg" },
      { label: "2. New Investing Net", value: fmtMoney(mv.investing_net, { signed: true }), cls: (mv.investing_net || 0) >= 0 ? "pos" : "" },
      { label: "Implied Margin Change", value: fmtMoney(mv.implied_margin_change, { signed: true }), cls: (mv.implied_margin_change || 0) <= 0 ? "pos" : "warn-text", total: true },
    ], "Splits Living & Income Cash Flow (deposits + dividends − withdrawals/interest) from New Investing Flow (buys vs. sales) to show which side moved your margin balance."),
  };

  const detailsRows = (data.transactions || []).map((t) => `
    <tr>
      <td>${fmtDateShort(t.date)}</td>
      <td class="desc-cell" title="${escapeHtml(t.description)}">${escapeHtml(t.description)}</td>
      <td><strong>${escapeHtml(t.symbol || "—")}</strong></td>
      <td><span class="badge ${typeBadgeClass(t.type)}">${escapeHtml(t.type)}</span></td>
      <td class="muted">${escapeHtml(t.account_name)}</td>
      <td class="num ${t.amount >= 0 ? "pos" : "neg"}"><strong>${fmtMoney(t.amount, { signed: true })}</strong></td>
    </tr>
  `).join("");

  const kpiCard = (key, label, valHtml, subText) => {
    const isOpen = cfState.openBreakdowns.has(key);
    return `
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">${escapeHtml(label)}</span>
          <button type="button" class="info-btn ${isOpen ? "active" : ""}" data-bd="${key}" title="View ${escapeHtml(label)} breakdown" aria-label="Toggle ${escapeHtml(label)} breakdown">${IconInfo({ size: 16 })}</button>
        </div>
        ${valHtml}
        <span class="kpi-sub">${escapeHtml(subText)}</span>
        ${isOpen ? cardBreakdowns[key]() : ""}
      </div>
    `;
  };

  const cleanZero = (v) => (Math.abs(Number(v || 0)) < 0.005 ? 0 : Number(v));
  const flowTone = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "neutral");
  const valCls = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "muted");

  const livingNet = cleanZero(mv.living_net);
  const livingContribs = cleanZero(mv.contributions);
  const livingIncome = cleanZero(mv.portfolio_income);
  const livingWithdrawals = cleanZero(mv.cash_withdrawals);
  const livingMarginFees = cleanZero(mv.margin_and_fees);
  const investingNet = cleanZero(mv.investing_net);
  const investingBuys = cleanZero(mv.investing_buys);
  const investingSales = cleanZero(mv.investing_sales);
  const netCashFlow = cleanZero(mv.net_cash_flow);
  const impliedMargin = cleanZero(mv.implied_margin_change);

  const mvBadge = impliedMargin === 0
    ? `<span class="badge badge-gray summary-status-badge">No Margin Change</span>`
    : impliedMargin < 0
    ? `<span class="badge badge-green summary-status-badge">${fmtMoney(Math.abs(impliedMargin))} Margin Paid Down</span>`
    : `<span class="badge badge-amber summary-status-badge">${fmtMoney(impliedMargin, { signed: true })} Margin Added</span>`;

  const mvLivingTone = flowTone(livingNet);
  const mvInvestTone = investingNet > 0 ? "pos" : investingNet < 0 ? "blue" : "neutral";
  const mvImpactTone = impliedMargin < 0 ? "pos" : impliedMargin > 0 ? "warn" : "neutral";
  const mvImpactLabel = impliedMargin < 0 ? "Paid Down" : impliedMargin > 0 ? "Added" : "Flat";
  const mvImpactBadgeCls = impliedMargin < 0 ? "badge-green" : impliedMargin > 0 ? "badge-amber" : "badge-gray";
  const mvDirectionText = impliedMargin < 0 ? "Paying down margin" : impliedMargin > 0 ? "Drawing on margin" : "Neutral (cash balanced)";
  const expWithdrawVal = cleanZero(k.expenses_withdrawals);
  const marginCostVal = cleanZero(k.margin_cost);
  const cashWithdrawVal = cleanZero(k.cash_withdrawals);
  const netTradingVal = cleanZero(k.trading_activity);
  const netOperVal = cleanZero(k.net_operating_cash_flow);

  root.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">${escapeHtml(data.title)}</h1>
          <span class="page-date-pill">
            ${IconCalendarBlank({ size: 16 })}
            ${escapeHtml(dateSpan)}${data.days ? ` (${data.days} day${data.days === 1 ? "" : "s"})` : ""}
          </span>
        </div>
        <p class="page-subtitle">Operating income, withdrawals &amp; margin velocity</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-primary btn-sm" id="cf-add-contrib">+ Add Contribution</button>
        <a class="btn btn-sm" href="/api/export/cashflow?${fetchKey}">Export CSV</a>
      </div>
    </div>

    <div class="filter-bar">
      <div class="filter-group">
        <label class="filter-field">Date Range: <select id="cf-range">${rangeOpts}</select></label>
        ${
          cfState.range === "custom"
            ? `<label class="filter-field">From: <input type="date" id="cf-from" value="${escapeHtml(cfState.startDate || data.start_date)}" /></label>
               <label class="filter-field">To: <input type="date" id="cf-to" value="${escapeHtml(cfState.endDate || data.end_date)}" /></label>`
            : ""
        }
        <label class="filter-field">Category: <select id="cf-cat">${catOpts}</select></label>
        <label class="filter-field">Account: <select id="cf-acct">${acctOpts}</select></label>
      </div>
      <button class="btn btn-sm" id="cf-toggle-details">${cfState.showDetails ? "Hide Details" : "Show Details"}</button>
    </div>

    ${
      cfState.showDetails
        ? `<div class="kpi-grid-3">
            ${cardBreakdowns.portfolio_income()}
            ${cardBreakdowns.expenses_withdrawals()}
            ${cardBreakdowns.capital_deployed()}
          </div>`
        : ""
    }

    <div class="section-label" style="margin-bottom:-6px;">Cash Flow Summary</div>
    <div class="kpi-grid-4">
      ${kpiCard("portfolio_income", "Portfolio Income", `<span class="kpi-value ${valCls(cleanZero(k.portfolio_income))}">${fmtMoney(k.portfolio_income, { signed: cleanZero(k.portfolio_income) !== 0 })}</span>`, "Dividends & interest")}
      ${kpiCard("expenses_withdrawals", "Expenses & Withdrawals", `<span class="kpi-value ${expWithdrawVal < 0 ? "neg" : "muted"}">${fmtMoney(expWithdrawVal)}</span>`, "Cash spent or withdrawn")}
      ${kpiCard("margin_cost", "Margin Cost", `<span class="kpi-value ${marginCostVal < 0 ? "neg" : "muted"}">${fmtMoney(marginCostVal)}</span>`, k.est_margin_rate_pct ? `Est. ${k.est_margin_rate_pct}% APR` : "Margin interest billed")}
      ${kpiCard("contributions", "Contributions", `<span class="kpi-value ${valCls(cleanZero(k.contributions))}">${fmtMoney(k.contributions, { signed: cleanZero(k.contributions) !== 0 })}</span>`, "Deposits from external accounts")}

      ${kpiCard("cash_withdrawals", "Cash Withdrawals", `<span class="kpi-value ${cashWithdrawVal < 0 ? "neg" : "muted"}">${fmtMoney(cashWithdrawVal)}</span>`, "Included in expenses & withdrawals")}
      ${kpiCard("trading_activity", "Trading Activity", `<span class="kpi-value ${valCls(netTradingVal)}">${fmtMoney(netTradingVal, { signed: netTradingVal !== 0 })}</span>`, "Net trading cash flow")}
      ${kpiCard("capital_deployed", "Capital Deployed", `<span class="kpi-value">${fmtMoney(k.capital_deployed)}</span>`, "Investment purchases")}
      ${kpiCard("net_operating", "Net Operating Cash Flow", `<span class="kpi-value ${valCls(netOperVal)}">${fmtMoney(netOperVal, { signed: netOperVal !== 0 })}</span>`, "Income less expenses & withdrawals")}
    </div>

    <section class="card summary-card">
      <div class="summary-card-head">
        <div>
          <div class="card-title-row">
            <h2 class="card-title" style="margin:0;">Margin Velocity</h2>
            <button type="button" class="info-btn ${cfState.openBreakdowns.has("margin_velocity") ? "active" : ""}" data-bd="margin_velocity" title="View Margin Velocity explanation" aria-label="Toggle Margin Velocity explanation">${IconInfo({ size: 16 })}</button>
          </div>
          <p class="page-subtitle">${escapeHtml(mv.primary_driver || "How living cash flow vs. new investing moved your margin balance")}</p>
        </div>
        ${mvBadge}
      </div>
      ${cfState.openBreakdowns.has("margin_velocity") ? `<div style="margin-bottom:14px;">${cardBreakdowns.margin_velocity()}</div>` : ""}
      <div class="mv-grid">
        <div class="mv-tile tone-${mvLivingTone}">
          <div class="mv-head">
            <div class="summary-tile-top">
              <span class="summary-tile-label">Living &amp; Income</span>
            </div>
          </div>
          <div class="mv-val tone-${mvLivingTone}">${fmtMoney(livingNet, { signed: livingNet !== 0 })}</div>
          <div class="mv-rows">
            <div class="mv-row"><span class="mv-row-label">Contributions</span><span class="mv-row-val ${valCls(livingContribs)}">${fmtMoney(livingContribs, { signed: livingContribs !== 0 })}</span></div>
            <div class="mv-row"><span class="mv-row-label">Dividends &amp; Interest</span><span class="mv-row-val ${valCls(livingIncome)}">${fmtMoney(livingIncome, { signed: livingIncome !== 0 })}</span></div>
            <div class="mv-row"><span class="mv-row-label">Cash Withdrawals</span><span class="mv-row-val ${valCls(livingWithdrawals)}">${fmtMoney(livingWithdrawals)}</span></div>
            <div class="mv-row"><span class="mv-row-label">Margin Int., Fees &amp; Taxes</span><span class="mv-row-val ${valCls(livingMarginFees)}">${fmtMoney(livingMarginFees)}</span></div>
          </div>
        </div>

        <div class="mv-tile tone-${mvInvestTone}">
          <div class="mv-head">
            <div class="summary-tile-top">
              <span class="summary-tile-label">New Investing</span>
            </div>
          </div>
          <div class="mv-val tone-${mvInvestTone === "blue" ? "neutral" : mvInvestTone}">${fmtMoney(investingNet, { signed: investingNet !== 0 })}</div>
          <div class="mv-rows">
            <div class="mv-row"><span class="mv-row-label">Buys, DRIP &amp; Options</span><span class="mv-row-val ${valCls(investingBuys)}">${fmtMoney(investingBuys)}</span></div>
            <div class="mv-row"><span class="mv-row-label">Stock &amp; Option Sales</span><span class="mv-row-val ${valCls(investingSales)}">${fmtMoney(investingSales, { signed: investingSales !== 0 })}</span></div>
          </div>
        </div>

        <div class="mv-tile tone-${mvImpactTone}">
          <div class="mv-head">
            <div class="summary-tile-top">
              <span class="summary-tile-label">Net Margin Impact</span>
            </div>
            <span class="badge ${mvImpactBadgeCls}">${mvImpactLabel}</span>
          </div>
          <div class="mv-val-row">
            <div class="mv-val tone-${mvImpactTone}">${fmtMoney(impliedMargin, { signed: impliedMargin !== 0 })}</div>
          </div>
          <div class="mv-rows">
            <div class="mv-row"><span class="mv-row-label">Living + Investing Net</span><span class="mv-row-val ${valCls(netCashFlow)}">${fmtMoney(netCashFlow, { signed: netCashFlow !== 0 })}</span></div>
            <div class="mv-row"><span class="mv-row-label">Margin Direction</span><span class="mv-row-val ${impliedMargin < 0 ? "pos" : impliedMargin > 0 ? "warn-text" : "muted"}">${mvDirectionText}</span></div>
          </div>
        </div>
      </div>
    </section>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Daily Cash Flow</h3>
          <p class="page-subtitle">${escapeHtml(dateSpan)} (${data.days} day${data.days === 1 ? "" : "s"})</p>
        </div>
      </div>
      <div id="cf-chart" class="chart-box" data-height="240"></div>
    </div>

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
        <h3 class="card-title">Transactions (${data.transactions.length})</h3>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Description</th>
              <th>Symbol</th>
              <th>Category</th>
              <th>Account</th>
              <th class="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${detailsRows || `<tr><td colspan="6" class="empty-state">No transactions in this period.</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>
  `;

  renderDivergingBarChart(root.querySelector("#cf-chart"), data.daily_series, (v) => fmtMoney(v, { signed: true }));

  const reloadCf = async () => {
    try {
      await withPreservedFocus(root, () => renderCashFlow(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelector("#cf-range").onchange = (e) => { cfState.range = e.target.value; reloadCf(); };
  const cfFrom = root.querySelector("#cf-from");
  if (cfFrom) cfFrom.onchange = (e) => { cfState.startDate = e.target.value; reloadCf(); };
  const cfTo = root.querySelector("#cf-to");
  if (cfTo) cfTo.onchange = (e) => { cfState.endDate = e.target.value; reloadCf(); };
  root.querySelector("#cf-cat").onchange = (e) => { cfState.category = e.target.value; reloadCf(); };
  root.querySelector("#cf-acct").onchange = (e) => { state.accountId = e.target.value; reloadCf(); };
  root.querySelector("#cf-toggle-details").onclick = () => {
    cfState.showDetails = !cfState.showDetails;
    withPreservedFocus(root, () => renderCashFlow(root, { reuseData: true }));
  };
  root.querySelector("#cf-add-contrib").onclick = () =>
    openAddTransactionModal("Contribution", data.accounts, reloadCf);

  root.querySelectorAll("button[data-bd]").forEach((btn) => {
    btn.onclick = () => {
      const kName = btn.dataset.bd;
      if (cfState.openBreakdowns.has(kName)) cfState.openBreakdowns.delete(kName);
      else cfState.openBreakdowns.add(kName);
      withPreservedFocus(root, () => renderCashFlow(root, { reuseData: true }));
    };
  });
  root.querySelectorAll("button[data-close-bd]").forEach((btn) => {
    btn.onclick = () => {
      const kName = btn.dataset.closeBd;
      if (cfState.openBreakdowns.has(kName)) {
        cfState.openBreakdowns.delete(kName);
      } else {
        cfState.showDetails = false;
      }
      withPreservedFocus(root, () => renderCashFlow(root, { reuseData: true }));
    };
  });
}
