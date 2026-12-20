// Zero-dependency responsive SVG chart engine with ResizeObserver & tooltips
import { state } from "./app.js";

const tooltipEl = () => document.getElementById("chart-tooltip");

export function hideTooltip() {
  const el = tooltipEl();
  if (el) el.classList.add("hidden");
}

export function showTooltip(evt, html) {
  const el = tooltipEl();
  if (!el) return;
  el.innerHTML = html;
  el.classList.remove("hidden");
  const pad = 14;
  const cx = evt.clientX ?? evt.touches?.[0]?.clientX ?? 0;
  const cy = evt.clientY ?? evt.touches?.[0]?.clientY ?? 0;
  let x = cx + pad;
  let y = cy - el.offsetHeight - 10;
  if (x + el.offsetWidth > window.innerWidth - 8) {
    x = cx - el.offsetWidth - pad;
  }
  if (y < 8) y = cy + pad;
  const maxX = Math.max(8, window.innerWidth - el.offsetWidth - 8);
  const maxY = Math.max(8, window.innerHeight - el.offsetHeight - 8);
  el.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
  el.style.top = `${Math.max(8, Math.min(y, maxY))}px`;
}

function bindChartTooltip(el, getHtml) {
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

document.addEventListener(
  "pointerdown",
  (e) => {
    if (!e.target.closest(".chart-box")) {
      hideTooltip();
    }
  },
  { passive: true }
);
window.addEventListener("scroll", hideTooltip, { passive: true });

function mountResponsiveSvg(container, renderFn) {
  if (!container) return;
  if (container._ro) {
    container._ro.disconnect();
  }
  const draw = () => {
    if (!container.isConnected) {
      if (container._ro) container._ro.disconnect();
      return;
    }
    const w = Math.max(240, Math.floor(container.clientWidth || 600));
    const h = Math.max(120, Number(container.dataset.height || container.clientHeight || 245));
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
  container._ro = ro;
}

function fmtShortMoney(v) {
  if (state.privacy) return "••••";
  if (Math.abs(v) < 0.005) return "$0";
  const abs = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  const fmtScaled = (num, suffix) => {
    const rounded = Math.round(num * 100) / 100;
    const str = Number.isInteger(rounded)
      ? String(rounded)
      : rounded.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
    return `${sign}$${str}${suffix}`;
  };
  if (abs >= 1_000_000) return fmtScaled(abs / 1_000_000, "M");
  if (abs >= 1_000) return fmtScaled(abs / 1_000, "K");
  const r = Math.round(abs * 100) / 100;
  const s = Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return `${sign}$${s}`;
}

function computeNiceScale(rawMin, rawMax, { targetIntervals = 4, symmetricZero = false, allowNonZeroMin = false } = {}) {
  if (allowNonZeroMin && !symmetricZero && Number(rawMax) > Number(rawMin) && Number(rawMin) > 0) {
    const rMin = Number(rawMin);
    const rMax = Number(rawMax);
    const rawSpan = rMax - rMin || 1;
    const roughStep = rawSpan / Math.max(1, targetIntervals);
    const baseExp = Math.floor(Math.log10(roughStep));
    const mults = [1, 2, 2.5, 5, 10];
    let bestNz = null;
    for (let e = baseExp - 1; e <= baseExp + 1; e++) {
      const pow = 10 ** e;
      for (const m of mults) {
        const step = m * pow;
        if (step <= 0) continue;
        const nMin = Math.floor(rMin / step) * step;
        const nMax = Math.ceil(rMax / step) * step;
        const intervals = Math.round((nMax - nMin) / step);
        if (intervals < 2 || intervals > 6) continue;
        const waste = ((nMax - nMin) - rawSpan) / rawSpan;
        const score = (intervals >= 3 && intervals <= 5 ? 0 : 8) + Math.abs(intervals - targetIntervals) * 1.1 + waste * 1.5;
        if (!bestNz || score < bestNz.score) {
          bestNz = { min: Math.round(nMin * 1e6) / 1e6, max: Math.round(nMax * 1e6) / 1e6, step, intervals, score };
        }
      }
    }
    if (bestNz) {
      const ticks = [];
      for (let i = 0; i <= bestNz.intervals; i++) {
        ticks.push(Math.round((bestNz.min + bestNz.step * i) * 1e6) / 1e6);
      }
      return { min: bestNz.min, max: bestNz.max, step: bestNz.step, ticks };
    }
  }

  let lo = Math.min(0, Number(rawMin || 0));
  let hi = Math.max(0, Number(rawMax || 0));
  if (lo === 0 && hi === 0) {
    if (symmetricZero) {
      return { min: -100, max: 100, step: 50, ticks: [-100, -50, 0, 50, 100] };
    }
    return { min: 0, max: 100, step: 25, ticks: [0, 25, 50, 75, 100] };
  }
  if (symmetricZero && lo === 0 && hi < 100) hi = 100;
  if (symmetricZero && hi === 0 && lo > -100) lo = -100;

  const paddedMax = hi > 0 ? hi * 1.06 : 0;
  const paddedMin = lo < 0 ? lo * 1.06 : 0;
  const rawSpan = paddedMax - paddedMin || 1;
  const roughStep = rawSpan / Math.max(1, targetIntervals);
  const baseExp = Math.floor(Math.log10(roughStep));

  const mults = [1, 2, 2.5, 5, 10];
  let best = null;

  for (let e = baseExp - 1; e <= baseExp + 1; e++) {
    const pow = 10 ** e;
    for (const m of mults) {
      const step = m * pow;
      if (step <= 0) continue;
      const nMin = paddedMin < 0 ? Math.floor(paddedMin / step) * step : 0;
      const nMax = paddedMax > 0 ? Math.ceil(paddedMax / step) * step : 0;
      const intervals = Math.round((nMax - nMin) / step);
      if (intervals < 2 || intervals > 6) continue;

      const inPreferredRange = intervals >= 3 && intervals <= 5;
      const isClean125 = m === 1 || m === 2 || m === 5 || m === 10;
      const waste = ((nMax - nMin) - rawSpan) / rawSpan;
      const score =
        (inPreferredRange ? 0 : 10) +
        Math.abs(intervals - targetIntervals) * 1.2 +
        waste * 1.5 +
        (isClean125 ? 0 : 0.4);

      if (!best || score < best.score) {
        best = { min: nMin, max: nMax, step, intervals, score };
      }
    }
  }

  if (!best) {
    const pow = 10 ** baseExp;
    const step = Math.ceil(roughStep / pow) * pow;
    const nMin = paddedMin < 0 ? Math.floor(paddedMin / step) * step : 0;
    const nMax = paddedMax > 0 ? Math.ceil(paddedMax / step) * step : 0;
    const intervals = Math.max(1, Math.round((nMax - nMin) / step));
    best = { min: nMin, max: nMax, step, intervals };
  }

  const ticks = [];
  for (let i = 0; i <= best.intervals; i++) {
    let val = best.min + best.step * i;
    if (Math.abs(val) < best.step * 1e-9) val = 0;
    val = Math.round(val * 1e6) / 1e6;
    ticks.push(val);
  }
  return { min: best.min, max: best.max, step: best.step, ticks };
}

function calcLeftPad(ticks, tickFmt = fmtShortMoney) {
  const maxLen = Math.max(...ticks.map((t) => tickFmt(t).length), 2);
  return Math.max(42, Math.min(68, Math.ceil(maxLen * 6.8 + 14)));
}

function drawYAxisGrid(svg, { pad, W, ch, scale, tickFmt = fmtShortMoney, fontSize = 10.5 }) {
  const span = scale.max - scale.min || 1;
  for (const val of scale.ticks) {
    const y = pad.top + ((scale.max - val) / span) * ch;
    const isZero = Math.abs(val) < 1e-9;
    const lineAttrs = {
      x1: pad.left,
      y1: y,
      x2: W - pad.right,
      y2: y,
      stroke: isZero ? "rgba(148, 163, 184, 0.28)" : "rgba(148, 163, 184, 0.12)",
      "stroke-width": isZero ? 1.2 : 1,
    };
    if (!isZero) lineAttrs["stroke-dasharray"] = "3 3";
    svg.appendChild(svgEl("line", lineAttrs));
    svg.appendChild(svgEl("text", {
      x: pad.left - 8,
      y: y + 3.5,
      "text-anchor": "end",
      fill: isZero ? "#94a3b8" : "#8fa0b8",
      "font-size": fontSize,
      style: "font-variant-numeric: tabular-nums;",
    }, tickFmt(val)));
  }
}

function parseIsoParts(iso) {
  if (!iso) return null;
  const parts = String(iso).slice(0, 10).split("-").map(Number);
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  return parts;
}

function fmtAxisMonthDay(iso) {
  const parts = parseIsoParts(iso);
  if (!parts) return String(iso || "");
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function fmtTooltipDate(iso) {
  const parts = parseIsoParts(iso);
  if (!parts) return String(iso || "");
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function parseMonthLabel(m) {
  if (m && m.label) {
    const parts = String(m.label).trim().split(/\s+/);
    if (parts.length >= 2) return { mon: parts[0], yr: parts[1] };
  }
  if (m && m.month) {
    const [y, mo] = String(m.month).split("-").map(Number);
    if (y && mo) {
      const dt = new Date(y, mo - 1, 1);
      return { mon: dt.toLocaleDateString("en-US", { month: "short" }), yr: String(y) };
    }
  }
  return { mon: String(m?.label || m?.month || ""), yr: "" };
}

function pickSparseIndices(centers, minGapPx) {
  if (!centers.length) return new Set();
  if (centers.length === 1) return new Set([0]);
  const chosen = [0];
  let lastX = centers[0];
  for (let i = 1; i < centers.length - 1; i++) {
    if (centers[i] - lastX >= minGapPx) {
      chosen.push(i);
      lastX = centers[i];
    }
  }
  const lastIdx = centers.length - 1;
  if (centers[lastIdx] - lastX >= minGapPx * 0.72) {
    chosen.push(lastIdx);
  } else if (chosen.length > 1) {
    chosen[chosen.length - 1] = lastIdx;
  }
  return new Set(chosen);
}

function svgEl(tag, attrs = {}, text = "") {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text !== "") el.textContent = text;
  return el;
}

// 1. Diverging Daily Cash Flow Bar Chart
export function renderDivergingBarChart(container, series, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!series || series.length === 0) {
      container.innerHTML = `<div class="empty-state">No cash flow data in this range.</div>`;
      return;
    }

    const vals = series.map((d) => Number(d.net || 0));
    const scale = computeNiceScale(Math.min(0, ...vals), Math.max(0, ...vals), {
      targetIntervals: 4,
      symmetricZero: true,
    });
    const pad = { top: 16, right: 14, bottom: 30, left: calcLeftPad(scale.ticks) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;

    const span = scale.max - scale.min || 1;
    const zeroY = pad.top + ((scale.max - 0) / span) * ch;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    drawYAxisGrid(svg, { pad, W, ch, scale });

    const slotW = cw / series.length;
    const barW = Math.max(3, Math.min(26, slotW * 0.72));
    const centers = series.map((_, idx) => pad.left + idx * slotW + slotW / 2);
    const labelSet = pickSparseIndices(centers, W < 480 ? 52 : 64);

    series.forEach((d, idx) => {
      const net = Number(d.net || 0);
      const x = pad.left + idx * slotW + (slotW - barW) / 2;
      const valY = pad.top + ((scale.max - net) / span) * ch;
      const y = Math.min(zeroY, valY);
      const bh = Math.max(net === 0 ? 0 : 2, Math.abs(valY - zeroY));
      const color = net >= 0 ? "#34c77b" : "#e55b5b";

      if (bh > 0) {
        svg.appendChild(svgEl("rect", {
          x, y, width: barW, height: bh, rx: 3, fill: color, opacity: "0.9",
        }));
      }

      const hit = svgEl("rect", {
        x: pad.left + idx * slotW, y: pad.top, width: slotW, height: ch,
        fill: "transparent", cursor: "pointer",
      });
      bindChartTooltip(hit, () => `
        <div><strong>${fmtTooltipDate(d.date)}</strong></div>
        <div>Income: <span class="pos">${fmtMoney(d.income)}</span></div>
        <div>Outflow: <span class="neg">${fmtMoney(-d.outflow)}</span></div>
        <div>Net: <strong class="${net >= 0 ? "pos" : "neg"}">${fmtMoney(net)}</strong></div>
      `);
      svg.appendChild(hit);

      if (labelSet.has(idx)) {
        const cx = centers[idx];
        let anchor = "middle";
        let lx = cx;
        if (cx < pad.left + 20) {
          anchor = "start";
          lx = Math.max(pad.left, cx - barW / 2);
        } else if (cx > W - pad.right - 20) {
          anchor = "end";
          lx = Math.min(W - pad.right, cx + barW / 2);
        }
        svg.appendChild(svgEl("text", {
          x: lx, y: H - 9, "text-anchor": anchor,
          fill: "#94a3b8", "font-size": 10,
        }, fmtAxisMonthDay(d.date)));
      }
    });

    container.appendChild(svg);
  });
}

// 2. Monthly Bar Chart (Projected Purple / Trailing Green)
export function renderMonthlyBarChart(container, months, mode, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!months || months.length === 0) {
      container.innerHTML = `<div class="empty-state">No dividend history available.</div>`;
      return;
    }

    const totals = months.map((m) => Number((mode === "projected" ? m.total : m.amount) || 0));
    const scale = computeNiceScale(0, Math.max(0, ...totals), { targetIntervals: 4 });
    const pad = { top: 14, right: 14, bottom: 38, left: calcLeftPad(scale.ticks) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const maxV = scale.max || 1;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    drawYAxisGrid(svg, { pad, W, ch, scale });

    const slotW = cw / months.length;
    const barW = Math.max(10, Math.min(48, slotW * 0.68));
    const labelStep = slotW >= 34 ? 1 : slotW >= 20 ? 2 : 3;
    const parsedLabels = months.map(parseMonthLabel);

    let lastYr = "";
    let lastYearX = -1e9;

    months.forEach((m, idx) => {
      const x = pad.left + idx * slotW + (slotW - barW) / 2;
      const cx = x + barW / 2;
      if (mode === "projected") {
        const recH = (m.received / maxV) * ch;
        const projH = (m.projected / maxV) * ch;
        const totalH = recH + projH;
        const yTop = pad.top + ch - totalH;

        if (projH > 0) {
          svg.appendChild(svgEl("rect", {
            x, y: yTop, width: barW, height: Math.max(2, projH),
            rx: 4, fill: "#a855f7",
          }));
        }
        if (recH > 0) {
          svg.appendChild(svgEl("rect", {
            x, y: pad.top + ch - recH, width: barW, height: Math.max(2, recH),
            rx: 3, fill: "#34c77b",
          }));
        }
      } else {
        const valH = (m.amount / maxV) * ch;
        if (valH > 0) {
          svg.appendChild(svgEl("rect", {
            x, y: pad.top + ch - valH, width: barW, height: Math.max(2, valH),
            rx: 4, fill: "#34c77b",
          }));
        }
      }

      const hit = svgEl("rect", {
        x: pad.left + idx * slotW, y: pad.top, width: slotW, height: ch,
        fill: "transparent", cursor: "pointer",
      });
      bindChartTooltip(hit, () => {
        if (mode === "projected") {
          return `
            <div><strong>${m.label}</strong></div>
            <div>Received: <span class="pos">${fmtMoney(m.received)}</span></div>
            <div>Projected: <span style="color:#c084fc">${fmtMoney(m.projected)}</span></div>
            <div>Total: <strong>${fmtMoney(m.total)}</strong></div>
          `;
        }
        return `
          <div><strong>${m.label}</strong></div>
          <div>Dividend Income: <strong class="pos">${fmtMoney(m.amount)}</strong></div>
          <div class="muted">${m.count} payout(s)</div>
        `;
      });
      svg.appendChild(hit);

      const { mon, yr } = parsedLabels[idx];
      const prevYr = idx > 0 ? parsedLabels[idx - 1].yr : yr;
      if (idx > 0 && yr && yr !== prevYr) {
        const sepX = pad.left + idx * slotW;
        svg.appendChild(svgEl("line", {
          x1: sepX, y1: pad.top + ch, x2: sepX, y2: pad.top + ch + 5,
          stroke: "rgba(148, 163, 184, 0.35)", "stroke-width": 1,
        }));
      }

      const showMon = idx % labelStep === 0;
      if (showMon) {
        svg.appendChild(svgEl("text", {
          x: cx, y: H - 20, "text-anchor": "middle",
          fill: "#94a3b8", "font-size": slotW < 34 ? 10 : 10.5,
        }, mon));

        if (yr && yr !== lastYr && cx - lastYearX >= 34) {
          let yrAnchor = "middle";
          let yrX = cx;
          if (cx < pad.left + 16) {
            yrAnchor = "start";
            yrX = pad.left;
          } else if (cx > W - pad.right - 16) {
            yrAnchor = "end";
            yrX = W - pad.right;
          }
          svg.appendChild(svgEl("text", {
            x: yrX, y: H - 5, "text-anchor": yrAnchor,
            fill: "#8fa0b8", "font-size": 9.5, "font-weight": 600,
          }, yr));
          lastYr = yr;
          lastYearX = cx;
        }
      }
    });

    container.appendChild(svg);
  });
}

