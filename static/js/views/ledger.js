import {
  apiFetch,
  beginViewRender,
  escapeHtml,
  fmtDateShort,
  fmtMoney,
  fmtQty,
  openModal,
  openTagEditorModal,
  openTransactionDetailModal,
  showToast,
  state,
  switchTab,
  typeBadgeClass,
  withPreservedFocus,
} from "../app.js";
import { IconInfo } from "../icons.js";

const LEDGER_CAT_LIST = [
  "Dividend",
  "Dividend Reinvestment",
  "Capital Gain Distribution",
  "Interest",
  "Stock Purchase",
  "Stock Sale",
  "Options",
  "Split",
  "Contribution",
  "Withdrawal",
  "Transfer",
  "Fee",
  "Margin Interest",
  "Tax",
  "Debit Card",
  "Other",
];

let ledState = {
  categories: new Set(),
  symbol: "",
  search: "",
  startDate: "",
  endDate: "",
  collapsed: new Set(),
  openTips: new Set(),
  catMenuOpen: false,
};

function openMonthSummaryModal(m) {
  const b = m.breakdown || {};
  openModal(
    `${m.month_label} — Month Summary`,
    `
      <div class="kpi-grid-4">
        <div class="kpi-card">
          <span class="kpi-label">Income (${b.income_count || 0} txs)</span>
          <span class="kpi-value pos">${fmtMoney(b.income, { signed: true })}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Expenses (${b.expenses_count || 0} txs)</span>
          <span class="kpi-value ${Number(b.expenses || 0) < 0 ? "neg" : "muted"}">${fmtMoney(b.expenses)}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Capital Activity (${b.capital_count || 0} txs)</span>
          <span class="kpi-value warn-text">${fmtMoney(b.capital_activity)}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Contributions (${b.contributions_count || 0} txs)</span>
          <span class="kpi-value pos">${fmtMoney(b.contributions, { signed: true })}</span>
        </div>
      </div>

      <div class="card" style="padding:14px; display:flex; flex-direction:column; gap:10px; font-size:12px;">
        <div><strong>Income:</strong> Dividend + Capital Gain Distribution + positive Interest (included in Cash Flow Operating Income & Month Close Net Operating).</div>
        <div><strong>Expenses:</strong> Withdrawals, fees, taxes, margin interest, and negative Interest. Security purchases are <em>excluded</em>. (Included in Cash Flow & Month Close Net Operating.)</div>
        <div><strong>Capital Activity:</strong> Capital Deployed = Stock Purchase + DRIP + Options bought. Excluded from Expenses and Operating Cash Flow.</div>
        <div><strong>Contributions:</strong> Cash deposits/transfers into your brokerage — separate from income and capital; flows into Ledger Total Inflows and Month Close Bridge Contributions.</div>
        <div style="padding-top:8px; border-top:1px solid var(--border); display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px;">
          <span>Net Operating (Income + Expenses):</span>
          <strong class="${(b.income + b.expenses) >= 0 ? "pos" : "neg"} num">${fmtMoney((b.income || 0) + (b.expenses || 0), { signed: true })}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px;">
          <span>Net Cash Movement (Inflows + Expenses + Capital Deployed):</span>
          <strong class="${m.net_cash_movement >= 0 ? "pos" : "neg"} num">${fmtMoney(m.net_cash_movement, { signed: true })}</strong>
        </div>
      </div>
    `
  );
}

let lastFetch = { key: "", data: null };
let ledSearchTimer = null;
let ledOutsideHandler = null;
let ledEscHandler = null;

function detachLedgerPopoverListeners() {
  if (ledOutsideHandler) {
    document.removeEventListener("click", ledOutsideHandler);
    ledOutsideHandler = null;
  }
  if (ledEscHandler) {
    document.removeEventListener("keydown", ledEscHandler);
    ledEscHandler = null;
  }
}

