import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { BookOpenText, ChevronLeft, ChevronRight } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { useOverlayLayer } from '@/lib/overlayStack';
import type { Lang } from '@/lib/types';

export const PAGE_SIZE = 50;

export function WindowNav({ offset, total, lang, move }: {
  offset: number; total: number; lang: Lang; move: (offset: number) => void;
}) {
  if (total <= PAGE_SIZE) return null;
  return <div className="nw-window-nav" role="group" aria-label={lang === 'zh' ? '分页' : 'Pagination'}>
    <button type="button" className="nw-icon" disabled={offset === 0} aria-label={lang === 'zh' ? '上一页' : 'Previous page'}
      onClick={() => move(Math.max(0, offset - PAGE_SIZE))}><ChevronLeft /></button>
    <span aria-live="polite">{offset + 1}–{Math.min(offset + PAGE_SIZE, total)} / {total}</span>
    <button type="button" className="nw-icon" disabled={offset + PAGE_SIZE >= total} aria-label={lang === 'zh' ? '下一页' : 'Next page'}
      onClick={() => move(offset + PAGE_SIZE)}><ChevronRight /></button>
  </div>;
}

type Page = { id: number; filename: string; num: number; snippet?: string };
type Question = { id: number; page_id: number; snippet: string };
type Material = { file_id: number; path: string };
type Result = { total: number; pages?: Page[]; questions?: Question[]; files?: Material[] };
type Tab = 'materials' | 'pages' | 'question_bank';
type Open = (id: number, cite?: string, quote?: string) => void;
const CatalogRow = memo(function CatalogRow({ item, onSelect }: {
  item: Material | Page | Question; onSelect: (item: Material | Page | Question) => void;
}) {
  const label = 'path' in item ? item.path : 'filename' in item ? item.filename + ' p.' + item.num : '#' + item.id;
  const text = 'snippet' in item ? item.snippet : '';
  return <button type="button" className="nw-catalog-row" onClick={() => onSelect(item)}>
    <strong>{label}</strong>{text && <span>{text}</span>}<ChevronRight size={15} />
  </button>;
});

export function CatalogWindow({ course, conceptId, lang, onOpen, floating = false }: {
  course: string; conceptId?: number; lang: Lang; onOpen: Open;
  /** Open as a popover from a toolbar instead of pushing the page down. */
  floating?: boolean;
}) {
  const zh = lang === 'zh';
  const root = useRef<HTMLDetailsElement>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [file, setFile] = useState<Material | null>(null);
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const tabs: [Tab, string][] = [
    ['materials', zh ? '资料' : 'Materials'], ['pages', zh ? '原页' : 'Pages'], ['question_bank', zh ? '题库' : 'Questions'],
  ];
  const choose = useCallback((next: Tab | null, item: Material | null = null) => {
    setFile(item); setTab(next); setOffset(0); setResult(null);
  }, []);
  const dismiss = useCallback(() => {
    const el = root.current;
    if (!el?.open) return;
    if (el.contains(document.activeElement)) el.querySelector('summary')?.focus({ preventScroll: true });
    el.open = false;
  }, []);
  const select = useCallback((item: Material | Page | Question) => {
    if ('path' in item) { choose('pages', item); return; }
    if (floating) dismiss();
    if ('filename' in item) onOpen(item.id, '(' + item.filename + ' p.' + item.num + ')');
    else onOpen(item.page_id, '', item.snippet);
  }, [choose, onOpen, floating, dismiss]);
  const popped = floating && tab !== null;
  useOverlayLayer('catalog-popover', 'popover', popped, dismiss);
  useEffect(() => {
    if (!popped) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) dismiss();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [popped, dismiss]);
  useEffect(() => {
    if (!tab) return;
    const controller = new AbortController();
    setError('');
    setResult(null);
    void apiPost<Result>(tab, { course, offset, limit: PAGE_SIZE, concept_id: conceptId, file_id: file?.file_id },
      undefined, controller.signal).then(value => {
        if (!controller.signal.aborted) setResult(value);
      }).catch(err => { if (!controller.signal.aborted) setError(String(err)); });
    return () => controller.abort();
  }, [tab, course, conceptId, file, offset]);
  return <details ref={root} className={floating ? 'nw-catalog nw-catalog-float' : 'nw-catalog'}
    onToggle={e => choose(e.currentTarget.open ? conceptId ? 'pages' : 'materials' : null)}>
    <summary>{floating && <BookOpenText size={15} aria-hidden />}<span>{conceptId ? (zh ? '浏览本节全部原页' : 'Browse all source pages')
      : (zh ? '浏览资料、原页与题库' : 'Browse materials, pages and questions')}</span></summary>
    {tab && <div className={floating ? 'nw-popover nw-pop nw-catalog-pop' : undefined}>
      {!conceptId && <div className="nw-actions">
        {tabs.map(([key, label]) => <button key={key} className="nw-btn quiet" type="button" aria-pressed={tab === key}
          onClick={() => { if (tab !== key || file) choose(key); }}>{label}</button>)}
      </div>}
      {file && <p className="nw-help">{file.path}</p>}
      {error ? <p role="alert" className="nw-swap-in">{error}</p> : !result ? <small role="status">{zh ? '正在读取…' : 'Loading…'}</small>
        : !result.total ? <small className="nw-swap-in">{zh ? '暂无可显示的条目' : 'No entries available'}</small> : <>
          <WindowNav offset={offset} lang={lang} total={result.total} move={setOffset} />
          <div className="nw-catalog-rows nw-swap-in" key={offset}>
            {(result.files ?? result.pages ?? result.questions)?.map(item =>
              <CatalogRow key={'path' in item ? item.file_id : item.id} item={item} onSelect={select} />)}
          </div>
        </>}
    </div>}
  </details>;
}