// 3. Waterfall Bridge Chart (Month Close)
export function renderWaterfallBridgeChart(container, bridge, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!bridge || bridge.closing === null || bridge.closing === undefined) {
      container.innerHTML = `<div class="empty-state">No month snapshot available yet.</div>`;
      return;
    }

    const opening = bridge.has_opening ? bridge.opening : 0;
    const netOp = bridge.net_operating ?? 0;
    const steps = [
      { label: "Opening", shortLines: ["Opening"], val: opening, start: 0, end: opening, color: bridge.has_opening ? "#8ddcdc" : "#2e343c" },
      { label: "Contributions", shortLines: ["Contrib."], val: bridge.contributions, start: opening, end: opening + bridge.contributions, color: "#34c77b" },
      { label: "Net Operating", shortLines: ["Net", "Operating"], val: netOp, start: opening + bridge.contributions, end: opening + bridge.contributions + netOp, color: netOp >= 0 ? "#34c77b" : "#e55b5b" },
      {
        label: "Mkt & Other",
        shortLines: ["Market &", "Other"],
        val: bridge.market_and_other ?? 0,
        start: opening + bridge.contributions + netOp,
        end: bridge.closing,
        color: (bridge.market_and_other ?? 0) >= 0 ? "#34c77b" : "#e55b5b",
      },
      { label: "Closing", shortLines: ["Closing"], val: bridge.closing, start: 0, end: bridge.closing, color: "#8ddcdc" },
    ];

    const allNums = [0, ...steps.flatMap((s) => [s.start, s.end])];
    const scale = computeNiceScale(Math.min(0, ...allNums), Math.max(0, ...allNums), {
      targetIntervals: 4,
    });
    const leftPad = calcLeftPad(scale.ticks);
    const estSlotW = (W - leftPad - 16) / steps.length;
    const narrow = estSlotW < 78;
    const pad = { top: 18, right: 16, bottom: narrow ? 38 : 30, left: leftPad };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;

    const span = scale.max - scale.min || 1;
    const yOf = (v) => pad.top + ((scale.max - v) / span) * ch;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    drawYAxisGrid(svg, { pad, W, ch, scale });

    const slotW = cw / steps.length;
    const barW = Math.max(20, Math.min(54, slotW * 0.56));

    steps.forEach((s, idx) => {
      const x = pad.left + idx * slotW + (slotW - barW) / 2;
      const cx = x + barW / 2;
      const y1 = yOf(s.start);
      const y2 = yOf(s.end);
      const top = Math.min(y1, y2);
      const bh = Math.max(3, Math.abs(y2 - y1));

      svg.appendChild(svgEl("rect", {
        x, y: top, width: barW, height: bh, rx: 4, fill: s.color,
      }));

      const hit = svgEl("rect", {
        x: pad.left + idx * slotW, y: pad.top, width: slotW, height: ch,
        fill: "transparent", cursor: "pointer",
      });
      bindChartTooltip(hit, () => {
        const displayVal = s.label === "Mkt & Other" && !bridge.has_opening ? "N/A (no prior snapshot)" : fmtMoney(s.val);
        return `
          <div><strong>${s.label}</strong></div>
          <div>Amount: <strong>${displayVal}</strong></div>
        `;
      });
      svg.appendChild(hit);

      if (narrow) {
        const txt = svgEl("text", {
          x: cx, y: H - 21, "text-anchor": "middle",
          fill: "#94a3b8", "font-size": 9.8,
        });
        s.shortLines.forEach((line, li) => {
          txt.appendChild(svgEl("tspan", {
            x: cx, dy: li === 0 ? "0" : "11",
          }, line));
        });
        svg.appendChild(txt);
      } else {
        svg.appendChild(svgEl("text", {
          x: cx, y: H - 10, "text-anchor": "middle",
          fill: "#94a3b8", "font-size": 11,
        }, s.label));
      }
    });

    container.appendChild(svg);
  });
}

