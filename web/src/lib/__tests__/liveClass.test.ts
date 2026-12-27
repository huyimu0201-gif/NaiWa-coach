import { describe, expect, it } from 'bun:test';
import { classroomTurns, livePacer } from '../liveClass';
import type { TutorTurn } from '../types';

describe('Live classroom', () => {
  it('moves the local handout into history and keeps only the current visit on make-up', () => {
    const turn = (step: number, phase: string) => ({ step, meta: { phase } }) as TutorTurn;
    const first = [turn(1, 'handout'), turn(1, 'teach'), turn(1, 'hint')];
    expect(classroomTurns(first, 1).current).toEqual(first.slice(1));
    const revisited = [...first, turn(2, 'teach'), turn(1, 'teach')];
    expect(classroomTurns(revisited, 1).current).toEqual(revisited.slice(-1));
    expect(classroomTurns(revisited, 1).previous).toHaveLength(4);
    expect(first).toHaveLength(3);
  });

  it('coalesces terminal bursts, preserves Unicode, settles once, and leaves no idle frames', () => {
    const pending = new Map<number, FrameRequestCallback>();
    const text: string[] = [];
    let id = 0;
    let finishes = 0;
    const pacer = livePacer(s => text.push(s), false, cb => { pending.set(++id, cb); return id; }, n => pending.delete(n));
    expect(pending.size).toBe(0);
    pacer.push('一💡二');
    pacer.push('三四五六七八九');
    pacer.finish(() => finishes++);
    expect(pending.size).toBe(1);
    for (let i = 0; i < 40 && pending.size; i++) {
      const [n, frame] = [...pending][0];
      pending.delete(n);
      frame(40 * i);
    }
    expect(text[0]).toBe('一💡');
    expect(text.at(-1)).toBe('一💡二三四五六七八九');
    expect(finishes).toBe(1);
    expect(pending.size).toBe(0);
    pacer.push('断开');
    pacer.clear();
    expect(pending.size).toBe(0);
  });

  it('respects reduced motion without scheduling a single frame', () => {
    const log: string[] = [];
    const pacer = livePacer(s => log.push(s), true, () => { throw new Error('unexpected animation'); }, () => {});
    pacer.push('a'); pacer.push('b'); pacer.finish(() => log.push('done'));
    expect(log).toEqual(['a', 'ab', 'done']);
  });
});
