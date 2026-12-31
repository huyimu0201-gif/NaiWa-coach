import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ApiError, attachJobStream, clearStudyCache, importCoursePackage,
  setExamLockedHandler, startModelJob, studyApi,
} from '../api';
import { createStudyStore, WorkspaceProvider, useWorkspace } from '../workspaceStore';
import { useJobController } from '../useJobController';
import { jobPhase, ownedLensJob, progressLabel } from '../jobLifecycle';
import { livePacer } from '../liveClass';
import { TEACHER_CONNECTION_CHANGED } from '../teacherSetup';

const nativeFetch = globalThis.fetch;
const nativeSource = globalThis.EventSource;
let stream: FakeStream;
class FakeStream extends EventTarget {
  closes = 0;
  constructor(readonly url: string) { super(); stream = this; }
  close() { this.closes++; }
  emit(type: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
}

beforeEach(() => { globalThis.EventSource = FakeStream as unknown as typeof EventSource; });
afterEach(() => {
  globalThis.EventSource = nativeSource;
  globalThis.fetch = nativeFetch;
  setExamLockedHandler(null);
  clearStudyCache();
});

describe('Jobs named SSE', () => {
  it('keeps a committing follow-up attached without holding an SSE slot during the prior reply', async () => {
    const before = stream;
    const turn = Promise.withResolvers<void>();
    const calls: string[] = [];
    const received: string[] = [];
    globalThis.fetch = (async (_, init) => {
      const { action } = JSON.parse(String(init?.body));
      calls.push(action);
      return Response.json(action === 'start' ? { job: 'next' } : { state: 'committing' });
    }) as typeof fetch;
    let pending!: import('../api').JobHandle;
    const start = startModelJob('tutor_live', { after_operation_id: 'previous' }, {
      onDelta: text => received.push(text), onDone: () => received.push('done'),
    }, { waitForStream: turn.promise, onPending: h => { pending = h; } });
    await expect(pending.cancel()).rejects.toThrow();
    expect(stream).toBe(before);
    turn.resolve();
    await start;
    expect(stream.url).toBe('/events/next?format=sse&cursor=0');
    stream.emit('delta', { delta: 'second', cursor: 1 });
    stream.emit('done', { state: 'completed', result: {} });
    expect(received).toEqual(['second', 'done']);
    expect(calls).toEqual(['start', 'cancel']);
  });

  it('refreshes saved connection evidence once per terminal tutor turn only', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const target = new EventTarget();
    let changes = 0;
    target.addEventListener(TEACHER_CONNECTION_CHANGED, () => { changes++; });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: target });
    try {
      for (const task of ['test_teacher', 'tutor_live', 'tutor_live']) {
        await startModelJob(task, {}, {}, { existingJob: 'stream' });
        stream.emit('message', { state: 'running' });
        stream.emit('done', { state: changes ? 'failed' : 'done', result: {} });
        stream.emit('done', { state: 'done', result: {} });
        if (task === 'test_teacher') expect(changes).toBe(0);
      }
      expect(changes).toBe(2);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });
  it('coalesces index progress per paint without delaying pause, commit or completion', async () => {
    const raf = globalThis.requestAnimationFrame;
    const cancel = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let id = 0;
    globalThis.requestAnimationFrame = cb => { frames.set(++id, cb); return id; };
    globalThis.cancelAnimationFrame = handle => { frames.delete(handle); };
    globalThis.fetch = (async () => Response.json({ job: 'stress' })) as typeof fetch;
    let controller!: ReturnType<typeof useJobController>;
    let jobs!: ReturnType<typeof useWorkspace>['jobs'];
    function Probe() {
      controller = useJobController('zh');
      jobs = useWorkspace().jobs;
      return null;
    }
    try {
      renderToStaticMarkup(createElement(WorkspaceProvider, { children: createElement(Probe) }));
      const accepted = new Promise<void>(resolve => jobs.subscribe(() => { if (jobs.get().stress) resolve(); }));
      const done = controller.runIndexJob('index', { course: 'A' }, 'AI');
      await accepted;
      let paints = 0;
      jobs.subscribe(() => paints++);
      for (let current = 1; current <= 1600; current++) {
        stream.emit('status', { state: 'running', progress: { current, total: 1600, stage: 'reduce', file: '' } });
      }
      for (const frame of frames.values()) frame(16);
      frames.clear();
      expect(paints).toBe(1);
      expect(jobs.get().stress.progress?.current).toBe(1600);
      stream.emit('status', { state: 'running', progress: { current: 0, total: 1, stage: 'publish', file: '' } });
      stream.emit('status', { state: 'running', paused: true });
      expect(jobs.get().stress.phase).toBe('paused');
      expect(jobs.get().stress.progress?.stage).toBe('publish');
      stream.emit('status', { state: 'committing' });
      expect(jobs.get().stress.phase).toBe('committing');
      stream.emit('done', { state: 'completed', result: { index: { published: false } } });
      expect((await done)?.index?.published).toBe(false);
      expect(frames.size).toBe(0);
      expect(jobs.get()).toEqual({});
    } finally {
      controller?.resetJobs();
      globalThis.requestAnimationFrame = raf;
      globalThis.cancelAnimationFrame = cancel;
    }
  });

