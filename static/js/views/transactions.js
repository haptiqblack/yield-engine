import {
  apiFetch,
  beginViewRender,
  closeModal,
  escapeHtml,
  fmtDateShort,
  fmtMoney,
  fmtQty,
  openAddTransactionModal,
  openCsvImportModal,
  openModal,
  openTransactionDetailModal,
  showToast,
  state,
  switchTab,
  typeBadgeClass,
  withPreservedFocus,
} from "../app.js";
import { IconInfo } from "../icons.js";

const P2P_TYPE_OPTIONS = [
  { value: "all", label: "All Types" },
  { value: "Buy", label: "Buy" },
  { value: "Sell", label: "Sell" },
  { value: "Dividend", label: "Dividend" },
  { value: "Interest", label: "Interest" },
  { value: "Margin Interest", label: "Margin Interest" },
  { value: "Fees & Taxes", label: "Fees & Taxes" },
  { value: "Transfer", label: "Transfer" },
  { value: "Deposit", label: "Deposit" },
  { value: "Withdrawal", label: "Withdrawal" },
  { value: "Debit Card", label: "Debit Card" },
  { value: "Other", label: "Other" },
  { value: "Options", label: "Options" },
];

let txState = {
  type: "all",
  symbol: "",
  search: "",
  startDate: "",
  endDate: "",
  sortBy: "date",
  sortDir: "desc",
  limit: 50,
  showTotals: true,
  openTotalsTip: false,
};

const TX_TOTALS_TIP = "Type totals sum only the rows currently loaded below. Click 'Load 50 more' to include older rows, or use Cash Flow / Ledger for full-period totals.";

let lastFetch = { key: "", data: null };
let txSearchTimer = null;

