import type { StudyBox } from './types';

export type Region = StudyBox;
export type Glyph = [text: string, x: number, y: number, width: number, height: number];
export type Point = { x: number; y: number };

export function parseCitation(cite: string) {
  const value = cite.trim();
  const opening = '([（'.indexOf(value[0]);
  if (opening >= 0 && value.at(-1) !== ')]）'[opening]) return null;
  const text = opening < 0 ? value : value.slice(1, -1);
  const match = /^([^/\\\x00-\x1f]{1,512})\s[pP]\.(\d{1,9})$/u.exec(text);
  const filename = match?.[1].trim();
  const num = Number(match?.[2]);
  return filename && num ? { filename, num } : null;
}

function clamp(value: number, max = 1) {
  return Math.min(max, Math.max(0, value));
}

export function rectangle(a: Point, b: Point): Region {
  const x = clamp(Math.min(a.x, b.x)), y = clamp(Math.min(a.y, b.y));
  return { x, y, w: clamp(Math.max(a.x, b.x)) - x, h: clamp(Math.max(a.y, b.y)) - y };
}

export function nudge(box: Region, key: string, resize: boolean): Region {
  const dx = key === 'ArrowRight' ? .01 : key === 'ArrowLeft' ? -.01 : 0;
  const dy = key === 'ArrowDown' ? .01 : key === 'ArrowUp' ? -.01 : 0;
  const { x, y, w, h } = box;
  if (!resize) return { ...box, x: clamp(x + dx, 1 - w), y: clamp(y + dy, 1 - h) };
  return { x, y, w: clamp(Math.max(.01, w + dx), 1 - x), h: clamp(Math.max(.01, h + dy), 1 - y) };
}

export function regionText(glyphs: Glyph[], box: Region): string {
  const words: string[] = [];
  let last = -1;
  for (const [index, [text, x, y, w, h]] of glyphs.entries()) {
    const cx = x + w / 2, cy = y + h / 2;
    if (cx < box.x || cx > box.x + box.w || cy < box.y || cy > box.y + box.h) continue;
    if (last >= 0 && index !== last + 1 && !text.startsWith('\n')) words.push('\n');
    words.push(text);
    last = index;
  }
  return words.join('').trim();
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{Sm}]/gu, '');

// Return only actual contiguous text, tolerating PDF spacing and line wrapping.
// Short words in a paraphrase are too ambiguous to claim a location.
function matchRange(haystack: string, quote: string) {
  const query = fold(quote.slice(0, 320));
  if (!query) return;
  const at = haystack.indexOf(query);
  if (at >= 0) return { start: at, end: at + query.length - 1 };
  for (const size of [48, 24, 12, 6, 4]) {
    if (query.length <= size) continue;
    for (let i = query.length - size; i >= 0; i -= Math.max(1, size >> 2)) {
      const part = query.slice(i, i + size);
      if (size === 4 && !/\p{Script=Han}/u.test(part)) continue;
      const start = haystack.indexOf(part);
      if (start >= 0) return { start, end: start + size - 1 };
    }
  }
}

function selectedRange(text: string, quote: string, before: string) {
  const query = fold(quote);
  if (!query) return;
  const start = text.indexOf(query);
  if (start < 0) return;
  // Repeated symbols and short formulas are common. Prefer the longest
  // matching context to the left of the actual browser selection.
  if (text.indexOf(query, start + 1) >= 0) {
    const prefix = fold(before).slice(-80);
    for (let n = prefix.length; n >= 1; n--) {
      const index = text.indexOf(prefix.slice(-n) + query);
      if (index >= 0) return { start: index + n, end: index + n + query.length - 1 };
    }
  }
  return { start, end: start + query.length - 1 };
}

export function locateGlyphs(glyphs: Glyph[], quote: string, before?: string): Region | null {
  if (!glyphs.length || !quote) return null;
  const map: number[] = [];
  const text = glyphs.map(([character], index) => {
    const s = fold(character);
    for (let i = 0; i < s.length; i++) map.push(index);
    return s;
  }).join('');
  const range = before == null ? matchRange(text, quote) : selectedRange(text, quote, before);
  if (!range) return null;
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (let i = map[range.start]; i <= map[range.end]; i++) {
    const [, x, y, w, h] = glyphs[i];
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x + w);
    y1 = Math.max(y1, y + h);
  }
  return rectangle({ x: x0 - .006, y: y0 - .005 }, { x: x1 + .006, y: y1 + .005 });
}

export function locateText(text: string, quote: string) {
  if (!text || !quote) return;
  const direct = text.indexOf(quote);
  if (direct >= 0) return { start: direct, end: direct + quote.length };
  if (text.length > 100_000) return;
  const map: number[] = [];
  let normalized = '', offset = 0;
  for (const character of text) {
    const s = fold(character);
    for (let i = 0; i < s.length; i++) map.push(offset);
    normalized += s;
    offset += character.length;
  }
  const range = matchRange(normalized, quote);
  if (!range) return;
  const last = map[range.end];
  return { start: map[range.start], end: last + (text.codePointAt(last)! > 0xffff ? 2 : 1) };
}
