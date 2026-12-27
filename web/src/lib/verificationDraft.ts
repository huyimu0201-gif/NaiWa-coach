import { useRef, useState } from 'react';
import { ApiError } from './api';
import type { Lang, VerificationSubmitResult } from './types';

export function useVerificationDraft<T>(keyParts: readonly unknown[]) {
  const key = 'naiwa.verification:' + JSON.stringify(keyParts);
  const [draft, setDraft] = useState<T | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) || 'null') as T | null;
    } catch {
      return null;
    }
  });
  const latest = useRef(draft);
  function save(update: T | null | ((previous: T | null) => T | null)) {
    const next = typeof update === 'function'
      ? (update as (previous: T | null) => T | null)(latest.current)
      : update;
    latest.current = next;
    try {
      if (next === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Study stays usable when browser storage is unavailable.
    }
    setDraft(next);
  }
  return [draft, save] as const;
}

export function isUnusableVerification(err: unknown) {
  return err instanceof ApiError && (
    err.status === 404 || (err.status === 400 && /(?:source|variant) changed/i.test(err.message))
  );
}

export function verificationFeedback(result: VerificationSubmitResult, lang: Lang): string {
  return (result.grade?.feedback ?? []).map(line => result.kind === 'verified_variant' && line === '⚠️ AI-adapted'
    ? (lang === 'zh' ? '本地核验变式' : 'Locally verified variant') : line).join('\n\n');
}
