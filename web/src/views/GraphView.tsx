import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { GraphTrace } from '@/components/GraphTrace';
import { GraphIndex } from '@/components/GraphIndex';
import { labels, type StudyGraph, type TracePlan } from '@/lib/graphTrace';
import { ArrowRight, ChevronRight, ChevronDown, Copy } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { warmOverlay } from '@/lib/overlayModules';
import { useWorkspace } from '@/lib/workspaceStore';
import type { GraphNodeData, GraphResponse, Lang, WeakChain } from '@/lib/types';
import { StrictMermaidDiagram } from '@/components/ui/StrictMermaidDiagram';
import { toast } from '@/components/ui/sonner';
import '@/styles/graph.css';

const PrerequisiteMap = lazy(() => import('@/components/PrerequisiteMap'));
const modes = [
  ['trace', '错题溯源', 'Trace mistakes'],
  ['dag', '先修关系', 'Prerequisites'],
  ['paths', '薄弱路径', 'Weak links'],
  ['mindmap', '章节思维导图', 'Chapter map'],
  ['mermaid', 'Mermaid', 'Mermaid'],
] as const;
type Open = (id: number) => void;

function WeakPaths({ rows, open, onLearn, onTrace, zh, archived }: {
  rows: WeakChain[]; open: Open; onLearn: Open; onTrace: (row: WeakChain) => void; zh: boolean; archived: boolean;
}) {
  const [limit, setLimit] = useState(20);
  return <section className="nw-sheet nw-paths" data-testid="graph-path-list">
    {!rows.length ? <p className="nw-blank">{zh ? '目前没有薄弱路径。练习后会在这里汇总失误与受影响的考点。'
      : 'No weak paths yet. Come back after practice to see mistakes and their effects.'}</p> : <>
      <p>{zh ? '先看影响较多考点的起点。路径中的每个考点都可以打开，同一次失误可能有多项记录，汇总已去重。'
        : 'Start with the most connected weak point. Open any topic in a path. Totals account for overlapping signals.'}</p>
      {rows.slice(0, limit).map(chain => <article key={chain.concept_id} data-testid="weak-path">
        <header><div><h2>{chain.title}</h2><span>
          {zh ? '累计 ' + chain.count + ' 次 · 影响 ' + chain.affected + ' 个考点' : chain.count + ' signals · ' + chain.affected + ' topics affected'}
        </span></div>
        <div className="nw-actions">
          <button className="nw-btn" data-testid="weak-trace" onClick={() => onTrace(chain)}>
            {zh ? '查看错题链' : 'Trace mistakes'}
          </button>
          {!archived && <button className="nw-btn" onClick={() => onLearn(chain.concept_id)}>{zh ? '从这里补起' : 'Start here'}<ArrowRight /></button>}
        </div></header>
        <ol>{chain.path.map((id, i) =>
          <li key={id}>{i > 0 && <ChevronRight />}<button onClick={() => open(id)}>{chain.titles[i]}</button></li>)}</ol>
        <p>{[
          [zh ? '学情记忆' : 'Memory', chain.memory_count], [zh ? 'T0 红牌' : 'T0 red', chain.t0_red],
          [zh ? '复习红牌' : 'Review red', chain.review_red], [zh ? 'FSRS 遗忘' : 'Lapses', chain.fsrs_lapses],
        ].filter(([, n]) => !!n).map(([label, n]) => label + ' ' + n).join(' · ')}</p>
      </article>)}
      {rows.length > limit && <button className="nw-btn" onClick={() => setLimit(n => n + 20)}>{zh ? '更多路径' : 'More paths'}</button>}
    </>}
  </section>;
}

function Chapters({ graph, course, open, zh }: { graph: GraphResponse; course: string; open: Open; zh: boolean }) {
  const chapters = useMemo(() => {
    const groups = new Map<string, GraphNodeData[]>();
    for (const node of graph.nodes) {
      if (!groups.has(node.chapter)) groups.set(node.chapter, []);
      groups.get(node.chapter)!.push(node);
    }
    return [...groups];
  }, [graph]);
  return <section data-testid="graph-mindmap-canvas" className="nw-sheet nw-chapters">
    <header><h2>{course}</h2>
      <button className="nw-btn" onClick={async () => {
        try { await navigator.clipboard.writeText(graph.markmap_md); toast.success(zh ? '已复制章节 Markdown' : 'Chapter Markdown copied'); }
        catch { toast.error(zh ? '无法写入剪贴板' : 'Clipboard unavailable'); }
      }}><Copy />Markdown</button>
    </header>
    <div>
      {chapters.map(([title, children]) => <details key={title} open>
        <summary><ChevronDown />{title || (zh ? '其他' : 'Other')} <small>{children.length}</small></summary>
        <div>{children.map(n => <button key={n.id} className="nw-state" data-state={n.status} onClick={() => open(n.id)}>
          {n.title}{!!n.fsrs_due_count && ' · ' + n.fsrs_due_count}
        </button>)}</div>
      </details>)}
    </div>
  </section>;
}

