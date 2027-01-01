import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { studyApi, type DraftKey } from './api';
import {
  codepointsToUtf16,
  isDraftConflictError,
  serializeDraftKey,
  utf16ToCodepoints,
} from './tutorStudio';
import type { createStore } from './workspaceStore';
import type { createRecallClock } from './recallClock';
import type { prepareRetest } from './antiFakeMastery';

interface Options {
  type: 'practice' | 'tutor';
  course: string;
  /** undefined while loading, null once the server confirms no attempt is open. */
  attempt: string | null | undefined;
  store: ReturnType<typeof createStore<string>>;
  clock: ReturnType<typeof createRecallClock>;
  mapping?: ReturnType<typeof prepareRetest>;
  /** Optional scope/session bucket so switching sessions never deletes sibling drafts (#49). */
  scopeId?: string;
}

/**
 * Only persist unsubmitted text in this tab, bucketed per (type, course, scope, attempt)
 * so switching concepts/sessions NEVER deletes another session's draft (#49).
 * Saves original choice labels so remapping on a later visit cannot change option meaning.
 */
export function useAttemptDraft({ type, course, attempt, store, clock, mapping, scopeId }: Options) {
  useLayoutEffect(() => {
    if (attempt === undefined || !course) return;
    const prefix = type === 'practice' ? 'cc_draft_' : 'cc_tutor_draft_';
    const legacyKey = prefix + course;
    const bucketKey = attempt
      ? `${prefix}${JSON.stringify([course, scopeId ?? '', attempt])}`
      : null;

    try {
      if (attempt === null || !bucketKey) {
        return;
      }
      const raw = sessionStorage.getItem(bucketKey) ?? sessionStorage.getItem(legacyKey);
      if (raw) {
        const value = JSON.parse(raw);
        if (value?.course === course && value.attempt === attempt && typeof value.text === 'string') {
          if (!store.get()) {
            store.set(mapping ? mapping.toDisplay(value.text) : value.text);
            const ms = value.elapsed;
            if (Number.isSafeInteger(ms) && ms > 0 && ms < 86_400_000) clock.reset(ms);
          }
        }
      }
    } catch { /* Private browsing may disable storage. */ }

    return store.subscribe(() => {
      if (!bucketKey) return;
      try {
        const draft = store.get();
        if (draft) {
          const text = mapping ? mapping.toOriginal(draft) : draft;
          sessionStorage.setItem(
            bucketKey,
            JSON.stringify({ course, attempt, text, elapsed: clock.milliseconds(), updatedAt: Date.now() }),
          );
        } else {
          sessionStorage.removeItem(bucketKey);
        }
      } catch { /* Keep the in-memory answer usable on quota failure. */ }
    });
  }, [type, course, attempt, store, clock, mapping, scopeId]);
}

/* ── Server-Backed Draft Hook (`studyApi.draft`) (#49) ────────────────────── */

export interface ServerDraftState {
  text: string;
  revision: number;
  cursor: number;
  updatedAt: string | null;
  loaded: boolean;
  conflict: boolean;
  saving: boolean;
}

export interface ServerDraftHandle extends ServerDraftState {
  /** Update draft text and optional UTF-16 selectionStart cursor (converted to Unicode codepoints). */
  setText: (nextText: string, utf16Cursor?: number) => void;
  /** Flush pending draft edit immediately to server (useful before submitting or switching). */
  flush: () => Promise<number>;
  submit: (message: string) => SubmittedDraft;
  /**
   * Clear draft ONLY on terminal success if no newer edit was typed since `submittedRevision`
   * (and text still matches `submittedText` when provided). Preserves newer edits (#49).
   */
  clearAfterSuccess: (submittedRevision: number, submittedText?: string) => Promise<boolean>;
  /** Re-read latest server draft without clobbering unsaved local edits if dirty. */
  reload: (forceOverwrite?: boolean) => Promise<void>;
  /** Convert stored codepoint cursor to UTF-16 offset for textarea.setSelectionRange(). */
  utf16Cursor: () => number;
}

export interface SubmittedDraft {
  message: string;
  matches: (displayed?: ServerDraftState) => boolean;
  clearAfterSuccess: () => Promise<boolean>;
}