  it('rediscovers the same compilation without a new POST and accepts its paused frame', async () => {
    globalThis.fetch = (async () => { throw new Error('unexpected start'); }) as typeof fetch;
    const progress: number[] = [];
    const handle = await startModelJob('index', { course: 'Orbit' }, {
      onPaused: p => progress.push(p!.current),
    }, { existingJob: 'in-progress', isIndexJob: true });
    expect(handle.jobId).toBe('in-progress');
    stream.emit('status', { state: 'paused', progress: { current: 7, total: 16 } });
    expect(progress).toEqual([7]);
    handle.close();
  });
  it('forwards evidence, pauses and deltas, then replaces the draft exactly once', () => {
    const events: unknown[] = [];
    attachJobStream('x/y', {
      onStatus: f => events.push(f.stage, f.evidence_hops?.[0].tier),
      onProgress: f => events.push(f.current),
      onPaused: () => events.push('paused'),
      onDelta: d => events.push(d),
      onDone: result => events.push(result),
    });
    expect(stream.url).toBe('/events/x%2Fy?format=sse&cursor=0');
    stream.emit('status', {
      state: 'paused', stage: 'evidence', evidence_hops: [{ tier: 'T0' }], progress: { current: 3 },
    });
    stream.emit('delta', { delta: '半句' });
    stream.emit('done', { state: 'done', result: { text: '全文' } });
    stream.emit('delta', { delta: 'late' });
    stream.dispatchEvent(new Event('error'));
    expect(events).toEqual(['evidence', 'T0', 3, 'paused', '半句', { text: '全文' }]);
    expect(stream.closes).toBe(1);
  });

  it('distinguishes named errors and cancelled terminal frames from disconnects', () => {
    const events: unknown[] = [];
    const callbacks = {
      onError: (err: Error, result: unknown) => events.push(err.message, result),
      onCancelled: () => events.push('cancelled'),
      onDone: () => events.push('done'),
    };
    attachJobStream('a', callbacks);
    stream.emit('error', { state: 'done', error: 'conflict', result: { keep_draft: true } });
    attachJobStream('b', callbacks);
    stream.emit('error', { state: 'cancelled', error: 'Cancelled' });
    expect(events).toEqual(['conflict', { keep_draft: true }, 'cancelled']);
  });