// 4. Net Equity Trend Area Chart (Month Close)
export function renderAreaTrendChart(container, series, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!series || series.length === 0) {
      container.innerHTML = `<div class="empty-state">Snapshots accumulate automatically after each daily sync.</div>`;
      return;
    }

    const vals = series.map((d) => Number(d.net_equity || 0));
    const scale = computeNiceScale(0, Math.max(0, ...vals), { targetIntervals: 4 });
    const pad = { top: 18, right: 18, bottom: 38, left: calcLeftPad(scale.ticks) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;

    const span = scale.max - scale.min || 1;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const defs = svgEl("defs");
    const grad = svgEl("linearGradient", { id: "eq-grad", x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": "#8ddcdc", "stop-opacity": "0.34" }));
    grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": "#8ddcdc", "stop-opacity": "0.02" }));
    defs.appendChild(grad);
    svg.appendChild(defs);

    drawYAxisGrid(svg, { pad, W, ch, scale });

    const pts = series.map((d, idx) => {
      const x = series.length === 1 ? pad.left + cw / 2 : pad.left + (idx / (series.length - 1)) * cw;
      const y = pad.top + ((scale.max - Number(d.net_equity || 0)) / span) * ch;
      return { x, y, d };
    });

    if (pts.length > 1) {
      const lineD = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
      const areaD = `${lineD} L ${pts[pts.length - 1].x.toFixed(1)} ${(pad.top + ch).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(pad.top + ch).toFixed(1)} Z`;
      svg.appendChild(svgEl("path", { d: areaD, fill: "url(#eq-grad)" }));
      svg.appendChild(svgEl("path", { d: lineD, fill: "none", stroke: "#8ddcdc", "stroke-width": 2.4 }));
    }

    const labelSet = pickSparseIndices(pts.map((p) => p.x), W < 480 ? 56 : 68);
    let lastYr = "";
    let lastYearX = -1e9;

    pts.forEach((p, idx) => {
      const dot = svgEl("circle", {
        cx: p.x, cy: p.y, r: pts.length <= 3 ? 5 : 4,
        fill: "#a6e6e6", stroke: "#111315", "stroke-width": 1.5, cursor: "pointer",
      });
      bindChartTooltip(dot, () => {
        const srcTag = p.d.source === "estimated" ? "Estimated (CSV)" : p.d.source === "manual" ? "Manual" : "Broker Sync";
        return `
          <div><strong>${fmtTooltipDate(p.d.date)}</strong> <span class="muted">(${srcTag})</span></div>
          <div>Net Equity: <strong>${fmtMoney(p.d.net_equity)}</strong></div>
          <div>Gross Value: ${fmtMoney(p.d.gross_value)}</div>
          <div>Margin: <span class="neg">${fmtMoney(-p.d.margin_used)}</span></div>
        `;
      });
      svg.appendChild(dot);

      if (labelSet.has(idx)) {
        let anchor = "middle";
        let lx = p.x;
        if (p.x < pad.left + 22) {
          anchor = "start";
          lx = pad.left;
        } else if (p.x > W - pad.right - 22) {
          anchor = "end";
          lx = W - pad.right;
        }
        svg.appendChild(svgEl("text", {
          x: lx, y: H - 20, "text-anchor": anchor,
          fill: "#94a3b8", "font-size": 10,
        }, fmtAxisMonthDay(p.d.date)));

        const parts = parseIsoParts(p.d.date);
        const yr = parts ? String(parts[0]) : "";
        if (yr && yr !== lastYr && p.x - lastYearX >= 36) {
          svg.appendChild(svgEl("text", {
            x: lx, y: H - 5, "text-anchor": anchor,
            fill: "#8fa0b8", "font-size": 9.5, "font-weight": 600,
          }, yr));
          lastYr = yr;
          lastYearX = p.x;
        }
      }
    });

    container.appendChild(svg);
  });
}