const LOCAL_DRAFT_PREFIX = 'naiwa.draft.v2:';

type LocalDraft = Pick<ServerDraftState, 'text' | 'cursor' | 'revision' | 'updatedAt' | 'conflict'> & { pending: boolean };

function readLocalFallback(id: string): LocalDraft | undefined {
  try {
    const raw = id && sessionStorage.getItem(LOCAL_DRAFT_PREFIX + id);
    if (!raw) return;
    const value = JSON.parse(raw);
    if (typeof value?.text !== 'string') return;
    return {
      text: value.text,
      cursor: Number.isSafeInteger(value.cursor) ? value.cursor : 0,
      revision: Number.isSafeInteger(value.revision) ? value.revision : 0,
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
      // Older records did not distinguish edits from acknowledged snapshots.
      pending: value.pending !== false,
      conflict: value.conflict === true,
    };
  } catch { return; }
}

const activeDrafts = new Map<string, ReturnType<typeof createDraft>>();

// The key owns the queue. A late acknowledgement can only affect its original
// draft, even when the classroom unmounts and reopens before the reply arrives.
function createDraft(id: string, key: DraftKey | null, initialText = '') {
  const server = key?.course && key.scope_id && key.session_id > 0 && key.check_id ? key : null;
  const local = readLocalFallback(id);
  let state: ServerDraftState = {
    text: local?.text ?? initialText,
    cursor: local?.cursor ?? 0,
    revision: local?.revision ?? 0,
    updatedAt: local?.updatedAt ?? null,
    conflict: local?.conflict ?? false,
    loaded: !server,
    saving: false,
  };
  let pending = local?.pending ?? false;
  let stored = true;
  let edit = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail: Promise<unknown> | undefined;
  const listeners = new Set<() => void>();

  function update(change: Partial<ServerDraftState>, persist = false) {
    state = { ...state, ...change };
    if (id && persist) {
      const { text, cursor, revision, updatedAt, conflict } = state;
      try {
        // An unsaved deletion must survive a reload as well.
        if (!text && !pending) sessionStorage.removeItem(LOCAL_DRAFT_PREFIX + id);
        else sessionStorage.setItem(LOCAL_DRAFT_PREFIX + id,
          JSON.stringify({ text, cursor, revision, updatedAt, conflict, pending }));
        stored = true;
      } catch { stored = false; }
    }
    listeners.forEach(notify => notify());
  }

  function release() {
    if (!listeners.size && !tail && (!pending || stored) && activeDrafts.get(id) === draft) {
      activeDrafts.delete(id);
    }
  }

  function enqueue<T>(task: () => Promise<T>) {
    // A terminal callback may arrive after its composer has unmounted.
    // Any remount during that request still needs to share this queue.
    if (id && !listeners.size) activeDrafts.set(id, draft);
    const result = (tail ?? Promise.resolve()).then(task);
    tail = result;
    const done = () => {
      if (tail === result) tail = undefined;
      release();
    };
    void result.then(done, done);
    return result;
  }

  async function read({ overwriteEdit, afterConflict }: { overwriteEdit?: number; afterConflict?: boolean } = {}) {
    if (!server) return;
    try {
      const { draft: row } = await studyApi.draft(server);
      const revision = row?.revision ?? 0;
      const updatedAt = row?.updated_at ?? null;
      const text = row?.text ?? '';
      const cursor = row?.cursor ?? utf16ToCodepoints(text, text.length);
      if (pending && overwriteEdit !== edit && (text !== state.text || cursor !== state.cursor)) {
        // The 409 already marked this conflict. An edit since then resolved it.
        const conflict = state.conflict || (!afterConflict && revision !== state.revision);
        update({ revision, updatedAt, loaded: true, conflict }, true);
        return;
      }
      pending = false;
      update({ text, cursor, revision, updatedAt, conflict: false, loaded: true }, true);
    } catch {
      update({ loaded: true });
    }
  }

  async function save(clear: boolean) {
    const { revision } = state;
    const text = clear ? '' : state.text;
    const cursor = clear ? 0 : state.cursor;
    const start = edit;
    if (!server) {
      if (clear) {
        pending = false;
        update({ text, cursor, conflict: false }, true);
      }
      return clear;
    }
    update({ saving: true });
    try {
      const { draft: row } = await studyApi.draft(server, { text, cursor, revision });
      if (!row || row.revision !== revision + 1 || row.text !== text) return false;
      const unchanged = edit === start;
      if (unchanged) pending = false;
      update({
        ...(unchanged && { text, cursor }),
        revision: row.revision, updatedAt: row.updated_at, conflict: false,
      }, true);
      return unchanged;
    } catch (error) {
      if (isDraftConflictError(error)) {
        update({ conflict: true }, true);
        await read({ afterConflict: true });
      }
      return false;
    } finally {
      update({ saving: false });
    }
  }

  function flush() {
    clearTimeout(timer);
    return enqueue(async () => {
      if (pending && !state.conflict) await save(false);
      return state.revision;
    });
  }

  const draft = {
    snapshot: () => state,
    subscribe(notify: () => void) {
      if (id) activeDrafts.set(id, draft);
      listeners.add(notify);
      if (server && listeners.size === 1 && !tail) {
        const retry = pending;
        void enqueue(async () => {
          await read();
          if (retry && pending && !state.conflict) await save(false);
        });
      }
      return () => {
        listeners.delete(notify);
        if (listeners.size) return;
        clearTimeout(timer);
        if (server && pending && !state.conflict) void flush();
        else release();
      };
    },
    setText(text: string, utf16Cursor: number | undefined, delay: number) {
      edit++;
      pending = true;
      update({ text, cursor: utf16ToCodepoints(text, utf16Cursor ?? text.length), conflict: false }, true);
      if (server) {
        clearTimeout(timer);
        timer = setTimeout(() => { void flush(); }, delay);
      }
    },
    flush,
    // Sending needs the text now. Only clearing it needs the write receipt.
    submit(message: string): SubmittedDraft {
      const sentEdit = edit;
      const revision = flush();
      const matches = (displayed = state) => displayed === state && edit === sentEdit &&
        state.text.trim() === message && (activeDrafts.get(id) ?? draft) === draft;
      return {
        message, matches,
        async clearAfterSuccess() {
          const saved = await revision;
          return matches() && draft.clearAfterSuccess(saved, message);
        },
      };
    },
    reload(force = false) {
      const overwriteEdit = force ? edit : undefined;
      return enqueue(() => read({ overwriteEdit }));
    },
    clearAfterSuccess(revision: number, submittedText?: string) {
      const submittedEdit = edit;
      if (server && (pending || (!listeners.size && readLocalFallback(id)?.pending))) return Promise.resolve(false);
      return enqueue(async () => {
        if (edit !== submittedEdit || state.revision !== revision || state.conflict ||
            (submittedText !== undefined && state.text.trim() !== submittedText.trim())) return false;
        return save(true);
      });
    },
    utf16Cursor: () => codepointsToUtf16(state.text, state.cursor),
  };
  return draft;
}

