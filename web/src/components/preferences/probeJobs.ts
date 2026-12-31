import { startDoctorJob, type JobHandle, type JobStreamCallbacks } from '@/lib/api';
import type { DoctorResult } from '@/lib/types';

/** Closing a settings probe owns the job. Cancelling must precede detaching the stream. */
export function stopProbe(handle: JobHandle) {
  void handle.cancel().catch(() => {});
  handle.close();
}

export async function startSettingsProbe<T = DoctorResult>(
  callbacks: JobStreamCallbacks<T>,
  signal: AbortSignal,
  params: Parameters<typeof startDoctorJob>[2],
) {
  signal.throwIfAborted();
  // A doctor job has no operation ID before its start receipt. Even if the
  // panel closed mid-request, use that receipt to stop the backend process.
  const handle = await startDoctorJob(callbacks, undefined, params);
  if (signal.aborted) stopProbe(handle);
  else signal.addEventListener('abort', () => stopProbe(handle), { once: true });
}
