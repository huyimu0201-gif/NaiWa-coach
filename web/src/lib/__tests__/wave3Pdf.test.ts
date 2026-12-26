import { expect, test } from 'bun:test';
import {
  locateGlyphs, locateText, nudge, parseCitation, rectangle, regionText, type Glyph,
} from '../sourceGeometry';

const glyphs: Glyph[] = [
  ['力', .1, .2, .04, .05], ['矩', .15, .2, .04, .05], [' M', .23, .2, .04, .05],
  ['=', .35, .2, .04, .05], ['F', .45, .2, .04, .05], ['d', .5, .2, .04, .05],
  ['\nF', .1, .4, .04, .05], [' =', .15, .4, .04, .05], [' 1', .2, .4, .04, .05],
];

test('citations accept bracket styles, spaces and nested parentheses without treating paths as names', () => {
  for (const cite of ['[Lecture (B).pdf p.12]', '(Lecture (B).pdf p.12)', '（Lecture (B).pdf P.12）', 'Lecture (B).pdf p.12']) {
    expect(parseCitation(cite)).toEqual({ filename: 'Lecture (B).pdf', num: 12 });
  }
  for (const cite of ['(A p.1]', '[A p.0]', '/temp/A p.1', 'x\\a p.2', 'A p.1.2', 'p.2', 'A p.-1', 'A\nB p.3']) {
    expect(parseCitation(cite)).toBeNull();
  }
});

test('selection is independent of drag direction and is bounded after keyboard adjustment', () => {
  const a = { x: 1.12, y: .7 }, b = { x: -.1, y: .5 };
  expect(rectangle(a, b)).toEqual(rectangle(b, a));
  expect(rectangle(a, b).w).toBe(1);
  let region = rectangle(a, b);
  for (let i = 0; i < 100; i++) {
    region = nudge(region, 'ArrowLeft', true);
    region = nudge(region, 'ArrowDown', false);
    region = nudge(region, 'ArrowRight', false);
    region = nudge(region, 'ArrowDown', true);
    expect(region.x + region.w).toBeLessThanOrEqual(1);
    expect(region.y + region.h).toBeLessThanOrEqual(1);
    expect(region.w).toBeGreaterThanOrEqual(.01);
  }
});

test('normalized character boxes support exact, spaced, Unicode and multi-line selection', () => {
  const focus = locateGlyphs(glyphs, '力矩 Ｍ ＝ Fｄ');
  expect(focus).toBeTruthy();
  expect(regionText(glyphs, focus!)).toBe('力矩 M=Fd');
  expect(regionText(glyphs, { x: 0, y: 0, w: .21, h: 1 })).toBe('力矩\nF =');
  expect(regionText(glyphs, { x: .9, y: 0, w: .1, h: 1 })).toBe('');
  expect(locateGlyphs(glyphs, 'unrelated')).toBeNull();
  expect(locateGlyphs([], '力矩')).toBeNull();
});

test('native text selection anchors repeated symbols to their actual occurrence and refuses partial matches', () => {
  const second = locateGlyphs(glyphs, 'F', '力矩 M=Fd\n');
  expect(second!.y).toBeGreaterThan(.35);
  expect(locateGlyphs(glyphs, '力矩 M=Fd 另一段', '')).toBeNull();
  const long: Glyph[] = Array.from({ length: 500 }, (_, i) => ['a', i / 500, .15, .002, .05]);
  expect(locateGlyphs(long, 'a'.repeat(500), '')!.w).toBe(1);
});

test('the transcript preserves original offsets across punctuation and Unicode code units', () => {
  const text = '引文 · 🌓：力 矩\nＭ = Fd （同页）';
  const hit = locateText(text, '力矩M=Fd');
  expect(hit).toBeDefined();
  expect(text.slice(hit!.start, hit!.end)).toBe('力 矩\nＭ = Fd');
  expect(locateText(text, 'unrelated')).toBeUndefined();
  expect(locateText('The voltage divider', 'Output voltage is subject to a load')).toBeDefined();
  expect(locateText('a'.repeat(110_000) + 'tail', 'tail')).toEqual({ start: 110_000, end: 110_004 });
});
