import { describe, expect, it } from 'bun:test';
import { drawingKey, fingerprint } from '../drawingStore';
import { append, intersects, isCovered, moveBox, position, rasterSize, selection, start, step } from '../../components/canvas/geometry';
import { buildDeck } from '../../components/PocketCards';
import { pocketEvidence } from '../recallAnswer';

describe('local study surfaces', () => {
  it('separates scopes, stable item ids, tools and content revisions', async () => {
    const v1 = await fingerprint('question:a');
    const v2 = await fingerprint(new Blob(['question:b']));
    expect(v1).toHaveLength(64);
    expect(await fingerprint(new Blob(['question:a']))).toEqual(v1);
    const key = drawingKey('a', 'q:7:paper', v1);
    expect(key).not.toEqual(drawingKey('b', 'q:7:paper', v1));
    expect(key).not.toEqual(drawingKey('a', 'q:7:trace', v1));
    expect(key).not.toEqual(drawingKey('a', 'q:8:paper', v1));
    expect(key).not.toEqual(drawingKey('a', 'q:7:paper', v2));
    for (const i of [0, 1, 2]) {
      const parts = key.slice();
      parts[i] = '';
      expect(() => drawingKey(parts[0], parts[1], parts[2])).toThrow();
    }
  });

  it('keeps history bounded and drops only the redo branch on a new edit', () => {
    const old = append(append(start('A'), 'B'), 'C');
    const undone = step(old, -1);
    const branch = append(undone, 'D');
    expect(branch.entries).toEqual(['A', 'B', 'D']);
    expect(old.entries).toEqual(['A', 'B', 'C']);
    expect(step(branch, 500).index).toBe(2);
    expect(step(branch, -500).index).toBe(0);
    const capped = append(branch, 'E', 3);
    expect(capped.entries).toEqual(['B', 'D', 'E']);
    expect(capped.index).toBe(2);
  });

  it('maps pointer positions into the same image after resize, including reverse drags', () => {
    const p = (x: number, y: number, w = 80) => position(
      { clientX: x, clientY: y }, { left: 10, top: 20, width: w, height: w / 2 } as DOMRect,
    );
    expect(p(50, 30)).toEqual(p(90, 40, 160));
    expect(p(-10, 180)).toEqual({ x: 0, y: 1 });
    const box = { ...selection(p(70, 50), p(30, 30)), label: 'x' };
    expect(box).toEqual({ x: .25, y: .25, w: .5, h: .5, label: 'x' });
    expect(moveBox(box, -1, 3, false)).toEqual({ ...box, x: 0, y: .5 });
    expect(moveBox(box, 4, -3, true)).toEqual({ ...box, w: .75, h: .01 });
    expect(intersects(box, { ...box, x: .75 })).toBe(false);
    expect(intersects(box, { ...box, x: .749 })).toBe(true);
  });

  it('bounds canvas dimensions for tall scans and wide strips', () => {
    expect(rasterSize(680, { naturalWidth: 320, naturalHeight: 6000 })).toEqual({ width: 64, height: 1200, cap: 64 });
    expect(rasterSize(680, { naturalWidth: 8192, naturalHeight: 1 }).height).toBe(1);
    expect(rasterSize(450, { naturalWidth: 800, naturalHeight: 400 }).height).toBe(225);
  });

  it('reveals only the target when all siblings are masked', () => {
    for (const mode of ['all', 'one'] as const) {
      for (let i = 0; i < 24; ++i) {
        expect(isCovered(mode, i, 9, false)).toBe(i === 9 || mode === 'all');
        expect(isCovered(mode, i, 9, true)).toBe(i !== 9 && mode === 'all');
      }
    }
  });

  it('does not project faces or labels into a rating or plain cloze', () => {
    const mine = { card_id: 12, card_version: 'rev', front: 'R', back: 'answer',
      target: 'U=IR', faces: ['hidden', 'check'] };
    const pack = { study_cards: [mine], clozes: [], t0_questions: [] };
    const [card] = buildDeck(pack, 'study', 'zh');
    expect(card.key).toBe('study:12:rev');
    expect(card.target).toEqual({ kind: 'review', card_id: 12, card_version: 'rev' });
    expect(buildDeck(pack, 'cloze', 'zh')).toEqual([]);
    expect(pocketEvidence(card.check, 'U = I × R')).toEqual({ score: 1, peeked: false });
    expect(pocketEvidence(card.check, 'u=ir')).toEqual({ score: 0, peeked: false });
    expect(pocketEvidence(undefined, '')).toEqual({ score: 0, peeked: true });
    expect(pocketEvidence(undefined, 'answer').score).toBeUndefined();
  });
});
