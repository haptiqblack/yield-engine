// Experimental (Lab) View — isolated sandbox for Snowball-inspired analytics
import {
  apiFetch,
  beginViewRender,
  escapeHtml,
  fmtDateShort,
  fmtMoney,
  fmtPct,
  fmtQty,
  fmtRelativeTime,
  showToast,
  state,
  withPreservedFocus,
} from "../app.js";
import { hideTooltip, showTooltip } from "../charts.js";
import { IconArrowsClockwise } from "../icons.js";
import {
  renderBenchmarkLineChart,
  renderDonutBreakdownChart,
  renderDrawdownChart,
  renderDriftBarChart,
  renderForecastChart,
  renderYoYGroupedBarChart,
} from "./experimental-charts.js";

const EXP_PREFS_KEY = "ye_exp_prefs_v1";

function loadExpPrefs() {
  const defaults = {
    bannerDismissed: false,
    perfRange: "1y",
    perfBench: "SPY",
    forecastMode: "value",
    divBreakTab: "asset_class",
    dqSortCol: "health_score",
    dqSortDir: "desc",
  };
  try {
    const raw = localStorage.getItem(EXP_PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return { ...defaults, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch {
    return defaults;
  }
}

const _savedExpPrefs = loadExpPrefs();

const VIEW_META = {
  performance: {
    title: "Performance & Risk",
    subtitle: "Time-weighted & money-weighted returns, benchmarks, risk ratios & drawdown",
  },
  forecast: {
    title: "Forecast & Goals",
    subtitle: "1–40 year DRIP compounding simulator & passive income / FIRE milestones",
  },
  rebalancer: {
    title: "Portfolio Rebalancer",
    subtitle: "Target weights on live holdings, drift bars & smart top-up trade plan",
  },
  diversification: {
    title: "Diversification & X-Ray",
    subtitle: "Asset class, sector, region, expense ratio drag, look-through & ETF overlap",
  },
  divquality: {
    title: "Dividend Quality & YoY",
    subtitle: "Year-over-year monthly payout chart, DPS trend & experimental health score",
  },
};

const expState = {
  subTab: "performance",
  bannerDismissed: Boolean(_savedExpPrefs.bannerDismissed),
  perfRange: _savedExpPrefs.perfRange || "1y",
  perfBench: _savedExpPrefs.perfBench || "SPY",
  forecastMode: _savedExpPrefs.forecastMode || "value", // value | income
  forecastDraft: null,
  rebDraft: null, // { targets: {}, locked: Set, settings: {} }
  rebSearch: "",
  divBreakTab: _savedExpPrefs.divBreakTab || "asset_class", // asset_class | sector | region
  overlapA: "",
  overlapB: "",
  dqSortCol: _savedExpPrefs.dqSortCol || "health_score",
  dqSortDir: _savedExpPrefs.dqSortDir || "desc",
  cache: {},
  refreshingBench: false,
};

function saveExpPrefs() {
  try {
    localStorage.setItem(
      EXP_PREFS_KEY,
      JSON.stringify({
        bannerDismissed: expState.bannerDismissed,
        perfRange: expState.perfRange,
        perfBench: expState.perfBench,
        forecastMode: expState.forecastMode,
        divBreakTab: expState.divBreakTab,
        dqSortCol: expState.dqSortCol,
        dqSortDir: expState.dqSortDir,
      })
    );
  } catch { /* ignore */ }
}

function isReadOnlyUser() {
  return Boolean(state.auth?.enabled && state.auth?.role === "readonly");
}

function signCls(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "muted";
  return Number(v) >= 0 ? "pos" : "neg";
}

function buildShell(accounts, bodyHtml) {
  const meta = VIEW_META[expState.subTab] || VIEW_META.performance;
  const acctOpts =
    `<option value="all" ${state.accountId === "all" ? "selected" : ""}>All Accounts (${accounts.length})</option>` +
    accounts
      .map(
        (a) =>
          `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`
      )
      .join("");

  const banner = expState.bannerDismissed
    ? ""
    : `<div class="exp-banner">
        <div class="exp-banner-text">
          <span class="badge badge-purple">Experimental</span>
          <span>This lab view reads your live portfolio data without altering any core tables or calculations. Saved settings are stored separately under <code>exp_*</code> keys.</span>
        </div>
        <button type="button" class="btn btn-sm" id="exp-dismiss-banner">Dismiss</button>
      </div>`;

  return `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">${escapeHtml(meta.title)}</h1>
          <span class="badge badge-purple exp-lab-pill">LAB</span>
        </div>
        <p class="page-subtitle">${escapeHtml(meta.subtitle)}</p>
      </div>
      <div class="page-actions">
        <select id="exp-acct" aria-label="Select account">${acctOpts}</select>
      </div>
    </div>

    ${banner}

    <div id="exp-body" class="exp-body">
      ${bodyHtml}
    </div>
  `;
}

function bindShellHandlers(root, rerender) {
  root.querySelector("#exp-acct")?.addEventListener("change", (e) => {
    state.accountId = e.target.value;
    expState.cache = {};
    expState.rebDraft = null;
    expState.forecastDraft = null;
    rerender(false);
  });

  root.querySelector("#exp-dismiss-banner")?.addEventListener("click", () => {
    expState.bannerDismissed = true;
    saveExpPrefs();
    rerender(true);
  });
}

// ---------------------------------------------------------------------------
// 1. Performance & Risk
// ---------------------------------------------------------------------------

function heatCellStyle(val) {
  if (val === null || val === undefined) return "background:rgba(255,255,255,0.02); color:var(--text-dim);";
  const n = Number(val);
  const intensity = Math.min(0.42, 0.08 + Math.abs(n) * 0.032);
  if (n > 0) return `background:rgba(52,199,123,${intensity.toFixed(2)}); color:#d1fae5;`;
  if (n < 0) return `background:rgba(229,91,91,${intensity.toFixed(2)}); color:#fee2e2;`;
  return "background:rgba(148,163,184,0.12); color:var(--text-muted);";
}

async function renderPerformanceTab(root, isCurrent, reuseData, rerender) {
  const key = `perf:${state.accountId}:${expState.perfRange}:${expState.perfBench}`;
  let data = reuseData ? expState.cache[key] : null;
  if (!data) {
    const qs = new URLSearchParams({
      account_id: state.accountId,
      range: expState.perfRange,
      benchmark: expState.perfBench,
    });
    data = await apiFetch(`/api/experimental/performance?${qs.toString()}`);
    if (!isCurrent()) return;
    expState.cache[key] = data;
  }

  const k = data.kpis || {};
  const benchOptions = (data.benchmarks || [])
    .map(
      (b) =>
        `<option value="${escapeHtml(b.symbol)}" ${data.benchmark === b.symbol ? "selected" : ""}>${escapeHtml(b.label)}</option>`
    )
    .join("");
  const rangeBtns = [
    ["3m", "3M"],
    ["6m", "6M"],
    ["1y", "1Y"],
    ["2y", "2Y"],
    ["all", "ALL"],
  ]
    .map(
      ([val, lbl]) =>
        `<button type="button" data-perf-range="${val}" class="${expState.perfRange === val ? "active" : ""}">${lbl}</button>`
    )
    .join("");

  const monthHeaders = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    .map((m) => `<th class="num">${m}</th>`)
    .join("");

  const heatRows = (data.monthly_returns_matrix || [])
    .map((row) => {
      const cells = Array.from({ length: 12 }, (_, idx) => {
        const v = row.months?.[String(idx + 1)];
        const txt = v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
        return `<td class="num exp-heat-cell" style="${heatCellStyle(v)}">${txt}</td>`;
      }).join("");
      const ytd = row.ytd_pct;
      return `
        <tr>
          <td><strong>${row.year}</strong></td>
          ${cells}
          <td class="num exp-heat-cell exp-heat-ytd" style="${heatCellStyle(ytd)}"><strong>${ytd !== null && ytd !== undefined ? fmtPct(ytd, { signed: true }) : "—"}</strong></td>
        </tr>
      `;
    })
    .join("");

  const bodyHtml = `
    <div class="filter-bar">
      <div class="filter-group">
        <div class="segmented">${rangeBtns}</div>
        <label class="filter-field">
          Benchmark:
          <select id="exp-bench-sel">${benchOptions}</select>
        </label>
      </div>
      <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
        <span class="muted" style="font-size:12px;">
          ${data.benchmark_updated_at ? `Benchmarks cached ${escapeHtml(fmtRelativeTime(data.benchmark_updated_at))}` : "Live Yahoo benchmark cache"}
        </span>
        ${!isReadOnlyUser() ? `
          <button type="button" class="btn btn-sm" id="exp-refresh-bench" ${expState.refreshingBench ? "disabled" : ""}>
            ${IconArrowsClockwise({ size: 14, className: `icon-sync ${expState.refreshingBench ? "spin" : ""}` })}
            <span>Refresh Benchmarks</span>
          </button>` : ""}
      </div>
    </div>

    ${data.insufficient_data ? `
      <div class="card empty-state">
        Need at least 2 monthly portfolio snapshots to calculate TWR, XIRR, Beta, and drawdowns. Run <strong>Backfill History</strong> on Month Close to populate historical month-end snapshots.
      </div>
    ` : `
      <div class="kpi-grid-4">
        <div class="kpi-card">
          <span class="kpi-label">Time-Weighted Return (TWR)</span>
          <span class="kpi-value ${signCls(k.twr_cum_pct)}">${fmtPct(k.twr_cum_pct, { signed: true })}</span>
          <span class="kpi-sub">${k.twr_annual_pct !== null ? `${fmtPct(k.twr_annual_pct, { signed: true })} annualized` : `${k.periods_count} monthly periods`}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Money-Weighted (XIRR)</span>
          <span class="kpi-value ${signCls(k.xirr_annual_pct)}">${k.xirr_annual_pct !== null ? fmtPct(k.xirr_annual_pct, { signed: true }) : "—"}</span>
          <span class="kpi-sub">${escapeHtml(k.xirr_note || "Cash-flow adjusted")}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">${escapeHtml(data.benchmark)} Total Return</span>
          <span class="kpi-value ${signCls(k.benchmark_cum_pct)}">${k.benchmark_cum_pct !== null ? fmtPct(k.benchmark_cum_pct, { signed: true }) : "Offline"}</span>
          <span class="kpi-sub">${data.benchmark_available ? `Alpha: ${k.alpha_pct !== null ? fmtPct(k.alpha_pct, { signed: true }) : "—"}` : "Click Refresh Benchmarks when online"}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Max Drawdown</span>
          <span class="kpi-value neg">${k.max_drawdown_pct !== null ? fmtPct(k.max_drawdown_pct) : "—"}</span>
          <span class="kpi-sub">${k.max_dd_peak_date && k.max_dd_trough_date && k.max_drawdown_pct < 0 ? `${fmtDateShort(k.max_dd_peak_date)} → ${fmtDateShort(k.max_dd_trough_date)}` : "At period high"}${k.recovered ? " · Recovered" : ""}</span>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Portfolio TWR vs. ${escapeHtml(data.benchmark_label)}</h3>
            <p class="page-subtitle">Cumulative time-weighted return (${escapeHtml(fmtDateShort(data.start_date))} – ${escapeHtml(fmtDateShort(data.end_date))}) using Modified Dietz monthly chaining</p>
          </div>
          <div class="exp-legend">
            <span><i class="exp-dot" style="background:#8ddcdc;"></i>Portfolio TWR</span>
            ${data.benchmark_available ? `<span><i class="exp-dot exp-dot-dashed" style="background:#a59ad1;"></i>${escapeHtml(data.benchmark)} (Total Return)</span>` : ""}
          </div>
        </div>
        <div id="exp-bench-chart" class="chart-box" data-height="265"></div>
      </div>

      <div class="kpi-grid-3 exp-risk-grid">
        <div class="kpi-card">
          <span class="kpi-label">Beta vs. ${escapeHtml(data.benchmark)}</span>
          <span class="kpi-value">${k.beta !== null ? k.beta.toFixed(2) : "—"}</span>
          <span class="kpi-sub">${k.correlation !== null ? `Correlation: ${k.correlation.toFixed(2)}` : "Needs ≥ 3 aligned months"}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Sharpe / Sortino</span>
          <span class="kpi-value">${k.sharpe_ratio !== null ? k.sharpe_ratio.toFixed(2) : "—"} <span class="muted" style="font-size:16px; font-weight:500;">/ ${k.sortino_ratio !== null ? k.sortino_ratio.toFixed(2) : "—"}</span></span>
          <span class="kpi-sub">Excess return vs. ${k.risk_free_rate_pct}% T-bill rf</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Volatility &amp; Fee Drag</span>
          <span class="kpi-value">${k.volatility_pct !== null ? fmtPct(k.volatility_pct) : "—"}</span>
          <span class="kpi-sub">Est. weighted ER: ${k.weighted_expense_ratio_pct !== null ? `${k.weighted_expense_ratio_pct.toFixed(2)}%` : "—"} (${fmtMoney(k.est_annual_fees)}/yr)</span>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Underwater Drawdown</h3>
            <p class="page-subtitle">Peak-to-trough decline from prior cumulative TWR high</p>
          </div>
        </div>
        <div id="exp-dd-chart" class="chart-box" data-height="190"></div>
      </div>

      <div class="card" style="padding:0; overflow:hidden;">
        <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
          <div>
            <h3 class="card-title">Monthly Returns Heatmap</h3>
            <p class="page-subtitle">Full snapshot history, cash-flow adjusted (Modified Dietz)</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table exp-heat-table">
            <thead>
              <tr><th>Year</th>${monthHeaders}<th class="num">YTD</th></tr>
            </thead>
            <tbody>${heatRows || `<tr><td colspan="14" class="empty-state">No monthly return rows yet.</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    `}
  `;

  root.innerHTML = buildShell(data.accounts || [], bodyHtml);
  bindShellHandlers(root, rerender);

  if (!data.insufficient_data) {
    renderBenchmarkLineChart(
      root.querySelector("#exp-bench-chart"),
      data.comparison_series || [],
      data.benchmark,
      fmtPct
    );
    renderDrawdownChart(
      root.querySelector("#exp-dd-chart"),
      data.drawdown_series || [],
      data.benchmark,
      fmtPct
    );
  }

  root.querySelectorAll("[data-perf-range]").forEach((btn) => {
    btn.onclick = () => {
      expState.perfRange = btn.dataset.perfRange;
      saveExpPrefs();
      rerender(false);
    };
  });
  root.querySelector("#exp-bench-sel")?.addEventListener("change", (e) => {
    expState.perfBench = e.target.value;
    saveExpPrefs();
    rerender(false);
  });
  root.querySelector("#exp-refresh-bench")?.addEventListener("click", async () => {
    expState.refreshingBench = true;
    rerender(true);
    try {
      const res = await apiFetch("/api/experimental/refresh-meta", { method: "POST", body: {} });
      showToast(res.message || "Benchmarks refreshed.", "success");
      expState.cache = {};
    } catch (err) {
      showToast(`Refresh failed: ${err.message}`, "error");
    } finally {
      expState.refreshingBench = false;
      if (isCurrent()) rerender(false);
    }
  });
}

// ---------------------------------------------------------------------------
// 2. Long-Term Forecast & Goals (FIRE)
// ---------------------------------------------------------------------------

function simulateForecast(baseline, form) {
  const years = Math.max(1, Math.min(40, Math.round(Number(form.horizon_years || 10))));
  const monthsTotal = years * 12;
  const monthlyContrib = Math.max(0, Number(form.monthly_contribution || 0));
  const dripFrac = Math.max(0, Math.min(1, Number(form.drip_pct || 0) / 100));
  const priceGrowthAnn = Number(form.price_growth_pct || 0) / 100;
  const divGrowthAnn = Number(form.div_growth_pct || 0) / 100;
  const startGross = Math.max(0, Number(baseline.gross_value || 0));
  const startMargin = Math.max(0, Number(baseline.margin_used || 0));
  const startCash = Math.max(0, Number(baseline.available_cash || 0));
  const startEquity = Math.max(0, Number(baseline.net_equity || 0));
  const startYield = Math.max(0, Number(baseline.forward_yield_pct || 0) / 100);
  const monthlyMarginCost = form.include_margin_cost ? Math.max(0, Number(baseline.est_monthly_margin_cost || 0)) : 0;

  const monthlyPriceMult = Math.pow(Math.max(0.01, 1 + priceGrowthAnn), 1 / 12);
  const monthlyDivGrowthMult = Math.pow(Math.max(0.01, 1 + divGrowthAnn), 1 / 12);
  const startYear = new Date().getFullYear();

  let grossD = startGross;
  let grossND = startGross;
  let yieldRate = startYield;
  let cumContrib = 0;
  let cumDivD = 0;
  let cumDivND = 0;
  let cumMarginPaid = 0;
  let incomeGoalMonth = null;
  let valueGoalMonth = null;

  const targetInc = Math.max(0, Number(form.target_monthly_income || 0));
  const targetVal = Math.max(0, Number(form.target_portfolio_value || 0));
  const rows = [];

  for (let m = 1; m <= monthsTotal; m++) {
    const divD = (grossD * yieldRate) / 12;
    const divND = (grossND * yieldRate) / 12;
    cumDivD += divD;
    cumDivND += divND;
    cumContrib += monthlyContrib;
    cumMarginPaid += monthlyMarginCost;

    // With DRIP + contributions (minus optional margin carry drag)
    const netAddD = monthlyContrib + divD * dripFrac - monthlyMarginCost;
    grossD = Math.max(0, grossD * monthlyPriceMult + netAddD);

    // Comparison without DRIP (0% reinvested)
    const netAddND = monthlyContrib - monthlyMarginCost;
    grossND = Math.max(0, grossND * monthlyPriceMult + netAddND);

    yieldRate = Math.min(0.45, yieldRate * monthlyDivGrowthMult);

    const netEqD = grossD - startMargin + startCash;
    const netEqND = grossND - startMargin + startCash;
    const monthlyIncEst = (grossD * yieldRate) / 12;

    if (incomeGoalMonth === null && targetInc > 0 && monthlyIncEst >= targetInc) {
      incomeGoalMonth = m;
    }
    if (valueGoalMonth === null && targetVal > 0 && netEqD >= targetVal) {
      valueGoalMonth = m;
    }

    if (m % 12 === 0) {
      const yrIdx = m / 12;
      rows.push({
        year_offset: yrIdx,
        calendar_year: startYear + yrIdx,
        start_equity: startEquity,
        net_equity: netEqD,
        net_equity_no_drip: netEqND,
        gross_value: grossD,
        annual_income: monthlyIncEst * 12,
        monthly_income: monthlyIncEst,
        cum_contributions: cumContrib,
        cum_dividends: cumDivD,
        cum_margin_paid: cumMarginPaid,
        eff_yield_pct: yieldRate * 100,
      });
    }
  }

  return {
    rows,
    incomeGoalMonth,
    valueGoalMonth,
    final: rows[rows.length - 1] || null,
  };
}

function fmtMonthsToEta(months) {
  if (months === null || months === undefined) return "Beyond horizon";
  const y = Math.floor(months / 12);
  const m = months % 12;
  if (y === 0) return `${m} mo`;
  if (m === 0) return `${y} yr${y === 1 ? "" : "s"}`;
  return `${y}y ${m}m`;
}

async function renderForecastTab(root, isCurrent, reuseData, rerender) {
  const key = `forecast:${state.accountId}`;
  let data = reuseData ? expState.cache[key] : null;
  if (!data) {
    data = await apiFetch(`/api/experimental/forecast?account_id=${encodeURIComponent(state.accountId)}`);
    if (!isCurrent()) return;
    expState.cache[key] = data;
  }

  if (!expState.forecastDraft) {
    expState.forecastDraft = { ...data.goals };
  }
  const f = expState.forecastDraft;
  const b = data.baseline || {};
  const sim = simulateForecast(b, f);
  const fin = sim.final || {};
  const incProgress = f.target_monthly_income > 0 ? Math.min(100, ((b.est_monthly_div || 0) / f.target_monthly_income) * 100) : 0;
  const valProgress = f.target_portfolio_value > 0 ? Math.min(100, ((b.net_equity || 0) / f.target_portfolio_value) * 100) : 0;
  const dripBonus = (fin.net_equity || 0) - (fin.net_equity_no_drip || 0);

  const tableRows = sim.rows
    .map(
      (r) => `
      <tr>
        <td><strong>Year ${r.year_offset}</strong> <span class="muted">(${r.calendar_year})</span></td>
        <td class="num">${fmtMoney(r.cum_contributions)}</td>
        <td class="num pos">${fmtMoney(r.cum_dividends)}</td>
        <td class="num">${r.eff_yield_pct.toFixed(2)}%</td>
        <td class="num pos"><strong>${fmtMoney(r.monthly_income)}/mo</strong></td>
        <td class="num">${fmtMoney(r.annual_income)}/yr</td>
        <td class="num"><strong>${fmtMoney(r.net_equity)}</strong></td>
        <td class="num muted">${fmtMoney(r.net_equity_no_drip)}</td>
      </tr>
    `
    )
    .join("");

  const bodyHtml = `
    <div class="exp-goal-grid">
      <div class="card">
        <div class="exp-goal-head">
          <span class="kpi-label">Monthly Income Goal</span>
          <strong class="pos num">${incProgress.toFixed(1)}%</strong>
        </div>
        <div class="exp-goal-vals">
          <strong>${fmtMoney(b.est_monthly_div)}/mo</strong>
          <span class="muted">of ${fmtMoney(f.target_monthly_income)}/mo target</span>
        </div>
        <div class="exp-progress-track"><span style="width:${incProgress.toFixed(1)}%; background:var(--green);"></span></div>
        <div class="kpi-sub">Projected ETA: <strong>${escapeHtml(fmtMonthsToEta(sim.incomeGoalMonth))}</strong></div>
      </div>

      <div class="card">
        <div class="exp-goal-head">
          <span class="kpi-label">Net Equity Milestone (FIRE)</span>
          <strong class="num" style="color:var(--accent);">${valProgress.toFixed(1)}%</strong>
        </div>
        <div class="exp-goal-vals">
          <strong>${fmtMoney(b.net_equity)}</strong>
          <span class="muted">of ${fmtMoney(f.target_portfolio_value)} target</span>
        </div>
        <div class="exp-progress-track"><span style="width:${valProgress.toFixed(1)}%; background:var(--accent);"></span></div>
        <div class="kpi-sub">Projected ETA: <strong>${escapeHtml(fmtMonthsToEta(sim.valueGoalMonth))}</strong></div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Projection Assumptions</h3>
          <p class="page-subtitle">Starts from live Net Equity (${fmtMoney(b.net_equity)}), Gross (${fmtMoney(b.gross_value)}), Yield (${fmtPct(b.forward_yield_pct)}) · 6M avg contrib: ${fmtMoney(b.avg_monthly_contribution_6m)}/mo</p>
        </div>
        ${!isReadOnlyUser() ? `<button type="button" class="btn btn-primary btn-sm" id="exp-save-goals">Save Assumptions &amp; Goals</button>` : ""}
      </div>
      <div class="exp-form-grid">
        <label class="form-field">
          <span>Horizon (Years)</span>
          <input type="number" id="ef-horizon" min="1" max="40" step="1" value="${f.horizon_years}" />
        </label>
        <label class="form-field">
          <span>Monthly Contribution ($)</span>
          <input type="number" id="ef-contrib" min="0" step="50" value="${f.monthly_contribution}" />
        </label>
        <label class="form-field">
          <span>DRIP Reinvestment (%)</span>
          <input type="number" id="ef-drip" min="0" max="100" step="5" value="${f.drip_pct}" />
        </label>
        <label class="form-field">
          <span>Annual Price Growth (%)</span>
          <input type="number" id="ef-pgrowth" min="-20" max="40" step="0.5" value="${f.price_growth_pct}" />
        </label>
        <label class="form-field">
          <span>Annual Div Growth (%)</span>
          <input type="number" id="ef-dgrowth" min="-20" max="40" step="0.5" value="${f.div_growth_pct}" />
        </label>
        <label class="form-field">
          <span>Monthly Income Goal ($)</span>
          <input type="number" id="ef-tinc" min="0" step="100" value="${f.target_monthly_income}" />
        </label>
        <label class="form-field">
          <span>Portfolio Value Goal ($)</span>
          <input type="number" id="ef-tval" min="0" step="5000" value="${f.target_portfolio_value}" />
        </label>
        <label class="filter-field" style="align-self:flex-end; height:36px; cursor:pointer;">
          <input type="checkbox" class="lg-switch" id="ef-margin" ${f.include_margin_cost ? "checked" : ""} />
          <span>Subtract margin carry (${fmtMoney(b.est_monthly_margin_cost)}/mo)</span>
        </label>
      </div>
    </div>

    <div class="kpi-grid-4">
      <div class="kpi-card">
        <span class="kpi-label">Year ${f.horizon_years} Net Equity</span>
        <span class="kpi-value">${fmtMoney(fin.net_equity)}</span>
        <span class="kpi-sub">Without DRIP: ${fmtMoney(fin.net_equity_no_drip)}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">DRIP Compounding Bonus</span>
        <span class="kpi-value ${signCls(dripBonus)}">${fmtMoney(dripBonus, { signed: true })}</span>
        <span class="kpi-sub">${f.drip_pct}% dividends reinvested</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Year ${f.horizon_years} Monthly Income</span>
        <span class="kpi-value pos">${fmtMoney(fin.monthly_income)}/mo</span>
        <span class="kpi-sub">${fmtMoney(fin.annual_income)}/yr projected</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Cumulative Dividends</span>
        <span class="kpi-value pos">${fmtMoney(fin.cum_dividends)}</span>
        <span class="kpi-sub">Plus ${fmtMoney(fin.cum_contributions)} added cash</span>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">${expState.forecastMode === "income" ? "Projected Monthly Passive Income" : "Projected Net Equity Growth"}</h3>
          <p class="page-subtitle">Simulation holds starting debt constant and compounds contributions + DRIP monthly</p>
        </div>
        <div class="segmented">
          <button type="button" data-fmode="value" class="${expState.forecastMode === "value" ? "active" : ""}">Portfolio Value</button>
          <button type="button" data-fmode="income" class="${expState.forecastMode === "income" ? "active" : ""}">Monthly Income</button>
        </div>
      </div>
      <div id="exp-forecast-chart" class="chart-box" data-height="270"></div>
      <div class="exp-legend" style="margin-top:8px;">
        ${expState.forecastMode === "income"
          ? `<span><i class="exp-dot" style="background:#a59ad1;"></i>Below Goal</span><span><i class="exp-dot" style="background:#34c77b;"></i>Goal Reached</span>`
          : `<span><i class="exp-dot" style="background:#5b9fe5;"></i>Starting Equity</span><span><i class="exp-dot" style="background:#8ddcdc;"></i>Contributions</span><span><i class="exp-dot" style="background:#34c77b;"></i>Compounding &amp; DRIP</span>`}
      </div>
    </div>

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
        <h3 class="card-title">Year-by-Year Schedule</h3>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>Year</th>
              <th class="num">Cum. Contribs</th>
              <th class="num">Cum. Dividends</th>
              <th class="num">Est. Yield</th>
              <th class="num">Monthly Inc</th>
              <th class="num">Annual Inc</th>
              <th class="num">Net Equity (DRIP)</th>
              <th class="num">No-DRIP</th>
            </tr>
          </thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
    </div>
  `;

  root.innerHTML = buildShell(data.accounts || [], bodyHtml);
  bindShellHandlers(root, rerender);

  const goalVal = expState.forecastMode === "income" ? Number(f.target_monthly_income || 0) : Number(f.target_portfolio_value || 0);
  renderForecastChart(root.querySelector("#exp-forecast-chart"), sim.rows, expState.forecastMode, goalVal, fmtMoney);

  const bindNum = (id, field) => {
    const el = root.querySelector(id);
    if (!el) return;
    el.onchange = () => {
      expState.forecastDraft[field] = Number(el.value || 0);
      withPreservedFocus(root, () => rerender(true));
    };
  };
  bindNum("#ef-horizon", "horizon_years");
  bindNum("#ef-contrib", "monthly_contribution");
  bindNum("#ef-drip", "drip_pct");
  bindNum("#ef-pgrowth", "price_growth_pct");
  bindNum("#ef-dgrowth", "div_growth_pct");
  bindNum("#ef-tinc", "target_monthly_income");
  bindNum("#ef-tval", "target_portfolio_value");
  root.querySelector("#ef-margin")?.addEventListener("change", (e) => {
    expState.forecastDraft.include_margin_cost = e.target.checked;
    withPreservedFocus(root, () => rerender(true));
  });

  root.querySelectorAll("[data-fmode]").forEach((btn) => {
    btn.onclick = () => {
      expState.forecastMode = btn.dataset.fmode;
      saveExpPrefs();
      rerender(true);
    };
  });

  root.querySelector("#exp-save-goals")?.addEventListener("click", async () => {
    try {
      const res = await apiFetch("/api/experimental/goals", {
        method: "PUT",
        body: expState.forecastDraft,
      });
      if (expState.cache[key]) expState.cache[key].goals = res.goals;
      showToast("Saved experimental forecast goals.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

// ---------------------------------------------------------------------------
// 3. Portfolio Rebalancer
// ---------------------------------------------------------------------------

function computeRebalancePlan(positions, draft) {
  const totalMv = positions.reduce((s, p) => s + Number(p.market_value || 0), 0);
  const mode = draft.settings.mode === "full" ? "full" : "topup";
  const cash = Math.max(0, Number(draft.settings.cash_to_deploy || 0));
  const whole = Boolean(draft.settings.whole_shares);
  const dipBoost = Boolean(draft.settings.dip_boost);

  const postTotal = mode === "topup" ? totalMv + cash : totalMv;
  const rows = positions.map((p) => {
    const tgt = Math.max(0, Number(draft.targets[p.symbol] ?? p.target_pct ?? 0));
    const curVal = Number(p.market_value || 0);
    const curPct = totalMv > 0 ? (curVal / totalMv) * 100 : 0;
    const driftPct = curPct - tgt;
    const desiredVal = postTotal * (tgt / 100);
    const rawGap = desiredVal - curVal; // >0 underweight (need to buy), <0 overweight
    return {
      ...p,
      target_pct: tgt,
      current_pct: curPct,
      drift_pct: driftPct,
      raw_gap: rawGap,
      action: "Hold",
      trade_dollars: 0,
      trade_shares: 0,
      post_pct: curPct,
    };
  });

  if (mode === "full") {
    rows.forEach((r) => {
      const px = Number(r.price || 0);
      let td = r.raw_gap;
      let ts = px > 0 ? td / px : 0;
      if (whole && px > 0) {
        ts = Math.trunc(ts);
        td = ts * px;
      }
      if (Math.abs(td) >= 1) {
        r.action = td > 0 ? "Buy" : "Sell";
        r.trade_dollars = td;
        r.trade_shares = ts;
      }
      r.post_pct = postTotal > 0 ? ((Number(r.market_value || 0) + td) / postTotal) * 100 : 0;
    });
  } else if (cash > 0) {
    // Smart top-up: direct cash strictly to underweight positions
    const eligible = rows.filter((r) => r.raw_gap > 0.5 && Number(r.price || 0) > 0);
    const weights = eligible.map((r) => r.raw_gap * (dipBoost && r.below_avg_cost ? 1.25 : 1.0));
    const wSum = weights.reduce((s, w) => s + w, 0);
    if (wSum > 0) {
      let remaining = cash;
      eligible.forEach((r, idx) => {
        const px = Number(r.price || 0);
        let alloc = (weights[idx] / wSum) * cash;
        let sh = px > 0 ? alloc / px : 0;
        if (whole && px > 0) {
          sh = Math.floor(alloc / px);
          alloc = sh * px;
        }
        remaining -= alloc;
        if (alloc >= 1) {
          r.action = "Buy";
          r.trade_dollars = alloc;
          r.trade_shares = sh;
        }
      });
      // For whole shares, spend leftover cash greedily on most underweight affordable ticker
      if (whole && remaining > 1) {
        const byGap = [...eligible].sort((a, b) => b.raw_gap - a.raw_gap);
        for (let guard = 0; guard < 100; guard++) {
          const pick = byGap.find((r) => Number(r.price || 0) > 0 && Number(r.price) <= remaining);
          if (!pick) break;
          pick.trade_dollars += Number(pick.price);
          pick.trade_shares += 1;
          pick.action = "Buy";
          remaining -= Number(pick.price);
        }
      }
    }
    const actualPost = totalMv + rows.reduce((s, r) => s + Math.max(0, r.trade_dollars), 0);
    rows.forEach((r) => {
      r.post_pct = actualPost > 0 ? ((Number(r.market_value || 0) + r.trade_dollars) / actualPost) * 100 : 0;
    });
  }

  const targetSum = rows.reduce((s, r) => s + r.target_pct, 0);
  const totalBuy = rows.reduce((s, r) => s + (r.trade_dollars > 0 ? r.trade_dollars : 0), 0);
  const totalSell = rows.reduce((s, r) => s + (r.trade_dollars < 0 ? Math.abs(r.trade_dollars) : 0), 0);
  const maxDrift = rows.reduce((m, r) => Math.max(m, Math.abs(r.drift_pct)), 0);

  return { rows, targetSum, totalBuy, totalSell, maxDrift, totalMv };
}

function copyRebalancePlan(plan, mode, cash) {
  const trades = plan.rows.filter((r) => r.action !== "Hold" && Math.abs(r.trade_dollars) >= 1);
  const lines = [
    `Yield Engine Experimental Rebalance Plan (${mode === "full" ? "Full Rebalance" : `Top-Up ${fmtMoney(cash)}`})`,
    "",
  ];
  if (!trades.length) {
    lines.push("No trades needed.");
  } else {
    trades.forEach((t) => {
      lines.push(`${t.action.toUpperCase()} ${t.symbol}: ${fmtMoney(Math.abs(t.trade_dollars))} (~${fmtQty(Math.abs(t.trade_shares))} sh @ ${fmtMoney(t.price)}) | ${t.current_pct.toFixed(1)}% -> ${t.target_pct.toFixed(1)}%`);
    });
  }
  const text = lines.join("\n");
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast("Trade plan copied to clipboard.", "success"),
      () => showToast("Unable to copy to clipboard.", "warn")
    );
  }
}

async function renderRebalancerTab(root, isCurrent, reuseData, rerender) {
  const key = `reb:${state.accountId}`;
  let data = reuseData ? expState.cache[key] : null;
  if (!data) {
    data = await apiFetch(`/api/experimental/rebalancer?account_id=${encodeURIComponent(state.accountId)}`);
    if (!isCurrent()) return;
    expState.cache[key] = data;
  }

  if (!expState.rebDraft) {
    const targets = {};
    const locked = new Set();
    (data.positions || []).forEach((p) => {
      targets[p.symbol] = Number(p.target_pct ?? p.current_pct ?? 0);
      if (p.locked) locked.add(p.symbol);
    });
    expState.rebDraft = {
      targets,
      locked,
      settings: { ...data.settings },
    };
  }

  const d = expState.rebDraft;
  const plan = computeRebalancePlan(data.positions || [], d);
  const balanced = Math.abs(plan.targetSum - 100) < 0.15;

  const shownRows = plan.rows.filter((r) => {
    if (!expState.rebSearch) return true;
    const q = expState.rebSearch.toLowerCase();
    return r.symbol.toLowerCase().includes(q) || (r.name || "").toLowerCase().includes(q) || (r.sleeve || "").toLowerCase().includes(q);
  });

  const trHtml = shownRows
    .map((r) => {
      const isLocked = d.locked.has(r.symbol);
      const actBadge =
        r.action === "Buy"
          ? `<span class="badge badge-green">Buy</span>`
          : r.action === "Sell"
          ? `<span class="badge badge-red">Sell</span>`
          : `<span class="badge badge-gray">Hold</span>`;
      const driftCls = Math.abs(r.drift_pct) < 0.25 ? "muted" : r.drift_pct > 0 ? "warn-text" : "";
      return `
        <tr>
          <td>
            <div class="ticker-cell">
              <div style="display:flex; align-items:center; gap:6px;">
                <strong>${escapeHtml(r.symbol)}</strong>
                ${r.below_avg_cost ? `<span class="badge badge-blue" style="font-size:10px; padding:1px 5px;" title="Trading below avg cost">Dip</span>` : ""}
              </div>
              <span class="ticker-sub">${escapeHtml(r.sleeve)}</span>
            </div>
          </td>
          <td class="num">${fmtMoney(r.market_value)}</td>
          <td class="num">${r.current_pct.toFixed(2)}%</td>
          <td class="num">
            <div class="exp-tgt-cell">
              <button type="button" class="exp-lock-btn ${isLocked ? "is-locked" : ""}" data-reb-lock="${escapeHtml(r.symbol)}" title="${isLocked ? "Unlock target weight" : "Lock target weight when normalizing"}">${isLocked ? "🔒" : "○"}</button>
              <input type="number" class="exp-tgt-inp" step="0.5" min="0" max="100" data-reb-tgt="${escapeHtml(r.symbol)}" value="${r.target_pct.toFixed(2)}" />
              <span class="muted" style="font-size:11px;">%</span>
            </div>
          </td>
          <td class="num ${driftCls}">${fmtPct(r.drift_pct, { signed: true })}</td>
          <td>${actBadge}</td>
          <td class="num ${r.trade_dollars > 0 ? "pos" : r.trade_dollars < 0 ? "neg" : "muted"}">
            ${Math.abs(r.trade_dollars) >= 1 ? `<strong>${fmtMoney(r.trade_dollars, { signed: true })}</strong>` : "—"}
          </td>
          <td class="num muted">${Math.abs(r.trade_shares) >= 0.001 ? `${fmtQty(Math.abs(r.trade_shares))} sh` : "—"}</td>
          <td class="num muted">${r.post_pct.toFixed(1)}%</td>
        </tr>
      `;
    })
    .join("");

  const bodyHtml = `
    <div class="filter-bar">
      <div class="filter-group">
        <div class="segmented">
          <button type="button" data-reb-mode="topup" class="${d.settings.mode === "topup" ? "active" : ""}">Top-Up Only</button>
          <button type="button" data-reb-mode="full" class="${d.settings.mode === "full" ? "active" : ""}">Full Rebalance</button>
        </div>
        ${d.settings.mode === "topup" ? `
          <label class="filter-field">
            Cash to Deploy:
            <input type="number" id="reb-cash" min="0" step="100" value="${d.settings.cash_to_deploy}" style="width:110px;" />
          </label>` : ""}
        <label class="filter-field" style="cursor:pointer;">
          <input type="checkbox" class="lg-switch" id="reb-whole" ${d.settings.whole_shares ? "checked" : ""} />
          <span>Whole shares</span>
        </label>
        ${d.settings.mode === "topup" ? `
          <label class="filter-field" style="cursor:pointer;" title="Gives 1.25x priority weight to underweight holdings trading below average cost">
            <input type="checkbox" class="lg-switch" id="reb-dip" ${d.settings.dip_boost ? "checked" : ""} />
            <span>Dip boost (1.25×)</span>
          </label>` : ""}
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn btn-sm" id="reb-match-cur">Match Current</button>
        <button type="button" class="btn btn-sm" id="reb-equal">Equal Weight</button>
        <button type="button" class="btn btn-sm" id="reb-normalize">Normalize 100%</button>
        <button type="button" class="btn btn-sm" id="reb-copy">Copy Plan</button>
        ${!isReadOnlyUser() ? `<button type="button" class="btn btn-primary btn-sm" id="reb-save">Save Targets</button>` : ""}
      </div>
    </div>

    <div class="kpi-grid-4">
      <div class="kpi-card">
        <span class="kpi-label">Target Weight Sum</span>
        <span class="kpi-value ${balanced ? "pos" : "warn-text"}">${plan.targetSum.toFixed(1)}%</span>
        <span class="kpi-sub">${balanced ? "Balanced at 100%" : "Click Normalize 100%"}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Max Single Drift</span>
        <span class="kpi-value ${plan.maxDrift > 3 ? "warn-text" : "pos"}">${plan.maxDrift.toFixed(2)}%</span>
        <span class="kpi-sub">Largest gap vs. target</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Planned Buys</span>
        <span class="kpi-value pos">${fmtMoney(plan.totalBuy)}</span>
        <span class="kpi-sub">${plan.rows.filter((r) => r.action === "Buy").length} order(s)</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Planned Sells</span>
        <span class="kpi-value ${plan.totalSell > 0 ? "neg" : "muted"}">${fmtMoney(plan.totalSell)}</span>
        <span class="kpi-sub">${d.settings.mode === "topup" ? "Top-up mode (no sells)" : `${plan.rows.filter((r) => r.action === "Sell").length} trim(s)`}</span>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Allocation Drift (Current vs. Target)</h3>
          <p class="page-subtitle">Underweight positions are prioritized for incoming cash</p>
        </div>
      </div>
      <div id="exp-drift-chart" class="chart-box" data-height="220"></div>
    </div>

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
        <h3 class="card-title">Target Weights &amp; Suggested Orders</h3>
        <input type="text" id="reb-search" placeholder="Filter ticker or sleeve…" value="${escapeHtml(expState.rebSearch)}" style="width:190px;" />
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>Holding</th>
              <th class="num">Value</th>
              <th class="num">Actual %</th>
              <th class="num">Target %</th>
              <th class="num">Drift</th>
              <th>Action</th>
              <th class="num">Trade $</th>
              <th class="num">Est. Shares</th>
              <th class="num">Post %</th>
            </tr>
          </thead>
          <tbody>${trHtml || `<tr><td colspan="9" class="empty-state">No positions match your search.</td></tr>`}</tbody>
        </table>
      </div>
    </div>
  `;

  root.innerHTML = buildShell(data.accounts || [], bodyHtml);
  bindShellHandlers(root, rerender);
  renderDriftBarChart(root.querySelector("#exp-drift-chart"), plan.rows, fmtPct);

  root.querySelectorAll("[data-reb-mode]").forEach((btn) => {
    btn.onclick = () => {
      d.settings.mode = btn.dataset.rebMode;
      rerender(true);
    };
  });
  root.querySelector("#reb-cash")?.addEventListener("change", (e) => {
    d.settings.cash_to_deploy = Math.max(0, Number(e.target.value || 0));
    rerender(true);
  });
  root.querySelector("#reb-whole")?.addEventListener("change", (e) => {
    d.settings.whole_shares = e.target.checked;
    rerender(true);
  });
  root.querySelector("#reb-dip")?.addEventListener("change", (e) => {
    d.settings.dip_boost = e.target.checked;
    rerender(true);
  });
  root.querySelector("#reb-search")?.addEventListener("input", (e) => {
    expState.rebSearch = e.target.value;
    withPreservedFocus(root, () => rerender(true));
  });
  root.querySelectorAll("[data-reb-tgt]").forEach((inp) => {
    inp.onchange = () => {
      const sym = inp.dataset.rebTgt;
      d.targets[sym] = Math.max(0, Math.min(100, Number(inp.value || 0)));
      withPreservedFocus(root, () => rerender(true));
    };
  });
  root.querySelectorAll("[data-reb-lock]").forEach((btn) => {
    btn.onclick = () => {
      const sym = btn.dataset.rebLock;
      if (d.locked.has(sym)) d.locked.delete(sym);
      else d.locked.add(sym);
      rerender(true);
    };
  });
  root.querySelector("#reb-match-cur")?.addEventListener("click", () => {
    (data.positions || []).forEach((p) => {
      d.targets[p.symbol] = Number(p.current_pct || 0);
    });
    rerender(true);
  });
  root.querySelector("#reb-equal")?.addEventListener("click", () => {
    const pos = data.positions || [];
    if (!pos.length) return;
    const eq = Math.round((100 / pos.length) * 100) / 100;
    pos.forEach((p) => {
      if (!d.locked.has(p.symbol)) d.targets[p.symbol] = eq;
    });
    rerender(true);
  });
  root.querySelector("#reb-normalize")?.addEventListener("click", () => {
    const pos = data.positions || [];
    const lockedSum = pos.filter((p) => d.locked.has(p.symbol)).reduce((s, p) => s + Number(d.targets[p.symbol] || 0), 0);
    const unlocked = pos.filter((p) => !d.locked.has(p.symbol));
    const rem = Math.max(0, 100 - lockedSum);
    const uSum = unlocked.reduce((s, p) => s + Number(d.targets[p.symbol] || 0), 0);
    if (unlocked.length) {
      unlocked.forEach((p) => {
        d.targets[p.symbol] = uSum > 0 ? Math.round(((Number(d.targets[p.symbol] || 0) / uSum) * rem) * 100) / 100 : Math.round((rem / unlocked.length) * 100) / 100;
      });
    }
    showToast("Targets normalized to 100%.", "info");
    rerender(true);
  });
  root.querySelector("#reb-copy")?.addEventListener("click", () => {
    copyRebalancePlan(plan, d.settings.mode, d.settings.cash_to_deploy);
  });
  root.querySelector("#reb-save")?.addEventListener("click", async () => {
    try {
      await apiFetch("/api/experimental/rebalancer", {
        method: "PUT",
        body: {
          targets: d.targets,
          locked: Array.from(d.locked),
          settings: d.settings,
        },
      });
      showToast("Saved experimental rebalance targets.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

// ---------------------------------------------------------------------------
// 4. Diversification, Expense Ratio & ETF X-Ray / Overlap
// ---------------------------------------------------------------------------

function computePairOverlap(etfA, etfB) {
  if (!etfA || !etfB || etfA.symbol === etfB.symbol) {
    return { pct: 100, shared: [], sameFamily: true };
  }
  const ma = etfA.holdings_map || {};
  const mb = etfB.holdings_map || {};
  const keysA = Object.keys(ma);
  const keysB = Object.keys(mb);
  const sharedKeys = keysA.filter((k) => mb[k] !== undefined);
  const sameFamily = etfA.index_family === etfB.index_family && etfA.index_family !== "OTHER_ETF";
  if (!sharedKeys.length) {
    return { pct: sameFamily ? 92 : 0, shared: [], sameFamily };
  }
  const raw = sharedKeys.reduce((s, k) => s + Math.min(Number(ma[k]), Number(mb[k])), 0);
  const dA = keysA.reduce((s, k) => s + Number(ma[k]), 0);
  const dB = keysB.reduce((s, k) => s + Number(mb[k]), 0);
  const denom = Math.min(dA, dB) || 100;
  let pct = Math.min(100, (raw / denom) * 100);
  if (sameFamily) pct = Math.max(pct, 92);
  const shared = sharedKeys
    .map((sym) => ({ sym, wa: Number(ma[sym]), wb: Number(mb[sym]), minW: Math.min(Number(ma[sym]), Number(mb[sym])) }))
    .sort((x, y) => y.minW - x.minW);
  return { pct: Math.round(pct * 10) / 10, shared, sameFamily };
}

async function renderDiversificationTab(root, isCurrent, reuseData, rerender) {
  const key = `div:${state.accountId}`;
  let data = reuseData ? expState.cache[key] : null;
  if (!data) {
    data = await apiFetch(`/api/experimental/diversification?account_id=${encodeURIComponent(state.accountId)}`);
    if (!isCurrent()) return;
    expState.cache[key] = data;
  }

  const conc = data.concentration || {};
  const er = data.expense_summary || {};
  const groupItems =
    expState.divBreakTab === "sector"
      ? data.sectors || []
      : expState.divBreakTab === "region"
      ? data.regions || []
      : data.asset_classes || [];

  const etfs = data.etf_items || [];
  if (!expState.overlapA && etfs.length >= 1) expState.overlapA = etfs[0].symbol;
  if (!expState.overlapB && etfs.length >= 2) expState.overlapB = etfs[1].symbol;
  const objA = etfs.find((e) => e.symbol === expState.overlapA);
  const objB = etfs.find((e) => e.symbol === expState.overlapB);
  const pairRes = objA && objB ? computePairOverlap(objA, objB) : null;

  const breakdownList = groupItems
    .map(
      (it) => `
      <div class="exp-bar-row">
        <div class="exp-bar-meta">
          <span><i class="exp-dot" style="background:${it.color};"></i><strong>${escapeHtml(it.name)}</strong> <span class="muted">(${it.count})</span></span>
          <span class="num"><strong>${it.pct.toFixed(1)}%</strong> <span class="muted">${fmtMoney(it.value)}</span></span>
        </div>
        <div class="exp-progress-track"><span style="width:${Math.min(100, it.pct).toFixed(1)}%; background:${it.color};"></span></div>
      </div>
    `
    )
    .join("");

  const ltRows = (data.lookthrough_holdings || [])
    .slice(0, 15)
    .map((r) => {
      const srcTxt = (r.sources || [])
        .slice(0, 4)
        .map((s) => `${s.etf} (${s.contrib_pct.toFixed(1)}%)`)
        .join(", ");
      return `
        <tr>
          <td><strong>${escapeHtml(r.symbol)}</strong></td>
          <td class="num">${r.direct_value > 0 ? `${fmtMoney(r.direct_value)} <span class="muted">(${r.direct_pct.toFixed(1)}%)</span>` : "—"}</td>
          <td class="num">${r.indirect_value > 0 ? `${fmtMoney(r.indirect_value)} <span class="muted">(${r.indirect_pct.toFixed(1)}%)</span>` : "—"}</td>
          <td class="num"><strong>${fmtMoney(r.total_value)}</strong></td>
          <td class="num"><strong>${r.total_pct.toFixed(2)}%</strong></td>
          <td class="muted" style="font-size:12px; white-space:normal;">${escapeHtml(srcTxt || "Direct holding only")}</td>
        </tr>
      `;
    })
    .join("");

  const pairRows = (data.etf_overlap_pairs || [])
    .slice(0, 10)
    .map(
      (p) => `
      <tr class="clickable" data-pick-pair="${escapeHtml(p.etf_a)}|${escapeHtml(p.etf_b)}">
        <td><strong>${escapeHtml(p.etf_a)}</strong> × <strong>${escapeHtml(p.etf_b)}</strong> ${p.same_family ? `<span class="badge badge-amber" style="font-size:10px;">Same Index</span>` : ""}</td>
        <td class="num"><strong class="${p.overlap_pct >= 70 ? "warn-text" : ""}">${p.overlap_pct.toFixed(1)}%</strong></td>
        <td class="num muted">${p.shared_count}</td>
        <td class="muted" style="font-size:12px;">${escapeHtml((p.shared_symbols || []).join(", "))}</td>
        <td class="num">${fmtMoney(p.combined_value)}</td>
      </tr>
    `
    )
    .join("");

  const feeRows = (er.holdings || [])
    .filter((h) => (h.expense_ratio || 0) > 0)
    .slice(0, 14)
    .map(
      (h) => `
      <tr>
        <td><strong>${escapeHtml(h.symbol)}</strong> <span class="muted" style="font-size:12px;">${escapeHtml(h.asset_class)}</span></td>
        <td class="num">${fmtMoney(h.market_value)}</td>
        <td class="num">${Number(h.expense_ratio || 0).toFixed(2)}%</td>
        <td class="num warn-text"><strong>${fmtMoney(h.annual_fee)}/yr</strong></td>
      </tr>
    `
    )
    .join("");

  const etfOpts = (sel) =>
    etfs.map((e) => `<option value="${escapeHtml(e.symbol)}" ${e.symbol === sel ? "selected" : ""}>${escapeHtml(e.symbol)} (${Number(e.weight_pct || 0).toFixed(1)}%)</option>`).join("");

  const bodyHtml = `
    <div class="kpi-grid-4">
      <div class="kpi-card">
        <span class="kpi-label">Weighted Expense Ratio</span>
        <span class="kpi-value">${Number(er.weighted_er_pct || 0).toFixed(2)}%</span>
        <span class="kpi-sub">Est. ${fmtMoney(er.est_annual_fees)}/yr (${fmtMoney(er.est_monthly_fees)}/mo)</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Top 5 Concentration</span>
        <span class="kpi-value">${Number(conc.top5_pct || 0).toFixed(1)}%</span>
        <span class="kpi-sub">Top 1: ${Number(conc.top1_pct || 0).toFixed(1)}% · Top 10: ${Number(conc.top10_pct || 0).toFixed(1)}%</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Effective Positions</span>
        <span class="kpi-value">${Number(conc.effective_positions || 0).toFixed(1)}</span>
        <span class="kpi-sub">HHI: ${Math.round(conc.hhi || 0)} (lower = more diverse)</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">ETF Overlap Pairs</span>
        <span class="kpi-value">${(data.etf_overlap_pairs || []).filter((x) => x.overlap_pct >= 50).length}</span>
        <span class="kpi-sub">Pairs with &ge; 50% est. overlap</span>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Portfolio Diversification</h3>
          <p class="page-subtitle">Curated breakdown across held funds and stocks</p>
        </div>
        <div class="segmented">
          <button type="button" data-divb="asset_class" class="${expState.divBreakTab === "asset_class" ? "active" : ""}">Asset Class</button>
          <button type="button" data-divb="sector" class="${expState.divBreakTab === "sector" ? "active" : ""}">Sector</button>
          <button type="button" data-divb="region" class="${expState.divBreakTab === "region" ? "active" : ""}">Region</button>
        </div>
      </div>
      <div class="exp-donut-layout">
        <div id="exp-donut-chart" class="chart-box" data-height="230"></div>
        <div class="exp-bar-list">${breakdownList}</div>
      </div>
      <div class="breakdown-note" style="margin-top:10px;">${escapeHtml(data.note || "")}</div>
    </div>

    <div class="dash-split">
      <div class="card" style="padding:0; overflow:hidden;">
        <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
          <div>
            <h3 class="card-title">ETF Pair Overlap Finder</h3>
            <p class="page-subtitle">Compare two held ETFs or click a top pair below</p>
          </div>
        </div>
        <div style="padding:14px 16px;">
          ${etfs.length >= 2 ? `
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:12px;">
              <select id="exp-ov-a">${etfOpts(expState.overlapA)}</select>
              <span class="muted">vs.</span>
              <select id="exp-ov-b">${etfOpts(expState.overlapB)}</select>
              ${pairRes ? `<span class="badge ${pairRes.pct >= 70 ? "badge-amber" : pairRes.pct >= 30 ? "badge-blue" : "badge-green"}">Est. ${pairRes.pct.toFixed(1)}% Overlap</span>` : ""}
            </div>
            ${pairRes && pairRes.shared.length ? `
              <div class="exp-chip-row">
                ${pairRes.shared.slice(0, 10).map((s) => `<span class="badge badge-gray">${escapeHtml(s.sym)} (${s.wa.toFixed(1)}% / ${s.wb.toFixed(1)}%)</span>`).join("")}
              </div>` : `<div class="muted" style="font-size:12.5px;">No tracked constituent overlap between selected pair.</div>`}
          ` : `<div class="muted" style="font-size:13px;">Hold at least 2 ETFs to compare overlap.</div>`}
        </div>
        ${pairRows ? `
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>ETF Pair</th><th class="num">Overlap</th><th class="num">Shared</th><th>Top Shared</th><th class="num">Combined</th></tr></thead>
              <tbody>${pairRows}</tbody>
            </table>
          </div>` : ""}
      </div>

      <div class="card" style="padding:0; overflow:hidden;">
        <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
          <div>
            <h3 class="card-title">Annual Fund Fee Drag</h3>
            <p class="page-subtitle">Estimated expense ratio cost across held ETFs</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead><tr><th>Fund</th><th class="num">Value</th><th class="num">ER %</th><th class="num">Est. Fee/yr</th></tr></thead>
            <tbody>${feeRows || `<tr><td colspan="4" class="empty-state">No fee-bearing ETFs found.</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
        <div>
          <h3 class="card-title">ETF Look-Through (X-Ray Top Underlying Exposure)</h3>
          <p class="page-subtitle">Direct individual stock holdings combined with approximate indirect exposure inside ETFs</p>
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>Underlying</th>
              <th class="num">Direct</th>
              <th class="num">Via ETFs</th>
              <th class="num">Total Exposure</th>
              <th class="num">% Portfolio</th>
              <th>ETF Sources</th>
            </tr>
          </thead>
          <tbody>${ltRows || `<tr><td colspan="6" class="empty-state">No look-through exposure data available.</td></tr>`}</tbody>
        </table>
      </div>
    </div>
  `;

  root.innerHTML = buildShell(data.accounts || [], bodyHtml);
  bindShellHandlers(root, rerender);
  renderDonutBreakdownChart(root.querySelector("#exp-donut-chart"), groupItems, fmtMoney);

  root.querySelectorAll("[data-divb]").forEach((btn) => {
    btn.onclick = () => {
      expState.divBreakTab = btn.dataset.divb;
      saveExpPrefs();
      rerender(true);
    };
  });
  root.querySelector("#exp-ov-a")?.addEventListener("change", (e) => {
    expState.overlapA = e.target.value;
    rerender(true);
  });
  root.querySelector("#exp-ov-b")?.addEventListener("change", (e) => {
    expState.overlapB = e.target.value;
    rerender(true);
  });
  root.querySelectorAll("[data-pick-pair]").forEach((tr) => {
    tr.onclick = () => {
      const [a, b] = tr.dataset.pickPair.split("|");
      expState.overlapA = a;
      expState.overlapB = b;
      rerender(true);
    };
  });
}

// ---------------------------------------------------------------------------
// 5. Dividend Growth & Quality (YoY + Health Score)
// ---------------------------------------------------------------------------

async function renderDivQualityTab(root, isCurrent, reuseData, rerender) {
  const key = `dq:${state.accountId}`;
  let data = reuseData ? expState.cache[key] : null;
  if (!data) {
    data = await apiFetch(`/api/experimental/dividend-quality?account_id=${encodeURIComponent(state.accountId)}`);
    if (!isCurrent()) return;
    expState.cache[key] = data;
  }

  const s = data.summary || {};
  const yoy = data.yoy || {};
  const years = yoy.years || [];
  const yearColors = ["#5b6b82", "#a59ad1", "#8ddcdc", "#34c77b"];

  const sorted = [...(data.holdings || [])].sort((a, b) => {
    const dir = expState.dqSortDir === "asc" ? 1 : -1;
    const va = a[expState.dqSortCol];
    const vb = b[expState.dqSortCol];
    if (typeof va === "string" || typeof vb === "string") {
      return dir * String(va || "").localeCompare(String(vb || ""));
    }
    return dir * ((Number(va ?? -1e15)) - (Number(vb ?? -1e15)));
  });

  const thSort = (col, label, isNum = true) => {
    const arrow = expState.dqSortCol === col ? (expState.dqSortDir === "asc" ? " ↑" : " ↓") : " ⇅";
    return `<th class="sortable ${isNum ? "num" : ""}" data-dq-sort="${col}">${label}${arrow}</th>`;
  };

  const rowsHtml = sorted
    .map((h) => {
      const bandCls = h.health_band === "Strong" ? "badge-green" : h.health_band === "Fair" ? "badge-amber" : "badge-red";
      const trendCls = h.trend_label === "Growing" ? "badge-green" : h.trend_label === "Declining" ? "badge-red" : h.trend_label === "Stable" ? "badge-blue" : "badge-gray";
      const bd = h.score_breakdown || {};
      const tipAttr = `TR ${bd.total_return ?? 0}/35 · NAV ${bd.nav_retention ?? 0}/20 · DPS Trend ${bd.dps_trend ?? 0}/25 · Consistency ${bd.consistency ?? 0}/20`;
      return `
        <tr>
          <td>
            <div class="ticker-cell">
              <strong>${escapeHtml(h.symbol)}</strong>
              <span class="ticker-sub">${escapeHtml(h.cadence)} · ${escapeHtml(h.sleeve)}</span>
            </div>
          </td>
          <td class="num">${fmtMoney(h.market_value)}</td>
          <td class="num">${h.forward_yield !== null ? fmtPct(h.forward_yield) : "—"}</td>
          <td class="num ${signCls(h.total_return_pct)}">${h.total_return_pct !== null ? fmtPct(h.total_return_pct, { signed: true }) : "—"}</td>
          <td class="num">${h.payments_12m}/${h.expected_12m} <span class="muted">(${Math.round(h.consistency_pct || 0)}%)</span></td>
          <td>
            <span class="badge ${trendCls}">${escapeHtml(h.trend_label)}</span>
            ${h.dps_trend_pct !== null ? `<span class="muted num" style="margin-left:5px; font-size:12px;">${h.dps_trend_pct > 0 ? "+" : ""}${h.dps_trend_pct.toFixed(1)}%</span>` : ""}
          </td>
          <td class="num muted">${h.dps_cv_pct !== null ? `${h.dps_cv_pct.toFixed(1)}%` : "—"}</td>
          <td class="num" title="${escapeHtml(tipAttr)}">
            <div style="display:flex; align-items:center; justify-content:flex-end; gap:7px;">
              <div class="exp-score-bar"><span style="width:${h.health_score}%; background:${h.health_band === "Strong" ? "var(--green)" : h.health_band === "Fair" ? "var(--amber)" : "var(--red)"};"></span></div>
              <strong>${h.health_score.toFixed(0)}</strong>
              <span class="badge ${bandCls}" style="font-size:10px; padding:1px 6px;">${escapeHtml(h.health_band)}</span>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  const annualChips = years
    .map((yr, idx) => {
      const col = yearColors[yearColors.length - years.length + idx] || "#8ddcdc";
      return `<span><i class="exp-dot" style="background:${col};"></i>${yr}: <strong>${fmtMoney(yoy.annual_totals?.[String(yr)] || 0)}</strong></span>`;
    })
    .join("");

  const bodyHtml = `
    <div class="kpi-grid-4">
      <div class="kpi-card">
        <span class="kpi-label">Weighted Health Score</span>
        <span class="kpi-value ${s.weighted_health_score >= 75 ? "pos" : s.weighted_health_score >= 55 ? "warn-text" : "neg"}">${s.weighted_health_score !== null ? `${s.weighted_health_score.toFixed(0)}/100` : "—"}</span>
        <span class="kpi-sub">Value-weighted across ${s.tracked_count || 0} payers</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Growing Payouts</span>
        <span class="kpi-value pos">${s.growing_count || 0}</span>
        <span class="kpi-sub">Recent 3 payouts &gt; prior 3 by +2%</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Stable Payouts</span>
        <span class="kpi-value">${s.stable_count || 0}</span>
        <span class="kpi-sub">Within ±2% payout band</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Declining Payouts</span>
        <span class="kpi-value ${(s.declining_count || 0) > 0 ? "warn-text" : "muted"}">${s.declining_count || 0}</span>
        <span class="kpi-sub">Recent 3 payouts &lt; prior 3 by -2%</span>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Year-over-Year Monthly Dividends</h3>
          <p class="page-subtitle">Compare each calendar month across years side-by-side</p>
        </div>
        <div class="exp-legend">${annualChips}</div>
      </div>
      <div id="exp-yoy-chart" class="chart-box" data-height="250"></div>
    </div>

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
        <div>
          <h3 class="card-title">Distribution Stability &amp; Health Score</h3>
          <p class="page-subtitle">Hover any Health Score to see its exact sub-score breakdown (experimental proxy — not investment advice)</p>
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              ${thSort("symbol", "Holding", false)}
              ${thSort("market_value", "Value")}
              ${thSort("forward_yield", "Fwd Yield")}
              ${thSort("total_return_pct", "Total Ret")}
              ${thSort("consistency_pct", "12M Pays")}
              ${thSort("dps_trend_pct", "DPS Trend", false)}
              ${thSort("dps_cv_pct", "Payout CV")}
              ${thSort("health_score", "Health Score")}
            </tr>
          </thead>
          <tbody>${rowsHtml || `<tr><td colspan="8" class="empty-state">No dividend-paying holdings detected.</td></tr>`}</tbody>
        </table>
      </div>
      <div class="breakdown-note" style="padding:10px 16px; border-top:1px solid var(--border);">
        ${escapeHtml(data.note || "")}
      </div>
    </div>
  `;

  root.innerHTML = buildShell(data.accounts || [], bodyHtml);
  bindShellHandlers(root, rerender);
  renderYoYGroupedBarChart(root.querySelector("#exp-yoy-chart"), yoy, fmtMoney);

  root.querySelectorAll("[data-dq-sort]").forEach((th) => {
    th.onclick = () => {
      const col = th.dataset.dqSort;
      if (expState.dqSortCol === col) {
        expState.dqSortDir = expState.dqSortDir === "asc" ? "desc" : "asc";
      } else {
        expState.dqSortCol = col;
        expState.dqSortDir = col === "symbol" ? "asc" : "desc";
      }
      saveExpPrefs();
      rerender(true);
    };
  });
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export async function renderExperimentalView(root, { subTab = "performance", reuseData = false } = {}) {
  expState.subTab = VIEW_META[subTab] ? subTab : "performance";
  const { isCurrent } = beginViewRender(state.tab);
  const rerender = (useCache = false) =>
    withPreservedFocus(root, () =>
      renderExperimentalView(root, { subTab: expState.subTab, reuseData: useCache })
    );

  if (expState.subTab === "forecast") {
    await renderForecastTab(root, isCurrent, reuseData, rerender);
  } else if (expState.subTab === "rebalancer") {
    await renderRebalancerTab(root, isCurrent, reuseData, rerender);
  } else if (expState.subTab === "diversification") {
    await renderDiversificationTab(root, isCurrent, reuseData, rerender);
  } else if (expState.subTab === "divquality") {
    await renderDivQualityTab(root, isCurrent, reuseData, rerender);
  } else {
    await renderPerformanceTab(root, isCurrent, reuseData, rerender);
  }
}

export async function renderExperimental(root, opts = {}) {
  return renderExperimentalView(root, { subTab: expState.subTab, ...opts });
}
