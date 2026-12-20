import {
  apiFetch,
  beginViewRender,
  cadenceBadgeClass,
  escapeHtml,
  fmtDateShort,
  fmtMoney,
  fmtPct,
  showToast,
  state,
  switchTab,
  taxTagBadgeClass,
  todayEasternIso,
  withPreservedFocus,
} from "../app.js";
import { hideTooltip, renderMonthlyBarChart, showTooltip } from "../charts.js";
import { IconCalendarBlank, IconInfo } from "../icons.js";

let divState = {
  subTab: "overview", // overview | calendar
  calFilter: "all", // all | received | scheduled
  sortCol: "ttm",
  sortDir: "desc",
  expanded: new Set(),
  openTips: new Set(),
  calMonth: "",
};

let lastFetch = { key: "", data: null };
let taxSaveTimer = null;

const DIV_TOOLTIPS = {
  current_month: "Tracks confirmed dividend payouts received so far vs. remaining projected payouts scheduled for the month. The emerald bar fills from left to right as payouts post to your brokerage activity.",
  ttm: "Sum of all dividend income (cash and reinvested/DRIP) in the last 12 calendar months. Current month may be estimated.",
  monthly_avg: "Trailing 12-month income divided by 12. Includes months with $0 in the average.",
  symbols: "Unique symbols that paid dividends. DRIP reinvestment purchases are excluded.",
  all_time: "Total dividend income (cash and reinvested/DRIP) since account connection.",
  est_annual: "Estimated annual dividend income based on declared dividends per share (when available) or historical payment patterns. Does not account for dividend cuts or suspensions.",
  est_monthly: "Projected annual income divided by 12. Actual monthly amounts will vary due to quarterly and irregular schedules.",
  yoc: "Projected annual dividend income divided by total cost basis across holdings with cost basis.",
  fwd_yield: "Projected annual dividend income divided by current market value. Uses near-live prices when available, otherwise end-of-day prices.",
  tax_4952: "Estimates after-tax dividend carry by tax character (ROC/1256, Qualified, Ordinary, T-Bill) and tracks IRS Form 4952 margin interest deductibility against ordinary investment income, including MDIV payment-in-lieu distributions.",
};

function buildMonthSummaryModel(data, monthKey) {
  const cm = data.current_month || {};
  const curMonthKey = cm.month || (data.as_of || "").slice(0, 7) || todayEasternIso().slice(0, 7);
  if (monthKey === curMonthKey && cm.month) {
    return {
      month: cm.month,
      label: cm.label,
      shortLabel: cm.short_label,
      received: Number(cm.received || 0),
      cashReceived: Number(cm.cash_received || 0),
      dripReceived: Number(cm.drip_received || 0),
      projected: Number(cm.projected || 0),
      total: Number(cm.total || 0),
      receivedCount: Number(cm.received_count || 0),
      projectedCount: Number(cm.projected_count || 0),
      pctReceived: Number(cm.pct_received || 0),
      dayOfMonth: Number(cm.day_of_month || 1),
      daysInMonth: Number(cm.days_in_month || 30),
      monthElapsedPct: Number(cm.month_elapsed_pct || 0),
      nextPayout: cm.next_payout || null,
      isCurrent: true,
      isPast: false,
      curMonthKey,
      curShortLabel: cm.short_label || curMonthKey,
    };
  }

  const [y, m] = monthKey.split("-").map(Number);
  const monthDate = new Date(y, (m || 1) - 1, 1);
  const label = monthDate.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const shortLabel = monthDate.toLocaleDateString("en-US", { month: "short", year: "numeric" });
  let received = 0;
  let cashReceived = 0;
  let dripReceived = 0;
  let projected = 0;
  let receivedCount = 0;
  let projectedCount = 0;
  const projEvs = [];

  for (const ev of data.calendar_events || []) {
    if (!ev.date.startsWith(monthKey)) continue;
    const amt = Number(ev.amount || 0);
    if (ev.is_projected) {
      projected += amt;
      projectedCount += 1;
      projEvs.push(ev);
    } else {
      received += amt;
      receivedCount += 1;
      if (ev.drip_received) dripReceived += amt;
      else cashReceived += amt;
    }
  }

  received = Math.round(received * 100) / 100;
  cashReceived = Math.round(cashReceived * 100) / 100;
  dripReceived = Math.round(dripReceived * 100) / 100;
  projected = Math.round(projected * 100) / 100;
  const total = Math.round((received + projected) * 100) / 100;
  const pctReceived = total > 0 ? Math.round(Math.min(100, Math.max(0, (received / total) * 100)) * 10) / 10 : 0;
  projEvs.sort((a, b) => a.date.localeCompare(b.date) || Number(b.amount || 0) - Number(a.amount || 0));
  const nextEv = projEvs[0] || null;

  return {
    month: monthKey,
    label,
    shortLabel,
    received,
    cashReceived,
    dripReceived,
    projected,
    total,
    receivedCount,
    projectedCount,
    pctReceived,
    dayOfMonth: null,
    daysInMonth: new Date(y, m || 1, 0).getDate(),
    monthElapsedPct: null,
    nextPayout: nextEv ? { symbol: nextEv.symbol, date: nextEv.date, amount: nextEv.amount } : null,
    isCurrent: false,
    isPast: monthKey < curMonthKey,
    curMonthKey,
    curShortLabel: cm.short_label || curMonthKey,
  };
}

