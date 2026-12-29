import { useSyncExternalStore } from 'react';

const memory = new Map<string, boolean>();
const listeners = new Set<() => void>();
const storageKey = (scope: string) => 'naiwa.classroom.local.' + scope;

export function courseLocalOnly(scope: string) {
  const fallback = memory.get(scope);
  if (fallback !== undefined) return fallback;
  try { return localStorage.getItem(storageKey(scope)) === '1'; }
  catch { return false; }
}

export function saveCourseLocalOnly(scope: string, local: boolean) {
  let persisted = true;
  try {
    if (local) localStorage.setItem(storageKey(scope), '1');
    else localStorage.removeItem(storageKey(scope));
    memory.delete(scope);
  } catch {
    memory.set(scope, local);
    persisted = false;
  }
  for (const listener of listeners) listener();
  return persisted;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => { listeners.delete(listener); window.removeEventListener('storage', listener); };
}

export function useCourseLocalOnly(scope: string) {
  const read = () => courseLocalOnly(scope);
  return useSyncExternalStore(subscribe, read, read);
}

export function classroomRoute(local: boolean, intent: string, configured: boolean, approved: boolean) {
  const explicit = intent === 'teach' || intent === 'generate';
  if (local) return explicit ? 'confirm-once' : 'local';
  if (explicit || (configured && ['example', 'simplify', 'expand', 'ask'].includes(intent))) return 'activate';
  return configured && approved ? 'approved' : 'local';
}
