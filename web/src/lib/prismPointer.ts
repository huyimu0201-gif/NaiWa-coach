/* NaiWa Coach Flagship · Event-Driven Prism Rim, Localized Hover Sheen,
 * Optical Click Ripple & Second-Order Damped Spring Micro-Physics.
 *
 * Adapted from Obsidian Prism (`prism-rim-canvas.js`, `motion-engine.js`, `ripple-core.js`).
 * Invariants:
 * - Strict CSP: zero inline HTML `style=""` attributes, zero `data:` URLs; Canvas 2D + CSSOM setProperty only.
 * - Strict Zero Idle rAF: `raf` is scheduled ONLY on `pointermove`, cleared to 0 immediately on flush,
 *   and never self-loops. Auto-hibernates on window blur, hidden tab, `prefers-reduced-motion`,
 *   `prefers-reduced-transparency`, `forced-colors`, and `data-prism-motion="off"`.
 */

import {
  getPrismPrefs,
  isMotionReduced,
  isWindowBlurred,
  prefersReducedTransparency,
  springAnimate,
  subscribePrismPrefs,
} from './prismMotion';
import {
  createRectCache,
  isHostOccludedByOverlay,
  PRISM_IDLE_STOP_MS,
  PRISM_OVERLAY_SELECTOR,
} from './prismOptics';

type ThemeKey = 'obsidian' | 'crystal' | 'warm' | 'alabaster';
type RimStop = readonly [number, string];

interface ThemeRimPalette {
  rim: readonly RimStop[];
  sheen: readonly RimStop[];
  dark: boolean;
  lineWidth: number;
  radius: number;
}

const RIM_PALETTES: Record<ThemeKey, ThemeRimPalette> = {
  obsidian: {
    dark: true,
    lineWidth: 1.5,
    radius: 235,
    rim: [
      [0, 'rgba(255, 255, 255, 0.84)'],
      [0.2, 'rgba(126, 212, 192, 0.74)'],
      [0.48, 'rgba(56, 189, 248, 0.50)'],
      [0.74, 'rgba(165, 138, 248, 0.28)'],
      [0.92, 'rgba(245, 206, 147, 0.12)'],
      [1, 'rgba(245, 206, 147, 0)'],
    ],
    sheen: [
      [0, 'rgba(220, 255, 246, 0.070)'],
      [0.38, 'rgba(126, 212, 192, 0.034)'],
      [0.75, 'rgba(56, 189, 248, 0.011)'],
      [1, 'rgba(56, 189, 248, 0)'],
    ],
  },
  crystal: {
    dark: false,
    lineWidth: 1.75,
    radius: 240,
    rim: [
      [0, 'rgba(14, 165, 233, 0.96)'],
      [0.24, 'rgba(37, 99, 235, 0.86)'],
      [0.52, 'rgba(124, 58, 237, 0.56)'],
      [0.78, 'rgba(56, 189, 248, 0.28)'],
      [1, 'rgba(56, 189, 248, 0)'],
    ],
    sheen: [
      [0, 'rgba(56, 189, 248, 0.095)'],
      [0.42, 'rgba(37, 99, 235, 0.048)'],
      [0.8, 'rgba(124, 58, 237, 0.015)'],
      [1, 'rgba(124, 58, 237, 0)'],
    ],
  },
  warm: {
    dark: true,
    lineWidth: 1.5,
    radius: 235,
    rim: [
      [0, 'rgba(255, 248, 235, 0.84)'],
      [0.24, 'rgba(253, 230, 138, 0.72)'],
      [0.54, 'rgba(241, 193, 125, 0.50)'],
      [0.8, 'rgba(224, 122, 95, 0.25)'],
      [1, 'rgba(217, 119, 6, 0)'],
    ],
    sheen: [
      [0, 'rgba(255, 244, 218, 0.068)'],
      [0.42, 'rgba(241, 193, 125, 0.032)'],
      [0.8, 'rgba(224, 122, 95, 0.010)'],
      [1, 'rgba(217, 119, 6, 0)'],
    ],
  },
  alabaster: {
    dark: false,
    lineWidth: 1.75,
    radius: 235,
    rim: [
      [0, 'rgba(15, 118, 110, 0.92)'],
      [0.28, 'rgba(16, 185, 129, 0.78)'],
      [0.58, 'rgba(217, 119, 6, 0.44)'],
      [0.84, 'rgba(15, 98, 83, 0.20)'],
      [1, 'rgba(15, 98, 83, 0)'],
    ],
    sheen: [
      [0, 'rgba(16, 185, 129, 0.082)'],
      [0.45, 'rgba(232, 179, 107, 0.045)'],
      [0.82, 'rgba(15, 98, 83, 0.012)'],
      [1, 'rgba(15, 98, 83, 0)'],
    ],
  },
};

