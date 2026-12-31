import { apiPost } from './api';
import type { MockExam, MockExamItem } from './types';

export interface MockSavePayload {
  course: string;
  exam_id: number;
  item_id: number;
  student_answer?: string;
  flagged?: boolean;
  guessed?: boolean;
  mistake_tag?: string;
  media_id?: number | null;
}

/**
 * Serialized queue for `mock_save` requests.
 * Tracks per-item failures strictly so `mock_submit` never silently grades stale answers (P0-02).
 */
export class MockSaveQueue {
  private chain: Promise<boolean> = Promise.resolve(true);
  private revision: number;
  private failedItems = new Map<number, string>();
  private lastPayloads = new Map<number, MockSavePayload>();
  private frozen = false;
  private saving = new AbortController();
  private queued = new Map<number, MockSavePayload>();

  constructor(initialRevision: number) {
    this.revision = initialRevision;
  }

  setRevision(rev: number) {
    this.revision = rev;
  }

  getRevision() {
    return this.revision;
  }

  hasQueuedEdit(itemId: number) {
    return this.queued.has(itemId);
  }

  freeze() {
    // The receipt may have been lost. Only a fresh mock_get can decide which
    // revision was accepted, so never wait for this fetch before settlement.
    this.frozen = true;
    this.saving.abort();
  }

  restore(payload: MockSavePayload, message: string) {
    this.lastPayloads.set(payload.item_id, payload);
    this.failedItems.set(payload.item_id, message);
  }

  hasFailedItems(): boolean {
    return this.failedItems.size > 0;
  }

  getFailedItems(): Array<{ itemId: number; error: string }> {
    return Array.from(this.failedItems.entries()).map(([itemId, error]) => ({ itemId, error }));
  }

  enqueue(
    payload: MockSavePayload,
    onSynced?: (rev: number, saved: MockSavePayload) => void,
    onError?: (err: Error, itemId: number) => void,
  ): Promise<boolean> {
    if (this.frozen) return Promise.resolve(false);
    const merged: MockSavePayload = {
      ...(this.lastPayloads.get(payload.item_id) ?? {}),
      ...payload,
    };
    this.lastPayloads.set(payload.item_id, merged);
    // Preserve the leading request, merging subsequent keystrokes while
    // that request is in flight. All callers await the same final receipt.
    const queued = this.queued.get(payload.item_id);
    if (queued && payload.student_answer !== undefined && queued.student_answer !== undefined) {
      Object.assign(queued, payload);
      return this.chain;
    }
    const outgoing = { ...payload };
    this.queued.set(payload.item_id, outgoing);

    const next = this.chain.then(async () => {
      if (this.queued.get(payload.item_id) === outgoing) this.queued.delete(payload.item_id);
      if (this.frozen) return false;
      try {
        // A later partial save (for example, toggling a flag) must not erase
        // an earlier failed answer. Replay that item's draft through this edit.
        const contents = this.failedItems.has(payload.item_id) ? { ...merged, ...outgoing } : outgoing;
        const res = await apiPost<{ exam_id: number; item_id: number; revision: number }>(
          'mock_save',
          { ...contents, revision: this.revision },
          undefined, this.saving.signal,
        );
        if (res?.exam_id !== payload.exam_id || res.item_id !== payload.item_id ||
            res.revision !== this.revision + 1) throw new Error('Unexpected exam revision');
        this.revision = res.revision;
        this.failedItems.delete(payload.item_id);
        onSynced?.(res.revision, contents);
        return true;
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        this.failedItems.set(payload.item_id, e.message);
        if (!this.frozen) onError?.(e, payload.item_id);
        return false;
      }
    });
    this.chain = next.catch(() => false);
    return next;
  }

  async retryFailed(
    onSynced?: (rev: number, saved: MockSavePayload) => void,
    onError?: (err: Error, itemId: number) => void,
  ): Promise<{ ok: boolean; failedItemIds: number[] }> {
    const ids = Array.from(this.failedItems.keys());
    for (const id of ids) {
      const payload = this.lastPayloads.get(id);
      if (payload) {
        await this.enqueue(payload, onSynced, onError);
      }
    }
    return {
      ok: this.failedItems.size === 0,
      failedItemIds: Array.from(this.failedItems.keys()),
    };
  }

  async flush(): Promise<{ ok: boolean; failedItemIds: number[] }> {
    let tail;
    do {
      tail = this.chain;
      await tail;
    } while (tail !== this.chain);
    return {
      ok: this.failedItems.size === 0,
      failedItemIds: Array.from(this.failedItems.keys()),
    };
  }
}

type Fields = Pick<MockSavePayload, 'student_answer' | 'flagged' | 'guessed' | 'mistake_tag' | 'media_id'>;
type Entry = { position: number; received: Fields; local: Fields };
type DraftFile = { started: string; revision: number; items: Record<number, Entry> };

