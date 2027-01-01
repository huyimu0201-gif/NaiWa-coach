import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DraftKey } from '../api';
import { useServerDraft, type ServerDraftHandle } from '../useAttemptDraft';

const key: DraftKey = { course: 'test', scope_id: 'scope', session_id: 7, check_id: 'A', attempt: 1, purpose: 'ask' };
const local = new Map<string, string>();
const rows = new Map<string, { text: string; cursor: number; revision: number }>();
const writes: { check_id: string; text: string; revision: number }[] = [];
let root: Root;
let draft: ServerDraftHandle;
let beforeRead: (() => Promise<void>) | undefined;
let beforeWrite: (() => Promise<void>) | undefined;
const globals = ['window', 'document', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT', 'fetch'];
let previous: PropertyDescriptorMap;

// No DOM nodes are rendered. The real React root exercises unmount cleanup and batched updates.
function Composer({ id }: { id: string }) {
  draft = useServerDraft({ ...key, check_id: id }, { debounceMs: 60_000 });
  return null;
}
async function open(id?: string) {
  await act(async () => { root.render(id ? <Composer id={id} /> : null); });
}

beforeEach(() => {
  local.clear();
  rows.clear();
  writes.length = 0;
  beforeRead = undefined;
  beforeWrite = undefined;
  previous = Object.getOwnPropertyDescriptors(globalThis);
  const eventTarget = { addEventListener() {}, removeEventListener() {} };
  const document = { ...eventTarget, nodeType: 9, activeElement: null, documentElement: { lang: 'zh' } };
  const window = { ...eventTarget, document, HTMLIFrameElement: class {} };
  Object.assign(document, { defaultView: window });
  Object.assign(globalThis, {
    document, window, IS_REACT_ACT_ENVIRONMENT: true,
    sessionStorage: {
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => local.set(k, v),
      removeItem: (k: string) => local.delete(k),
    },
    fetch: async (_url: string, init: RequestInit) => {
      const args = JSON.parse(String(init.body));
      const id = args.check_id;
      if ('text' in args) {
        writes.push(args);
        await beforeWrite?.();
        const revision = rows.get(id)?.revision ?? 0;
        if (args.revision !== revision) return Response.json({ error: 'stale_draft' }, { status: 409 });
        rows.set(id, { revision: revision + 1, text: args.text, cursor: args.cursor });
      } else await beforeRead?.();
      return Response.json({ course: key.course, scope_id: key.scope_id, draft: rows.get(id) ?? null });
    },
  });
  root = createRoot({ ...eventTarget, nodeType: 1, nodeName: 'DIV', tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: document } as unknown as HTMLElement);
});

afterEach(async () => {
  try { await act(async () => root.unmount()); }
  finally {
    for (const name of globals) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test('leaving before debounce flushes the original key, including a fast A → B → A', async () => {
  await open('A');
  act(() => draft.setText('🪐答', 2));
  await open('B');
  expect(draft.text).toBe('');
  act(() => draft.setText('second'));
  await open('A');
  expect(draft.text).toBe('🪐答');
  expect(draft.utf16Cursor()).toBe(2);
  expect(rows.get('A')?.cursor).toBe(1);
  expect(rows.get('B')?.text).toBe('second');
  act(() => draft.setText('leave now'));
  await open();
  await open('A');
  expect(draft.text).toBe('leave now');
});

test('a remount during a write shares the revision queue and preserves newer edits', async () => {
  await open('A');
  const hold = Promise.withResolvers<void>();
  beforeWrite = () => hold.promise;
  act(() => draft.setText('first'));
  let first!: Promise<number>;
  await act(async () => { first = draft.flush(); });
  await open('B');
  await open('A');
  expect(draft.text).toBe('first');
  let second!: Promise<number>;
  await act(async () => {
    draft.setText('later');
    second = draft.flush();
    void draft.flush();
  });
  expect(writes).toHaveLength(1);
  await act(async () => { hold.resolve(); await second; });
  expect(writes.map(w => [w.revision, w.text])).toEqual([[0, 'first'], [1, 'later']]);
  expect(await draft.clearAfterSuccess(await first, 'first')).toBe(false);
  expect(draft.text).toBe('later');
});

test('failed writes survive remount and stale reads, then retry with the same revision', async () => {
  rows.set('A', { revision: 2, text: 'old', cursor: 3 });
  await open('A');
  beforeWrite = async () => { throw new Error('offline'); };
  act(() => draft.setText('unsaved'));
  await open();
  await open('A');
  expect(draft.text).toBe('unsaved');
  expect(await draft.clearAfterSuccess(2, 'unsaved')).toBe(false);
  beforeWrite = undefined;
  await act(async () => { await draft.flush(); });
  expect(rows.get('A')).toMatchObject({ text: 'unsaved', revision: 3 });
});

test('typing while loading survives a late read of a newer remote revision', async () => {
  rows.set('A', { revision: 3, text: 'prior answer', cursor: 0 });
  const hold = Promise.withResolvers<void>();
  beforeRead = () => hold.promise;
  await open('A');
  act(() => draft.setText('typed before load'));
  await act(async () => { hold.resolve(); await draft.flush(); });
  expect(draft.text).toBe('typed before load');
  expect(draft.conflict).toBe(true);
  expect(writes).toHaveLength(0);
  await act(async () => { await draft.reload(true); });
  expect(draft.text).toBe('prior answer');
  expect(draft.conflict).toBe(false);
});

test('deleting while offline remembers the empty edit until acknowledged', async () => {
  rows.set('A', { revision: 4, text: 'no longer needed', cursor: 0 });
  await open('A');
  beforeWrite = async () => { throw new Error('offline'); };
  act(() => draft.setText(''));
  await open();
  expect(local.size).toBe(1);
  beforeWrite = undefined;
  await open('A');
  expect(draft.text).toBe('');
  expect(local.size).toBe(0);
  expect(rows.get('A')).toMatchObject({ text: '', revision: 5 });
});

test('409 preserves local edits without overwriting the other tab on unmount', async () => {
  await open('A');
  rows.set('A', { revision: 1, text: 'other tab', cursor: 1 });
  act(() => draft.setText('my draft'));
  await act(async () => { await draft.flush(); });
  expect(draft.conflict).toBe(true);
  await open();
  await open('A');
  expect(draft.text).toBe('my draft');
  expect(rows.get('A')?.text).toBe('other tab');
  act(() => draft.setText('resolved'));
  await act(async () => { await draft.flush(); });
  expect(rows.get('A')).toMatchObject({ text: 'resolved', revision: 2 });
});

test('editing after a 409 while its revision is loading saves the edit across A → B → A', async () => {
  await open('A');
  rows.set('A', { revision: 1, text: 'other tab', cursor: 1 });
  const hold = Promise.withResolvers<void>();
  beforeRead = () => hold.promise;
  await act(async () => {
    draft.setText('my draft');
    void draft.flush();
  });
  expect(draft.conflict).toBe(true);
  beforeRead = undefined;
  act(() => draft.setText('🪐resolved', 2));
  await open('B');
  expect(draft.text).toBe('');
  await open('A');
  await act(async () => { hold.resolve(); await draft.flush(); });
  expect(draft.conflict).toBe(false);
  expect(rows.get('A')).toMatchObject({ text: '🪐resolved', cursor: 1, revision: 2 });
  expect(writes.map(w => [w.check_id, w.revision])).toEqual([['A', 0], ['A', 1]]);
});

test('editing before the 409 arrives still protects the newer remote draft on reload', async () => {
  await open('A');
  const hold = Promise.withResolvers<void>();
  beforeWrite = () => hold.promise;
  await act(async () => {
    draft.setText('first');
    void draft.flush();
  });
  rows.set('A', { revision: 1, text: 'other tab', cursor: 1 });
  act(() => draft.setText('typed before conflict'));
  await act(async () => { hold.resolve(); await draft.flush(); });
  await open();
  await open('A');
  expect(draft.conflict).toBe(true);
  expect(draft.text).toBe('typed before conflict');
  expect(rows.get('A')?.text).toBe('other tab');
  expect(writes).toHaveLength(1);
});

test('a force reload waiting in the queue never discards input typed after the request', async () => {
  rows.set('A', { revision: 2, text: 'old', cursor: 3 });
  await open('A');
  const hold = Promise.withResolvers<void>();
  beforeRead = () => hold.promise;
  let reload!: Promise<void>;
  await act(async () => {
    void draft.reload();
    reload = draft.reload(true);
  });
  act(() => draft.setText('new'));
  await act(async () => { hold.resolve(); await reload; });
  expect(draft.text).toBe('new');
  await act(async () => { await draft.flush(); });
  expect(rows.get('A')).toMatchObject({ text: 'new', revision: 3 });
});

test('a failed terminal clear keeps the local copy and a confirmed clear cannot revive it', async () => {
  await open('A');
  act(() => draft.setText('ready'));
  await act(async () => { await draft.flush(); });
  beforeWrite = async () => { throw new Error('offline'); };
  await act(async () => { expect(await draft.clearAfterSuccess(1, 'ready')).toBe(false); });
  expect(draft.text).toBe('ready');
  beforeWrite = undefined;
  await act(async () => { expect(await draft.clearAfterSuccess(1, 'ready')).toBe(true); });
  await open();
  await open('A');
  expect(draft.text).toBe('');
  expect(local.size).toBe(0);
  expect(rows.get('A')).toMatchObject({ text: '', revision: 2 });
});

test('submission keeps a newer edit even when the same words are entered again', async () => {
  await open('A');
  const hold = Promise.withResolvers<void>();
  beforeWrite = () => hold.promise;
  let sent!: ReturnType<ServerDraftHandle['submit']>;
  await act(async () => {
    draft.setText('same');
    sent = draft.submit('same');
  });
  expect(sent.matches()).toBe(true);
  const clear = sent.clearAfterSuccess();
  act(() => draft.setText('same'));
  expect(sent.matches()).toBe(false);
  await act(async () => { hold.resolve(); await draft.flush(); });
  expect(await clear).toBe(false);
  expect(draft.text).toBe('same');
  expect(writes.map(w => w.text)).toEqual(['same', 'same']);
});

test('a fast answer clears only after the original write succeeds', async () => {
  await open('A');
  const hold = Promise.withResolvers<void>();
  beforeWrite = () => hold.promise;
  let clear!: Promise<boolean>;
  await act(async () => {
    draft.setText('sent');
    clear = draft.submit('sent').clearAfterSuccess();
  });
  expect(draft.text).toBe('sent');
  await act(async () => { hold.resolve(); expect(await clear).toBe(true); });
  expect(draft.text).toBe('');
  expect(writes.map(w => w.text)).toEqual(['sent', '']);
});

test('edits made while clearing persist after the empty revision', async () => {
  rows.set('A', { revision: 1, text: 'sent', cursor: 0 });
  await open('A');
  const hold = Promise.withResolvers<void>();
  beforeWrite = () => hold.promise;
  let cleared!: Promise<boolean>;
  await act(async () => { cleared = draft.clearAfterSuccess(1, 'sent'); });
  act(() => draft.setText('next question'));
  await act(async () => { hold.resolve(); await draft.flush(); });
  expect(await cleared).toBe(false);
  expect(draft.text).toBe('next question');
  expect(writes.map(w => [w.revision, w.text])).toEqual([[1, ''], [2, 'next question']]);
});

test('a delayed completion from a previous mount cannot erase a newer offline edit', async () => {
  rows.set('A', { revision: 1, text: 'sent', cursor: 0 });
  await open('A');
  const submitted = draft;
  await open();
  await open('A');
  beforeWrite = async () => { throw new Error('offline'); };
  act(() => draft.setText('edited after remount'));
  await open();
  beforeWrite = undefined;
  expect(await submitted.clearAfterSuccess(1, 'sent')).toBe(false);
  await open('A');
  expect(draft.text).toBe('edited after remount');
});

test('a remount shares a terminal clear that started after unmount', async () => {
  rows.set('A', { revision: 1, text: 'sent', cursor: 0 });
  await open('A');
  await open();
  const hold = Promise.withResolvers<void>();
  beforeWrite = () => hold.promise;
  const cleared = draft.clearAfterSuccess(1, 'sent');
  await open('A');
  act(() => draft.setText('new answer'));
  await act(async () => { hold.resolve(); await draft.flush(); });
  expect(await cleared).toBe(false);
  expect(rows.get('A')).toMatchObject({ text: 'new answer', revision: 3 });
  expect(draft.conflict).toBe(false);
});

test('when both storage and network fail, an unacknowledged edit survives navigation in memory', async () => {
  await open('A');
  const setItem = sessionStorage.setItem;
  sessionStorage.setItem = () => { throw new Error('quota exceeded'); };
  beforeWrite = async () => { throw new Error('offline'); };
  act(() => draft.setText('offline answer'));
  await open('B');
  await open('A');
  expect(draft.text).toBe('offline answer');
  sessionStorage.setItem = setItem;
  beforeWrite = undefined;
  await act(async () => { await draft.flush(); });
  expect(rows.get('A')).toMatchObject({ text: 'offline answer', revision: 1 });
});
