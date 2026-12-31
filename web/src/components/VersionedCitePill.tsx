import { useMemo, useState } from 'react';
import { AlertTriangle, BookOpen, CheckCircle2, ChevronDown, FileText, Loader2 } from 'lucide-react';
import { studyApi, type SourceLocator, type SourceReference } from '@/lib/api';
import {
  citationMatchBadge,
  formatReadableSourceParts,
  groupAndDedupeCitations,
  toSourceLocator,
} from '@/lib/tutorStudio';
import type { Lang } from '@/lib/types';
import { cn } from '@/lib/utils';
import { toast } from '@/components/ui/sonner';

export interface VersionedCitePillProps {
  course: string;
  scopeId?: string;
  reference: SourceReference | SourceLocator;
  lang?: Lang;
  onVerifiedOpen: (verifiedRef: SourceReference) => void;
  /** Render only the page number + match badge (used inside grouped-by-file drawers). */
  compactPageOnly?: boolean;
  className?: string;
}

/**
 * Clickable versioned citation pill (#42, #88).
 * Always re-verifies via `studyApi.resolveSource(course, reference, scopeId)` before jumping.
 * Never truncates the `p.N` / `第 N 页` suffix — only the document stem truncates cleanly.
 */
export function VersionedCitePill({
  course,
  scopeId,
  reference,
  lang = 'zh',
  onVerifiedOpen,
  compactPageOnly = false,
  className,
}: VersionedCitePillProps) {
  const [verifying, setVerifying] = useState(false);
  const [resolved, setResolved] = useState<SourceReference | null>(null);
  const [failedVerify, setFailedVerify] = useState(false);
  const zh = lang === 'zh';

  const current = resolved ?? reference;
  const badge = failedVerify
    ? { match: 'unverified' as const, label: zh ? '已变更/未核实' : 'Stale / Unverified' }
    : citationMatchBadge(current, lang);
  const parts = formatReadableSourceParts(current, lang);
  const quotePreview = (current.quote ?? '').trim();

  async function handleClick() {
    if (verifying) return;
    if (!current.source_revision) {
      setFailedVerify(true);
      toast.warning(
        zh
          ? '该历史引用缺少版本锚点，无法核实原句位置。'
          : 'This legacy citation has no version anchor and cannot be verified.',
      );
      return;
    }
    setVerifying(true);
    try {
      const fresh = await studyApi.resolveSource(course, toSourceLocator(current), scopeId || undefined);
      setResolved(fresh);
      if (fresh.verified === true) {
        setFailedVerify(false);
        onVerifiedOpen(fresh);
      } else {
        setFailedVerify(true);
        toast.warning(
          zh
            ? '原页内容已变动或不可访问，未自动替换为其他版本。'
            : 'The cited passage changed or is unavailable; stale versions are not substituted.',
        );
      }
    } catch {
      setFailedVerify(true);
      toast.warning(
        zh
          ? '此引用对应旧版本或受限页面，无法核验原句，未做模糊替代。'
          : 'This citation belongs to an older or restricted version and cannot be opened.',
      );
    } finally {
      setVerifying(false);
    }
  }

  return (
    <button
      type="button"
      className={cn('nw-cite-pill', className)}
      data-match={badge.match}
      data-verified={badge.match !== 'unverified' ? 'true' : 'false'}
      data-testid="versioned-cite-pill"
      disabled={verifying}
      aria-label={`${parts.fullLabel} · ${badge.label}`}
      title={quotePreview ? `${parts.fullLabel}\n“${quotePreview}”` : parts.fullLabel}
      onClick={() => void handleClick()}
    >
      {verifying ? (
        <Loader2 className="size-3 animate-spin shrink-0" aria-hidden />
      ) : badge.match === 'unverified' ? (
        <AlertTriangle className="size-3 shrink-0" aria-hidden />
      ) : badge.match === 'exact' ? (
        <CheckCircle2 className="size-3 shrink-0" aria-hidden />
      ) : (
        <FileText className="size-3 shrink-0" aria-hidden />
      )}
      {compactPageOnly && parts.pageLabel ? (
        <span className="shrink-0 tabular-nums font-semibold">{parts.pageLabel}</span>
      ) : parts.pageLabel ? (
        <>
          <span className="truncate max-w-[16ch]">{parts.docLabel}</span>
          <span className="shrink-0 tabular-nums font-semibold">{parts.pageLabel}</span>
        </>
      ) : (
        <span className="truncate max-w-[22ch]">{parts.docLabel}</span>
      )}
      <span className="opacity-75 text-[10px] shrink-0">· {badge.label}</span>
    </button>
  );
}

export type CitationItemLike = Partial<SourceReference> & {
  page_id: number;
  cite?: string;
  quote?: string;
  filename?: string;
  num?: number;
};

