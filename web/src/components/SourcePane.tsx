import { lazy, Suspense, useEffect, useRef, useState } from 'react';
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
import { apiPost, getMediaUrl } from '@/lib/api';
import { VISION_ERROR_META } from '@/lib/i18n';
import { emitLightboxOpen } from '@/lib/overlayStack';
import type { Lang, MediaItem, ScanTranscribeResult, StudyBox } from '@/lib/types';
import { cn } from '@/lib/utils';
import { playSound } from '@/lib/prismSound';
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

export function SourcePane(props: SourcePaneProps) {
  const { course, pageId, quote, region, cardId } = props;
  return <SourceSession key={JSON.stringify([course, pageId, quote, region, cardId])} {...props} />;
}

function SourceSession({
  course,
  pageId: origin,
  highlightCite,
  quote,
  region,
  cardId,
  onClose,
  onRunAsyncJob,
  onOpenSettings,
  lang,
  mode = 'sidebar',
  className,
}: SourcePaneProps) {
  const [pageId, setPageId] = useState(origin);
  const pageKey = `${course}\0${pageId ?? ''}`;
  const [pageEntry, setPageEntry] = useState<{
    key: string;
    course: string;
    record: SourcePage;
  } | null>(null);
  const page = pageEntry && pageEntry.key === pageKey ? pageEntry.record : null;
  const pageCourse = pageEntry && pageEntry.key === pageKey ? pageEntry.course : '';
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!pageId);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const revealPage = useRef<number | null>(null);

  // Lightbox & OCR state
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; meta?: string } | null>(null);
  const [ocrError, setOcrError] = useState<{ code: string; warning: string } | null>(null);
  const [ocrDraft, setOcrDraft] = useState<ScanTranscribeResult | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);

  useEffect(() => {
    if (!course || pageId === null) {
      setPageEntry(null);
      setImgUrl(null);
      setError(null);
      setOcrError(null);
      return;
    }

    let active = true;
    const controller = new AbortController();
    let createdBlobUrl: string | null = null;
    setLoading(true);
    setError(null);
    setOcrError(null);
    setPageEntry((prev) => (prev && prev.key === pageKey ? prev : null));
    const reveal = revealPage.current === pageId;
    revealPage.current = null;

    // One read snapshot binds the bitmap, glyph positions, page version and
    // reverse links. Keeping the previous image would risk a cross-page crop.
    apiPost<SourceReply>('source_context', { course, id: pageId, ...(reveal && { reveal: true }) }, undefined, controller.signal)
      .then(({ image, ...pageData }) => {
        if (!active) return;
        if (image) createdBlobUrl = bitmapUrl(image);
        setImgUrl(createdBlobUrl);
        setPageEntry({ key: pageKey, course, record: pageData });
        if (pageData.current !== false) {
          registerLittleSourceText('page', pageData.id, [pageData.title, pageData.anchor, pageData.body].join('\n'));
        }
      })
      .catch(err => {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
        if (!reveal) {
          setPageEntry(null);
          setImgUrl(null);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
    };
  }, [course, pageId, pageKey, reloadTick]);

  const handleRecognizePage = async () => {
    if (!page || !onRunAsyncJob || ocrBusy) return;
    setOcrError(null);
    setOcrDraft(null);
    setOcrBusy(true);
    const params = { course, id: page.id };
    try {
      // v6.2: on-demand scan transcription returns pending_review / verified=false draft.
      const res = await onRunAsyncJob<ScanTranscribeResult>(
        'scan_transcribe',
        params,
        lang === 'zh' ? `转写扫描页 · p.${page.num}` : `Transcribing scan p.${page.num}`,
      );
      if (!res) return;
      if (res.error) {
        toast.error(res.error);
        return;
      }
      if (res.code) {
        setOcrError({ code: res.code, warning: res.warning || res.code });
        toast.warning(res.warning || VISION_ERROR_META[res.code]?.[lang] || res.code);
        return;
      }
      setOcrDraft(res);
      playSound('crystal');
      toast.info(
        lang === 'zh'
          ? '已生成扫描页转写草稿（待核对，未计入已核验板书）'
          : 'Draft scan transcript ready (pending review, unverified)',
      );
      setReloadTick((t) => t + 1);
    } finally {
      setOcrBusy(false);
    }
  };

  if (pageId === null) {
    return (
      <div
        className={cn(
          'surface-card flex flex-col items-center justify-center rounded-2xl p-6 text-center text-xs text-[var(--mute)]',
          className,
        )}
      >
        <FileText className="mb-2 size-6 opacity-50" />
        <p>{lang === 'zh' ? '点击讲解中的页码引用查看讲义原页' : 'Click any page citation to preview the original page'}</p>
      </div>
    );
  }

  const mediaList: MediaItem[] = page?.media ?? [];
  const checkLink = origin === pageId && cardId != null;
  const verified = checkLink ? page?.linked_cards?.find(link => link.card_id === cardId) : undefined;
  const showContext = origin === pageId && (!checkLink || !!verified);

  return (
    <>
      <aside
        data-testid="source-pane"
        data-keep-desktop
        className={cn(
          'surface-card flex flex-col overflow-hidden rounded-2xl',
          mode === 'drawer' && 'max-h-[78vh] w-full',
          className,
        )}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--side)]/55 px-3.5 py-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="size-4 shrink-0 text-[var(--accent)]" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-semibold text-[var(--ink)]" title={page ? `${page.title || ''} ${page.filename}`.trim() : undefined}>
                  {page
                    ? ((page.title?.trim() && page.title.trim() !== page.filename)
                      ? page.title.trim()
                      : (page.anchor?.trim() && page.anchor.trim() !== page.filename)
                        ? page.anchor.trim()
                        : `${page.filename} · ${lang === 'zh' ? `第 ${page.num} 页` : `p.${page.num}`}`)
                    : `#${pageId}`}
                </span>
                {page?.current === false ? (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--warn-tint)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warn)] shrink-0">
                    <History className="size-2.5" />
                    {lang === 'zh' ? '历史版本' : 'History'}
                  </span>
                ) : null}
              </div>
              {page ? (
                <div className="truncate text-xs text-[var(--mute)]" title={page.filename}>
                  {page.filename} · {lang === 'zh' ? `第 ${page.num} 页` : `p.${page.num}`}
                  {page.anchor && page.anchor.trim() !== page.title?.trim() ? ` · ${page.anchor}` : ''}
                </div>
              ) : null}
            </div>
          </div>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label={lang === 'zh' ? '收起原页' : 'Close source pane'}
              className="inline-flex size-[var(--control-h)] shrink-0 items-center justify-center rounded-lg text-[var(--mute)] hover:bg-[var(--card)] hover:text-[var(--ink)] cursor-pointer"
            >
              {mode === 'sidebar' ? <PanelLeftClose className="size-4" /> : <X className="size-4" />}
            </button>
          ) : null}
        </div>

        <div className="source-scroll flex-1 overflow-y-auto p-4 space-y-3">
          {highlightCite && origin === pageId && !imgUrl ? (
            <div className="rounded-xl border border-[var(--accent)]/40 bg-[var(--tint)]/70 px-3 py-1.5 text-xs font-medium text-[var(--accent)]">
              {lang === 'zh' ? `已定位引用 ${highlightCite}` : `Focused citation ${highlightCite}`}
            </div>
          ) : null}

          {page?.partial ? (
            <div data-testid="source-partial-notice" className="space-y-2 rounded-xl border border-[var(--warn)]/40 bg-[var(--warn-tint)]/65 px-3 py-2 text-xs text-[var(--warn)]">
              <p>{lang === 'zh'
                ? '本页的保留题已在预览中隐藏。查看完整原页会消耗本页未见题资格。'
                : 'This preview hides holdout questions. Opening the full page uses their unseen eligibility.'}</p>
              <button type="button" className="nw-btn" data-testid="source-reveal" disabled={loading} onClick={() => {
                revealPage.current = pageId;
                setReloadTick(t => t + 1);
              }}>{lang === 'zh' ? '查看完整原页' : 'Open full page'}</button>
            </div>
          ) : null}

          {ocrDraft?.text ? (
            <div data-testid="scan-transcribe-draft" className="rounded-xl border border-[var(--warn)]/45 bg-[var(--warn-tint)]/55 p-3 space-y-1.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <strong className="text-[var(--warn)]">
                  {lang === 'zh' ? '扫描转写草稿 · 待核对（未核验）' : 'Scan draft · pending review (unverified)'}
                </strong>
                {ocrDraft.provider && <span className="text-[var(--mute)]">{ocrDraft.provider}</span>}
              </div>
              {ocrDraft.warning && <p className="text-[var(--mute)]">{ocrDraft.warning}</p>}
              <pre className="whitespace-pre-wrap font-sans text-sm text-[var(--ink)] leading-relaxed bg-[var(--card)] rounded-lg p-2.5 border border-[var(--line)]">
                {ocrDraft.text}
              </pre>
            </div>
          ) : null}

          {/* On-demand OCR banner for scanned/low-text pages */}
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
                      {lang === 'zh' ? '检测到扫描或低文本图片页' : 'Scanned / Low-text image page'}
                    </div>
                    <p className="text-sm text-[var(--ink)] leading-relaxed">
                      {lang === 'zh'
                        ? '识别会将所选页图提交给已配置的视觉模型，转写内容会标为待核对并保存在本地。'
                        : 'Recognition sends the selected page image to your configured vision model and saves its transcription locally for review.'}
                    </p>
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {onRunAsyncJob ? (
                  <button
                    type="button"
                    data-testid="source-recognize-btn"
                    disabled={ocrBusy}
                    onClick={handleRecognizePage}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--solid)] px-3 py-2 text-sm min-h-[var(--control-h)] font-semibold text-[var(--solid-ink)] hover:brightness-95 cursor-pointer disabled:opacity-60"
                  >
                    {ocrBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ScanText className="size-3.5" />}
                    <span>{lang === 'zh' ? '识别本页 (OCR)' : 'Recognize Page'}</span>
                  </button>
                ) : null}
              </div>

              {ocrError ? (
                <div className="rounded-lg border border-[var(--danger)]/35 bg-[var(--card)] p-2.5 text-xs text-[var(--danger)] space-y-1.5">
                  <p>{ocrError.warning || VISION_ERROR_META[ocrError.code]?.[lang]}</p>
                  {ocrError.code === 'vision_unavailable' && onOpenSettings ? (
                    <button
                      type="button"
                      onClick={onOpenSettings}
                      className="font-semibold text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {lang === 'zh' ? '前往设置开启视觉识图 →' : 'Open Vision Settings →'}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {loading ? (
            <div className="flex items-center justify-center py-10 text-[var(--mute)]">
              <Loader2 className="size-5 animate-spin" />
            </div>
          ) : error ? (
            <div className="rounded-xl bg-[var(--danger-tint)] p-3 text-xs text-[var(--danger)]">
              {error}
            </div>
          ) : (
            <>
              {page && checkLink && !verified && (
                <p className="nw-notice" role="status">
                  {lang === 'zh' ? '此卡的出处已更新或不可用，未叠加旧选区。'
                    : 'The source has changed or is unavailable. The previous selection is hidden.'}
                </p>
              )}
              {page && <Suspense fallback={<Loader2 className="size-5 animate-spin" />}>
                <SourceReader
                  key={pageKey + ':' + reloadTick}
                  course={course} page={page} image={imgUrl} lang={lang}
                  origin={origin!} region={showContext ? (checkLink ? verified?.region : region) : null}
                  quote={showContext ? quote : undefined}
                  onNavigate={id => {
                    if (ocrBusy) return;
                    setOcrDraft(null);
                    setLoading(true);
                    setPageId(id);
                  }}
                  onInspect={() => {
                    if (!imgUrl) return;
                    emitLightboxOpen();
                    setLightbox({ src: imgUrl, alt: page.filename + ' p.' + page.num });
                  }}
                />
              </Suspense>}

              {/* Courseware Embedded Media Gallery */}
              {mediaList.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--mute)]">
                    <ImageIcon className="size-3.5 text-[var(--accent)]" />
                    <span>
                      {lang === 'zh'
                        ? `课件原图 (${mediaList.length})`
                        : `Embedded Media (${mediaList.length})`}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {mediaList.map((m) => {
                      const url = getMediaUrl(pageCourse, m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            emitLightboxOpen();
                            setLightbox({
                              src: url,
                              alt: page ? `${page.filename} p.${page.num} #${m.id}` : `Media #${m.id}`,
                              meta: `${m.width} × ${m.height} · ${m.mime}`,
                            });
                          }}
                          className="group relative overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper)] hover:border-[var(--accent)] transition-colors cursor-zoom-in"
                        >
                          <img
                            src={url}
                            alt={`Media #${m.id}`}
                            loading="lazy"
                            decoding="async"
                            className="aspect-[4/3] w-full object-contain bg-black/[0.03]"
                          />
                          <div className="px-2 py-1 text-left font-mono text-[10px] text-[var(--mute)] border-t border-[var(--line)]/60 truncate">
                            #{m.id} · {m.width}×{m.height}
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
