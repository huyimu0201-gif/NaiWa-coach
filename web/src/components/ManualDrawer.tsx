import { useEffect, useRef, useState } from 'react';
import { BookOpenText, Search, X } from 'lucide-react';
import { englishManual, fallbackManual, readManual, searchManual, type ManualTarget } from '@/lib/manual';
import { VaulDrawerShell } from './ui/VaulDrawerShell';
import '@/styles/manual.css';

interface Props {
  lang: 'zh' | 'en';
  onClose: () => void;
  canOpen: (target: ManualTarget) => boolean;
  onNavigate: (target: ManualTarget) => void;
}

const labels = {
  zh: { title: '使用手册', close: '关闭', search: '搜索使用手册', placeholder: '搜索功能、快捷键或设置…',
    index: '目录索引', empty: '没有找到匹配内容。', reset: '清空搜索', go: '直达此功能', needCourse: '请先选择可学习的课程。' },
  en: { title: 'User manual', close: 'Close', search: 'Search the manual', placeholder: 'Search features, shortcuts or settings…',
    index: 'Contents', empty: 'No matching sections.', reset: 'Clear search', go: 'Open feature', needCourse: 'Select an available course first.' },
};

export function ManualDrawer({ lang, onClose, canOpen, onNavigate }: Props) {
  const t = labels[lang];
  const [guide, setGuide] = useState<{ lang: string; sections: typeof fallbackManual }>();
  const sections = guide?.lang === lang ? guide.sections : lang === 'en' ? englishManual : fallbackManual;
  const [query, setQuery] = useState('');
  const cards = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/manual?lang=' + lang, { signal: controller.signal, cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (!controller.signal.aborted) setGuide({ lang, sections: readManual(data, lang) }); })
      .catch(() => { /* The bundled guide remains usable offline. */ });
    return () => controller.abort();
  }, [lang]);

  const results = searchManual(sections, query);
  return <VaulDrawerShell open aboveDialog overlayId="manual-drawer" testId="manual-drawer" onClose={onClose}
    maxWidthClass="max-w-5xl" panelClassName="nw-manual">
    <header>
      <h2><BookOpenText aria-hidden />{t.title}</h2>
      <button className="nw-btn quiet" onClick={onClose}><X aria-hidden />{t.close}</button>
    </header>
    <label className="nw-manual-search">
      <Search aria-hidden />
      <input type="search" data-autofocus aria-label={t.search} placeholder={t.placeholder}
        value={query} onChange={e => { setQuery(e.target.value); cards.current?.scrollTo(0, 0); }} />
      <small role="status">{results.length} {lang === 'zh' ? '节' : results.length === 1 ? 'section' : 'sections'}</small>
    </label>
    <div className="nw-manual-body">
      <nav aria-label={t.index}>
        <h3>{t.index}</h3>
        {results.map((section, i) => <button key={section.id} onClick={() => {
          const card = cards.current?.children[i] as HTMLElement | undefined;
          card?.focus({ preventScroll: true });
          card?.scrollIntoView({ block: 'start' });
        }}>{section.title}</button>)}
      </nav>
      <div className="nw-manual-cards" ref={cards}>
        {!results.length && <p>{t.empty} <button className="nw-btn" onClick={() => setQuery('')}>{t.reset}</button></p>}
        {results.map(s => <article tabIndex={-1} key={s.id}>
          <h3>{s.title}</h3>
          <p>{s.summary}</p>
          {s.items.map((item, i) => <section key={i}><h4>{item.title}</h4><p>{item.body}</p></section>)}
          {canOpen(s.route_target)
            ? <button className="nw-btn" aria-label={s.title + ' · ' + t.go} onClick={() => onNavigate(s.route_target)}>{t.go} →</button>
            : <small>{t.needCourse}</small>}
        </article>)}
      </div>
    </div>
  </VaulDrawerShell>;
}
