import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  FileText,
  History,
  Image as ImageIcon,
  Loader2,
  PanelLeftClose,
  ScanText,
  X,
} from 'lucide-react';
import {
  apiPost,
  getMediaUrl,
  studyApi,
  type SourceLocator,
  type SourceReference,
  type TeacherSelection,
} from '@/lib/api';
import { VISION_ERROR_META } from '@/lib/i18n';
import { emitLightboxOpen } from '@/lib/overlayStack';
import {
  citationMatchBadge,
  formatReadableSourceLabel,
  isPlaceholderSourceText,
  toSourceLocator,
} from '@/lib/tutorStudio';
import type { Lang, MediaItem, ScanTranscribeResult, StudyBox } from '@/lib/types';
import { cn } from '@/lib/utils';
import { playSound } from '@/lib/prismSound';
import { useStepMotion } from '@/lib/prismMotion';
import { registerLittleSourceText } from '@/lib/littleSource';
import type { SourcePage } from './SourceReader';
import { PrismImageLightbox } from '@/components/ui/PrismPrimitives';
import { toast } from '@/components/ui/sonner';

const SourceReader = lazy(() => import('./SourceReader'));

export interface SourcePaneProps {
  course: string;
  pageId: number | null;
  highlightCite?: string | null;
  quote?: string;
  region?: StudyBox | null;
  cardId?: number;
  /** Optional Phase 2A versioned reference re-verified via studyApi.resolveSource (#42). */
  reference?: SourceLocator | SourceReference | null;
  scopeId?: string;
  /** Attach selected text directly into the main "问老师" composer (#47). */
  onQuoteSelection?: (selection: TeacherSelection) => void;
  onClose?: () => void;
  onRunAsyncJob?: <T>(
    task: string,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: T) => void,
  ) => Promise<T | null>;
  onOpenSettings?: () => void;
  lang: Lang;
  mode?: 'sidebar' | 'drawer';
  className?: string;
}

type SourceReply = SourcePage & { image: { mime: string; data: string } | null };

