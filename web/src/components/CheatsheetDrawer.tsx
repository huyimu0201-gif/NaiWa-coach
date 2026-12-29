import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BookOpen,
  Download,
  FileCode2,
  FileText,
  Layers,
  Loader2,
  Printer,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { VaulDrawerShell } from '@/components/ui/VaulDrawerShell';
import {
  apiPost,
  downloadAnkiPackage,
  downloadObsidianPackage,
  downloadSnapshot,
  getMediaUrl,
} from '@/lib/api';
import { CitationScope, type OpenSource } from '@/lib/citationScope';
import { mistakeTagLabel } from '@/lib/i18n';
import type { CheatsheetItem, CheatsheetPreviewResponse, CheatsheetResponse, Lang } from '@/lib/types';
import { cn } from '@/lib/utils';
import { CopyButton } from '@/components/ui/CopyButton';
import SourceCitation from '@/components/ui/SourceCitation';
import { StreamMarkdown } from '@/components/ui/StreamMarkdown';
import { toast } from '@/components/ui/sonner';

/**
 * Clean backend-escaped markdown markers (`\*\*foo\*\*` -> `**foo**`) so StreamMarkdown renders
 * real bold emphasis instead of literal asterisks, while stripping stray unbalanced `**`.
 */
export function normalizeCheatsheetMarkdown(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\\\*\\\*(.+?)\\\*\\\*/g, '**$1**')
    .replace(/\\\*(?!\s)(.+?)(?<!\s)\\\*/g, '*$1*')
    .replace(/\\_/g, '_')
    .replace(/\\`/g, '`')
    .replace(/\\\[/g, '[')
    .replace(/\\\]/g, ']');
}

/** Remove raw markdown emphasis markers (`**`, `__`, `` ` ``) from single-line headings/chips. */
export function stripRawMarkdownMarkers(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\\?\*\\?\*/g, '')
    .replace(/\\?_\\?_/g, '')
    .replace(/^#{1,6}\s+/, '')
    .trim();
}

function buildItemCopyText(item: CheatsheetItem, lang: Lang): string {
  const zh = lang === 'zh';
  const lines: string[] = [stripRawMarkdownMarkers(item.topic)];
  if (item.concept) lines.push(`${zh ? '核心概念' : 'Concept'}: ${stripRawMarkdownMarkers(item.concept)}`);
  if (item.rule) lines.push(`${zh ? '适用规则' : 'Rule'}: ${stripRawMarkdownMarkers(item.rule)}`);
  if (item.formula) lines.push(`${zh ? '公式' : 'Formula'}: ${item.formula}`);
  if (item.contrast) lines.push(`${zh ? '易混辨析' : 'Contrast'}: ${stripRawMarkdownMarkers(item.contrast)}`);
  if (item.essay) lines.push(`${zh ? '论述框架' : 'Essay'}: ${stripRawMarkdownMarkers(item.essay)}`);
  if (!item.concept && !item.rule && !item.formula && item.location) {
    lines.push(stripRawMarkdownMarkers(item.location));
  }
  if (item.cite) lines.push(item.cite);
  return lines.join('\n');
}

export interface CheatsheetDrawerProps {
  open: boolean;
  onClose: () => void;
  course: string;
  lang: Lang;
  onOpenPage?: OpenSource;
  onRunAsyncJob?: <T>(
    task: string,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: T) => void,
  ) => Promise<T | null>;
  onOpenSettings?: () => void;
}