  it('polls the same job through a non-terminal snapshot without replaying deltas', async () => {
    const calls: unknown[] = [];
    globalThis.fetch = (async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json(calls.length === 1 ? { state: 'running' } : { state: 'done', result: 7 });
    }) as typeof fetch;
    const done = new Promise<number>((resolve, reject) => {
      attachJobStream<number>('a', { onDone: resolve, onError: reject });
      stream.dispatchEvent(new Event('error'));
      stream.dispatchEvent(new Event('error'));
    });
    expect(await done).toBe(7);
    expect(calls).toEqual(Array(2).fill({ action: 'poll', job: 'a', cursor: 0 }));
    expect(stream.closes).toBe(1);
  });

  it('detaches an in-flight poll without cancelling the server job', async () => {
    const controller = new AbortController();
    let signal: AbortSignal | null | undefined;
    const calls: string[] = [];
    globalThis.fetch = (async (_url, init) => {
      const { action } = JSON.parse(String(init?.body));
      calls.push(action);
      if (action === 'cancel') return Response.json({ state: 'cancelled' });
      signal = init?.signal;
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal?.reason)));
    }) as typeof fetch;
    attachJobStream('x', {
      onCancelled: () => calls.push('cancelled'),
      onError: () => calls.push('error'),
    }, { signal: controller.signal });
    stream.dispatchEvent(new Event('error'));
    controller.abort();
    expect(signal?.aborted).toBe(true);
    expect(calls).toEqual(['poll']);
  });

  it('detaches during pending start and never retries or cancels it', async () => {
    const controller = new AbortController();
    const calls: unknown[] = [];
    globalThis.fetch = (async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      controller.abort();
      return Response.json({ job: 'pending' });
    }) as typeof fetch;
    await startModelJob('explain', {}, {}, { signal: controller.signal });
    await expect(startModelJob('explain', {}, {}, { signal: controller.signal })).rejects.toThrow();
    expect(calls).toEqual([
      { action: 'start', operation_id: expect.stringMatching(/^[a-f0-9]{32}$/), task: 'explain', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    ]);
  });

  it('reports invalid frames and retains data-only compatibility', () => {
    const events: string[] = [];
    attachJobStream('x', { onDelta: d => events.push(d), onError: () => events.push('error') });
    stream.emit('message', { delta: 'ok' });
    stream.dispatchEvent(new MessageEvent('message', { data: '{' }));
    expect(events).toEqual(['ok', 'error']);
    expect(stream.closes).toBe(1);
  });

  it('resumes tutor_live by cursor after SSE loss and never repeats the last fragment', async () => {
    const calls: unknown[] = [];
    const paint: string[] = [];
    const pacer = livePacer(s => paint.push(s), true, () => 0, () => {});
    globalThis.fetch = (async (_, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({ state: 'completed', delta: '甲乙丙', cursor: 3, snapshot: true, result: '甲乙丙' });
    }) as typeof fetch;
    const result = new Promise<string>((resolve, reject) => {
      attachJobStream<string>('live', { onDelta: pacer.push, onDone: resolve, onError: reject });
      stream.emit('delta', { delta: '甲', cursor: 1 });
      stream.emit('delta', { delta: '乙', cursor: 2 });
      stream.emit('delta', { delta: '乙', cursor: 2 });
      stream.dispatchEvent(new Event('error'));
      stream.emit('done', { state: 'completed', result: 'late' });
    });
    expect(await result).toBe('甲乙丙');
    expect(paint).toEqual(['甲', '甲乙', '甲乙丙']);
    expect(calls).toEqual([{ action: 'poll', job: 'live', cursor: 2 }]);
  });

  it('withdraws by operation_id before the start receipt without claiming immediate cancellation', async () => {
    let release!: (v: Response) => void;
    const events: string[] = [];
    const calls: any[] = [];
    globalThis.fetch = (async (_, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (body.action === 'start') return new Promise<Response>(resolve => { release = resolve; });
      return Response.json({ state: 'cancel_requested' });
    }) as typeof fetch;
    let pending!: import('../api').JobHandle;
    const start = startModelJob('index', { course: 'Orbit' }, {
      onStatus: frame => events.push(frame.state), onCancelled: () => events.push('cancelled'),
    }, { onPending: h => { pending = h; } });
    expect(pending.operationId).toMatch(/^[a-f0-9]{32}$/);
    await pending.cancel();
    expect(calls[0].operation_id).toEqual(pending.operationId);
    expect(calls[1]).toEqual({ action: 'cancel', operation_id: pending.operationId });
    expect(events).toEqual(['cancel_requested']);
    release(Response.json({ job: 'pending', operation_id: pending.operationId, state: 'cancelled' }));
    await start;
    stream.emit('done', { state: 'cancelled' });
    expect(events).toEqual(['cancel_requested', 'cancelled']);
  });

  it('keeps observing a rejected stop and reports the committed outcome exactly once', async () => {
    const results: unknown[] = [];
    globalThis.fetch = (async () => Response.json({ error: 'busy' }, { status: 503 })) as typeof fetch;
    const handle = attachJobStream('task', {
      onCancelled: () => results.push('cancelled'),
      onDone: result => results.push(result),
      onStatus: frame => results.push(frame.state),
    });
    await expect(handle.cancel()).rejects.toThrow('busy');
    expect(stream.closes).toBe(0);
    globalThis.fetch = (async () => Response.json({ state: 'committing' })) as typeof fetch;
    await handle.cancel();
    stream.emit('done', { state: 'completed', result: { version: 9 } });
    stream.emit('done', { state: 'cancelled' });
    expect(results).toEqual(['committing', { version: 9 }]);
  });

  it('recovers a lost start receipt by operation_id without resending the model input', async () => {
    const calls: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (body.action === 'start') throw new TypeError('connection lost');
      return Response.json({ job: 'original', state: 'running', operation_id: body.operation_id });
    }) as typeof fetch;
    const handle = await startModelJob('tutor_live', { course: 'A', message: 'private draft' }, {});
    expect(handle.jobId).toBe('original');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ action: 'poll', operation_id: calls[0].operation_id, cursor: 0 });
    handle.close();
  });

  it('recovers after losing both start and first receipt lookup without duplicating a turn', async () => {
    const calls: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (calls.length < 3) throw new TypeError('network process restarting');
      return Response.json({ job: 'committed', state: 'completed', operation_id: body.operation_id });
    }) as typeof fetch;
    const received: unknown[] = [];
    const handle = await startModelJob('tutor_live', { course: 'A', message: 'private' },
      { onDone: reply => received.push(reply) });
    expect(calls.map(c => c.action)).toEqual(['start', 'poll', 'poll']);
    for (const request of calls.slice(1)) {
      expect(request).toEqual({ action: 'poll', operation_id: calls[0].operation_id, cursor: 0 });
    }
    stream.emit('done', { state: 'completed', result: { turn: 13 } });
    expect(received).toEqual([{ turn: 13 }]);
    handle.close();
  });

  it('keeps a same-origin control slot with seven subscriptions', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (_, init) => {
      const { action, job } = JSON.parse(String(init?.body));
      calls.push(action + job);
      if (action === 'cancel') return Response.json({ state: 'cancel_requested' });
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init?.signal?.reason)));
    }) as typeof fetch;
    const handles = Array.from({ length: 7 }, (_, i) => attachJobStream(String(i), {}));
    try {
      await handles[0].cancel();
      expect(calls).toEqual(['poll4', 'cancel0']);
    } finally { handles.reverse().forEach(h => h.close()); }
  });

  it('separates requested pause from acknowledgment and displays batch retry budget', () => {
    expect(jobPhase({ state: 'running', pause_requested: true })).toBe('pause_requested');
    expect(jobPhase({ state: 'running', pause_requested: true, paused: true })).toBe('paused');
    expect(jobPhase({ state: 'running' }, 'cancel_requested')).toBe('cancel_requested');
    expect(jobPhase({ state: 'running' }, 'committing')).toBe('committing');
    expect(progressLabel({ stage: 'retry', current: 2, total: 3, file: 'rate_limit',
      retry_seconds: 8, remaining_seconds: 380 }, 'zh')).toBe('服务限流 · 8 秒后重试 · 剩余 380 秒');
    expect(progressLabel({ stage: 'queue', current: 4, total: 0, file: '', remaining_seconds: 42 }, 'en'))
      .toBe('Queue position 4 · timeout in 42s');
  });

  it('targets lens cancellation by course, owner, operation and registered job id', () => {
    const a = { task: 'lens_run', course: 'A', lensId: 'first', operationId: 'request-a', jobId: 'a' };
    const b = { ...a, lensId: 'second', operationId: 'request-b', jobId: 'b' };
    const jobs = { a, b } as Record<string, import('../types').ActiveJobState>;
    expect(ownedLensJob(jobs, 'A', 'second', 'request-b')).toBe(b);
    expect(ownedLensJob(jobs, 'A', 'second', 'request-a')).toBeUndefined();
    expect(ownedLensJob(jobs, 'A', 'second')).toBeUndefined();
    expect(ownedLensJob(jobs, 'B', 'second', 'request-b')).toBeUndefined();
    expect(ownedLensJob({ a: jobs.b }, 'A', 'second', 'request-b')).toBeUndefined();
  });

  it('coalesces 1600 fragments with a replacement snapshot into a single paint', () => {
    const painted: string[] = [];
    let frame!: FrameRequestCallback;
    const pacer = livePacer(text => painted.push(text), false, cb => { frame = cb; return 1; }, () => {});
    pacer.push('old');
    pacer.push('新', true);
    for (let i = 0; i < 1600; i++) pacer.push('字');
    frame(16);
    expect(painted).toEqual(['新' + '字'.repeat(1600)]);
  });
});

