import { afterEach, expect, it } from 'bun:test';
import { MockSaveQueue } from '../api';
import { ExamDraftBook, readExamDrafts, submissionRevision } from '../examDrafts';
import type { MockExam } from '../types';

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
const item = { course: 'Demo', exam_id: 7, item_id: 2 };
const snapshot = {
  course: 'Demo', exam_id: 7, started_at: '2030-01-01T00:00:00Z',
  revision: 1, remaining_seconds: 0, status: 'active',
  items: [{ position: 1, item_id: 2, student_answer: '1' }],
} as MockExam;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, 'sessionStorage', originalStorage);
  else Reflect.deleteProperty(globalThis, 'sessionStorage');
});

function tabStorage() {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key), removeItem: (key: string) => storage.delete(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
}
const unavailable = () => { throw new Error('storage failed'); };

it('settles the acknowledged revision after a deadline edit and offline reload', async () => {
  tabStorage();
  const book = new ExamDraftBook({ ...snapshot, revision: 0, remaining_seconds: 1 }, unavailable);
  const queue = new MockSaveQueue(0);
  let writes = 0;
  globalThis.fetch = (async () => ++writes === 1 ? Response.json({ ...item, revision: 1 })
    : Response.json({ error: 'Paper is closed' }, { status: 400 })) as typeof fetch;
  for (const student_answer of ['1', '12']) {
    book.stage(snapshot.items[0], { student_answer });
    await queue.enqueue({ ...item, student_answer }, (rev, sent) => book.acknowledge(rev, sent));
  }
  expect((await queue.flush()).ok).toBe(false);
  const offline = readExamDrafts('Demo', 7)!;
  expect(offline.items[2].received.student_answer).toBe('1');
  expect(offline.items[2].local.student_answer).toBe('12');
  expect(readExamDrafts('Other', 7)).toBeNull();
  const reload = new ExamDraftBook(snapshot, unavailable);
  const restored = new MockSaveQueue(1);
  expect(reload.restore(snapshot, restored, 'unsent').items[0].student_answer).toBe('12');
  expect(await submissionRevision(restored, () => false, async () => snapshot)).toBeNull();
  await expect(submissionRevision(restored, () => true, async () => { throw Error('offline'); })).rejects.toThrow('offline');
  expect(await submissionRevision(restored, () => true, async () => snapshot)).toBe(1);
  expect(await restored.enqueue({ ...item, student_answer: 'late' })).toBe(false);
  expect(writes).toBe(2);
  const report = { ...snapshot, status: 'submitted' as const };
  expect(reload.restore(report, restored, 'unsent').items[0].student_answer).toBe('1');
  expect(new ExamDraftBook({ ...snapshot, started_at: 'other' }, unavailable).file.items).toEqual({});
});

it('prevents a retired exam book from clearing or replacing a newer draft', () => {
  tabStorage();
  const old = new ExamDraftBook(snapshot, unavailable);
  old.stage(snapshot.items[0], { student_answer: 'A' });
  const current = new ExamDraftBook(snapshot, unavailable);
  current.stage(snapshot.items[0], { student_answer: 'B' });
  old.acknowledge(2, { ...item, student_answer: 'A' });
  expect(readExamDrafts('Demo', 7)?.items[2].local.student_answer).toBe('B');
  old.release();
  old.stage(snapshot.items[0], { student_answer: 'stale' });
  current.stage(snapshot.items[0], { student_answer: 'C' });
  current.release();
  current.acknowledge(3, { ...item, student_answer: 'C' });
  expect(readExamDrafts('Demo', 7)?.items[2].local.student_answer).toBe('C');
});

it('retains an undo across unmount when the intermediate edit reaches the server at deadline', async () => {
  tabStorage();
  const active = { ...snapshot, revision: 0, remaining_seconds: 1 };
  const old = new ExamDraftBook(active, unavailable);
  const queue = new MockSaveQueue(0);
  let release!: (response: Response) => void;
  let writes = 0;
  globalThis.fetch = (async () => ++writes === 1 ? new Promise<Response>(resolve => { release = resolve; })
    : Response.json({ error: 'Paper is closed' }, { status: 400 })) as typeof fetch;
  const type = (student_answer: string) => {
    old.stage(active.items[0], { student_answer });
    void queue.enqueue({ ...item, student_answer });
  };
  type('12');
  await Promise.resolve();
  type('1');
  old.release();
  const reopened = new ExamDraftBook(active, unavailable);
  const current = new MockSaveQueue(0);
  reopened.restore(active, current, 'unsent');
  expect(current.hasFailedItems()).toBe(true);
  release(Response.json({ ...item, revision: 1 }));
  expect((await queue.flush()).ok).toBe(false);
  const frozen = { ...snapshot, items: [{ ...snapshot.items[0], student_answer: '12' }] };
  expect(await submissionRevision(current, () => true, async () => frozen)).toBe(1);
  const submitted = { ...frozen, status: 'submitted' as const };
  const final = new ExamDraftBook(submitted, unavailable);
  expect(final.restore(submitted, current, 'unsent').items[0].student_answer).toBe('12');
  expect(final.file.items[2].received.student_answer).toBe('12');
  expect(final.file.items[2].local.student_answer).toBe('1');
  expect(writes).toBe(2);
  expect(new ExamDraftBook({ ...snapshot, status: 'submitted' }, unavailable).file.items).toEqual({});
});

it('keeps a matching receipt provisional while an intervening edit is queued', async () => {
  tabStorage();
  const book = new ExamDraftBook(snapshot, unavailable);
  const queue = new MockSaveQueue(1);
  let release!: (response: Response) => void;
  let saves = 0;
  globalThis.fetch = (async () => {
    if (++saves === 1) return new Promise<Response>(resolve => { release = resolve; });
    if (saves === 2) return Response.json({ ...item, revision: 3 });
    return Response.json({ error: 'Paper is closed' }, { status: 400 });
  }) as typeof fetch;
  const edit = (patch: { student_answer?: string; flagged?: boolean }) => {
    book.stage(snapshot.items[0], patch);
    void queue.enqueue({ ...item, ...patch }, (rev, saved) => book.acknowledge(rev, saved, queue.hasQueuedEdit(saved.item_id)));
  };
  edit({ student_answer: 'A' });
  await Promise.resolve();
  edit({ student_answer: 'B' });
  edit({ flagged: true });
  edit({ student_answer: 'A' });
  edit({ flagged: false });
  release(Response.json({ ...item, revision: 2 }));
  expect((await queue.flush()).ok).toBe(false);
  const ledger = readExamDrafts('Demo', 7);
  expect(ledger?.items[2].received.student_answer).toBe('B');
  expect(ledger?.items[2].local.student_answer).toBe('A');
});

it('coalesces queued keystrokes and uses server state when a receipt was lost', async () => {
  const writes: string[] = [];
  globalThis.fetch = (async (_, init) => {
    writes.push(JSON.parse(String(init?.body)).student_answer);
    return Response.json({ ...item, revision: writes.length });
  }) as typeof fetch;
  const queue = new MockSaveQueue(0);
  for (let i = 0; i < 100; i++) void queue.enqueue({ ...item, student_answer: String(i) });
  expect((await queue.flush()).ok).toBe(true);
  expect(writes).toEqual(['99']);
  expect(await submissionRevision(queue, () => true, async () => ({ ...snapshot, revision: 2 }))).toBe(2);
});
