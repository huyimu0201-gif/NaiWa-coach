import { useCallback, useEffect, useRef } from 'react';
import { apiPost, startModelJob, type JobHandle } from './api';
import { useWorkspace } from './workspaceStore';
import type { IngestStats, JobStatus, Lang, PaperSplitResult } from './types';
import { jobPhase } from './jobLifecycle';
import { canvasGenerationWarning } from './logicCanvas';
import { livePacer } from './liveClass';
import { playSound } from './prismSound';
import { toast } from '@/components/ui/sonner';

const INDEX_TASK_NAMES = new Set(['ingest', 'sync', 'index', 'paper_split']);

export function useJobController(lang: Lang) {
  const ui = useWorkspace();
  const setJobsMap = ui.jobs.set;
  const setLastCompletedJob = ui.completion.set;
  const doneTimerRef = useRef<number | null>(null);
  const jobHandlesRef = useRef<Map<string, JobHandle>>(new Map());
  const bridgeRequests = useRef(new Set<string>());

  // Keep server work alive through viewport changes. A full restore must
  // retire both attached streams and starts whose replies are still in flight.
  const pending = useRef(new Set<() => void>());
  const resetJobs = useCallback(() => {
    if (doneTimerRef.current) window.clearTimeout(doneTimerRef.current);
    for (const detach of pending.current) detach();
    setJobsMap({});
    setLastCompletedJob(null);
  }, [setJobsMap, setLastCompletedJob]);
  useEffect(() => resetJobs, [resetJobs]);

  const completeSet = useCallback(() => {
    if (doneTimerRef.current) window.clearTimeout(doneTimerRef.current);
    setLastCompletedJob({ id: String(Date.now()), kind: 'set', label: '', tone: 'good', at: Date.now() });
    doneTimerRef.current = window.setTimeout(() => setLastCompletedJob(null), 2400);
    playSound('crystal');
  }, [setLastCompletedJob]);

  // Multi-job lifecycle helpers (P1-18)
  const removeJob = useCallback((jobId: string) => {
    jobHandlesRef.current.get(jobId)?.close();
    jobHandlesRef.current.delete(jobId);
    bridgeRequests.current.delete(jobId);
    setJobsMap((prev) => {
      if (!(jobId in prev)) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
  }, []);

  const handlePauseJob = useCallback(async (jobId: string) => {
    try {
      await jobHandlesRef.current.get(jobId)?.pause();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleResumeJob = useCallback(async (jobId: string) => {
    try {
      await jobHandlesRef.current.get(jobId)?.resume();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleCancelJob = useCallback(
    async (jobId: string) => {
      const handle = jobHandlesRef.current.get(jobId);
      if (!handle) return;
      try {
        await handle.cancel();
      } catch (err) {
        bridgeRequests.current.delete(jobId);
        toast.error((lang === 'zh' ? '停止请求未确认，请重试。' : 'Stop not confirmed. Retry. ') +
          (err instanceof Error ? err.message : String(err)));
      }
    },
    [lang],
  );

  const handleOfflineBridgeFromIsland = useCallback(
    async (jobId: string) => {
      bridgeRequests.current.add(jobId);
      await handleCancelJob(jobId);
    },
    [handleCancelJob],
  );

  /**
   * P1-09: Returns a Promise resolving ONLY when SSE reaches done/cancelled/error.
   * P1-18: Stores each job by jobId in `jobsMap` so new tasks never overwrite paused index jobs.
   */
  const runAsyncJob = useCallback(
    <T,>(
      task: string,
      params: Record<string, unknown>,
      label: string,
      onDone?: (result: T) => void,
      onOfflineBridge?: () => void,
      signal?: AbortSignal,
      existingJob?: string,
    ): Promise<T | null> => {
      const isIndexTask = INDEX_TASK_NAMES.has(task);
      return new Promise<T | null>((resolve) => {
        let settled = false;
        let currentJobId = '';
        let progressFrame: number | undefined;
        let pendingStatus: JobStatus | undefined;

        const startedAt = Date.now();
        const pacer = livePacer(text => {
          if (settled || !currentJobId) return;
          setJobsMap(prev => {
            const job = prev[currentJobId];
            if (!job) return prev;
            const phase = ['accepted', 'running'].includes(job.phase) ? 'streaming' : job.phase;
            return { ...prev, [currentJobId]: { ...job, phase, deltaText: text } };
          });
        }, false);
        const detach = () => finish(null);
        const finish = (val: T | null) => {
          if (settled) return;
          settled = true;
          pending.current.delete(detach);
          signal?.removeEventListener('abort', detach);
          if (progressFrame !== undefined) cancelAnimationFrame(progressFrame);
          pendingStatus = undefined;
          pacer.clear();
          if (currentJobId) removeJob(currentJobId);
          resolve(val);
        };

        const register = (handle: JobHandle, starting = false) => {
          if (settled) return handle.close();
          const prior = currentJobId;
          const id = handle.jobId;
          if (jobHandlesRef.current.has(id) && prior !== id) {
            // Another subscription already owns this idempotent operation.
            handle.close();
            finish(null);
            return;
          }
          if (prior) {
            jobHandlesRef.current.delete(prior);
            if (bridgeRequests.current.delete(prior)) bridgeRequests.current.add(id);
          }
          currentJobId = id;
          jobHandlesRef.current.set(id, handle);
          setJobsMap(prev => {
            const next = { ...prev };
            if (prior) delete next[prior];
            next[id] = {
              jobId: id, operationId: handle.operationId,
              lensId: typeof params.lens_id === 'string' ? params.lens_id : undefined,
              task, course: typeof params.course === 'string' ? params.course : undefined,
              label, phase: starting ? 'starting' : prev[prior]?.phase === 'cancel_requested' ? 'cancel_requested' : 'accepted',
              isIndexJob: isIndexTask, hasBridge: Boolean(onOfflineBridge), startedAt,
              deltaText: '', progress: null,
            };
            return next;
          });
        };
        // A replay may contain a checkpoint per page. Each jobs.set synchronously
        // notifies the activity island and import drawer. Paint the latest only.
        const publishStatus = (status?: JobStatus) => {
          const frame = status ?? pendingStatus;
          const progress = frame?.progress ?? pendingStatus?.progress;
          pendingStatus = undefined;
          progressFrame = undefined;
          if (!frame || settled || !currentJobId) return;
          setJobsMap(prev => {
            const job = prev[currentJobId];
            if (!job) return prev;
            return {
              ...prev,
              [currentJobId]: {
                ...job, stage: frame.stage ?? job.stage,
                phase: jobPhase(frame, job.phase),
                progress: progress ?? job.progress,
                evidence_hops: frame.evidence_hops ?? job.evidence_hops,
              },
            };
          });
        };
        pending.current.add(detach);
        signal?.addEventListener('abort', detach, { once: true });
        startModelJob<T>(
          task,
          params,
          {
            onStatus: status => {
              if (settled || !currentJobId) return;
              if (isIndexTask && status.state === 'running' && status.progress && !status.paused && !status.pause_requested) {
                pendingStatus = status;
                progressFrame ??= requestAnimationFrame(() => publishStatus());
                return;
              }
              // Control receipts must still take effect in a background tab.
              if (progressFrame !== undefined) cancelAnimationFrame(progressFrame);
              publishStatus(status);
            },
            onDelta: (chunk, replace) => { if (!settled) pacer.push(chunk, replace); },
            onDone: (result) => {
              if (settled) return;
              const canvasWarning = task === 'logic_canvas_generate' && canvasGenerationWarning(result, lang === 'zh');
              if (canvasWarning) toast.warning(canvasWarning);
              if (canvasWarning || (isIndexTask && (result as IngestStats)?.index?.published === false)) {
                try { onDone?.(result); }
                finally { finish(result); }
                return;
              }
              playSound('crystal', true);
              if (doneTimerRef.current) window.clearTimeout(doneTimerRef.current);
              setLastCompletedJob({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                label,
                tone: 'good',
                at: Date.now(),
              });
              doneTimerRef.current = window.setTimeout(() => {
                setLastCompletedJob(null);
              }, 3800);
              try { onDone?.(result); }
              finally { finish(result); }
            },
            onCancelled: () => {
              if (settled) return;
              const bridge = bridgeRequests.current.has(currentJobId);
              finish(null);
              if (bridge) onOfflineBridge?.();
              else toast.info(lang === 'zh' ? '后台任务已取消' : 'Job cancelled');
            },
            onError: (err, result) => {
              if (settled) return;
              // Legacy views use result.code / keep_draft to preserve work
              // after a server rejection. Do not turn it into a success toast.
              if (result !== undefined && result !== null) {
                toast.error(err.message);
                finish(result);
                return;
              }
              toast.error(err.message);
              finish(null);
            },
          },
          { isIndexJob: isIndexTask, signal, existingJob, onPending: h => register(h, true),
            operationId: typeof params.operation_id === 'string' ? params.operation_id : undefined },
        )
          .then(handle => register(handle))
          .catch((err) => {
            if (!settled && !signal?.aborted) toast.error(err instanceof Error ? err.message : String(err));
            finish(null);
          });
      });
    },
    [removeJob, lang],
  );

  const runIndexJob = useCallback(
    async (
      task: 'ingest' | 'sync' | 'index' | 'paper_split',
      params: Record<string, unknown>,
      label: string,
      onDone?: (result: IngestStats & PaperSplitResult) => void,
      signal?: AbortSignal,
    ) => {
      return runAsyncJob<IngestStats & PaperSplitResult>(task, params, label, onDone, undefined, signal);
    },
    [runAsyncJob],
  );

  // Reattach to the original server job, including a paused import that may
  // not have created a course yet. Never replay a start POST on page reload.
  const reconnect = useCallback(async (done: (course: string, result: IngestStats) => void, signal: AbortSignal) => {
    const { jobs } = await apiPost<{ jobs: Array<{ job: string; course: string; task: string; operation_id?: string }> }>('active_jobs');
    for (const { job, task, course, operation_id } of jobs) {
      if (signal.aborted || !INDEX_TASK_NAMES.has(task) || jobHandlesRef.current.has(job)) continue;
      void runAsyncJob<IngestStats>(task, { course, operation_id }, (lang === 'zh' ? '接续处理 · ' : 'Resuming · ') + course,
        result => done(course, result), undefined, undefined, job);
    }
  }, [lang, runAsyncJob]);

  return { handlePauseJob, handleResumeJob, handleCancelJob, handleOfflineBridgeFromIsland,
    runAsyncJob, runIndexJob, completeSet, resetJobs, reconnect };
}