describe('2.5A transport and study slots', () => {
  it('reuses 304 data only after server validation and drops it on lock', async () => {
    const tags: (string | null)[] = [];
    const locked: string[] = [];
    setExamLockedHandler(course => locked.push(course));
    globalThis.fetch = (async (_url, init) => {
      tags.push(new Headers(init?.headers).get('If-None-Match'));
      if (tags.length === 2) return new Response(null, { status: 304 });
      if (tags.length === 3) return Response.json({ error: 'exam_locked', exam: {} }, { status: 423 });
      return Response.json({ files: [] }, { headers: { ETag: '"1"' } });
    }) as typeof fetch;
    const a = await studyApi.tiers('A');
    expect(await studyApi.tiers('A')).toBe(a);
    await expect(studyApi.tiers('A')).rejects.toBeInstanceOf(ApiError);
    expect(await studyApi.tiers('A')).not.toBe(a);
    expect(tags).toEqual([null, '"1"', '"1"', null]);
    expect(locked).toEqual(['A']);
  });

  it('sends drill filters and 24h per request and records a peek exactly once', async () => {
    const calls: unknown[] = [];
    globalThis.fetch = (async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({ recommendations: [{ qid: 2, red_card: 1 }, { qid: 3, red_card: 0 }] });
    }) as typeof fetch;
    const ui = createStudyStore();
    ui.setCram24h(true);
    ui.filters.set({ only_mistakes: true, min_stars: 2 });
    await studyApi.next('A', ui.drillOptions());
    await ui.attempt('A', { qid: 2, peeked_answer: true });
    expect(calls).toEqual([
      { action: 'next', course: 'A', only_mistakes: true, min_stars: 2, cram_24h_mode: true, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      { action: 't0_attempt', course: 'A', qid: 2, peeked_answer: true, cram_24h_mode: true, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    ]);
    expect(ui.redCards.get()).toEqual([{ qid: 2, red_card: 1 }]);
    ui.setCram24h(false);
    expect(ui.mastery.get()).toBeNull();
    expect(ui.redCards.get()).toEqual([]);
  });

  it('rolls back a rejected file change and never republishes after clearing the course', async () => {
    const ui = createStudyStore();
    globalThis.fetch = (async (_url, init) => {
      const { action } = JSON.parse(String(init?.body));
      if (action === 'file_tier') return Response.json({ error: 'conflict' }, { status: 409 });
      return Response.json({ files: [{ course: 'A', file_id: 4, tier: 'T2' }] });
    }) as typeof fetch;
    const files = await ui.refreshTiers('A');
    const attempt = ui.setFileTier('A', 4, 'T0');
    expect(ui.fileTiers.get()[0].tier).toBe('T0');
    await expect(attempt).rejects.toThrow('conflict');
    expect(ui.fileTiers.get()).toBe(files);
    const old = ui.refreshTiers('A');
    ui.clearCourse();
    await old;
    expect(ui.fileTiers.get()).toEqual([]);
  });

  it('transfers raw zip bytes without implicit overwrite', async () => {
    const paths: string[] = [];
    const blob = new Blob(['archive']);
    globalThis.fetch = (async (url, init) => {
      paths.push(String(url));
      expect(init?.body).toBe(blob);
      expect(new Headers(init?.headers).get('Content-Type')).toBe('application/zip');
      return Response.json({ ok: true });
    }) as typeof fetch;
    await importCoursePackage('A B', blob);
    await importCoursePackage('A B', blob, { replace: true });
    expect(paths).toEqual(['/restore/course/A%20B', '/restore/course/A%20B?replace=1']);
  });
});