function bitmapUrl({ data, mime }: NonNullable<SourceReply['image']>) {
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

// The previous page stays visible while a large scan decodes. A bad image
// must not hide the usable transcript returned in the same response.
export async function decodeSourceImage(image: NonNullable<SourceReply['image']>, signal: AbortSignal) {
  if (signal.aborted) return null;
  let url: string | undefined;
  const release = () => {
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  };
  try {
    const probe = new Image();
    url = bitmapUrl(image);
    signal.addEventListener('abort', release, { once: true });
    probe.src = url;
    await probe.decode();
    if (!url) return null;
    return { url, width: probe.naturalWidth, height: probe.naturalHeight };
  } catch {
    release();
    return null;
  } finally {
    signal.removeEventListener('abort', release);
  }
}

export function SourcePane(props: SourcePaneProps) {
  const { course, pageId, quote, region, cardId, reference } = props;
  return (
    <SourceSession
      key={JSON.stringify([
        course,
        pageId,
        quote,
        region,
        cardId,
        reference?.page_id ?? null,
        reference?.source_revision ?? null,
        reference?.span?.start ?? null,
        reference?.span?.end ?? null,
      ])}
      {...props}
    />
  );
}

function SourceSession({
  course,
  pageId: origin,
  highlightCite,
  quote,
  region,
  cardId,
  reference,
  scopeId,
  onQuoteSelection,
  onClose,
  onRunAsyncJob,
  onOpenSettings,
  lang,
  mode = 'sidebar',
  className,
}: SourcePaneProps) {
  const [pageId, setPageId] = useState(origin);
  const [reloadTick, setReloadTick] = useState(0);
  const pageKey = `${course}\0${pageId ?? ''}:${reloadTick}`;
  const [pageEntry, setPageEntry] = useState<{
    key: string;
    record: SourcePage;
    image: Awaited<ReturnType<typeof decodeSourceImage>>;
  } | null>(null);
  // This session is keyed by course and citation. While flipping within it,
  // keep the last page inert and replace image, title and text together.
  const page = pageEntry?.record;
  const imgUrl = pageEntry?.image?.url;
  const displayedId = page?.id ?? pageId;
  const content = useStepMotion<HTMLDivElement>(page?.num ?? 0, 'auto');
  const [loading, setLoading] = useState(!!pageId);
  const [error, setError] = useState<string | null>(null);
  const revealPage = useRef<number | null>(null);

  const pendingImage = useRef<string | null>(null);
  useLayoutEffect(() => {
    // Transfer ownership from the request only after React commits this URL.
    pendingImage.current = null;
    return () => { if (imgUrl) URL.revokeObjectURL(imgUrl); };
  }, [imgUrl]);

  // Versioned citation resolution state (#42)
  const [resolvedRef, setResolvedRef] = useState<SourceReference | null>(
    reference && 'verified' in reference ? (reference as SourceReference) : null,
  );
  const [refCheckFailed, setRefCheckFailed] = useState(false);

  // Per-page OCR state so flipping pages works cleanly without silent dead-clicks (#68)
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; meta?: string } | null>(null);
  const [ocrErrorByPage, setOcrErrorByPage] = useState<Record<number, { code: string; warning: string } | null>>({});
  const [ocrDraftByPage, setOcrDraftByPage] = useState<Record<number, ScanTranscribeResult | null>>({});
  const [ocrBusyPages, setOcrBusyPages] = useState<Record<number, boolean>>({});

  useEffect(() => {
    if (!course || !reference || !reference.source_revision) {
      setResolvedRef(reference && 'verified' in reference ? (reference as SourceReference) : null);
      setRefCheckFailed(false);
      return;
    }
    let active = true;
    studyApi
      .resolveSource(course, toSourceLocator(reference), scopeId || undefined)
      .then((fresh) => {
        if (!active) return;
        setResolvedRef(fresh);
        setRefCheckFailed(fresh.verified !== true);
      })
      .catch(() => {
        if (!active) return;
        setResolvedRef((prev) =>
          prev
            ? { ...prev, verified: false, match: 'unverified' }
            : {
                file_id: reference.file_id ?? null,
                page_id: reference.page_id,
                source_revision: reference.source_revision,
                span: reference.span ?? null,
                verified: false,
                quote: reference.quote ?? '',
                filename: reference.filename,
                num: reference.num,
                cite: reference.cite,
                match: 'unverified',
              },
        );
        setRefCheckFailed(true);
      });
    return () => {
      active = false;
    };
  }, [course, reference, scopeId]);

  useEffect(() => {
    if (!course || pageId === null) {
      setPageEntry(null);
      setError(null);
      return;
    }

    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const reveal = revealPage.current === pageId;
    revealPage.current = null;

    apiPost<SourceReply>('source_context', { course, id: pageId, ...(reveal && { reveal: true }) }, undefined, controller.signal)
      .then(async ({ image, ...pageData }) => {
        if (!active) return;
        const bitmap = image ? await decodeSourceImage(image, controller.signal) : null;
        if (!active) {
          if (bitmap) URL.revokeObjectURL(bitmap.url);
          return;
        }
        pendingImage.current = bitmap?.url ?? null;
        setPageEntry({ key: pageKey, record: pageData, image: bitmap });
        if (pageData.current !== false && !isPlaceholderSourceText(pageData.body)) {
          registerLittleSourceText('page', pageData.id, [pageData.title, pageData.anchor, pageData.body].join('\n'));
        }
      })
      .catch(err => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
        if (!reveal) setPageEntry(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
      if (pendingImage.current) URL.revokeObjectURL(pendingImage.current);
      pendingImage.current = null;
    };
  }, [course, pageId, pageKey, reloadTick]);

  const handleRecognizePage = async () => {
    if (!page || !onRunAsyncJob) return;
    const targetId = page.id;
    if (ocrBusyPages[targetId]) return;
    setOcrErrorByPage((prev) => ({ ...prev, [targetId]: null }));
    setOcrBusyPages((prev) => ({ ...prev, [targetId]: true }));
    const params = { course, id: targetId };
    try {
      const res = await onRunAsyncJob<ScanTranscribeResult>(
        'scan_transcribe',
        params,
        lang === 'zh' ? `转写扫描页 · 第 ${page.num} 页` : `Transcribing scan p.${page.num}`,
      );
      if (!res) return;
      if (res.error) {
        throw new Error(res.error);
      }
      if (res.code) {
        setOcrErrorByPage((prev) => ({ ...prev, [targetId]: { code: res.code!, warning: res.warning || res.code! } }));
        toast.warning(res.warning || VISION_ERROR_META[res.code]?.[lang] || res.code);
        return;
      }
      // A pending transcript has not changed the page. Reloading the reader
      // here used to discard edits on the page the user had since moved to.
      if (res.id !== targetId) throw new Error(lang === 'zh' ? '识别结果与原页不符' : 'Transcript page mismatch');
      setOcrDraftByPage((prev) => ({ ...prev, [targetId]: res }));
      playSound('crystal');
      toast.info(
        lang === 'zh'
          ? '已生成扫描页转写草稿（待核对，未计入已核验板书）'
          : 'Draft scan transcript ready (pending review, unverified)',
      );
    } catch (err) {
      const warning = err instanceof Error ? err.message : String(err);
      setOcrErrorByPage((prev) => ({ ...prev, [targetId]: { code: 'scan_failed', warning } }));
      toast.error(warning);
    } finally {
      setOcrBusyPages((prev) => ({ ...prev, [targetId]: false }));
    }
  };

  if (pageId === null) {
    return (
      <div
        className={cn(
          'nw-sheet surface-card flex flex-col items-center justify-center rounded-2xl p-6 text-center text-xs text-[var(--mute)]',
          className,
        )}
      >
        <FileText className="mb-2 size-6 opacity-50" />
        <p>{lang === 'zh' ? '点击讲解中的页码引用查看讲义原页' : 'Click any page citation to preview the original page'}</p>
      </div>
    );
  }

  const zh = lang === 'zh';
  const mediaList: MediaItem[] = page?.media ?? [];
  const checkLink = origin === displayedId && cardId != null;
  const verifiedCardLink = checkLink ? page?.linked_cards?.find(link => link.card_id === cardId) : undefined;
  const showContext = origin === displayedId && (!checkLink || !!verifiedCardLink);
  const currentOcrBusy = page ? Boolean(ocrBusyPages[page.id]) : false;
  const currentOcrDraft = page ? ocrDraftByPage[page.id] ?? null : null;
  const currentOcrError = page ? ocrErrorByPage[page.id] ?? null : null;
  const effectiveQuote = resolvedRef?.verified ? resolvedRef.quote : quote;
  const hasRealBodyText = Boolean(page && !isPlaceholderSourceText(page.body));
  const citeBadge = resolvedRef ? citationMatchBadge(resolvedRef, lang) : null;
  const headerPrimaryTitle = page
    ? ((page.title?.trim() && page.title.trim() !== page.filename)
        ? page.title.trim()
        : (page.anchor?.trim() && page.anchor.trim() !== page.filename)
          ? page.anchor.trim()
          : formatReadableSourceLabel({ filename: page.filename, num: page.num }, lang))
    : reference
      ? formatReadableSourceLabel(reference, lang)
      : (zh ? '正在加载原页…' : 'Loading source…');

  return (
    <>
      <aside
        data-testid="source-pane"
        data-keep-desktop
        className={cn(
          'nw-sheet surface-card flex flex-col overflow-hidden rounded-2xl',
          mode === 'drawer' && 'max-h-[78vh] w-full',
          className,
        )}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--side)]/55 px-3.5 py-2.5">
          <div className="flex items-center gap-2 min-w-0">
            {loading && page
              ? <Loader2 role="status" aria-label={zh ? '正在翻页' : 'Loading page'} className="size-4 shrink-0 text-[var(--accent)] animate-spin" />
              : <FileText className="size-4 shrink-0 text-[var(--accent)]" />}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span
                  className="truncate text-sm font-semibold text-[var(--ink)]"
                  title={page ? `${page.title || ''} ${page.filename}`.trim() : headerPrimaryTitle}
                >
                  {headerPrimaryTitle}
                </span>
                {page?.current === false ? (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--warn-tint)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warn)] shrink-0">
                    <History className="size-2.5" />
                    {zh ? '历史版本' : 'History'}
                  </span>
                ) : null}
              </div>
              {page ? (
                <div className="truncate text-xs text-[var(--mute)]" title={page.filename}>
                  {page.filename} · {zh ? `第 ${page.num} 页` : `p.${page.num}`}
                  {page.anchor && page.anchor.trim() !== page.title?.trim() ? ` · ${page.anchor}` : ''}
                </div>
              ) : null}
            </div>
          </div>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label={zh ? '收起原页' : 'Close source pane'}
              className="inline-flex size-[var(--control-h)] shrink-0 items-center justify-center rounded-lg text-[var(--mute)] hover:bg-[var(--card)] hover:text-[var(--ink)] cursor-pointer"
            >
              {mode === 'sidebar' ? <PanelLeftClose className="size-4" /> : <X className="size-4" />}
            </button>
          ) : null}
        </div>

        <div ref={content} inert={loading && !!page} aria-busy={loading} className="source-scroll flex-1 overflow-y-auto p-4 space-y-3">
          {/* Honest versioned citation badge — NEVER claim located on empty/placeholder/unverified pages (#42) */}
          {origin === displayedId && citeBadge ? (
            <div
              className="nw-cite-pill w-full justify-between"
              data-match={citeBadge.match}
              data-testid="source-citation-status"
            >
              <span className="truncate">
                {citeBadge.match === 'unverified' || refCheckFailed
                  ? (zh ? '该引用未核实或原页已变更，未自动搜索替代版本' : 'Unverified or modified source — no fuzzy fallback')
                  : `${citeBadge.label} · ${formatReadableSourceLabel(resolvedRef ?? reference ?? {}, lang)}`}
              </span>
              {resolvedRef?.quote && citeBadge.match !== 'unverified' ? (
                <span className="truncate max-w-[24ch] opacity-80">“{resolvedRef.quote}”</span>
              ) : null}
            </div>
          ) : highlightCite && origin === displayedId && !imgUrl && hasRealBodyText && effectiveQuote && page?.body.includes(effectiveQuote) ? (
            <div className="nw-cite-pill" data-match="exact">
              {zh
                ? `已核对原句 · ${formatReadableSourceLabel({ cite: highlightCite, filename: page?.filename, num: page?.num }, lang)}`
                : `Verified quote · ${formatReadableSourceLabel({ cite: highlightCite, filename: page?.filename, num: page?.num }, lang)}`}
            </div>
          ) : null}

          {page?.partial ? (
            <div data-testid="source-partial-notice" className="space-y-2 rounded-xl border border-[var(--warn)]/40 bg-[var(--warn-tint)]/65 px-3 py-2 text-xs text-[var(--warn)]">
              <p>{zh
                ? '本页的保留题已在预览中隐藏。查看完整原页会消耗本页未见题资格。'
                : 'This preview hides holdout questions. Opening the full page uses their unseen eligibility.'}</p>
              <button type="button" className="nw-btn" data-testid="source-reveal" disabled={loading} onClick={() => {
                revealPage.current = pageId;
                setReloadTick(t => t + 1);
              }}>{zh ? '查看完整原页' : 'Open full page'}</button>
            </div>
          ) : null}

          {currentOcrDraft?.text ? (
            <div data-testid="scan-transcribe-draft" className="rounded-xl border border-[var(--warn)]/45 bg-[var(--warn-tint)]/55 p-3 space-y-1.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <strong className="text-[var(--warn)]">
                  {zh ? '扫描转写草稿 · 待核对（未核验）' : 'Scan draft · pending review (unverified)'}
                </strong>
                {currentOcrDraft.provider && <span className="text-[var(--mute)]">{currentOcrDraft.provider}</span>}
              </div>
              {currentOcrDraft.warning && <p className="text-[var(--mute)]">{currentOcrDraft.warning}</p>}
              <pre className="whitespace-pre-wrap font-sans text-sm text-[var(--ink)] leading-relaxed bg-[var(--card)] rounded-lg p-2.5 border border-[var(--line)]">
                {currentOcrDraft.text}
              </pre>
            </div>
          ) : null}

          {page?.can_transcribe ? (
            <div
              data-testid="source-ocr-banner"
              className="rounded-xl border border-[var(--warn)]/45 bg-[var(--warn-tint)]/75 p-3 space-y-2 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <AlertTriangle className="size-4 shrink-0 text-[var(--warn)] mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-semibold text-[var(--warn)]">
                      {zh ? '检测到扫描或低文本图片页' : 'Scanned / Low-text image page'}
                    </div>
                    <p className="text-sm text-[var(--ink)] leading-relaxed">
                      {zh
                        ? '识别会将所选页图提交给已配置的视觉模型，转写内容会标为待核对并保存在本地。识别期间仍可自由翻阅其他原页。'
                        : 'Recognition sends this page image to your configured vision model and saves a draft locally for review. You can keep flipping pages while it runs.'}
                    </p>
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {onRunAsyncJob ? (
                  <button
                    type="button"
                    data-testid="source-recognize-btn"
                    disabled={currentOcrBusy}
                    onClick={() => void handleRecognizePage()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--solid)] px-3 py-2 text-sm min-h-[var(--control-h)] font-semibold text-[var(--solid-ink)] hover:brightness-95 cursor-pointer disabled:opacity-60"
                  >
                    {currentOcrBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ScanText className="size-3.5" />}
                    <span>{currentOcrBusy ? (zh ? '识别本页中…' : 'Recognizing…') : (zh ? '识别本页 (OCR)' : 'Recognize Page')}</span>
                  </button>
                ) : null}
              </div>

              {currentOcrError ? (
                <div className="rounded-lg border border-[var(--danger)]/35 bg-[var(--card)] p-2.5 text-xs text-[var(--danger)] space-y-1.5">
                  <p>{currentOcrError.warning || VISION_ERROR_META[currentOcrError.code]?.[lang]}</p>
                  {currentOcrError.code === 'vision_unavailable' && onOpenSettings ? (
                    <button
                      type="button"
                      onClick={onOpenSettings}
                      className="font-semibold text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {zh ? '前往设置开启视觉识图 →' : 'Open Vision Settings →'}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {loading && !page ? (
            <div role="status" aria-label={headerPrimaryTitle} className="flex items-center justify-center py-10 text-[var(--mute)]">
              <Loader2 className="size-5 animate-spin" />
            </div>
          ) : error ? (
            <div role="alert" className="nw-swap-in rounded-xl bg-[var(--danger-tint)] p-3 text-xs text-[var(--danger)]">
              {error}
            </div>
          ) : (
            <>
              {page && checkLink && !verifiedCardLink && (
                <p className="nw-notice" role="status">
                  {zh ? '此卡的出处已更新或不可用，未叠加旧选区。'
                    : 'The source has changed or is unavailable. The previous selection is hidden.'}
                </p>
              )}
              {page && <Suspense fallback={<Loader2 className="size-5 animate-spin" />}>
                <SourceReader
                  key={pageEntry?.key}
                  course={course}
                  page={page}
                  image={imgUrl ?? null}
                  imageSize={pageEntry?.image}
                  lang={lang}
                  origin={origin!}
                  region={showContext ? (checkLink ? verifiedCardLink?.region : region) : null}
                  quote={showContext && !refCheckFailed ? effectiveQuote : undefined}
                  onQuoteSelection={onQuoteSelection}
                  onNavigate={id => {
                    setLoading(true);
                    setPageId(id);
                  }}
                  onInspect={() => {
                    if (!imgUrl) return;
                    emitLightboxOpen();
                    setLightbox({ src: imgUrl, alt: `${page.filename} · ${zh ? `第 ${page.num} 页` : `p.${page.num}`}` });
                  }}
                />
              </Suspense>}

              {mediaList.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--mute)]">
                    <ImageIcon className="size-3.5 text-[var(--accent)]" />
                    <span>
                      {zh
                        ? `课件原图 (${mediaList.length})`
                        : `Embedded Media (${mediaList.length})`}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {mediaList.map((m) => {
                      const url = getMediaUrl(course, m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            emitLightboxOpen();
                            setLightbox({
                              src: url,
                              alt: page ? `${page.filename} p.${page.num}` : 'Course media',
                              meta: `${m.width} × ${m.height} · ${m.mime}`,
                            });
                          }}
                          className="group relative overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper)] hover:border-[var(--accent)] transition-colors cursor-zoom-in"
                        >
                          <img
                            src={url}
                            alt={page ? `${page.filename} p.${page.num}` : 'Course media'}
                            loading="lazy"
                            decoding="async"
                            className="aspect-[4/3] w-full object-contain bg-black/[0.03]"
                          />
                          <div className="px-2 py-1 text-left font-mono text-[10px] text-[var(--mute)] border-t border-[var(--line)]/60 truncate">
                            {m.width}×{m.height}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      </aside>

      <PrismImageLightbox
        src={lightbox?.src ?? null}
        alt={lightbox?.alt}
        meta={lightbox?.meta}
        onClose={() => setLightbox(null)}
        lang={lang}
      />
    </>
  );
}
