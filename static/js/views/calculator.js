// Paycheck Allocation Calculator & ETF Watchlist view

import {
  apiFetch,
  beginViewRender,
  closeModal,
  escapeHtml,
  fmtMoney,
  fmtPct,
  fmtQty,
  fmtRelativeTime,
  openModal,
  openPositionModal,
  showToast,
  state,
} from "../app.js";
import { hideTooltip, showTooltip } from "../charts.js";
import {
  IconArrowsClockwise,
  IconCaretDown,
  IconClock,
  IconLockSimple,
  IconLockSimpleOpen,
  IconX,
} from "../icons.js";

let closeWlCatMenuCleanup = null;

const calcState = {
  data: null,
  watchlistTab: "dividends", // dividends | growth | all
  watchlistCategory: "all",
  watchlistSearch: "",
  sortCol: "pct_from_high",
  sortDir: "asc",
  refreshing: false,
  saveTimer: null,
  saveStatus: "",
  autoRefreshedOnce: false,
  pendingFocusKey: null, // "bucketId:SYMBOL"
  divPeriod: localStorage.getItem("ye_calc_div_period") === "month" ? "month" : "year",
};

const QUICK_BUCKET_PRESETS = [
  { name: "T-Bill Collateral", weight: 10, color: "#34c77b" },
  { name: "Cash Reserve", weight: 10, color: "#a59ad1" },
  { name: "Core Growth", weight: 20, color: "#8ddcdc" },
  { name: "High Yield", weight: 50, color: "#8ddcdc" },
];

function normalizeSymbolInput(raw) {
  let s = String(raw || "").trim().toUpperCase();
  if (!s) return "";
  if (s.includes(":")) s = s.split(":", 2)[1].trim();
  return s.replace(/[^A-Z0-9.\-]/g, "").slice(0, 16);
}

function isNearHundred(val) {
  return Math.abs(Number(val || 0) - 100) < 0.05;
}

function formatWeightInputVal(val) {
  const num = Math.max(0, Math.round(Number(val || 0) * 100) / 100);
  return String(num);
}

function getQuote(sym) {
  return (calcState.data?.quotes || {})[sym] || {};
}

const LOCK_ICON_SVG = IconLockSimple({ size: 14 });
const UNLOCK_ICON_SVG = IconLockSimpleOpen({ size: 14 });

function getAssetTypes() {
  return calcState.data?.config?.asset_types || [];
}

function getTypeColor(typeName) {
  if (!typeName) return "#64748b";
  const found = getAssetTypes().find((t) => t.name === typeName);
  return found?.color || "#64748b";
}

function getSymbolType(sym) {
  const wl = calcState.data?.config?.watchlist || {};
  for (const grp of ["dividends", "growth"]) {
    const item = (wl[grp] || []).find((x) => x.symbol === sym);
    if (item && item.category !== undefined) return item.category || "";
  }
  return (calcState.data?.config?.asset_type_map || {})[sym] || "";
}

function setSymbolType(sym, typeName) {
  const cfg = calcState.data?.config;
  if (!cfg) return;
  const clean = String(typeName || "").trim();
  if (!cfg.asset_type_map || typeof cfg.asset_type_map !== "object") {
    cfg.asset_type_map = {};
  }
  if (clean) cfg.asset_type_map[sym] = clean;
  else delete cfg.asset_type_map[sym];

  for (const grp of ["dividends", "growth"]) {
    (cfg.watchlist?.[grp] || []).forEach((item) => {
      if (item.symbol === sym) item.category = clean;
    });
  }
}

function renderTypePillHtml(typeName, extraClass = "") {
  if (!typeName) return "";
  const color = getTypeColor(typeName);
  return `<span class="badge calc-type-pill ${extraClass}" style="--type-color:${escapeHtml(color)};">${escapeHtml(typeName)}</span>`;
}

function formatDivCellHtml(annualDollars, annualYieldPct, period, label = "yield") {
  if (!annualYieldPct || annualYieldPct <= 0) return `<span class="muted">—</span>`;
  if (period === "month") {
    const amt = Number(annualDollars || 0) / 12;
    const yld = Number(annualYieldPct || 0) / 12;
    return `<span class="pos">+${fmtMoney(amt)}/mo</span><span class="ticker-sub">${yld.toFixed(2)}%/mo ${label}</span>`;
  }
  return `<span class="pos">+${fmtMoney(annualDollars)}/yr</span><span class="ticker-sub">${Number(annualYieldPct).toFixed(2)}%/yr ${label}</span>`;
}

function ensureSymbolInWatchlist(sym, bucket) {
  const cfg = calcState.data?.config;
  if (!cfg?.watchlist) return false;
  const wlDiv = cfg.watchlist.dividends || [];
  const wlGro = cfg.watchlist.growth || [];
  if (wlDiv.some((x) => x.symbol === sym) || wlGro.some((x) => x.symbol === sym)) {
    return false;
  }
  const isGrowthBucket = bucket?.id === "growth" || String(bucket?.name || "").toLowerCase().includes("growth");
  const targetGrp = isGrowthBucket ? "growth" : "dividends";
  const q = getQuote(sym);
  const posMatch = (calcState.data?.portfolio_symbols || []).find((p) => p.symbol === sym);
  const name = q.name || posMatch?.name || sym;
  cfg.watchlist[targetGrp].push({
    symbol: sym,
    name,
    expense_ratio: null,
    category: getSymbolType(sym) || "",
    est_yield: null,
  });
  return true;
}

function computeSummary(cfg, quotes) {
  const paycheck = Math.max(0, Number(cfg?.paycheck_amount || 0));
  const buckets = cfg?.buckets || [];
  const checkedSet = new Set(cfg?.checklist?.checked_keys || []);

  const bucketWeightSum = buckets.reduce((acc, b) => acc + Number(b.weight_pct || 0), 0);
  let totalAllocated = 0;
  let totalAnnualDivLift = 0;
  let totalOrders = 0;
  let checkedOrders = 0;
  let boughtDollars = 0;

  const bucketDetails = buckets.map((b) => {
    const bWeight = Math.max(0, Number(b.weight_pct || 0));
    const bDollars = paycheck * (bWeight / 100);
    const assetWeightSum = (b.assets || []).reduce((acc, a) => acc + Number(a.weight_pct || 0), 0);

    let bDivLift = 0;
    let bAllocated = 0;
    const assets = (b.assets || []).map((a) => {
      const w = Math.max(0, Number(a.weight_pct || 0));
      const spend = bDollars * (w / 100);
      const paycheckPct = (bWeight * w) / 100;
      const q = quotes[a.symbol] || {};
      const price = q.price !== null && q.price !== undefined && Number(q.price) > 0 ? Number(q.price) : null;
      const estShares = price ? spend / price : null;
      const fwdYield = q.forward_yield !== null && q.forward_yield !== undefined && Number(q.forward_yield) > 0
        ? Number(q.forward_yield)
        : null;
      const divLift = fwdYield ? spend * (fwdYield / 100) : 0;
      const checkKey = `${b.id}:${a.symbol}`;
      const checked = checkedSet.has(checkKey);

      bAllocated += spend;
      bDivLift += divLift;
      totalOrders += 1;
      if (checked) {
        checkedOrders += 1;
        boughtDollars += spend;
      }

      return {
        symbol: a.symbol,
        weight_pct: w,
        locked: Boolean(a.locked),
        paycheck_pct: paycheckPct,
        spend,
        price,
        estShares,
        fwdYield,
        divLift,
        checked,
        checkKey,
        quote: q,
      };
    });

    totalAllocated += bAllocated;
    totalAnnualDivLift += bDivLift;

    return {
      ...b,
      weight_pct: bWeight,
      dollars: bDollars,
      allocatedDollars: bAllocated,
      assetWeightSum,
      divLift: bDivLift,
      blendedYield: bAllocated > 0 ? (bDivLift / bAllocated) * 100 : 0,
      assets,
    };
  });

  const allocatedPctOfPaycheck = paycheck > 0 ? (totalAllocated / paycheck) * 100 : 0;
  const unallocated = paycheck - totalAllocated;
  const blendedYield = totalAllocated > 0 ? (totalAnnualDivLift / totalAllocated) * 100 : 0;

  return {
    paycheck,
    bucketWeightSum,
    totalAllocated,
    allocatedPctOfPaycheck,
    unallocated,
    totalAnnualDivLift,
    totalMonthlyDivLift: totalAnnualDivLift / 12,
    blendedYield,
    totalOrders,
    checkedOrders,
    boughtDollars,
    bucketDetails,
  };
}

function distributeRemaining(pool, remaining) {
  if (!Array.isArray(pool) || pool.length === 0) return;
  const target = Math.max(0, Math.round(Number(remaining || 0) * 100) / 100);
  if (pool.length === 1) {
    pool[0].weight_pct = target;
    return;
  }
  const poolSum = pool.reduce((acc, item) => acc + Math.max(0, Number(item.weight_pct || 0)), 0);
  if (poolSum <= 0) {
    const even = Math.floor((target / pool.length) * 100) / 100;
    pool.forEach((item, idx) => {
      item.weight_pct = idx === 0 ? Math.round((target - even * (pool.length - 1)) * 100) / 100 : even;
    });
    return;
  }
  let running = 0;
  let maxIdx = 0;
  let maxVal = -1;
  pool.forEach((item, idx) => {
    const cur = Math.max(0, Number(item.weight_pct || 0));
    if (cur > maxVal) {
      maxVal = cur;
      maxIdx = idx;
    }
    const scaled = Math.round((cur / poolSum) * target * 100) / 100;
    item.weight_pct = scaled;
    running += scaled;
  });
  const residual = Math.round((target - running) * 100) / 100;
  if (residual !== 0) {
    pool[maxIdx].weight_pct = Math.max(0, Math.round((pool[maxIdx].weight_pct + residual) * 100) / 100);
  }
}

function normalizeWeightsList(items) {
  if (!items || items.length === 0) return;
  distributeRemaining(items, 100);
}

function rebalanceBuckets(buckets, changedBucketId, rawWeight) {
  if (!Array.isArray(buckets) || buckets.length === 0) return;
  const clamped = Math.max(0, Math.min(100, Math.round(Number(rawWeight || 0) * 100) / 100));
  if (buckets.length === 1) {
    buckets[0].weight_pct = 100;
    return;
  }
  const changed = buckets.find((b) => b.id === changedBucketId) || buckets[0];
  const others = buckets.filter((b) => b !== changed);
  changed.weight_pct = clamped;
  const remaining = Math.max(0, Math.round((100 - clamped) * 100) / 100);
  distributeRemaining(others, remaining);
}

function rebalanceBucketAssets(bucket, changedSymbol, rawWeight) {
  const assets = bucket?.assets || [];
  if (assets.length === 0) return { constrained: false, reason: null, clamped: 0, maxAllowed: 100 };
  if (assets.length === 1) {
    assets[0].weight_pct = 100;
    return { constrained: true, reason: "single_asset", clamped: 100, maxAllowed: 100 };
  }
  const changed = assets.find((a) => a.symbol === changedSymbol) || assets[0];
  const lockedOthers = assets.filter((a) => a !== changed && a.locked);
  const unlockedOthers = assets.filter((a) => a !== changed && !a.locked);
  const lockedSum = Math.round(lockedOthers.reduce((acc, a) => acc + Math.max(0, Number(a.weight_pct || 0)), 0) * 100) / 100;
  const maxAllowed = Math.max(0, Math.round((100 - lockedSum) * 100) / 100);

  if (unlockedOthers.length === 0) {
    changed.weight_pct = maxAllowed;
    return { constrained: true, reason: "all_others_locked", clamped: maxAllowed, maxAllowed };
  }

  const desired = Math.round(Number(rawWeight || 0) * 100) / 100;
  const clamped = Math.max(0, Math.min(maxAllowed, desired));
  changed.weight_pct = clamped;
  const remaining = Math.max(0, Math.round((100 - lockedSum - clamped) * 100) / 100);
  distributeRemaining(unlockedOthers, remaining);
  return { constrained: clamped !== desired, reason: clamped !== desired ? "locked_cap" : null, clamped, maxAllowed };
}

function rebalanceRemainingAfterDelete(assets) {
  if (!Array.isArray(assets) || assets.length === 0) return;
  if (assets.length === 1) {
    assets[0].weight_pct = 100;
    return;
  }
  const unlocked = assets.filter((a) => !a.locked);
  const lockedSum = assets.filter((a) => a.locked).reduce((acc, a) => acc + Math.max(0, Number(a.weight_pct || 0)), 0);
  if (unlocked.length > 0 && lockedSum <= 100) {
    distributeRemaining(unlocked, Math.round((100 - lockedSum) * 100) / 100);
  } else {
    distributeRemaining(assets, 100);
  }
}

function syncAssetInputsDom(root, bucket, skipSymbol = null) {
  if (!root || !bucket) return;
  (bucket.assets || []).forEach((a) => {
    if (a.symbol === skipSymbol) return;
    const key = `${bucket.id}:${a.symbol}`;
    const inp = root.querySelector(`[data-asset-weight="${CSS.escape(key)}"]`);
    if (inp) inp.value = formatWeightInputVal(a.weight_pct);
  });
}

