import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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

const LOCAL_DRAFT_PREFIX = 'naiwa.draft.v2:';

function readLocalFallback(keyStr: string): { text: string; cursor: number; revision: number; updatedAt: string | null } | null {
  try {
    const raw = sessionStorage.getItem(LOCAL_DRAFT_PREFIX + keyStr);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.text === 'string') {
      return {
        text: parsed.text,
        cursor: Number.isSafeInteger(parsed.cursor) ? parsed.cursor : 0,
        revision: Number.isSafeInteger(parsed.revision) ? parsed.revision : 0,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      };
    }
  } catch { /* ignore */ }
  return null;
}

function writeLocalFallback(keyStr: string, text: string, cursor: number, revision: number, updatedAt: string | null) {
  try {
    if (!text) sessionStorage.removeItem(LOCAL_DRAFT_PREFIX + keyStr);
    else sessionStorage.setItem(LOCAL_DRAFT_PREFIX + keyStr, JSON.stringify({ text, cursor, revision, updatedAt }));
  } catch { /* ignore */ }
}

/**
 * Optimistically versioned server draft backed by `studyApi.draft(key, change?)`.
 * - Key: `{ course, scope_id, session_id, check_id, attempt, purpose, parent_turn_id?, anchor? }`
 * - Cursor stored in Unicode codepoints (`Array.from`)
 * - On conflict (409 / stale draft): re-reads server revision without overwriting newer local edits
 * - Only clears on terminal success when revision & text still match the submitted snapshot.
 */