export function useServerDraftBinding(
  key: DraftKey | null,
  options?: { debounceMs?: number; initialText?: string },
) {
  const id = key ? serializeDraftKey(key) : '';
  const delay = options?.debounceMs ?? 380;
  return useMemo(() => {
    let draft = activeDrafts.get(id) ?? createDraft(id, key, options?.initialText);
    const current = () => activeDrafts.get(id) ?? draft;
    return {
      snapshot: () => current().snapshot(),
      subscribe(notify: () => void) {
        draft = current();
        return draft.subscribe(notify);
      },
      actions: {
        setText: (text: string, cursor?: number) => current().setText(text, cursor, delay),
        flush: () => current().flush(),
        submit: (message: string) => current().submit(message),
        reload: (force?: boolean) => current().reload(force),
        clearAfterSuccess: (rev: number, text?: string) => current().clearAfterSuccess(rev, text),
        utf16Cursor: () => current().utf16Cursor(),
      },
    };
  }, [id, delay]);
}

export function useServerDraft(
  key: DraftKey | null,
  options?: { debounceMs?: number; initialText?: string },
): ServerDraftHandle {
  const binding = useServerDraftBinding(key, options);
  const state = useSyncExternalStore(binding.subscribe, binding.snapshot, binding.snapshot);
  return { ...binding.actions, ...state };
}