export async function renderLedger(root, { reuseData = false } = {}) {
  const qs = new URLSearchParams({
    account_id: state.accountId,
    symbol: ledState.symbol,
    search: ledState.search,
    start_date: ledState.startDate,
    end_date: ledState.endDate,
  });
  if (ledState.categories.size > 0) {
    qs.set("categories", Array.from(ledState.categories).join(","));
  }
  const fetchKey = qs.toString();
  const { isCurrent } = beginViewRender("ledger");
  let data;
  if (reuseData && lastFetch.key === fetchKey && lastFetch.data) {
    data = lastFetch.data;
  } else {
    data = await apiFetch(`/api/ledger?${fetchKey}`);
    if (!isCurrent()) return;
    lastFetch = { key: fetchKey, data };
  }
  const k = data.kpis || {};

  const acctOpts = `<option value="all">All Accounts (${data.accounts.length})</option>` +
    data.accounts.map((a) => `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");

  const hiddenCount = (data.hidden_accounts || []).length;
  const hiddenNotice = hiddenCount > 0
    ? `<div class="muted" style="font-size:12px;">${hiddenCount} hidden account(s) are not shown here. <a href="#connections" style="color:var(--accent);" id="led-manage-conn">Manage on Connections</a></div>`
    : "";

  const catBtnLabel = ledState.categories.size === 0
    ? "Category (All)"
    : `Category (${ledState.categories.size} selected)`;

  const catMenuHtml = LEDGER_CAT_LIST.map((c) => {
    const label = c === "Contribution" ? "Contribution / Deposit" : c;
    return `
      <label class="popover-item">
        <input type="checkbox" class="led-cat-cb" value="${escapeHtml(c)}" ${ledState.categories.has(c) ? "checked" : ""} />
        <span>${escapeHtml(label)}</span>
      </label>
    `;
  }).join("");

  const monthsHtml = (data.months || []).map((m) => {
    const isCollapsed = ledState.collapsed.has(m.month_key);
    const rowsHtml = isCollapsed
      ? ""
      : m.entries.map((e) => {
        const tags = e.tags || [];
        const tagHtml = tags.length
          ? tags.map((tg) => `<span class="tag-chip">${escapeHtml(tg)}</span>`).join(" ")
          : `<button type="button" class="btn btn-sm" style="padding:2px 8px; font-size:11px;" data-addtag="${escapeHtml(e.id)}">Add tag</button>`;
        return `
          <tr class="clickable" data-txid="${escapeHtml(e.id)}">
            <td>${fmtDateShort(e.date)}</td>
            <td class="muted">${escapeHtml(e.account_name)}</td>
            <td><span class="badge ${typeBadgeClass(e.type)}">${escapeHtml(e.type)}</span></td>
            <td><strong>${escapeHtml(e.symbol || "—")}</strong></td>
            <td class="desc-cell" title="${escapeHtml(e.description)}">${escapeHtml(e.description)}</td>
            <td class="num ${e.amount >= 0 ? "pos" : "neg"}"><strong>${fmtMoney(e.amount, { signed: true })}</strong></td>
            <td class="num">${e.quantity ? fmtQty(e.quantity) : "0.0000"}</td>
            <td data-stop="1">${tagHtml}</td>
          </tr>
        `;
      }).join("");

    return `
      <div class="ledger-month-card">
        <div class="ledger-month-head" data-mk="${escapeHtml(m.month_key)}">
          <div style="display:flex; align-items:center; gap:10px;">
            <span>${isCollapsed ? "▸" : "▾"}</span>
            <strong>${escapeHtml(m.month_label)}</strong>
            <span class="badge badge-gray">${m.count}</span>
            <button type="button" class="btn btn-sm" data-msum="${escapeHtml(m.month_key)}" style="padding:2px 8px; font-size:11px;">Summary</button>
          </div>
          <div style="display:flex; align-items:center; gap:14px; font-size:12px; flex-wrap:wrap;" class="num">
            <span>Inflows: <strong class="pos">${fmtMoney(m.inflows, { signed: true })}</strong></span>
            <span>Expenses: <strong class="${Number(m.expenses || 0) < 0 ? "neg" : "muted"}">${fmtMoney(m.expenses)}</strong></span>
            <span>Capital Deployed: <strong class="warn-text">${fmtMoney(m.capital_deployed)}</strong></span>
            <span>Net: <strong class="${m.net_cash_movement >= 0 ? "pos" : "neg"}">${fmtMoney(m.net_cash_movement, { signed: true })}</strong></span>
          </div>
        </div>
        ${
          isCollapsed
            ? ""
            : `<div class="table-scroll">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>Date</th><th>Account</th><th>Category</th><th>Symbol</th>
                      <th>Description</th><th class="num">Cash Impact</th><th class="num">Units</th><th>Tags</th>
                    </tr>
                  </thead>
                  <tbody>${rowsHtml}</tbody>
                </table>
              </div>`
        }
      </div>
    `;
  }).join("");

  const inflowsTip = "Dividends, positive interest, external contributions/deposits, and stock or option sale proceeds.";
  const expTip = "Withdrawals, fees, taxes, margin interest, and commissions. Does not include security purchases.";
  const capTip = "Cash used to purchase securities (buys, DRIP reinvestments, option premiums). This is capital allocation, not an expense.";
  const netTip = "Total Inflows + Total Expenses + Capital Deployed. Negative net cash draws on margin; positive surplus pays margin down.";

  root.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">Ledger</h1>
          <span class="page-date-pill">${k.total_entries || 0} transaction${(k.total_entries || 0) === 1 ? "" : "s"}</span>
        </div>
        <p class="page-subtitle">Monthly cash-flow reconciliation &amp; categorized transaction log</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm" id="led-expand-all">Expand All</button>
        <button class="btn btn-sm" id="led-collapse-all">Collapse All</button>
        <a class="btn btn-sm" href="/api/export/ledger?${fetchKey}">Export CSV</a>
      </div>
    </div>

    ${hiddenNotice}

    <div class="filter-bar">
      <div class="filter-group">
        <label class="filter-field">Account: <select id="led-acct">${acctOpts}</select></label>
        <label class="filter-field">From: <input type="date" id="led-from" value="${escapeHtml(ledState.startDate)}" /></label>
        <label class="filter-field">To: <input type="date" id="led-to" value="${escapeHtml(ledState.endDate)}" /></label>
        <div class="popover-wrap">
          <button type="button" class="btn btn-sm" id="led-cat-btn">${escapeHtml(catBtnLabel)} ▾</button>
          <div id="led-cat-menu" class="popover-menu ${ledState.catMenuOpen ? "" : "hidden"}">
            <div style="display:flex; justify-content:space-between; padding:4px 6px; border-bottom:1px solid var(--border); margin-bottom:4px;">
              <button type="button" class="btn btn-sm" id="led-cat-clear" style="padding:2px 8px; font-size:11px;">Clear (All)</button>
              <button type="button" class="btn btn-sm btn-primary" id="led-cat-apply" style="padding:2px 8px; font-size:11px;">Apply</button>
            </div>
            ${catMenuHtml}
          </div>
        </div>
        <label class="filter-field">Symbol: <input type="text" id="led-sym" placeholder="Filter by symbol…" value="${escapeHtml(ledState.symbol)}" style="width:125px;" /></label>
        <label class="filter-field">Search: <input type="text" id="led-search" placeholder="Description, symbol, amount…" value="${escapeHtml(ledState.search)}" style="width:190px;" /></label>
      </div>
    </div>

    <div class="kpi-grid-4">
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Total Inflows</span>
          <button type="button" class="info-btn ${ledState.openTips.has("inflows") ? "active" : ""}" data-ltip="inflows" title="${escapeHtml(inflowsTip)}" aria-label="Toggle total inflows explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value pos">${fmtMoney(k.total_inflows, { signed: true })}</span>
        <span class="kpi-sub">${k.inflows_count || 0} transactions</span>
        ${ledState.openTips.has("inflows") ? `<div class="breakdown-box"><div class="breakdown-note">${escapeHtml(inflowsTip)}</div></div>` : ""}
      </div>
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Total Expenses</span>
          <button type="button" class="info-btn ${ledState.openTips.has("expenses") ? "active" : ""}" data-ltip="expenses" title="${escapeHtml(expTip)}" aria-label="Toggle total expenses explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value ${Number(k.total_expenses || 0) < 0 ? "neg" : "muted"}">${fmtMoney(k.total_expenses)}</span>
        <span class="kpi-sub">${k.expenses_count || 0} transactions</span>
        ${ledState.openTips.has("expenses") ? `<div class="breakdown-box"><div class="breakdown-note">${escapeHtml(expTip)}</div></div>` : ""}
      </div>
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Capital Deployed</span>
          <button type="button" class="info-btn ${ledState.openTips.has("capital") ? "active" : ""}" data-ltip="capital" title="${escapeHtml(capTip)}" aria-label="Toggle capital deployed explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value warn-text">${fmtMoney(k.capital_deployed)}</span>
        <span class="kpi-sub">${k.capital_count || 0} transactions</span>
        ${ledState.openTips.has("capital") ? `<div class="breakdown-box"><div class="breakdown-note">${escapeHtml(capTip)}</div></div>` : ""}
      </div>
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Net Cash Movement</span>
          <button type="button" class="info-btn ${ledState.openTips.has("net") ? "active" : ""}" data-ltip="net" title="${escapeHtml(netTip)}" aria-label="Toggle net cash movement explanation">${IconInfo({ size: 16 })}</button>
        </div>
        <span class="kpi-value ${k.net_cash_movement >= 0 ? "pos" : "neg"}">${fmtMoney(k.net_cash_movement, { signed: true })}</span>
        <span class="kpi-sub">${k.total_entries || 0} transactions total</span>
        ${ledState.openTips.has("net") ? `<div class="breakdown-box"><div class="breakdown-note">${escapeHtml(netTip)}</div></div>` : ""}
      </div>
    </div>

    <div style="display:flex; flex-direction:column; gap:12px;">
      ${monthsHtml || `<div class="card empty-state">No ledger entries match your filter.</div>`}
    </div>
  `;

  const reloadLedger = async () => {
    try {
      await withPreservedFocus(root, () => renderLedger(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  const reloadLedgerPreserve = async () => {
    try {
      await withPreservedFocus(root, () => renderLedger(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelector("#led-acct").onchange = (e) => { state.accountId = e.target.value; reloadLedger(); };
  root.querySelector("#led-from").onchange = (e) => { ledState.startDate = e.target.value; reloadLedger(); };
  root.querySelector("#led-to").onchange = (e) => { ledState.endDate = e.target.value; reloadLedger(); };
  root.querySelector("#led-sym").oninput = (e) => {
    ledState.symbol = e.target.value.trim();
    clearTimeout(ledSearchTimer);
    ledSearchTimer = setTimeout(() => { if (isCurrent()) reloadLedgerPreserve(); }, 220);
  };
  root.querySelector("#led-search").oninput = (e) => {
    ledState.search = e.target.value.trim();
    clearTimeout(ledSearchTimer);
    ledSearchTimer = setTimeout(() => { if (isCurrent()) reloadLedgerPreserve(); }, 220);
  };

  const mc = root.querySelector("#led-manage-conn");
  if (mc) mc.onclick = (e) => { e.preventDefault(); switchTab("connections"); };

  const catBtn = root.querySelector("#led-cat-btn");
  const catMenu = root.querySelector("#led-cat-menu");
  const syncCatMenuAlign = () => {
    if (!catBtn || !catMenu) return;
    const rect = catBtn.getBoundingClientRect();
    const rightSpace = window.innerWidth - rect.left;
    catMenu.classList.toggle("align-right", rightSpace < 252 && rect.right > 252);
  };

  const closeCatMenu = () => {
    ledState.catMenuOpen = false;
    catMenu?.classList.add("hidden");
    detachLedgerPopoverListeners();
  };

  const attachCatListeners = () => {
    ledOutsideHandler = (e) => {
      if (state.tab !== "ledger" || !catMenu?.isConnected) {
        ledState.catMenuOpen = false;
        detachLedgerPopoverListeners();
        return;
      }
      if (!e.target.closest(".popover-wrap")) closeCatMenu();
    };
    ledEscHandler = (e) => {
      if (state.tab !== "ledger" || !catMenu?.isConnected) {
        ledState.catMenuOpen = false;
        detachLedgerPopoverListeners();
        return;
      }
      if (e.key === "Escape") closeCatMenu();
    };
    document.addEventListener("click", ledOutsideHandler);
    document.addEventListener("keydown", ledEscHandler);
  };

  detachLedgerPopoverListeners();
  if (ledState.catMenuOpen) {
    syncCatMenuAlign();
    attachCatListeners();
  }

  catBtn.onclick = (e) => {
    e.stopPropagation();
    ledState.catMenuOpen = !ledState.catMenuOpen;
    if (ledState.catMenuOpen) syncCatMenuAlign();
    catMenu.classList.toggle("hidden", !ledState.catMenuOpen);
    detachLedgerPopoverListeners();
    if (ledState.catMenuOpen) attachCatListeners();
  };
  root.querySelector("#led-cat-clear").onclick = () => {
    ledState.categories.clear();
    closeCatMenu();
    reloadLedger();
  };
  root.querySelector("#led-cat-apply").onclick = () => {
    ledState.categories = new Set(Array.from(root.querySelectorAll(".led-cat-cb:checked")).map((cb) => cb.value));
    closeCatMenu();
    reloadLedger();
  };

  root.querySelector("#led-expand-all").onclick = () => {
    ledState.collapsed.clear();
    withPreservedFocus(root, () => renderLedger(root, { reuseData: true }));
  };
  root.querySelector("#led-collapse-all").onclick = () => {
    (data.months || []).forEach((m) => ledState.collapsed.add(m.month_key));
    withPreservedFocus(root, () => renderLedger(root, { reuseData: true }));
  };

  root.querySelectorAll("button[data-ltip]").forEach((btn) => {
    btn.onclick = () => {
      const kName = btn.dataset.ltip;
      if (ledState.openTips.has(kName)) ledState.openTips.delete(kName);
      else ledState.openTips.add(kName);
      withPreservedFocus(root, () => renderLedger(root, { reuseData: true }));
    };
  });

  const monthsByKey = Object.fromEntries((data.months || []).map((m) => [m.month_key, m]));
  root.querySelectorAll("button[data-msum]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const m = monthsByKey[btn.dataset.msum];
      if (m) openMonthSummaryModal(m);
    };
  });

  root.querySelectorAll(".ledger-month-head").forEach((head) => {
    head.onclick = () => {
      const mk = head.dataset.mk;
      if (ledState.collapsed.has(mk)) ledState.collapsed.delete(mk);
      else ledState.collapsed.add(mk);
      withPreservedFocus(root, () => renderLedger(root, { reuseData: true }));
    };
  });

  root.querySelectorAll("button[data-addtag]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      openTagEditorModal(btn.dataset.addtag, [], reloadLedger);
    };
  });

  root.querySelectorAll("tr[data-txid]").forEach((tr) => {
    tr.onclick = (e) => {
      if (e.target.closest("[data-stop]")) return;
      openTransactionDetailModal(tr.dataset.txid, reloadLedger);
    };
  });
}
