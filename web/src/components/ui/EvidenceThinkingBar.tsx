import { memo, useEffect, useMemo, useState } from 'react';
import { FileText, GitFork, Square } from 'lucide-react';
import { MASCOT_ASSETS } from '@/lib/assets';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import type { EvidenceHop, Lang } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ThinkingBar } from '@/components/ui/PromptKit';
import { StreamMarkdown } from '@/components/ui/StreamMarkdown';

type EnrichedHop = EvidenceHop & {
  filename?: string;
  num?: number;
  title?: string;
  quote?: string;
};

function formatHopLabel(h: EnrichedHop, lang: Lang): string {
  const zh = lang === 'zh';
  const isCore = h.authority === 'T0_final_review' || h.tier === 'T0';
  const roleLabel = h.hop === 2
    ? (zh ? '先修关联' : 'Prerequisite')
    : isCore
      ? (zh ? '核心资料' : 'Core material')
      : (zh ? '主要依据' : 'Primary source');

  const pagePart = h.filename && typeof h.num === 'number'
    ? `${h.filename} ${zh ? `第 ${h.num} 页` : `p.${h.num}`}`
    : typeof h.num === 'number'
      ? (zh ? `第 ${h.num} 页` : `p.${h.num}`)
      : h.filename
        ? h.filename
        : h.title
          ? h.title
          : (zh ? '课程原页' : 'Source page');

  return `${roleLabel} · ${pagePart}`;
}

export const EvidenceHopsBar = memo(function EvidenceHopsBar({
  hops,
  onOpenPage,
  lang = 'zh',
  className,
}: {
  hops?: EnrichedHop[];
  onOpenPage?: (pageId: number, cite?: string) => void;
  lang?: Lang;
  className?: string;
}) {
  if (!hops || hops.length === 0) return null;
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)} data-testid="evidence-hops-bar">
      {hops.map((h, i) => {
        const isT0Auth = h.authority === 'T0_final_review' || h.tier === 'T0';
        const label = formatHopLabel(h, lang);
        return (
          <button
            key={`${h.hop}-${h.page_id}-${i}`}
            type="button"
            title={h.quote || label}
            onClick={() => onOpenPage?.(h.page_id)}
            className={cn(
              'nw-cite-pill inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium cursor-pointer transition-colors',
              h.hop === 1 && isT0Auth
                ? 'cc-tier-t0'
                : h.hop === 2
                  ? 'border border-[var(--accent)]/35 bg-[var(--tint)]/65 text-[var(--accent)]'
                  : 'cc-tier-t2',
            )}
          >
            {h.hop === 2 ? <GitFork className="size-3" /> : <FileText className="size-3" />}
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
});

/**
 * Isolated SSE thinking indicator subscribing strictly to matching job(s).
 * Shows real-time human-readable evidence progress and smooth streaming markdown tail (#88).
 */
export const EvidenceThinkingBar = memo(function EvidenceThinkingBar({
  course,
  jobId,
  tasks,
  onOpenPage,
  onCancel,
  lang = 'zh',
  className,
}: {
  course: string;
  jobId?: string;
  tasks: readonly string[];
  onOpenPage?: (pageId: number, cite?: string) => void;
  onCancel?: (jobId: string) => void;
  lang?: Lang;
  className?: string;
}) {
  const { jobs } = useWorkspace();
  const allJobs = useStore(jobs);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeJob = useMemo(() => {
    const list = Object.values(allJobs);
    return (
      list.find(
        (j) =>
          (jobId === undefined || jobId === j.jobId) &&
          (j.phase === 'running' || j.phase === 'streaming') &&
          (!j.course || j.course === course) &&
          tasks.includes(j.task),
      ) ?? null
    );
  }, [allJobs, course, tasks, jobId]);

  useEffect(() => {
    if (!activeJob) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeJob?.jobId]);

  if (!activeJob) return null;

  const elapsedSec = Math.max(0, Math.floor((nowMs - activeJob.startedAt) / 1000));
  const elapsedLabel = `${String(Math.floor(elapsedSec / 60)).padStart(2, '0')}:${String(elapsedSec % 60).padStart(2, '0')}`;

  const stageText =
    activeJob.stage === 'evidence'
      ? lang === 'zh'
        ? '正在核对课件原页与关联先修资料…'
        : 'Checking source pages and prerequisites…'
      : activeJob.label;

  return (
    <div
      data-testid="evidence-thinking-bar"
      className={cn(
        'nw-card rounded-2xl border border-[var(--accent)]/35 bg-[var(--tint)]/28 p-3.5 space-y-2.5',
        className,
      )}
    >
      <div className="flex items-center gap-2.5">
        <img
          src={MASCOT_ASSETS.thinking}
          alt=""
          width={24}
          height={24}
          loading="lazy"
          decoding="async"
          className="size-6 shrink-0 rounded-lg object-contain"
        />
        <ThinkingBar text={stageText} className="flex-1 min-w-0" />
        <span className="shrink-0 rounded-full bg-[var(--side)] px-2 py-0.5 font-mono text-[10px] text-[var(--mute)] cc-tabular">
          {elapsedLabel}
        </span>
        {onCancel ? (
          <button
            type="button"
            data-testid="lens-runner-cancel-btn"
            onClick={() => onCancel(activeJob.jobId)}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--danger)]/40 bg-[var(--danger-tint)]/75 px-2.5 py-1 text-[11px] font-semibold text-[var(--danger)] hover:brightness-95 cursor-pointer"
          >
            <Square className="size-2.5 fill-current" />
            <span>{lang === 'zh' ? '取消' : 'Cancel'}</span>
          </button>
        ) : null}
      </div>

      {activeJob.evidence_hops?.length ? (
        <EvidenceHopsBar hops={activeJob.evidence_hops} onOpenPage={onOpenPage} lang={lang} />
      ) : null}

      {activeJob.deltaText ? (
        <div className="rounded-xl border border-[var(--line)]/70 bg-[var(--card)]/90 px-3.5 py-2.5 cc-reading-column">
          <StreamMarkdown
            content={activeJob.deltaText}
            streaming
            onOpenPage={onOpenPage}
            lang={lang}
            className="text-sm"
          />
        </div>
      ) : null}
    </div>
  );
});
