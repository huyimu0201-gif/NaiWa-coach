import { useEffect, useRef, useState } from 'react';
import { BookOpenText, Search, X } from 'lucide-react';
import { fallbackManual, readManual, searchManual, type ManualTarget } from '@/lib/manual';
import { VaulDrawerShell } from './ui/VaulDrawerShell';
import '@/styles/manual.css';

interface Props {
  onClose: () => void;
  canOpen: (target: ManualTarget) => boolean;
  onNavigate: (target: ManualTarget) => void;
}

export function ManualDrawer({ onClose, canOpen, onNavigate }: Props) {
  const [sections, setSections] = useState(fallbackManual);
  const [query, setQuery] = useState('');
  const cards = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/manual', { signal: controller.signal, cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (!controller.signal.aborted) setSections(readManual(data)); })
      .catch(() => { /* The bundled guide remains usable offline. */ });
    return () => controller.abort();
  }, []);

  const results = searchManual(sections, query);
  return <VaulDrawerShell open aboveDialog overlayId="manual-drawer" testId="manual-drawer" onClose={onClose}
    maxWidthClass="max-w-5xl" panelClassName="nw-manual">
    <header>
      <h2><BookOpenText aria-hidden />使用手册</h2>
      <button className="nw-btn quiet" onClick={onClose}><X aria-hidden />关闭</button>
    </header>
    <label className="nw-manual-search">
      <Search aria-hidden />
      <input type="search" data-autofocus aria-label="搜索使用手册" placeholder="搜索功能、快捷键或设置…"
        value={query} onChange={e => { setQuery(e.target.value); cards.current?.scrollTo(0, 0); }} />
      <small role="status">{results.length} 节</small>
    </label>
    <div className="nw-manual-body">
      <nav aria-label="目录索引">
        <h3>目录索引</h3>
        {results.map((section, i) => <button key={section.id} onClick={() => {
          const card = cards.current?.children[i] as HTMLElement | undefined;
          card?.focus({ preventScroll: true });
          card?.scrollIntoView({ block: 'start' });
        }}>{section.title}</button>)}
      </nav>
      <div className="nw-manual-cards" ref={cards}>
        {!results.length && <p>没有找到匹配内容。<button className="nw-btn" onClick={() => setQuery('')}>清空搜索</button></p>}
        {results.map(s => <article tabIndex={-1} key={s.id}>
          <h3>{s.title}</h3>
          <p>{s.summary}</p>
          {s.items.map((item, i) => <section key={i}><h4>{item.title}</h4><p>{item.body}</p></section>)}
          {canOpen(s.route_target)
            ? <button className="nw-btn" aria-label={s.title + '，直达此功能'} onClick={() => onNavigate(s.route_target)}>直达此功能 →</button>
            : <small>请先选择可学习的课程。</small>}
        </article>)}
      </div>
    </div>
  </VaulDrawerShell>;
}