function buildSliderLabelsHtml(b0, b1, paycheck) {
  const d0 = paycheck * (Number(b0.weight_pct || 0) / 100);
  const d1 = paycheck * (Number(b1.weight_pct || 0) / 100);
  return {
    left: `<i style="background:${escapeHtml(b0.color)}"></i>${escapeHtml(b0.name)} <strong>${formatWeightInputVal(b0.weight_pct)}%</strong> <span class="muted">(${fmtMoney(d0)})</span>`,
    right: `<span class="muted">(${fmtMoney(d1)})</span> <strong>${formatWeightInputVal(b1.weight_pct)}%</strong> ${escapeHtml(b1.name)}<i style="background:${escapeHtml(b1.color)}"></i>`,
  };
}

function syncBucketControlsDom(root, skipInputBucketId = null) {
  if (!root || !calcState.data) return;
  const buckets = calcState.data.config.buckets || [];
  const paycheck = Math.max(0, Number(calcState.data.config.paycheck_amount || 0));

  buckets.forEach((b) => {
    if (b.id === skipInputBucketId) return;
    const inp = root.querySelector(`[data-bucket-weight="${CSS.escape(b.id)}"]`);
    if (inp) inp.value = formatWeightInputVal(b.weight_pct);
  });

  if (buckets.length === 2) {
    const [b0, b1] = buckets;
    const slider = root.querySelector("#calc-split-slider");
    if (slider) {
      if (document.activeElement !== slider) {
        slider.value = String(b0.weight_pct);
      }
      slider.style.setProperty("--split-pct", `${b0.weight_pct}%`);
      slider.style.setProperty("--left-color", b0.color);
      slider.style.setProperty("--right-color", b1.color);
    }
    const labels = buildSliderLabelsHtml(b0, b1, paycheck);
    const leftEl = root.querySelector("#calc-slider-left-lbl");
    const rightEl = root.querySelector("#calc-slider-right-lbl");
    if (leftEl) leftEl.innerHTML = labels.left;
    if (rightEl) rightEl.innerHTML = labels.right;
  }
}

function buildSplitBarHtml(summary) {
  const buckets = summary.bucketDetails || [];
  if (buckets.length === 2) {
    const [b0, b1] = buckets;
    const labels = buildSliderLabelsHtml(b0, b1, summary.paycheck);
    return `
      <div class="calc-dual-slider-wrap">
        <div class="calc-dual-slider-labels">
          <span class="calc-split-leg-item" id="calc-slider-left-lbl">${labels.left}</span>
          <span class="calc-split-leg-item" id="calc-slider-right-lbl">${labels.right}</span>
        </div>
        <input
          type="range"
          id="calc-split-slider"
          class="calc-split-slider"
          min="0"
          max="100"
          step="1"
          value="${b0.weight_pct}"
          style="--split-pct:${b0.weight_pct}%; --left-color:${escapeHtml(b0.color)}; --right-color:${escapeHtml(b1.color)};"
          aria-label="Split between ${escapeHtml(b0.name)} and ${escapeHtml(b1.name)}"
        />
      </div>
    `;
  }
  const totalW = Math.max(100, summary.bucketWeightSum || 0);
  const segs = buckets
    .filter((b) => b.weight_pct > 0)
    .map((b) => {
      const widthPct = Math.max(2, (b.weight_pct / totalW) * 100);
      return `<span class="calc-split-seg" style="width:${widthPct.toFixed(2)}%; background:${escapeHtml(b.color)};" title="${escapeHtml(b.name)}: ${b.weight_pct.toFixed(1)}% (${fmtMoney(b.dollars)})"></span>`;
    })
    .join("");
  const legend = buckets
    .map((b) => `<span class="calc-split-leg-item"><i style="background:${escapeHtml(b.color)}"></i>${escapeHtml(b.name)} <strong>${b.weight_pct.toFixed(1)}%</strong></span>`)
    .join("");
  return `
    <div class="calc-split-bar">${segs || `<span class="calc-split-seg" style="width:100%; background:var(--border-strong);"></span>`}</div>
    <div class="calc-split-legend">${legend}</div>
  `;
}

function renderStatusBadgeHtml(sumVal) {
  const rounded = Number(sumVal || 0).toFixed(1);
  if (isNearHundred(sumVal)) {
    return `<span class="badge badge-green">${rounded}%</span>`;
  }
  const cls = sumVal > 100 ? "badge-red" : "badge-amber";
  return `<span class="badge ${cls}">${rounded}% (Target 100%)</span>`;
}

function updateComputedDom(root) {
  if (!root || !calcState.data) return;
  const cfg = calcState.data.config;
  const quotes = calcState.data.quotes || {};
  const summary = computeSummary(cfg, quotes);

  const elAllocVal = root.querySelector("#calc-kpi-allocated-val");
  const elAllocSub = root.querySelector("#calc-kpi-allocated-sub");
  if (elAllocVal) elAllocVal.textContent = fmtMoney(summary.totalAllocated);
  if (elAllocSub) {
    const diff = summary.unallocated;
    if (Math.abs(diff) < 0.05) {
      elAllocSub.innerHTML = `<span class="pos">${summary.allocatedPctOfPaycheck.toFixed(1)}% of paycheck — Balanced</span>`;
    } else if (diff > 0) {
      elAllocSub.innerHTML = `<span class="warn-text">${summary.allocatedPctOfPaycheck.toFixed(1)}% (${fmtMoney(diff)} unallocated)</span>`;
    } else {
      elAllocSub.innerHTML = `<span class="neg">${summary.allocatedPctOfPaycheck.toFixed(1)}% (Over by ${fmtMoney(Math.abs(diff))})</span>`;
    }
  }

  const period = calcState.divPeriod === "month" ? "month" : "year";
  const elDivLbl = root.querySelector("#calc-kpi-div-lbl");
  const elDivVal = root.querySelector("#calc-kpi-div-val");
  const elDivSub = root.querySelector("#calc-kpi-div-sub");
  if (elDivLbl) elDivLbl.textContent = period === "month" ? "Est. Monthly Dividend Lift" : "Est. Annual Dividend Lift";
  if (elDivVal) {
    elDivVal.textContent = period === "month"
      ? `+${fmtMoney(summary.totalMonthlyDivLift)}/mo`
      : `+${fmtMoney(summary.totalAnnualDivLift)}/yr`;
  }
  if (elDivSub) {
    elDivSub.textContent = period === "month"
      ? `+${fmtMoney(summary.totalAnnualDivLift)}/yr (${(summary.blendedYield / 12).toFixed(2)}%/mo blended yield)`
      : `+${fmtMoney(summary.totalMonthlyDivLift)}/mo (${summary.blendedYield.toFixed(2)}%/yr blended yield)`;
  }
  root.querySelectorAll("[data-div-col-head]").forEach((th) => {
    th.textContent = `Est. Div Lift (${period === "month" ? "/mo" : "/yr"})`;
  });

  const elChkVal = root.querySelector("#calc-kpi-check-val");
  const elChkSub = root.querySelector("#calc-kpi-check-sub");
  const elChkBar = root.querySelector("#calc-kpi-check-bar");
  if (elChkVal) elChkVal.textContent = `${summary.checkedOrders} / ${summary.totalOrders}`;
  if (elChkSub) elChkSub.textContent = `${fmtMoney(summary.boughtDollars)} of ${fmtMoney(summary.totalAllocated)} deployed`;
  if (elChkBar) {
    const pct = summary.totalOrders > 0 ? (summary.checkedOrders / summary.totalOrders) * 100 : 0;
    elChkBar.style.width = `${Math.min(100, pct).toFixed(1)}%`;
  }

  const elSplitWrap = root.querySelector("#calc-split-wrap");
  if (summary.bucketDetails.length === 2 && root.querySelector("#calc-split-slider")) {
    syncBucketControlsDom(root, "__preserve_all_inputs__");
  } else if (elSplitWrap) {
    elSplitWrap.innerHTML = buildSplitBarHtml(summary);
  }

  const elBucketSumBadge = root.querySelector("#calc-bucket-sum-badge");
  const elBucketNormBtn = root.querySelector("#calc-bucket-norm-btn");
  if (elBucketSumBadge) elBucketSumBadge.innerHTML = renderStatusBadgeHtml(summary.bucketWeightSum);
  if (elBucketNormBtn) elBucketNormBtn.classList.toggle("hidden", isNearHundred(summary.bucketWeightSum));

  summary.bucketDetails.forEach((b) => {
    const chipBudget = root.querySelector(`[data-chip-budget="${CSS.escape(b.id)}"]`);
    if (chipBudget) chipBudget.textContent = fmtMoney(b.dollars);

    const cardBudget = root.querySelector(`[data-card-budget="${CSS.escape(b.id)}"]`);
    if (cardBudget) cardBudget.textContent = `${b.weight_pct.toFixed(1)}% (${fmtMoney(b.dollars)})`;

    const cardSumBadge = root.querySelector(`[data-card-sumbadge="${CSS.escape(b.id)}"]`);
    if (cardSumBadge) cardSumBadge.innerHTML = renderStatusBadgeHtml(b.assetWeightSum);

    const cardNormBtn = root.querySelector(`[data-card-norm="${CSS.escape(b.id)}"]`);
    if (cardNormBtn) cardNormBtn.classList.toggle("hidden", isNearHundred(b.assetWeightSum));

    const totPct = root.querySelector(`[data-card-totpct="${CSS.escape(b.id)}"]`);
    if (totPct) totPct.textContent = `${b.assetWeightSum.toFixed(1)}%`;

    const totSpend = root.querySelector(`[data-card-totspend="${CSS.escape(b.id)}"]`);
    if (totSpend) totSpend.textContent = fmtMoney(b.allocatedDollars);

    const totDiv = root.querySelector(`[data-card-totdiv="${CSS.escape(b.id)}"]`);
    if (totDiv) {
      totDiv.innerHTML = b.divLift > 0
        ? formatDivCellHtml(b.divLift, b.blendedYield, period, "blended")
        : `<span class="muted">—</span>`;
    }

    b.assets.forEach((a) => {
      const sel = `[data-row-key="${CSS.escape(a.checkKey)}"]`;
      const row = root.querySelector(sel);
      if (!row) return;
      row.classList.toggle("calc-row-checked", a.checked);

      const elPayPct = row.querySelector("[data-cell-paypct]");
      if (elPayPct) elPayPct.textContent = `${a.paycheck_pct.toFixed(1)}% of paycheck`;

      const elSpend = row.querySelector("[data-cell-spend]");
      if (elSpend) elSpend.textContent = fmtMoney(a.spend);

      const elShares = row.querySelector("[data-cell-shares]");
      if (elShares) {
        elShares.innerHTML = a.price
          ? `<strong>${fmtQty(a.estShares)} sh</strong><span class="ticker-sub">@ ${fmtMoney(a.price)}</span>`
          : `<span class="muted">—</span>`;
      }

      const elDiv = row.querySelector("[data-cell-div]");
      if (elDiv) {
        elDiv.innerHTML = formatDivCellHtml(a.divLift, a.fwdYield, period, "yield");
      }
    });
  });
}

function setSaveStatus(root, text) {
  calcState.saveStatus = text;
  const el = root?.querySelector("#calc-save-status");
  if (el) el.textContent = text;
}

function scheduleSaveConfig(root) {
  if (calcState.saveTimer) clearTimeout(calcState.saveTimer);
  setSaveStatus(root, "Saving…");
  calcState.saveTimer = setTimeout(async () => {
    calcState.saveTimer = null;
    try {
      const res = await apiFetch("/api/calculator/config", {
        method: "PUT",
        body: { ...calcState.data.config, account_id: state.accountId },
      });
      if (calcState.data) {
        calcState.data.quotes = res.quotes || calcState.data.quotes;
        calcState.data.portfolio_symbols = res.portfolio_symbols || calcState.data.portfolio_symbols;
        calcState.data.watchlist_last_updated = res.watchlist_last_updated;
      }
      setSaveStatus(root, "Saved");
    } catch (err) {
      setSaveStatus(root, "Save failed");
      showToast(err.message, "error");
    }
  }, 450);
}

async function saveConfigNow(root, { rerender = true } = {}) {
  if (calcState.saveTimer) {
    clearTimeout(calcState.saveTimer);
    calcState.saveTimer = null;
  }
  setSaveStatus(root, "Saving…");
  try {
    const res = await apiFetch("/api/calculator/config", {
      method: "PUT",
      body: { ...calcState.data.config, account_id: state.accountId },
    });
    calcState.data = res;
    calcState.saveStatus = "Saved";
    if (rerender && (state.tab === "allocator" || state.tab === "watchlist" || state.tab === "calculator")) {
      await renderCalculator(root, { reuseData: true });
    } else {
      setSaveStatus(root, "Saved");
    }
  } catch (err) {
    setSaveStatus(root, "Save failed");
    showToast(err.message, "error");
  }
}

async function refreshWatchlistMetrics(root, symbols = null, { silent = false } = {}) {
  if (calcState.refreshing) return;
  calcState.refreshing = true;
  const btn = root?.querySelector("#calc-refresh-btn");
  if (btn) {
    btn.disabled = true;
    btn.querySelector(".icon-sync")?.classList.add("spin");
  }
  try {
    const res = await apiFetch("/api/calculator/watchlist/refresh", {
      method: "POST",
      body: {
        symbols: Array.isArray(symbols) && symbols.length > 0 ? symbols : null,
        account_id: state.accountId,
      },
    });
    calcState.data = res;
    if (!silent) {
      const failNote = res.failed?.length ? ` (${res.failed.length} skipped)` : "";
      showToast(`Refreshed ${res.updated} ETF quotes & 52W metrics${failNote}.`, res.failed?.length ? "warn" : "success");
    }
    if (state.tab === "allocator" || state.tab === "watchlist" || state.tab === "calculator") {
      await renderCalculator(root, { reuseData: true });
    }
  } catch (err) {
    if (!silent) showToast(`Quote refresh failed: ${err.message}`, "error");
  } finally {
    calcState.refreshing = false;
    const b2 = root?.querySelector("#calc-refresh-btn");
    if (b2) {
      b2.disabled = false;
      b2.querySelector(".icon-sync")?.classList.remove("spin");
    }
  }
}