export async function renderTransactions(root, { reuseData = false } = {}) {
  const qs = new URLSearchParams({
    account_id: state.accountId,
    type: txState.type,
    symbol: txState.symbol,
    search: txState.search,
    start_date: txState.startDate,
    end_date: txState.endDate,
    sort_by: txState.sortBy,
    sort_dir: txState.sortDir,
    limit: String(txState.limit),
  });
  const fetchKey = qs.toString();
  const { isCurrent } = beginViewRender("transactions");
  let data;
  if (reuseData && lastFetch.key === fetchKey && lastFetch.data) {
    data = lastFetch.data;
  } else {
    data = await apiFetch(`/api/transactions?${fetchKey}`);
    if (!isCurrent()) return;
    lastFetch = { key: fetchKey, data };
  }

  const acctOpts = `<option value="all">All Accounts</option>` +
    data.accounts.map((a) => `<option value="${escapeHtml(a.id)}" ${state.accountId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");

  const typeOpts = P2P_TYPE_OPTIONS
    .map((o) => `<option value="${escapeHtml(o.value)}" ${txState.type === o.value ? "selected" : ""}>${escapeHtml(o.label)}</option>`)
    .join("");

  const thSort = (col, label, isNum = false) => {
    const arrow = txState.sortBy === col ? (txState.sortDir === "asc" ? " ↑" : " ↓") : " ⇅";
    return `<th class="sortable ${isNum ? "num" : ""}" data-sort="${col}">${label}${arrow}</th>`;
  };

  const hiddenCount = (data.hidden_accounts || []).length;
  const hiddenNotice = hiddenCount > 0
    ? `<div class="muted" style="font-size:12px;">${hiddenCount} hidden account(s) are not shown here. <a href="#connections" style="color:var(--accent);" id="tx-manage-conn">Manage on Connections</a></div>`
    : "";

  const totalsChips = (data.totals_by_type || []).map((tb) => `
    <div class="totals-chip">
      <span class="badge ${typeBadgeClass(tb.type)}">${escapeHtml(tb.type)}</span>
      <span class="muted">(${tb.count} txs)</span>
      <strong class="num ${tb.total >= 0 ? "pos" : "neg"}">${fmtMoney(tb.total, { signed: true })}</strong>
    </div>
  `).join("");

  const rowsHtml = (data.transactions || []).map((t) => `
    <tr class="clickable" data-txid="${escapeHtml(t.id)}">
      <td>${fmtDateShort(t.date)}</td>
      <td><span class="badge ${typeBadgeClass(t.type)}">${escapeHtml(t.type)}</span></td>
      <td><strong>${escapeHtml(t.symbol || "—")}</strong></td>
      <td class="num">${t.strike ? fmtMoney(t.strike) : "—"}</td>
      <td>${t.expiration ? fmtDateShort(t.expiration) : "—"}</td>
      <td class="muted">${escapeHtml(t.account_name)}</td>
      <td class="desc-cell" title="${escapeHtml(t.description)}">${escapeHtml(t.description)}</td>
      <td class="num ${t.amount >= 0 ? "pos" : "neg"}"><strong>${fmtMoney(t.amount, { signed: true })}</strong></td>
      <td class="num">${t.quantity ? fmtQty(t.quantity) : "—"}</td>
      <td class="num">${t.fee ? fmtMoney(t.fee) : "—"}</td>
      <td class="num ${t.realized_pl !== null && t.realized_pl !== undefined ? (t.realized_pl >= 0 ? "pos" : "neg") : "muted"}">${t.realized_pl !== null && t.realized_pl !== undefined ? fmtMoney(t.realized_pl, { signed: true }) : "—"}</td>
      <td class="num">
        ${t.is_manual ? `<button class="btn btn-danger btn-sm" data-del="${escapeHtml(t.id)}" title="Delete manual transaction">✕</button>` : ""}
      </td>
    </tr>
  `).join("");

  const hasMore = data.loaded_count < data.total;

  root.innerHTML = `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">Transactions</h1>
          <span class="page-date-pill">${data.total} total</span>
        </div>
        <p class="page-subtitle">Complete brokerage activity across your connected accounts</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm" id="tx-stored-btn">View Stored History${hiddenCount ? ` (${hiddenCount})` : ""}</button>
        <button class="btn btn-primary btn-sm" id="tx-add-contrib-btn">+ Add Contribution</button>
        <button class="btn btn-sm" id="tx-add-btn">+ Add Transaction</button>
        <button class="btn btn-sm" id="tx-import-btn">Import CSV</button>
        <a class="btn btn-sm" href="/api/export/transactions?account_id=${encodeURIComponent(state.accountId)}">Export CSV</a>
      </div>
    </div>

    ${hiddenNotice}

    <div class="filter-bar">
      <div class="filter-group">
        <label class="filter-field">Account: <select id="tx-acct">${acctOpts}</select></label>
        <label class="filter-field">Type: <select id="tx-type">${typeOpts}</select></label>
        <label class="filter-field">Symbol: <input type="text" id="tx-sym" placeholder="Search symbol…" value="${escapeHtml(txState.symbol)}" style="width:120px;" /></label>
        <label class="filter-field">From: <input type="date" id="tx-from" value="${escapeHtml(txState.startDate)}" /></label>
        <label class="filter-field">To: <input type="date" id="tx-to" value="${escapeHtml(txState.endDate)}" /></label>
        <label class="filter-field">Search: <input type="text" id="tx-search" placeholder="Description…" value="${escapeHtml(txState.search)}" style="width:140px;" /></label>
      </div>
      <div style="display:flex; gap:8px;">
        <button class="btn btn-sm" id="tx-toggle-totals">${txState.showTotals ? "Hide Totals" : "Totals by Type"}</button>
        <button class="btn btn-sm" id="tx-clear">Reset</button>
      </div>
    </div>

    ${
      txState.showTotals && totalsChips
        ? `<div class="totals-strip">
            <div style="width:100%; display:flex; justify-content:space-between; align-items:center; gap:8px; font-size:12px;" class="muted">
              <span class="card-title-row">
                <strong>Totals by Type</strong> (${data.totals_by_type.length} types)
                <button type="button" class="info-btn ${txState.openTotalsTip ? "active" : ""}" id="tx-totals-tip" title="${escapeHtml(TX_TOTALS_TIP)}" aria-label="Toggle totals explanation">${IconInfo({ size: 16 })}</button>
              </span>
              <span>Loaded rows only (${data.loaded_count})</span>
            </div>
            ${txState.openTotalsTip ? `<div class="breakdown-box" style="width:100%; margin-top:2px;"><div class="breakdown-note">${escapeHtml(TX_TOTALS_TIP)}</div></div>` : ""}
            ${totalsChips}
          </div>`
        : ""
    }

    <div class="card" style="padding:0; overflow:hidden;">
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              ${thSort("date", "Date")}
              ${thSort("type", "Type")}
              ${thSort("symbol", "Symbol")}
              <th class="num">Strike</th>
              <th>Exp</th>
              <th>Account</th>
              <th>Description</th>
              ${thSort("amount", "Amount", true)}
              ${thSort("quantity", "Units", true)}
              <th class="num">Fee</th>
              <th class="num">P/L</th>
              <th class="num"></th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || `<tr><td colspan="12" class="empty-state">No transactions found.</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="pagination" style="padding:12px 16px;">
        <span class="muted" style="font-size:12px;">Showing ${data.loaded_count} of ${data.total}</span>
        ${hasMore ? `<button class="btn btn-sm" id="tx-load-more">Load 50 More</button>` : ""}
      </div>
    </div>
  `;

  const reloadTx = async () => {
    try {
      await withPreservedFocus(root, () => renderTransactions(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  const reloadTxPreserve = async () => {
    try {
      await withPreservedFocus(root, () => renderTransactions(root));
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  root.querySelector("#tx-acct").onchange = (e) => { state.accountId = e.target.value; txState.limit = 50; reloadTx(); };
  root.querySelector("#tx-type").onchange = (e) => { txState.type = e.target.value; txState.limit = 50; reloadTx(); };
  root.querySelector("#tx-sym").oninput = (e) => {
    txState.symbol = e.target.value.trim();
    txState.limit = 50;
    clearTimeout(txSearchTimer);
    txSearchTimer = setTimeout(() => { if (isCurrent()) reloadTxPreserve(); }, 220);
  };
  root.querySelector("#tx-from").onchange = (e) => { txState.startDate = e.target.value; txState.limit = 50; reloadTx(); };
  root.querySelector("#tx-to").onchange = (e) => { txState.endDate = e.target.value; txState.limit = 50; reloadTx(); };
  root.querySelector("#tx-search").oninput = (e) => {
    txState.search = e.target.value.trim();
    txState.limit = 50;
    clearTimeout(txSearchTimer);
    txSearchTimer = setTimeout(() => { if (isCurrent()) reloadTxPreserve(); }, 220);
  };
  root.querySelector("#tx-toggle-totals").onclick = () => {
    txState.showTotals = !txState.showTotals;
    withPreservedFocus(root, () => renderTransactions(root, { reuseData: true }));
  };
  root.querySelector("#tx-clear").onclick = () => {
    clearTimeout(txSearchTimer);
    txState = { type: "all", symbol: "", search: "", startDate: "", endDate: "", sortBy: "date", sortDir: "desc", limit: 50, showTotals: true, openTotalsTip: false };
    reloadTx();
  };

  root.querySelector("#tx-add-contrib-btn").onclick = () => openAddTransactionModal("Contribution", data.accounts, reloadTx);
  root.querySelector("#tx-add-btn").onclick = () => openAddTransactionModal("Stock Purchase", data.accounts, reloadTx);
  root.querySelector("#tx-import-btn").onclick = () => openCsvImportModal(data.accounts, reloadTx);

  root.querySelector("#tx-stored-btn").onclick = () => {
    const hidden = data.hidden_accounts || [];
    const listHtml = hidden.length
      ? hidden.map((h) => `
          <div style="display:flex; justify-content:space-between; padding:8px 10px; border:1px solid var(--border); border-radius:8px;">
            <span><strong>${escapeHtml(h.name)}</strong> <span class="muted">(${escapeHtml(h.institution || "Brokerage")})</span></span>
            <span class="badge badge-gray">Hidden</span>
          </div>
        `).join("")
      : `<div class="muted" style="font-size:13px;">No hidden accounts synced yet. Connect SimpleFIN on Connections to view all linked brokerage accounts.</div>`;
    openModal(
      "Stored Account History",
      `
        <p class="muted" style="margin:0; font-size:13px;">Hidden accounts excluded from the active portfolio view:</p>
        <div style="display:flex; flex-direction:column; gap:8px;">${listHtml}</div>
        <div style="display:flex; justify-content:flex-end;">
          <button class="btn btn-sm" id="stored-go-conn">Manage on Connections</button>
        </div>
      `,
      (b) => {
        b.querySelector("#stored-go-conn").onclick = () => {
          closeModal();
          switchTab("connections");
        };
      }
    );
  };

  const mc = root.querySelector("#tx-manage-conn");
  if (mc) mc.onclick = (e) => { e.preventDefault(); switchTab("connections"); };

  const lm = root.querySelector("#tx-load-more");
  if (lm) lm.onclick = () => { txState.limit += 50; reloadTxPreserve(); };

  root.querySelectorAll("th.sortable").forEach((th) => {
    th.onclick = () => {
      const col = th.dataset.sort;
      if (txState.sortBy === col) {
        txState.sortDir = txState.sortDir === "asc" ? "desc" : "asc";
      } else {
        txState.sortBy = col;
        txState.sortDir = "desc";
      }
      reloadTxPreserve();
    };
  });

  const totTip = root.querySelector("#tx-totals-tip");
  if (totTip) {
    totTip.onclick = () => {
      txState.openTotalsTip = !txState.openTotalsTip;
      withPreservedFocus(root, () => renderTransactions(root, { reuseData: true }));
    };
  }

  root.querySelectorAll("tr[data-txid]").forEach((tr) => {
    tr.onclick = () => openTransactionDetailModal(tr.dataset.txid, reloadTx);
  });

  root.querySelectorAll("button[data-del]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await apiFetch(`/api/transactions/${encodeURIComponent(btn.dataset.del)}`, { method: "DELETE" });
        showToast("Deleted transaction.", "info");
        reloadTx();
      } catch (err) {
        showToast(err.message, "error");
      }
    };
  });
}
