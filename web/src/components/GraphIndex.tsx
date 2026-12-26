import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { labels, traceTopics } from '@/lib/graphTrace';
import type { GraphNodeData } from '@/lib/types';

export function GraphIndex({ nodes, zh, onSelect, active, trace = false }: {
  nodes: GraphNodeData[]; zh: boolean; onSelect: (id: number) => void; active?: number; trace?: boolean;
}) {
  const [term, setTerm] = useState('');
  const [weak, setWeak] = useState(false);
  const [limit, setLimit] = useState(40);
  const matches = useMemo(() => traceTopics(nodes, term, weak), [nodes, term, weak]);
  const label = zh ? '查找考点或章节' : 'Find topic or chapter';
  return <section className="nw-sheet nw-graph-index" data-trace={trace}>
    <label><Search /><input type="search" data-testid="graph-filter" placeholder={label}
      aria-label={label} value={term} onChange={e => { setTerm(e.target.value); setLimit(40); }} /></label>
    {trace && <button type="button" data-testid="trace-only-weak" aria-pressed={weak}
      onClick={() => { setWeak(!weak); setLimit(40); }}>{zh ? '只看薄弱' : 'Weak only'}</button>}
    <div>
      {matches.slice(0, limit).map(n => <button key={n.id} type="button" onClick={() => onSelect(n.id)}
        data-testid="graph-topic" aria-current={trace && n.id === active ? 'true' : undefined}>
        <span><b>{n.title}</b><small>{n.chapter}</small></span>
        <span className="nw-state" data-state={n.status}>{labels[n.status][zh ? 0 : 1]}</span>
      </button>)}
      {!matches.length && <p className="nw-blank">{zh ? '未找到相关考点' : 'No matching topics'}</p>}
      {matches.length > limit && <button className="nw-btn quiet" onClick={() => setLimit(n => n + 40)}>{zh ? '查看更多' : 'More'}</button>}
    </div>
    {!trace && <p>{zh ? '点击考点看精华，带星标的考点保留长期复习。' : 'Open a topic for its digest. Filled stars mark long-term review.'}</p>}
  </section>;
}