export function useServerDraft(
  key: DraftKey | null,
  options?: { debounceMs?: number; initialText?: string },
): ServerDraftHandle {
  const debounceMs = options?.debounceMs ?? 380;
  const keyStr = key ? serializeDraftKey(key) : '';
  const serverEnabled = Boolean(key && key.course && key.scope_id && key.session_id > 0 && key.check_id);

  const [state, setState] = useState<ServerDraftState>(() => {
    const local = keyStr ? readLocalFallback(keyStr) : null;
    return {
      text: local?.text ?? options?.initialText ?? '',
      revision: local?.revision ?? 0,
      cursor: local?.cursor ?? 0,
      updatedAt: local?.updatedAt ?? null,
      loaded: !serverEnabled,
      conflict: false,
      saving: false,
    };
  });

  const keyRef = useRef<DraftKey | null>(key);
  keyRef.current = key;
  const keyStrRef = useRef(keyStr);
  keyStrRef.current = keyStr;
  const stateRef = useRef(state);
  stateRef.current = state;
  const dirtyRef = useRef(false);
  const localEditSeqRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<number> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  const reload = useCallback(async (forceOverwrite = false) => {
    const currentKey = keyRef.current;
    const currentKeyStr = keyStrRef.current;
    if (!currentKey || !currentKey.course || !currentKey.scope_id || !currentKey.session_id || !currentKey.check_id) {
      return;
    }
    const loadSeq = localEditSeqRef.current;
    try {
      const res = await studyApi.draft(currentKey);
      if (!mountedRef.current || keyStrRef.current !== currentKeyStr) return;
      const serverDraft = res.draft;
      const userEditedWhileLoading = localEditSeqRef.current !== loadSeq;
      if (!forceOverwrite && (dirtyRef.current || userEditedWhileLoading)) {
        // Keep the user's newer local text, just adopt server revision so the next save succeeds!
        if (serverDraft) {
          setState((prev) => ({
            ...prev,
            revision: serverDraft.revision,
            updatedAt: serverDraft.updated_at,
            loaded: true,
            conflict: false,
          }));
        } else {
          setState((prev) => ({ ...prev, loaded: true }));
        }
        return;
      }
      const nextText = serverDraft?.text ?? '';
      const nextCursor = serverDraft?.cursor ?? utf16ToCodepoints(nextText, nextText.length);
      const nextRev = serverDraft?.revision ?? 0;
      const nextUpdated = serverDraft?.updated_at ?? null;
      writeLocalFallback(currentKeyStr, nextText, nextCursor, nextRev, nextUpdated);
      setState({
        text: nextText,
        revision: nextRev,
        cursor: nextCursor,
        updatedAt: nextUpdated,
        loaded: true,
        conflict: false,
        saving: false,
      });
    } catch {
      if (mountedRef.current && keyStrRef.current === currentKeyStr) {
        setState((prev) => ({ ...prev, loaded: true }));
      }
    }
  }, []);

  // Load bucket whenever draft key changes
  useEffect(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    dirtyRef.current = false;
    if (!keyStr) {
      setState({ text: '', revision: 0, cursor: 0, updatedAt: null, loaded: true, conflict: false, saving: false });
      return;
    }
    const local = readLocalFallback(keyStr);
    setState({
      text: local?.text ?? '',
      revision: local?.revision ?? 0,
      cursor: local?.cursor ?? 0,
      updatedAt: local?.updatedAt ?? null,
      loaded: !serverEnabled,
      conflict: false,
      saving: false,
    });
    if (serverEnabled) {
      void reload(false);
    }
  }, [keyStr, serverEnabled, reload]);

  const flush = useCallback(async (): Promise<number> => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const currentKey = keyRef.current;
    const currentKeyStr = keyStrRef.current;
    if (!currentKey || !currentKey.course || !currentKey.scope_id || !currentKey.session_id || !currentKey.check_id) {
      return stateRef.current.revision;
    }
    if (!dirtyRef.current) return stateRef.current.revision;

    const runSave = async (): Promise<number> => {
      const snapshotText = stateRef.current.text;
      const snapshotCursor = stateRef.current.cursor;
      const snapshotRev = stateRef.current.revision;
      const snapshotEditSeq = localEditSeqRef.current;
      setState((prev) => ({ ...prev, saving: true }));
      try {
        const res = await studyApi.draft(currentKey, {
          text: snapshotText,
          cursor: snapshotCursor,
          revision: snapshotRev,
        });
        if (!mountedRef.current || keyStrRef.current !== currentKeyStr) return snapshotRev;
        const savedRev = res.draft?.revision ?? snapshotRev + 1;
        const updatedAt = res.draft?.updated_at ?? new Date().toISOString();
        const stillSameEdit = localEditSeqRef.current === snapshotEditSeq;
        if (stillSameEdit) dirtyRef.current = false;
        writeLocalFallback(currentKeyStr, stateRef.current.text, stateRef.current.cursor, savedRev, updatedAt);
        setState((prev) => ({
          ...prev,
          revision: savedRev,
          updatedAt,
          conflict: false,
          saving: false,
        }));
        return savedRev;
      } catch (err) {
        if (!mountedRef.current || keyStrRef.current !== currentKeyStr) return snapshotRev;
        if (isDraftConflictError(err)) {
          // Re-read latest server revision WITHOUT overwriting the user's newer local text (#49).
          try {
            const latest = await studyApi.draft(currentKey);
            if (!mountedRef.current || keyStrRef.current !== currentKeyStr) return snapshotRev;
            const latestRev = latest.draft?.revision ?? snapshotRev;
            const latestUpdated = latest.draft?.updated_at ?? null;
            setState((prev) => ({
              ...prev,
              revision: latestRev,
              updatedAt: latestUpdated,
              conflict: true,
              saving: false,
            }));
            return latestRev;
          } catch {
            setState((prev) => ({ ...prev, conflict: true, saving: false }));
            return snapshotRev;
          }
        }
        setState((prev) => ({ ...prev, saving: false }));
        return snapshotRev;
      }
    };

    const p = runSave();
    inFlightRef.current = p;
    try {
      return await p;
    } finally {
      if (inFlightRef.current === p) inFlightRef.current = null;
    }
  }, []);

  const setText = useCallback(
    (nextText: string, utf16Cursor?: number) => {
      const cpCursor = utf16Cursor !== undefined
        ? utf16ToCodepoints(nextText, utf16Cursor)
        : utf16ToCodepoints(nextText, nextText.length);
      localEditSeqRef.current++;
      dirtyRef.current = true;
      const currentKeyStr = keyStrRef.current;
      if (currentKeyStr) {
        writeLocalFallback(currentKeyStr, nextText, cpCursor, stateRef.current.revision, stateRef.current.updatedAt);
      }
      setState((prev) => ({
        ...prev,
        text: nextText,
        cursor: cpCursor,
        conflict: false,
      }));
      if (serverEnabled) {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null;
          void flush();
        }, debounceMs);
      }
    },
    [debounceMs, flush, serverEnabled],
  );

  const clearAfterSuccess = useCallback(
    async (submittedRevision: number, submittedText?: string): Promise<boolean> => {
      const currentKey = keyRef.current;
      const currentKeyStr = keyStrRef.current;
      const current = stateRef.current;
      // Never erase newer text typed while the previous request was in flight!
      if (current.revision !== submittedRevision) return false;
      if (submittedText !== undefined && current.text.trim() !== submittedText.trim()) return false;

      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      dirtyRef.current = false;
      writeLocalFallback(currentKeyStr, '', 0, submittedRevision, null);
      setState((prev) => ({
        ...prev,
        text: '',
        cursor: 0,
        conflict: false,
      }));

      if (currentKey && currentKey.course && currentKey.scope_id && currentKey.session_id > 0 && currentKey.check_id) {
        try {
          const res = await studyApi.draft(currentKey, {
            text: '',
            cursor: 0,
            revision: submittedRevision,
          });
          if (mountedRef.current && keyStrRef.current === currentKeyStr) {
            const nextRev = res.draft?.revision ?? submittedRevision + 1;
            setState((prev) => ({
              ...prev,
              revision: nextRev,
              updatedAt: res.draft?.updated_at ?? null,
            }));
          }
          return true;
        } catch (err) {
          if (isDraftConflictError(err)) {
            await reload(false);
          }
          return false;
        }
      }
      return true;
    },
    [reload],
  );

  const utf16Cursor = useCallback(
    () => codepointsToUtf16(stateRef.current.text, stateRef.current.cursor),
    [],
  );

  return {
    ...state,
    setText,
    flush,
    clearAfterSuccess,
    reload,
    utf16Cursor,
  };
}
