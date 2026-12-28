import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { labels, traceTopics } from '@/lib/graphTrace';
import type { GraphNodeData } from '@/lib/types';

export function GraphIndex({ nodes, zh, onSelect, active, trace = false, onOpenDigest }: {
  nodes: GraphNodeData[];
  zh: boolean;
  onSelect: (id: number) => void;
  active?: number | null;
  trace?: boolean;
  onOpenDigest?: (id: number) => void;
}) {
  const [term, setTerm] = useState('');
  const [weak, setWeak] = useState(false);
  const [limit, setLimit] = useState(40);
  const matches = useMemo(() => traceTopics(nodes, term, weak), [nodes, term, weak]);
  const label = zh ? '查找考点或章节' : 'Find topic or chapter';

  return (
    <section className="nw-sheet nw-graph-index" data-trace={trace}>
      <label>
        <Search />
        <input
          type="search"
          data-testid="graph-filter"
          placeholder={label}
          aria-label={label}
          value={term}
          onChange={(e) => {
            setTerm(e.target.value);
            setLimit(40);
          }}
        />
      </label>
      {trace && (
        <button
          type="button"
          data-testid="trace-only-weak"
          aria-pressed={weak}
          onClick={() => {
            setWeak(!weak);
            setLimit(40);
          }}
        >
          {zh ? '只看薄弱' : 'Weak only'}
        </button>
      )}
      <div>
        {matches.slice(0, limit).map((n) => {
          const isCurrent = active != null && n.id === active;
          return (
            <div key={n.id} className="nw-graph-index-row" data-active={isCurrent ? 'true' : undefined}>
              <button
                type="button"
                onClick={() => onSelect(n.id)}
                data-testid="graph-topic"
                aria-current={isCurrent ? 'true' : undefined}
              >
                <span>
                  <b>{n.title}</b>
                  <small>{n.chapter || (zh ? '未分章' : 'Other')}</small>
                </span>
                <span className="nw-state" data-state={n.status}>
                  {labels[n.status][zh ? 0 : 1]}
                </span>
              </button>
              {!trace && onOpenDigest && (
                <button
                  type="button"
                  className="nw-graph-index-digest"
                  title={zh ? `查看「${n.title}」考点精华` : `Open digest for ${n.title}`}
                  onClick={() => onOpenDigest(n.id)}
                >
                  {zh ? '精华' : 'Digest'}
                </button>
              )}
            </div>
          );
        })}
        {!matches.length && <p className="nw-blank">{zh ? '未找到相关考点' : 'No matching topics'}</p>}
        {matches.length > limit && (
          <button type="button" className="nw-btn quiet" onClick={() => setLimit((n) => n + 40)}>
            {zh ? '查看更多' : 'More'}
          </button>
        )}
      </div>
      {!trace && (
        <p>
          {zh
            ? '点击条目在左侧画布聚焦该考点及一阶先修/后续关系；点「精华」直接查看本考点速览。'
            : 'Click a topic to focus it and its 1-hop neighborhood on the canvas; click Digest for notes.'}
        </p>
      )}
    </section>
  );
}
