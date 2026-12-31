/* NaiWa Coach · shared timings, motion preferences and visibility
 * Adapted from Conductor prism-motion.js — strictly CSP-compliant (CSSOM setProperty only).
 */

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MotionTier } from './types';

export interface PrismPrefs {
  motion: MotionTier;
  soundEnabled: boolean;
  glassRefraction: boolean;
}

const STORAGE_KEY = 'cc_prism_prefs_v4';
const DEFAULTS: PrismPrefs = {
  motion: 'standard',
  soundEnabled: false,
  glassRefraction: false,
};

// One clock for CSS, Motion, WAAPI and controls with a millisecond API.
const timings = { press: 80, quick: 120, swap: 160, enter: 200, exit: 120, panel: 240 };
type MotionKind = keyof typeof timings;
const settle: [number, number, number, number] = [0.22, 1, 0.36, 1];
const leave: [number, number, number, number] = [0.4, 0, 0.8, 0.4];
export const settleEasing = `cubic-bezier(${settle})`;

export function motionDuration(kind: MotionKind, tier: MotionTier) {
  if (tier === 'off') return 0;
  return tier === 'subtle' ? Math.min(100, timings[kind]) : timings[kind];
}

export function motionTiming(kind: MotionKind, tier: MotionTier) {
  return { type: 'tween' as const, duration: motionDuration(kind, tier) / 1000, ease: kind === 'exit' ? leave : settle };
}

function effectiveTier(): MotionTier {
  return isMotionReduced() ? 'off' : currentPrefs.motion;
}

export function useMotionTier() {
  return useSyncExternalStore(subscribePrismPrefs, effectiveTier, () => 'off' as const);
}

// Keep editors, scroll offsets and focus alive when only the item changes.
export function useStepMotion<T extends HTMLElement>(identity: string | number, direction: number | 'auto' = 0) {
  const ref = useRef<T>(null);
  const previous = useRef(identity);
  const running = useRef<Animation | null>(null);
  const tier = useMotionTier();
  useLayoutEffect(() => () => {
    running.current?.cancel();
    running.current = null;
  }, [tier]);
  useLayoutEffect(() => {
    if (previous.current === identity) return;
    const movement = direction === 'auto' ? Number(identity) - Number(previous.current) : direction;
    previous.current = identity;
    const node = ref.current;
    if (!node?.animate || tier === 'off' || isWindowBlurred()) return;
    // Rapid stepping replaces content immediately. Let the current frame settle
    // once instead of dimming or pulling the same surface sideways on every tap.
    const active = running.current;
    if (active?.playState === 'running' && (active.effect as KeyframeEffect)?.target === node) return;
    const delta = tier === 'standard' ? Math.sign(movement) * 6 : 0;
    running.current = node.animate(
      delta
        ? [{ opacity: 0.66, transform: `translateX(${delta}px)` }, { opacity: 1, transform: 'none' }]
        : [{ opacity: 0.66 }, { opacity: 1 }],
      { duration: motionDuration('swap', tier), easing: settleEasing },
    );
  }, [identity, tier, direction]);
  return ref;
}

// CSS takes over the current interpolated value if a menu reopens mid-exit.
// Its owner drops all interaction and focus handling on the first close frame.
export function usePopoverPresence(open: boolean) {
  const tier = useMotionTier();
  const [retained, setRetained] = useState(false);
  useEffect(() => {
    if (open || tier === 'off') {
      setRetained(open);
      return;
    }
    if (!retained) return;
    const timeout = window.setTimeout(() => setRetained(false), motionDuration('exit', tier));
    return () => window.clearTimeout(timeout);
  }, [open, retained, tier]);
  return open || (retained && tier !== 'off');
}

// Retained for the legacy primitive API. Active surfaces use the timing map above.
export interface SpringSpec {
  stiffness: number;
  damping: number;
  mass: number;
}

export const SPRING_PRESETS: Record<
  'snappy' | 'bouncy' | 'default' | 'gentle' | 'micro' | 'indicator',
  SpringSpec
> = {
  snappy: { stiffness: 420, damping: 30, mass: 0.9 },
  bouncy: { stiffness: 380, damping: 20, mass: 1.0 },
  default: { stiffness: 380, damping: 26, mass: 1.0 },
  gentle: { stiffness: 260, damping: 26, mass: 1.05 },
  micro: { stiffness: 440, damping: 24, mass: 0.85 },
  indicator: { stiffness: 430, damping: 32, mass: 0.9 },
};

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const springCache = new Map<string, { easing: string; durationMs: number }>();

