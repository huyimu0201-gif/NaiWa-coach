import type { ActiveJobState, JobProgress, JobStatus, Lang } from './types';

export function operationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

type OperationPhase = 'start' | 'accepted' | 'visible' | 'completed' | 'failed' | 'cancelled' | 'detached';
export function traceOperation(id: string | undefined, phase: OperationPhase) {
  if (!id || typeof window === 'undefined') return;
  const host = (window as Window & { chrome?: { webview?: { postMessage: (message: object) => void } } }).chrome;
  try {
    host?.webview?.postMessage({ type: 'operation', operation_id: id, phase });
  } catch { /* Telemetry must not affect job delivery. */ }
}

export function jobPhase(status: JobStatus, current?: ActiveJobState['phase']): ActiveJobState['phase'] {
  if (status.state === 'committing' || current === 'committing') return 'committing';
  if (status.state === 'cancel_requested' || current === 'cancel_requested') return 'cancel_requested';
  if (status.paused || status.state === 'paused') return 'paused';
  if (status.pause_requested) return 'pause_requested';
  return status.state === 'running' && current === 'streaming' ? 'streaming' : status.state;
}

export function progressLabel(progress: JobProgress | undefined | null, lang: Lang) {
  if (!progress) return '';
  const zh = lang === 'zh';
  const left = progress.remaining_seconds == null ? '' : zh
    ? ` · 剩余 ${Math.ceil(progress.remaining_seconds)} 秒` : ` · ${Math.ceil(progress.remaining_seconds)}s left`;
  if (progress.stage === 'queue') return (zh ? `排队第 ${progress.current} 位` : `Queue position ${progress.current}`) + left;
  if (progress.stage !== 'retry') return '';
  const reason = progress.name || progress.file;
  const why = reason === 'rate_limit' ? (zh ? '服务限流' : 'Rate limited')
    : reason === 'timeout' ? (zh ? '服务超时' : 'Timed out') : (zh ? '连接中断' : 'Disconnected');
  const delay = Math.ceil(progress.retry_seconds ?? 0);
  return why + (zh ? ` · ${delay} 秒后重试` : ` · retry in ${delay}s`) + left;
}

export function ownedLensJob(jobs: Record<string, ActiveJobState>, course: string, lensId: string, requestId?: string) {
  return requestId ? Object.values(jobs).find(job =>
    job.task === 'lens_run' && job.course === course && job.lensId === lensId &&
    job.operationId === requestId && job.jobId && jobs[job.jobId] === job) : undefined;
}