export function GraphView({ course, dataVersion = 0, onSelectConceptForTutor, lang, archived, onPlan, openingPlan,
  initialTraceId, initialTraceQuestionId }: TracePlan & {
  course: string; dataVersion?: number; onSelectConceptForTutor: Open; lang: Lang;
  initialTraceId?: number; initialTraceQuestionId?: number;
}) {
  const ui = useWorkspace();
  const zh = lang === 'zh';
  const [graph, setGraph] = useState<StudyGraph>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [tab, setTab] = useState<typeof modes[number][0]>('trace');
  const [chain, setChain] = useState<WeakChain>();
  const open = (conceptId: number) => {
    warmOverlay('nodeDigest');
    const evergreen = !!graph?.nodes.find(n => n.id === conceptId)?.evergreen;
    ui.panel.set({ kind: 'nodeDigest', course, conceptId, evergreen });
  };
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    const apply = (result: StudyGraph) => { if (current) setGraph(result); };
    setFailed(false);
    apiPost<StudyGraph>('graph', { course }, apply, controller.signal).then(apply).catch(() => { if (current) setFailed(true); });
    return () => { current = false; controller.abort(); };
  }, [course, dataVersion, retry]);
  const total = graph?.nodes.length ?? 0;
  return <div className="nw-page nw-graph" data-testid="graph-view">
    <header className="nw-heading">
      <h1>{zh ? '知识图谱' : 'Knowledge graph'}</h1>
      <div className="nw-segment" role="group" aria-label={zh ? '图谱视图' : 'Graph view'}>
        {modes.map(([id, cn, en]) => <button key={id} aria-pressed={tab === id}
          data-testid={'graph-tab-' + id} onClick={() => setTab(id)}>{zh ? cn : en}
          {id === 'paths' && !!graph?.weak_chains?.length && ' · ' + graph.weak_chains.length}
        </button>)}
      </div>
    </header>
    {failed ? <div className="nw-blank" role="alert">
      <p>{zh ? '图谱暂时无法加载' : 'Could not load graph'}</p>
      <button className="nw-btn" onClick={() => setRetry(n => n + 1)}>{zh ? '重试' : 'Retry'}</button>
    </div> : !graph ? <p role="status" className="nw-loading">{zh ? '读取考点…' : 'Loading…'}</p> :
    !total ? <p className="nw-sheet nw-blank">{zh ? '还没有考点。在分步精讲中完成本地分章后再打开图谱。' : 'No topics. Build an outline in Tutor first.'}</p> : <>
      <div className="nw-graph-stats">
        {(Object.keys(labels) as GraphNodeData['status'][]).map(k => <span key={k} className="nw-state" data-state={k}>
          {labels[k][zh ? 0 : 1]} {graph.nodes.filter(n => n.status === k).length}</span>)}
        <span>{zh ? '到期 ' : 'Due '}{graph.nodes.reduce((sum, node) => sum + node.fsrs_due_count, 0)}</span>
      </div>
      {tab === 'trace' && <GraphTrace key={graph.scope_id} course={course} graph={graph} open={open} lang={lang}
        archived={archived} initialTraceId={chain?.path.at(-1) ?? initialTraceId}
        initialTraceQuestionId={chain ? undefined : initialTraceQuestionId} initialVia={chain?.path.at(-2)}
        onPlan={onPlan} openingPlan={openingPlan} />}
      {tab === 'dag' && <div className="nw-graph-grid">
        <Suspense fallback={<p role="status" className="nw-loading">{zh ? '加载中…' : 'Loading…'}</p>}>
          <PrerequisiteMap graph={graph} zh={zh} open={open} />
        </Suspense>
        <GraphIndex nodes={graph.nodes} zh={zh} onSelect={open} />
      </div>}
      {tab === 'paths' && <WeakPaths rows={graph.weak_chains ?? []} open={open} zh={zh} archived={archived}
        onTrace={item => { setChain(item); setTab('trace'); window.scrollTo({ top: 0, behavior: 'instant' }); }}
        onLearn={onSelectConceptForTutor} />}
      {tab === 'mindmap' && <Chapters graph={graph} course={course} open={open} zh={zh} />}
      {tab === 'mermaid' && <div className="nw-sheet nw-mermaid"><StrictMermaidDiagram source={graph.mermaid} onNodeClick={open} lang={lang} /></div>}
    </>}
  </div>;
}
