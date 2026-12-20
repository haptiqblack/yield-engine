// Isolated zero-dependency SVG chart library for the Experimental Lab view
import { state } from "../app.js";
import { hideTooltip, showTooltip } from "../charts.js";

function svgEl(tag, attrs = {}, text = "") {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== "") el.textContent = text;
  return el;
}

function mountResponsiveSvg(container, renderFn) {
  if (!container) return;
  if (container._expRo) {
    container._expRo.disconnect();
  }
  const draw = () => {
    if (!container.isConnected) {
      if (container._expRo) container._expRo.disconnect();
      return;
    }
    const w = Math.max(240, Math.floor(container.clientWidth || 600));
    const h = Math.max(140, Number(container.dataset.height || container.clientHeight || 250));
    renderFn(w, h);
  };
  draw();
  const ro = new ResizeObserver(() => {
    if (!container.isConnected) {
      ro.disconnect();
      return;
    }
    draw();
  });
  ro.observe(container);
  container._expRo = ro;
}

function bindTip(el, getHtml) {
  el.addEventListener("mousemove", (evt) => {
    if (evt.sourceCapabilities && evt.sourceCapabilities.firesTouchEvents) return;
    showTooltip(evt, getHtml());
  });
  el.addEventListener("mouseleave", hideTooltip);
  el.addEventListener("pointerdown", (evt) => {
    if (evt.pointerType === "touch" || evt.pointerType === "pen") {
      evt.stopPropagation();
      showTooltip(evt, getHtml());
    }
  });
}

