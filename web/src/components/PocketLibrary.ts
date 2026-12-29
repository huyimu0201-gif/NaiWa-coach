import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '@/lib/api';
import {
  flushOutbox, listOfflineCourses, networkFailure,
  pocketCourses, pullSnapshot, readSnapshot, requestPersistence, watchPocket,
  type PocketCourse,
} from '@/lib/offlinePwa';
import type { MobileSnapshot } from '@/lib/types';
import { getLocalTimezone } from '@/lib/utils';
import { monitorPocketLease, POCKET_LEASE_MS, validPocketLease } from '@/lib/pocketLease';

export const isLan = !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
type Status = 'loading' | 'pair' | 'locked' | 'offline' | 'empty' | 'ready' | 'error';
type Pack = { status: Status; course: string; directory: PocketCourse[]; snapshot?: MobileSnapshot; online: boolean; checkedAt?: number };

// Local loopback and paired LAN devices share this narrow read path. No desktop
// bootstrap, providers, upload permissions or exam content is needed here.
export function usePocketLibrary(course: string, onSelect: (name: string) => void) {
  const [pack, setPack] = useState<Pack>({ status: 'loading', course, directory: [], online: navigator.onLine });
  const [version, setVersion] = useState(0);
  const select = useRef(onSelect);
  select.current = onSelect;
  const displayed = useRef(pack);
  displayed.current = pack;
  const paired = useRef(false);
  const reconnecting = useRef(false);
  const refresh = useCallback(() => setVersion(value => value + 1), []);
  const pairingComplete = useCallback(() => { paired.current = true; refresh(); }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    let retry: number | undefined;
    const controller = new AbortController();
    function commit(next: Omit<Pack, 'course'>) {
      if (cancelled) return;
      if (next.online) reconnecting.current = false;
      setPack(previous => ({ course, ...next,
        checkedAt: next.online ? next.checkedAt : previous.course === course ? previous.checkedAt : undefined }));
    }
    async function load() {
      const local = await listOfflineCourses();
      if (cancelled) return;
      if (isLan && !paired.current && !course && !local.length && navigator.onLine) {
        commit({ status: 'pair', directory: [], online: true });
        return;
      }
      let directory: PocketCourse[] = [];
      try {
        const checkedAt = Date.now();
        directory = await pocketCourses(controller.signal);
        if (cancelled) return;
        paired.current = true;
        if (!directory.length) {
          commit({ status: 'empty', directory, online: true });
          return;
        }
        const scope = displayed.current.course === course ? displayed.current.snapshot?.scope_id : undefined;
        const renamed = directory.find(row => row.previousName === course || (scope && row.scope_id === scope));
        if (renamed && renamed.name !== course) {
          select.current(renamed.name);
          return;
        }
        const selected = directory.find(row => row.name === course);
        if (!selected) {
          select.current((directory.find(row => !row.locked) ?? directory[0]).name);
          return;
        }
        if (selected.locked) {
          commit({ status: 'locked', directory, online: true, checkedAt });
          return;
        }
        const snapshot = await pullSnapshot(course, getLocalTimezone(), false, controller.signal);
        if (!validPocketLease(checkedAt, navigator.onLine)) {
          if (!cancelled) refresh();
          return;
        }
        commit({ status: 'ready', directory, snapshot, online: true, checkedAt });
        void requestPersistence();
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError) {
          if (error.status === 401 || error.status === 403) {
            paired.current = false;
            commit({ status: 'pair', directory: [], online: true });
          } else {
            commit({ status: error.status === 423 ? 'locked' : 'error', directory, online: true });
          }
          return;
        }
        if (!networkFailure(error)) throw error;
        // A radio can still be reconnecting when "online" fires. Retry one
        // failed transport only. A slow snapshot keeps its full time budget.
        if (reconnecting.current && navigator.onLine) {
          reconnecting.current = false;
          retry = window.setTimeout(() => {
            if (navigator.onLine && !document.hidden) refresh();
          }, 1000);
        }
        // Check again: a lock, rename or deletion may have invalidated the
        // snapshot while the connection was dropping.
        const names = await listOfflineCourses();
        if (cancelled) return;
        directory = names.map(name => ({ name, locked: false }));
        if (!names.includes(course) && names.length) {
          select.current(names[0]);
          return;
        }
        const snapshot = names.includes(course) ? await readSnapshot(course) : undefined;
        commit({ status: snapshot ? 'ready' : 'offline', directory, snapshot, online: false });
      }
    }
    void load().catch(() => commit({ status: 'error', directory: [], online: navigator.onLine }));
    return () => { cancelled = true; controller.abort(); window.clearTimeout(retry); };
  }, [course, version, refresh]);

  const revalidate = useCallback(() => {
    setPack(current => ({ ...current, status: 'loading', snapshot: undefined }));
    refresh();
  }, [refresh]);

  // Foreground reads need their own exam lock checks, including when no
  // ratings are queued. A renewal alone never replaces a live answer draft.
  useEffect(() => {
    if (pack.course !== course || !['ready', 'locked', 'offline'].includes(pack.status)) return;
    return monitorPocketLease(pocketCourses, (directory, checkedAt) => {
      const selected = directory.find(row => row.name === course);
      if (selected?.locked) {
        setPack({ course, status: 'locked', online: true, checkedAt, directory });
      } else if (!selected || !pack.snapshot || selected.scope_id !== pack.snapshot.scope_id ||
          !validPocketLease(checkedAt, true)) {
        revalidate();
      } else {
        setPack(current => current.snapshot === pack.snapshot
          ? { ...current, checkedAt, online: true, directory } : current);
      }
    }, error => {
      if (networkFailure(error)) setPack(current => ({ ...current, online: false }));
      else revalidate();
    });
  }, [course, pack.course, pack.status, pack.snapshot, revalidate, version]);

  useEffect(() => {
    if (!pack.online || pack.status !== 'ready' || pack.checkedAt == null) return;
    const timer = window.setTimeout(() => {
      if (!document.hidden) revalidate();
    }, Math.max(0, pack.checkedAt + POCKET_LEASE_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [pack.online, pack.status, pack.checkedAt, revalidate]);

  useEffect(() => {
    const visible = () => { if (!document.hidden) { if (navigator.onLine) revalidate(); else refresh(); } };
    const reconnect = () => { reconnecting.current = true; revalidate(); };
    const offline = () => { setPack(current => ({ ...current, online: false })); refresh(); };
    const stop = watchPocket(change => {
      if (change === 'permission' || change === 'library') revalidate();
      if (change === 'sync') refresh();
      if (change === 'unreachable') setPack(current => ({ ...current, online: false }));
    });
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', offline);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', offline);
    };
  }, [refresh, revalidate]);

  useEffect(() => {
    const midnight = new Date();
    midnight.setHours(24, 0, 1, 0);
    const timer = window.setTimeout(refresh, midnight.getTime() - Date.now());
    return () => window.clearTimeout(timer);
  }, [refresh, version]);

  const sync = useCallback(async () => {
    try {
      const directory = await pocketCourses();
      const courses = new Set(directory.filter(c => !c.locked).map(c => c.name));
      return await flushOutbox({ courses });
    } finally {
      refresh();
    }
  }, [refresh]);

  return {
    ...pack,
    status: pack.course === course ? pack.status : 'loading' as const,
    snapshot: pack.course === course ? pack.snapshot : undefined,
    refresh, sync, pairingComplete,
  };
}