export function CheatsheetDrawer({
  open,
  onClose,
  course,
  lang,
  onOpenPage,
  onRunAsyncJob,
  onOpenSettings,
}: CheatsheetDrawerProps) {
  const zh = lang === 'zh';
  const [sheetMode, setSheetMode] = useState<'closed' | 'open'>('closed');
  const [viewMode, setViewMode] = useState<'structured' | 'markdown'>('structured');
  const [indexFilter, setIndexFilter] = useState('');
  const requestKey = `${course}\0${sheetMode}\0${lang}`;
  const [sheetEntry, setSheetEntry] = useState<{
    key: string;
    course: string;
    data: CheatsheetResponse;
  } | null>(null);
  const reqSeqRef = useRef(0);
  const sheet = sheetEntry && sheetEntry.key === requestKey ? sheetEntry.data : null;
  const sheetCourse = sheetEntry && sheetEntry.key === requestKey ? sheetEntry.course : '';
  const [loading, setLoading] = useState(false);
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiNotice, setAiNotice] = useState<string>('');
  const [ankiBusy, setAnkiBusy] = useState(false);
  const [obsidianBusy, setObsidianBusy] = useState(false);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [needsFlashcards, setNeedsFlashcards] = useState(false);

  useEffect(() => {
    if (!open || !course) {
      setSheetEntry((prev) => (prev && prev.course !== course ? null : prev));
      return;
    }
    setNeedsFlashcards(false);
    setAiNotice('');
    setIndexFilter('');
    setSheetEntry((prev) => (prev && prev.key === requestKey ? prev : null));
    const seq = ++reqSeqRef.current;
    let cancelled = false;
    setLoading(true);
    apiPost<CheatsheetResponse>('cheatsheet', {
      course,
      mode: sheetMode,
      format: 'md',
      lang,
    })
      .then((res) => {
        if (!cancelled && seq === reqSeqRef.current) {
          setSheetEntry({ key: requestKey, course, data: res });
        }
      })
      .catch((err) => {
        if (!cancelled && seq === reqSeqRef.current) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled && seq === reqSeqRef.current) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
      reqSeqRef.current += 1;
    };
  }, [open, course, sheetMode, lang, requestKey]);

  const isAiGenerated = Boolean(sheet && sheet.provider && sheet.provider !== 'offline' && sheet.basis !== 'local');

  const handleAiGenerate = async (regenerate = false) => {
    if (!course || aiGenerating) return;
    setAiGenerating(true);
    setAiNotice('');
    const seq = ++reqSeqRef.current;
    try {
      const preview = await apiPost<CheatsheetPreviewResponse>('cheatsheet_preview', {
        course,
        mode: sheetMode,
        format: 'md',
        lang,
        regenerate,
      });
      if (seq !== reqSeqRef.current) return;
      if (!preview.available) {
        setAiNotice(
          zh
            ? '当前尚未配置可用 AI 模型，或课程缺少可读文本页。已为你保留本机整理视图；前往设置连接 AI 后即可一键提炼考前核心表与开卷索引。'
            : 'No AI model is configured or no readable text pages were found. Local notes remain available; connect an AI model in Settings to generate an AI sheet.',
        );
        return;
      }

      const examPointsCount = preview.material?.exam_points?.length ?? 0;
      const basisHint =
        preview.basis === 'explicit' && examPointsCount > 0
          ? (zh ? `按 ${examPointsCount} 条划定考点聚焦生成` : `Anchored to ${examPointsCount} exam point(s)`)
          : (zh ? '未检测到划定考点，按章节星级与题库权重自动排序生成' : 'Auto-prioritized by chapter stars & question weight');

      const params = {
        course,
        mode: sheetMode,
        format: 'md',
        lang,
        preview_token: preview.preview_token,
        regenerate,
      };
      const label =
        sheetMode === 'closed'
          ? (zh ? `AI 生成考前核心表 · ${course}` : `Generating exam core sheet · ${course}`)
          : (zh ? `AI 生成开卷索引 · ${course}` : `Generating open-book index · ${course}`);

      const res = onRunAsyncJob
        ? await onRunAsyncJob<CheatsheetResponse>('cheatsheet', params, label)
        : await apiPost<CheatsheetResponse>('cheatsheet', params);

      if (seq !== reqSeqRef.current || !res) return;
      setSheetEntry({ key: requestKey, course, data: res });
      if (res.warning) {
        setAiNotice(res.warning);
        toast.warning(res.warning);
      } else {
        setAiNotice(basisHint);
        toast.success(
          sheetMode === 'closed'
            ? (zh ? `已生成考前核心表（${basisHint}）` : 'Exam core sheet generated')
            : (zh ? `已生成开卷索引页（${basisHint}）` : 'Open-book index generated'),
        );
      }
    } catch (err) {
      if (seq === reqSeqRef.current) {
        const msg = err instanceof Error ? err.message : String(err);
        setAiNotice(msg);
        toast.error(msg);
      }
    } finally {
      if (seq === reqSeqRef.current) setAiGenerating(false);
    }
  };

  const downloadBlob = (content: string, ext: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${course}-${sheetMode}-cheatsheet.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
  };

  const handleDownloadHtml = async () => {
    try {
      const res = await apiPost<CheatsheetResponse>('cheatsheet', {
        course,
        mode: sheetMode,
        format: 'html',
        lang,
      });
      downloadBlob(res.content ?? '', 'html', 'text/html;charset=utf-8');
      toast.success(zh ? '已下载 HTML 速查表' : 'Downloaded HTML cheatsheet');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadAnki = async () => {
    setAnkiBusy(true);
    try {
      const status = await downloadAnkiPackage(course);
      if (status === 'no_cards') {
        setNeedsFlashcards(true);
        toast.info(
          zh
            ? '本课尚无可导出的闪卡，点击一键生成后再导出。'
            : 'No flashcards yet. Generate them first.',
        );
      } else {
        setNeedsFlashcards(false);
        toast.success(zh ? '已开始下载 Anki (.apkg)' : 'Anki (.apkg) download started');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAnkiBusy(false);
    }
  };

  const handleGenerateAndDownloadAnki = async () => {
    setAnkiBusy(true);
    try {
      await apiPost('flashcards', { course });
      const status = await downloadAnkiPackage(course);
      if (status === 'ok') {
        setNeedsFlashcards(false);
        toast.success(zh ? '已导出 .apkg，未学小节不会加入本机复习。' : 'Exported .apkg. Unstudied lessons stay out of local reviews.');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAnkiBusy(false);
    }
  };

  const handleDownloadObsidian = async () => {
    setObsidianBusy(true);
    try {
      await downloadObsidianPackage(course);
      toast.success(zh ? '已导出 Obsidian 双链库 (.zip)' : 'Exported Obsidian vault (.zip)');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setObsidianBusy(false);
    }
  };

  const handleDownloadSnapshot = async (scope: 'course' | 'all') => {
    setSnapshotBusy(true);
    try {
      await downloadSnapshot(scope === 'course' ? course : undefined);
      toast.success(
        scope === 'course'
          ? zh ? `已导出「${course}」单课快照 (.zip)` : 'Exported course snapshot'
          : zh ? '已导出整库快照 (.zip)' : 'Exported full library snapshot',
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSnapshotBusy(false);
    }
  };

  const items = sheet?.items ?? [];
  const filteredItems = useMemo(() => {
    const q = indexFilter.trim().toLocaleLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const hay = [
        item.topic,
        item.chapter,
        item.location,
        item.concept,
        item.rule,
        item.formula,
        item.contrast,
        item.essay,
        item.cite,
        ...(item.triggers ?? []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase();
      return hay.includes(q);
    });
  }, [items, indexFilter]);

  const hasStructured =
    items.length > 0 ||
    Boolean(sheet?.formulas?.length) ||
    Boolean(sheet?.confusion_matrix?.length) ||
    Boolean(sheet?.pitfalls?.length);

  const normalizedMarkdown = useMemo(
    () => normalizeCheatsheetMarkdown(sheet?.content ?? ''),
    [sheet?.content],
  );

  const basisBadgeText = sheet?.basis === 'explicit'
    ? (zh ? 'AI 已按划定考点聚焦' : 'AI · Anchored to exam points')
    : sheet?.basis === 'inferred'
      ? (zh ? 'AI 按重要性自动排序' : 'AI · Auto-prioritized')
      : (zh ? '本机快速整理' : 'Local digest');

  return (
    <VaulDrawerShell
      open={open}
      onClose={onClose}
      overlayId="cheatsheet-drawer"
      testId="cheatsheet-drawer"
      maxWidthClass="max-w-5xl"
      containerClassName="cheatsheet-drawer-overlay"
      dimmerClassName="no-print"
      panelClassName="cheatsheet-drawer-print"
    >
      <CitationScope course={course} onOpenPage={onOpenPage ?? (() => {})}>
        {/* Header */}
        <div className="no-print flex items-start justify-between gap-2 border-b border-[var(--line)] px-5 py-3.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h2 className="text-base font-bold text-[var(--ink)]">
              {zh ? '考前速背表与开卷索引中心' : 'Exam Sheet & Open-Book Index'}
            </h2>
            <span className="rounded-full bg-[var(--tint)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]">
              {zh
                ? `${sheet?.print_layout?.paper ?? 'A4'} ${(sheet?.print_layout?.columns ?? 3) === 3 ? '三' : sheet?.print_layout?.columns}栏 · ${sheet?.print_layout?.margin_mm ?? 8} 毫米`
                : sheet?.print_layout
                ? `${sheet.print_layout.paper} · ${sheet.print_layout.columns} col · ${sheet.print_layout.margin_mm}mm`
                : 'A4 · 3 col · 8mm'}
            </span>
            <div className="inline-flex rounded-xl border border-[var(--line)] bg-[var(--side)] p-0.5 text-xs">
              {(['closed', 'open'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  data-testid={`cheatsheet-mode-${m}`}
                  onClick={() => setSheetMode(m)}
                  className={cn(
                    'rounded-lg px-2.5 py-1 font-medium cursor-pointer transition-colors',
                    sheetMode === m
                      ? 'bg-[var(--card)] text-[var(--accent)] font-semibold shadow-xs'
                      : 'text-[var(--mute)] hover:text-[var(--ink)]',
                  )}
                >
                  {m === 'closed' ? (zh ? '考前速背表' : 'Recall Sheet') : zh ? '开卷索引页' : 'Open-Book Index'}
                </button>
              ))}
            </div>
            <div className="inline-flex rounded-xl border border-[var(--line)] bg-[var(--side)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setViewMode('structured')}
                className={cn(
                  'rounded-lg px-2 py-1 font-medium cursor-pointer',
                  viewMode === 'structured' ? 'bg-[var(--card)] text-[var(--accent)] font-semibold' : 'text-[var(--mute)]',
                )}
              >
                {sheetMode === 'open' ? (zh ? '结构化索引' : 'Index Cards') : (zh ? '结构化卡片' : 'A4 Cards')}
              </button>
              <button
                type="button"
                onClick={() => setViewMode('markdown')}
                className={cn(
                  'rounded-lg px-2 py-1 font-medium cursor-pointer',
                  viewMode === 'markdown' ? 'bg-[var(--card)] text-[var(--accent)] font-semibold' : 'text-[var(--mute)]',
                )}
              >
                Markdown
              </button>
            </div>
          </div>

          <button
            type="button"
            data-testid="cheatsheet-close-btn"
            onClick={onClose}
            aria-label={zh ? '关闭速查表' : 'Close'}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-sm text-[var(--ink)] hover:bg-[var(--side)] cursor-pointer"
          >
            <X className="size-4" />{zh ? '关闭' : 'Close'}
          </button>
        </div>

        {/* AI Core Sheet / Open-Book Index Action Bar */}
        <div className="no-print flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--line)] bg-[var(--side)]/55 px-5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span
              data-testid="cheatsheet-basis-badge"
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold',
                isAiGenerated
                  ? 'bg-[var(--good-tint)] text-[var(--good)]'
                  : 'bg-[var(--card)] border border-[var(--line)] text-[var(--mute)]',
              )}
            >
              <Sparkles className="size-3" aria-hidden />
              <span>{basisBadgeText}</span>
            </span>
            {sheet?.items?.length ? (
              <span className="text-[var(--mute)] tabular-nums">
                {zh ? `共 ${sheet.items.length} 条可核对考点` : `${sheet.items.length} grounded items`}
              </span>
            ) : null}
            {sheetMode === 'open' && viewMode === 'structured' && items.length > 0 && (
              <label className="relative inline-flex items-center">
                <Search className="size-3.5 text-[var(--mute)] absolute left-2.5 pointer-events-none" aria-hidden />
                <input
                  type="search"
                  data-testid="cheatsheet-index-filter"
                  value={indexFilter}
                  onChange={(e) => setIndexFilter(e.target.value)}
                  placeholder={zh ? '速搜关键词 / 章节 / 页码…' : 'Filter triggers, topics…'}
                  className="rounded-lg border border-[var(--input-border)] bg-[var(--card)] pl-7 pr-2.5 py-1 text-xs text-[var(--ink)] w-48 focus:border-[var(--focus)] focus:outline-none"
                />
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {isAiGenerated && (
              <button
                type="button"
                data-testid="cheatsheet-ai-regenerate"
                disabled={aiGenerating || loading}
                onClick={() => void handleAiGenerate(true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--control-border)] bg-[var(--card)] px-3 py-1.5 font-medium text-[var(--ink)] hover:border-[var(--accent)] cursor-pointer disabled:opacity-55"
              >
                <RefreshCw className={cn('size-3.5', aiGenerating && 'animate-spin')} />
                <span>{zh ? '重新生成' : 'Regenerate'}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="cheatsheet-ai-generate"
              disabled={aiGenerating || loading}
              onClick={() => void handleAiGenerate(false)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--solid)] px-3.5 py-1.5 font-semibold text-[var(--solid-ink)] hover:brightness-105 cursor-pointer disabled:opacity-55"
            >
              {aiGenerating ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              <span>
                {aiGenerating
                  ? (zh ? '正在提炼核心考点…' : 'Generating…')
                  : sheetMode === 'closed'
                    ? (zh ? 'AI 生成考前核心表' : 'AI Generate Core Sheet')
                    : (zh ? 'AI 生成开卷索引' : 'AI Generate Open-Book Index')}
              </span>
            </button>
          </div>
        </div>

        {aiNotice && (
          <div className="no-print flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--tint)]/55 px-5 py-2 text-xs text-[var(--ink)]" role="status">
            <span>{aiNotice}</span>
            {onOpenSettings && aiNotice.includes('设置') && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="rounded-lg border border-[var(--accent)]/45 bg-[var(--card)] px-2.5 py-1 font-semibold text-[var(--accent)] cursor-pointer"
              >
                {zh ? '前往设置' : 'Open Settings'}
              </button>
            )}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-[var(--paper)]/75">
          {loading || !sheet ? (
            <div className="flex items-center justify-center py-20 text-[var(--mute)]">
              <Loader2 className="size-5 animate-spin mr-2" />
              <span className="text-sm">{zh ? '正在排版生成速查表...' : 'Formatting cheatsheet...'}</span>
            </div>
          ) : viewMode === 'structured' && hasStructured ? (
            <article
              data-testid="cheatsheet-rendered"
              className="mx-auto rounded-2xl border border-[var(--line)] bg-[var(--card)] p-5 sm:p-6 shadow-sm space-y-5"
            >
              <div className="border-b-2 border-[var(--ink)] pb-2.5 flex flex-wrap items-baseline justify-between gap-2">
                <h1 className="text-lg font-bold text-[var(--ink)]">
                  {course} · {sheetMode === 'closed' ? (zh ? '考前速背表' : 'Closed-Book Recall Sheet') : zh ? '开卷索引页' : 'Open-Book Page Index'}
                </h1>
                <span className="font-mono text-[10px] text-[var(--mute)]">
                  NaiWa Coach · {basisBadgeText}
                </span>
              </div>

              {/* Open-Book Index Mode: Scannable Index Rows with Triggers, Location & Clickable Page Links */}
              {sheetMode === 'open' && items.length > 0 && (
                <section data-testid="cheatsheet-open-index" className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--accent)]">
                      {zh ? `快速检索目录 (${filteredItems.length})` : `Quick Lookup Index (${filteredItems.length})`}
                    </h2>
                    {indexFilter && (
                      <button
                        type="button"
                        onClick={() => setIndexFilter('')}
                        className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
                      >
                        {zh ? '清除筛选' : 'Clear filter'}
                      </button>
                    )}
                  </div>
                  {filteredItems.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-[var(--line)] p-4 text-center text-xs text-[var(--mute)]">
                      {zh ? '未找到匹配的关键词或章节。' : 'No matching index rows.'}
                    </p>
                  ) : (
                    <div className="divide-y divide-[var(--line)] rounded-xl border border-[var(--line)] bg-[var(--paper)]/45 overflow-hidden">
                      {filteredItems.map((item, idx) => (
                        <div
                          key={`${item.page_id}-${item.topic}-${idx}`}
                          className="p-3 sm:px-4 flex flex-col gap-1.5 hover:bg-[var(--card)]/70 transition-colors"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                              {typeof item.priority === 'number' && (
                                <span className="rounded-md bg-[var(--tint)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--accent)] tabular-nums">
                                  P{item.priority}
                                </span>
                              )}
                              <strong className="text-sm font-semibold text-[var(--ink)]">
                                {stripRawMarkdownMarkers(item.topic)}
                              </strong>
                              {item.chapter && item.chapter !== item.topic && (
                                <span className="rounded-full bg-[var(--side)] px-2 py-0.5 text-[11px] text-[var(--mute)]">
                                  {stripRawMarkdownMarkers(item.chapter)}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <SourceCitation
                                cite={item.cite}
                                pageId={item.page_id}
                                quote={item.quote || item.location}
                                onOpenPage={onOpenPage}
                                lang={lang}
                              />
                              <CopyButton
                                text={buildItemCopyText(item, lang)}
                                iconOnly
                                iconSize={13}
                                lang={lang}
                                successMessage={zh ? '已复制索引条目' : 'Index row copied'}
                                className="rounded-lg border border-[var(--line)] bg-[var(--card)] p-1.5 text-[var(--mute)] hover:text-[var(--ink)]"
                              />
                            </div>
                          </div>

                          {item.triggers && item.triggers.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-[11px] text-[var(--mute)]">{zh ? '检索词：' : 'Triggers:'}</span>
                              {item.triggers.map((tr) => (
                                <span
                                  key={tr}
                                  className="rounded-md border border-[var(--line)] bg-[var(--card)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)]"
                                >
                                  {stripRawMarkdownMarkers(tr)}
                                </span>
                              ))}
                            </div>
                          )}

                          {item.location && (
                            <StreamMarkdown
                              content={normalizeCheatsheetMarkdown(item.location)}
                              onOpenPage={onOpenPage}
                              lang={lang}
                              className="text-xs leading-relaxed text-[var(--ink)]"
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* Closed-Book Recall Mode: Scannable High-Priority Cards */}
              {sheetMode === 'closed' && items.length > 0 && (
                <section data-testid="cheatsheet-core-cards" className="space-y-2.5">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--accent)]">
                    {zh ? `考前核心速背卡片 (${items.length})` : `Core Recall Cards (${items.length})`}
                  </h2>
                  <div className="grid gap-3 md:grid-cols-2">
                    {items.map((item, idx) => (
                      <div
                        key={`${item.page_id}-${item.topic}-${idx}`}
                        className="cs-block rounded-xl border border-[var(--line)] bg-[var(--paper)]/55 p-3.5 text-xs space-y-2 flex flex-col justify-between"
                      >
                        <div className="space-y-1.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {typeof item.priority === 'number' && (
                                  <span className="rounded-md bg-[var(--tint)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--accent)] tabular-nums">
                                    P{item.priority}
                                  </span>
                                )}
                                <strong className="text-[13px] font-bold text-[var(--ink)]">
                                  {stripRawMarkdownMarkers(item.topic)}
                                </strong>
                              </div>
                              {item.chapter && item.chapter !== item.topic && (
                                <span className="text-[11px] text-[var(--mute)]">{stripRawMarkdownMarkers(item.chapter)}</span>
                              )}
                            </div>
                            <CopyButton
                              text={buildItemCopyText(item, lang)}
                              iconOnly
                              iconSize={13}
                              lang={lang}
                              successMessage={zh ? '已复制速背要点' : 'Card copied'}
                              className="shrink-0 rounded-lg border border-[var(--line)] bg-[var(--card)] p-1.5 text-[var(--mute)] hover:text-[var(--ink)]"
                            />
                          </div>

                          {item.concept && (
                            <div className="space-y-0.5">
                              <span className="font-semibold text-[var(--accent)]">{zh ? '概念 · ' : 'Concept · '}</span>
                              <StreamMarkdown content={normalizeCheatsheetMarkdown(item.concept)} onOpenPage={onOpenPage} lang={lang} className="text-xs inline-block" />
                            </div>
                          )}
                          {item.rule && (
                            <div className="space-y-0.5">
                              <span className="font-semibold text-[var(--good)]">{zh ? '规则/条件 · ' : 'Rule · '}</span>
                              <StreamMarkdown content={normalizeCheatsheetMarkdown(item.rule)} onOpenPage={onOpenPage} lang={lang} className="text-xs inline-block" />
                            </div>
                          )}
                          {item.formula && (
                            <div className="rounded-lg border border-[var(--line)] bg-[var(--card)] px-2.5 py-1.5">
                              <StreamMarkdown content={normalizeCheatsheetMarkdown(item.formula)} onOpenPage={onOpenPage} lang={lang} className="text-xs font-medium" />
                            </div>
                          )}
                          {item.contrast && (
                            <div className="space-y-0.5">
                              <span className="font-semibold text-[var(--warn)]">{zh ? '易混辨析 · ' : 'Contrast · '}</span>
                              <StreamMarkdown content={normalizeCheatsheetMarkdown(item.contrast)} onOpenPage={onOpenPage} lang={lang} className="text-xs inline-block" />
                            </div>
                          )}
                          {item.essay && (
                            <div className="space-y-0.5">
                              <span className="font-semibold text-[var(--ink)]">{zh ? '论述框架 · ' : 'Essay · '}</span>
                              <StreamMarkdown content={normalizeCheatsheetMarkdown(item.essay)} onOpenPage={onOpenPage} lang={lang} className="text-xs inline-block" />
                            </div>
                          )}
                          {!item.concept && !item.rule && !item.formula && !item.contrast && !item.essay && item.location && (
                            <StreamMarkdown content={normalizeCheatsheetMarkdown(item.location)} onOpenPage={onOpenPage} lang={lang} className="text-xs" />
                          )}
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-[var(--line)]/60">
                          <SourceCitation
                            cite={item.cite}
                            pageId={item.page_id}
                            quote={item.quote || item.location}
                            onOpenPage={onOpenPage}
                            lang={lang}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <div className="cheatsheet-print-a4">
                {/* Formulas */}
                {(sheet?.formulas?.length ?? 0) > 0 ? (
                  <>
                    <h2 className="cs-section-heading mb-2 text-xs font-bold uppercase tracking-wider text-[var(--accent)]">
                      {zh ? `核心公式与锚点 (${sheet!.formulas!.length})` : `Key Formulas (${sheet!.formulas!.length})`}
                    </h2>
                    {sheet!.formulas!.map((f, idx) => (
                      <div
                        key={`${f.concept_id}-${idx}`}
                        className="cs-block rounded-xl border border-[var(--line)] bg-[var(--paper)]/60 p-2.5 text-xs space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--mute)]">
                          <span className="font-semibold text-[var(--ink)] truncate">
                            {stripRawMarkdownMarkers(f.title)}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            <CopyButton
                              text={f.formula}
                              iconOnly
                              iconSize={12}
                              lang={lang}
                              successMessage={zh ? '已复制公式' : 'Formula copied'}
                              className="rounded-md border border-[var(--line)] bg-[var(--card)] p-1 text-[var(--mute)] hover:text-[var(--ink)]"
                            />
                            <SourceCitation cite={f.cite} pageId={f.page_id} quote={f.formula} onOpenPage={onOpenPage} lang={lang} />
                          </div>
                        </div>
                        <StreamMarkdown
                          content={normalizeCheatsheetMarkdown(f.formula)}
                          onOpenPage={onOpenPage}
                          lang={lang}
                          className="text-xs font-medium"
                        />
                        {f.media?.length ? (
                          <div className="flex flex-wrap gap-1 pt-1">
                            {f.media.map((m) => (
                              <img
                                key={m.id}
                                src={getMediaUrl(sheetCourse, m.id)}
                                alt={`Formula ${m.id}`}
                                loading="lazy"
                                decoding="async"
                                className="max-h-20 rounded border border-[var(--line)] object-contain bg-white"
                              />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </>
                ) : null}

                {/* Confusion Matrix */}
                {(sheet?.confusion_matrix?.length ?? 0) > 0 ? (
                  <>
                    <h2 className="cs-section-heading mt-3 mb-2 text-xs font-bold uppercase tracking-wider text-[var(--warn)]">
                      {zh ? `易混对照 (${sheet!.confusion_matrix!.length})` : `Confusable Pairs (${sheet!.confusion_matrix!.length})`}
                    </h2>
                    {sheet!.confusion_matrix!.map((pair, idx) => (
                      <div
                        key={idx}
                        className="cs-block rounded-xl border border-[var(--warn)]/35 bg-[var(--warn-tint)]/35 p-2.5 text-[11px] space-y-1"
                      >
                        <div className="font-semibold text-[var(--ink)]">
                          {stripRawMarkdownMarkers(pair.left.title)}{' '}
                          <span className="text-[var(--warn)]">⇄</span>{' '}
                          {stripRawMarkdownMarkers(pair.right.title)}
                        </div>
                        <div className="flex flex-wrap gap-1 text-[10px] text-[var(--mute)]">
                          <span>{stripRawMarkdownMarkers(pair.left.chapter)}</span>
                          <span>·</span>
                          <span>{stripRawMarkdownMarkers(pair.right.chapter)}</span>
                        </div>
                        {pair.shared?.length > 0 ? (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {pair.shared.map((s) => (
                              <span
                                key={s}
                                className="rounded bg-[var(--card)] border border-[var(--line)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--accent)]"
                              >
                                {stripRawMarkdownMarkers(s)}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </>
                ) : null}

                {/* Pitfalls */}
                {(sheet?.pitfalls?.length ?? 0) > 0 ? (
                  <>
                    <h2 className="cs-section-heading mt-3 mb-2 text-xs font-bold uppercase tracking-wider text-[var(--danger)]">
                      {zh ? `高频易错点 (${sheet!.pitfalls!.length})` : `Top Pitfalls (${sheet!.pitfalls!.length})`}
                    </h2>
                    {sheet!.pitfalls!.map((pf, idx) => (
                      <div
                        key={idx}
                        className="cs-block rounded-xl border border-[var(--danger)]/35 bg-[var(--danger-tint)]/30 p-2.5 text-[11px] space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="cc-badge-danger rounded-full px-1.5 py-0.5 text-[9px] font-semibold">
                            {mistakeTagLabel(pf.tag, lang)} ×{pf.frequency}
                          </span>
                          <SourceCitation cite={pf.cite} quote={pf.stem} onOpenPage={onOpenPage} lang={lang} />
                        </div>
                        <StreamMarkdown
                          content={normalizeCheatsheetMarkdown(pf.stem)}
                          onOpenPage={onOpenPage}
                          lang={lang}
                          className="text-xs font-medium text-[var(--ink)]"
                        />
                        {pf.tip ? (
                          <div className="text-[11px] text-[var(--warn)]">
                            <StreamMarkdown
                              content={`💡 ${normalizeCheatsheetMarkdown(pf.tip)}`}
                              onOpenPage={onOpenPage}
                              lang={lang}
                              className="text-[11px]"
                            />
                          </div>
                        ) : null}
                        {pf.correction ? (
                          <div className="text-[11px] text-[var(--good)]">
                            <StreamMarkdown
                              content={`✓ ${normalizeCheatsheetMarkdown(pf.correction)}`}
                              onOpenPage={onOpenPage}
                              lang={lang}
                              className="text-[11px]"
                            />
                          </div>
                        ) : null}
                        {pf.media?.length ? (
                          <div className="flex flex-wrap gap-1 pt-1">
                            {pf.media.map((m) => (
                              <img
                                key={m.id}
                                src={getMediaUrl(sheetCourse, m.id)}
                                alt={`Pitfall ${m.id}`}
                                loading="lazy"
                                decoding="async"
                                className="max-h-20 rounded border border-[var(--line)] object-contain bg-white"
                              />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </>
                ) : null}
              </div>
            </article>
          ) : (
            <article
              data-testid="cheatsheet-rendered"
              className="mx-auto max-w-4xl rounded-2xl border border-[var(--line)] bg-[var(--card)] p-6 sm:p-8 shadow-sm"
            >
              <StreamMarkdown content={normalizedMarkdown} onOpenPage={onOpenPage} lang={lang} className="cheatsheet-sheet" />
            </article>
          )}
        </div>

        {needsFlashcards ? (
          <div className="no-print border-t border-[var(--warn)]/35 bg-[var(--warn-tint)] px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--warn)]">
            <span>
              {zh
                ? '当前课程还没有已生成的闪卡，可一键生成推理闪卡并立即导出 .apkg。'
                : 'No flashcards generated yet for this course.'}
            </span>
            <button
              type="button"
              data-testid="anki-generate-retry-btn"
              disabled={ankiBusy}
              onClick={handleGenerateAndDownloadAnki}
              className="cc-badge-warn inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 font-semibold cursor-pointer"
            >
              <Sparkles className="size-3.5" />
              <span>{zh ? '一键生成并导出 Anki' : 'Generate & Export'}</span>
            </button>
          </div>
        ) : null}

        {/* Action Footer */}
        <div className="no-print flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] px-5 py-3 bg-[var(--card)]/90 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 font-medium text-[var(--ink)] hover:border-[var(--accent)] cursor-pointer"
            >
              <Printer className="size-3.5" />
              <span>{zh ? 'A4 打印' : 'Print A4'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadHtml}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 font-medium text-[var(--ink)] hover:border-[var(--accent)] cursor-pointer"
            >
              <FileCode2 className="size-3.5" />
              <span>HTML</span>
            </button>
            <button
              type="button"
              onClick={() => downloadBlob(sheet?.content ?? '', 'md', 'text/markdown;charset=utf-8')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 font-medium text-[var(--ink)] hover:border-[var(--accent)] cursor-pointer"
            >
              <FileText className="size-3.5" />
              <span>MD</span>
            </button>
            <CopyButton
              text={normalizedMarkdown}
              label={zh ? '复制全文' : 'Copy all'}
              copiedLabel={zh ? '已复制' : 'Copied'}
              lang={lang}
              successMessage={zh ? '已复制速查表 Markdown' : 'Copied cheatsheet Markdown'}
              className="rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 font-medium text-[var(--ink)] hover:border-[var(--accent)]"
            />
            <button
              type="button"
              disabled={snapshotBusy}
              onClick={() => handleDownloadSnapshot('course')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 font-medium text-[var(--ink)] hover:border-[var(--accent)] cursor-pointer disabled:opacity-50"
            >
              <Archive className="size-3.5 text-[var(--accent)]" />
              <span>{zh ? '单课快照' : 'Course ZIP'}</span>
            </button>
            <button
              type="button"
              disabled={snapshotBusy}
              onClick={() => handleDownloadSnapshot('all')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 font-medium text-[var(--ink)] hover:border-[var(--accent)] cursor-pointer disabled:opacity-50"
            >
              <Archive className="size-3.5 text-[var(--mute)]" />
              <span>{zh ? '整库快照' : 'Full ZIP'}</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="obsidian-export-btn"
              disabled={obsidianBusy}
              onClick={handleDownloadObsidian}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--accent)]/50 bg-[var(--tint)] px-3 py-1.5 font-semibold text-[var(--accent)] hover:brightness-95 cursor-pointer disabled:opacity-60"
            >
              {obsidianBusy ? <Loader2 className="size-3.5 animate-spin" /> : <BookOpen className="size-3.5" />}
              <span>{zh ? 'Obsidian 双链' : 'Obsidian ZIP'}</span>
            </button>
            <button
              type="button"
              data-testid="anki-export-btn"
              disabled={ankiBusy}
              onClick={handleDownloadAnki}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--solid)] px-3.5 py-1.5 font-semibold text-[var(--solid-ink)] hover:brightness-110 cursor-pointer disabled:opacity-60"
            >
              {ankiBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
              <Layers className="size-3.5" />
              <span>{zh ? 'Anki (.apkg)' : 'Anki (.apkg)'}</span>
            </button>
          </div>
        </div>
      </CitationScope>
    </VaulDrawerShell>
  );
}
