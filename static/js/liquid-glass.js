// Liquid Glass interactive mechanics: spring lenses, pointer sheen, slider fill tracking, and slide-to-confirm
import { closeModal, escapeHtml, openModal } from "./app.js";
import { IconCaretDoubleRight } from "./icons.js";

const POINTER_SURFACE_SELECTOR = [
  ".btn",
  ".icon-btn",
  ".pill-btn",
  ".cmd-trigger",
  ".modal-card",
].join(", ");

const storedLensRects = new Map();
let initialized = false;
let pointerRaf = 0;
let pendingPointer = null;
let lastPointerSurface = null;
let resizeTimer = 0;
let navResizeObserver = null;
let domObserver = null;
let observerRaf = 0;
let isUpdatingGlass = false;
const observedContainers = new Set();

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

function getSegmentedKey(seg) {
  if (seg.id) return `#${seg.id}`;
  const labels = Array.from(seg.querySelectorAll("button"))
    .map((btn) => btn.textContent.trim())
    .join("|");
  const idx = Array.from(document.querySelectorAll(".segmented")).indexOf(seg);
  return `${seg.className}::${labels}::${idx}`;
}

function ensureLensElement(container) {
  let lens = null;
  for (const child of container.children) {
    if (child.classList?.contains("lg-lens")) {
      lens = child;
      break;
    }
  }
  if (!lens) {
    isUpdatingGlass = true;
    try {
      lens = document.createElement("span");
      lens.className = "lg-lens lg-no-anim";
      lens.setAttribute("aria-hidden", "true");
      container.prepend(lens);
    } finally {
      isUpdatingGlass = false;
    }
  }
  return lens;
}