const supportsLinear = (() => {
  try {
    return typeof window !== 'undefined' && Boolean(window.CSS?.supports?.('animation-timing-function', 'linear(0, 1)'));
  } catch {
    return false;
  }
})();

export function solveSpring(
  preset: keyof typeof SPRING_PRESETS | SpringSpec,
): { easing: string; durationMs: number } {
  const spec = typeof preset === 'string' ? SPRING_PRESETS[preset] : preset;
  const k = clamp(spec.stiffness, 20, 3000);
  const c = clamp(spec.damping, 1, 400);
  const m = clamp(spec.mass, 0.05, 20);
  const n = 36;
  const key = `${k}|${c}|${m}`;
  const cached = springCache.get(key);
  if (cached) return cached;

  const w0 = Math.sqrt(k / m);
  const z = c / (2 * Math.sqrt(k * m));
  let pos: (t: number) => number;
  let vel: (t: number) => number;

  if (z < 1 - 1e-5) {
    const wd = w0 * Math.sqrt(1 - z * z);
    const b = -z * w0 / wd;
    pos = (t) => (t <= 0 ? 0 : 1 + Math.exp(-z * w0 * t) * (-Math.cos(wd * t) + b * Math.sin(wd * t)));
    vel = (t) => {
      if (t <= 0) return 0;
      const cv = Math.cos(wd * t);
      const sv = Math.sin(wd * t);
      return Math.exp(-z * w0 * t) * (-z * w0 * (-cv + b * sv) + wd * sv + b * wd * cv);
    };
  } else if (z > 1 + 1e-5) {
    const g = w0 * Math.sqrt(z * z - 1);
    const r1 = -z * w0 + g;
    const r2 = -z * w0 - g;
    const c1 = r2 / (2 * g);
    const c2 = -1 - c1;
    pos = (t) => (t <= 0 ? 0 : 1 + c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t));
    vel = (t) => (t <= 0 ? 0 : c1 * r1 * Math.exp(r1 * t) + c2 * r2 * Math.exp(r2 * t));
  } else {
    const b = -w0;
    pos = (t) => (t <= 0 ? 0 : 1 + Math.exp(-w0 * t) * (-1 + b * t));
    vel = (t) => (t <= 0 ? 0 : Math.exp(-w0 * t) * (-w0 * (-1 + b * t) + b));
  }

  const dt = 1 / 240;
  let endT = 0.08;
  for (let t = dt; t <= 2.4; t += dt) {
    if (Math.abs(1 - pos(t)) > 0.001 || Math.abs(vel(t)) > 0.001) {
      endT = t;
    }
  }
  const sec = clamp(endT + dt, 0.08, 2.4);
  const samples = new Array<number>(n);
  samples[0] = 0;
  for (let i = 1; i < n - 1; i++) {
    samples[i] = Number(pos((i / (n - 1)) * sec).toFixed(4));
  }
  samples[n - 1] = 1;
  const easing = supportsLinear ? `linear(${samples.join(', ')})` : 'cubic-bezier(0.22, 1.22, 0.36, 1)';
  const res = { easing, durationMs: Math.round(sec * 1000) };
  springCache.set(key, res);
  return res;
}

function loadPrefs(): PrismPrefs {
  if (typeof window === 'undefined') return { ...DEFAULTS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<PrismPrefs>;
    const motion: MotionTier =
      parsed.motion === 'standard' || parsed.motion === 'subtle' || parsed.motion === 'off'
        ? parsed.motion
        : DEFAULTS.motion;
    const soundEnabled =
      typeof parsed.soundEnabled === 'boolean' ? parsed.soundEnabled : DEFAULTS.soundEnabled;
    const glassRefraction =
      typeof parsed.glassRefraction === 'boolean'
        ? parsed.glassRefraction
        : DEFAULTS.glassRefraction;
    return { motion, soundEnabled, glassRefraction };
  } catch {
    return { ...DEFAULTS };
  }
}

let currentPrefs: PrismPrefs = loadPrefs();
const listeners = new Set<(prefs: PrismPrefs) => void>();
let initialized = false;
let reducedMql: MediaQueryList | null = null;
let reducedTransMql: MediaQueryList | null = null;

