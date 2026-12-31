import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import {
  ArrowLeft, ArrowRight, ArrowUpRight, ChevronLeft, ChevronRight, Focus, Maximize2,
  MessageSquareQuote, Minus, Plus, Scan, SquareDashed, TextQuote, X,
} from 'lucide-react';
import { apiPost, MAX_UPLOAD_BYTES, type TeacherSelection } from '@/lib/api';
import { parseSourceBodySegments } from '@/lib/codeHighlight';
import {
  locateGlyphs, locateText, nudge, rectangle, regionText, type Glyph, type Point, type Region,
} from '@/lib/sourceGeometry';
import { buildPageSelectionReference, isPlaceholderSourceText } from '@/lib/tutorStudio';
import type { CardAnchor, Lang, PageRecord } from '@/lib/types';
import { CodeSnippetCard } from './ui/CodeSnippetCard';
import { previewRegion, RegionPreview } from './canvas/RegionPreview';
import '@/styles/source.css';

const OcclusionEditor = lazy(() => import('./canvas/OcclusionEditor'));
const whole: Region = { x: 0, y: 0, w: 1, h: 1 };

type Link = Pick<CardAnchor, 'mode' | 'region'> & { card_id: number; front: string };
type Neighbor = { id: number; num: number } | null;
export type SourcePage = PageRecord & {
  scope_id?: string;
  page_version?: string;
  source_revision?: string;
  linked_cards?: Link[];
  can_edit: boolean;
  can_transcribe?: boolean;
  glyphs: Glyph[];
  previous: Neighbor;
  following: Neighbor;
};
export type CardSave = { card_ids: number[] } & Pick<SourcePage, 'scope_id' | 'page_version' | 'linked_cards'>;
type Selection = { box: Region | null; text: string; before?: string };
type Edit = { mode: 'excerpt' } | { mode: 'occlusion'; image: Blob; region: Region };
type Props = {
  course: string;
  page: SourcePage;
  image: string | null;
  imageSize?: { width: number; height: number } | null;
  quote?: string;
  region?: Region | null;
  lang: Lang;
  onInspect: () => void;
  onNavigate: (id: number) => void;
  onQuoteSelection?: (selection: TeacherSelection) => void;
  origin: number;
};

async function crop(image: HTMLImageElement, box: Region) {
  const w = image.naturalWidth, h = image.naturalHeight;
  const left = Math.floor(box.x * w), top = Math.floor(box.y * h);
  const width = Math.min(w, Math.ceil((box.x + box.w) * w)) - left;
  const height = Math.min(h, Math.ceil((box.y + box.h) * h)) - top;
  if (width < 2 || height < 2) throw Error();
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 2200 / Math.max(width, height));
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, left, top, width, height, 0, 0, canvas.width, canvas.height);
  for (const mime of ['image/png', 'image/jpeg']) {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, .9));
    if (blob && blob.size <= MAX_UPLOAD_BYTES) return blob;
  }
  throw Error();
}

function position(box: Region) {
  return { left: box.x * 100 + '%', top: box.y * 100 + '%', width: box.w * 100 + '%', height: box.h * 100 + '%' };
}

function reveal(el?: HTMLElement | null) {
  const host = el?.closest<HTMLElement>('.source-scroll');
  if (!host || !el) return;
  const { top, bottom, height } = host.getBoundingClientRect();
  const child = el.getBoundingClientRect();
  if (child.top < top || child.height > height) host.scrollTop += child.top - top - 12;
  else if (child.bottom > bottom) host.scrollTop += child.bottom - bottom + 12;
}

