import { afterEach, describe, expect, it } from 'bun:test';
import { ApiError, apiPost, clearStudyCache, prefetchView, setExamLockedHandler } from '../api';
import { createStore } from '../workspaceStore';
import { resolveTutorCompletionOutcome } from '../v5Helpers';
import type { TutorResponse } from '../types';

const network = globalThis.fetch;
const now = Date.now;
afterEach(() => {
  globalThis.fetch = network;
  Date.now = now;
  setExamLockedHandler(null);
  clearStudyCache();
});

function fakeServer() {
  const events: string[] = [];
  const state = { locked: false };
  globalThis.fetch = (async (_url, init) => {
    const { action, course } = JSON.parse(String(init?.body));
    events.push(action);
    if (action === 'exam_lock') {
      return Response.json({ locked: state.locked, exam: state.locked ? { exam_id: 7 } : null });
    }
    return Response.json({ course, serial: events.length });
  }) as typeof fetch;
  return { events, state };
}

describe('workspace subscriptions', () => {
  it('notifies just the changed channel and removes listeners', () => {
    const clock = createStore(90);
    const drawer = createStore(false);
    const calls: number[] = [];
    const stop = clock.subscribe(() => calls.push(clock.get()));
    drawer.subscribe(() => calls.push(-1));
    clock.set(v => v - 1);
    clock.set(89);
    stop();
    clock.set(88);
    expect(calls).toEqual([89]);
  });
  it('never upgrades a contradictory zero-score replay', () => {
    const result = resolveTutorCompletionOutcome({
      flow: 'problem_first', session: { status: 'completed' },
      passed: true, grading: { passed: true, score: 0 },
    } as TutorResponse);
    expect(result.status).toBe('failed');
  });
});

describe('bounded navigation cache', () => {
  it('merges a hover with the next read and keeps all writes out of cache', async () => {
    const { events } = fakeServer();
    prefetchView('A', 'tutor');
    prefetchView('A', 'lesson_start');
    const data = await apiPost('tree', { course: 'A' });
    expect(data).toEqual({ course: 'A', serial: 1 });
    await apiPost('tree', { course: 'B' });
    await apiPost('lesson_start', { course: 'A', id: 1 });
    await apiPost('lesson_start', { course: 'A', id: 1 });
    await apiPost('tree', { course: 'A' });
    expect(events).toEqual(['tree', 'tree', 'lesson_start', 'lesson_start', 'tree']);
  });
  it('shares a pending hover with mounted views and detaches only the aborted reader', async () => {
    const { events } = fakeServer();
    prefetchView('A', 'dashboard');
    const first = new AbortController();
    const second = new AbortController();
    const cancelled = apiPost('outline', { course: 'A' }, undefined, first.signal);
    const current = apiPost('outline', { course: 'A' }, undefined, second.signal);
    first.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(await current).toEqual({ course: 'A', serial: 1 });
    expect(events).toEqual(['outline']);
    // A completed hover must not bypass a server permission check.
    await apiPost('outline', { course: 'A' }, undefined, second.signal);
    expect(events).toEqual(['outline', 'outline']);
  });
  it('shares only the matching drill filter and never replays an invalidated flight', async () => {
    const { events } = fakeServer();
    const signal = new AbortController().signal;
    prefetchView('A', 'practice', { cram_24h_mode: true });
    const read = (mode: boolean) => apiPost('review_queue', {
      course: 'A', limit: 100, cram_24h_mode: mode,
    }, undefined, signal);
    const pending = read(true);
    const regular = read(false);
    expect(events).toEqual(['review_queue', 'mistake_radar', 'review_queue']);
    clearStudyCache('A');
    const results = await Promise.all([pending, regular]);
    expect(results).toEqual([{ course: 'A', serial: 4 }, { course: 'A', serial: 5 }]);
  });
  it('checks current exam permission even on a fresh cache hit', async () => {
    const { events, state } = fakeServer();
    const locks: string[] = [];
    setExamLockedHandler(course => locks.push(course));
    const first = await apiPost('graph', { course: 'A' });
    expect(await apiPost('graph', { course: 'A' })).toBe(first);
    state.locked = true;
    await expect(apiPost('graph', { course: 'A' })).rejects.toBeInstanceOf(ApiError);
    expect(locks).toEqual(['A']);
    state.locked = false;
    expect(await apiPost('graph', { course: 'A' })).not.toBe(first);
    expect(events).toEqual(['graph', 'exam_lock', 'exam_lock', 'graph']);
  });
  it('revalidates stale data and supplies the refreshed version to the view', async () => {
    const { events } = fakeServer();
    const first = await apiPost('tree', { course: 'A' });
    Date.now = () => now() + 3000;
    let publish!: (value: unknown) => void;
    const update = new Promise(resolve => { publish = resolve; });
    expect(await apiPost('tree', { course: 'A' }, publish)).toBe(first);
    expect(await update).toEqual({ course: 'A', serial: 3 });
    expect(events).toEqual(['tree', 'exam_lock', 'tree']);
  });
});