export function isMotionReduced(): boolean {
  if (typeof window === 'undefined') return false;
  if (currentPrefs.motion === 'off') return true;
  return Boolean(reducedMql?.matches ?? window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

export function prefersReducedTransparency(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    reducedTransMql?.matches ??
      window.matchMedia?.('(prefers-reduced-transparency: reduce)').matches,
  );
}

export function isWindowBlurred(): boolean {
  if (typeof document === 'undefined') return false;
  return document.hidden || (document.hasFocus ? !document.hasFocus() : false);
}

export function getMotionTransition(
  preset: 'snappy' | 'bouncy' | 'gentle' | 'micro',
  motion: MotionTier,
  osReduced = false,
) {
  if (osReduced || motion === 'off') {
    return { duration: 0 };
  }
  if (motion === 'subtle') {
    return { duration: 0.15, ease: [0.22, 1, 0.36, 1] as [number, number, number, number] };
  }
  const spec = SPRING_PRESETS[preset];
  return {
    type: 'spring' as const,
    stiffness: spec.stiffness,
    damping: spec.damping,
    mass: spec.mass,
  };
}

function applyRootMotionState() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const osReducedTrans = Boolean(reducedTransMql?.matches);
  const effective = effectiveTier();
  root.dataset.prismMotion = effective;
  for (const kind of Object.keys(timings) as MotionKind[]) {
    root.style.setProperty(`--motion-${kind}`, `${motionDuration(kind, effective)}ms`);
  }
  root.style.setProperty('--ease-out', settleEasing);
  root.style.setProperty('--ease-in', `cubic-bezier(${leave})`);
  root.dataset.prismSound = currentPrefs.soundEnabled ? '1' : '0';
  if (osReducedTrans) {
    root.dataset.prismReducedTrans = '1';
  } else {
    delete root.dataset.prismReducedTrans;
  }
}

function emitPrefs() {
  applyRootMotionState();
  const snap = { ...currentPrefs };
  for (const fn of listeners) {
    try {
      fn(snap);
    } catch {
      // Isolate listener errors
    }
  }
}

export function getPrismPrefs(): PrismPrefs {
  return { ...currentPrefs };
}

export function setPrismPrefs(patch: Partial<PrismPrefs>): PrismPrefs {
  let changed = false;
  if (patch.motion && patch.motion !== currentPrefs.motion) {
    currentPrefs.motion = patch.motion;
    changed = true;
  }
  if (typeof patch.soundEnabled === 'boolean' && patch.soundEnabled !== currentPrefs.soundEnabled) {
    currentPrefs.soundEnabled = patch.soundEnabled;
    changed = true;
  }
  if (
    typeof patch.glassRefraction === 'boolean' &&
    patch.glassRefraction !== currentPrefs.glassRefraction
  ) {
    currentPrefs.glassRefraction = patch.glassRefraction;
    changed = true;
  }
  if (changed) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(currentPrefs));
    } catch {
      // Ignore storage quota issues
    }
    emitPrefs();
  }
  return { ...currentPrefs };
}

export function subscribePrismPrefs(fn: (prefs: PrismPrefs) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function initPrismMotion(): () => void {
  if (typeof window === 'undefined' || initialized) return () => {};
  initialized = true;
  reducedMql = window.matchMedia('(prefers-reduced-motion: reduce)');
  reducedTransMql = window.matchMedia('(prefers-reduced-transparency: reduce)');

  const updateBlur = () => {
    const root = document.documentElement;
    if (document.hidden || (document.hasFocus && !document.hasFocus())) {
      root.dataset.prismWinBlur = '1';
    } else {
      delete root.dataset.prismWinBlur;
    }
  };

  const onReducedChange = () => emitPrefs();
  const onBlur = () => {
    document.documentElement.dataset.prismWinBlur = '1';
  };
  const onFocus = () => updateBlur();

  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', updateBlur);
  reducedMql.addEventListener('change', onReducedChange);
  reducedTransMql.addEventListener('change', onReducedChange);

  applyRootMotionState();
  updateBlur();

  return () => {
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', updateBlur);
    reducedMql?.removeEventListener('change', onReducedChange);
    reducedTransMql?.removeEventListener('change', onReducedChange);
    initialized = false;
  };
}

export function usePrismPrefs(): [PrismPrefs, (patch: Partial<PrismPrefs>) => void] {
  const [prefs, setPrefs] = useState<PrismPrefs>(() => getPrismPrefs());
  useEffect(() => subscribePrismPrefs(setPrefs), []);
  return [prefs, setPrismPrefs];
}