export interface CitationPillGroupProps {
  course: string;
  scopeId?: string;
  citations: readonly CitationItemLike[];
  lang?: Lang;
  label?: string;
  maxInline?: number;
  testId?: string;
  onVerifiedOpen: (verifiedRef: SourceReference) => void;
  onLegacyOpen?: (pageId: number, cite?: string, quote?: string) => void;
  className?: string;
}

/**
 * Deduplicated, file-grouped collapsible citation bar.
 * - Never renders a wall of 20-30 identical chips.
 * - Keeps page numbers (`p.N` / `第 N 页`) always visible.
 * - Shows at most 1 compact row (up to `maxInline` pills, or 2 pills + summary toggle when > `maxInline`)
 *   and smoothly expands into file-grouped rows on click.
 */
export function CitationPillGroup({
  course,
  scopeId,
  citations,
  lang = 'zh',
  label,
  maxInline = 3,
  testId = 'citation-pill-group',
  onVerifiedOpen,
  onLegacyOpen,
  className,
}: CitationPillGroupProps) {
  const zh = lang === 'zh';
  const [expanded, setExpanded] = useState(false);

  const grouped = useMemo(() => groupAndDedupeCitations(citations, lang), [citations, lang]);

  if (grouped.totalCount === 0) return null;

  const needsCollapse = grouped.totalCount > maxInline;
  const previewCount = needsCollapse ? Math.min(2, maxInline) : grouped.totalCount;
  const previewItems = grouped.flat.slice(0, previewCount);

  const renderItem = (
    item: (typeof grouped.flat)[number],
    idx: number,
    compactPageOnly = false,
  ) => {
    const ref = item.ref;
    if (ref.source_revision) {
      return (
        <VersionedCitePill
          key={`${ref.page_id}-${ref.span?.start ?? idx}-${idx}`}
          course={course}
          scopeId={scopeId}
          reference={ref as SourceReference}
          lang={lang}
          compactPageOnly={compactPageOnly}
          onVerifiedOpen={onVerifiedOpen}
        />
      );
    }
    const { docLabel, pageLabel, fullLabel } = item.parts;
    return (
      <button
        type="button"
        key={`${ref.page_id}-${idx}`}
        className="nw-cite-pill"
        data-match="page"
        title={ref.quote ? `${fullLabel}\n“${ref.quote}”` : fullLabel}
        aria-label={fullLabel}
        onClick={() => onLegacyOpen?.(ref.page_id, ref.cite, ref.quote?.slice(0, 72))}
      >
        <FileText className="size-3 shrink-0" aria-hidden />
        {compactPageOnly && pageLabel ? (
          <span className="shrink-0 tabular-nums font-semibold">{pageLabel}</span>
        ) : pageLabel ? (
          <>
            <span className="truncate max-w-[16ch]">{docLabel}</span>
            <span className="shrink-0 tabular-nums font-semibold">{pageLabel}</span>
          </>
        ) : (
          <span className="truncate max-w-[22ch]">{docLabel}</span>
        )}
      </button>
    );
  };

  const summaryText = grouped.verifiedCount > 0
    ? (zh ? `原句出处 · ${grouped.totalCount} 处已核` : `Sources · ${grouped.totalCount} verified`)
    : (zh ? `原页出处 · ${grouped.totalCount} 处` : `Sources · ${grouped.totalCount}`);

  return (
    <div className={cn('w-full', className)} data-testid={testId}>
      <div className="flex flex-wrap items-center gap-1.5">
        {label && (
          <span className="tb-cite-label shrink-0">
            <BookOpen size={13} aria-hidden />
            {label}
          </span>
        )}
        {!expanded && previewItems.map((item, idx) => renderItem(item, idx, false))}
        {needsCollapse && (
          <button
            type="button"
            data-testid="citation-group-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="nw-cite-pill"
            data-match="related"
          >
            <span>{expanded ? (zh ? `收起出处（${grouped.totalCount} 处）` : `Hide sources (${grouped.totalCount})`) : summaryText}</span>
            <ChevronDown
              size={13}
              aria-hidden
              className={cn('shrink-0 transition-transform duration-(--motion-quick)', expanded && 'rotate-180')}
            />
          </button>
        )}
      </div>

      {needsCollapse && expanded && (
          <div className="nw-cite-group-drawer nw-swap-in" data-testid="citation-group-drawer">
            {grouped.groups.map((fileGroup) => (
              <div key={fileGroup.key} className="nw-cite-file-row">
                <div className="nw-cite-file-head">
                  <span className="truncate" title={fileGroup.docLabel}>{fileGroup.docLabel}</span>
                  <span className="text-[11px] font-medium text-[var(--mute)] shrink-0 tabular-nums">
                    {zh ? `${fileGroup.items.length} 页` : `${fileGroup.items.length} page(s)`}
                  </span>
                </div>
                <div className="nw-cite-file-pills">
                  {fileGroup.items.map((item, idx) => renderItem(item, idx, true))}
                </div>
              </div>
            ))}
          </div>
      )}
    </div>
  );
}
