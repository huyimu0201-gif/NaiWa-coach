import { useContext, useEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { CitationContext, type OpenSource } from '@/lib/citationScope';
import { parseCitation } from '@/lib/sourceGeometry';
import type { Lang, PageRecord } from '@/lib/types';
import { toast } from './sonner';

type Link = Pick<PageRecord, 'id' | 'title' | 'anchor'>;

export default function SourceCitation({ cite, quote, pageId, pages, onOpenPage, lang }: {
  cite: string;
  quote?: string;
  pageId?: number;
  pages?: PageRecord[];
  onOpenPage?: OpenSource;
  lang: Lang;
}) {
  const scope = useContext(CitationContext);
  const course = scope?.course;
  const open = scope?.onOpenPage ?? onOpenPage;
  const tracked = useRef(open);
  tracked.current = open;
  const [matches, setMatches] = useState<Link[]>();
  const [busy, setBusy] = useState(false);
  const version = useRef(0);
  const zh = lang === 'zh';
  const target = parseCitation(cite);
  useEffect(() => {
    setMatches(undefined);
    setBusy(false);
    return () => { version.current++; };
  }, [course, cite]);
  if (!target || !open || course === '') return <span>{cite}</span>;

  async function jump() {
    if (!target || busy) return;
    if (pageId) return tracked.current?.(pageId, cite, quote);
    const ticket = ++version.current;
    const rows = pages?.filter(p => p.num === target.num && p.filename === target.filename) ?? [];
    try {
      if (rows.length === 1) return tracked.current?.(rows[0].id, cite, quote);
      setBusy(true);
      const choices = course
        ? (await apiPost<{ matches: Link[] }>('resolve_citation', { course, ...target })).matches
        : rows;
      if (ticket !== version.current) return;
      if (choices.length === 1) tracked.current?.(choices[0].id, cite, quote);
      else if (choices.length) setMatches(choices);
      else toast.info(zh ? '本课没有可用的对应原页。' : 'No matching source page in this course.');
    } catch {
      if (ticket === version.current) toast.error(zh ? '无法读取引用，请检查本机连接。' : 'Unable to read the citation. Check the local connection.');
    } finally {
      if (ticket === version.current) setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button" data-testid="source-citation" disabled={busy}
        title={zh ? '点击定位原页' : 'Open source page'}
        className="inline-flex max-w-full items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--tint)] px-2 py-1 text-left text-xs font-medium text-[var(--accent)] hover:border-[var(--accent)] align-baseline cursor-pointer"
        onClick={() => void jump()}
      >
        <FileText className="size-3 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">{target.filename} p.{target.num}</span>
      </button>
      {matches && (
        <select
          aria-label={zh ? '同名资料，请选择原页' : 'Choose among matching sources'}
          className="max-w-full bg-[var(--card)] text-xs text-[var(--ink)]"
          value=""
          onChange={e => {
            const row = matches.find(r => r.id === Number(e.currentTarget.value));
            setMatches(undefined);
            if (row) open(row.id, cite, quote);
          }}
        >
          <option value="">{zh ? '同名资料，请选择原页' : 'Choose a matching source'}</option>
          {matches.map(p => <option key={p.id} value={p.id}>#{p.id} · {p.anchor || p.title}</option>)}
        </select>
      )}
    </>
  );
}
