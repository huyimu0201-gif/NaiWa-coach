import type { StudyBox } from '@/lib/types';

export type Mask = StudyBox & { label: string };
export type Point = { x: number; y: number };

export const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));

export function position(event: { clientX: number; clientY: number }, rect: DOMRect) {
  return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
}

export function selection(a: Point, b: Point): StudyBox {
  return {
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y),
  };
}

export function intersects(a: StudyBox, b: StudyBox) {
  return a.x < b.x + b.w - 1e-7 && b.x < a.x + a.w - 1e-7
    && a.y < b.y + b.h - 1e-7 && b.y < a.y + a.h - 1e-7;
}

export function moveBox(box: Mask, dx: number, dy: number, resize: boolean) {
  return resize
    ? { ...box, w: clamp(box.w + dx, .01, 1 - box.x), h: clamp(box.h + dy, .01, 1 - box.y) }
    : { ...box, x: clamp(box.x + dx, 0, 1 - box.w), y: clamp(box.y + dy, 0, 1 - box.h) };
}

// Bound the backing canvas for tall scans and extreme image ratios. The
// frame shrinks to the same width, so pointer fractions still cover the image.
export function rasterSize(available: number, image: { naturalWidth: number; naturalHeight: number }) {
  const ratio = image.naturalHeight / image.naturalWidth;
  const cap = clamp(Math.floor(1200 / ratio), 1, 1024);
  const width = Math.min(available, cap);
  return { width, height: clamp(Math.round(width * ratio), 1, 1200), cap };
}

export function isCovered(mode: 'one' | 'all' | 'excerpt', id: number, target: number, revealed: boolean) {
  return id === target ? !revealed : mode === 'all';
}

export type Timeline<T> = { entries: T[]; index: number };
export const start = <T>(entry: T): Timeline<T> => ({ entries: [entry], index: 0 });
export function append<T>(history: Timeline<T>, value: T, limit = 60): Timeline<T> {
  const entries = history.entries.slice(Math.max(0, history.index - limit + 2), history.index + 1);
  return { entries: [...entries, value], index: entries.length };
}
export function step<T>(history: Timeline<T>, delta: number): Timeline<T> {
  return { ...history, index: clamp(history.index + delta, 0, history.entries.length - 1) };
}