const RIM_SURFACE_SELECTOR = [
  '.nw-activity',
  '.nw-focus-hero',
  '.nw-sheet',
  '.nw-card',
  '.nw-popover',
  '.nw-drawer-frame .glass-drawer',
  '.study-sheet',
  '.study-review-strip',
  '.nw-budget-bar .nw-segment',
  '.nw-picker-welcome',
  '.nw-island-links button',
  '.nw-review-primary-tab',
].join(',');

const PRESS_SPRING_SELECTOR = [
  '.nw-btn',
  '.nw-nav > button',
  '.nw-island-trigger',
  '.nw-island-links button',
  '.nw-segment button',
  '.study-primary',
  '.study-secondary',
  '.study-review-strip button',
  '.nw-rail-tools-toggle',
  '.nw-rail-tool-btn',
  '.nw-cockpit-tile',
].join(',');

const RIPPLE_SELECTOR = [
  '.nw-btn',
  '.nw-island-trigger',
  '.nw-island-links button',
  '.nw-nav > button',
  '.nw-segment button',
  '.study-primary',
  '.study-secondary',
  '.study-review-strip button',
  '.nw-cockpit-tile',
].join(',');

interface SurfaceEntry {
  host: HTMLElement;
  cv: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  radius: number;
  clean: boolean;
  lastX: number;
  lastY: number;
  lastSig: string;
}

function getActiveTheme(): ThemeKey {
  const raw = document.documentElement.dataset.theme;
  if (raw === 'crystal' || raw === 'warm' || raw === 'alabaster') return raw;
  return 'obsidian';
}

function isForcedColors(): boolean {
  try {
    return Boolean(window.matchMedia?.('(forced-colors: active)').matches);
  } catch {
    return false;
  }
}

function canRunPrismPointer(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (isWindowBlurred() || isMotionReduced() || prefersReducedTransparency() || isForcedColors()) return false;
  return getPrismPrefs().motion !== 'off';
}

function strokeRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const cr = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, cr);
    return;
  }
  ctx.moveTo(x + cr, y);
  ctx.arcTo(x + w, y, x + w, y + h, cr);
  ctx.arcTo(x + w, y + h, x, y + h, cr);
  ctx.arcTo(x, y + h, x, y, cr);
  ctx.arcTo(x, y, x + w, y, cr);
  ctx.closePath();
}

function distanceToRect(x: number, y: number, w: number, h: number): number {
  const dx = x < 0 ? -x : x > w ? x - w : 0;
  const dy = y < 0 ? -y : y > h ? y - h : 0;
  return Math.hypot(dx, dy);
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return (el as HTMLElement).isContentEditable;
}

function spawnOpticalRipple(target: HTMLElement, clientX: number, clientY: number) {
  if (!target.isConnected || isMotionReduced() || isWindowBlurred() || isForcedColors()) return;
  const rect = target.getBoundingClientRect();
  if (rect.width < 18 || rect.height < 18) return;

  // Ensure clipping host without breaking overflow popovers
  if (!target.hasAttribute('data-prism-ripple-host')) {
    target.setAttribute('data-prism-ripple-host', '1');
  }

  const wave = document.createElement('span');
  wave.className = 'nw-prism-ripple';
  wave.setAttribute('aria-hidden', 'true');
  const lx = clientX - rect.left;
  const ly = clientY - rect.top;
  const maxDist = Math.max(
    Math.hypot(lx, ly),
    Math.hypot(rect.width - lx, ly),
    Math.hypot(lx, rect.height - ly),
    Math.hypot(rect.width - lx, rect.height - ly),
  );
  wave.style.setProperty('--rx', `${lx.toFixed(1)}px`);
  wave.style.setProperty('--ry', `${ly.toFixed(1)}px`);
  wave.style.setProperty('--rs', `${Math.max(36, Math.ceil(maxDist * 2.1))}px`);
  target.appendChild(wave);

  const cleanup = () => {
    wave.remove();
  };
  wave.addEventListener('animationend', cleanup, { once: true });
  wave.addEventListener('animationcancel', cleanup, { once: true });
  window.setTimeout(cleanup, 520);
}