function applyLensRect(lens, rect, { animate = true } = {}) {
  const apply = () => {
    lens.style.width = `${rect.w}px`;
    lens.style.height = `${rect.h}px`;
    lens.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`;
    lens.style.opacity = "1";
  };

  if (!animate || prefersReducedMotion()) {
    lens.classList.add("lg-no-anim");
    apply();
    void lens.offsetWidth;
    requestAnimationFrame(() => lens.classList.remove("lg-no-anim"));
    return;
  }

  lens.classList.remove("lg-no-anim");
  apply();
}

function positionLensOverItem(container, activeSelector, { immediate = false, fromRect = null } = {}) {
  if (!container) return;
  const isFirstMount = !container.dataset.lgMounted;
  const lens = ensureLensElement(container);

  if (container.clientWidth === 0 || container.clientHeight === 0) {
    isUpdatingGlass = true;
    try {
      lens.style.opacity = "0";
    } finally {
      isUpdatingGlass = false;
    }
    return;
  }

  const active = container.querySelector(activeSelector);
  if (!active || active.offsetWidth === 0 || active.offsetHeight === 0) {
    isUpdatingGlass = true;
    try {
      lens.style.opacity = "0";
      container.classList.remove("lg-lens-ready");
    } finally {
      isUpdatingGlass = false;
    }
    return;
  }

  const nextRect = {
    x: active.offsetLeft,
    y: active.offsetTop,
    w: active.offsetWidth,
    h: active.offsetHeight,
  };

  isUpdatingGlass = true;
  try {
    container.classList.add("lg-lens-ready");
    container.dataset.lgMounted = "1";
    if (fromRect && !immediate && !prefersReducedMotion()) {
      applyLensRect(lens, fromRect, { animate: false });
      void lens.offsetWidth;
      requestAnimationFrame(() => {
        isUpdatingGlass = true;
        try {
          applyLensRect(lens, nextRect, { animate: true });
        } finally {
          isUpdatingGlass = false;
        }
      });
    } else {
      applyLensRect(lens, nextRect, { animate: !(immediate || isFirstMount) });
    }
  } finally {
    isUpdatingGlass = false;
  }
}

export function syncSegmentedLens(seg, { immediate = false } = {}) {
  if (!seg) return;
  const key = getSegmentedKey(seg);
  const fromRect = storedLensRects.get(key) || null;
  if (fromRect) storedLensRects.delete(key);
  positionLensOverItem(seg, "button.active", { immediate, fromRect });
}

export function syncNavLenses({ immediate = false } = {}) {
  const mainNav = document.getElementById("main-nav");
  if (mainNav) {
    positionLensOverItem(mainNav, ".nav-tab.active", { immediate });
    if (!immediate && mainNav.scrollWidth > mainNav.clientWidth + 1) {
      const active = mainNav.querySelector(".nav-tab.active");
      if (active) {
        const navLeft = mainNav.scrollLeft;
        const navRight = navLeft + mainNav.clientWidth;
        const itemLeft = active.offsetLeft;
        const itemRight = itemLeft + active.offsetWidth;
        let nextLeft = navLeft;
        if (itemLeft < navLeft + 8) nextLeft = Math.max(0, itemLeft - 8);
        else if (itemRight > navRight - 8) nextLeft = itemRight - mainNav.clientWidth + 8;
        if (nextLeft !== navLeft) {
          mainNav.scrollTo({
            left: nextLeft,
            behavior: prefersReducedMotion() ? "auto" : "smooth",
          });
        }
      }
    }
  }
  const mobileNav = document.getElementById("mobile-nav");
  if (mobileNav) {
    positionLensOverItem(mobileNav, ".mobile-nav-btn.active", { immediate });
  }
}

export function syncRangeInput(input) {
  if (!input || input.type !== "range") return;
  const min = Number(input.min ?? 0);
  const max = Number(input.max ?? 100);
  const val = Number(input.value ?? min);
  const span = max - min;
  const pct = span > 0 ? Math.min(100, Math.max(0, ((val - min) / span) * 100)) : 0;
  input.style.setProperty("--lg-pct", `${pct.toFixed(2)}%`);
}

export function syncGlassSliders(root = document) {
  if (!root?.querySelectorAll) return;
  root.querySelectorAll('input[type="range"]').forEach((el) => syncRangeInput(el));
}

function enhanceSegmentedAndSliders(root = document) {
  if (!root?.querySelectorAll) return;
  root.querySelectorAll(".segmented").forEach((seg) => syncSegmentedLens(seg));
  syncGlassSliders(root);
}

export function enhanceLiquidGlass(root = document) {
  enhanceSegmentedAndSliders(root);
  if (root === document || root?.id === "view-root") {
    syncNavLenses();
  }
}

function initGlassPointer() {
  const canHoverFine = window.matchMedia?.("(hover: hover) and (pointer: fine)")?.matches;
  if (!canHoverFine || prefersReducedMotion()) return;

  document.addEventListener(
    "pointermove",
    (e) => {
      pendingPointer = { target: e.target, x: e.clientX, y: e.clientY };
      if (pointerRaf) return;
      pointerRaf = requestAnimationFrame(() => {
        pointerRaf = 0;
        if (!pendingPointer) return;
        const { target, x, y } = pendingPointer;
        pendingPointer = null;
        const surface = target?.closest?.(POINTER_SURFACE_SELECTOR) || null;
        if (lastPointerSurface && lastPointerSurface !== surface) {
          lastPointerSurface.style.removeProperty("--lg-x");
          lastPointerSurface.style.removeProperty("--lg-y");
        }
        lastPointerSurface = surface;
        if (!surface) return;
        const rect = surface.getBoundingClientRect();
        surface.style.setProperty("--lg-x", `${(x - rect.left).toFixed(1)}px`);
        surface.style.setProperty("--lg-y", `${(y - rect.top).toFixed(1)}px`);
      });
    },
    { passive: true }
  );
}

export function initLiquidGlass() {
  if (initialized) return;
  initialized = true;

  initGlassPointer();

  document.addEventListener("input", (e) => {
    if (e.target?.matches?.('input[type="range"]')) {
      syncRangeInput(e.target);
    }
  });

  document.addEventListener("change", (e) => {
    if (e.target?.matches?.('input[type="range"]')) {
      syncRangeInput(e.target);
    }
  });

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (e.target?.matches?.('input[type="range"]')) {
        e.target.classList.add("is-dragging");
      }
    },
    { passive: true }
  );

  const clearRangeDrag = () => {
    document.querySelectorAll('input[type="range"].is-dragging').forEach((el) => {
      el.classList.remove("is-dragging");
    });
  };
  document.addEventListener("pointerup", clearRangeDrag, { passive: true });
  document.addEventListener("pointercancel", clearRangeDrag, { passive: true });

  // Capture phase records the previous active pill before any view handler mutates DOM/classes
  document.addEventListener(
    "click",
    (e) => {
      const segBtn = e.target?.closest?.(".segmented button");
      if (!segBtn) return;
      const seg = segBtn.closest(".segmented");
      const active = seg?.querySelector("button.active");
      if (seg && active && seg.clientWidth > 0) {
        const key = getSegmentedKey(seg);
        storedLensRects.set(key, {
          x: active.offsetLeft,
          y: active.offsetTop,
          w: active.offsetWidth,
          h: active.offsetHeight,
        });
        setTimeout(() => storedLensRects.delete(key), 1800);
        requestAnimationFrame(() => {
          if (seg.isConnected) syncSegmentedLens(seg);
        });
      }
    },
    { capture: true }
  );

  document.addEventListener("click", (e) => {
    const shockOrSliderBtn = e.target?.closest?.("[data-shock], .carry-subpanel .pill-btn");
    if (shockOrSliderBtn) {
      requestAnimationFrame(() => syncGlassSliders(document));
    }
  });

  if (typeof MutationObserver === "function") {
    const isNonLensNode = (node) =>
      node?.nodeType === 1 && !node.classList?.contains("lg-lens");

    const scheduleObservedEnhance = () => {
      if (observerRaf) return;
      observerRaf = requestAnimationFrame(() => {
        observerRaf = 0;
        observedContainers.forEach((container) => {
          if (container.isConnected) enhanceSegmentedAndSliders(container);
        });
        observedContainers.clear();
      });
    };

    domObserver = new MutationObserver((mutations) => {
      if (isUpdatingGlass) return;
      let shouldSync = false;
      for (const m of mutations) {
        if (m.type === "childList") {
          if (
            Array.from(m.addedNodes).some(isNonLensNode) ||
            Array.from(m.removedNodes).some(isNonLensNode)
          ) {
            shouldSync = true;
          }
        } else if (m.type === "attributes" && m.target?.matches?.(".segmented button")) {
          shouldSync = true;
        }
        if (shouldSync) {
          const root = m.target?.closest?.("#view-root, #modal-body");
          if (root) observedContainers.add(root);
        }
      }
      if (shouldSync && observedContainers.size > 0) {
        scheduleObservedEnhance();
      }
    });

    ["view-root", "modal-body"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        domObserver.observe(el, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["class"],
        });
      }
    });
  }

  if (typeof ResizeObserver === "function") {
    navResizeObserver = new ResizeObserver(() => {
      syncNavLenses({ immediate: true });
    });
    const mainNav = document.getElementById("main-nav");
    const mobileNav = document.getElementById("mobile-nav");
    if (mainNav) navResizeObserver.observe(mainNav);
    if (mobileNav) navResizeObserver.observe(mobileNav);
  }

  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      syncNavLenses({ immediate: true });
      document.querySelectorAll(".segmented").forEach((seg) => syncSegmentedLens(seg, { immediate: true }));
    }, 60);
  });

  document.fonts?.ready?.then(() => {
    syncNavLenses({ immediate: true });
    document.querySelectorAll(".segmented").forEach((seg) => syncSegmentedLens(seg, { immediate: true }));
  });
}

/**
 * Open a Liquid Glass slide-to-confirm dialog for deliberate / destructive actions.
 */
export function openGlassSlideConfirm({
  title = "Confirm Action",
  message = "",
  slideLabel = "Slide to confirm",
  confirmLabel = "Confirming…",
  tone = "danger",
  onConfirm,
}) {
  const safeTone = tone === "warn" ? "warn" : "danger";
  const bodyHtml = `
    <div class="lg-slide-dialog">
      <p class="lg-slide-msg">${escapeHtml(message)}</p>
      <div class="lg-slide-track" id="lg-slide-track" data-tone="${safeTone}">
        <div class="lg-slide-fill" aria-hidden="true"></div>
        <span class="lg-slide-label" id="lg-slide-label">${escapeHtml(slideLabel)}</span>
        <button
          type="button"
          class="lg-slide-thumb"
          id="lg-slide-thumb"
          role="slider"
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow="0"
          aria-label="${escapeHtml(slideLabel)}"
        >
          ${IconCaretDoubleRight({ size: 18 })}
        </button>
      </div>
      <div class="lg-slide-foot">
        <span class="dim" style="font-size:12px;">Drag the glass slider across to confirm, or press Enter while focused.</span>
        <button type="button" class="btn" id="lg-slide-cancel">Cancel</button>
      </div>
    </div>
  `;

  openModal(title, bodyHtml, (body) => {
    const track = body.querySelector("#lg-slide-track");
    const thumb = body.querySelector("#lg-slide-thumb");
    const labelEl = body.querySelector("#lg-slide-label");
    const cancelBtn = body.querySelector("#lg-slide-cancel");
    if (!track || !thumb || !cancelBtn) return;

    let dragging = false;
    let locked = false;
    let activePointerId = null;
    let startClientX = 0;
    let currentX = 0;

    const getMaxTravel = () => Math.max(1, track.clientWidth - thumb.offsetWidth - 8);

    const setProgress = (px, maxTravel) => {
      const clamped = Math.min(maxTravel, Math.max(0, px));
      const pct = maxTravel > 0 ? clamped / maxTravel : 0;
      currentX = clamped;
      track.style.setProperty("--lg-drag-x", `${clamped.toFixed(1)}px`);
      track.style.setProperty("--lg-drag-pct", pct.toFixed(3));
      thumb.setAttribute("aria-valuenow", String(Math.round(pct * 100)));
      return pct;
    };

    const resetSlider = () => {
      dragging = false;
      locked = false;
      activePointerId = null;
      track.classList.remove("is-dragging", "is-confirmed");
      cancelBtn.disabled = false;
      thumb.disabled = false;
      if (labelEl) labelEl.textContent = slideLabel;
      setProgress(0, getMaxTravel());
    };

    const triggerConfirm = async () => {
      if (locked) return;
      locked = true;
      dragging = false;
      const maxTravel = getMaxTravel();
      track.classList.remove("is-dragging");
      track.classList.add("is-confirmed");
      setProgress(maxTravel, maxTravel);
      if (labelEl) labelEl.textContent = confirmLabel;
      cancelBtn.disabled = true;
      thumb.disabled = true;
      try {
        if (onConfirm) await onConfirm();
        closeModal();
      } catch {
        resetSlider();
      }
    };

    cancelBtn.onclick = closeModal;

    thumb.addEventListener("pointerdown", (e) => {
      if (locked || e.button > 0) return;
      e.preventDefault();
      dragging = true;
      activePointerId = e.pointerId;
      startClientX = e.clientX - currentX;
      track.classList.add("is-dragging");
      try {
        thumb.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer events without active pointerId */
      }
    });

    thumb.addEventListener("pointermove", (e) => {
      if (!dragging || locked || e.pointerId !== activePointerId) return;
      const maxTravel = getMaxTravel();
      setProgress(e.clientX - startClientX, maxTravel);
    });

    const endDrag = (e) => {
      if (!dragging || (e.pointerId !== undefined && e.pointerId !== activePointerId)) return;
      dragging = false;
      activePointerId = null;
      track.classList.remove("is-dragging");
      const maxTravel = getMaxTravel();
      const pct = maxTravel > 0 ? currentX / maxTravel : 0;
      if (pct >= 0.85) {
        triggerConfirm();
      } else {
        setProgress(0, maxTravel);
      }
    };

    thumb.addEventListener("pointerup", endDrag);
    thumb.addEventListener("pointercancel", endDrag);

    thumb.addEventListener("keydown", (e) => {
      if (locked) return;
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowRight") {
        e.preventDefault();
        triggerConfirm();
      }
    });
  });
}
