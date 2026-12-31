import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowRight, BookOpenCheck, Camera, Check, ChevronDown, Clock3, Layers,
  LibraryBig, Lock, Pause, Play, Settings2, ShieldAlert, Square, Unplug,
} from 'lucide-react';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import { PrismProgressBar } from '@/components/ui/PrismPrimitives';
import type { TeacherConnection } from '@/lib/api';
import type { Lang } from '@/lib/types';
import type { useJobController } from '@/lib/useJobController';
import { formatClock } from '@/lib/utils';
import { usePopoverPresence } from '@/lib/prismMotion';
import { stageLabel } from '@/lib/i18n';
import { progressLabel } from '@/lib/jobLifecycle';

type Props = {
  lang: Lang;
  locked: boolean;
  live?: boolean;
  model?: string;
  modelReady?: boolean;
  connection?: TeacherConnection | null;
  hasCourse?: boolean;
  courseName?: string;
  due: number;
  remediation: number;
  controller: ReturnType<typeof useJobController>;
  onExam: () => void;
  onReview: (tab: 'fsrs' | 'remediation') => void;
  onVision?: () => void;
  onMaterials?: () => void;
  onModel: () => void;
  open: boolean;
  toggle: () => void;
};

type ApertureState = 'idle' | 'active' | 'done' | 'warn' | 'exam';

function OpticalAperture({
  state,
  size = 'md',
  testId,
}: {
  state: ApertureState;
  size?: 'xs' | 'sm' | 'md';
  testId?: string;
}) {
  return (
    <span
      className={`nw-aperture nw-aperture--${size}`}
      data-state={state}
      data-testid={testId}
      aria-hidden="true"
    >
      <span className="nw-aperture-halo" />
      <span className="nw-aperture-ring" />
      <span className="nw-aperture-core" />
      <span className="nw-aperture-iris" />
    </span>
  );
}

// Stream and evidence updates only affect the lesson itself.
function useJobHeaders() {
  const { jobs } = useWorkspace();
  const snapshot = useMemo(() => {
    let last = Object.values(jobs.get());
    return () => {
      const rows = Object.values(jobs.get());
      if (rows.length !== last.length || rows.some((row, i) => {
        const prev = last[i];
        return row.jobId !== prev.jobId || row.phase !== prev.phase || row.progress !== prev.progress || row.stage !== prev.stage;
      })) last = rows;
      return last;
    };
  }, [jobs]);
  return useSyncExternalStore(jobs.subscribe, snapshot, snapshot);
}

function useDueFlash(due: number) {
  const previous = useRef(due);
  const timer = useRef<number | undefined>(undefined);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    const prev = previous.current;
    previous.current = due;
    if (due <= prev) return;
    window.clearTimeout(timer.current);
    setFlash(true);
    timer.current = window.setTimeout(() => setFlash(false), 3600);
  }, [due]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return flash;
}

/**
 * Honest connection status summary inside the expanded cockpit (#100).
 * Never collapses binary detection or reachability into a blanket "AI ready" claim.
 */
function honestPanelStatus(
  connection: TeacherConnection | null | undefined,
  model: string | undefined,
  zh: boolean,
): { text: string; tone: 'ok' | 'warn' | 'neutral' } {
  if (connection) {
    if (connection.turn_ready) {
      return {
        text: zh ? '最近已实际授课' : 'Verified on real turn',
        tone: 'ok',
      };
    }
    if (connection.last_error) {
      return {
        text: zh ? '最近连接存在异常' : 'Last connection failed',
        tone: 'warn',
      };
    }
    if (connection.protocol_ok) {
      return {
        text: zh ? '协议通过 · 尚未实测授课' : 'Protocol OK · Turn unverified',
        tone: 'neutral',
      };
    }
    if (connection.connection_reachable) {
      return {
        text: zh ? '连接可达 · 协议未验' : 'Reachable · Unverified',
        tone: 'neutral',
      };
    }
    if (connection.config_saved) {
      return {
        text: zh ? '配置已保存 · 待验证' : 'Config saved · Untested',
        tone: 'neutral',
      };
    }
    if (connection.binary_detected) {
      return {
        text: zh ? '仅检测到本机工具' : 'Local CLI detected only',
        tone: 'neutral',
      };
    }
    return {
      text: zh ? '未配置外部 AI' : 'No external AI configured',
      tone: 'neutral',
    };
  }
  if (model?.startsWith('AI ')) {
    return {
      text: model.replace(/^AI 老师 · /, 'AI '),
      tone: 'neutral',
    };
  }
  return {
    text: zh ? '长任务空闲' : 'No active jobs',
    tone: 'neutral',
  };
}

