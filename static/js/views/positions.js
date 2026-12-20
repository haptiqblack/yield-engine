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
  withPreservedFocus,
} from "../app.js";
import { IconCalendarBlank, IconInfo } from "../icons.js";

let viewState = {
  search: "",
  sortCol: "market_value",
  sortDir: "desc",
  includeClosed: false,
  returnFilter: "all",
  openTips: new Set(),
};

let lastFetch = { key: "", data: null };

const POS_TIPS = {
  winners: "Net Winner: cumulative dividends more than offset any unrealized price decline (Total Return > $0). Net Drag: Total Return remains negative even after dividends.",
  divs_active: "Cumulative dividends received on currently held positions. Recovered % ('House Money') measures what share of cost basis has been paid back in distributions.",
};

export async function renderPositions(root, { reuseData = false } = {}) {
  const fetchKey = `${state.accountId}|${viewState.includeClosed ? "1" : "0"}`;
  const { isCurrent } = beginViewRender("positions");
  let data;
  if (reuseData && lastFetch.key === fetchKey && lastFetch.data) {
    data = lastFetch.data;
  } else {
    data = await apiFetch(
      `/api/positions?account_id=${encodeURIComponent(state.accountId)}&include_closed=${viewState.includeClosed ? "1" : "0"}`
    );
    if (!isCurrent()) return;
    lastFetch = { key: fetchKey, data };
  }
  const sum = data.summary;
  const sleeves = data.sleeve_options || [];
  const signCls = (v) => (v === null || v === undefined ? "muted" : v >= 0 ? "pos" : "neg");

  const filtered = (data.positions || []).filter((p) => {
    if (state.sleeveFilter && state.sleeveFilter !== "all" && p.sleeve !== state.sleeveFilter) {
      return false;
    }
    if (viewState.returnFilter !== "all") {
      if (viewState.returnFilter === "drawdown" && !(p.total_gain !== null && p.total_gain < 0)) return false;
      if (viewState.returnFilter !== "drawdown" && p.true_return_status !== viewState.returnFilter) return false;
    }
    if (!viewState.search) return true;
    const q = viewState.search.toLowerCase();
    return p.symbol.toLowerCase().includes(q) || (p.name || "").toLowerCase().includes(q) || (p.sleeve || "").toLowerCase().includes(q);
  });

  const sorted = [...filtered].sort((a, b) => {
    const dir = viewState.sortDir === "asc" ? 1 : -1;
    const va = a[viewState.sortCol];
    const vb = b[viewState.sortCol];
    if (typeof va === "string" || typeof vb === "string") {
      return dir * String(va || "").localeCompare(String(vb || ""));
    }
    return dir * ((Number(va ?? -1e15)) - (Number(vb ?? -1e15)));
  });

  const thSort = (col, label, isNum = true) => {
    const arrow = viewState.sortCol === col ? (viewState.sortDir === "asc" ? " ↑" : " ↓") : " ⇅";
    return `<th class="sortable ${isNum ? "num" : ""}" data-sort="${col}">${label}${arrow}</th>`;
  };

  const rowsHtml = sorted.map((p) => {
    const recPct = p.capital_recovered_pct;
    const statusPill = p.true_return_status === "Net Winner"
      ? `<span class="badge badge-green" title="Dividends more than offset unrealized price decline">Net Winner</span>`
      : p.true_return_status === "Net Drag"
      ? `<span class="badge badge-red" title="Dividends have not yet offset unrealized price decline">Net Drag</span>`
      : "";
    return `
      <tr class="clickable" data-symbol="${escapeHtml(p.symbol)}">
        <td>
          <div class="ticker-cell">
            <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
              <span class="ticker-sym">${escapeHtml(p.symbol)}</span>
              ${p.drip_enabled ? `<span class="drip-pill" title="DRIP enabled (${escapeHtml(p.drip_mode)})">DRIP${p.drip_mode === "auto" ? " (Auto)" : ""}</span>` : ""}
              <span class="badge ${sleeveBadgeClass(p.sleeve)}" style="font-size:10px; padding:1px 6px;">${escapeHtml(p.sleeve)}</span>
            </div>
            <span class="ticker-sub">${escapeHtml(p.name)}</span>
          </div>
        </td>
        <td class="num">${fmtQty(p.shares)}</td>
        <td class="num">${fmtMoney(p.price)}</td>
        <td class="num ${signCls(p.day_change)}">${fmtMoney(p.day_change, { signed: true })}</td>
        <td class="num ${signCls(p.day_change_pct)}">${fmtPct(p.day_change_pct, { signed: true })}</td>
        <td class="num ${signCls(p.total_gain)}">${fmtMoney(p.total_gain, { signed: true })}</td>
        <td class="num ${signCls(p.total_gain_pct)}">${fmtPct(p.total_gain_pct, { signed: true })}</td>
        <td class="num pos">${fmtMoney(p.dividends_received)}</td>
        <td class="num">
          ${recPct !== null ? `
            <div style="display:flex; flex-direction:column; align-items:flex-end; gap:2px;">
              <span>${fmtPct(recPct)}</span>
              <span class="progress-mini" title="${p.nav_offset_pct !== null ? `${p.nav_offset_pct}% of price decline offset by dividends` : `${recPct}% of cost recovered via dividends`}"><span style="width:${Math.min(100, recPct)}%"></span></span>
            </div>
          ` : "—"}
        </td>
        <td class="num ${signCls(p.total_return)}">
          <div style="display:flex; align-items:center; justify-content:flex-end; gap:5px;">
            ${statusPill}
            <span>${fmtMoney(p.total_return, { signed: true })}</span>
          </div>
        </td>
        <td class="num ${signCls(p.total_return_pct)}">${fmtPct(p.total_return_pct, { signed: true })}</td>
        <td class="num"><strong>${fmtMoney(p.market_value)}</strong></td>
        <td class="num muted">${fmtPct(p.allocation_pct)}</td>
      </tr>
    `;
  }).join("");

  const acctOptions = `<option value="all">All Accounts (${data.accounts.length})</option>` +
    data.accounts.map((a) => `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");
  const sleeveOptions = `<option value="all">All Sleeves (${sleeves.length})</option>` +
    sleeves.map((s) => `<option value="${escapeHtml(s)}" ${state.sleeveFilter === s ? "selected" : ""}>${escapeHtml(s)}</option>`).join("");

  root.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">Positions</h1>
          <span class="page-date-pill">
            ${IconCalendarBlank({ size: 16 })}
            ${escapeHtml(fmtDateShort(data.as_of))}, Prices ${escapeHtml(data.last_updated ? fmtRelativeTime(data.last_updated) : "Snapshot")}
          </span>
        </div>
        <p class="page-subtitle">Holdings, cost basis, strategy sleeves &amp; total return</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm" id="pos-import-csv">Import CSV</button>
        <a class="btn btn-sm" href="/api/export/positions?account_id=${encodeURIComponent(state.accountId)}">Export CSV</a>
      </div>
    </div>

    <div class="kpi-grid-4">
      <div class="kpi-card">
        <span class="kpi-label">Total Value</span>
        <span class="kpi-value">${fmtMoney(sum.total_value)}</span>
      </div>
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Positions / Filtered</span>
          <button type="button" class="info-btn ${viewState.openTips.has("winners") ? "active" : ""}" data-ptip="winners" title="${escapeHtml(POS_TIPS.winners)}" aria-label="Toggle Net Winners and Drags explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value">${filtered.length} / ${sum.positions_count}</span>
        <span class="kpi-sub">${sum.net_winners_count ?? 0} Net Winners, ${sum.net_drags_count ?? 0} Net Drags</span>
        ${viewState.openTips.has("winners") ? `<div class="breakdown-box"><div class="breakdown-note">${escapeHtml(POS_TIPS.winners)}</div></div>` : ""}
      </div>
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">All-Time Divs (Active)</span>
          <button type="button" class="info-btn ${viewState.openTips.has("divs_active") ? "active" : ""}" data-ptip="divs_active" title="${escapeHtml(POS_TIPS.divs_active)}" aria-label="Toggle active dividends explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value pos">${fmtMoney(sum.all_time_divs_active)}</span>
        <span class="kpi-sub">Paid on currently held positions</span>
        ${viewState.openTips.has("divs_active") ? `<div class="breakdown-box"><div class="breakdown-note">${escapeHtml(POS_TIPS.divs_active)}</div></div>` : ""}
      </div>
      <div class="kpi-card">
        <span class="kpi-label">Top Position</span>
        <span class="kpi-value">${sum.top_position ? escapeHtml(sum.top_position.symbol) : "—"}</span>
        <span class="kpi-sub">${sum.top_position ? fmtMoney(sum.top_position.value) : ""}</span>
      </div>
    </div>

    <div class="filter-bar">
      <div class="filter-group">
        <label class="filter-field">
          Account:
          <select id="pos-acct">${acctOptions}</select>
        </label>
        <label class="filter-field">
          Sleeve:
          <select id="pos-sleeve">${sleeveOptions}</select>
        </label>
        <label class="filter-field">
          Return:
          <select id="pos-ret-filter">
            ${[
              ["all", "All Positions"],
              ["Net Winner", "Net Winners (Divs > NAV Drop)"],
              ["Net Drag", "Net Drags (True Return < $0)"],
              ["Growth + Income", "Price Gain + Divs"],
              ["drawdown", "Price < Cost Basis"],
            ].map(([v, l]) => `<option value="${escapeHtml(v)}" ${viewState.returnFilter === v ? "selected" : ""}>${escapeHtml(l)}</option>`).join("")}
          </select>
        </label>
        <label class="filter-field">
          Symbol:
          <input type="text" id="pos-search" placeholder="Search…" value="${escapeHtml(viewState.search)}" />
        </label>
      </div>
      <label class="filter-field" style="cursor:pointer;">
        <input type="checkbox" class="lg-switch" id="pos-closed" ${viewState.includeClosed ? "checked" : ""} />
        Show closed
      </label>
    </div>

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              ${thSort("symbol", "Holding", false)}
              ${thSort("shares", "Shares / Units")}
              ${thSort("price", "Price")}
              ${thSort("day_change", "Day Chg $")}
              ${thSort("day_change_pct", "Day Chg %")}
              ${thSort("total_gain", "Price P&L $")}
              ${thSort("total_gain_pct", "Price P&L %")}
              ${thSort("dividends_received", "Divs Rcvd")}
              ${thSort("capital_recovered_pct", "Recovered %")}
              ${thSort("total_return", "Total Return $")}
              ${thSort("total_return_pct", "Total Return %")}
              ${thSort("market_value", "Value")}
              ${thSort("allocation_pct", "% Port")}
            </tr>
          </thead>
          <tbody>
            <tr class="total-row">
              <td>Portfolio Total</td>
              <td class="num muted">—</td>
              <td class="num muted">—</td>
              <td class="num ${signCls(sum.day_change)}">${fmtMoney(sum.day_change, { signed: true })}</td>
              <td class="num ${signCls(sum.day_change_pct)}">${fmtPct(sum.day_change_pct, { signed: true })}</td>
              <td class="num ${signCls(sum.total_gain)}">${fmtMoney(sum.total_gain, { signed: true })}</td>
              <td class="num ${signCls(sum.total_gain_pct)}">${fmtPct(sum.total_gain_pct, { signed: true })}</td>
              <td class="num pos">${fmtMoney(sum.all_time_divs_active)}</td>
              <td class="num muted">${sum.total_cost_basis ? fmtPct((sum.all_time_divs_active || 0) / sum.total_cost_basis * 100) : "—"}</td>
              <td class="num ${signCls(sum.total_return)}">${fmtMoney(sum.total_return, { signed: true })}</td>
              <td class="num ${signCls(sum.total_return_pct)}">${fmtPct(sum.total_return_pct, { signed: true })}</td>
              <td class="num">${fmtMoney(sum.total_value)}</td>
              <td class="num">100.00%</td>
            </tr>
            ${rowsHtml || `<tr><td colspan="13" class="empty-state">No positions match your filter.</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>
  `;

  const reloadPositions = async () => {
    try {
      await withPreservedFocus(root, () => renderPositions(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelector("#pos-acct").onchange = (e) => {
    state.accountId = e.target.value;
    reloadPositions();
  };
  root.querySelector("#pos-sleeve").onchange = (e) => {
    state.sleeveFilter = e.target.value;
    withPreservedFocus(root, () => renderPositions(root, { reuseData: true }));
  };
  root.querySelector("#pos-ret-filter").onchange = (e) => {
    viewState.returnFilter = e.target.value;
    withPreservedFocus(root, () => renderPositions(root, { reuseData: true }));
  };
  root.querySelector("#pos-search").oninput = (e) => {
    viewState.search = e.target.value;
    withPreservedFocus(root, () => renderPositions(root, { reuseData: true }));
  };
  root.querySelector("#pos-closed").onchange = (e) => {
    viewState.includeClosed = e.target.checked;
    reloadPositions();
  };
  root.querySelector("#pos-import-csv").onclick = () =>
    openCsvImportModal(data.accounts, reloadPositions);

  root.querySelectorAll("th.sortable").forEach((th) => {
    th.onclick = () => {
      const col = th.dataset.sort;
      if (viewState.sortCol === col) {
        viewState.sortDir = viewState.sortDir === "asc" ? "desc" : "asc";
      } else {
        viewState.sortCol = col;
        viewState.sortDir = col === "symbol" ? "asc" : "desc";
      }
      withPreservedFocus(root, () => renderPositions(root, { reuseData: true }));
    };
  });

  root.querySelectorAll("button[data-ptip]").forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.ptip;
      if (viewState.openTips.has(k)) viewState.openTips.delete(k);
      else viewState.openTips.add(k);
      withPreservedFocus(root, () => renderPositions(root, { reuseData: true }));
    };
  });

  root.querySelectorAll("tr[data-symbol]").forEach((tr) => {
    tr.onclick = () => openPositionModal(tr.dataset.symbol, () => withPreservedFocus(root, () => renderPositions(root)));
  });
}