let initialized = false;

export function initPrismPointerEngine(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || initialized) {
    return () => {};
  }
  initialized = true;

  const entries = new Map<HTMLElement, SurfaceEntry>();
  const activeSet = new Set<HTMLElement>();
  const rectCache = createRectCache();
  let raf = 0;
  let idleTimer = 0;
  let ptrX = -9999;
  let ptrY = -9999;
  let ptrTarget: Element | null = null;

  const clearEntry = (entry: SurfaceEntry, shrink = false) => {
    if (!entry.clean && entry.cv.width > 0 && entry.cv.height > 0) {
      try {
        entry.ctx.clearRect(0, 0, entry.cv.width, entry.cv.height);
      } catch {
        // ignore detached canvas
      }
    }
    entry.clean = true;
    entry.lastSig = '';
    entry.cv.style.display = 'none';
    if (shrink) {
      entry.cv.width = 0;
      entry.cv.height = 0;
    }
  };

  const removeEntry = (host: HTMLElement) => {
    const entry = entries.get(host);
    if (!entry) return;
    clearEntry(entry, true);
    entry.cv.remove();
    host.removeAttribute('data-prism-rim-host');
    rectCache.delete(host);
    entries.delete(host);
    activeSet.delete(host);
  };

  const clearAll = (shrink = false) => {
    for (const [host, entry] of [...entries]) {
      if (!host.isConnected) {
        removeEntry(host);
      } else {
        clearEntry(entry, shrink);
      }
    }
    activeSet.clear();
  };

  const cancelPending = () => {
    if (raf) {
      window.cancelAnimationFrame(raf);
      raf = 0;
    }
    if (idleTimer) {
      window.clearTimeout(idleTimer);
      idleTimer = 0;
    }
  };

  const ensureEntry = (host: HTMLElement): SurfaceEntry | null => {
    const existing = entries.get(host);
    if (existing && existing.cv.isConnected) return existing;

    // Make sure the host establishes a positioning context cleanly via CSS attribute
    host.setAttribute('data-prism-rim-host', '1');

    let cv: HTMLCanvasElement | null = null;
    for (let child = host.firstElementChild; child; child = child.nextElementSibling) {
      if (child instanceof HTMLCanvasElement && child.classList.contains('nw-prism-rim-cv')) {
        cv = child;
        break;
      }
    }
    if (!cv) {
      cv = document.createElement('canvas');
      cv.className = 'nw-prism-rim-cv';
      cv.width = 0;
      cv.height = 0;
      cv.setAttribute('aria-hidden', 'true');
      host.appendChild(cv);
    }

    const ctx = cv.getContext('2d');
    if (!ctx || typeof ctx.createRadialGradient !== 'function') {
      cv.remove();
      return null;
    }

    const entry: SurfaceEntry = {
      host,
      cv,
      ctx,
      radius: rectCache.get(host).radius,
      clean: true,
      lastX: -9999,
      lastY: -9999,
      lastSig: '',
    };
    entries.set(host, entry);
    return entry;
  };

  const paintEntry = (
    entry: SurfaceEntry,
    rect: DOMRect,
    cachedRadius: number,
    lx: number,
    ly: number,
    theme: ThemeKey,
  ) => {
    const pal = RIM_PALETTES[theme];
    const isCompact = rect.height <= 60 || entry.host.classList.contains('nw-activity');
    const gradRadius = isCompact ? Math.min(pal.radius, 185) : pal.radius;
    const dist = distanceToRect(lx, ly, rect.width, rect.height);
    if (dist > gradRadius * 0.92) {
      clearEntry(entry, false);
      activeSet.delete(entry.host);
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.max(4, Math.round(rect.width * dpr));
    const h = Math.max(4, Math.round(rect.height * dpr));
    entry.radius = cachedRadius;
    const sig = `${w}|${h}|${theme}|${Math.round(entry.radius)}`;

    if (
      !entry.clean &&
      entry.lastSig === sig &&
      Math.abs(lx - entry.lastX) < 0.6 &&
      Math.abs(ly - entry.lastY) < 0.6
    ) {
      return;
    }

    if (entry.cv.style.display === 'none') {
      entry.cv.style.display = '';
    }
    if (entry.cv.width !== w || entry.cv.height !== h) {
      entry.cv.width = w;
      entry.cv.height = h;
    }

    const ctx = entry.ctx;
    ctx.clearRect(0, 0, w, h);

    const gx = lx * dpr;
    const gy = ly * dpr;
    const gr = gradRadius * dpr;
    const inset = 0.85 * dpr;
    const rw = Math.max(2, w - inset * 2);
    const rh = Math.max(2, h - inset * 2);
    const rr = Math.min(rw * 0.5, rh * 0.5, Math.max(0, entry.radius - 0.5) * dpr);

    // 1. Localized hover spotlight sheen clipped strictly inside the rounded glass surface
    const sheenR = Math.max(120, gradRadius * 0.82) * dpr;
    ctx.save();
    strokeRoundedRect(ctx, inset, inset, rw, rh, rr);
    ctx.clip();
    const sheenGrad = ctx.createRadialGradient(gx, gy, 0, gx, gy, sheenR);
    for (const [stop, color] of pal.sheen) sheenGrad.addColorStop(stop, color);
    ctx.fillStyle = sheenGrad;
    ctx.fillRect(
      Math.max(0, Math.floor(gx - sheenR)),
      Math.max(0, Math.floor(gy - sheenR)),
      Math.min(w, Math.ceil(sheenR * 2)),
      Math.min(h, Math.ceil(sheenR * 2)),
    );
    ctx.restore();

    // 2. Multi-stop cursor-tracking prismatic rim stroke along the exact border-radius curve
    const rimGrad = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
    for (const [stop, color] of pal.rim) rimGrad.addColorStop(stop, color);

    ctx.save();
    strokeRoundedRect(ctx, inset, inset, rw, rh, rr);
    ctx.lineWidth = pal.lineWidth * dpr;
    ctx.strokeStyle = rimGrad;
    ctx.stroke();

    // Crisp bright inner core near pointer for liquid-glass specular edge feel
    const coreGrad = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr * 0.42);
    if (pal.dark) {
      coreGrad.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
      coreGrad.addColorStop(0.5, 'rgba(255, 255, 255, 0.28)');
      coreGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    } else {
      coreGrad.addColorStop(0, 'rgba(255, 255, 255, 0.85)');
      coreGrad.addColorStop(0.55, 'rgba(255, 255, 255, 0.18)');
      coreGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    }
    ctx.lineWidth = 0.9 * dpr;
    ctx.strokeStyle = coreGrad;
    ctx.stroke();
    ctx.restore();

    entry.clean = false;
    entry.lastX = lx;
    entry.lastY = ly;
    entry.lastSig = sig;
  };

  const collectCandidates = (target: Element | null): HTMLElement[] => {
    const list: HTMLElement[] = [];
    const seen = new Set<HTMLElement>();
    const activeOverlay = target?.closest?.(PRISM_OVERLAY_SELECTOR) ?? null;

    // Walk up from pointer target to pick up hovered surface + immediate containing glass shell,
    // stopping at overlay boundaries so occluded cards beneath menus/popovers/drawers stay dark.
    let cur: Element | null = target;
    let depth = 0;
    while (cur && depth < 3) {
      const match = cur.closest?.(RIM_SURFACE_SELECTOR);
      if (!(match instanceof HTMLElement)) break;
      if (activeOverlay && !activeOverlay.contains(match)) break;
      if (!seen.has(match) && !match.closest('.nw-practice-plan .nw-sheet')) {
        seen.add(match);
        list.push(match);
        depth++;
      }
      cur = match.parentElement;
    }

    // Also include previously lit surfaces so they can update or cleanly extinguish
    for (const prev of activeSet) {
      if (!seen.has(prev)) {
        seen.add(prev);
        list.push(prev);
      }
    }

    // Evaluate the Dynamic Island near the top bar only when not occluded by an open overlay
    if (ptrY >= -20 && ptrY <= 180) {
      const island = document.querySelector<HTMLElement>('.nw-activity');
      if (island && !seen.has(island) && (!activeOverlay || activeOverlay.contains(island))) {
        seen.add(island);
        list.push(island);
      }
    }

    return list;
  };

  // Single-shot flush — NEVER schedules another rAF on its own (Strict Zero Idle rAF).
  const flushPointer = () => {
    raf = 0;
    if (!canRunPrismPointer() || ptrX < -1000) {
      clearAll(false);
      return;
    }

    const theme = getActiveTheme();
    const candidates = collectCandidates(ptrTarget);
    const measurements: Array<{ host: HTMLElement; rect: DOMRect; radius: number }> = [];

    // Phase 1: Cached DOM reads before canvas writes (0 layout thrashing during pointermove)
    for (const host of candidates) {
      if (!host.isConnected) {
        removeEntry(host);
        continue;
      }
      if (isHostOccludedByOverlay(host, ptrTarget)) {
        const existing = entries.get(host);
        if (existing) clearEntry(existing, false);
        continue;
      }
      const { rect, radius } = rectCache.get(host);
      if (rect.width < 12 || rect.height < 12) continue;
      measurements.push({ host, rect, radius });
    }

    // Phase 2: Paint active rims & extinguish out-of-range surfaces
    const nextActive = new Set<HTMLElement>();
    for (const { host, rect, radius } of measurements) {
      const lx = ptrX - rect.left;
      const ly = ptrY - rect.top;
      const dist = distanceToRect(lx, ly, rect.width, rect.height);
      if (dist <= 240) {
        const entry = ensureEntry(host);
        if (entry) {
          paintEntry(entry, rect, radius, lx, ly, theme);
          if (!entry.clean) nextActive.add(host);
        }
      } else {
        const existing = entries.get(host);
        if (existing) clearEntry(existing, false);
      }
    }

    for (const old of [...activeSet]) {
      if (!nextActive.has(old)) {
        const existing = entries.get(old);
        if (existing) clearEntry(existing, false);
      }
    }
    activeSet.clear();
    for (const h of nextActive) activeSet.add(h);
  };

  const onPointerMove = (ev: PointerEvent) => {
    if (ev.pointerType === 'touch') return;
    if (!canRunPrismPointer()) return;
    ptrX = ev.clientX;
    ptrY = ev.clientY;
    ptrTarget = ev.target instanceof Element ? ev.target : null;

    if (!raf) {
      raf = window.requestAnimationFrame(flushPointer);
    }

    if (idleTimer) window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => {
      idleTimer = 0;
      if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
      // Prune detached hosts after pointer settles (~150ms); zero rAF remains active.
      for (const host of [...entries.keys()]) {
        if (!host.isConnected) removeEntry(host);
      }
    }, PRISM_IDLE_STOP_MS);
  };

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.button !== 0 || !canRunPrismPointer()) return;
    const raw = ev.target instanceof Element ? ev.target : null;
    if (!raw || isEditableElement(raw)) return;

    const btn = raw.closest?.(PRESS_SPRING_SELECTOR);
    if (btn instanceof HTMLElement && !btn.hasAttribute('disabled') && btn.getAttribute('aria-disabled') !== 'true') {
      springAnimate(
        btn,
        [{ transform: 'scale(1)' }, { transform: 'scale(0.972)' }, { transform: 'scale(1)' }],
        { preset: 'micro', slot: 'prism-press' },
      );
      if (btn.matches(RIPPLE_SELECTOR)) {
        spawnOpticalRipple(btn, ev.clientX, ev.clientY);
      }
    }
  };

  const onPointerLeave = () => {
    ptrX = -9999;
    ptrY = -9999;
    ptrTarget = null;
    cancelPending();
    clearAll(false);
  };

  const onHibernate = () => {
    cancelPending();
    clearAll(true);
  };

  const onScroll = () => {
    rectCache.invalidateRects();
    if (!activeSet.size) return;
    if (ptrX >= -1000 && canRunPrismPointer() && !raf) {
      raf = window.requestAnimationFrame(flushPointer);
    }
  };

  const onResize = () => {
    rectCache.invalidateAll();
    if (!activeSet.size) return;
    if (ptrX >= -1000 && canRunPrismPointer() && !raf) {
      raf = window.requestAnimationFrame(flushPointer);
    }
  };

  const unsubPrefs = subscribePrismPrefs(() => {
    if (!canRunPrismPointer()) onHibernate();
  });

  const passive = { passive: true } as const;
  document.addEventListener('pointermove', onPointerMove, passive);
  document.addEventListener('pointerdown', onPointerDown, passive);
  document.documentElement.addEventListener('pointerleave', onPointerLeave, passive);
  window.addEventListener('blur', onHibernate);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) onHibernate();
  });
  window.addEventListener('resize', onResize, passive);
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });

  return () => {
    initialized = false;
    cancelPending();
    unsubPrefs();
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerdown', onPointerDown);
    document.documentElement.removeEventListener('pointerleave', onPointerLeave);
    window.removeEventListener('blur', onHibernate);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('scroll', onScroll, true);
    for (const host of [...entries.keys()]) removeEntry(host);
  };
}
