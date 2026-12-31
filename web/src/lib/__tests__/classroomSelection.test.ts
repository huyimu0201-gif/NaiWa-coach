import { afterEach, expect, test } from 'bun:test';
import { apiPost, clearStudyCache, studyApi } from '../api';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  clearStudyCache();
});

test('an aborted late preview never opens its lesson even when fetch ignores cancellation', async () => {
  const controller = new AbortController();
  const calls: number[] = [];
  globalThis.fetch = (async (_, init) => {
    const args = JSON.parse(String(init?.body));
    calls.push(args.id);
    controller.abort();
    return Response.json({ open_token: 'old', scope_id: 'A' });
  }) as typeof fetch;
  await expect(studyApi.teacherState('math', 7, controller.signal, 'A')).rejects.toThrow();
  expect(calls).toEqual([7]);
});

test('leaving during confirmation withdraws only the outstanding selection', async () => {
  const controller = new AbortController();
  const calls: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_, init) => {
    const args = JSON.parse(String(init?.body));
    calls.push(args);
    if (args.preview) return Response.json({ open_token: 'ticket', scope_id: 'A' });
    if (args.withdraw_open) {
      expect(init?.signal).toBeUndefined();
      return Response.json({ withdrawn: true });
    }
    controller.abort();
    throw new Error('left classroom');
  }) as typeof fetch;
  await expect(studyApi.teacherState('math', 1, controller.signal, 'A')).rejects.toThrow();
  expect(calls).toHaveLength(3);
  expect(calls[2]).toEqual({ ...calls[1], withdraw_open: true });
});

test('existing lesson is one read, fresh lesson confirms the same scoped choice', async () => {
  const calls: Record<string, unknown>[] = [];
  const signal = new AbortController().signal;
  globalThis.fetch = (async (_, init) => {
    expect(init?.signal).toBe(signal);
    const args = JSON.parse(String(init?.body));
    calls.push(args);
    return Response.json(args.preview && args.id === 2
      ? { open_token: 'ticket', scope_id: 'A' }
      : { session: { concept_id: args.id }, scope_id: 'A' });
  }) as typeof fetch;
  await studyApi.teacherState('math', 1, signal, 'A');
  await studyApi.teacherState('math', 2, signal, 'A');
  expect(calls).toHaveLength(3);
  expect(calls[0]).toMatchObject({ preview: true, id: 1 });
  expect(calls[1]).toMatchObject({ preview: true, id: 2 });
  expect(calls[2]).toMatchObject({
    id: 2, scope_id: 'A', open_token: 'ticket', offline: true,
    selection_tab: calls[1].selection_tab, selection_seq: calls[1].selection_seq,
  });
  expect(calls[2]).not.toHaveProperty('preview');
});

test('draft reads, writes and clears preserve dashboard validators; changing progression invalidates them', async () => {
  const seen: (string | null)[] = [];
  globalThis.fetch = (async (_, init) => {
    const args = JSON.parse(String(init?.body));
    if (args.action === 'dashboard') seen.push(new Headers(init?.headers).get('If-None-Match'));
    return Response.json({}, { headers: { ETag: '"cached"' } });
  }) as typeof fetch;
  const key = { course: 'math', scope_id: 'A', session_id: 1, check_id: 'check', purpose: 'ask' as const, attempt: 0 };
  const read = () => apiPost('dashboard', { course: 'math' });
  await read();
  await studyApi.draft(key);
  await studyApi.outlineOrder('math', 1);
  await read();
  await studyApi.draft(key, { text: 'hello', revision: 0 });
  await read();
  await studyApi.draft(key, { text: '', revision: 1 });
  await read();
  await studyApi.outlineOrder('math', 1, { order: [1, 2], order_revision: 'a', scope_id: 'A' });
  await read();
  expect(seen).toEqual([null, '"cached"', '"cached"', '"cached"', null]);
});