function fmtShortMoney(v) {
  if (state.privacy) return "••••";
  if (Math.abs(v) < 0.005) return "$0";
  const abs = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}K`;
  return `${sign}$${Math.round(abs)}`;
}

function fmtShortPct(v) {
  const num = Number(v || 0);
  const s = Math.abs(num) >= 10 ? num.toFixed(0) : num.toFixed(1);
  return `${num > 0 ? "+" : ""}${s}%`;
}

function niceScale(rawMin, rawMax, intervals = 4) {
  let lo = Number.isFinite(rawMin) ? rawMin : 0;
  let hi = Number.isFinite(rawMax) ? rawMax : 10;
  if (lo === hi) {
    lo -= 5;
    hi += 5;
  }
  const padAmt = (hi - lo) * 0.08;
  lo -= padAmt;
  hi += padAmt;
  const span = hi - lo || 1;
  const rough = span / Math.max(1, intervals);
  const pow = 10 ** Math.floor(Math.log10(rough));
  const mults = [1, 2, 2.5, 5, 10];
  let step = mults[mults.length - 1] * pow;
  for (const m of mults) {
    if (m * pow >= rough) {
      step = m * pow;
      break;
    }
  }
  const nMin = Math.floor(lo / step) * step;
  const nMax = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = nMin; v <= nMax + step * 0.001; v += step) {
    ticks.push(Math.abs(v) < step * 1e-9 ? 0 : Math.round(v * 1e4) / 1e4);
  }
  return { min: nMin, max: nMax, ticks };
}

function drawGrid(svg, { pad, W, ch, scale, tickFmt }) {
  const span = scale.max - scale.min || 1;
  for (const val of scale.ticks) {
    const y = pad.top + ((scale.max - val) / span) * ch;
    const isZero = Math.abs(val) < 1e-9;
    const attrs = {
      x1: pad.left,
      y1: y,
      x2: W - pad.right,
      y2: y,
      stroke: isZero ? "rgba(148,163,184,0.34)" : "rgba(148,163,184,0.12)",
      "stroke-width": isZero ? 1.2 : 1,
    };
    if (!isZero) attrs["stroke-dasharray"] = "3 3";
    svg.appendChild(svgEl("line", attrs));
    svg.appendChild(svgEl("text", {
      x: pad.left - 8,
      y: y + 3.5,
      "text-anchor": "end",
      fill: isZero ? "#cbd5e1" : "#8fa0b8",
      "font-size": 10.5,
      style: "font-variant-numeric: tabular-nums;",
    }, tickFmt(val)));
  }
}

function pickLabelIndices(n, maxLabels = 7) {
  if (n <= maxLabels) return new Set(Array.from({ length: n }, (_, i) => i));
  const out = new Set([0, n - 1]);
  const step = (n - 1) / (maxLabels - 1);
  for (let i = 1; i < maxLabels - 1; i++) {
    out.add(Math.round(i * step));
  }
  return out;
}

// 1. Dual Line Benchmark Comparison Chart (Portfolio TWR vs Benchmark)
export function renderBenchmarkLineChart(container, series, benchLabel, fmtPctFn) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!series || series.length < 2) {
      container.innerHTML = `<div class="empty-state">Need at least 2 monthly snapshots to plot performance.</div>`;
      return;
    }

    const vals = [0];
    series.forEach((d) => {
      if (d.portfolio_pct !== null && d.portfolio_pct !== undefined) vals.push(Number(d.portfolio_pct));
      if (d.benchmark_pct !== null && d.benchmark_pct !== undefined) vals.push(Number(d.benchmark_pct));
    });
    const scale = niceScale(Math.min(...vals), Math.max(...vals), 4);
    const pad = { top: 18, right: 16, bottom: 30, left: 56 };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const xAt = (i) => pad.left + (i / (series.length - 1)) * cw;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;
    const yZero = Math.max(pad.top, Math.min(pad.top + ch, yAt(0)));

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const defs = svgEl("defs");
    const grad = svgEl("linearGradient", { id: "exp-twr-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": "#8ddcdc", "stop-opacity": "0.26" }));
    grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": "#8ddcdc", "stop-opacity": "0.0" }));
    defs.appendChild(grad);
    svg.appendChild(defs);

    drawGrid(svg, { pad, W, ch, scale, tickFmt: fmtShortPct });

    const pPts = series.map((d, i) => ({ x: xAt(i), y: yAt(Number(d.portfolio_pct || 0)), d }));
    const pLine = pPts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
    const pArea = `${pLine} L ${pPts[pPts.length - 1].x.toFixed(1)} ${yZero.toFixed(1)} L ${pPts[0].x.toFixed(1)} ${yZero.toFixed(1)} Z`;
    svg.appendChild(svgEl("path", { d: pArea, fill: "url(#exp-twr-grad)" }));

    const bPts = series
      .map((d, i) => (d.benchmark_pct !== null && d.benchmark_pct !== undefined ? { x: xAt(i), y: yAt(Number(d.benchmark_pct)), d } : null))
      .filter(Boolean);
    if (bPts.length >= 2) {
      const bLine = bPts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
      svg.appendChild(svgEl("path", {
        d: bLine, fill: "none", stroke: "#a59ad1", "stroke-width": 2, "stroke-dasharray": "5 4",
      }));
    }

    svg.appendChild(svgEl("path", { d: pLine, fill: "none", stroke: "#8ddcdc", "stroke-width": 2.4 }));

    const labels = pickLabelIndices(series.length, W < 500 ? 5 : 8);
    const slotW = cw / Math.max(1, series.length - 1);
    series.forEach((d, i) => {
      const x = xAt(i);
      const yp = yAt(Number(d.portfolio_pct || 0));
      svg.appendChild(svgEl("circle", {
        cx: x, cy: yp, r: 3, fill: "#a6e6e6", stroke: "#090a0b", "stroke-width": 1.2,
      }));
      if (labels.has(i)) {
        svg.appendChild(svgEl("text", {
          x, y: H - 9,
          "text-anchor": i === 0 ? "start" : i === series.length - 1 ? "end" : "middle",
          fill: "#94a3b8", "font-size": 10,
        }, d.label || d.date.slice(0, 7)));
      }
      const hit = svgEl("rect", {
        x: Math.max(pad.left, x - slotW / 2),
        y: pad.top,
        width: slotW,
        height: ch,
        fill: "transparent",
        cursor: "crosshair",
      });
      bindTip(hit, () => {
        const pv = Number(d.portfolio_pct || 0);
        const bv = d.benchmark_pct;
        const spread = bv !== null && bv !== undefined ? pv - Number(bv) : null;
        return `
          <div><strong>${d.date}</strong></div>
          <div>Portfolio TWR: <strong class="${pv >= 0 ? "pos" : "neg"}">${fmtPctFn(pv, { signed: true })}</strong></div>
          ${bv !== null && bv !== undefined ? `<div>${benchLabel}: <strong style="color:#c4b5fd">${fmtPctFn(bv, { signed: true })}</strong></div>` : ""}
          ${spread !== null ? `<div class="muted">Active Spread: <strong class="${spread >= 0 ? "pos" : "neg"}">${fmtPctFn(spread, { signed: true })}</strong></div>` : ""}
        `;
      });
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}

// 2. Underwater Drawdown Chart
export function renderDrawdownChart(container, series, benchLabel, fmtPctFn) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!series || series.length < 2) {
      container.innerHTML = `<div class="empty-state">Not enough data for drawdown chart.</div>`;
      return;
    }

    const vals = [0];
    series.forEach((d) => {
      vals.push(Number(d.portfolio_dd_pct || 0));
      if (d.benchmark_dd_pct !== null && d.benchmark_dd_pct !== undefined) vals.push(Number(d.benchmark_dd_pct));
    });
    const minV = Math.min(-2, ...vals);
    const scale = niceScale(minV, 0, 3);
    scale.max = 0;
    const pad = { top: 14, right: 16, bottom: 28, left: 54 };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const xAt = (i) => pad.left + (i / (series.length - 1)) * cw;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const defs = svgEl("defs");
    const grad = svgEl("linearGradient", { id: "exp-dd-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": "#e55b5b", "stop-opacity": "0.06" }));
    grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": "#e55b5b", "stop-opacity": "0.35" }));
    defs.appendChild(grad);
    svg.appendChild(defs);

    drawGrid(svg, { pad, W, ch, scale, tickFmt: fmtShortPct });

    const pPts = series.map((d, i) => ({ x: xAt(i), y: yAt(Math.min(0, Number(d.portfolio_dd_pct || 0))) }));
    const pLine = pPts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
    const pArea = `${pLine} L ${pPts[pPts.length - 1].x.toFixed(1)} ${pad.top.toFixed(1)} L ${pPts[0].x.toFixed(1)} ${pad.top.toFixed(1)} Z`;
    svg.appendChild(svgEl("path", { d: pArea, fill: "url(#exp-dd-grad)" }));
    svg.appendChild(svgEl("path", { d: pLine, fill: "none", stroke: "#e55b5b", "stroke-width": 2 }));

    const bPts = series
      .map((d, i) => (d.benchmark_dd_pct !== null && d.benchmark_dd_pct !== undefined ? { x: xAt(i), y: yAt(Math.min(0, Number(d.benchmark_dd_pct))) } : null))
      .filter(Boolean);
    if (bPts.length >= 2) {
      const bLine = bPts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
      svg.appendChild(svgEl("path", { d: bLine, fill: "none", stroke: "#a59ad1", "stroke-width": 1.6, "stroke-dasharray": "4 3" }));
    }

    const labels = pickLabelIndices(series.length, W < 500 ? 5 : 8);
    const slotW = cw / Math.max(1, series.length - 1);
    series.forEach((d, i) => {
      const x = xAt(i);
      if (labels.has(i)) {
        svg.appendChild(svgEl("text", {
          x, y: H - 8,
          "text-anchor": i === 0 ? "start" : i === series.length - 1 ? "end" : "middle",
          fill: "#94a3b8", "font-size": 10,
        }, d.label || d.date.slice(0, 7)));
      }
      const hit = svgEl("rect", {
        x: Math.max(pad.left, x - slotW / 2), y: pad.top, width: slotW, height: ch,
        fill: "transparent", cursor: "crosshair",
      });
      bindTip(hit, () => `
        <div><strong>${d.date}</strong></div>
        <div>Portfolio Drawdown: <strong class="neg">${fmtPctFn(d.portfolio_dd_pct)}</strong></div>
        ${d.benchmark_dd_pct !== null && d.benchmark_dd_pct !== undefined ? `<div>${benchLabel}: <strong style="color:#c4b5fd">${fmtPctFn(d.benchmark_dd_pct)}</strong></div>` : ""}
      `);
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}

// 3. Long-Term Forecast Chart (Value stacked bars OR Monthly/Annual Income bars + goal line)
export function renderForecastChart(container, yearsData, mode, goalValue, fmtMoneyFn) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!yearsData || yearsData.length === 0) {
      container.innerHTML = `<div class="empty-state">Adjust forecast inputs to simulate growth.</div>`;
      return;
    }

    const isIncome = mode === "income";
    const seriesVals = yearsData.map((y) => (isIncome ? Number(y.monthly_income || 0) : Number(y.net_equity || 0)));
    const maxVal = Math.max(100, ...seriesVals, Number(goalValue || 0) > 0 ? Number(goalValue) * 1.05 : 0);
    const scale = niceScale(0, maxVal, 4);
    scale.min = 0;

    const pad = { top: 20, right: 16, bottom: 30, left: state.privacy ? 52 : 66 };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;
    const yZero = yAt(0);

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    drawGrid(svg, { pad, W, ch, scale, tickFmt: fmtShortMoney });

    const slotW = cw / yearsData.length;
    const barW = Math.max(6, Math.min(36, slotW * 0.68));
    const stepLbl = yearsData.length > 20 ? 5 : yearsData.length > 12 ? 2 : 1;

    yearsData.forEach((row, idx) => {
      const cx = pad.left + idx * slotW + slotW / 2;
      const bx = cx - barW / 2;

      if (isIncome) {
        const yTop = yAt(Number(row.monthly_income || 0));
        const reached = goalValue > 0 && Number(row.monthly_income || 0) >= goalValue;
        svg.appendChild(svgEl("rect", {
          x: bx, y: yTop, width: barW, height: Math.max(2, yZero - yTop),
          rx: 3, fill: reached ? "#34c77b" : "#a59ad1",
        }));
      } else {
        const startPrincipal = Math.max(0, Number(row.start_equity || 0));
        const contribs = Math.max(0, Number(row.cum_contributions || 0));
        const total = Math.max(0, Number(row.net_equity || 0));
        const growth = Math.max(0, total - startPrincipal - contribs);

        const hBase = Math.max(0, yZero - yAt(Math.min(startPrincipal, total)));
        const hContrib = Math.max(0, yAt(Math.min(startPrincipal, total)) - yAt(Math.min(startPrincipal + contribs, total)));
        const hGrowth = Math.max(0, yAt(Math.min(startPrincipal + contribs, total)) - yAt(total));

        if (hBase > 0) {
          svg.appendChild(svgEl("rect", { x: bx, y: yZero - hBase, width: barW, height: hBase, fill: "#5b9fe5" }));
        }
        if (hContrib > 0) {
          svg.appendChild(svgEl("rect", { x: bx, y: yZero - hBase - hContrib, width: barW, height: hContrib, fill: "#8ddcdc" }));
        }
        if (hGrowth > 0) {
          svg.appendChild(svgEl("rect", { x: bx, y: yZero - hBase - hContrib - hGrowth, width: barW, height: hGrowth, rx: 3, fill: "#34c77b" }));
        }
      }

      if (idx === 0 || idx === yearsData.length - 1 || row.year_offset % stepLbl === 0) {
        svg.appendChild(svgEl("text", {
          x: cx, y: H - 9, "text-anchor": "middle", fill: "#94a3b8", "font-size": 10,
        }, `Y${row.year_offset}`));
      }

      const hit = svgEl("rect", {
        x: pad.left + idx * slotW, y: pad.top, width: slotW, height: ch,
        fill: "transparent", cursor: "pointer",
      });
      bindTip(hit, () => `
        <div><strong>Year ${row.year_offset} (${row.calendar_year})</strong></div>
        <div>Net Equity: <strong>${fmtMoneyFn(row.net_equity)}</strong></div>
        <div>No-DRIP Comparison: <span class="muted">${fmtMoneyFn(row.net_equity_no_drip)}</span></div>
        <div>Est. Monthly Income: <strong class="pos">${fmtMoneyFn(row.monthly_income)}/mo</strong></div>
        <div>Cum. Contributions: <span style="color:#8ddcdc">${fmtMoneyFn(row.cum_contributions)}</span></div>
        <div>Cum. Dividends: <span class="pos">${fmtMoneyFn(row.cum_dividends)}</span></div>
      `);
      svg.appendChild(hit);
    });

    if (goalValue > 0 && goalValue <= scale.max) {
      const gy = yAt(goalValue);
      svg.appendChild(svgEl("line", {
        x1: pad.left, y1: gy, x2: W - pad.right, y2: gy,
        stroke: "#e2a93b", "stroke-width": 1.6, "stroke-dasharray": "6 4",
      }));
      svg.appendChild(svgEl("text", {
        x: W - pad.right - 4, y: Math.max(pad.top + 10, gy - 5),
        "text-anchor": "end", fill: "#e2a93b", "font-size": 10.5, "font-weight": 600,
      }, `Goal: ${fmtShortMoney(goalValue)}${isIncome ? "/mo" : ""}`));
    }

    container.appendChild(svg);
  });
}

// 4. Rebalancer Horizontal Drift Bar Chart
export function renderDriftBarChart(container, items, fmtPctFn) {
  mountResponsiveSvg(container, (W) => {
    container.innerHTML = "";
    const filtered = (items || []).filter((x) => Math.abs(Number(x.drift_pct || 0)) >= 0.05).slice(0, 14);
    if (!filtered.length) {
      container.innerHTML = `<div class="empty-state">Portfolio is aligned with target weights (no drift &ge; 0.05%).</div>`;
      return;
    }

    const rowH = 26;
    const pad = { top: 14, right: 54, bottom: 18, left: 66 };
    const H = Math.max(150, pad.top + pad.bottom + filtered.length * rowH);
    const cw = W - pad.left - pad.right;
    const maxAbs = Math.max(1, ...filtered.map((d) => Math.abs(Number(d.drift_pct || 0))));
    const zeroX = pad.left + cw / 2;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    svg.appendChild(svgEl("line", {
      x1: zeroX, y1: pad.top - 4, x2: zeroX, y2: H - pad.bottom + 4,
      stroke: "rgba(148,163,184,0.35)", "stroke-width": 1.2,
    }));

    filtered.forEach((d, idx) => {
      const y = pad.top + idx * rowH;
      const drift = Number(d.drift_pct || 0);
      const barLen = (Math.abs(drift) / maxAbs) * (cw / 2 - 8);
      const isOver = drift > 0;
      const bx = isOver ? zeroX : zeroX - barLen;
      const color = isOver ? "#e2a93b" : "#8ddcdc";

      svg.appendChild(svgEl("text", {
        x: pad.left - 8, y: y + 16, "text-anchor": "end", fill: "#f3f5f6", "font-size": 11.5, "font-weight": 600,
      }, d.symbol));

      const rect = svgEl("rect", {
        x: bx, y: y + 5, width: Math.max(2, barLen), height: 14, rx: 3, fill: color, opacity: "0.9", cursor: "pointer",
      });
      bindTip(rect, () => `
        <div><strong>${d.symbol}</strong></div>
        <div>Current: ${fmtPctFn(d.current_pct)} · Target: ${fmtPctFn(d.target_pct)}</div>
        <div>Drift: <strong class="${isOver ? "warn-text" : ""}">${fmtPctFn(drift, { signed: true })}</strong> (${isOver ? "Overweight" : "Underweight"})</div>
      `);
      svg.appendChild(rect);

      svg.appendChild(svgEl("text", {
        x: W - pad.right + 6, y: y + 16, "text-anchor": "start",
        fill: isOver ? "#e2a93b" : "#8ddcdc", "font-size": 10.5, style: "font-variant-numeric: tabular-nums;",
      }, fmtPctFn(drift, { signed: true })));
    });

    svg.appendChild(svgEl("text", { x: pad.left, y: H - 3, fill: "#8ddcdc", "font-size": 10 }, "← Underweight (buy)"));
    svg.appendChild(svgEl("text", { x: W - pad.right, y: H - 3, "text-anchor": "end", fill: "#e2a93b", "font-size": 10 }, "Overweight (trim) →"));
    container.appendChild(svg);
  });
}

// 5. Donut Breakdown Chart (Asset Class / Sector / Region)
export function renderDonutBreakdownChart(container, items, fmtMoneyFn) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    const valid = (items || []).filter((it) => Number(it.value || 0) > 0);
    if (!valid.length) {
      container.innerHTML = `<div class="empty-state">No holdings to chart.</div>`;
      return;
    }

    const total = valid.reduce((s, it) => s + Number(it.value || 0), 0);
    const size = Math.min(W, H, 220);
    const cx = W / 2;
    const cy = H / 2;
    const r = size * 0.39;
    const strokeW = Math.max(18, size * 0.14);
    const circ = 2 * Math.PI * r;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    svg.appendChild(svgEl("circle", {
      cx, cy, r, fill: "none", stroke: "rgba(255,255,255,0.06)", "stroke-width": strokeW,
    }));

    let offset = 0;
    valid.forEach((it) => {
      const frac = total > 0 ? Number(it.value) / total : 0;
      const segLen = Math.max(0, frac * circ);
      const circle = svgEl("circle", {
        cx, cy, r,
        fill: "none",
        stroke: it.color || "#8ddcdc",
        "stroke-width": strokeW,
        "stroke-dasharray": `${segLen.toFixed(2)} ${circ.toFixed(2)}`,
        "stroke-dashoffset": (-offset).toFixed(2),
        transform: `rotate(-90 ${cx} ${cy})`,
        cursor: "pointer",
      });
      circle.addEventListener("mouseenter", () => circle.setAttribute("stroke-width", String(strokeW + 4)));
      circle.addEventListener("mouseleave", () => circle.setAttribute("stroke-width", String(strokeW)));
      bindTip(circle, () => `
        <div style="display:flex;align-items:center;gap:6px;">
          <span style="width:9px;height:9px;border-radius:50%;background:${it.color};display:inline-block;"></span>
          <strong>${it.name}</strong>
        </div>
        <div>Value: <strong>${fmtMoneyFn(it.value)}</strong> (${Number(it.pct || 0).toFixed(1)}%)</div>
        <div class="muted">${it.count} holding${it.count === 1 ? "" : "s"}: ${(it.symbols || []).slice(0, 6).join(", ")}${(it.symbols || []).length > 6 ? "…" : ""}</div>
      `);
      svg.appendChild(circle);
      offset += segLen;
    });

    svg.appendChild(svgEl("text", {
      x: cx, y: cy - 3, "text-anchor": "middle", fill: "#f3f5f6", "font-size": 14, "font-weight": 700,
    }, fmtShortMoney(total)));
    svg.appendChild(svgEl("text", {
      x: cx, y: cy + 14, "text-anchor": "middle", fill: "#98a2ab", "font-size": 10.5,
    }, "Gross Value"));

    container.appendChild(svg);
  });
}

// 6. YoY Monthly Dividends Grouped Bar Chart
export function renderYoYGroupedBarChart(container, yoyData, fmtMoneyFn) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    const years = yoyData?.years || [];
    const byMonth = yoyData?.by_month || [];
    if (!years.length || !byMonth.length) {
      container.innerHTML = `<div class="empty-state">No historical dividend payments found.</div>`;
      return;
    }

    const yearColors = ["#5b6b82", "#a59ad1", "#8ddcdc", "#34c77b"];
    const allVals = [0];
    byMonth.forEach((m) => years.forEach((y) => allVals.push(Number(m.values?.[String(y)] || 0))));
    const scale = niceScale(0, Math.max(10, ...allVals), 4);
    scale.min = 0;

    const pad = { top: 16, right: 14, bottom: 28, left: state.privacy ? 48 : 58 };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;
    const yZero = yAt(0);

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    drawGrid(svg, { pad, W, ch, scale, tickFmt: fmtShortMoney });

    const groupW = cw / 12;
    const innerPad = Math.max(4, groupW * 0.16);
    const availW = Math.max(8, groupW - innerPad * 2);
    const barW = Math.max(3, Math.min(18, availW / years.length - 1));
    const totalBarsW = barW * years.length + Math.max(0, years.length - 1);

    byMonth.forEach((m, mi) => {
      const gx = pad.left + mi * groupW + (groupW - totalBarsW) / 2;
      years.forEach((yr, yi) => {
        const val = Number(m.values?.[String(yr)] || 0);
        if (val > 0) {
          const yTop = yAt(val);
          const color = yearColors[yearColors.length - years.length + yi] || "#8ddcdc";
          svg.appendChild(svgEl("rect", {
            x: gx + yi * (barW + 1),
            y: yTop,
            width: barW,
            height: Math.max(2, yZero - yTop),
            rx: 2,
            fill: color,
          }));
        }
      });

      svg.appendChild(svgEl("text", {
        x: pad.left + mi * groupW + groupW / 2,
        y: H - 9,
        "text-anchor": "middle",
        fill: "#94a3b8",
        "font-size": 10.5,
      }, m.label));

      const hit = svgEl("rect", {
        x: pad.left + mi * groupW, y: pad.top, width: groupW, height: ch,
        fill: "transparent", cursor: "pointer",
      });
      bindTip(hit, () => {
        const rows = years
          .map((yr, yi) => {
            const val = Number(m.values?.[String(yr)] || 0);
            const color = yearColors[yearColors.length - years.length + yi] || "#8ddcdc";
            return `<div><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:6px;"></span>${yr}: <strong>${fmtMoneyFn(val)}</strong></div>`;
          })
          .join("");
        const yoyLine = m.yoy_pct !== null && m.yoy_pct !== undefined
          ? `<div style="margin-top:4px;padding-top:4px;border-top:1px solid var(--border);">YoY: <strong class="${m.yoy_pct >= 0 ? "pos" : "neg"}">${m.yoy_pct > 0 ? "+" : ""}${m.yoy_pct}%</strong></div>`
          : "";
        return `<div><strong>${m.label} Dividends</strong></div>${rows}${yoyLine}`;
      });
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}