function key(course: string, id: number) {
  return JSON.stringify(['mock-draft-v1', course, id]);
}

function fields(item: Fields): Fields {
  return {
    student_answer: item.student_answer ?? '', flagged: !!item.flagged, guessed: !!item.guessed,
    mistake_tag: item.mistake_tag ?? '', media_id: item.media_id ?? null,
  };
}

export function readExamDrafts(course: string, id: number): DraftFile | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key(course, id)) ?? 'null');
    if (!value?.started || !Number.isInteger(value.revision) || !value.items) return null;
    for (const item of Object.values<Entry>(value.items)) {
      if (!Number.isInteger(item.position) || typeof item.local.student_answer !== 'string' ||
          typeof item.received.student_answer !== 'string') return null;
    }
    return value;
  } catch {
    return null;
  }
}

/** Never cache exam content, answers from the key, or consent. Only an
 * acknowledged revision or a fresh server snapshot changes "received". */
export class ExamDraftBook {
  // A view can disappear while an earlier save is still awaiting its receipt.
  // Only the current book may write or clear the tab's slot for this paper.
  private static owners = new Map<string, symbol>();
  private readonly owner = Symbol();
  readonly file: DraftFile;
  private received = new Map<number, Fields>();
  private storageKey: string;

  constructor(exam: MockExam, private onStorageError: () => void) {
    this.storageKey = key(exam.course, exam.exam_id);
    ExamDraftBook.owners.set(this.storageKey, this.owner);
    const stored = readExamDrafts(exam.course, exam.exam_id);
    this.file = { started: exam.started_at, revision: exam.revision, items: {} };
    for (const item of exam.items) {
      this.received.set(item.item_id, fields(item));
      const pending = stored?.started === exam.started_at && stored.items[item.item_id];
      if (pending) {
        // An undo may currently match the server because its intermediate
        // edit is still in flight. A remount is not a final receipt.
        const unresolved = exam.status === 'active' &&
          JSON.stringify(fields(pending.received)) === JSON.stringify(fields(pending.local));
        this.update(item, fields(pending.local), unresolved);
      }
    }
    this.write();
  }

  release() {
    if (ExamDraftBook.owners.get(this.storageKey) === this.owner) ExamDraftBook.owners.delete(this.storageKey);
  }

  private write() {
    if (ExamDraftBook.owners.get(this.storageKey) !== this.owner) return;
    try {
      if (Object.keys(this.file.items).length) sessionStorage.setItem(this.storageKey, JSON.stringify(this.file));
      else sessionStorage.removeItem(this.storageKey);
    } catch {
      this.onStorageError();
    }
  }

  private update(item: Pick<MockExamItem, 'item_id' | 'position'>, local: Fields, pending = false) {
    const received = this.received.get(item.item_id)!;
    if (!pending && JSON.stringify(received) === JSON.stringify(local)) delete this.file.items[item.item_id];
    else this.file.items[item.item_id] = { position: item.position, received, local };
  }

  stage(item: MockExamItem, patch: Fields) {
    const latest = this.file.items[item.item_id]?.local ?? this.received.get(item.item_id);
    // Keep even an undo-to-original until the outstanding intermediate
    // request is acknowledged. It might already have reached the server.
    this.file.items[item.item_id] = {
      position: item.position, received: this.received.get(item.item_id)!, local: fields({ ...latest, ...patch }),
    };
    this.write();
  }

  acknowledge(revision: number, saved: MockSavePayload, queued = false) {
    this.file.revision = revision;
    this.received.set(saved.item_id, fields({ ...this.received.get(saved.item_id), ...saved }));
    const pending = this.file.items[saved.item_id];
    if (pending) this.update({ item_id: saved.item_id, position: pending.position }, pending.local, queued);
    this.write();
  }

  restore(exam: MockExam, queue: MockSaveQueue, message: string) {
    const items = exam.items.map(item => {
      const entry = this.file.items[item.item_id];
      if (!entry || exam.status !== 'active') return item;
      queue.restore({ course: exam.course, exam_id: exam.exam_id, item_id: item.item_id, ...entry.local }, message);
      return { ...item, ...entry.local };
    });
    return { ...exam, items };
  }
}

export async function submissionRevision(
  queue: MockSaveQueue, expired: () => boolean, reload: () => Promise<MockExam>,
) {
  if (!expired()) {
    const flushed = await queue.flush();
    if (!expired()) return flushed.ok ? queue.getRevision() : null;
  }
  queue.freeze();
  const snapshot = await reload();
  if (snapshot.status === 'active' && snapshot.remaining_seconds > 0) throw new Error('Exam clock out of sync');
  return snapshot.revision;
}