export function DynamicIsland({
  lang, locked, live, model, connection, hasCourse, courseName, due, remediation,
  controller, onExam, onReview, onVision, onMaterials, onModel, open, toggle,
}: Props) {
  const ui = useWorkspace();
  const zh = lang === 'zh';
  const remaining = useStore(ui.clock.remaining);
  const lesson = useStore(ui.liveStatus);
  const jobs = useJobHeaders();
  const showPanel = usePopoverPresence(open);
  const done = useStore(ui.completion);
  const dueFlash = useDueFlash(due + remediation);
  const { handlePauseJob, handleResumeJob, handleCancelJob, handleOfflineBridgeFromIsland } = controller;

  const runningJobs = jobs.filter(job => job.phase !== 'paused');
  const running = runningJobs.length > 0;
  const visibleDueFlash = dueFlash && due + remediation > 0;

  // Strictly focused on active long-running jobs & calm optical presence (#100).
  const mood = locked ? 'exam'
    : running || live ? 'active'
    : jobs.length ? 'paused'
    : done ? 'done'
    : visibleDueFlash ? 'due'
    : 'idle';

  const apertureState: ApertureState =
    mood === 'active' ? 'active'
      : mood === 'exam' ? 'exam'
        : mood === 'paused' || mood === 'due' ? 'warn'
          : mood === 'done' ? 'done'
            : 'idle';

  const idleLabel = zh ? '奶蛙引擎' : 'NaiWa Engine';

  const status = locked ? (zh ? '闭卷进行中' : 'Exam in progress')
    : live ? lesson?.label || (zh ? '正在准备课堂' : 'Preparing lesson')
    : jobs.length > 1 ? (zh ? `${jobs.length} 项后台任务` : `${jobs.length} background jobs`)
    : jobs[0] ? jobs[0].label
    : done ? (done.kind === 'set' ? (zh ? '本组完成' : 'Set complete') : (zh ? '已完成' : 'Completed'))
    : visibleDueFlash ? (zh ? `${due + remediation} 项待复习` : due + remediation === 1 ? '1 review due' : `${due + remediation} reviews due`)
    : idleLabel;

  const headline = open && mood === 'idle' ? (zh ? '长任务中心' : 'Activity center') : status;

  // Keep collapsed subline honest & job-centric; never impersonate a connection dot.
  const subline = mood === 'active' && live ? lesson?.elapsed
    : (mood === 'active' || mood === 'paused') && jobs[0] ? (
      jobs[0].phase === 'paused'
        ? (zh ? '已暂停' : 'Paused')
        : jobs[0].progress && jobs[0].progress.total > 0
          ? `${jobs[0].progress.current} / ${jobs[0].progress.total}`
          : (jobs[0].progress?.stage || jobs[0].stage)
            ? stageLabel((jobs[0].progress?.stage || jobs[0].stage) as string, lang)
            : (zh ? '处理中' : 'Running')
    )
    : mood === 'idle' ? (
      hasCourse ? (zh ? '离线讲义可用' : 'Courseware ready') : (zh ? '静默待命' : 'Idle')
    )
    : undefined;

  const panelStatus = locked
    ? { text: zh ? '闭卷锁屏中' : 'Closed exam', tone: 'warn' as const }
    : live
      ? { text: status, tone: 'ok' as const }
      : jobs.length > 0
        ? {
            text: running
              ? (zh ? `${runningJobs.length} 项长任务运行中` : `${runningJobs.length} active job(s)`)
              : (zh ? '后台任务已暂停' : 'Background job paused'),
            tone: running ? ('ok' as const) : ('warn' as const),
          }
        : honestPanelStatus(connection, model, zh);

  const courseCue = hasCourse
    ? (zh ? '离线讲义可用' : 'Courseware ready')
    : (zh ? '待导入课程' : 'No course open');

  const routeSummary = connection?.provider
    ? `${connection.provider}${connection.model ? ` · ${connection.model}` : ''}`
    : (model || (zh ? '查看五态连接与模型路由' : 'View 5-state connection & routes'));

  return (
    <div
      className="nw-activity"
      data-testid="dynamic-island"
      data-menu="jobs"
      data-mood={mood}
      data-open={open}
    >
      <button
        type="button"
        className="nw-island-trigger"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={open ? 'nw-island-panel' : undefined}
        aria-label={jobs.length ? (zh ? '后台长任务' : 'Background jobs') : (zh ? '奶蛙引擎与后台任务' : 'NaiWa engine and background jobs')}
      >
        <OpticalAperture state={apertureState} size="md" testId="island-aperture" />
        <span
          className="nw-island-label"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid={mood === 'done' ? 'island-done-pill' : undefined}
        >
          <span key={mood}>{headline}</span>
          {subline && <small title={subline}>{subline}</small>}
        </span>
        {mood === 'done' ? <Check aria-hidden />
          : mood === 'active' ? <span className="nw-island-wave" aria-hidden><i /><i /><i /></span>
          : null}
        <ChevronDown className="nw-island-chevron" aria-hidden />
      </button>
      {remaining !== null && (
        <button
          type="button"
          data-testid="island-mock-timer"
          onClick={onExam}
          className={'nw-pill ' + (remaining < 300 ? 'urgent' : '')}
          title={zh ? '返回考场' : 'Return to exam'}
        >
          {locked ? <Lock /> : <Clock3 />}<span className="nw-time" data-testid="mock-countdown">{formatClock(remaining)}</span>
        </button>
      )}
      {showPanel && (
        <section
          inert={!open}
          id="nw-island-panel"
          className="nw-popover nw-jobs"
          data-testid="island-live-panel"
          aria-label={zh ? '奶蛙 · 长任务中心' : 'NaiWa · Activity center'}
        >
          <div className="nw-jobs-body">
            <div className="nw-island-status-bar">
              <span className="nw-island-status-pill" data-tone={panelStatus.tone}>
                {panelStatus.text}
              </span>
              <span className="nw-island-course-cue" title={courseName || courseCue}>
                <BookOpenCheck size={13} aria-hidden />
                {jobs.length > 0
                  ? (zh ? `${jobs.length} 项任务` : `${jobs.length} job(s)`)
                  : courseCue}
              </span>
            </div>

            {locked && <button type="button" className="nw-btn quiet" onClick={onExam}>
              <Lock />{zh ? '返回考场' : 'Return to exam'}<ArrowRight />
            </button>}
            {live && (
              <div className="nw-island-live">
                <OpticalAperture state="active" size="xs" />
                <div className="nw-island-live-copy">
                  <strong>{[status, lesson?.elapsed].filter(Boolean).join(' · ')}</strong>
                  <PrismProgressBar value={65} max={100} tone="prism" thin indeterminate />
                </div>
              </div>
            )}
            {jobs.map(job => {
              const id = job.jobId;
              const paused = job.phase === 'paused';
              const phase = job.phase === 'starting' ? (zh ? '等待受理' : 'Awaiting receipt')
                : job.phase === 'accepted' ? (zh ? '已受理' : 'Accepted')
                : job.phase === 'pause_requested' ? (zh ? '等待暂停确认' : 'Pause requested')
                : job.phase === 'cancel_requested' ? (zh ? '停止请求已收到，等待任务结束' : 'Stop requested, awaiting completion')
                : job.phase === 'committing' ? (zh ? '正在保存结果' : 'Committing')
                : paused ? (zh ? '已暂停' : 'Paused') : progressLabel(job.progress, lang);
              const stage = job.progress?.stage || job.stage;
              const hasTotal = Boolean(job.progress && job.progress.total > 0);
              const pct = hasTotal ? Math.round((job.progress!.current / job.progress!.total) * 100) : null;
              return <div key={id} className="nw-island-job">
                <div className="nw-island-job-head">
                  <strong>{job.label}</strong>
                  {pct !== null && <span className="nw-island-job-pct">{pct}%</span>}
                </div>
                <p>{phase || (stage && stageLabel(stage, lang))}
                  {job.operationId && <span title={job.operationId}> · #{job.operationId.slice(0, 8)}</span>}
                  {hasTotal ? ' · ' + job.progress!.current + ' / ' + job.progress!.total : null}</p>
                <PrismProgressBar
                  value={hasTotal ? job.progress!.current : 40}
                  max={hasTotal ? job.progress!.total : 100}
                  tone={paused ? 'warn' : 'prism'}
                  indeterminate={!hasTotal && !paused}
                  thin
                />
                <div className="nw-actions">
                  {job.isIndexJob && <button type="button" className="nw-btn" data-testid={paused ? 'island-resume-btn' : 'island-pause-btn'}
                    onClick={() => void (paused ? handleResumeJob(id) : handlePauseJob(id))}>
                    {paused ? <Play /> : <Pause />}{paused ? (zh ? '继续' : 'Resume') : (zh ? '暂停' : 'Pause')}</button>}
                  {job.hasBridge && <button type="button" className="nw-btn" data-testid="island-bridge-btn" onClick={() => void handleOfflineBridgeFromIsland(id)}>
                    <Unplug />{zh ? '转离线' : 'Offline'}</button>}
                  <button type="button" className="nw-btn" data-testid="island-cancel-btn" onClick={() => void handleCancelJob(id)}>
                    <Square />{zh ? '取消' : 'Cancel'}</button>
                </div>
              </div>;
            })}
            {!locked && (
              <div className="nw-island-links">
                <button type="button" className="nw-island-model-btn" data-testid="island-model-switch" onClick={onModel} title={routeSummary}>
                  <Settings2 />
                  <span className="nw-island-model-meta">
                    <small>{zh ? 'AI 老师连接与路由' : 'AI teacher & routing'}</small>
                    <span className="nw-island-model">{routeSummary}</span>
                  </span>
                  <span className="nw-island-switch-tag">{zh ? '设置' : 'Setup'}</span>
                  <ArrowRight />
                </button>
                {(onVision || onMaterials) && (
                  <div className="nw-cockpit-grid">
                    {onVision && (
                      <button type="button" className="nw-cockpit-tile" data-testid="island-jump-vision" onClick={onVision}>
                        <Camera />
                        <span>{zh ? '识图解题' : 'Vision solver'}</span>
                      </button>
                    )}
                    {onMaterials && (
                      <button type="button" className="nw-cockpit-tile" data-testid="island-jump-materials" onClick={onMaterials}>
                        <LibraryBig />
                        <span>{zh ? '课程资料' : 'Materials'}</span>
                      </button>
                    )}
                  </div>
                )}
                {due > 0 && <button type="button" onClick={() => onReview('fsrs')}>
                  <Layers /><span>{zh ? '到期复习' : 'Due cards'}</span><b>{due}</b><ArrowRight />
                </button>}
                {remediation > 0 && <button type="button" onClick={() => onReview('remediation')}>
                  <ShieldAlert /><span>{zh ? '卡壳补救' : 'Remediation'}</span><b>{remediation}</b><ArrowRight />
                </button>}
              </div>
            )}
            {!locked && !live && !jobs.length && !due && !remediation && (
              <p className="nw-island-footnote">
                {zh
                  ? '顶部仅汇总长任务（流式讲解、识图解析与资料索引）；下一条消息的实际模型与去向显示在输入框旁。'
                  : 'Long-running jobs appear here; the next turn’s actual model and destination appear beside the composer.'}
              </p>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
