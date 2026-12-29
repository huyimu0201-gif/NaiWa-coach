import { useMemo, useReducer } from 'react';
import { ApiError } from './api';
import type { Lang, VerificationSubmitResult } from './types';

function read<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(sessionStorage.getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Study stays usable when browser storage is unavailable.
  }
}

export function verificationStore<T>(key: string) {
  const archive = key + ':expired';
  return {
    draft: read<T | null>(key, null),
    expired: read<string[]>(archive, []),
    save(next: T | null) {
      this.draft = next;
      write(key, next);
    },
    expire(stem: string, answer: string, firstStep = '', next: T | null = null) {
      // Archive only the student's text, never a ticket from the old item.
      this.save(null);
      if (answer.trim() || firstStep.trim()) {
        this.expired = [...this.expired, [stem, firstStep, answer].filter(Boolean).join('\n')];
        write(archive, this.expired);
      }
      if (next) this.save(next);
    },
  };
}

export function useVerificationDraft<T>(keyParts: readonly unknown[]) {
  const key = 'naiwa.verification:' + JSON.stringify(keyParts);
  const store = useMemo(() => verificationStore<T>(key), [key]);
  const [, refresh] = useReducer(n => n + 1, 0);
  function save(update: T | null | ((previous: T | null) => T | null)) {
    store.save(typeof update === 'function'
      ? (update as (previous: T | null) => T | null)(store.draft)
      : update);
    refresh();
  }
  function expire(...args: Parameters<typeof store.expire>) {
    store.expire(...args);
    refresh();
  }
  return [store.draft, save, expire, store.expired] as const;
}

export function isUnusableVerification(err: unknown) {
  return err instanceof ApiError && err.status === 409 && typeof err.payload === 'object' &&
    err.payload !== null && 'error' in err.payload && err.payload.error === 'stale_check';
}

/** Only trust server-confirmed `verification.verified_mastery === true` (Phase 2A §4). */
export function isVerifiedMasteryResult(result: VerificationSubmitResult | null | undefined): boolean {
  return Boolean(result && result.verified_mastery === true);
}

export function verificationFeedback(result: VerificationSubmitResult, lang: Lang): string {
  return (result.grade?.feedback ?? []).map(line => result.kind === 'verified_variant' && line === '⚠️ AI-adapted'
    ? (lang === 'zh' ? '本地核验变式' : 'Locally verified variant') : line).join('\n\n');
}
