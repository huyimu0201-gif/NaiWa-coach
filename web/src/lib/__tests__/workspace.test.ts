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
  for (const source of ['dashboard', 'exam_lock', 'overview', 'home_summary']) {
    it(`rejects an older 304 after ${source} reports a closed exam`, async () => {
      const signal = new AbortController().signal;
      const tree = (course: string) => apiPost('tree', { course }, undefined, signal);
      const summary = source === 'overview' ? 'home_summary' : 'overview';
      const check = () => apiPost(source, ['dashboard', 'exam_lock'].includes(source) ? { course: 'A' } : {});
      const oldTree = Promise.withResolvers<Response>();
      const oldSummary = Promise.withResolvers<Response>();
      let locked = false;
      globalThis.fetch = (async (_, init) => {
        const { action, course } = JSON.parse(String(init?.body));
        const tag = new Headers(init?.headers).get('If-None-Match');
        if (action === 'tree' && course === 'A' && tag) return oldTree.promise;
        if (action === summary && tag) return oldSummary.promise;
        if (action === 'tree' && course === 'A' && locked) {
          return Response.json({ error: 'exam_locked', exam: { exam_id: 2 } }, { status: 423 });
        }
        const current = JSON.stringify(course === 'B' ? 'unchanged' : locked ? 'closed' : 'open');
        if (tag === current) return new Response(null, { status: 304 });
        const data = action === 'tree' ? { chapters: [] }
          : course ? { locked } : { courses: [{ course: 'A', locked }] };
        return Response.json(data, { headers: { ETag: current } });
      }) as typeof fetch;
      await tree('A');
      const other = await tree('B');
      await apiPost(summary);
      const pendingTree = tree('A');
      const pendingSummary = apiPost(summary);
      locked = true;
      const observed = await check();
      expect(await check()).toBe(observed);
      expect(await tree('B')).toBe(other);
      oldSummary.resolve(new Response(null, { status: 304 }));
      expect(await pendingSummary).toEqual({ courses: [{ course: 'A', locked: true }] });
      oldTree.resolve(new Response(null, { status: 304 }));
      await expect(pendingTree).rejects.toMatchObject({ status: 423 });
      locked = false;
      await check();
      expect(await tree('A')).toEqual({ chapters: [] });
    });
  }
  for (const status of [200, 304]) {
    it(`discards a late ${status} for a replaced course with the same name`, async () => {
      const delayed = Promise.withResolvers<Response>();
      const params = { course: 'A' };
      const graph = () => apiPost('graph', params, undefined, new AbortController().signal);
      let reads = 0;
      globalThis.fetch = (async (_, init) => {
        const { action } = JSON.parse(String(init?.body));
        if (action === 'exam_lock') return Response.json({ locked: false, scope_id: 'new' });
        if (++reads === 2) return delayed.promise;
        return Response.json({ scope_id: reads === 1 ? 'old' : 'new' }, { headers: { ETag: '"graph"' } });
      }) as typeof fetch;
      expect(await graph()).toEqual({ scope_id: 'old' });
      const pending = graph();
      await apiPost('exam_lock', params);
      delayed.resolve(status === 304 ? new Response(null, { status }) : Response.json({ scope_id: 'old' }));
      expect(await pending).toEqual({ scope_id: 'new' });
      expect(reads).toBe(3);
    });
  }
  it('rechecks a first read and drops a late refresh when the course locks', async () => {
    const late = Promise.withResolvers<void>();
    const refreshing = Promise.withResolvers<void>();
    const refreshed: unknown[] = [];
    let calls = 0;
    let locked = false;
    globalThis.fetch = (async (_, init) => {
      const { action } = JSON.parse(String(init?.body));
      if (action === 'exam_lock' || action === 'dashboard') return Response.json({ locked });
      if (locked) return Response.json({ error: 'exam_locked', exam: { exam_id: 2 } }, { status: 423 });
      if (++calls > 1) {
        if (action === 'tree') refreshing.resolve();
        await late.promise;
      }
      return Response.json({ course: 'A', action });
    }) as typeof fetch;
    const first = await apiPost('tree', { course: 'A' });
    Date.now = () => now() + 3000;
    const cold = apiPost('outline', { course: 'A' });
    expect(await apiPost('tree', { course: 'A' }, value => refreshed.push(value))).toBe(first);
    await refreshing.promise;
    locked = true;
    await apiPost('dashboard', { course: 'A' });
    late.resolve();
    await expect(cold).rejects.toMatchObject({ status: 423 });
    await Bun.sleep(0);
    expect(refreshed).toEqual([]);
  });
  it('preserves concurrent lock checks until the reported status actually changes', async () => {
    const delayed = Promise.withResolvers<Response>();
    const check = () => apiPost('exam_lock', { course: 'A' });
    const dashboard = () => apiPost('dashboard', { course: 'A' });
    let locked = true;
    let calls = 0;
    globalThis.fetch = (async (_, init) => {
      const { action } = JSON.parse(String(init?.body));
      if (action === 'dashboard') return Response.json({ locked });
      calls++;
      if (calls === 3) return delayed.promise;
      const tag = JSON.stringify(locked ? 'closed' : 'open');
      if (new Headers(init?.headers).get('If-None-Match') === tag) return new Response(null, { status: 304 });
      return Response.json({ locked }, { headers: { ETag: tag } });
    }) as typeof fetch;
    const [original] = await Promise.all([check(), dashboard(), dashboard()]);
    expect(await check()).toBe(original);
    const pending = check();
    locked = false;
    await dashboard();
    delayed.resolve(new Response(null, { status: 304 }));
    expect(await pending).toEqual({ locked: false });
    expect(calls).toBe(4);
  });
  it('does not publish an older 200 or keep retrying if a 423 overtakes each read', async () => {
    let reads = 0;
    globalThis.fetch = (async (_, init) => {
      const { action, course } = JSON.parse(String(init?.body));
      if (action === 'outline') return Response.json({ error: 'exam_locked', exam: { exam_id: 2 } }, { status: 423 });
      if (++reads > 2) throw Error('Repeated revalidation');
      await expect(apiPost('outline', { course })).rejects.toMatchObject({ status: 423 });
      return Response.json({ files: [] });
    }) as typeof fetch;
    await expect(apiPost('file_tiers', { course: 'A' })).rejects.toMatchObject({ name: 'AbortError' });
    expect(reads).toBe(2);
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
