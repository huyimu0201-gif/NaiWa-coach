import type { MockSavePayload, MockSaveQueue } from './api';
import type { MockExam, MockExamItem } from './types';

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
