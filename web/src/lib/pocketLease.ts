import type { PocketCourse } from './offlinePwa';

export const POCKET_LEASE_MS = 20_000;
export function validPocketLease(checkedAt: number | undefined, online: boolean, now = Date.now()) {
  return online && checkedAt != null && now >= checkedAt && now - checkedAt < POCKET_LEASE_MS;
}

export function monitorPocketLease(
  read: (signal: AbortSignal) => Promise<PocketCourse[]>,
  receive: (directory: PocketCourse[], checkedAt: number) => void,
  failed: (error: unknown) => void,
  schedule = (tick: () => void, delay: number) => {
    const timer = window.setInterval(tick, delay);
    return () => window.clearInterval(timer);
  },
  enabled = () => !document.hidden && navigator.onLine,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let pending = false;
  const cancel = schedule(async () => {
    if (signal.aborted || pending || !enabled()) return;
    pending = true;
    // Elapsed request time counts against the lease.
    const checkedAt = Date.now();
    try {
      const directory = await read(signal);
      if (!signal.aborted && enabled()) receive(directory, checkedAt);
    } catch (error) {
      if (!signal.aborted) failed(error);
    } finally { pending = false; }
  }, POCKET_LEASE_MS / 2);
  return () => { controller.abort(); cancel(); };
}