const Transcript = memo(function Transcript({ page, lang, quote, onPick }: {
  page: SourcePage; lang: Lang; quote: string; onPick?: (text: string, before: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const placeholderBody = isPlaceholderSourceText(page.body);
  const segments = useMemo(
    () => (placeholderBody ? [] : parseSourceBodySegments(page.body || '')),
    [page.body, placeholderBody],
  );
  const marked = useMemo(() => {
    if (!quote || isPlaceholderSourceText(quote)) return undefined;
    for (const [i, segment] of segments.entries()) {
      if (segment.kind !== 'code') {
        const range = locateText(segment.text, quote);
        if (range) return { index: i, ...range };
      }
    }
    return undefined;
  }, [segments, quote]);

  useEffect(() => {
    if (!onPick || placeholderBody) return;
    function capture() {
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) return;
      const range = selection.getRangeAt(0);
      if (!root.current?.contains(range.commonAncestorContainer)) return;
      const text = selection.toString().trim();
      if (!text || isPlaceholderSourceText(text)) return;
      const prefix = range.cloneRange();
      prefix.collapse(true);
      prefix.setStart(root.current, 0);
      onPick?.(text, prefix.toString().slice(-240));
    }
    document.addEventListener('selectionchange', capture);
    return () => document.removeEventListener('selectionchange', capture);
  }, [onPick, placeholderBody]);

  return (
    <div
      ref={root}
      data-testid="source-page-body"
      data-little-source={page.current !== false && !placeholderBody ? 'page' : undefined}
      data-little-id={page.current !== false && !placeholderBody ? page.id : undefined}
      className="source-transcript cc-reading-prose"
    >
      {!segments.length && (
        <span className="nw-help" data-testid="source-empty-text">
          {lang === 'zh'
            ? '本页无可提取文字（扫描图或空白页，请查看原图或先执行 OCR 转写）'
            : 'No extracted text on this page (scan or blank page)'}
        </span>
      )}
      {segments.map((segment, i) => segment.kind === 'code' ? (
        <CodeSnippetCard key={i} language={segment.language} source={segment.source} lang={lang} />
      ) : (
        <div key={i}>{marked?.index === i ? (
          <>{segment.text.slice(0, marked.start)}<mark>{segment.text.slice(marked.start, marked.end)}</mark>{segment.text.slice(marked.end)}</>
        ) : segment.text}</div>
      ))}
    </div>
  );
});

export default function SourceReader({
  course, page, image, imageSize, quote = '', region, lang, onInspect, onNavigate, onQuoteSelection, origin,
}: Props) {
  const zh = lang === 'zh';
  const posKey = `naiwa.source.pos:${course}:${page.id}${image ? '' : ':text'}`;
  const savedPos = useMemo<{ zoom?: number; top?: number; left?: number } | null>(() => {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(posKey) || 'null');
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }, [posKey]);

  const [zoom, setZoom] = useState(() => {
    if (savedPos && typeof savedPos.zoom === 'number' && savedPos.zoom >= 1 && savedPos.zoom <= 4) return savedPos.zoom;
    return 1;
  });
  const [selecting, setSelecting] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: fine)').matches
      : false,
  );
  const [ready, setReady] = useState(!!imageSize);
  const [selection, setSelection] = useState<Selection | null>(null);
  const preview = useRef<SVGRectElement>(null);
  const [editing, setEditing] = useState<Edit | null>(null);
  const [front, setFront] = useState('');
  const [back, setBack] = useState('');
  const [links, setLinks] = useState(page.linked_cards || []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(0);
  const alive = useRef(true);
  const viewport = useRef<HTMLDivElement>(null);
  const zoomAnchor = useRef<Point | null>(null);
  const illustration = useRef<HTMLImageElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const occlusionTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterClose = useRef(false);
  useEffect(() => {
    if (!editing && focusAfterClose.current) {
      focusAfterClose.current = false;
      occlusionTrigger.current?.focus();
    }
  }, [editing]);
  const drag = useRef<{ id: number; start: Point; bounds: DOMRect } | null>(null);
  const editable = page.can_edit && page.scope_id && page.page_version;
  const locked = busy || !!editing;
  const isPdf = /\.pdf$/i.test(page.filename);
  const hasRealText = !isPlaceholderSourceText(page.body);
  const readableTitle = [page.title, page.anchor]
    .map(v => (v || '').trim())
    .find(v => v && v !== page.filename && v !== page.filename.replace(/\.[^.]+$/, '')) || '';

  // #42 & #69: Prioritize explicit citation/region; do NOT run heuristic anchor positioning
  // over a remembered scroll position or on placeholder/empty text!
  const { marker, phrase, matched } = useMemo(() => {
    if (!hasRealText) {
      return { marker: region ?? null, phrase: '', matched: false };
    }
    const cleanQuote = isPlaceholderSourceText(quote) ? '' : quote.trim();
    if (cleanQuote) {
      const area = locateGlyphs(page.glyphs, cleanQuote);
      if (area || (!page.glyphs.length && locateText(page.body || '', cleanQuote))) {
        return { marker: region ?? area, phrase: cleanQuote, matched: true };
      }
      return { marker: region ?? null, phrase: cleanQuote, matched: false };
    }
    if (region) {
      return { marker: region, phrase: '', matched: false };
    }
    // If the user has a remembered scroll position for this page, don't override it with heuristics (#69).
    if (savedPos && Number.isFinite(savedPos.top)) {
      return { marker: null, phrase: '', matched: false };
    }
    const lines = (page.body || '').split('\n').filter(line => line.trim() && !isPlaceholderSourceText(line));
    const candidates = [lines.find(line => line.includes('=')), page.anchor, lines[0]];
    for (const candidate of candidates) {
      if (!candidate || isPlaceholderSourceText(candidate)) continue;
      const area = locateGlyphs(page.glyphs, candidate);
      if (area || (!page.glyphs.length && locateText(page.body || '', candidate))) {
        return { marker: area, phrase: candidate, matched: false };
      }
    }
    return { marker: null, phrase: '', matched: false };
  }, [region, page, quote, hasRealText, savedPos]);

  const box = selection ? selection.box : marker;
  const excerpt = useMemo(() => {
    const candidate = selection?.text ?? (marker ? regionText(page.glyphs, marker) : '');
    return isPlaceholderSourceText(candidate) ? '' : candidate;
  }, [selection, marker, page.glyphs]);
  const canExcerpt = hasRealText || Boolean(excerpt);
  const canSelect = isPdf && !locked && !!editable && ready;

  function zoomTo(next: number) {
    if (zoom === next) return;
    const el = viewport.current;
    if (el && ready) {
      zoomAnchor.current = {
        x: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth,
        y: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
      };
    }
    setZoom(next);
  }

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Restore once, after layout. A later zoom or cleared selection must not
  // snap back to the position that was saved when the page first opened.
  const restored = useRef(false);
  useLayoutEffect(() => {
    const el = image ? viewport.current : panel.current?.closest<HTMLElement>('.source-scroll');
    if (!el || (image && !ready)) return;
    const first = !restored.current;
    restored.current = true;
    if (!image) {
      const mark = panel.current?.parentElement?.querySelector('mark');
      if (mark && (matched || (first && !savedPos))) reveal(mark);
      else if (first) el.scrollTop = savedPos?.top ?? 0;
      return;
    }
    if (zoomAnchor.current) {
      const { x, y } = zoomAnchor.current;
      zoomAnchor.current = null;
      el.scrollTo({ left: x * el.scrollWidth - el.clientWidth / 2, top: y * el.scrollHeight - el.clientHeight / 2, behavior: 'instant' });
      return;
    }
    const explicitFocus = selection ? selection.box : (region || matched ? marker : null);
    if (explicitFocus) {
      // Do not move the page underneath a just-finished pointer selection.
      if (selection && explicitFocus.x * el.scrollWidth >= el.scrollLeft &&
          (explicitFocus.x + explicitFocus.w) * el.scrollWidth <= el.scrollLeft + el.clientWidth &&
          explicitFocus.y * el.scrollHeight >= el.scrollTop &&
          (explicitFocus.y + explicitFocus.h) * el.scrollHeight <= el.scrollTop + el.clientHeight) return;
      el.scrollLeft = (explicitFocus.x + explicitFocus.w / 2) * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = (explicitFocus.y + explicitFocus.h / 2) * el.scrollHeight - el.clientHeight / 2;
      return;
    }
    if (!first) return;
    if (savedPos) {
      if (typeof savedPos.top === 'number') el.scrollTop = savedPos.top;
      if (typeof savedPos.left === 'number') el.scrollLeft = savedPos.left;
      return;
    }
    if (marker) {
      el.scrollLeft = (marker.x + marker.w / 2) * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = (marker.y + marker.h / 2) * el.scrollHeight - el.clientHeight / 2;
    }
  }, [image, marker, matched, phrase, region, ready, zoom, selection, savedPos]);

  // #69: Only persist scroll AFTER the image has stabilized (`ready`), so initial 0 never clobbers savedPos!
  useLayoutEffect(() => {
    const el = image ? viewport.current : panel.current?.closest<HTMLElement>('.source-scroll');
    if (!el || (image && !ready)) return;
    const savePos = () => {
      try {
        sessionStorage.setItem(posKey, JSON.stringify({
          zoom,
          top: el.scrollTop,
          left: el.scrollLeft,
        }));
      } catch { /* ignore */ }
    };
    let pending: number | undefined;
    const scheduleSave = () => {
      window.clearTimeout(pending);
      pending = window.setTimeout(savePos, 120);
    };
    savePos();
    el.addEventListener('scroll', scheduleSave, { passive: true });
    window.addEventListener('pagehide', savePos);
    return () => {
      window.clearTimeout(pending);
      el.removeEventListener('scroll', scheduleSave);
      window.removeEventListener('pagehide', savePos);
      savePos();
    };
  }, [image, posKey, zoom, ready]);

  useEffect(() => {
    if (image && !marker && matched && ready) reveal(panel.current?.parentElement?.querySelector('mark'));
  }, [image, marker, matched, phrase, ready]);

  useEffect(() => {
    if (!(editing || saved) || !panel.current) return;
    const observer = new ResizeObserver(() => reveal(panel.current));
    observer.observe(panel.current);
    return () => observer.disconnect();
  }, [editing, saved]);

  const selectText = useCallback((text: string, before: string) => {
    setSelection({ text, before, box: locateGlyphs(page.glyphs, text, before) });
    setError('');
    setSaved(0);
  }, [page.glyphs]);

  function select(region: Region) {
    setSelection({ box: region, text: regionText(page.glyphs, region) });
    setSaved(0);
    setError('');
  }

  function point(event: PointerEvent<HTMLDivElement>, rect: DOMRect): Point {
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
  }

  function move(event: PointerEvent<HTMLDivElement>, finish = false) {
    const state = drag.current;
    if (!state || event.pointerId !== state.id) return;
    const area = rectangle(state.start, point(event, state.bounds));
    if (!finish) {
      previewRegion(preview.current, area);
      return;
    }
    drag.current = null;
    previewRegion(preview.current, null);
    if (area.w * state.bounds.width >= 3 && area.h * state.bounds.height >= 3) select(area);
  }

  // #42: NEVER prefill empty/placeholder strings like "本页无可提取文字" into a review card draft!
  function beginExcerpt() {
    if (!canExcerpt) {
      setError(zh ? '本页无可提取文字，无法摘录文字卡；可使用「图像遮挡」或先 OCR 识别。' : 'No extracted text available for an excerpt card.');
      return;
    }
    const firstValidLine = (page.body || '')
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !isPlaceholderSourceText(line)) || '';
    const suggested = (selection || region) ? excerpt : excerpt || firstValidLine;
    setFront(zh ? '复述「' + page.filename + '」第 ' + page.num + ' 页的这段内容。'
      : 'Recall the passage from ' + page.filename + ', p.' + page.num + '.');
    setBack(isPlaceholderSourceText(suggested) ? '' : suggested);
    setEditing({ mode: 'excerpt' });
    setError('');
    setSaved(0);
  }

  async function beginOcclusion() {
    const area = selection?.box || region || whole;
    setBusy(true);
    setSaved(0);
    setError('');
    try {
      const image = await crop(illustration.current!, area);
      if (alive.current) setEditing({ mode: 'occlusion', image, region: area });
    } catch {
      setError(zh ? '无法裁剪，请换一个选区。' : 'Unable to crop. Try a different region.');
    } finally {
      setBusy(false);
    }
  }

  function handleSendQuoteToComposer() {
    if (!onQuoteSelection || !selection?.text) return;
    const ref = buildPageSelectionReference(page, selection.text, selection.before ?? '');
    if (!ref) return;
    onQuoteSelection(ref);
    setSelection(null);
    window.getSelection()?.removeAllRanges();
  }

  function added(ids: number[], receipt: CardSave) {
    if (!alive.current) return;
    setEditing(null);
    setSaved(ids.length);
    if (receipt.scope_id === page.scope_id && receipt.page_version === page.page_version && receipt.linked_cards) {
      setLinks(receipt.linked_cards);
    } else {
      setError(zh ? '请重新打开原页以刷新关联卡片。' : 'Reopen the page to refresh its linked cards.');
    }
  }

  async function saveExcerpt() {
    if (isPlaceholderSourceText(back)) {
      setError(zh ? '请填写有效的原文内容，不能保存空白或占位文字。' : 'Enter valid source text before saving.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const receipt = await apiPost<CardSave>('study_cards', {
        course, scope_id: page.scope_id, page_id: page.id, page_version: page.page_version,
        region: selection ? selection.box : marker, mode: 'excerpt', front, back, include_links: true,
      });
      added(receipt.card_ids, receipt);
    } catch {
      setError(zh ? '未保存。请检查课程和原页版本，再重试。' : 'Not saved. Check the course and source version before retrying.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="source-reader" data-testid="source-reader" data-shortcuts="off" data-keep-desktop>
      <div className="source-doc-header" data-testid="source-doc-header">
        <div className="source-doc-meta">
          {readableTitle && <strong className="source-doc-title" data-testid="source-doc-title">{readableTitle}</strong>}
          <span className="source-doc-file" title={page.filename}>
            {page.filename} · {zh ? `第 ${page.num} 页` : `p.${page.num}`}
          </span>
        </div>
        <div className="source-bar">
          <div className="source-pager" role="group" aria-label={zh ? '原页翻页' : 'Page navigation'}>
            <button type="button" className="nw-btn quiet source-page-btn" data-testid="source-prev" aria-label={zh ? '上一页' : 'Previous page'}
              disabled={!page.previous || locked} onClick={() => onNavigate(page.previous!.id)}>
              <ChevronLeft size={15} /><span>{zh ? '上一页' : 'Prev'}</span>
            </button>
            <span className="source-caption source-page-pos">{zh ? `第 ${page.num} 页` : `p.${page.num}`}</span>
            <button type="button" className="nw-btn quiet source-page-btn" data-testid="source-next" aria-label={zh ? '下一页' : 'Next page'}
              disabled={!page.following || locked} onClick={() => onNavigate(page.following!.id)}>
              <span>{zh ? '下一页' : 'Next'}</span><ChevronRight size={15} />
            </button>
          </div>
          {origin !== page.id && (
            <button type="button" className="nw-btn quiet" data-testid="source-origin" disabled={locked} onClick={() => onNavigate(origin)}>
              <ArrowLeft />{zh ? '回到引用' : 'Citation'}
            </button>
          )}
          {image && <div className="source-zoom-group">
            <button type="button" className="nw-icon" aria-label={zh ? '缩小' : 'Zoom out'} disabled={zoom === 1}
              onClick={() => zoomTo(zoom - .5)}><Minus /></button>
            <button type="button" className="nw-btn quiet" aria-label={zh ? '适应宽度' : 'Fit width'}
              onClick={() => zoomTo(1)}>{zoom * 100}%</button>
            <button type="button" className="nw-icon" aria-label={zh ? '放大' : 'Zoom in'} disabled={zoom === 4}
              onClick={() => zoomTo(zoom + .5)}><Plus /></button>
            <button type="button" className="nw-icon" aria-label={zh ? '查看大图' : 'Enlarge image'} onClick={onInspect}><Maximize2 /></button>
          </div>}
        </div>
      </div>
      {image && (
        <div ref={viewport} className="source-viewport">
          <div
            className="source-sheet" data-testid="source-image" data-selecting={canSelect && selecting}
            role="group" tabIndex={canSelect ? 0 : -1}
            aria-label={zh ? '原页选区。按回车创建，方向键移动，Shift 加方向键调整大小。'
              : 'Page selection. Enter to create, arrows to move, Shift and arrows to resize.'}
            style={{ width: zoom * 100 + '%' }}
            onPointerDown={e => {
              if (!canSelect || !selecting || !e.isPrimary || e.button !== 0 || drag.current) return;
              const bounds = e.currentTarget.getBoundingClientRect();
              e.currentTarget.setPointerCapture(e.pointerId);
              e.currentTarget.dataset.dragging = 'true';
              drag.current = { id: e.pointerId, start: point(e, bounds), bounds };
            }}
            onPointerMove={e => move(e)}
            onPointerUp={e => move(e, true)}
            onLostPointerCapture={e => {
              if (drag.current && drag.current.id !== e.pointerId) return;
              delete e.currentTarget.dataset.dragging;
              drag.current = null;
              previewRegion(preview.current, null);
            }}
            onKeyDown={e => {
              if (!canSelect || e.ctrlKey || e.metaKey || e.altKey) return;
              if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(e.key)) return;
              e.preventDefault();
              e.stopPropagation();
              const current = box || { x: .15, y: .4, w: .7, h: .2 };
              select(nudge(current, e.key, e.shiftKey));
              setSelecting(true);
            }}
          >
            <img ref={illustration} src={image} width={imageSize?.width} height={imageSize?.height}
              alt={page.filename + ' p.' + page.num} draggable={false} onLoad={() => setReady(true)} />
            <RegionPreview ref={preview} />
            {box && <span className="source-mark" data-testid="source-highlight" data-picked={!!selection}
              style={position(box)} aria-hidden />}
          </div>
        </div>
      )}
      {!image && isPdf && <p className="source-caption" data-testid="source-fallback">
        {zh ? '原件不可用或此页含受保护内容，仅展示可核对的正文。'
          : 'The PDF is unavailable or protected. Only permitted text is shown.'}
      </p>}
      {image && marker && !selection && <p className="source-caption" data-testid="source-highlight-label">
        <Focus size={15} aria-hidden />
        {region ? zh ? '已定位制卡选区' : 'Card selection located'
          : matched ? zh ? '已高亮匹配的原文' : 'Matching passage highlighted'
            : zh ? '已定位本页要点' : 'Page anchor highlighted'}
      </p>}
      {image && !marker && !selection && isPdf && <p className="source-caption">
        {matched ? zh ? '匹配内容已在正文中高亮。' : 'Match highlighted in the transcript.'
          : zh ? '本页未匹配到文字位置，可对照页图框选。' : 'No text position matched. Select a region on the page.'}
      </p>}

      {/* Selection bar: ask teacher directly (#47) + clear */}
      {selection && !editing && (
        <div className="source-picked nw-swap-in" data-testid="source-selection-bar">
          <span data-testid="source-selected-text">
            {selection.text || (zh ? '选区无可提取文字，可制作遮挡卡。' : 'No text in region. Create an occlusion card instead.')}
          </span>
          {onQuoteSelection && selection.text && !isPlaceholderSourceText(selection.text) && (
            <button
              type="button"
              className="nw-btn primary"
              data-testid="source-ask-quote-btn"
              onClick={handleSendQuoteToComposer}
            >
              <MessageSquareQuote size={14} />
              <span>{zh ? '问这句' : 'Ask this'}</span>
            </button>
          )}
          <button type="button" className="nw-icon" disabled={busy} aria-label={zh ? '清除选区' : 'Clear selection'}
            onClick={() => { setSelection(null); setError(''); }}><X /></button>
        </div>
      )}

      {editable && !editing && (
        <div className="source-actions source-toolbar">
          {image && isPdf && <button type="button" className="nw-btn" data-testid="source-select" disabled={!canSelect}
            aria-pressed={selecting} onClick={() => setSelecting(!selecting)}>
            <SquareDashed />{zh ? '框选' : 'Select'}
          </button>}
          <button
            type="button"
            className="nw-btn"
            disabled={busy || !canExcerpt}
            title={!canExcerpt ? (zh ? '本页暂无可提取文字，不能制文字摘录卡' : 'No extracted text on this page') : undefined}
            data-testid="source-excerpt"
            onClick={beginExcerpt}
          >
            <TextQuote />{zh ? '摘录制卡' : 'Excerpt'}
          </button>
          {image && isPdf && <button type="button" ref={occlusionTrigger} className="nw-btn primary" data-testid="source-occlusion" disabled={!canSelect}
            onClick={beginOcclusion}><Scan />{zh ? '图像遮挡' : 'Occlude'}</button>}
        </div>
      )}
      <div ref={panel} className="source-editor">
        {editing?.mode === 'excerpt' && (
          <form className="nw-swap-in" onSubmit={e => { e.preventDefault(); void saveExcerpt(); }}>
            <label>{zh ? '卡片正面' : 'Prompt'}
              <input type="text" required maxLength={1000} value={front} data-testid="excerpt-front" onChange={e => setFront(e.target.value)} />
            </label>
            <label>{zh ? '原文摘录 · 可编辑' : 'Excerpt · editable'}
              <textarea value={back} data-testid="excerpt-back" rows={4} required maxLength={12000} onChange={e => setBack(e.target.value)} />
            </label>
            {back.length > 12000 && <p className="nw-error" role="alert">
              {zh ? '请将摘录缩短至 12,000 字以内。' : 'Shorten the excerpt to 12,000 characters.'}
            </p>}
            <div className="source-actions">
              <button type="button" className="nw-btn" disabled={busy} onClick={() => { setEditing(null); setError(''); }}>{zh ? '取消' : 'Cancel'}</button>
              <button type="submit" className="nw-btn primary" data-testid="excerpt-save" disabled={busy || !front.trim() || isPlaceholderSourceText(back) || back.length > 12000}>
                {zh ? '加入复习' : 'Add to review'}<ArrowRight />
              </button>
            </div>
          </form>
        )}
        {editing?.mode === 'occlusion' && (
          <Suspense fallback={<p role="status">{zh ? '打开画布…' : 'Opening canvas…'}</p>}>
            <OcclusionEditor
              course={course} scopeId={page.scope_id!} lang={lang} image={editing.image}
              source={{ page_id: page.id, page_version: page.page_version!, region: editing.region }}
              onSaved={added} onClose={() => { focusAfterClose.current = true; setEditing(null); }}
            />
          </Suspense>
        )}
        {!!saved && <p role="status" className="source-caption nw-swap-in" data-testid="source-saved">
          {zh ? saved + ' 张卡已加入复习，保留本页出处。' : 'Cards in review with a source link · ' + saved}
        </p>}
        {error && <p className="nw-error" role="alert">{error}</p>}
      </div>
      {!!links.length && (
        <div className="source-links" data-testid="source-links">
          <h4>{zh ? '本页复习卡' : 'Linked cards'} · {links.length}</h4>
          {links.map(link => (
            <div key={link.card_id} className="source-link">
              <span>{link.front}</span>
              {link.region && image && (
                <button type="button" className="nw-icon" aria-label={zh ? '定位选区' : 'Locate selection'} disabled={locked}
                  onClick={() => { select(link.region!); reveal(viewport.current); }}>
                  <Focus />
                </button>
              )}
              {editable && (
                <button type="button" className="nw-btn quiet" disabled={locked} data-testid="source-review"
                  onClick={() => document.dispatchEvent(new CustomEvent('naiwa:review-card', {
                    detail: { course, cardId: link.card_id, scopeId: page.scope_id },
                  }))}>
                  {zh ? '复习' : 'Review'}<ArrowUpRight />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {page.title && page.title.trim() !== readableTitle && <h4>{page.title}</h4>}
      <Transcript
        page={page}
        lang={lang}
        quote={phrase}
        onPick={(editable || onQuoteSelection) && !locked ? selectText : undefined}
      />
    </section>
  );
}