function renderMonthlyProgressCard(data, monthModel, { isCalendarView = false } = {}) {
  const m = monthModel;
  const estMonthly = Number(data.projections?.est_monthly_income || 0);
  const pctRec = m.total > 0 ? Math.min(100, Math.max(0, (m.received / m.total) * 100)) : 0;
  const pctProj = m.total > 0 ? Math.max(0, 100 - pctRec) : 0;

  const periodTag = m.isCurrent
    ? `Current Month — Day ${m.dayOfMonth} of ${m.daysInMonth}`
    : m.isPast
    ? "Past Month"
    : "Upcoming Month";
  const pctBadgeCls = m.received > 0 ? "badge-green" : m.total > 0 ? "badge-purple" : "badge-gray";
  const tipOpen = divState.openTips.has("current_month");

  let recCaption = `${m.receivedCount} confirmed payout${m.receivedCount === 1 ? "" : "s"}`;
  if (m.cashReceived > 0 && m.dripReceived > 0) {
    recCaption += ` (Cash ${fmtMoney(m.cashReceived)}, DRIP ${fmtMoney(m.dripReceived)})`;
  } else if (m.dripReceived > 0) {
    recCaption += " (DRIP)";
  }

  const projCaption = m.projectedCount > 0
    ? `${m.projectedCount} scheduled payout${m.projectedCount === 1 ? "" : "s"}`
    : "Not yet received";

  const totalCaption = estMonthly > 0
    ? `vs ${fmtMoney(estMonthly)}/mo run-rate`
    : "Confirmed + remaining projected";

  const footLeft = m.nextPayout
    ? `Next scheduled: <strong>${escapeHtml(m.nextPayout.symbol)}</strong> (${fmtMoney(m.nextPayout.amount)} on ${fmtDateShort(m.nextPayout.date)})`
    : m.total > 0 && m.projected === 0
    ? `All expected payouts for ${escapeHtml(m.label)} have been received.`
    : `No confirmed or scheduled payouts for ${escapeHtml(m.label)}.`;

  const footAction = isCalendarView
    ? (m.isCurrent
        ? `<button type="button" class="btn btn-sm" id="dm-goto-ov">View Overview</button>`
        : `<button type="button" class="btn btn-sm" id="dm-goto-cur">Jump to ${escapeHtml(m.curShortLabel)}</button>`)
    : `<button type="button" class="btn btn-sm" id="dm-goto-cal">View Calendar</button>`;

  return `
    <section class="card summary-card div-month-card">
      <div class="summary-card-head">
        <div class="card-title-row">
          <h2 class="card-title">${escapeHtml(m.label)} Income</h2>
          <button type="button" class="info-btn ${tipOpen ? "active" : ""}" data-tip="current_month" title="${escapeHtml(DIV_TOOLTIPS.current_month)}" aria-label="Toggle monthly income explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="badge badge-gray summary-status-badge">${escapeHtml(periodTag)}</span>
          <span class="badge ${pctBadgeCls} summary-status-badge">${m.pctReceived.toFixed(1)}% Received</span>
        </div>
      </div>
      ${tipOpen ? `<div class="breakdown-box" style="margin-bottom:12px;"><div class="breakdown-note">${escapeHtml(DIV_TOOLTIPS.current_month)}</div></div>` : ""}

      <div class="div-month-grid">
        <div class="div-month-tile tone-pos">
          <div class="summary-tile-top">
            <span class="summary-tile-label">Confirmed Received</span>
          </div>
          <div class="div-month-val tone-pos">${fmtMoney(m.received)}</div>
          <div class="summary-caption">${escapeHtml(recCaption)}</div>
        </div>
        <div class="div-month-tile tone-purple">
          <div class="summary-tile-top">
            <span class="summary-tile-label">Remaining Projected</span>
          </div>
          <div class="div-month-val tone-purple">${fmtMoney(m.projected)}</div>
          <div class="summary-caption">${escapeHtml(projCaption)}</div>
        </div>
        <div class="div-month-tile tone-blue">
          <div class="summary-tile-top">
            <span class="summary-tile-label">${m.isPast ? "Month Total" : "Est. Month Total"}</span>
          </div>
          <div class="div-month-val">${fmtMoney(m.total)}</div>
          <div class="summary-caption">${escapeHtml(totalCaption)}</div>
        </div>
      </div>

      <div class="div-month-progress">
        <div class="div-month-progress-head">
          <span><strong>Monthly Collection Progress</strong> <span class="muted">(${fmtMoney(m.received)} of ${fmtMoney(m.total)})</span></span>
          <div class="div-month-legend">
            <span class="dm-legend-item"><span class="dm-dot rec"></span>Confirmed Received <strong>${pctRec.toFixed(1)}%</strong></span>
            <span class="dm-legend-item"><span class="dm-dot proj"></span>Remaining Projected <strong>${pctProj.toFixed(1)}%</strong></span>
          </div>
        </div>
        <div class="div-month-track">
          <div class="div-month-track-inner">
            ${pctRec > 0 ? `<div class="div-month-fill-rec ${pctRec >= 12 ? "has-label" : ""}" data-dmseg="received" style="width:${pctRec.toFixed(2)}%;">${pctRec >= 12 ? `${Math.round(pctRec)}%` : ""}</div>` : ""}
            ${m.total > 0 && pctProj > 0 ? `<div class="div-month-fill-proj" data-dmseg="projected" style="width:${pctProj.toFixed(2)}%;"></div>` : ""}
          </div>
          ${m.isCurrent && m.total > 0 ? `<span class="div-month-pace" data-dmseg="pace" style="left:${m.monthElapsedPct.toFixed(2)}%;"></span>` : ""}
        </div>
        <div class="div-month-foot">
          <span>${footLeft}</span>
          ${footAction}
        </div>
      </div>
    </section>
  `;
}