// ---------------------------------------------------------------------------
// 5. Reports Board Charts
// ---------------------------------------------------------------------------

function addSelectedColumnGlow(svg, defs, gradId, x, y, w, h) {
  const g = svgEl("linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
  g.appendChild(svgEl("stop", { offset: "0%", "stop-color": "#8ddcdc", "stop-opacity": "0.18" }));
  g.appendChild(svgEl("stop", { offset: "100%", "stop-color": "#8ddcdc", "stop-opacity": "0.02" }));
  defs.appendChild(g);
  svg.appendChild(svgEl("rect", {
    x, y, width: w, height: h, rx: 6, fill: `url(#${gradId})`,
  }));
  svg.appendChild(svgEl("rect", {
    x: x + 2, y, width: Math.max(4, w - 4), height: 2, rx: 1, fill: "#8ddcdc", opacity: "0.75",
  }));
}

export function renderReportsStackedBarChart(container, months, selectedMonth, onSelectMonth, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!months || months.length === 0) {
      container.innerHTML = `<div class="empty-state">No dividend history in this range.</div>`;
      return;
    }

    const monthlyTickFmt = (v) => {
      if (state.privacy) return "••••";
      const abs = Math.abs(v);
      if (abs < 0.005) return "$0";
      if (abs >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}m`;
      if (abs >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
      return `$${Math.round(v)}`;
    };

    const totals = months.map((m) => Number(m.total_dividends || 0) + Number(m.projected_dividends || 0));
    const scale = computeNiceScale(0, Math.max(10, ...totals), { targetIntervals: 3 });
    const pad = { top: 36, right: 14, bottom: 26, left: calcLeftPad(scale.ticks, monthlyTickFmt) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const defs = svgEl("defs");
    svg.appendChild(defs);
    drawYAxisGrid(svg, { pad, W, ch, scale, tickFmt: monthlyTickFmt, fontSize: 11 });

    const step = cw / months.length;
    const targetGap = step >= 30 ? Math.max(14, Math.round(step * 0.22)) : Math.max(4, Math.floor(step * 0.28));
    const barW = Math.max(8, step - targetGap);
    const labelEvery = months.length > 14 ? Math.ceil(months.length / 10) : step < 34 ? 2 : 1;

    months.forEach((m, idx) => {
      const cx = pad.left + step * idx + step / 2;
      const bx = cx - barW / 2;
      const cash = Number(m.cash_dividends || 0);
      const drip = Number(m.drip_dividends || 0);
      const proj = Number(m.projected_dividends || 0);
      const isSel = m.month === selectedMonth;

      if (isSel) {
        const glowW = Math.min(step - 4, barW + 10);
        addSelectedColumnGlow(
          svg, defs, `rb-sg-${idx}`,
          cx - glowW / 2, 4, glowW, pad.top + ch - 4
        );
      }

      const yBase = yAt(0);
      const yCashTop = yAt(cash);
      if (cash > 0) {
        svg.appendChild(svgEl("rect", {
          x: bx, y: yCashTop, width: barW, height: Math.max(1, yBase - yCashTop),
          rx: drip > 0 ? 0 : 3, fill: isSel ? "#a6e6e6" : "#8ddcdc", cursor: "pointer",
        }));
      }

      const yDripTop = yAt(cash + drip);
      if (drip > 0) {
        svg.appendChild(svgEl("rect", {
          x: bx, y: yDripTop, width: barW, height: Math.max(1, yCashTop - yDripTop),
          rx: 3, fill: "#34c77b", cursor: "pointer",
        }));
      }

      if (proj > 0) {
        const yProjTop = yAt(cash + drip + proj);
        svg.appendChild(svgEl("rect", {
          x: bx, y: yProjTop, width: barW, height: Math.max(2, yDripTop - yProjTop),
          rx: 3, fill: "rgba(141, 220, 220, 0.08)", stroke: "#8c929b",
          "stroke-width": 1.3, "stroke-dasharray": "4,3", cursor: "pointer",
        }));
      }

      if (isSel) {
        const totLabel = fmtMoney(cash + drip, { decimals: 0 });
        const pillH = 19;
        const pillW = Math.max(50, totLabel.length * 7 + 16);
        const pillY = Math.max(8, yDripTop - pillH - 6);
        svg.appendChild(svgEl("rect", {
          x: cx - pillW / 2, y: pillY, width: pillW, height: pillH, rx: 5,
          fill: "#1e293b", stroke: "rgba(148,163,184,0.35)", "stroke-width": 1,
        }));
        svg.appendChild(svgEl("text", {
          x: cx, y: pillY + 13.5, "text-anchor": "middle",
          fill: "#f8fafc", "font-size": 11, "font-weight": 700,
        }, totLabel));
      }

      if ((idx % labelEvery === 0 && (labelEvery === 1 || idx < months.length - labelEvery)) || idx === months.length - 1) {
        svg.appendChild(svgEl("text", {
          x: cx, y: H - 7, "text-anchor": "middle",
          fill: isSel ? "#f8fafc" : "#94a3b8", "font-size": 11, "font-weight": isSel ? 700 : 400,
        }, m.label));
      }

      const hit = svgEl("rect", {
        x: pad.left + step * idx, y: 4, width: step, height: pad.top + ch,
        fill: "transparent", cursor: "pointer",
      });
      hit.addEventListener("click", () => onSelectMonth && onSelectMonth(m.month));
      bindChartTooltip(hit, () => `
        <div><strong>${m.full_label}</strong></div>
        <div>Cash Dividends: <strong>${fmtMoney(cash)}</strong></div>
        <div>DRIP Dividends: <span class="pos">${fmtMoney(drip)}</span></div>
        ${proj > 0 ? `<div>Projected (rest of month): ${fmtMoney(proj)}</div>` : ""}
        <div>Total Received: <strong>${fmtMoney(cash + drip)}</strong></div>
      `);
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}

export function renderReportsGroupedBarChart(container, months, selectedMonth, showMargin, onSelectMonth, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!months || months.length === 0) {
      container.innerHTML = `<div class="empty-state">No cash-flow data in this range.</div>`;
      return;
    }

    const maxVal = Math.max(
      10,
      ...months.map((m) =>
        Math.max(
          Number(m.total_dividends || 0) + Number(m.projected_dividends || 0),
          showMargin ? Number(m.margin_interest || 0) + Number(m.projected_margin_interest || 0) : 0
        )
      )
    );
    const scale = computeNiceScale(0, maxVal, { targetIntervals: 3 });
    const pad = { top: 24, right: 12, bottom: 26, left: calcLeftPad(scale.ticks) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const defs = svgEl("defs");
    svg.appendChild(defs);
    drawYAxisGrid(svg, { pad, W, ch, scale });

    const step = cw / months.length;
    const subW = showMargin ? Math.min(18, Math.max(5, step * 0.30)) : Math.min(28, Math.max(8, step * 0.52));
    const gap = showMargin ? 2 : 0;
    const labelEvery = months.length > 9 ? Math.ceil(months.length / 7) : 1;

    months.forEach((m, idx) => {
      const cx = pad.left + step * idx + step / 2;
      const divV = Number(m.total_dividends || 0);
      const projDiv = Number(m.projected_dividends || 0);
      const miV = showMargin ? Number(m.margin_interest || 0) : 0;
      const projMi = showMargin ? Number(m.projected_margin_interest || 0) : 0;
      const isSel = m.month === selectedMonth;

      if (isSel) {
        addSelectedColumnGlow(
          svg, defs, `rb-gg-${idx}`,
          cx - step * 0.45, pad.top - 4, step * 0.9, ch + 4
        );
      }

      const xDiv = showMargin ? cx - subW - gap / 2 : cx - subW / 2;
      const yBase = yAt(0);
      const yDivTop = yAt(divV);
      if (divV > 0) {
        svg.appendChild(svgEl("rect", {
          x: xDiv, y: yDivTop, width: subW, height: Math.max(1, yBase - yDivTop),
          rx: 2, fill: "#34c77b",
        }));
      }
      if (projDiv > 0) {
        const yP = yAt(divV + projDiv);
        svg.appendChild(svgEl("rect", {
          x: xDiv, y: yP, width: subW, height: Math.max(2, yDivTop - yP),
          rx: 2, fill: "rgba(52, 199, 123, 0.08)", stroke: "#34c77b", "stroke-width": 1.2, "stroke-dasharray": "3,2",
        }));
      }

      if (showMargin) {
        const xMi = cx + gap / 2;
        const yMiTop = yAt(miV);
        if (miV > 0) {
          svg.appendChild(svgEl("rect", {
            x: xMi, y: yMiTop, width: subW, height: Math.max(1, yBase - yMiTop),
            rx: 2, fill: "#e55b5b",
          }));
        }
        if (projMi > 0) {
          const yPm = yAt(miV + projMi);
          svg.appendChild(svgEl("rect", {
            x: xMi, y: yPm, width: subW, height: Math.max(2, yMiTop - yPm),
            rx: 2, fill: "rgba(229, 91, 91, 0.08)", stroke: "#e55b5b", "stroke-width": 1.2, "stroke-dasharray": "3,2",
          }));
        }
      }

      if (isSel || projDiv > 0) {
        const topDivVal = divV + projDiv;
        if (topDivVal > 0) {
          svg.appendChild(svgEl("text", {
            x: xDiv + subW / 2, y: Math.max(10, yAt(topDivVal) - 5), "text-anchor": "middle",
            fill: isSel ? "#6ee7b7" : "#94a3b8", "font-size": 9, "font-weight": 600,
          }, fmtMoney(topDivVal, { decimals: 0 })));
        }
        if (showMargin && miV + projMi > 0) {
          const topMiVal = miV + projMi;
          svg.appendChild(svgEl("text", {
            x: cx + gap / 2 + subW / 2, y: Math.max(10, yAt(topMiVal) - 5), "text-anchor": "middle",
            fill: isSel ? "#fca5a5" : "#94a3b8", "font-size": 9, "font-weight": 600,
          }, fmtMoney(topMiVal, { decimals: 0 })));
        }
      }

      if (idx % labelEvery === 0 || idx === months.length - 1) {
        svg.appendChild(svgEl("text", {
          x: cx, y: H - 7, "text-anchor": "middle",
          fill: isSel ? "#f8fafc" : "#94a3b8", "font-size": 10, "font-weight": isSel ? 700 : 400,
        }, m.label));
      }

      const hit = svgEl("rect", {
        x: pad.left + step * idx, y: pad.top - 4, width: step, height: ch + 8,
        fill: "transparent", cursor: "pointer",
      });
      hit.addEventListener("click", () => onSelectMonth && onSelectMonth(m.month));
      bindChartTooltip(hit, () => `
        <div><strong>${m.full_label}</strong></div>
        <div>Dividends: <span class="pos">${fmtMoney(divV)}</span></div>
        ${showMargin ? `<div>Margin interest: <span class="neg">${fmtMoney(miV)}</span></div>` : ""}
        ${showMargin ? `<div>Net spread: <strong>${fmtMoney(divV - miV)}</strong></div>` : ""}
      `);
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}

export function renderReportsNext12Chart(container, months, selectedMonth, onSelectMonth, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!months || months.length === 0) {
      container.innerHTML = `<div class="empty-state">No projected dividends available.</div>`;
      return;
    }

    const scale = computeNiceScale(0, Math.max(10, ...months.map((m) => Number(m.total || 0))), { targetIntervals: 3 });
    const pad = { top: 24, right: 10, bottom: 26, left: calcLeftPad(scale.ticks) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const defs = svgEl("defs");
    svg.appendChild(defs);
    drawYAxisGrid(svg, { pad, W, ch, scale });

    const step = cw / months.length;
    const barW = Math.min(34, Math.max(10, step * 0.62));
    const labelEvery = months.length > 9 ? 2 : 1;

    months.forEach((m, idx) => {
      const cx = pad.left + step * idx + step / 2;
      const bx = cx - barW / 2;
      const ann = Number(m.announced || 0);
      const est = Number(m.estimated || 0);
      const tot = Number(m.total || 0);
      const isSel = m.month === selectedMonth;

      if (isSel) {
        addSelectedColumnGlow(
          svg, defs, `rb-n12g-${idx}`,
          cx - step * 0.45, pad.top - 4, step * 0.9, ch + 4
        );
      }

      const yBase = yAt(0);
      const yAnnTop = yAt(ann);
      if (ann > 0) {
        svg.appendChild(svgEl("rect", {
          x: bx, y: yAnnTop, width: barW, height: Math.max(1, yBase - yAnnTop),
          rx: est > 0 ? 0 : 3, fill: "#34c77b",
        }));
      }
      const yEstTop = yAt(ann + est);
      if (est > 0) {
        svg.appendChild(svgEl("rect", {
          x: bx, y: yEstTop, width: barW, height: Math.max(1, yAnnTop - yEstTop),
          rx: 3, fill: "#8ddcdc", opacity: 0.78,
        }));
      }

      if (tot > 0 && step >= 24) {
        const barLbl = tot >= 1000 ? fmtShortMoney(tot) : fmtMoney(tot, { decimals: 0 });
        svg.appendChild(svgEl("text", {
          x: cx, y: Math.max(10, yEstTop - 5), "text-anchor": "middle",
          fill: isSel ? "#f8fafc" : "#cbd5e1", "font-size": 9.5, "font-weight": isSel ? 700 : 500,
        }, barLbl));
      }

      if ((idx % labelEvery === 0 && (labelEvery === 1 || idx < months.length - labelEvery)) || idx === months.length - 1) {
        svg.appendChild(svgEl("text", {
          x: cx, y: H - 7, "text-anchor": "middle",
          fill: isSel ? "#f8fafc" : "#94a3b8", "font-size": 10, "font-weight": isSel ? 700 : 400,
        }, m.short_label || m.label));
      }

      const hit = svgEl("rect", {
        x: pad.left + step * idx, y: pad.top - 4, width: step, height: ch + 8,
        fill: "transparent", cursor: "pointer",
      });
      hit.addEventListener("click", () => onSelectMonth && onSelectMonth(m.month));
      bindChartTooltip(hit, () => `
        <div><strong>${m.label}</strong></div>
        <div>Total projected: <strong>${fmtMoney(m.total)}</strong></div>
        <div>Announced: <span class="pos">${fmtMoney(ann)}</span></div>
        <div>Estimated: ${fmtMoney(est)}</div>
      `);
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}

export function renderReportsAccountValueChart(container, bars, mode, showMargin, selectedDate, onSelectBar, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!bars || bars.length === 0) {
      container.innerHTML = `<div class="empty-state">No snapshot history for this range.</div>`;
      return;
    }

    const isGross = mode === "gross" && showMargin;
    const maxVal = Math.max(
      10,
      ...bars.map((b) => (isGross ? Number(b.net_equity || 0) + Number(b.margin_used || 0) : Number(b.net_equity || 0)))
    );
    const scale = computeNiceScale(0, maxVal, { targetIntervals: 3 });
    const pad = { top: 24, right: 14, bottom: 26, left: calcLeftPad(scale.ticks) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const defs = svgEl("defs");
    svg.appendChild(defs);
    drawYAxisGrid(svg, { pad, W, ch, scale });

    const step = cw / bars.length;
    const barW = Math.min(96, Math.max(12, step * 0.56));
    const labelEvery = bars.length > 14 ? Math.ceil(bars.length / 10) : 1;

    bars.forEach((b, idx) => {
      const cx = pad.left + step * idx + step / 2;
      const bx = cx - barW / 2;
      const eq = Math.max(0, Number(b.net_equity || 0));
      const mar = isGross ? Math.max(0, Number(b.margin_used || 0)) : 0;
      const isSel = b.date === selectedDate;

      if (isSel) {
        addSelectedColumnGlow(
          svg, defs, `rb-avg-${idx}`,
          cx - step * 0.42, pad.top - 4, step * 0.84, ch + 4
        );
      }

      const yBase = yAt(0);
      const yEqTop = yAt(eq);
      if (eq > 0) {
        svg.appendChild(svgEl("rect", {
          x: bx, y: yEqTop, width: barW, height: Math.max(1, yBase - yEqTop),
          rx: mar > 0 ? 0 : 3, fill: isSel ? "#a6e6e6" : "#8ddcdc",
        }));
      }
      if (mar > 0) {
        const yMarTop = yAt(eq + mar);
        svg.appendChild(svgEl("rect", {
          x: bx, y: yMarTop, width: barW, height: Math.max(1, yEqTop - yMarTop),
          rx: 3, fill: "#e55b5b", opacity: 0.85,
        }));
      }

      if (isSel && eq + mar > 0) {
        const topVal = eq + mar;
        svg.appendChild(svgEl("text", {
          x: cx, y: Math.max(11, yAt(topVal) - 5), "text-anchor": "middle",
          fill: "#f8fafc", "font-size": 10, "font-weight": 700,
        }, fmtShortMoney(topVal)));
      }

      if (idx % labelEvery === 0 || idx === bars.length - 1) {
        svg.appendChild(svgEl("text", {
          x: cx, y: H - 7, "text-anchor": "middle",
          fill: isSel ? "#f8fafc" : "#94a3b8", "font-size": 10.5, "font-weight": isSel ? 700 : 400,
        }, b.label));
      }

      const hit = svgEl("rect", {
        x: pad.left + step * idx, y: pad.top, width: step, height: ch + 6,
        fill: "transparent", cursor: "pointer",
      });
      hit.addEventListener("click", () => onSelectBar && onSelectBar(b));
      bindChartTooltip(hit, () => `
        <div><strong>${fmtTooltipDate(b.date)}</strong></div>
        <div>Net equity (yours): <strong>${fmtMoney(b.net_equity)}</strong></div>
        ${showMargin ? `<div>Margin used (borrowed): <span class="neg">${fmtMoney(b.margin_used)}</span></div>` : ""}
      `);
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}

export function renderReportsSparklineChart(container, snapshots, field, color, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    if (!snapshots || snapshots.length === 0) {
      container.innerHTML = `<div class="empty-state">No snapshot history yet.</div>`;
      return;
    }

    const vals = snapshots.map((s) => Number(s[field] || 0));
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const useNz = field === "margin_used" && minV > 0;
    const scaleMin = useNz ? Math.max(0, minV * 0.85) : 0;
    const scale = computeNiceScale(scaleMin, Math.max(scaleMin + 10, maxV), {
      targetIntervals: 3,
      allowNonZeroMin: useNz,
    });
    const pad = { top: 12, right: 12, bottom: 24, left: calcLeftPad(scale.ticks) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const gradId = `sp-${field}-${Math.random().toString(36).slice(2, 7)}`;
    const defs = svgEl("defs");
    const grad = svgEl("linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": color, "stop-opacity": "0.35" }));
    grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": color, "stop-opacity": "0.02" }));
    defs.appendChild(grad);
    svg.appendChild(defs);

    drawYAxisGrid(svg, { pad, W, ch, scale });

    const pts = snapshots.map((s, idx) => {
      const x = snapshots.length === 1 ? pad.left + cw / 2 : pad.left + (idx / (snapshots.length - 1)) * cw;
      const y = pad.top + ((scale.max - Number(s[field] || 0)) / span) * ch;
      return { x, y, s };
    });

    if (pts.length > 1) {
      const lineD = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
      const areaD = `${lineD} L ${pts[pts.length - 1].x.toFixed(1)} ${(pad.top + ch).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(pad.top + ch).toFixed(1)} Z`;
      svg.appendChild(svgEl("path", { d: areaD, fill: `url(#${gradId})` }));
      svg.appendChild(svgEl("path", { d: lineD, fill: "none", stroke: color, "stroke-width": 2.2 }));
    }

    const labelSet = pickSparseIndices(pts.map((p) => p.x), 70);
    pts.forEach((p, idx) => {
      if (labelSet.has(idx)) {
        svg.appendChild(svgEl("text", {
          x: p.x, y: H - 6, "text-anchor": idx === 0 ? "start" : idx === pts.length - 1 ? "end" : "middle",
          fill: "#94a3b8", "font-size": 10,
        }, fmtAxisMonthDay(p.s.date)));
      }
      const hit = svgEl("circle", {
        cx: p.x, cy: p.y, r: 6, fill: "transparent", cursor: "pointer",
      });
      bindChartTooltip(hit, () => `
        <div><strong>${fmtTooltipDate(p.s.date)}</strong></div>
        <div>${field === "margin_used" ? "Margin used" : "Net equity"}: <strong>${fmtMoney(p.s[field])}</strong></div>
      `);
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}

export function renderReportsPriceMAChart(container, data, opts, fmtMoney) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    const closes = data?.filtered_closes || [];
    if (closes.length === 0) {
      container.innerHTML = `<div class="empty-state">No daily price history available for ${data?.symbol || "this holding"}.</div>`;
      return;
    }

    const vals = closes.map((d) => Number(d.close));
    const addSeriesVals = (arr) => (arr || []).forEach((p) => vals.push(Number(p.value)));
    if (opts.show50) addSeriesVals(data.filtered_sma50);
    if (opts.show100) addSeriesVals(data.filtered_sma100);
    if (opts.show200) addSeriesVals(data.filtered_sma200);
    if (opts.showAvgCost !== false && data.avg_cost) vals.push(Number(data.avg_cost));

    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const padRange = Math.max(0.25, (maxV - minV) * 0.08);
    const scale = computeNiceScale(Math.max(0.01, minV - padRange), maxV + padRange, {
      targetIntervals: 4,
      allowNonZeroMin: true,
    });
    const priceTickFmt = (v) =>
      state.privacy ? "••••" : scale.step < 1 ? `$${Number(v).toFixed(2)}` : fmtShortMoney(v);

    const pad = { top: 16, right: 14, bottom: 28, left: calcLeftPad(scale.ticks, priceTickFmt) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const yAt = (v) => pad.top + ((scale.max - v) / span) * ch;

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    drawYAxisGrid(svg, { pad, W, ch, scale, tickFmt: priceTickFmt });

    const dateIndex = new Map();
    const pts = closes.map((d, idx) => {
      const x = closes.length === 1 ? pad.left + cw / 2 : pad.left + (idx / (closes.length - 1)) * cw;
      const y = yAt(Number(d.close));
      dateIndex.set(d.date, { x, y, close: Number(d.close) });
      return { x, y, d };
    });

    if (opts.showAvgCost !== false && data.avg_cost) {
      const yAvg = yAt(Number(data.avg_cost));
      if (yAvg >= pad.top && yAvg <= pad.top + ch) {
        svg.appendChild(svgEl("line", {
          x1: pad.left, y1: yAvg, x2: W - pad.right, y2: yAvg,
          stroke: "#cbd5e1", "stroke-width": 1.2, "stroke-dasharray": "4,4", opacity: 0.75,
        }));
        svg.appendChild(svgEl("text", {
          x: W - pad.right - 2, y: Math.max(pad.top + 10, yAvg - 4), "text-anchor": "end",
          fill: "#cbd5e1", "font-size": 10, "font-weight": 500,
        }, `Avg cost ${fmtMoney(data.avg_cost)}`));
      }
    }

    const drawLine = (arr, color, width = 1.6) => {
      if (!arr || arr.length < 2) return;
      const lPts = arr
        .map((p) => {
          const ref = dateIndex.get(p.date);
          return ref ? { x: ref.x, y: yAt(Number(p.value)) } : null;
        })
        .filter(Boolean);
      if (lPts.length < 2) return;
      const dStr = lPts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
      svg.appendChild(svgEl("path", { d: dStr, fill: "none", stroke: color, "stroke-width": width }));
    };

    if (opts.show200) drawLine(data.filtered_sma200, "#94a3b8", 1.5);
    if (opts.show100) drawLine(data.filtered_sma100, "#a855f7", 1.5);
    if (opts.show50) drawLine(data.filtered_sma50, "#f59e0b", 1.5);

    if (pts.length > 1) {
      const dStr = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
      svg.appendChild(svgEl("path", { d: dStr, fill: "none", stroke: "#8ddcdc", "stroke-width": 2.2 }));
    }

    // Bottom baseline ticks for Ex-dividend (green) and Paid to you (accent)
    const lookupNearestX = (iso) => {
      if (dateIndex.has(iso)) return dateIndex.get(iso).x;
      const idx = closes.findIndex((c) => c.date >= iso);
      if (idx >= 0) return pts[idx].x;
      return pts[pts.length - 1]?.x ?? null;
    };

    if (opts.showExDiv !== false) {
      (data.filtered_ex_divs || []).forEach((ev) => {
        const x = lookupNearestX(ev.date);
        if (x === null) return;
        const tick = svgEl("line", {
          x1: x, y1: pad.top + ch - 7, x2: x, y2: pad.top + ch,
          stroke: "#34c77b", "stroke-width": 1.6, cursor: "pointer",
        });
        bindChartTooltip(tick, () => `
          <div><strong>Ex-dividend</strong> (${fmtTooltipDate(ev.date)})</div>
          <div>Amount: <span class="pos">${fmtMoney(ev.amount, { decimals: 4 })}/sh</span></div>
        `);
        svg.appendChild(tick);
      });
    }

    if (opts.showPaid !== false) {
      (data.filtered_paid || []).forEach((ev) => {
        const x = lookupNearestX(ev.date);
        if (x === null) return;
        const tick = svgEl("line", {
          x1: x, y1: pad.top + ch - 11, x2: x, y2: pad.top + ch - 3,
          stroke: "#8ddcdc", "stroke-width": 1.6, cursor: "pointer",
        });
        bindChartTooltip(tick, () => `
          <div><strong>Paid to you</strong> (${fmtTooltipDate(ev.date)})</div>
          <div>Received: <strong>${fmtMoney(ev.amount)}</strong></div>
        `);
        svg.appendChild(tick);
      });
    }

    // Open white-ring buy markers on the price line
    if (opts.showBuys !== false) {
      (data.filtered_buys || []).forEach((b) => {
        const ref = dateIndex.get(b.date);
        if (!ref) return;
        const dot = svgEl("circle", {
          cx: ref.x, cy: ref.y, r: 4,
          fill: "#0d1422", stroke: "#f8fafc", "stroke-width": 1.8, cursor: "pointer",
        });
        bindChartTooltip(dot, () => `
          <div><strong>${b.type}</strong> (${fmtTooltipDate(b.date)})</div>
          <div>Shares: ${b.shares} ${b.price ? `@ ${fmtMoney(b.price)}` : ""}</div>
        `);
        svg.appendChild(dot);
      });
    }

    const labelSet = pickSparseIndices(pts.map((p) => p.x), 72);
    pts.forEach((p, idx) => {
      if (labelSet.has(idx)) {
        svg.appendChild(svgEl("text", {
          x: p.x, y: H - 7, "text-anchor": idx === 0 ? "start" : idx === pts.length - 1 ? "end" : "middle",
          fill: "#94a3b8", "font-size": 10,
        }, fmtAxisMonthDay(p.d.date)));
      }
      const hit = svgEl("rect", {
        x: p.x - Math.max(2, cw / pts.length / 2), y: pad.top,
        width: Math.max(4, cw / pts.length), height: ch,
        fill: "transparent", cursor: "crosshair",
      });
      bindChartTooltip(hit, () => `
        <div><strong>${fmtTooltipDate(p.d.date)}</strong></div>
        <div>Close: <strong>${fmtMoney(p.d.close)}</strong></div>
        ${data.avg_cost ? `<div>Your avg cost: ${fmtMoney(data.avg_cost)}</div>` : ""}
      `);
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}

export function renderReportsVolatilityChart(container, indexData) {
  mountResponsiveSvg(container, (W, H) => {
    container.innerHTML = "";
    const closes = indexData?.daily_closes || [];
    if (closes.length === 0) {
      container.innerHTML = `<div class="empty-state" style="padding:20px;">No history available for ${indexData?.label || "index"}.</div>`;
      return;
    }

    const cheap = Number(indexData.cheap_threshold || 15);
    const expensive = Number(indexData.expensive_threshold || 22);
    const vals = closes.map((d) => Number(d.close));
    vals.push(cheap, expensive);

    const minV = Math.max(0, Math.min(...vals) * 0.9);
    const maxV = Math.max(...vals) * 1.06;
    const scale = computeNiceScale(minV, maxV, { targetIntervals: 4, allowNonZeroMin: true });
    const numTickFmt = (v) => (Number.isInteger(v) ? String(v) : Number(v).toFixed(0));

    const pad = { top: 10, right: 12, bottom: 24, left: calcLeftPad(scale.ticks, numTickFmt) };
    const cw = W - pad.left - pad.right;
    const ch = H - pad.top - pad.bottom;
    const span = scale.max - scale.min || 1;
    const yAt = (v) => Math.max(pad.top, Math.min(pad.top + ch, pad.top + ((scale.max - v) / span) * ch));

    const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}` });
    const defs = svgEl("defs");
    const lineColor = indexData.key === "vxn" ? "#a59ad1" : "#8ddcdc";
    const gradId = `rb-vol-grad-${indexData.key || "idx"}`;
    const grad = svgEl("linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": lineColor, "stop-opacity": "0.24" }));
    grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": lineColor, "stop-opacity": "0.02" }));
    defs.appendChild(grad);
    svg.appendChild(defs);

    // Cheap zone (below cheap threshold) & Expensive zone (above expensive threshold)
    const yCheap = yAt(cheap);
    const yExp = yAt(expensive);
    const yBottom = pad.top + ch;

    if (yBottom > yCheap) {
      svg.appendChild(svgEl("rect", {
        x: pad.left, y: yCheap, width: cw, height: Math.max(0, yBottom - yCheap),
        fill: "rgba(52, 199, 123, 0.09)",
      }));
      svg.appendChild(svgEl("rect", {
        x: pad.left, y: yBottom - 2, width: cw, height: 2,
        fill: "rgba(52, 199, 123, 0.65)",
      }));
    }
    if (yExp > pad.top) {
      svg.appendChild(svgEl("rect", {
        x: pad.left, y: pad.top, width: cw, height: Math.max(0, yExp - pad.top),
        fill: "rgba(226, 169, 59, 0.10)",
      }));
      svg.appendChild(svgEl("rect", {
        x: pad.left, y: pad.top, width: cw, height: 2,
        fill: "rgba(226, 169, 59, 0.72)",
      }));
    }

    drawYAxisGrid(svg, { pad, W, ch, scale, tickFmt: numTickFmt });

    // Threshold dashed guide lines
    svg.appendChild(svgEl("line", {
      x1: pad.left, y1: yCheap, x2: W - pad.right, y2: yCheap,
      stroke: "#34c77b", "stroke-width": 1, "stroke-dasharray": "4,3", opacity: 0.7,
    }));
    svg.appendChild(svgEl("line", {
      x1: pad.left, y1: yExp, x2: W - pad.right, y2: yExp,
      stroke: "#e2a93b", "stroke-width": 1, "stroke-dasharray": "4,3", opacity: 0.75,
    }));

    const pts = closes.map((d, idx) => ({
      x: closes.length === 1 ? pad.left + cw / 2 : pad.left + (idx / (closes.length - 1)) * cw,
      y: yAt(Number(d.close)),
      d,
    }));

    if (pts.length > 1) {
      const lineD = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
      const areaD = `${lineD} L ${pts[pts.length - 1].x.toFixed(1)} ${yBottom.toFixed(1)} L ${pts[0].x.toFixed(1)} ${yBottom.toFixed(1)} Z`;
      svg.appendChild(svgEl("path", { d: areaD, fill: `url(#${gradId})` }));
      svg.appendChild(svgEl("path", { d: lineD, fill: "none", stroke: lineColor, "stroke-width": 1.85 }));
    }

    const lastPt = pts[pts.length - 1];
    if (lastPt) {
      const dotColor =
        lastPt.d.close < cheap ? "#34c77b" : lastPt.d.close >= expensive ? "#e2a93b" : lineColor;
      svg.appendChild(svgEl("circle", {
        cx: lastPt.x, cy: lastPt.y, r: 3.6,
        fill: dotColor, stroke: "#090a0b", "stroke-width": 1.5,
      }));
    }

    const fmtMonYr = (iso) => {
      const [yy, mm] = String(iso || "").split("-");
      const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const mi = Math.max(0, Math.min(11, Number(mm) - 1));
      return `${names[mi] || ""} '${String(yy || "").slice(-2)}`;
    };

    const labelSet = pickSparseIndices(pts.map((p) => p.x), 74);
    pts.forEach((p, idx) => {
      if (labelSet.has(idx)) {
        svg.appendChild(svgEl("text", {
          x: p.x, y: H - 6, "text-anchor": idx === 0 ? "start" : idx === pts.length - 1 ? "end" : "middle",
          fill: "#94a3b8", "font-size": 10,
        }, fmtMonYr(p.d.date)));
      }
      const hitW = Math.max(4, cw / pts.length);
      const hit = svgEl("rect", {
        x: p.x - hitW / 2, y: pad.top, width: hitW, height: ch,
        fill: "transparent", cursor: "crosshair",
      });
      bindChartTooltip(hit, () => {
        const v = Number(p.d.close);
        const regLbl = v < cheap ? "Cheap window" : v >= expensive ? "Elevated stretch" : "Normal";
        const regCls = v < cheap ? "pos" : v >= expensive ? "warn-text" : "";
        return `
          <div><strong>${indexData.label}</strong> (${fmtTooltipDate(p.d.date)})</div>
          <div>Close: <strong>${v.toFixed(2)}</strong></div>
          <div>Regime: <span class="${regCls}">${regLbl}</span></div>
        `;
      });
      svg.appendChild(hit);
    });

    container.appendChild(svg);
  });
}