function buildSparklineSvg(points) {
  if (!Array.isArray(points) || points.length < 2) {
    return `<span class="muted" style="font-size:11px;">No 1Y data</span>`;
  }
  const vals = points.map((p) => Number(p.close)).filter((v) => !Number.isNaN(v) && v > 0);
  if (vals.length < 2) {
    return `<span class="muted" style="font-size:11px;">No 1Y data</span>`;
  }
  const w = 96;
  const h = 26;
  const pad = 2;
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = maxV - minV || 1;
  const stepX = (w - pad * 2) / (vals.length - 1);
  const coords = vals.map((v, i) => {
    const x = pad + i * stepX;
    const y = pad + (h - pad * 2) * (1 - (v - minV) / span);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const first = vals[0];
  const last = vals[vals.length - 1];
  const stroke = last >= first ? "#34c77b" : "#e55b5b";
  const pct = first > 0 ? ((last - first) / first) * 100 : 0;
  const startDate = points[0]?.date || "";
  const endDate = points[points.length - 1]?.date || "";
  return `
    <svg class="calc-sparkline" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"
      data-spark-start="${escapeHtml(startDate)}"
      data-spark-end="${escapeHtml(endDate)}"
      data-spark-first="${first}"
      data-spark-last="${last}"
      data-spark-pct="${pct.toFixed(2)}"
      aria-label="52-week trend ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%">
      <polyline fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${coords.join(" ")}" />
    </svg>
  `;
}

function buildRangeBarHtml(price, low, high) {
  if (!price || !low || !high || high <= low) {
    return `<span class="muted">—</span>`;
  }
  const posPct = Math.max(0, Math.min(100, ((price - low) / (high - low)) * 100));
  return `
    <div class="calc-range-wrap" title="52W Low ${fmtMoney(low)}, High ${fmtMoney(high)}">
      <div class="calc-range-track">
        <div class="calc-range-fill" style="width:${posPct.toFixed(1)}%"></div>
        <div class="calc-range-dot" style="left:${posPct.toFixed(1)}%"></div>
      </div>
      <div class="calc-range-labels">
        <span>${fmtMoney(low)}</span>
        <span>${fmtMoney(high)}</span>
      </div>
    </div>
  `;
}

function openAddBucketModal(root) {
  const palette = calcState.data?.bucket_palette || ["#8ddcdc", "#34c77b", "#a59ad1", "#e2a93b", "#e55b5b"];
  let chosenColor = palette[calcState.data.config.buckets.length % palette.length];
  openModal(
    "Add Allocation Bucket",
    `
      <div class="calc-preset-row">
        ${QUICK_BUCKET_PRESETS.map((p) => `<button type="button" class="btn btn-sm calc-preset-btn" data-pname="${escapeHtml(p.name)}" data-pw="${p.weight}" data-pcol="${p.color}">${escapeHtml(p.name)} (${p.weight}%)</button>`).join("")}
      </div>
      <form id="calc-bucket-form" class="form-grid" style="margin-top:10px;">
        <div class="form-field">
          <label>Bucket Name</label>
          <input type="text" id="cb-name" placeholder="e.g. T-Bill Collateral" maxlength="60" required />
        </div>
        <div class="form-field">
          <label>Paycheck Split (%)</label>
          <input type="number" id="cb-weight" step="0.5" min="0" max="100" value="10" required />
        </div>
        <div class="form-field full">
          <label>Accent Color</label>
          <div class="calc-swatch-row">
            ${palette.map((c) => `<button type="button" class="calc-swatch ${c === chosenColor ? "active" : ""}" data-col="${c}" style="background:${c}" aria-label="${c}"></button>`).join("")}
          </div>
        </div>
        <div class="form-field full" style="flex-direction:row; justify-content:flex-end; gap:8px; margin-top:6px;">
          <button type="button" class="btn" id="cb-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Add Bucket</button>
        </div>
      </form>
    `,
    (body) => {
      const nameInp = body.querySelector("#cb-name");
      const weightInp = body.querySelector("#cb-weight");
      const swatches = body.querySelectorAll(".calc-swatch");
      const setColor = (col) => {
        chosenColor = col;
        swatches.forEach((s) => s.classList.toggle("active", s.dataset.col === col));
      };
      swatches.forEach((s) => {
        s.onclick = () => setColor(s.dataset.col);
      });
      body.querySelectorAll(".calc-preset-btn").forEach((btn) => {
        btn.onclick = () => {
          nameInp.value = btn.dataset.pname;
          weightInp.value = btn.dataset.pw;
          setColor(btn.dataset.pcol);
        };
      });
      body.querySelector("#cb-cancel").onclick = closeModal;
      body.querySelector("#calc-bucket-form").onsubmit = async (e) => {
        e.preventDefault();
        const name = nameInp.value.trim();
        if (!name) return;
        const w = Math.max(0, Math.min(100, Number(weightInp.value || 0)));
        const newId = `new-bucket-${Date.now()}`;
        calcState.data.config.buckets.push({
          id: newId,
          name,
          color: chosenColor,
          weight_pct: w,
          assets: [],
        });
        rebalanceBuckets(calcState.data.config.buckets, newId, w);
        closeModal();
        await saveConfigNow(root, { rerender: true });
        showToast(`Added bucket "${name}".`, "success");
      };
    }
  );
}

function openEditBucketModal(root, bucket) {
  const palette = calcState.data?.bucket_palette || ["#8ddcdc", "#34c77b", "#a59ad1", "#e2a93b", "#e55b5b"];
  let chosenColor = bucket.color || palette[0];
  openModal(
    `Edit Bucket — ${bucket.name}`,
    `
      <form id="calc-eb-form" class="form-grid">
        <div class="form-field">
          <label>Bucket Name</label>
          <input type="text" id="eb-name" value="${escapeHtml(bucket.name)}" maxlength="60" required />
        </div>
        <div class="form-field">
          <label>Paycheck Split (%)</label>
          <input type="number" id="eb-weight" step="0.5" min="0" max="100" value="${bucket.weight_pct}" required />
        </div>
        <div class="form-field full">
          <label>Accent Color</label>
          <div class="calc-swatch-row">
            ${palette.map((c) => `<button type="button" class="calc-swatch ${c === chosenColor ? "active" : ""}" data-col="${c}" style="background:${c}" aria-label="${c}"></button>`).join("")}
          </div>
        </div>
        <div class="form-field full" style="flex-direction:row; justify-content:flex-end; gap:8px; margin-top:6px;">
          <button type="button" class="btn" id="eb-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Save Bucket</button>
        </div>
      </form>
    `,
    (body) => {
      const swatches = body.querySelectorAll(".calc-swatch");
      swatches.forEach((s) => {
        s.onclick = () => {
          chosenColor = s.dataset.col;
          swatches.forEach((x) => x.classList.toggle("active", x.dataset.col === chosenColor));
        };
      });
      body.querySelector("#eb-cancel").onclick = closeModal;
      body.querySelector("#calc-eb-form").onsubmit = async (e) => {
        e.preventDefault();
        bucket.name = body.querySelector("#eb-name").value.trim() || bucket.name;
        const w = Math.max(0, Math.min(100, Number(body.querySelector("#eb-weight").value || 0)));
        bucket.color = chosenColor;
        rebalanceBuckets(calcState.data.config.buckets, bucket.id, w);
        closeModal();
        await saveConfigNow(root, { rerender: true });
        showToast("Bucket updated.", "success");
      };
    }
  );
}

function openAddAssetModal(root, bucket) {
  const existing = new Set((bucket.assets || []).map((a) => a.symbol));
  const portfolioPicks = (calcState.data?.portfolio_symbols || []).filter((p) => !existing.has(p.symbol));
  const wl = calcState.data?.config?.watchlist || {};
  const wlCombined = [...(wl.dividends || []), ...(wl.growth || [])];
  const wlPicks = [];
  const seenWl = new Set();
  wlCombined.forEach((item) => {
    if (!existing.has(item.symbol) && !seenWl.has(item.symbol)) {
      seenWl.add(item.symbol);
      wlPicks.push(item);
    }
  });

  openModal(
    `Add Asset to ${bucket.name}`,
    `
      <form id="calc-add-asset-form" class="form-grid">
        <div class="form-field">
          <label>Ticker Symbol</label>
          <input type="text" id="aa-sym" placeholder="e.g. QQQI, SGOV, SCHG" maxlength="16" required />
        </div>
        <div class="form-field">
          <label>Weight in ${escapeHtml(bucket.name)} (%)</label>
          <input type="number" id="aa-weight" step="0.5" min="0" max="100" value="5" required />
        </div>
        ${portfolioPicks.length ? `
          <div class="form-field full">
            <label>Your Portfolio Holdings</label>
            <div class="calc-pick-chips">
              ${portfolioPicks.slice(0, 18).map((p) => `<button type="button" class="btn btn-sm calc-pick-chip" data-pick-sym="${escapeHtml(p.symbol)}">${escapeHtml(p.symbol)} <span class="muted">${fmtMoney(p.price)}</span></button>`).join("")}
            </div>
          </div>
        ` : ""}
        ${wlPicks.length ? `
          <div class="form-field full">
            <label>Watchlist ETFs</label>
            <div class="calc-pick-chips">
              ${wlPicks.slice(0, 20).map((p) => `<button type="button" class="btn btn-sm calc-pick-chip" data-pick-sym="${escapeHtml(p.symbol)}">${escapeHtml(p.symbol)}</button>`).join("")}
            </div>
          </div>
        ` : ""}
        <div class="form-field full" style="flex-direction:row; justify-content:flex-end; gap:8px; margin-top:6px;">
          <button type="button" class="btn" id="aa-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Add to Bucket</button>
        </div>
      </form>
    `,
    (body) => {
      const symInp = body.querySelector("#aa-sym");
      const wInp = body.querySelector("#aa-weight");
      body.querySelectorAll("[data-pick-sym]").forEach((btn) => {
        btn.onclick = () => {
          symInp.value = btn.dataset.pickSym;
          wInp.focus({ preventScroll: true });
        };
      });
      body.querySelector("#aa-cancel").onclick = closeModal;
      body.querySelector("#calc-add-asset-form").onsubmit = async (e) => {
        e.preventDefault();
        const sym = normalizeSymbolInput(symInp.value);
        if (!sym) {
          showToast("Please enter a valid ticker symbol.", "warn");
          return;
        }
        if (existing.has(sym)) {
          showToast(`${sym} is already in ${bucket.name}.`, "warn");
          return;
        }
        const weight = Math.max(0, Math.min(100, Number(wInp.value || 0)));
        bucket.assets.push({ symbol: sym, weight_pct: weight, locked: false });
        rebalanceBucketAssets(bucket, sym, bucket.assets.length === 1 ? 100 : weight);
        ensureSymbolInWatchlist(sym, bucket);
        const needsQuote = !getQuote(sym).price;
        closeModal();
        await saveConfigNow(root, { rerender: true });
        showToast(`Added ${sym} (${formatWeightInputVal(bucket.assets.find((x) => x.symbol === sym)?.weight_pct ?? weight)}%) to ${bucket.name}.`, "success");
        if (needsQuote) {
          refreshWatchlistMetrics(root, [sym], { silent: true });
        }
      };
    }
  );
}

function openPickBucketModal(root, symbol) {
  const buckets = calcState.data?.config?.buckets || [];
  openModal(
    `Add ${symbol} to Bucket`,
    `
      <form id="calc-pick-bucket-form" class="form-grid">
        <div class="form-field">
          <label>Target Bucket</label>
          <select id="pb-bucket">
            ${buckets.map((b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.name)} (${b.weight_pct}%)</option>`).join("")}
          </select>
        </div>
        <div class="form-field">
          <label>Bucket Weight (%)</label>
          <input type="number" id="pb-weight" step="0.5" min="0" max="100" value="5" required />
        </div>
        <div class="form-field full" style="flex-direction:row; justify-content:flex-end; gap:8px; margin-top:6px;">
          <button type="button" class="btn" id="pb-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">Add Asset</button>
        </div>
      </form>
    `,
    (body) => {
      body.querySelector("#pb-cancel").onclick = closeModal;
      body.querySelector("#calc-pick-bucket-form").onsubmit = async (e) => {
        e.preventDefault();
        const bid = body.querySelector("#pb-bucket").value;
        const target = buckets.find((b) => b.id === bid);
        if (!target) return;
        const w = Math.max(0, Math.min(100, Number(body.querySelector("#pb-weight").value || 0)));
        if ((target.assets || []).some((a) => a.symbol === symbol)) {
          showToast(`${symbol} is already in ${target.name}.`, "warn");
          closeModal();
          return;
        }
        target.assets.push({ symbol, weight_pct: w, locked: false });
        rebalanceBucketAssets(target, symbol, target.assets.length === 1 ? 100 : w);
        calcState.pendingFocusKey = `${target.id}:${symbol}`;
        closeModal();
        await saveConfigNow(root, { rerender: true });
        showToast(`Added ${symbol} to ${target.name}.`, "success");
      };
    }
  );
}

function openWatchlistModal(root, existingItem = null, defaultListKey = "dividends") {
  const isEdit = Boolean(existingItem);
  const categories = getAssetTypes().map((t) => t.name);
  const listKey = existingItem?._listKey || (defaultListKey === "growth" ? "growth" : "dividends");
  const currentCat = existingItem ? (existingItem.category || "") : (categories[0] || "");

  openModal(
    isEdit ? `Edit Watchlist ETF — ${existingItem.symbol}` : "Add ETF to Watchlist",
    `
      <form id="calc-wl-form" class="form-grid">
        <div class="form-field">
          <label>Watchlist Group</label>
          <select id="wl-group" ${isEdit ? "disabled" : ""}>
            <option value="dividends" ${listKey === "dividends" ? "selected" : ""}>Dividends</option>
            <option value="growth" ${listKey === "growth" ? "selected" : ""}>Growth</option>
          </select>
        </div>
        <div class="form-field">
          <label>Ticker Symbol</label>
          ${
            isEdit
              ? `<input type="text" id="wl-sym" value="${escapeHtml(existingItem?.symbol || "")}" readonly maxlength="16" required />`
              : `<div class="wl-sym-ac-wrap">
                  <input type="text" id="wl-sym" value="" placeholder="e.g. SCHG" maxlength="16" autocomplete="off" spellcheck="false" required />
                  <div id="wl-sym-suggest" class="wl-sym-suggest hidden" role="listbox" aria-label="Ticker suggestions"></div>
                </div>`
          }
        </div>
        <div class="form-field full">
          <label>Fund Name</label>
          <input type="text" id="wl-name" value="${escapeHtml(existingItem?.name || "")}" placeholder="e.g. Schwab US Large-Cap Growth ETF" maxlength="120" />
        </div>
        <div class="form-field">
          <label>Type / Role</label>
          <select id="wl-cat">
            <option value="" ${currentCat === "" ? "selected" : ""}>Unassigned</option>
            ${categories.map((c) => `<option value="${escapeHtml(c)}" ${currentCat === c ? "selected" : ""}>${escapeHtml(c)}</option>`).join("")}
          </select>
        </div>
        <div class="form-field">
          <label>Expense Ratio (%)</label>
          <input type="number" id="wl-er" step="0.01" min="0" max="20" value="${existingItem?.expense_ratio ?? ""}" placeholder="e.g. 0.35" />
        </div>
        <div class="form-field full">
          <label>Est. Yield Override (% optional — leave blank to use live Yahoo/TTM yield)</label>
          <input type="number" id="wl-ey" step="0.01" min="0" max="200" value="${existingItem?.est_yield ?? ""}" placeholder="Auto from live dividends" />
        </div>
        <div class="form-field full" style="flex-direction:row; justify-content:flex-end; gap:8px; margin-top:6px;">
          <button type="button" class="btn" id="wl-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "Save Changes" : "Add to Watchlist"}</button>
        </div>
      </form>
    `,
    (body) => {
      body.querySelector("#wl-cancel").onclick = closeModal;

      if (!isEdit) {
        const symInp = body.querySelector("#wl-sym");
        const nameInp = body.querySelector("#wl-name");
        const catSel = body.querySelector("#wl-cat");
        const sugEl = body.querySelector("#wl-sym-suggest");
        let acTimer = null;
        let lastAutoName = "";
        let acSeq = 0;

        const hideSug = () => {
          sugEl?.classList.add("hidden");
        };

        const pickItem = (it) => {
          symInp.value = it.symbol;
          if (!nameInp.value.trim() || nameInp.value.trim() === lastAutoName) {
            nameInp.value = it.name || it.symbol;
            lastAutoName = nameInp.value;
          }
          hideSug();
          catSel?.focus({ preventScroll: true });
        };

        symInp?.addEventListener("input", () => {
          const qVal = symInp.value.trim();
          clearTimeout(acTimer);
          if (qVal.length < 1) {
            hideSug();
            if (sugEl) sugEl.innerHTML = "";
            return;
          }
          const mySeq = ++acSeq;
          acTimer = setTimeout(async () => {
            try {
              const res = await apiFetch(`/api/market/search?q=${encodeURIComponent(qVal)}`);
              if (mySeq !== acSeq || !sugEl || !sugEl.isConnected) return;
              const items = Array.isArray(res?.items) ? res.items : [];
              if (!items.length) {
                hideSug();
                return;
              }
              sugEl.innerHTML = items
                .map((it, idx) => {
                  const srcLbl = it.source === "finnhub" ? "Finnhub" : "Yahoo";
                  const srcCls = it.source === "finnhub" ? "is-finnhub" : "";
                  const metaParts = [it.type, it.exchange].filter(Boolean).join(" · ");
                  return `
                    <button type="button" class="wl-sym-opt" data-ac-idx="${idx}" role="option">
                      <span class="wl-sym-opt-main">
                        <strong>${escapeHtml(it.symbol)}</strong>
                        <span class="muted">${escapeHtml(it.name || it.symbol)}</span>
                      </span>
                      <span class="wl-sym-opt-meta">
                        ${metaParts ? `<span class="dim">${escapeHtml(metaParts)}</span>` : ""}
                        <span class="rb-news-src ${srcCls}">${srcLbl}</span>
                      </span>
                    </button>
                  `;
                })
                .join("");
              sugEl.classList.remove("hidden");
              sugEl.querySelectorAll(".wl-sym-opt").forEach((btn) => {
                btn.addEventListener("mousedown", (ev) => {
                  ev.preventDefault();
                  const chosen = items[Number(btn.dataset.acIdx)];
                  if (chosen) pickItem(chosen);
                });
              });
            } catch {
              hideSug();
            }
          }, 220);
        });

        symInp?.addEventListener("keydown", (ev) => {
          if (ev.key === "Escape" && sugEl && !sugEl.classList.contains("hidden")) {
            ev.stopPropagation();
            ev.preventDefault();
            hideSug();
          }
        });

        body.addEventListener("click", (ev) => {
          if (!ev.target.closest?.(".wl-sym-ac-wrap")) hideSug();
        });
      }

      body.querySelector("#calc-wl-form").onsubmit = async (e) => {
        e.preventDefault();
        const grp = body.querySelector("#wl-group").value;
        const sym = normalizeSymbolInput(body.querySelector("#wl-sym").value);
        if (!sym) {
          showToast("Please enter a valid ticker symbol.", "warn");
          return;
        }
        const name = body.querySelector("#wl-name").value.trim() || sym;
        const cat = body.querySelector("#wl-cat").value;
        const erRaw = body.querySelector("#wl-er").value.trim();
        const eyRaw = body.querySelector("#wl-ey").value.trim();
        const entry = {
          symbol: sym,
          name,
          category: cat,
          expense_ratio: erRaw === "" ? null : Number(erRaw),
          est_yield: eyRaw === "" ? null : Number(eyRaw),
        };
        const list = calcState.data.config.watchlist[grp] || [];
        if (isEdit) {
          const idx = list.findIndex((x) => x.symbol === existingItem.symbol);
          if (idx >= 0) list[idx] = entry;
        } else {
          if (list.some((x) => x.symbol === sym)) {
            showToast(`${sym} is already in the ${grp} watchlist.`, "warn");
            return;
          }
          list.push(entry);
        }
        setSymbolType(sym, cat);
        const needsQuote = !getQuote(sym).week52_high;
        closeModal();
        await saveConfigNow(root, { rerender: true });
        showToast(`${isEdit ? "Updated" : "Added"} ${sym} in ${grp} watchlist.`, "success");
        if (needsQuote) {
          refreshWatchlistMetrics(root, [sym], { silent: true });
        }
      };
    }
  );
}

function openManageTypesModal(root, initialTypeName = null) {
  const palette = calcState.data?.bucket_palette || ["#8ddcdc", "#a59ad1", "#e2a93b", "#34c77b", "#e55b5b", "#94a3b8"];
  const cfg = calcState.data.config;
  const draftTypes = (cfg.asset_types || []).map((t) => ({ ...t }));

  // Collect all unique symbols across watchlists and buckets
  const allSymsSet = new Set();
  (cfg.buckets || []).forEach((b) => (b.assets || []).forEach((a) => allSymsSet.add(a.symbol)));
  (cfg.watchlist?.dividends || []).forEach((w) => allSymsSet.add(w.symbol));
  (cfg.watchlist?.growth || []).forEach((w) => allSymsSet.add(w.symbol));
  const allSyms = [...allSymsSet].sort();

  const draftSymMap = {};
  allSyms.forEach((sym) => {
    draftSymMap[sym] = getSymbolType(sym) || "";
  });

  let activeAssignType = initialTypeName && draftTypes.some((t) => t.name === initialTypeName)
    ? initialTypeName
    : (draftTypes[0]?.name || "");
  let newTypeColor = palette[draftTypes.length % palette.length];
  let symSearch = "";

  const countForType = (tName) => allSyms.filter((s) => draftSymMap[s] === tName).length;

  openModal(
    "Manage Asset Types & Assignments",
    `<div id="mt-shell"></div>`,
    (body) => {
      const shell = body.querySelector("#mt-shell");

      const draw = () => {
        if (activeAssignType && !draftTypes.some((t) => t.name === activeAssignType)) {
          activeAssignType = draftTypes[0]?.name || "";
        }
        const activeTypeObj = draftTypes.find((t) => t.name === activeAssignType);
        const filteredSyms = allSyms.filter((sym) => {
          if (!symSearch) return true;
          const q = getQuote(sym);
          const s = symSearch.toLowerCase();
          return sym.toLowerCase().includes(s) || (q.name || "").toLowerCase().includes(s);
        });

        shell.innerHTML = `
          <div style="display:flex; flex-direction:column; gap:16px;">
            <div>
              <div class="section-label" style="margin-bottom:8px;">Your Custom Types</div>
              <div class="calc-types-list">
                ${draftTypes.map((t, idx) => `
                  <div class="calc-type-row">
                    <button type="button" class="calc-type-col-btn" data-mt-cycle="${idx}" style="background:${escapeHtml(t.color)};" title="Click to cycle color" aria-label="Cycle color for ${escapeHtml(t.name)}"></button>
                    <input type="text" class="calc-type-name-inp" data-mt-name="${idx}" value="${escapeHtml(t.name)}" maxlength="40" aria-label="Type name" />
                    <span class="badge badge-gray num">${countForType(t.name)}</span>
                    <button type="button" class="btn btn-sm ${activeAssignType === t.name ? "btn-primary" : ""}" data-mt-pick="${idx}">Assign</button>
                    ${draftTypes.length > 1 ? `<button type="button" class="calc-icon-x" data-mt-del="${idx}" title="Delete type" aria-label="Delete ${escapeHtml(t.name)} type">${IconX({ size: 14 })}</button>` : ""}
                  </div>
                `).join("")}
              </div>
              <div class="calc-add-type-bar">
                <input type="text" id="mt-new-name" placeholder="New type name (e.g. Speculative, Core ETFs)" maxlength="40" style="flex:1; min-width:160px;" />
                <div class="calc-swatch-row">
                  ${palette.slice(0, 6).map((c) => `<button type="button" class="calc-swatch ${c === newTypeColor ? "active" : ""}" data-mt-newcol="${c}" style="background:${c}; width:20px; height:20px;" aria-label="${c}"></button>`).join("")}
                </div>
                <button type="button" class="btn btn-sm btn-primary" id="mt-add-btn">+ Add Type</button>
              </div>
            </div>

            <div style="border-top:1px solid var(--border); padding-top:14px;">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:10px;">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                  <span class="section-label" style="margin:0;">Assign Assets to</span>
                  <select id="mt-assign-sel">
                    ${draftTypes.map((t) => `<option value="${escapeHtml(t.name)}" ${activeAssignType === t.name ? "selected" : ""}>${escapeHtml(t.name)}</option>`).join("")}
                  </select>
                </div>
                <input type="text" id="mt-sym-search" placeholder="Filter tickers…" value="${escapeHtml(symSearch)}" style="width:160px;" />
              </div>
              <div class="calc-assign-grid">
                ${filteredSyms.map((sym) => {
                  const curType = draftSymMap[sym];
                  const isAssignedHere = curType === activeAssignType && activeAssignType !== "";
                  const curColor = curType ? getTypeColorFromList(draftTypes, curType) : "#64748b";
                  return `
                    <button type="button" class="calc-assign-chip ${isAssignedHere ? "active" : ""}" data-mt-sym="${escapeHtml(sym)}" style="--type-color:${escapeHtml(isAssignedHere ? (activeTypeObj?.color || "#8ddcdc") : curColor)};">
                      <strong>${escapeHtml(sym)}</strong>
                      <span class="calc-assign-sub">${escapeHtml(curType || "Unassigned")}</span>
                    </button>
                  `;
                }).join("")}
              </div>
            </div>

            <div style="display:flex; justify-content:flex-end; gap:8px; padding-top:6px; border-top:1px solid var(--border);">
              <button type="button" class="btn" id="mt-cancel">Cancel</button>
              <button type="button" class="btn btn-primary" id="mt-save">Save Types &amp; Assignments</button>
            </div>
          </div>
        `;

        shell.querySelectorAll("[data-mt-cycle]").forEach((btn) => {
          btn.onclick = () => {
            const idx = Number(btn.dataset.mtCycle);
            const cur = draftTypes[idx].color;
            const pIdx = palette.indexOf(cur);
            draftTypes[idx].color = palette[(pIdx + 1) % palette.length];
            draw();
          };
        });

        shell.querySelectorAll("[data-mt-name]").forEach((inp) => {
          inp.onchange = () => {
            const idx = Number(inp.dataset.mtName);
            const oldName = draftTypes[idx].name;
            const nextName = inp.value.trim().slice(0, 40);
            if (!nextName) {
              inp.value = oldName;
              return;
            }
            if (draftTypes.some((t, i) => i !== idx && t.name.toLowerCase() === nextName.toLowerCase())) {
              showToast(`Type "${nextName}" already exists.`, "warn");
              inp.value = oldName;
              return;
            }
            draftTypes[idx].name = nextName;
            allSyms.forEach((s) => {
              if (draftSymMap[s] === oldName) draftSymMap[s] = nextName;
            });
            if (activeAssignType === oldName) activeAssignType = nextName;
            draw();
          };
        });

        shell.querySelectorAll("[data-mt-pick]").forEach((btn) => {
          btn.onclick = () => {
            activeAssignType = draftTypes[Number(btn.dataset.mtPick)].name;
            draw();
          };
        });

        shell.querySelectorAll("[data-mt-del]").forEach((btn) => {
          btn.onclick = () => {
            if (draftTypes.length <= 1) return;
            const idx = Number(btn.dataset.mtDel);
            const removed = draftTypes[idx].name;
            draftTypes.splice(idx, 1);
            allSyms.forEach((s) => {
              if (draftSymMap[s] === removed) draftSymMap[s] = "";
            });
            if (activeAssignType === removed) activeAssignType = draftTypes[0]?.name || "";
            draw();
          };
        });

        shell.querySelectorAll("[data-mt-newcol]").forEach((btn) => {
          btn.onclick = () => {
            newTypeColor = btn.dataset.mtNewcol;
            draw();
          };
        });

        shell.querySelector("#mt-add-btn")?.addEventListener("click", () => {
          const inp = shell.querySelector("#mt-new-name");
          const name = inp?.value.trim().slice(0, 40);
          if (!name) {
            showToast("Enter a name for the new type.", "warn");
            return;
          }
          if (draftTypes.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
            showToast(`Type "${name}" already exists.`, "warn");
            return;
          }
          draftTypes.push({ id: "", name, color: newTypeColor });
          activeAssignType = name;
          newTypeColor = palette[draftTypes.length % palette.length];
          draw();
        });

        shell.querySelector("#mt-assign-sel")?.addEventListener("change", (e) => {
          activeAssignType = e.target.value;
          draw();
        });

        const sInp = shell.querySelector("#mt-sym-search");
        if (sInp) {
          sInp.oninput = () => {
            symSearch = sInp.value;
            const pos = sInp.selectionStart;
            draw();
            const next = shell.querySelector("#mt-sym-search");
            if (next) {
              next.focus({ preventScroll: true });
              if (typeof pos === "number") next.setSelectionRange(pos, pos);
            }
          };
        }

        shell.querySelectorAll("[data-mt-sym]").forEach((btn) => {
          btn.onclick = () => {
            const sym = btn.dataset.mtSym;
            if (!activeAssignType) return;
            draftSymMap[sym] = draftSymMap[sym] === activeAssignType ? "" : activeAssignType;
            draw();
          };
        });

        shell.querySelector("#mt-cancel").onclick = closeModal;
        shell.querySelector("#mt-save").onclick = async () => {
          cfg.asset_types = draftTypes;
          allSyms.forEach((sym) => setSymbolType(sym, draftSymMap[sym] || ""));
          if (
            calcState.watchlistCategory !== "all" &&
            calcState.watchlistCategory !== "__unassigned__" &&
            !draftTypes.some((t) => t.name === calcState.watchlistCategory)
          ) {
            calcState.watchlistCategory = "all";
          }
          closeModal();
          await saveConfigNow(root, { rerender: true });
          showToast("Updated asset types and assignments.", "success");
        };
      };

      draw();
    }
  );
}

function getTypeColorFromList(list, typeName) {
  return list.find((t) => t.name === typeName)?.color || "#64748b";
}

function copyBuyPlan(summary) {
  const lines = [`Paycheck Allocation Plan — ${fmtMoney(summary.paycheck)}`, ""];
  summary.bucketDetails.forEach((b) => {
    lines.push(`${b.name} (${b.weight_pct.toFixed(1)}%, ${fmtMoney(b.dollars)})`);
    if (!b.assets.length) {
      lines.push("  (no assets)");
    } else {
      b.assets.forEach((a) => {
        const mark = a.checked ? "[x]" : "[ ]";
        const sharesTxt = a.price ? ` (~${fmtQty(a.estShares)} sh @ ${fmtMoney(a.price)})` : "";
        lines.push(`  ${mark} ${a.symbol} (${a.weight_pct.toFixed(1)}%): ${fmtMoney(a.spend)}${sharesTxt}`);
      });
    }
    lines.push("");
  });
  lines.push(`Total Allocated: ${fmtMoney(summary.totalAllocated)} | Est. Dividend Lift: +${fmtMoney(summary.totalAnnualDivLift)}/yr`);
  const text = lines.join("\n");

  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast("Buy plan copied to clipboard.", "success"),
      () => fallbackCopy(text)
    );
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast("Buy plan copied to clipboard.", "success");
  } catch {
    showToast("Unable to access clipboard.", "error");
  }
}

export async function renderCalculator(root, { reuseData = false, section = null } = {}) {
  const activeSection = section === "watchlist" || section === "allocator"
    ? section
    : state.tab === "watchlist"
    ? "watchlist"
    : "allocator";
  const isWatchlist = activeSection === "watchlist";
  const { isCurrent } = beginViewRender(activeSection);

  if (!reuseData || !calcState.data) {
    if (!calcState.data && !root.querySelector(".page-header")) {
      root.innerHTML = `<div class="loading-state">Loading Paycheck Calculator…</div>`;
    }
    const qs = new URLSearchParams({ account_id: state.accountId || "all" });
    const data = await apiFetch(`/api/calculator?${qs.toString()}`);
    if (!isCurrent()) return;
    calcState.data = data;
  }

  const data = calcState.data;
  const cfg = data.config;
  const quotes = data.quotes || {};
  const summary = computeSummary(cfg, quotes);

  // Determine which symbols are already in at least one bucket
  const plannedBucketsBySym = new Map();
  (cfg.buckets || []).forEach((b) => {
    (b.assets || []).forEach((a) => {
      if (!plannedBucketsBySym.has(a.symbol)) plannedBucketsBySym.set(a.symbol, []);
      plannedBucketsBySym.get(a.symbol).push(b.name);
    });
  });

  // Auto-populate 52W watchlist metrics once on initial empty cache
  if ((data.watchlist_cached_count || 0) === 0 && !calcState.autoRefreshedOnce && !calcState.refreshing) {
    calcState.autoRefreshedOnce = true;
    setTimeout(() => {
      if (state.tab === "allocator" || state.tab === "watchlist" || state.tab === "calculator") {
        refreshWatchlistMetrics(root, null, { silent: true });
      }
    }, 60);
  }

  const bucketChipsHtml = summary.bucketDetails
    .map((b) => `
      <div class="rate-stepper calc-bucket-chip" style="--b-color:${escapeHtml(b.color)};">
        <span class="rate-stepper-label">
          <span class="calc-color-dot" style="background:${escapeHtml(b.color)};"></span>
          <button type="button" class="calc-chip-name" data-edit-bucket="${escapeHtml(b.id)}" title="Rename or recolor ${escapeHtml(b.name)}">${escapeHtml(b.name)}</button>
        </span>
        <div class="stepper-ctrl calc-stepper">
          <button type="button" class="stepper-btn" data-bucket-step="${escapeHtml(b.id)}" data-dir="-1" aria-label="Decrease ${escapeHtml(b.name)} split">−</button>
          <span class="stepper-val-wrap">
            <input type="number" class="stepper-input wide" step="0.5" min="0" max="100" value="${formatWeightInputVal(b.weight_pct)}" data-bucket-weight="${escapeHtml(b.id)}" aria-label="${escapeHtml(b.name)} split percentage" />
            <span class="stepper-pct">%</span>
          </span>
          <button type="button" class="stepper-btn" data-bucket-step="${escapeHtml(b.id)}" data-dir="1" aria-label="Increase ${escapeHtml(b.name)} split">+</button>
        </div>
        <strong class="num calc-chip-dollars" data-chip-budget="${escapeHtml(b.id)}">${fmtMoney(b.dollars)}</strong>
        ${summary.bucketDetails.length > 1 ? `<button type="button" class="calc-icon-x" data-del-bucket="${escapeHtml(b.id)}" title="Delete bucket" aria-label="Delete ${escapeHtml(b.name)} bucket">${IconX({ size: 14 })}</button>` : ""}
      </div>
    `)
    .join("");

  const bucketCardsHtml = summary.bucketDetails
    .map((b) => {
      const rowsHtml = b.assets
        .map((a) => {
          const q = a.quote || {};
          const displayName = q.name || a.symbol;
          const symType = getSymbolType(a.symbol);
          return `
            <tr class="${a.checked ? "calc-row-checked" : ""}" data-row-key="${escapeHtml(a.checkKey)}">
              <td class="calc-check-col">
                <input type="checkbox" class="calc-check" data-check-key="${escapeHtml(a.checkKey)}" ${a.checked ? "checked" : ""} aria-label="Mark ${escapeHtml(a.symbol)} bought" />
              </td>
              <td>
                <div class="ticker-cell">
                  <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                    ${q.is_held
                      ? `<button type="button" class="calc-sym-link" data-open-pos="${escapeHtml(a.symbol)}" title="Inspect held position">${escapeHtml(a.symbol)}</button>`
                      : `<span class="ticker-sym">${escapeHtml(a.symbol)}</span>`}
                    ${q.is_held ? `<span class="badge badge-gray" style="font-size:10px; padding:1px 6px;">Held</span>` : ""}
                    ${symType ? `<button type="button" class="calc-type-pill-btn" data-open-types="${escapeHtml(symType)}" title="Click to manage types &amp; assignments">${renderTypePillHtml(symType)}</button>` : ""}
                  </div>
                  <span class="ticker-sub" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
                </div>
              </td>
              <td class="num">
                <div class="calc-asset-weight-cell">
                  <div class="calc-stepper-row">
                    <button type="button" class="calc-pin-btn ${a.locked ? "is-locked" : ""}" data-asset-lock="${escapeHtml(a.checkKey)}" title="${a.locked ? "Unlock weight (pinned)" : "Lock weight while adjusting other tickers"}" aria-label="${a.locked ? "Unlock" : "Lock"} ${escapeHtml(a.symbol)} weight">
                      ${a.locked ? LOCK_ICON_SVG : UNLOCK_ICON_SVG}
                    </button>
                    <div class="stepper-ctrl calc-stepper ${a.locked ? "is-locked" : ""}">
                      <button type="button" class="stepper-btn" data-asset-step="${escapeHtml(a.checkKey)}" data-dir="-1" aria-label="Decrease ${escapeHtml(a.symbol)} weight">−</button>
                      <span class="stepper-val-wrap">
                        <input type="number" class="stepper-input wide" step="0.5" min="0" max="100" value="${formatWeightInputVal(a.weight_pct)}" data-asset-weight="${escapeHtml(a.checkKey)}" aria-label="${escapeHtml(a.symbol)} weight percentage" />
                        <span class="stepper-pct">%</span>
                      </span>
                      <button type="button" class="stepper-btn" data-asset-step="${escapeHtml(a.checkKey)}" data-dir="1" aria-label="Increase ${escapeHtml(a.symbol)} weight">+</button>
                    </div>
                  </div>
                  <span class="ticker-sub" data-cell-paypct>${a.paycheck_pct.toFixed(1)}% of paycheck</span>
                </div>
              </td>
              <td class="num"><strong class="calc-spend-val" data-cell-spend>${fmtMoney(a.spend)}</strong></td>
              <td class="num">
                <div class="ticker-cell" style="align-items:flex-end;" data-cell-shares>
                  ${a.price ? `<strong>${fmtQty(a.estShares)} sh</strong><span class="ticker-sub">@ ${fmtMoney(a.price)}</span>` : `<span class="muted">—</span>`}
                </div>
              </td>
              <td class="num">
                <div class="ticker-cell" style="align-items:flex-end;" data-cell-div>
                  ${formatDivCellHtml(a.divLift, a.fwdYield, calcState.divPeriod, "yield")}
                </div>
              </td>
              <td class="calc-act-col">
                <button type="button" class="calc-icon-x" data-del-asset="${escapeHtml(a.checkKey)}" title="Remove ${escapeHtml(a.symbol)}" aria-label="Remove ${escapeHtml(a.symbol)}">${IconX({ size: 14 })}</button>
              </td>
            </tr>
          `;
        })
        .join("");

      return `
        <section class="card calc-bucket-card" style="--bucket-accent:${escapeHtml(b.color)};">
          <div class="calc-bucket-head">
            <div class="calc-bucket-title-wrap">
              <span class="calc-color-dot" style="background:${escapeHtml(b.color)};"></span>
              <h2 class="card-title">${escapeHtml(b.name)}</h2>
              <span class="badge badge-gray num" data-card-budget="${escapeHtml(b.id)}">${b.weight_pct.toFixed(1)}% (${fmtMoney(b.dollars)})</span>
            </div>
            <div class="calc-bucket-actions">
              <div class="segmented calc-period-seg" role="group" aria-label="Dividend lift period">
                <button type="button" data-div-period="month" class="${calcState.divPeriod === "month" ? "active" : ""}">Mo</button>
                <button type="button" data-div-period="year" class="${calcState.divPeriod === "year" ? "active" : ""}">Yr</button>
              </div>
              <span data-card-sumbadge="${escapeHtml(b.id)}">${renderStatusBadgeHtml(b.assetWeightSum)}</span>
              <button type="button" class="btn btn-sm ${isNearHundred(b.assetWeightSum) ? "hidden" : ""}" data-card-norm="${escapeHtml(b.id)}" title="Scale weights proportionally to 100%">Normalize</button>
              <button type="button" class="btn btn-sm btn-primary" data-add-asset="${escapeHtml(b.id)}">+ Add Asset</button>
            </div>
          </div>

          <div class="table-scroll">
            <table class="data-table calc-table">
              <thead>
                <tr>
                  <th class="calc-check-col" title="Payday Buy Checklist">✓</th>
                  <th>Asset</th>
                  <th class="num">Weight</th>
                  <th class="num">Spend</th>
                  <th class="num">Est. Shares</th>
                  <th class="num" data-div-col-head>Est. Div Lift (${calcState.divPeriod === "month" ? "/mo" : "/yr"})</th>
                  <th class="calc-act-col"></th>
                </tr>
              </thead>
              <tbody>
                ${rowsHtml || `<tr><td colspan="7" class="empty-state">No assets in ${escapeHtml(b.name)} yet. Click <strong>+ Add Asset</strong> to begin.</td></tr>`}
                ${b.assets.length ? `
                  <tr class="total-row">
                    <td></td>
                    <td>Bucket Total</td>
                    <td class="num" data-card-totpct="${escapeHtml(b.id)}">${b.assetWeightSum.toFixed(1)}%</td>
                    <td class="num" data-card-totspend="${escapeHtml(b.id)}">${fmtMoney(b.allocatedDollars)}</td>
                    <td class="num muted">${b.assets.length} asset${b.assets.length === 1 ? "" : "s"}</td>
                    <td class="num">
                      <div class="ticker-cell" style="align-items:flex-end;" data-card-totdiv="${escapeHtml(b.id)}">
                        ${b.divLift > 0 ? formatDivCellHtml(b.divLift, b.blendedYield, calcState.divPeriod, "blended") : `<span class="muted">—</span>`}
                      </div>
                    </td>
                    <td></td>
                  </tr>
                ` : ""}
              </tbody>
            </table>
          </div>
        </section>
      `;
    })
    .join("");

  // Watchlist assembly
  const wlDiv = (cfg.watchlist?.dividends || []).map((x) => ({ ...x, _listKey: "dividends" }));
  const wlGro = (cfg.watchlist?.growth || []).map((x) => ({ ...x, _listKey: "growth" }));
  const rawWl = calcState.watchlistTab === "dividends" ? wlDiv : calcState.watchlistTab === "growth" ? wlGro : [...wlDiv, ...wlGro];

  const enrichedWl = rawWl.map((item) => {
    const q = quotes[item.symbol] || {};
    return {
      ...item,
      price: q.price ?? null,
      day_change_pct: q.day_change_pct ?? null,
      week52_high: q.week52_high ?? null,
      week52_low: q.week52_low ?? null,
      pct_from_high: q.pct_from_high ?? null,
      forward_yield: q.forward_yield ?? item.est_yield ?? null,
      yield_source: q.yield_source || null,
      sparkline: q.sparkline || [],
      inPlanBuckets: plannedBucketsBySym.get(item.symbol) || [],
    };
  });

  const assetTypes = getAssetTypes();
  const wlTypeCounts = new Map();
  let wlUnassignedCount = 0;
  for (const item of rawWl) {
    if (item.category) {
      wlTypeCounts.set(item.category, (wlTypeCounts.get(item.category) || 0) + 1);
    } else {
      wlUnassignedCount += 1;
    }
  }
  const activeTypeObj = assetTypes.find((t) => t.name === calcState.watchlistCategory) || null;
  const activeTypeLabel = calcState.watchlistCategory === "all"
    ? "All Types"
    : calcState.watchlistCategory === "__unassigned__"
      ? "Unassigned"
      : (activeTypeObj ? activeTypeObj.name : "All Types");
  const activeTypeColor = calcState.watchlistCategory === "all"
    ? null
    : calcState.watchlistCategory === "__unassigned__"
      ? "#64748b"
      : (activeTypeObj ? activeTypeObj.color : null);

  const typeDdOptions = [
    { value: "all", label: "All Types", color: null, count: rawWl.length },
    ...assetTypes.map((t) => ({
      value: t.name,
      label: t.name,
      color: t.color,
      count: wlTypeCounts.get(t.name) || 0,
    })),
    { value: "__unassigned__", label: "Unassigned", color: "#64748b", count: wlUnassignedCount },
  ];

  const filteredWl = enrichedWl.filter((item) => {
    if (calcState.watchlistCategory === "__unassigned__") {
      if (item.category) return false;
    } else if (calcState.watchlistCategory !== "all" && item.category !== calcState.watchlistCategory) {
      return false;
    }
    if (calcState.watchlistSearch) {
      const s = calcState.watchlistSearch.toLowerCase();
      return item.symbol.toLowerCase().includes(s) || (item.name || "").toLowerCase().includes(s);
    }
    return true;
  });

  const sortedWl = [...filteredWl].sort((a, b) => {
    const dir = calcState.sortDir === "asc" ? 1 : -1;
    const va = a[calcState.sortCol];
    const vb = b[calcState.sortCol];
    if (va === null || va === undefined) return 1;
    if (vb === null || vb === undefined) return -1;
    if (typeof va === "string" || typeof vb === "string") {
      return dir * String(va).localeCompare(String(vb));
    }
    return dir * (Number(va) - Number(vb));
  });

  const thWlSort = (col, label, isNum = true) => {
    const arrow = calcState.sortCol === col ? (calcState.sortDir === "asc" ? " ↑" : " ↓") : " ⇅";
    return `<th class="sortable ${isNum ? "num" : ""}" data-wl-sort="${col}">${label}${arrow}</th>`;
  };

  const wlRowsHtml = sortedWl
    .map((item) => {
      const chgCls = item.day_change_pct === null ? "muted" : item.day_change_pct >= 0 ? "pos" : "neg";
      const dipVal = item.pct_from_high;
      const dipCls = dipVal === null ? "muted" : dipVal <= -15 ? "pos" : dipVal <= -5 ? "warn-text" : "muted";
      const typeColor = getTypeColor(item.category);
      const typeOptsHtml = `<option value="" ${!item.category ? "selected" : ""}>Unassigned</option>` +
        assetTypes.map((t) => `<option value="${escapeHtml(t.name)}" ${item.category === t.name ? "selected" : ""}>${escapeHtml(t.name)}</option>`).join("");
      return `
        <tr>
          <td>
            <div class="ticker-cell">
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                <span class="ticker-sym">${escapeHtml(item.symbol)}</span>
                ${item.inPlanBuckets.length ? `<span class="badge badge-green" style="font-size:10px; padding:1px 6px;" title="In ${escapeHtml(item.inPlanBuckets.join(", "))}">In Plan</span>` : ""}
              </div>
              <span class="ticker-sub" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
            </div>
          </td>
          <td>
            <select class="calc-type-select" data-wl-type-sel="${escapeHtml(item.symbol)}" data-wl-group="${escapeHtml(item._listKey)}" style="--type-color:${escapeHtml(typeColor)};" aria-label="Type for ${escapeHtml(item.symbol)}">
              ${typeOptsHtml}
            </select>
          </td>
          <td class="num">${item.price !== null ? fmtMoney(item.price) : `<span class="muted">—</span>`}</td>
          <td class="num ${chgCls}">${item.day_change_pct !== null ? fmtPct(item.day_change_pct, { signed: true }) : "—"}</td>
          <td class="num">
            <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;">
              <strong class="${dipCls}">${dipVal !== null ? fmtPct(dipVal, { signed: true }) : "—"}</strong>
              ${buildRangeBarHtml(item.price, item.week52_low, item.week52_high)}
            </div>
          </td>
          <td class="num muted" style="font-size:12px;">${item.week52_low !== null && item.week52_high !== null ? `${fmtMoney(item.week52_low)} – ${fmtMoney(item.week52_high)}` : "—"}</td>
          <td>${buildSparklineSvg(item.sparkline)}</td>
          <td class="num ${item.forward_yield ? "pos" : "muted"}">${item.forward_yield !== null ? fmtPct(item.forward_yield) : "—"}</td>
          <td class="num muted">${item.expense_ratio !== null && item.expense_ratio !== undefined ? `${Number(item.expense_ratio).toFixed(2)}%` : "—"}</td>
          <td class="num">
            <div style="display:inline-flex; align-items:center; gap:5px;">
              <button type="button" class="btn btn-sm btn-primary" data-wl-add="${escapeHtml(item.symbol)}" data-wl-group="${escapeHtml(item._listKey)}" title="Add ${escapeHtml(item.symbol)} to Paycheck Calculator">+ Add</button>
              <button type="button" class="btn btn-sm" data-wl-edit="${escapeHtml(item.symbol)}" data-wl-group="${escapeHtml(item._listKey)}" title="Edit watchlist ETF">Edit</button>
              <button type="button" class="calc-icon-x" data-wl-del="${escapeHtml(item.symbol)}" data-wl-group="${escapeHtml(item._listKey)}" title="Remove from watchlist" aria-label="Remove ${escapeHtml(item.symbol)} from watchlist">${IconX({ size: 14 })}</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  const allocDiff = summary.unallocated;
  const allocSubHtml = Math.abs(allocDiff) < 0.05
    ? `<span class="pos">${summary.allocatedPctOfPaycheck.toFixed(1)}% of paycheck — Balanced</span>`
    : allocDiff > 0
    ? `<span class="warn-text">${summary.allocatedPctOfPaycheck.toFixed(1)}% (${fmtMoney(allocDiff)} unallocated)</span>`
    : `<span class="neg">${summary.allocatedPctOfPaycheck.toFixed(1)}% (Over by ${fmtMoney(Math.abs(allocDiff))})</span>`;

  const chkPct = summary.totalOrders > 0 ? (summary.checkedOrders / summary.totalOrders) * 100 : 0;

  const allocatorHeaderHtml = `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">Paycheck Allocator</h1>
          <span class="page-date-pill">
            ${IconClock({ size: 16 })}
            ${data.watchlist_last_updated ? `Quotes ${escapeHtml(fmtRelativeTime(data.watchlist_last_updated))}` : "Click Refresh Quotes for live prices"}
          </span>
          <span id="calc-save-status" class="muted" style="font-size:12px;">${escapeHtml(calcState.saveStatus)}</span>
        </div>
        <p class="page-subtitle">Split your paycheck across custom asset buckets &amp; track payday buys</p>
      </div>
      <div class="page-actions">
        <button type="button" class="btn btn-sm" id="calc-copy-btn">Copy Buy Plan</button>
        <button type="button" class="btn btn-sm" id="calc-reset-chk-btn">Reset Checklist</button>
        <button type="button" class="btn btn-sm" id="calc-reset-defaults-btn" title="Restore default calculator settings">Reset Defaults</button>
        <button type="button" class="btn btn-sm btn-primary" id="calc-refresh-btn" ${calcState.refreshing ? "disabled" : ""}>
          ${IconArrowsClockwise({ size: 16, className: `icon-sync ${calcState.refreshing ? "spin" : ""}` })}
          <span>Refresh Quotes</span>
        </button>
      </div>
    </div>
  `;

  const watchlistHeaderHtml = `
    <div class="page-header">
      <div>
        <div class="page-title-row">
          <h1 class="page-title">ETF Watchlist</h1>
          <span class="page-date-pill">
            ${IconClock({ size: 16 })}
            ${data.watchlist_last_updated ? `Quotes ${escapeHtml(fmtRelativeTime(data.watchlist_last_updated))}` : "Click Refresh Quotes for 52W & sparklines"}
          </span>
          <span id="calc-save-status" class="muted" style="font-size:12px;">${escapeHtml(calcState.saveStatus)}</span>
        </div>
        <p class="page-subtitle">Scan 52-week drawdowns, sparklines &amp; 1-click add ETFs to your Paycheck Allocator</p>
      </div>
      <div class="page-actions">
        <button type="button" class="btn btn-sm" id="calc-manage-types-btn">Manage Types</button>
        <button type="button" class="btn btn-sm" id="calc-add-wl-btn">+ Add ETF</button>
        <button type="button" class="btn btn-sm btn-primary" id="calc-refresh-btn" ${calcState.refreshing ? "disabled" : ""}>
          ${IconArrowsClockwise({ size: 16, className: `icon-sync ${calcState.refreshing ? "spin" : ""}` })}
          <span>Refresh Quotes</span>
        </button>
      </div>
    </div>
  `;

  const allocatorBodyHtml = `
    <section class="summary-card calc-hero">
      <div class="calc-hero-top">
        <div class="calc-paycheck-box">
          <label class="section-label" for="calc-paycheck-input" style="margin-bottom:6px;">Paycheck Amount</label>
          <div class="stepper-ctrl calc-paycheck-input-wrap">
            <button type="button" class="stepper-btn calc-paycheck-step-btn" data-paycheck-step="-1" title="Decrease by $50 (Shift: $100)" aria-label="Decrease paycheck amount">−</button>
            <div class="calc-paycheck-field">
              <span class="calc-currency-prefix">$</span>
              <input type="number" id="calc-paycheck-input" class="stepper-input" step="0.01" min="0" value="${Number(summary.paycheck || 0).toFixed(2)}" aria-label="Paycheck amount in dollars" />
            </div>
            <button type="button" class="stepper-btn calc-paycheck-step-btn" data-paycheck-step="1" title="Increase by $50 (Shift: $100)" aria-label="Increase paycheck amount">+</button>
          </div>
          <div class="calc-paycheck-quick-row" aria-label="Quick add paycheck amount">
            <button type="button" class="pill-btn calc-quick-add-btn" data-paycheck-add="25">+$25</button>
            <button type="button" class="pill-btn calc-quick-add-btn" data-paycheck-add="50">+$50</button>
            <button type="button" class="pill-btn calc-quick-add-btn" data-paycheck-add="100">+$100</button>
            <button type="button" class="pill-btn calc-quick-add-btn" data-paycheck-add="1000">+$1,000</button>
          </div>
        </div>

        <div class="calc-split-summary">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <span class="section-label" style="margin:0;">Bucket Split</span>
              <span id="calc-bucket-sum-badge">${renderStatusBadgeHtml(summary.bucketWeightSum)}</span>
              <button type="button" id="calc-bucket-norm-btn" class="btn btn-sm ${isNearHundred(summary.bucketWeightSum) ? "hidden" : ""}">Normalize to 100%</button>
            </div>
            <button type="button" id="calc-add-bucket-btn" class="btn btn-sm">+ Add Bucket</button>
          </div>
          <div id="calc-split-wrap">${buildSplitBarHtml(summary)}</div>
          <div class="calc-bucket-chips">${bucketChipsHtml}</div>
        </div>
      </div>

      <div class="kpi-grid-4" style="margin-top:16px;">
        <div class="kpi-card">
          <span class="kpi-label">Total Allocated</span>
          <span class="kpi-value" id="calc-kpi-allocated-val">${fmtMoney(summary.totalAllocated)}</span>
          <span class="kpi-sub" id="calc-kpi-allocated-sub">${allocSubHtml}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label" id="calc-kpi-div-lbl">${calcState.divPeriod === "month" ? "Est. Monthly Dividend Lift" : "Est. Annual Dividend Lift"}</span>
          <span class="kpi-value pos" id="calc-kpi-div-val">${calcState.divPeriod === "month" ? `+${fmtMoney(summary.totalMonthlyDivLift)}/mo` : `+${fmtMoney(summary.totalAnnualDivLift)}/yr`}</span>
          <span class="kpi-sub" id="calc-kpi-div-sub">${calcState.divPeriod === "month"
            ? `+${fmtMoney(summary.totalAnnualDivLift)}/yr (${(summary.blendedYield / 12).toFixed(2)}%/mo blended yield)`
            : `+${fmtMoney(summary.totalMonthlyDivLift)}/mo (${summary.blendedYield.toFixed(2)}%/yr blended yield)`}</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Payday Buy Progress</span>
          <span class="kpi-value" id="calc-kpi-check-val">${summary.checkedOrders} / ${summary.totalOrders}</span>
          <div class="calc-prog-wrap">
            <span class="progress-mini" style="width:100%; height:6px;"><span id="calc-kpi-check-bar" style="width:${Math.min(100, chkPct).toFixed(1)}%"></span></span>
          </div>
          <span class="kpi-sub" id="calc-kpi-check-sub">${fmtMoney(summary.boughtDollars)} of ${fmtMoney(summary.totalAllocated)} deployed</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-label">Buckets &amp; Tickers</span>
          <span class="kpi-value">${summary.bucketDetails.length} / ${summary.totalOrders}</span>
          <span class="kpi-sub">Active buckets and planned orders</span>
        </div>
      </div>
    </section>

    <div class="calc-buckets-grid">
      ${bucketCardsHtml}
    </div>
  `;

  const watchlistBodyHtml = `
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Watchlist Scanner</h2>
          <p class="page-subtitle" style="margin-top:2px;">Live prices, 52-week drawdown, sparklines &amp; 1-click add to your allocator</p>
        </div>
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <div class="segmented" id="calc-wl-tabs">
            <button type="button" data-wl-tab="dividends" class="${calcState.watchlistTab === "dividends" ? "active" : ""}">Dividends (${wlDiv.length})</button>
            <button type="button" data-wl-tab="growth" class="${calcState.watchlistTab === "growth" ? "active" : ""}">Growth (${wlGro.length})</button>
            <button type="button" data-wl-tab="all" class="${calcState.watchlistTab === "all" ? "active" : ""}">All (${wlDiv.length + wlGro.length})</button>
          </div>
        </div>
      </div>

      <div class="filter-bar" style="margin-bottom:14px; padding:8px 12px;">
        <div class="filter-group">
          <div class="filter-field">
            <span>Type:</span>
            <div class="calc-type-dd" id="calc-wl-cat-dd">
              <button
                type="button"
                class="calc-type-dd-trigger"
                id="calc-wl-cat-btn"
                aria-haspopup="listbox"
                aria-expanded="false"
              >
                <span class="calc-type-dd-trigger-main">
                  ${activeTypeColor ? `<span class="calc-type-dd-dot" style="background:${escapeHtml(activeTypeColor)};"></span>` : ""}
                  <span>${escapeHtml(activeTypeLabel)}</span>
                </span>
                ${IconCaretDown({ size: 14, className: "calc-type-dd-caret" })}
              </button>
              <div class="calc-type-dd-menu hidden" id="calc-wl-cat-menu" role="listbox" aria-label="Filter watchlist by type">
                ${typeDdOptions.map((opt) => {
                  const isActive = calcState.watchlistCategory === opt.value;
                  return `
                    <button
                      type="button"
                      role="option"
                      aria-selected="${isActive ? "true" : "false"}"
                      class="calc-type-dd-item ${isActive ? "active" : ""}"
                      data-wl-cat-val="${escapeHtml(opt.value)}"
                    >
                      <span class="calc-type-dd-item-left">
                        <span class="calc-type-dd-dot" style="${opt.color ? `background:${escapeHtml(opt.color)};` : "background:transparent; border:1px solid var(--border-strong);"}"></span>
                        <span>${escapeHtml(opt.label)}</span>
                      </span>
                      <span class="calc-type-dd-item-right">
                        <span class="calc-type-dd-count">${opt.count}</span>
                        <span class="calc-type-dd-check" aria-hidden="true">${isActive ? "✓" : ""}</span>
                      </span>
                    </button>
                  `;
                }).join("")}
              </div>
            </div>
          </div>
          <label class="filter-field">
            Search:
            <input type="text" id="calc-wl-search" placeholder="Ticker or name…" value="${escapeHtml(calcState.watchlistSearch)}" />
          </label>
        </div>
        <span class="muted" style="font-size:12px;">Showing ${sortedWl.length} of ${rawWl.length} ETFs</span>
      </div>

      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              ${thWlSort("symbol", "Asset", false)}
              ${thWlSort("category", "Type", false)}
              ${thWlSort("price", "Price")}
              ${thWlSort("day_change_pct", "Today %")}
              ${thWlSort("pct_from_high", "% Off 52W High")}
              ${thWlSort("week52_high", "52W Range")}
              <th>52W Trend</th>
              ${thWlSort("forward_yield", "Est. Yield")}
              ${thWlSort("expense_ratio", "Exp. Ratio")}
              <th class="num">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${wlRowsHtml || `<tr><td colspan="10" class="empty-state">No watchlist ETFs match your filter.</td></tr>`}
          </tbody>
        </table>
      </div>
    </section>
  `;

  root.innerHTML = isWatchlist
    ? `${watchlistHeaderHtml}${watchlistBodyHtml}`
    : `${allocatorHeaderHtml}${allocatorBodyHtml}`;

  // Bind Paycheck Input (live DOM recalculation without losing focus)
  const paycheckInp = root.querySelector("#calc-paycheck-input");
  if (paycheckInp) {
    paycheckInp.oninput = () => {
      const val = Math.max(0, Number(paycheckInp.value || 0));
      calcState.data.config.paycheck_amount = Number.isNaN(val) ? 0 : val;
      updateComputedDom(root);
      scheduleSaveConfig(root);
    };
    paycheckInp.onblur = () => {
      paycheckInp.value = Number(calcState.data.config.paycheck_amount || 0).toFixed(2);
    };
  }
  root.querySelectorAll("[data-paycheck-step]").forEach((btn) => {
    btn.onclick = (e) => {
      if (!paycheckInp) return;
      const dir = Number(btn.dataset.paycheckStep || 0);
      const stepSize = e.shiftKey ? 100 : (e.altKey ? 1 : 50);
      const cur = Math.max(0, Number(calcState.data.config.paycheck_amount || 0));
      const next = Math.max(0, Math.round((cur + dir * stepSize) * 100) / 100);
      calcState.data.config.paycheck_amount = next;
      paycheckInp.value = next.toFixed(2);
      updateComputedDom(root);
      scheduleSaveConfig(root);
    };
  });
  root.querySelectorAll("[data-paycheck-add]").forEach((btn) => {
    btn.onclick = () => {
      if (!paycheckInp) return;
      const addAmt = Number(btn.dataset.paycheckAdd || 0);
      const cur = Math.max(0, Number(calcState.data.config.paycheck_amount || 0));
      const next = Math.max(0, Math.round((cur + addAmt) * 100) / 100);
      calcState.data.config.paycheck_amount = next;
      paycheckInp.value = next.toFixed(2);
      updateComputedDom(root);
      scheduleSaveConfig(root);
    };
  });

  // Dual-bucket interactive slider
  const splitSlider = root.querySelector("#calc-split-slider");
  if (splitSlider) {
    splitSlider.oninput = () => {
      const buckets = calcState.data.config.buckets || [];
      if (buckets.length !== 2) return;
      rebalanceBuckets(buckets, buckets[0].id, Number(splitSlider.value));
      syncBucketControlsDom(root, null);
      updateComputedDom(root);
      scheduleSaveConfig(root);
    };
  }

  // Bucket split weight inputs & stepper clickers (linked to always sum to 100%)
  root.querySelectorAll("[data-bucket-weight]").forEach((inp) => {
    inp.oninput = () => {
      const bid = inp.dataset.bucketWeight;
      const buckets = calcState.data.config.buckets || [];
      if (!buckets.some((x) => x.id === bid)) return;
      const parsed = Number(inp.value);
      let val = Number.isNaN(parsed) ? 0 : parsed;
      if (val > 100) {
        val = 100;
        inp.value = "100";
      } else if (val < 0) {
        val = 0;
        inp.value = "0";
      }
      rebalanceBuckets(buckets, bid, val);
      syncBucketControlsDom(root, bid);
      updateComputedDom(root);
      scheduleSaveConfig(root);
    };
    inp.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        inp.blur();
      }
    };
  });
  root.querySelectorAll("[data-bucket-step]").forEach((btn) => {
    btn.onclick = (e) => {
      const bid = btn.dataset.bucketStep;
      const buckets = calcState.data.config.buckets || [];
      const b = buckets.find((x) => x.id === bid);
      if (!b) return;
      const delta = (e.shiftKey ? 5 : 1) * Number(btn.dataset.dir || 0);
      rebalanceBuckets(buckets, bid, Number(b.weight_pct || 0) + delta);
      syncBucketControlsDom(root, null);
      updateComputedDom(root);
      scheduleSaveConfig(root);
    };
  });

  // Asset weight inputs, stepper clickers & per-row pin/lock (locked to 100% per bucket)
  root.querySelectorAll("[data-asset-weight]").forEach((inp) => {
    inp.oninput = () => {
      const [bid, sym] = inp.dataset.assetWeight.split(":");
      const b = (calcState.data.config.buckets || []).find((x) => x.id === bid);
      const a = b?.assets?.find((x) => x.symbol === sym);
      if (!a) return;
      const parsed = Number(inp.value);
      const val = Number.isNaN(parsed) ? 0 : Math.max(0, parsed);
      const res = rebalanceBucketAssets(b, sym, val);
      if (res.constrained || val > 100 || parsed < 0) {
        inp.value = formatWeightInputVal(a.weight_pct);
      }
      syncAssetInputsDom(root, b, sym);
      updateComputedDom(root);
      scheduleSaveConfig(root);
    };
    inp.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        inp.blur();
      }
    };
  });
  root.querySelectorAll("[data-asset-step]").forEach((btn) => {
    btn.onclick = (e) => {
      const key = btn.dataset.assetStep;
      const [bid, sym] = key.split(":");
      const b = (calcState.data.config.buckets || []).find((x) => x.id === bid);
      const a = b?.assets?.find((x) => x.symbol === sym);
      if (!a) return;
      const delta = (e.shiftKey ? 5 : 0.5) * Number(btn.dataset.dir || 0);
      const res = rebalanceBucketAssets(b, sym, Number(a.weight_pct || 0) + delta);
      if (res.reason === "all_others_locked") {
        showToast("All other tickers in this bucket are locked. Unlock one to adjust.", "info");
      }
      syncAssetInputsDom(root, b, null);
      updateComputedDom(root);
      scheduleSaveConfig(root);
    };
  });
  root.querySelectorAll("[data-asset-lock]").forEach((btn) => {
    btn.onclick = async () => {
      const [bid, sym] = btn.dataset.assetLock.split(":");
      const b = (calcState.data.config.buckets || []).find((x) => x.id === bid);
      const a = b?.assets?.find((x) => x.symbol === sym);
      if (!a) return;
      a.locked = !a.locked;
      await saveConfigNow(root, { rerender: true });
    };
  });

  // Pending focus from "+ Add" watchlist action (only on allocator view)
  if (!isWatchlist && calcState.pendingFocusKey) {
    const key = calcState.pendingFocusKey;
    calcState.pendingFocusKey = null;
    const targetInp = root.querySelector(`[data-asset-weight="${CSS.escape(key)}"]`);
    if (targetInp) {
      targetInp.scrollIntoView({ behavior: "smooth", block: "center" });
      targetInp.focus();
      targetInp.select?.();
    }
  }

  // Payday checklist toggles
  root.querySelectorAll("[data-check-key]").forEach((chk) => {
    chk.onchange = async () => {
      const key = chk.dataset.checkKey;
      const cur = new Set(calcState.data.config.checklist?.checked_keys || []);
      if (chk.checked) cur.add(key);
      else cur.delete(key);
      calcState.data.config.checklist = { checked_keys: [...cur], updated_at: new Date().toISOString() };
      updateComputedDom(root);
      await saveConfigNow(root, { rerender: false });
    };
  });

  // Bucket actions
  root.querySelector("#calc-add-bucket-btn")?.addEventListener("click", () => openAddBucketModal(root));
  root.querySelector("#calc-bucket-norm-btn")?.addEventListener("click", async () => {
    normalizeWeightsList(calcState.data.config.buckets);
    await saveConfigNow(root, { rerender: true });
    showToast("Bucket split normalized to 100%.", "success");
  });
  root.querySelectorAll("[data-edit-bucket]").forEach((btn) => {
    btn.onclick = () => {
      const b = (calcState.data.config.buckets || []).find((x) => x.id === btn.dataset.editBucket);
      if (b) openEditBucketModal(root, b);
    };
  });
  root.querySelectorAll("[data-del-bucket]").forEach((btn) => {
    btn.onclick = async () => {
      const buckets = calcState.data.config.buckets || [];
      if (buckets.length <= 1) return;
      const target = buckets.find((x) => x.id === btn.dataset.delBucket);
      const remaining = buckets.filter((x) => x.id !== btn.dataset.delBucket);
      normalizeWeightsList(remaining);
      calcState.data.config.buckets = remaining;
      await saveConfigNow(root, { rerender: true });
      showToast(`Removed bucket "${target?.name || ""}".`, "info");
    };
  });

  // Per-bucket asset actions
  root.querySelectorAll("[data-add-asset]").forEach((btn) => {
    btn.onclick = () => {
      const b = (calcState.data.config.buckets || []).find((x) => x.id === btn.dataset.addAsset);
      if (b) openAddAssetModal(root, b);
    };
  });
  root.querySelectorAll("[data-card-norm]").forEach((btn) => {
    btn.onclick = async () => {
      const b = (calcState.data.config.buckets || []).find((x) => x.id === btn.dataset.cardNorm);
      if (!b) return;
      normalizeWeightsList(b.assets);
      await saveConfigNow(root, { rerender: true });
      showToast(`Normalized ${b.name} weights to 100%.`, "success");
    };
  });
  root.querySelectorAll("[data-del-asset]").forEach((btn) => {
    btn.onclick = async () => {
      const [bid, sym] = btn.dataset.delAsset.split(":");
      const b = (calcState.data.config.buckets || []).find((x) => x.id === bid);
      if (!b) return;
      b.assets = (b.assets || []).filter((a) => a.symbol !== sym);
      rebalanceRemainingAfterDelete(b.assets);
      await saveConfigNow(root, { rerender: true });
      showToast(`Removed ${sym} from ${b.name}.`, "info");
    };
  });
  root.querySelectorAll("[data-div-period]").forEach((btn) => {
    btn.onclick = () => {
      const nextPeriod = btn.dataset.divPeriod === "month" ? "month" : "year";
      calcState.divPeriod = nextPeriod;
      localStorage.setItem("ye_calc_div_period", nextPeriod);
      root.querySelectorAll("[data-div-period]").forEach((b) => {
        b.classList.toggle("active", b.dataset.divPeriod === nextPeriod);
      });
      updateComputedDom(root);
    };
  });
  root.querySelectorAll("[data-open-types]").forEach((btn) => {
    btn.onclick = () => openManageTypesModal(root, btn.dataset.openTypes);
  });
  root.querySelectorAll("[data-open-pos]").forEach((btn) => {
    btn.onclick = () => openPositionModal(btn.dataset.openPos, () => withPreservedFocus(root, () => renderCalculator(root, { reuseData: false })));
  });

  // Header actions
  root.querySelector("#calc-copy-btn")?.addEventListener("click", () => {
    copyBuyPlan(computeSummary(calcState.data.config, calcState.data.quotes || {}));
  });
  root.querySelector("#calc-reset-chk-btn")?.addEventListener("click", async () => {
    calcState.data.config.checklist = { checked_keys: [], updated_at: new Date().toISOString() };
    await saveConfigNow(root, { rerender: true });
    showToast("Payday buy checklist reset.", "info");
  });
  root.querySelector("#calc-reset-defaults-btn")?.addEventListener("click", () => {
    openModal(
      "Reset Calculator to Defaults?",
      `
        <p class="muted" style="margin:0; font-size:13px;">This restores the default $1,000 paycheck, Income / Dividends (50%) &amp; Core / Growth (50%) starter buckets, and an empty watchlist. Your portfolio positions and transactions are untouched.</p>
        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:14px;">
          <button type="button" class="btn" id="rd-cancel">Cancel</button>
          <button type="button" class="btn btn-danger" id="rd-confirm">Restore Defaults</button>
        </div>
      `,
      (body) => {
        body.querySelector("#rd-cancel").onclick = closeModal;
        body.querySelector("#rd-confirm").onclick = async () => {
          try {
            const res = await apiFetch("/api/calculator/reset", {
              method: "POST",
              body: { account_id: state.accountId },
            });
            calcState.data = res;
            closeModal();
            showToast("Calculator reset to defaults.", "success");
            await renderCalculator(root, { reuseData: true });
          } catch (err) {
            showToast(err.message, "error");
          }
        };
      }
    );
  });
  root.querySelector("#calc-refresh-btn")?.addEventListener("click", () => refreshWatchlistMetrics(root, null, { silent: false }));

  // Watchlist controls
  root.querySelectorAll("#calc-wl-tabs button").forEach((btn) => {
    btn.onclick = () => {
      calcState.watchlistTab = btn.dataset.wlTab;
      withPreservedFocus(root, () => renderCalculator(root, { reuseData: true }));
    };
  });
  if (closeWlCatMenuCleanup) {
    closeWlCatMenuCleanup();
    closeWlCatMenuCleanup = null;
  }
  const catDd = root.querySelector("#calc-wl-cat-dd");
  const catBtn = root.querySelector("#calc-wl-cat-btn");
  const catMenu = root.querySelector("#calc-wl-cat-menu");
  if (catDd && catBtn && catMenu) {
    const closeCatMenu = () => {
      catDd.classList.remove("is-open");
      catMenu.classList.add("hidden");
      catBtn.setAttribute("aria-expanded", "false");
    };
    const openCatMenu = () => {
      catDd.classList.add("is-open");
      catMenu.classList.remove("hidden");
      catBtn.setAttribute("aria-expanded", "true");
    };
    catBtn.onclick = (e) => {
      e.stopPropagation();
      if (catMenu.classList.contains("hidden")) openCatMenu();
      else closeCatMenu();
    };
    catMenu.querySelectorAll("[data-wl-cat-val]").forEach((optBtn) => {
      optBtn.onclick = () => {
        const nextVal = optBtn.dataset.wlCatVal || "all";
        closeCatMenu();
        if (nextVal !== calcState.watchlistCategory) {
          calcState.watchlistCategory = nextVal;
          renderCalculator(root, { reuseData: true });
        }
      };
    });
    const onDocClick = (e) => {
      if (!catDd.isConnected) {
        closeWlCatMenuCleanup?.();
        closeWlCatMenuCleanup = null;
        return;
      }
      if (!catDd.contains(e.target)) closeCatMenu();
    };
    const onDocKey = (e) => {
      if (e.key === "Escape") closeCatMenu();
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onDocKey);
    closeWlCatMenuCleanup = () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onDocKey);
    };
  }
  const searchInp = root.querySelector("#calc-wl-search");
  if (searchInp) {
    searchInp.oninput = () => {
      calcState.watchlistSearch = searchInp.value;
      const pos = searchInp.selectionStart;
      renderCalculator(root, { reuseData: true }).then(() => {
        const next = root.querySelector("#calc-wl-search");
        if (next) {
          next.focus({ preventScroll: true });
          if (typeof pos === "number") next.setSelectionRange(pos, pos);
        }
      });
    };
  }
  root.querySelectorAll("[data-wl-sort]").forEach((th) => {
    th.onclick = () => {
      const col = th.dataset.wlSort;
      if (calcState.sortCol === col) {
        calcState.sortDir = calcState.sortDir === "asc" ? "desc" : "asc";
      } else {
        calcState.sortCol = col;
        calcState.sortDir = col === "symbol" || col === "category" || col === "pct_from_high" ? "asc" : "desc";
      }
      renderCalculator(root, { reuseData: true });
    };
  });

  root.querySelector("#calc-manage-types-btn")?.addEventListener("click", () => {
    openManageTypesModal(root);
  });
  root.querySelector("#calc-add-wl-btn")?.addEventListener("click", () => {
    const defGroup = calcState.watchlistTab === "growth" ? "growth" : "dividends";
    openWatchlistModal(root, null, defGroup);
  });
  root.querySelectorAll("[data-wl-type-sel]").forEach((sel) => {
    sel.onchange = async () => {
      const sym = sel.dataset.wlTypeSel;
      const nextType = sel.value;
      setSymbolType(sym, nextType);
      await saveConfigNow(root, { rerender: true });
      showToast(`Assigned ${sym} to ${nextType || "Unassigned"}.`, "success");
    };
  });

  // 1-click "+ Add" from Watchlist to Bucket
  root.querySelectorAll("[data-wl-add]").forEach((btn) => {
    btn.onclick = async () => {
      const sym = btn.dataset.wlAdd;
      const grp = btn.dataset.wlGroup;
      const buckets = calcState.data.config.buckets || [];
      const matching = buckets.find((b) => b.id === grp) || buckets.find((b) => b.name.toLowerCase().includes(grp === "growth" ? "growth" : "dividend"));

      if (matching && buckets.length <= 2) {
        if ((matching.assets || []).some((a) => a.symbol === sym)) {
          const inp = root.querySelector(`[data-asset-weight="${CSS.escape(`${matching.id}:${sym}`)}"]`);
          inp?.scrollIntoView({ behavior: "smooth", block: "center" });
          inp?.focus();
          showToast(`${sym} is already in ${matching.name}.`, "info");
          return;
        }
        const initialW = matching.assets.length === 0 ? 100 : 5;
        matching.assets.push({ symbol: sym, weight_pct: initialW, locked: false });
        rebalanceBucketAssets(matching, sym, initialW);
        if (!isWatchlist) calcState.pendingFocusKey = `${matching.id}:${sym}`;
        await saveConfigNow(root, { rerender: true });
        showToast(`Added ${sym} (${formatWeightInputVal(matching.assets.find((x) => x.symbol === sym)?.weight_pct ?? initialW)}%) to ${matching.name}.`, "success");
      } else {
        openPickBucketModal(root, sym);
      }
    };
  });

  root.querySelectorAll("[data-wl-edit]").forEach((btn) => {
    btn.onclick = () => {
      const sym = btn.dataset.wlEdit;
      const grp = btn.dataset.wlGroup;
      const list = calcState.data.config.watchlist[grp] || [];
      const item = list.find((x) => x.symbol === sym);
      if (item) openWatchlistModal(root, { ...item, _listKey: grp }, grp);
    };
  });

  root.querySelectorAll("[data-wl-del]").forEach((btn) => {
    btn.onclick = async () => {
      const sym = btn.dataset.wlDel;
      const grp = btn.dataset.wlGroup;
      calcState.data.config.watchlist[grp] = (calcState.data.config.watchlist[grp] || []).filter((x) => x.symbol !== sym);
      await saveConfigNow(root, { rerender: true });
      showToast(`Removed ${sym} from ${grp} watchlist.`, "info");
    };
  });

  // Sparkline tooltips
  root.querySelectorAll(".calc-sparkline").forEach((svg) => {
    const htmlFn = () => {
      const pct = Number(svg.dataset.sparkPct || 0);
      const cls = pct >= 0 ? "pos" : "neg";
      return `
        <div><strong>52-Week Trend</strong></div>
        <div>${escapeHtml(svg.dataset.sparkStart)} → ${escapeHtml(svg.dataset.sparkEnd)}</div>
        <div>${fmtMoney(Number(svg.dataset.sparkFirst))} → ${fmtMoney(Number(svg.dataset.sparkLast))} (<span class="${cls}">${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%</span>)</div>
      `;
    };
    svg.addEventListener("mousemove", (evt) => showTooltip(evt, htmlFn()));
    svg.addEventListener("mouseleave", hideTooltip);
  });
}