export async function renderDividends(root, { reuseData = false, mode = null } = {}) {
  const activeMode = mode === "calendar" || mode === "tax" || mode === "overview"
    ? mode
    : state.tab === "calendar"
    ? "calendar"
    : state.tab === "tax"
    ? "tax"
    : "overview";
  divState.subTab = activeMode;
  const tabKey = activeMode === "calendar" ? "calendar" : activeMode === "tax" ? "tax" : "dividends";
  const fetchKey = state.accountId;
  const { isCurrent } = beginViewRender(tabKey);
  let data;
  if (reuseData && lastFetch.key === fetchKey && lastFetch.data) {
    data = lastFetch.data;
  } else {
    data = await apiFetch(`/api/dividends?account_id=${encodeURIComponent(state.accountId)}`);
    if (!isCurrent()) return;
    lastFetch = { key: fetchKey, data };
  }
  const h = data.historical || {};
  const p = data.projections || {};
  const curMonthKey = data.current_month?.month || (data.as_of || "").slice(0, 7) || todayEasternIso().slice(0, 7);
  if (!divState.calMonth) {
    divState.calMonth = curMonthKey;
  }

  const acctOpts = `<option value="all">All Accounts (${data.accounts.length})</option>` +
    data.accounts.map((a) => `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");

  const headerTitle = activeMode === "calendar"
    ? "Dividend Calendar"
    : activeMode === "tax"
    ? "Tax & Form 4952"
    : "Dividend Income";
  const headerSub = activeMode === "calendar"
    ? "Scheduled & confirmed payouts by day"
    : activeMode === "tax"
    ? "After-tax carry, federal bracket presets, MDIV & tax character tags"
    : "";

  const headerHtml = `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">${headerTitle}</h1>
          ${data.as_of ? `<span class="page-date-pill" title="Data as of ${escapeHtml(fmtDateShort(data.as_of))}">
            ${IconCalendarBlank({ size: 16 })}
            ${escapeHtml(fmtDateShort(data.as_of))}
          </span>` : ""}
        </div>
        ${headerSub ? `<p class="page-subtitle">${escapeHtml(headerSub)}</p>` : ""}
      </div>
      <div class="page-actions">
        <select id="div-acct">${acctOpts}</select>
        <a class="btn btn-sm" href="/api/export/dividends?account_id=${encodeURIComponent(state.accountId)}">Export CSV</a>
      </div>
    </div>
  `;

  if (activeMode === "calendar") {
    const monthModel = buildMonthSummaryModel(data, divState.calMonth);
    const monthCardHtml = renderMonthlyProgressCard(data, monthModel, { isCalendarView: true });
    const [cy, cm] = divState.calMonth.split("-").map(Number);
    const firstDay = new Date(cy, cm - 1, 1);
    const startPad = firstDay.getDay();
    const daysInMonth = new Date(cy, cm, 0).getDate();
    const monthLabel = firstDay.toLocaleDateString("en-US", { month: "long", year: "numeric" });
    const todayIso = data.as_of || todayEasternIso();

    const eventsByDate = {};
    for (const ev of data.calendar_events || []) {
      if (!ev.date.startsWith(divState.calMonth)) continue;

      if (divState.calFilter === "received" && ev.is_projected) continue;
      if (divState.calFilter === "scheduled" && !ev.is_projected) continue;
      (eventsByDate[ev.date] ||= []).push(ev);
    }

    const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    let cellsHtml = weekdayNames
      .map((d) => `<div class="cal-head">${d}</div>`)
      .join("");

    for (let i = 0; i < startPad; i++) {
      cellsHtml += `<div class="cal-day empty"></div>`;
    }
    const hasMonthEvents = Object.keys(eventsByDate).length > 0;
    for (let day = 1; day <= daysInMonth; day++) {
      const ds = `${divState.calMonth}-${String(day).padStart(2, "0")}`;
      const list = eventsByDate[ds] || [];
      const dayTotal = list.reduce((acc, ev) => acc + ev.amount, 0);
      const wkLabel = weekdayNames[(startPad + day - 1) % 7];
      const noEventsCls = hasMonthEvents && list.length === 0 && ds !== todayIso ? "no-events" : "";
      const chips = list.map((ev) => {
        const cls = ev.is_projected ? "proj" : ev.drip_received ? "drip" : "paid";
        const cad = ev.cadence && ev.cadence !== "—" ? ` (${ev.cadence})` : "";
        return `
          <div class="cal-chip ${cls}" title="${escapeHtml(ev.description)}">
            <span>${escapeHtml(ev.symbol)}${escapeHtml(cad)}</span>
            <span>${fmtMoney(ev.amount)}</span>
          </div>
        `;
      }).join("");
      cellsHtml += `
        <div class="cal-day ${ds === todayIso ? "today" : ""} ${noEventsCls}">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <span class="cal-day-num"><span class="cal-day-weekday">${wkLabel}</span>${day}</span>
            ${list.length > 1 ? `<span class="cal-day-total">${fmtMoney(dayTotal)}</span>` : ""}
          </div>
          ${chips}
        </div>
      `;
    }

    const undated = (data.undated_scheduled || []).map((u) => `
      <span class="cal-pending-chip" title="${escapeHtml(u.reason || "Pay date not yet announced")}">
        <strong>${escapeHtml(u.symbol)}</strong>
        <span class="muted">${escapeHtml(u.cadence)}</span>
        <span class="cal-pending-amt">${fmtMoney(u.amount)}</span>
      </span>
    `).join("");

    root.innerHTML = `
      ${headerHtml}
      ${monthCardHtml}

      <div class="filter-bar">
        <div class="filter-group">
          <button class="btn btn-sm" id="cal-prev">Prev</button>
          <strong style="font-size:15px; min-width:140px; text-align:center;">${escapeHtml(monthLabel)}</strong>
          <button class="btn btn-sm" id="cal-next">Next</button>
          <button class="btn btn-sm" id="cal-today">Today</button>
        </div>
        <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap;">
          <div class="segmented">
            <button data-cf="all" class="${divState.calFilter === "all" ? "active" : ""}">All</button>
            <button data-cf="received" class="${divState.calFilter === "received" ? "active" : ""}">Received</button>
            <button data-cf="scheduled" class="${divState.calFilter === "scheduled" ? "active" : ""}">Scheduled</button>
          </div>
          <div style="display:flex; gap:8px; font-size:11px; flex-wrap:wrap;">
            <span class="badge badge-green">Cash received</span>
            <span class="badge badge-cyan">DRIP received</span>
            <span class="badge badge-purple">Scheduled</span>
          </div>
        </div>
      </div>

      ${data.latest_activity_date ? `<div class="cal-activity-banner">${IconInfo({ size: 15 })}<span>Latest loaded brokerage activity is <strong>${escapeHtml(fmtDateShort(data.latest_activity_date))}</strong>. Later dividend receipts may still be pending.</span></div>` : ""}

      <div class="card">
        <div class="cal-grid">${cellsHtml}</div>
      </div>

      ${
        undated
          ? `<div class="card" style="padding:14px 16px;">
              <div class="section-label" style="margin-bottom:8px;">Scheduled this month — date pending</div>
              <div class="cal-pending-row">${undated}</div>
              <div class="breakdown-note">Scheduled amounts are planning-only and excluded from received income. Estimated payers without a declared pay date for this month remain listed here until announced.</div>
            </div>`
          : ""
      }
    `;

    const shiftCal = (delta) => {
      const d = new Date(cy, cm - 1 + delta, 1);
      divState.calMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      withPreservedFocus(root, () => renderDividends(root, { reuseData: true, mode: "calendar" }));
    };
    root.querySelector("#cal-prev").onclick = () => shiftCal(-1);
    root.querySelector("#cal-next").onclick = () => shiftCal(1);
    root.querySelector("#cal-today").onclick = () => {
      divState.calMonth = curMonthKey;
      withPreservedFocus(root, () => renderDividends(root, { reuseData: true, mode: "calendar" }));
    };
    root.querySelectorAll("button[data-cf]").forEach((btn) => {
      btn.onclick = () => {
        divState.calFilter = btn.dataset.cf;
        withPreservedFocus(root, () => renderDividends(root, { reuseData: true, mode: "calendar" }));
      };
    });
    bindSharedDivHandlers(root, monthModel, "calendar");
    return;
  }

  const sortedSyms = [...(data.by_symbol || [])].sort((a, b) => {
    const dir = divState.sortDir === "asc" ? 1 : -1;
    const va = a[divState.sortCol];
    const vb = b[divState.sortCol];
    if (typeof va === "string" || typeof vb === "string") {
      return dir * String(va || "").localeCompare(String(vb || ""));
    }
    return dir * ((Number(va ?? -1e15)) - (Number(vb ?? -1e15)));
  });

  const thSort = (col, label, isNum = true) => {
    const arrow = divState.sortCol === col ? (divState.sortDir === "asc" ? " ↑" : " ↓") : " ⇅";
    return `<th class="sortable ${isNum ? "num" : ""}" data-sort="${col}">${label}${arrow}</th>`;
  };

  const tax = data.tax_analytics || {};
  const rates = tax.rates || { ordinary: 24, qualified: 15, roc: 0, treasury: 24 };
  const f4952 = tax.form_4952 || {};
  const taxTags = data.tax_tag_options || ["ROC / 1256", "Qualified", "Ordinary", "Treasury"];
  const TAX_BRACKET_PRESETS = [
    { label: "12%", ord: 12, qual: 0, roc: 0, trs: 12 },
    { label: "22%", ord: 22, qual: 15, roc: 0, trs: 22 },
    { label: "24%", ord: 24, qual: 15, roc: 0, trs: 24 },
    { label: "32%", ord: 32, qual: 15, roc: 0, trs: 32 },
    { label: "35%", ord: 35, qual: 15, roc: 0, trs: 35 },
    { label: "37%", ord: 37, qual: 20, roc: 0, trs: 37 },
  ];
  const renderStepper = (id, key, label, dotColor, val) => `
    <div class="rate-stepper">
      <span class="rate-stepper-label">
        <span class="sleeve-dot" style="background:${dotColor}; margin:0;"></span>
        ${escapeHtml(label)}
      </span>
      <div class="stepper-ctrl">
        <button type="button" class="stepper-btn" data-step-target="${id}" data-step-delta="-1" aria-label="Decrease ${escapeHtml(label)}">−</button>
        <span class="stepper-val-wrap">
          <input type="number" class="stepper-input" id="${id}" data-tax-key="${key}" step="1" min="0" max="60" value="${Math.round(Number(val ?? 0))}" />
          <span class="stepper-pct">%</span>
        </span>
        <button type="button" class="stepper-btn" data-step-target="${id}" data-step-delta="1" aria-label="Increase ${escapeHtml(label)}">+</button>
      </div>
    </div>
  `;

  const ytdDivsTotal = Number(f4952.ytd_total_dividends || 0);
  const ytdMdivAmt = Number(f4952.ytd_mdiv_amount || 0);
  const ytdCdivAmt = Math.max(0, ytdDivsTotal - ytdMdivAmt);
  const mdivPct = Math.min(100, Math.max(0, Number(f4952.ytd_mdiv_pct || 0)));
  const cdivPct = Math.max(0, 100 - mdivPct);
  const ytdMintAmt = Number(f4952.ytd_margin_interest || 0);
  const ytdOrdIncAmt = Number(f4952.ytd_ordinary_investment_income_est || 0);
  const f4952BarPct = ytdMintAmt > 0 ? Math.min(100, Math.round((ytdOrdIncAmt / ytdMintAmt) * 100)) : 100;
  const f4952Headroom = ytdOrdIncAmt - ytdMintAmt;

  const signCls = (v) => (v === null || v === undefined ? "muted" : v >= 0 ? "pos" : "neg");

  let symRowsHtml = "";
  for (const r of sortedSyms) {
    const isExp = divState.expanded.has(r.symbol);
    const recPct = r.capital_recovered_pct;
    const tagSelHtml = `
      <select class="tag-select-inline" data-tax-sym="${escapeHtml(r.symbol)}" title="Dividend tax character (saved automatically)">
        ${taxTags.map((t) => `<option value="${escapeHtml(t)}" ${r.tax_tag === t ? "selected" : ""}>${escapeHtml(t)}</option>`).join("")}
      </select>
    `;
    symRowsHtml += `
      <tr class="clickable" data-exp="${escapeHtml(r.symbol)}">
        <td><strong>${isExp ? "▾" : "▸"} ${escapeHtml(r.symbol)}</strong></td>
        <td><span class="badge ${cadenceBadgeClass(r.cadence)}">${escapeHtml(r.cadence)}</span></td>
        <td data-stop="1">${tagSelHtml}</td>
        <td class="num">${fmtMoney(r.ttm)}</td>
        <td class="num">${fmtMoney(r.all_time)}${r.mdiv_all_time > 0 ? `<div class="dim" style="font-size:10px;">MDIV ${fmtMoney(r.mdiv_all_time)}</div>` : ""}</td>
        <td class="num">${recPct !== null ? fmtPct(recPct) : "—"}</td>
        <td class="num ${signCls(r.total_return)}">${r.total_return !== null ? fmtMoney(r.total_return, { signed: true }) : "—"}</td>
        <td class="num">${r.yoc !== null ? fmtPct(r.yoc) : "—"}</td>
        <td class="num">${r.yield !== null ? fmtPct(r.yield) : "—"}</td>
        <td class="num"><strong>${fmtMoney(r.proj_annual)}</strong></td>
        <td class="num">${r.payments_12m}</td>
        <td class="num">${fmtMoney(r.avg_payment)}</td>
        <td class="num">${fmtMoney(r.last_payment)}</td>
        <td>${fmtDateShort(r.ex_date)}</td>
        <td>${fmtDateShort(r.pay_date)}</td>
      </tr>
    `;
    if (isExp) {
      const subRows = (r.history || []).slice(0, 25).map((hx) => `
        <tr>
          <td>${fmtDateShort(hx.date)}</td>
          <td>
            <span class="badge ${hx.type === "DRIP" ? "badge-cyan" : "badge-green"}">${escapeHtml(hx.type || "Cash Dividend")}</span>
            ${hx.mdiv_amount > 0 ? `<span class="badge badge-amber" title="Manufactured Dividend (ordinary payment-in-lieu portion)">MDIV ${fmtMoney(hx.mdiv_amount)}</span>` : ""}
          </td>
          <td class="muted">${escapeHtml(hx.account)}</td>
          <td style="white-space:normal;">${escapeHtml(hx.description)}</td>
          <td class="num pos"><strong>${fmtMoney(hx.amount)}</strong></td>
        </tr>
      `).join("");
      symRowsHtml += `
        <tr class="subrow">
          <td colspan="15" style="padding:12px 24px; white-space:normal;">
            <div class="section-label">${(r.history || []).length} dividend payment(s) for ${escapeHtml(r.symbol)} (${escapeHtml(r.name)})</div>
            <div class="table-scroll">
              <table class="data-table">
                <thead><tr><th>Paid</th><th>Type</th><th>Account</th><th>Description</th><th class="num">Amount</th></tr></thead>
                <tbody>${subRows || `<tr><td colspan="5" class="muted">No synced payout records yet (projection derived from market schedule).</td></tr>`}</tbody>
              </table>
            </div>
          </td>
        </tr>
      `;
    }
  }

  const acctRowsHtml = (data.by_account || []).map((a) => `
    <tr>
      <td><strong>${escapeHtml(a.account)}</strong></td>
      <td class="num">${fmtMoney(a.ttm)}</td>
      <td class="num">${fmtMoney(a.all_time)}</td>
    </tr>
  `).join("");

  const kpiBox = (key, label, value, sub, extraHtml = "") => {
    const open = divState.openTips.has(key);
    return `
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">${escapeHtml(label)}</span>
          <button type="button" class="info-btn ${open ? "active" : ""}" data-tip="${key}" title="${escapeHtml(DIV_TOOLTIPS[key])}" aria-label="Toggle ${escapeHtml(label)} explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value">${value}</span>
        ${sub ? `<span class="kpi-sub">${escapeHtml(sub)}</span>` : ""}
        ${extraHtml}
        ${open ? `<div class="breakdown-box"><div class="breakdown-note">${escapeHtml(DIV_TOOLTIPS[key])}</div></div>` : ""}
      </div>
    `;
  };

  const projMode = p.projection_mode || "latest";
  const projModeLabels = {
    latest: "Latest payout × cadence",
    recent3: "Average of last 3 payouts annualized",
    ttm_capped: "Capped trailing 12M sum (12M / 52W / 4Q)",
  };

  const overviewMonthModel = buildMonthSummaryModel(data, curMonthKey);
  const overviewMonthCardHtml = renderMonthlyProgressCard(data, overviewMonthModel, { isCalendarView: false });

  const taxCardHtml = `
    <div class="card">
      <div class="card-header" style="margin-bottom:12px;">
        <div>
          <div class="card-title-row">
            <h3 class="card-title">Tax-Aware Carry</h3>
            <button type="button" class="info-btn ${divState.openTips.has("tax_4952") ? "active" : ""}" data-tip="tax_4952" title="${escapeHtml(DIV_TOOLTIPS.tax_4952)}" aria-label="Toggle Form 4952 tax tracker explanation">${IconInfo({ size: 16 })}</button>
          </div>
          <p class="page-subtitle">Select a federal bracket preset or adjust each rate directly — updates auto-save across the table and after-tax carry</p>
        </div>
      </div>
      ${divState.openTips.has("tax_4952") ? `<div class="breakdown-box" style="margin-bottom:12px;"><div class="breakdown-note">${escapeHtml(DIV_TOOLTIPS.tax_4952)}</div></div>` : ""}
      <div class="tax-controls-bar" id="tax-rates-bar">
        <div class="bracket-presets">
          <span class="muted" style="font-size:12px; font-weight:600; margin-right:2px;">Federal Bracket:</span>
          ${TAX_BRACKET_PRESETS.map((pr) => {
            const isAct = Number(rates.ordinary) === pr.ord && Number(rates.qualified) === pr.qual && Number(rates.roc) === pr.roc && Number(rates.treasury) === pr.trs;
            return `<button type="button" class="pill-btn ${isAct ? "active" : ""}" data-bracket="${pr.ord},${pr.qual},${pr.roc},${pr.trs}">${pr.label}</button>`;
          }).join("")}
        </div>
        <div class="stepper-group">
          ${renderStepper("tr-ord", "tax_rate_ordinary", "Ordinary", "#f59e0b", rates.ordinary)}
          ${renderStepper("tr-qual", "tax_rate_qualified", "Qualified", "#8ddcdc", rates.qualified)}
          ${renderStepper("tr-roc", "tax_rate_roc", "ROC / 1256", "#34c77b", rates.roc)}
          ${renderStepper("tr-trs", "tax_rate_treasury", "T-Bill", "#8ddcdc", rates.treasury)}
        </div>
      </div>
      <div class="carry-grid">
        <div class="carry-subpanel">
          <div class="section-label" style="margin:0;">Estimated After-Tax Monthly Carry</div>
          <div class="kpi-grid-3" style="gap:10px;">
            <div>
              <div class="kpi-label">After-Tax Monthly</div>
              <strong class="num pos" style="font-size:18px;">${fmtMoney(tax.est_after_tax_monthly)}</strong>
              <div class="kpi-sub">Eff. ${tax.effective_tax_rate_pct ?? 0}% est. tax</div>
            </div>
            <div>
              <div class="kpi-label">Est. Margin Cost</div>
              <strong class="num neg" style="font-size:18px;">${fmtMoney(-(tax.est_monthly_margin_cost || 0))}</strong>
              <div class="kpi-sub">Before 4952 offset</div>
            </div>
            <div>
              <div class="kpi-label">After-Tax Carry</div>
              <strong class="num ${signCls(tax.est_after_tax_monthly_carry)}" style="font-size:18px;">${fmtMoney(tax.est_after_tax_monthly_carry, { signed: true })}</strong>
              <div class="kpi-sub">Pre-tax ${fmtMoney(tax.est_pretax_monthly)}/mo</div>
            </div>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>Character</th><th class="num">Proj/yr</th><th class="num">Share</th><th class="num">Est Tax</th><th class="num">After-Tax/yr</th></tr></thead>
              <tbody>
                ${(tax.projected_by_tax_tag || []).map((row) => `
                  <tr>
                    <td><span class="badge ${taxTagBadgeClass(row.tag)}">${escapeHtml(row.tag)}</span></td>
                    <td class="num">${fmtMoney(row.proj_annual)}</td>
                    <td class="num muted">${row.pct_of_income.toFixed(1)}%</td>
                    <td class="num neg">${fmtMoney(-row.est_tax_annual)}</td>
                    <td class="num pos"><strong>${fmtMoney(row.after_tax_annual)}</strong></td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>

        <div class="carry-subpanel">
          <div class="section-label" style="margin:0;">${f4952.year || 2026} YTD Form 4952 & Manufactured Dividends (MDIV)</div>
          <div class="kpi-grid-3" style="gap:10px;">
            <div>
              <div class="kpi-label">YTD Margin Interest</div>
              <strong class="num neg" style="font-size:18px;">${fmtMoney(-(f4952.ytd_margin_interest || 0))}</strong>
              <div class="kpi-sub">Est. deductible: ${fmtMoney(f4952.deductible_margin_interest_est)}</div>
            </div>
            <div>
              <div class="kpi-label">YTD MDIV (PIL)</div>
              <strong class="num warn-text" style="font-size:18px;">${fmtMoney(f4952.ytd_mdiv_amount)}</strong>
              <div class="kpi-sub">${(f4952.ytd_mdiv_pct || 0).toFixed(1)}% of YTD divs</div>
            </div>
            <div>
              <div class="kpi-label">4952 Ordinary Inc</div>
              <strong class="num pos" style="font-size:18px;">${fmtMoney(f4952.ytd_ordinary_investment_income_est)}</strong>
              <div class="kpi-sub">${(f4952.coverage_pct || 0).toFixed(0)}% of interest</div>
            </div>
          </div>
          ${ytdDivsTotal > 0 ? `
            <div class="ratio-bar-block">
              <div class="ratio-bar-head">
                <span class="muted">YTD Cash vs. Manufactured Mix</span>
                <span class="num"><span class="pos">CDIV ${cdivPct.toFixed(1)}% (${fmtMoney(ytdCdivAmt)})</span>, <span class="warn-text">MDIV ${mdivPct.toFixed(1)}%</span></span>
              </div>
              <div class="ratio-bar-track">
                <div class="ratio-bar-seg" data-rbar="cdiv" style="width:${cdivPct}%; background:var(--green);"></div>
                <div class="ratio-bar-seg" data-rbar="mdiv" style="width:${mdivPct}%; background:var(--amber);"></div>
              </div>
            </div>
            <div class="ratio-bar-block">
              <div class="ratio-bar-head">
                <span class="muted">Form 4952 Interest Deductibility Capacity</span>
                <span class="num ${f4952Headroom >= 0 ? "pos" : "warn-text"}">${f4952BarPct}% covered${f4952Headroom >= 0 ? ` (${fmtMoney(f4952Headroom, { signed: true })} headroom)` : ` (${fmtMoney(f4952Headroom)} carryfwd)`}</span>
              </div>
              <div class="ratio-bar-track">
                <div class="ratio-bar-seg" data-rbar="f4952" style="width:${f4952BarPct}%; background:${f4952Headroom >= 0 ? "var(--green)" : "var(--amber)"};"></div>
              </div>
            </div>
          ` : ""}
          ${(f4952.mdiv_symbols_top || []).length > 0 ? `
            <div style="font-size:12px;">
              <div class="muted" style="margin-bottom:4px;">Top YTD Manufactured Dividends (share lending while on margin):</div>
              <div style="display:flex; flex-wrap:wrap; gap:6px;">
                ${f4952.mdiv_symbols_top.map((m) => `<span class="badge badge-amber">${escapeHtml(m.symbol)}: ${fmtMoney(m.mdiv_ytd)}</span>`).join("")}
              </div>
            </div>
          ` : `<div class="muted" style="font-size:12px;">Import your Robinhood Activity CSV to separate MDIV manufactured dividends from CDIV cash distributions.</div>`}
          <div class="breakdown-note">Planning estimate only — actual ROC vs. ordinary mix & payment-in-lieu totals are reported on your final Form 1099-DIV / 1099-B. Consult your tax advisor for Form 4952 limits.</div>
        </div>
      </div>
    </div>
  `;

  if (activeMode === "tax") {
    const taxAssignRows = sortedSyms
      .map((r) => `
        <tr>
          <td><strong>${escapeHtml(r.symbol)}</strong> <span class="muted" style="font-size:12px;">${escapeHtml(r.cadence)}</span></td>
          <td>
            <select class="tag-select-inline" data-tax-sym="${escapeHtml(r.symbol)}" title="Dividend tax character (saved automatically)">
              ${taxTags.map((t) => `<option value="${escapeHtml(t)}" ${r.tax_tag === t ? "selected" : ""}>${escapeHtml(t)}</option>`).join("")}
            </select>
          </td>
          <td class="num">${fmtMoney(r.ttm)}</td>
          <td class="num pos"><strong>${fmtMoney(r.proj_annual)}</strong></td>
          <td class="num ${r.mdiv_all_time > 0 ? "warn-text" : "muted"}">${r.mdiv_all_time > 0 ? fmtMoney(r.mdiv_all_time) : "—"}</td>
        </tr>
      `)
      .join("");

    root.innerHTML = `
      ${headerHtml}
      ${taxCardHtml}
      <div class="card" style="padding:0; overflow:hidden;">
        <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
          <div>
            <h3 class="card-title">Holdings Tax Character Assignment</h3>
            <p class="page-subtitle">Override each symbol's tax character inline — changes immediately update after-tax carry &amp; Form 4952 headroom</p>
          </div>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr><th>Symbol</th><th>Tax Tag</th><th class="num">T12M</th><th class="num">Proj. Annual</th><th class="num">MDIV All-Time</th></tr>
            </thead>
            <tbody>${taxAssignRows || `<tr><td colspan="5" class="empty-state">No dividend symbols found.</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    `;
    bindSharedDivHandlers(root, overviewMonthModel, "tax");
    bindTaxHandlers(root, isCurrent, "tax", { ytdCdivAmt, cdivPct, ytdMdivAmt, mdivPct, ytdOrdIncAmt, ytdMintAmt, f4952Headroom });
    return;
  }

  root.innerHTML = `
    ${headerHtml}
    ${overviewMonthCardHtml}

    <div class="section-label" style="margin-bottom:-6px;">Historical</div>
    <div class="kpi-grid-4">
      ${kpiBox("ttm", "Trailing 12M Income", fmtMoney(h.ttm_income), `${h.months_active}/12 months active`)}
      ${kpiBox("monthly_avg", "Monthly Average", fmtMoney(h.monthly_avg), "T12M ÷ 12 (incl. $0 months)")}
      ${kpiBox("symbols", "Dividend Symbols", `${h.dividend_symbols ?? 0}`, `${h.total_payments ?? 0} total payments`)}
      ${kpiBox("all_time", "All-Time Income", fmtMoney(h.all_time_income), "Synced history")}
    </div>

    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:-6px;">
      <div class="section-label" style="margin:0;">Projections</div>
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="muted" style="font-size:12px;">Basis:</span>
        <div class="segmented" id="proj-mode-seg">
          <button type="button" data-pm="latest" class="${projMode === "latest" ? "active" : ""}">Latest Run-Rate</button>
          <button type="button" data-pm="recent3" class="${projMode === "recent3" ? "active" : ""}">3-Payout Avg</button>
          <button type="button" data-pm="ttm_capped" class="${projMode === "ttm_capped" ? "active" : ""}">T12M Capped</button>
        </div>
      </div>
    </div>
    <div class="kpi-grid-4">
      ${kpiBox(
        "est_annual",
        "Est. Annual Income",
        fmtMoney(p.est_annual_income),
        projModeLabels[projMode] || projModeLabels.latest,
        p.est_annual_drip_runrate > 0 && p.drip_uplift_annual > 0
          ? `<span class="kpi-sub kpi-sub-drip">With DRIP (12m): <strong class="pos">${fmtMoney(p.est_annual_drip_runrate)}</strong> (${fmtMoney(p.drip_uplift_annual, { signed: true })}/yr)</span>`
          : ""
      )}
      ${kpiBox("est_monthly", "Est. Monthly Income", fmtMoney(p.est_monthly_income), "Est. Annual ÷ 12")}
      ${kpiBox("yoc", "Yield on Cost", p.yield_on_cost !== null ? fmtPct(p.yield_on_cost) : "N/A", p.yield_on_cost !== null ? `${p.yoc_basis_count}/${p.total_holdings_count} holdings w/ basis` : "Import cost basis to unlock")}
      ${kpiBox("fwd_yield", "Forward Yield", fmtPct(p.forward_yield), "Portfolio weighted")}
    </div>
    <div class="breakdown-note">Projected dividend income is an estimate based on historical payments and declared dividends. Past distributions are not a guarantee of future distributions. Actual income may differ materially.</div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Projected Payouts</h3>
          <p class="page-subtitle">Next 12 months based on declared dividends and trailing history. Actual payments may vary.</p>
        </div>
        <div style="display:flex; gap:10px; font-size:11px;">
          <span class="badge badge-purple" style="background:rgba(107,33,168,0.4);">Received so far this month</span>
          <span class="badge badge-purple">Projected, not yet paid</span>
        </div>
      </div>
      <div id="div-proj-chart" class="chart-box" data-height="230"></div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Monthly Dividends</h3>
          <p class="page-subtitle">Trailing 12 months total: <strong>${fmtMoney(h.ttm_income)}</strong></p>
        </div>
      </div>
      <div id="div-trail-chart" class="chart-box" data-height="220"></div>
    </div>

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
        <div>
          <h3 class="card-title">Dividends by Symbol</h3>
          <p class="page-subtitle">Click a row to expand its payout log or edit its tax tag inline</p>
        </div>
      </div>
      <div class="table-scroll">
        <table class="data-table div-sym-table">
          <thead>
            <tr>
              ${thSort("symbol", "Symbol", false)}
              ${thSort("cadence", "Cadence", false)}
              ${thSort("tax_tag", "Tax Tag", false)}
              ${thSort("ttm", "T12M")}
              ${thSort("all_time", "All-Time")}
              ${thSort("capital_recovered_pct", "Recov %")}
              ${thSort("total_return", "True Ret")}
              ${thSort("yoc", "YoC %")}
              ${thSort("yield", "Fwd %")}
              ${thSort("proj_annual", "Proj. Annual")}
              ${thSort("payments_12m", "Pays")}
              ${thSort("avg_payment", "Avg Pay")}
              ${thSort("last_payment", "Last Pay")}
              <th>Ex-Date</th>
              <th>Pay Date</th>
            </tr>
          </thead>
          <tbody>
            ${symRowsHtml || `<tr><td colspan="15" class="empty-state">No dividend records yet.</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="card-header" style="padding:14px 16px; margin:0; border-bottom:1px solid var(--border);">
        <h3 class="card-title">Dividends by Account</h3>
      </div>
      <div class="table-scroll">
        <table class="data-table div-sym-table">
          <thead>
            <tr><th>Account</th><th class="num">Trailing 12M</th><th class="num">All-Time</th></tr>
          </thead>
          <tbody>${acctRowsHtml}</tbody>
        </table>
      </div>
    </div>
  `;

  renderMonthlyBarChart(root.querySelector("#div-proj-chart"), data.projected_12m, "projected", fmtMoney);
  renderMonthlyBarChart(root.querySelector("#div-trail-chart"), data.trailing_12m, "trailing", fmtMoney);
  bindSharedDivHandlers(root, overviewMonthModel, "overview");
  bindTaxHandlers(root, isCurrent, "overview", { ytdCdivAmt, cdivPct, ytdMdivAmt, mdivPct, ytdOrdIncAmt, ytdMintAmt, f4952Headroom });

  root.querySelectorAll("th.sortable").forEach((th) => {
    th.onclick = () => {
      const col = th.dataset.sort;
      if (divState.sortCol === col) divState.sortDir = divState.sortDir === "asc" ? "desc" : "asc";
      else { divState.sortCol = col; divState.sortDir = col === "symbol" ? "asc" : "desc"; }
      withPreservedFocus(root, () => renderDividends(root, { reuseData: true, mode: "overview" }));
    };
  });

  root.querySelectorAll("tr[data-exp]").forEach((tr) => {
    tr.onclick = (e) => {
      if (e.target.closest("[data-stop]")) return;
      const sym = tr.dataset.exp;
      if (divState.expanded.has(sym)) divState.expanded.delete(sym);
      else divState.expanded.add(sym);
      withPreservedFocus(root, () => renderDividends(root, { reuseData: true, mode: "overview" }));
    };
  });

  root.querySelectorAll("#proj-mode-seg button").forEach((btn) => {
    btn.onclick = async () => {
      const pm = btn.dataset.pm;
      try {
        await apiFetch("/api/settings", {
          method: "PUT",
          body: { dividend_projection_mode: pm },
        });
        showToast(`Projection basis switched to ${btn.textContent}`, "success");
        if (isCurrent()) await withPreservedFocus(root, () => renderDividends(root, { mode: "overview" }));
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  });
}

function bindTaxHandlers(root, isCurrent, activeMode, { ytdCdivAmt, cdivPct, ytdMdivAmt, mdivPct, ytdOrdIncAmt, ytdMintAmt, f4952Headroom }) {
  root.querySelectorAll("select[data-tax-sym]").forEach((sel) => {
    sel.onchange = async (e) => {
      e.stopPropagation();
      const sym = sel.dataset.taxSym;
      try {
        await apiFetch(`/api/positions/${encodeURIComponent(sym)}/meta`, {
          method: "PUT",
          body: { account_id: state.accountId, tax_tag: sel.value },
        });
        showToast(`Set ${sym} tax tag to ${sel.value}`, "success");
        if (isCurrent()) await withPreservedFocus(root, () => renderDividends(root, { mode: activeMode }));
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  });

  const persistTaxRates = async (toastMsg = "Updated tax rates.", valuesOverride = null) => {
    const ordEl = root.querySelector("#tr-ord");
    const qualEl = root.querySelector("#tr-qual");
    const rocEl = root.querySelector("#tr-roc");
    const trsEl = root.querySelector("#tr-trs");
    const body = valuesOverride || (ordEl && qualEl && rocEl && trsEl
      ? {
          tax_rate_ordinary: ordEl.value,
          tax_rate_qualified: qualEl.value,
          tax_rate_roc: rocEl.value,
          tax_rate_treasury: trsEl.value,
        }
      : null);
    if (!body || !isCurrent()) return;
    try {
      await apiFetch("/api/settings", { method: "PUT", body });
      showToast(toastMsg, "success");
      if (isCurrent()) await withPreservedFocus(root, () => renderDividends(root, { mode: activeMode }));
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelectorAll("button[data-bracket]").forEach((btn) => {
    btn.onclick = async () => {
      const [ord, qual, roc, trs] = btn.dataset.bracket.split(",");
      const ordEl = root.querySelector("#tr-ord");
      const qualEl = root.querySelector("#tr-qual");
      const rocEl = root.querySelector("#tr-roc");
      const trsEl = root.querySelector("#tr-trs");
      if (ordEl) ordEl.value = ord;
      if (qualEl) qualEl.value = qual;
      if (rocEl) rocEl.value = roc;
      if (trsEl) trsEl.value = trs;
      await persistTaxRates(`Applied ${btn.textContent} federal bracket rates.`, {
        tax_rate_ordinary: ord,
        tax_rate_qualified: qual,
        tax_rate_roc: roc,
        tax_rate_treasury: trs,
      });
    };
  });

  root.querySelectorAll("button[data-step-target]").forEach((btn) => {
    btn.onclick = () => {
      const inp = root.querySelector(`#${btn.dataset.stepTarget}`);
      if (!inp) return;
      const cur = Number(inp.value || 0);
      const next = Math.max(0, Math.min(60, Math.round(cur + Number(btn.dataset.stepDelta))));
      inp.value = String(next);
      const ordEl = root.querySelector("#tr-ord");
      const qualEl = root.querySelector("#tr-qual");
      const rocEl = root.querySelector("#tr-roc");
      const trsEl = root.querySelector("#tr-trs");
      const snapshot = ordEl && qualEl && rocEl && trsEl
        ? {
            tax_rate_ordinary: ordEl.value,
            tax_rate_qualified: qualEl.value,
            tax_rate_roc: rocEl.value,
            tax_rate_treasury: trsEl.value,
          }
        : null;
      clearTimeout(taxSaveTimer);
      taxSaveTimer = setTimeout(() => persistTaxRates("Tax rate saved.", snapshot), 320);
    };
  });

  root.querySelectorAll("#tax-rates-bar input.stepper-input").forEach((inp) => {
    inp.onchange = () => {
      clearTimeout(taxSaveTimer);
      const v = Math.max(0, Math.min(60, Math.round(Number(inp.value || 0))));
      inp.value = String(v);
      persistTaxRates("Tax rate saved.");
    };
    inp.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        inp.blur();
      }
    };
  });

  const ratioTips = {
    cdiv: `<strong>Cash & Regular Dividends (CDIV)</strong><br><span class="pos">${fmtMoney(ytdCdivAmt)}</span> (${cdivPct.toFixed(1)}% of YTD distributions)<div class="dim" style="margin-top:4px;">Standard distributions qualifying for ROC / 1256 / Qualified classification on Form 1099-DIV.</div>`,
    mdiv: `<strong>Manufactured Dividends (MDIV / PIL)</strong><br><span class="warn-text">${fmtMoney(ytdMdivAmt)}</span> (${mdivPct.toFixed(1)}% of YTD distributions)<div class="dim" style="margin-top:4px;">Payments-in-lieu when shares are lent on margin; typically taxed as ordinary income and count toward Form 4952 investment income.</div>`,
    f4952: `<strong>IRS Form 4952 Deductibility Est.</strong><br>Ordinary Investment Income: <span class="pos">${fmtMoney(ytdOrdIncAmt)}</span><br>YTD Margin Interest: <span class="neg">${fmtMoney(-ytdMintAmt)}</span><br>Status: <strong class="${f4952Headroom >= 0 ? "pos" : "warn-text"}">${f4952Headroom >= 0 ? `${fmtMoney(f4952Headroom)} deductible headroom` : `${fmtMoney(Math.abs(f4952Headroom))} carried forward`}</strong>`,
  };
  root.querySelectorAll(".ratio-bar-seg[data-rbar]").forEach((seg) => {
    const html = ratioTips[seg.dataset.rbar];
    if (!html) return;
    seg.addEventListener("mouseenter", (e) => showTooltip(e, html));
    seg.addEventListener("mousemove", (e) => showTooltip(e, html));
    seg.addEventListener("mouseleave", hideTooltip);
    seg.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch" || e.pointerType === "pen") {
        e.stopPropagation();
        showTooltip(e, html);
      }
    });
  });
}

function bindSharedDivHandlers(root, monthModel, activeMode = "overview") {
  root.querySelector("#div-acct").onchange = async (e) => {
    state.accountId = e.target.value;
    try {
      await withPreservedFocus(root, () => renderDividends(root, { mode: activeMode }));
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelectorAll("button[data-tip]").forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.tip;
      if (divState.openTips.has(k)) divState.openTips.delete(k);
      else divState.openTips.add(k);
      withPreservedFocus(root, () => renderDividends(root, { reuseData: true, mode: activeMode }));
    };
  });

  const calBtn = root.querySelector("#dm-goto-cal");
  if (calBtn) {
    calBtn.onclick = () => {
      if (monthModel?.curMonthKey) divState.calMonth = monthModel.curMonthKey;
      hideTooltip();
      switchTab("calendar");
    };
  }
  const ovBtn = root.querySelector("#dm-goto-ov");
  if (ovBtn) {
    ovBtn.onclick = () => {
      hideTooltip();
      switchTab("dividends");
    };
  }
  const curBtn = root.querySelector("#dm-goto-cur");
  if (curBtn) {
    curBtn.onclick = () => {
      if (monthModel?.curMonthKey) divState.calMonth = monthModel.curMonthKey;
      hideTooltip();
      withPreservedFocus(root, () => renderDividends(root, { reuseData: true, mode: activeMode }));
    };
  }

  if (monthModel) {
    const segTips = {
      received: `<strong>Confirmed Received (${escapeHtml(monthModel.label)})</strong><br><span class="pos">${fmtMoney(monthModel.received)}</span> (${monthModel.pctReceived.toFixed(1)}% of monthly total, ${monthModel.receivedCount} payout${monthModel.receivedCount === 1 ? "" : "s"})<div class="dim" style="margin-top:4px;">Posted dividend & capital gain distributions confirmed in synced activity.</div>`,
      projected: `<strong>Remaining Projected (${escapeHtml(monthModel.label)})</strong><br><span style="color:#c084fc;">${fmtMoney(monthModel.projected)}</span> (${monthModel.projectedCount} scheduled payout${monthModel.projectedCount === 1 ? "" : "s"})${monthModel.nextPayout ? `<div class="dim" style="margin-top:4px;">Next: ${escapeHtml(monthModel.nextPayout.symbol)} (${fmtMoney(monthModel.nextPayout.amount)} on ${fmtDateShort(monthModel.nextPayout.date)})</div>` : ""}`,
      pace: monthModel.isCurrent
        ? `<strong>Month Elapsed Pace</strong><br>Day ${monthModel.dayOfMonth} of ${monthModel.daysInMonth} (${monthModel.monthElapsedPct.toFixed(1)}% through ${escapeHtml(monthModel.shortLabel)})<div class="dim" style="margin-top:4px;">Marker shows where we are in the calendar month compared to confirmed payouts received.</div>`
        : "",
    };
    root.querySelectorAll("[data-dmseg]").forEach((el) => {
      const html = segTips[el.dataset.dmseg];
      if (!html) return;
      el.addEventListener("mouseenter", (e) => showTooltip(e, html));
      el.addEventListener("mousemove", (e) => showTooltip(e, html));
      el.addEventListener("mouseleave", hideTooltip);
      el.addEventListener("pointerdown", (e) => {
        if (e.pointerType === "touch" || e.pointerType === "pen") {
          e.stopPropagation();
          showTooltip(e, html);
        }
      });
    });
  }
}
