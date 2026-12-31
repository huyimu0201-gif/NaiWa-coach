import { describe, expect, it } from 'bun:test';
import { classroomTurns, livePacer, unsavedStream } from '../liveClass';
import type { TutorTurn, TutorResponse } from '../types';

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
    expect(pending.size).toBe(1);
    const [n, frame] = [...pending][0];
    pending.delete(n);
    frame(10);
    expect(text).toEqual(['一💡二三四五六七八九']);
    const burst = '讲解💡'.repeat(120000);
    pacer.push(burst);
    pacer.finish(() => finishes++);
    expect(text.at(-1)).toBe('一💡二三四五六七八九' + burst);
    expect(finishes).toBe(1);
    expect(pending.size).toBe(0);
    pacer.clear();
    pacer.push('断开');
    expect(pacer.text()).toBe('断开');
    pacer.clear();
    expect(pacer.text()).toBe('');
    expect(pending.size).toBe(0);
  });

  it('keeps partial text across errors, offline fallback and absent final envelopes without duplicating saved answers', () => {
    const partial = 'Consider the source (Lab p.3)';
    const saved = { turns: [{ role: 'assistant', content: partial + '…' }] } as TutorResponse;
    expect(unsavedStream(partial)).toBe(partial);
    expect(unsavedStream(partial, { provider: 'offline', turns: [] } as unknown as TutorResponse)).toBe(partial);
    expect(unsavedStream(partial, saved)).toBe('');
    expect(unsavedStream(partial, { raw_output: partial } as TutorResponse)).toBe('');
  });

  it('shows the first answer with its status even if the next animation frame is late', () => {
    const log: string[] = [];
    const frames = new Map<number, FrameRequestCallback>();
    const pacer = livePacer(text => log.push(text), false,
      cb => { frames.set(1, cb); return 1; }, id => frames.delete(id));
    pacer.push(' ');
    pacer.push('开头', false, true);
    expect(log).toEqual([' 开头']);
    expect(frames.size).toBe(0);
    pacer.push('后续');
    pacer.push('文字');
    expect(frames.size).toBe(1);
    pacer.finish(() => log.push('done'));
    expect(log).toEqual([' 开头', ' 开头后续文字', 'done']);
  });

  it('respects reduced motion without scheduling a single frame', () => {
    const log: string[] = [];
    const pacer = livePacer(s => log.push(s), true, () => { throw new Error('unexpected animation'); }, () => {});
    pacer.push('a'); pacer.push('b'); pacer.finish(() => log.push('done'));
    expect(log).toEqual(['a', 'ab', 'done']);
  });
});
