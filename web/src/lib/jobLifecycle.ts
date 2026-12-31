import type { ActiveJobState, JobProgress, JobStatus, Lang } from './types';

export function operationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

type OperationPhase = 'start' | 'accepted' | 'received' | 'visible' | 'readable' | 'completed' | 'failed' | 'cancelled' | 'detached';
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
  switch (progress.stage) {
    case 'preparing': return zh ? '正在准备资料' : 'Preparing materials';
    case 'discovery': return zh ? '正在检查本机工具' : 'Checking local tools';
    case 'starting_cli': return zh ? '正在启动本机老师' : 'Starting the local teacher';
    case 'cli_input_seen': return zh ? '本机已收到问题，等待回复' : 'Local tool received the question. Waiting for a reply';
    case 'waiting_response': return zh ? '等待老师回复' : 'Waiting for the teacher';
    case 'receiving': return zh ? '正在接收回复' : 'Receiving reply';
    case 'queue': {
      const place = zh ? `排队第 ${progress.current} 位` : `Queue position ${progress.current}`;
      if (progress.remaining_seconds == null) return place;
      const seconds = Math.ceil(progress.remaining_seconds);
      return place + (zh ? ` · ${seconds} 秒后超时` : ` · timeout in ${seconds}s`);
    }
  }
  if (progress.stage !== 'retry') return '';
  const left = progress.remaining_seconds == null ? '' : zh
    ? ` · 剩余 ${Math.ceil(progress.remaining_seconds)} 秒` : ` · ${Math.ceil(progress.remaining_seconds)}s left`;
  const reason = progress.name || progress.file;
  const why = reason === 'rate_limit' ? (zh ? '服务限流' : 'Rate limited')
    : reason === 'timeout' ? (zh ? '服务超时' : 'Timed out') : (zh ? '连接中断' : 'Disconnected');
  const delay = Math.ceil(progress.retry_seconds ?? 0);
  return why + (zh ? ` · ${delay} 秒后重试` : ` · retry in ${delay}s`) + left;
}

export function teacherProgress(status: JobStatus, received: boolean, lang: Lang) {
  const zh = lang === 'zh';
  if (status.state === 'committing') return zh ? '正在保存结果' : 'Saving reply';
  if (status.state === 'cancel_requested') return zh ? '等待停止确认' : 'Stopping';
  if (status.progress?.stage === 'retry') return progressLabel(status.progress, lang);
  if (received) return zh ? '正在输出讲解' : 'Streaming response';
  return progressLabel(status.progress, lang) || (status.state === 'accepted'
    ? (zh ? '请求已受理' : 'Request accepted')
    : (zh ? '等待老师回复' : 'Waiting for the teacher'));
}

export function ownedLensJob(jobs: Record<string, ActiveJobState>, course: string, lensId: string, requestId?: string) {
  return requestId ? Object.values(jobs).find(job =>
    job.task === 'lens_run' && job.course === course && job.lensId === lensId &&
    job.operationId === requestId && job.jobId && jobs[job.jobId] === job) : undefined;
}
