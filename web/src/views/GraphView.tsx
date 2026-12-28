import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { GraphTrace } from '@/components/GraphTrace';
import { GraphIndex } from '@/components/GraphIndex';
import { labels, type StudyGraph, type TracePlan } from '@/lib/graphTrace';
import { ArrowRight, ChevronDown, ChevronRight, Copy, Download, HelpCircle } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { warmOverlay } from '@/lib/overlayModules';
import { useWorkspace } from '@/lib/workspaceStore';
import type { GraphNodeData, Lang, WeakChain } from '@/lib/types';
import { StrictMermaidDiagram } from '@/components/ui/StrictMermaidDiagram';
import { toast } from '@/components/ui/sonner';
import '@/styles/graph.css';

const PrerequisiteMap = lazy(() => import('@/components/PrerequisiteMap'));
const ChapterMindMap = lazy(() =>
  import('@/components/PrerequisiteMap').then((m) => ({ default: m.ChapterMindMap })),
);

const modes = [
  ['trace', '错题溯源', 'Trace mistakes'],
  ['dag', '先修关系', 'Prerequisites'],
  ['paths', '薄弱路径', 'Weak links'],
  ['mindmap', '章节思维导图', 'Chapter map'],
  ['mermaid', '流程图源码', 'Mermaid'],
] as const;
type Open = (id: number) => void;

function pickInitialDagFocus(graph: StudyGraph, preferredId?: number): number | null {
  if (!graph.nodes.length) return null;
  if (preferredId != null && graph.nodes.some((n) => n.id === preferredId)) return preferredId;
  const deg = new Map<number, number>();
  for (const e of graph.edges) {
    deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
    deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
  }
  const hasEdge = (n: GraphNodeData) => (deg.get(n.id) ?? 0) > 0;
  return (
    graph.nodes.find((n) => n.status === 'weak' && hasEdge(n))?.id ??
    graph.nodes.find((n) => n.status === 'learning' && hasEdge(n))?.id ??
    graph.nodes.find(hasEdge)?.id ??
    graph.nodes.find((n) => n.status === 'weak')?.id ??
    graph.nodes[0].id
  );
}

/** CSP-safe PNG export for the rendered StrictMermaidDiagram SVG (Blob URL only, zero data: URLs). */
async function exportRenderedSvgAsPng(container: HTMLElement | null, filename: string): Promise<boolean> {
  const svg = container?.querySelector('svg');
  if (!svg) return false;
  const vb = svg.viewBox.baseVal;
  const width = Math.max(320, Math.round(vb?.width || svg.getBoundingClientRect().width || 800));
  const height = Math.max(200, Math.round(vb?.height || svg.getBoundingClientRect().height || 480));
  const rootStyle = getComputedStyle(document.documentElement);
  const col = (name: string, fallback: string) => rootStyle.getPropertyValue(name).trim() || fallback;
  const bg = col('--paper', '#0c1114');
  const card = col('--card', '#172125');
  const ink = col('--ink', '#eef5f4');
  const mute = col('--mute', '#b4c9ce');
  const accent = col('--accent', '#7ed4c0');

  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  clone.querySelectorAll('.cc-mermaid-node').forEach((el) => {
    el.setAttribute('fill', card);
    el.setAttribute('stroke', accent);
    el.setAttribute('stroke-width', '1.5');
  });
  clone.querySelectorAll('.cc-mermaid-label').forEach((el) => {
    el.setAttribute('fill', ink);
    el.setAttribute('font-family', 'Microsoft YaHei UI, system-ui, sans-serif');
    el.setAttribute('font-size', '12');
    el.setAttribute('font-weight', '600');
  });
  clone.querySelectorAll('.cc-mermaid-edge').forEach((el) => {
    el.setAttribute('fill', 'none');
    el.setAttribute('stroke', accent);
    el.setAttribute('stroke-width', '1.6');
  });
  clone.querySelectorAll('.cc-mermaid-edge-label').forEach((el) => {
    el.setAttribute('fill', mute);
    el.setAttribute('font-family', 'Microsoft YaHei UI, system-ui, sans-serif');
    el.setAttribute('font-size', '10');
  });
  clone.querySelectorAll('.cc-mermaid-arrow').forEach((el) => {
    el.setAttribute('fill', accent);
  });

  const xml = new XMLSerializer().serializeToString(clone);
  const svgBlob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
  const svgUrl = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('svg image decode failed'));
      image.src = svgUrl;
    });
    const scale = Math.min(2, 4096 / Math.max(width, height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(width * scale);
    cv.height = Math.round(height * scale);
    const ctx = cv.getContext('2d');
    if (!ctx) return false;
    ctx.scale(scale, scale);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const pngBlob = await new Promise<Blob | null>((resolve) => {
      cv.toBlob((b) => {
        cv.width = 0;
        cv.height = 0;
        resolve(b);
      }, 'image/png');
    });
    if (!pngBlob) return false;
    const pngUrl = URL.createObjectURL(pngBlob);
    const a = document.createElement('a');
    a.href = pngUrl;
    a.download = `${filename}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
    return true;
  } catch {
    return false;
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

function WeakPaths({
  rows,
  open,
  onLearn,
  onTrace,
  zh,
  archived,
}: {
  rows: WeakChain[];
  open: Open;
  onLearn: Open;
  onTrace: (row: WeakChain) => void;
  zh: boolean;
  archived: boolean;
}) {
  const [limit, setLimit] = useState(20);
  return (
    <section className="nw-sheet nw-paths" data-testid="graph-path-list">
      {!rows.length ? (
        <p className="nw-blank">
          {zh
            ? '目前没有薄弱路径。练习后会在这里汇总失误与受影响的考点。'
            : 'No weak paths yet. Come back after practice to see mistakes and their effects.'}
        </p>
      ) : (
        <>
          <div className="nw-paths-intro">
            <p>
              {zh
                ? '先看影响较多考点的补习起点。路径中的每个考点都可以打开；点「查看错题链」会带入补习起点并定位到错题对应考点。'
                : 'Start with the most connected weak point. Open any topic in a path or trace mistakes to inspect evidence.'}
            </p>
            <details className="nw-term-explain" data-testid="weak-path-glossary">
              <summary>
                <HelpCircle />
                <span>{zh ? '名词说明：补习起点、错题对应考点与 T0 红牌' : 'Glossary: Starting point, mistake topic & T0'}</span>
                <ChevronDown />
              </summary>
              <dl>
                <div>
                  <dt>{zh ? '补习起点' : 'Repair start'}</dt>
                  <dd>
                    {zh
                      ? '路径最上游的根因考点。先补通这个节点，后续关联考点往往更容易理顺。'
                      : 'The earliest upstream prerequisite where fixing the gap unlocks downstream topics.'}
                  </dd>
                </div>
                <div>
                  <dt>{zh ? '错题对应考点' : 'Mistake topic'}</dt>
                  <dd>
                    {zh
                      ? '路径末端的失分考点。点击「查看错题链」后，顶部标题会显示这个考点，并列出可切换查看的先修依据。'
                      : 'The downstream topic where mistakes occurred; Trace opens on this topic.'}
                  </dd>
                </div>
                <div>
                  <dt>{zh ? 'T0 / T0 红牌' : 'T0 / T0 red'}</dt>
                  <dd>
                    {zh
                      ? 'T0 指课程中最高优先级的真题或考前核心复习资料；「T0 红牌」表示该核心题曾做错或尚未通过闭卷核验，建议优先补齐。'
                      : 'T0 marks highest-priority exam papers or core review items; T0 red flags unverified or missed items.'}
                  </dd>
                </div>
                <div>
                  <dt>{zh ? '省略中间考点（略 N 项）' : 'Omitted steps'}</dt>
                  <dd>
                    {zh
                      ? '当先修链较长时，错题溯源会自动折叠中间过渡节点以突出起点与错题；可在溯源链中展开说明，或在「先修关系」查看全链。'
                      : 'Long prerequisite chains fold intermediate transitions for clarity; expand in Trace or inspect in Prerequisites.'}
                  </dd>
                </div>
              </dl>
            </details>
          </div>

          {rows.slice(0, limit).map((chain) => {
            const endTitle = chain.titles.at(-1) ?? chain.title;
            const multi = chain.path.length > 1;
            const signals = [
              [zh ? '学情记忆' : 'Memory', chain.memory_count],
              [zh ? 'T0 红牌' : 'T0 red', chain.t0_red],
              [zh ? '复习红牌' : 'Review red', chain.review_red],
              [zh ? 'FSRS 遗忘' : 'Lapses', chain.fsrs_lapses],
            ].filter(([, n]) => !!n);

            return (
              <article key={chain.concept_id} data-testid="weak-path">
                <header>
                  <div className="nw-weak-head">
                    <div className="nw-weak-title-row">
                      <span className="nw-role-badge" data-role="start">
                        {zh ? '补习起点' : 'Repair start'}
                      </span>
                      <h2>{chain.title}</h2>
                    </div>
                    <span className="nw-weak-sub">
                      {multi && (
                        <>
                          {zh ? '错题对应考点：' : 'Mistake topic: '}
                          <b>{endTitle}</b>
                          {' · '}
                        </>
                      )}
                      {zh
                        ? `累计 ${chain.count} 次信号 · 影响 ${chain.affected} 个考点`
                        : `${chain.count} signals · ${chain.affected} topics affected`}
                    </span>
                  </div>
                  <div className="nw-actions">
                    <button
                      type="button"
                      className="nw-btn"
                      data-testid="weak-trace"
                      onClick={() => onTrace(chain)}
                    >
                      {zh ? '查看错题链' : 'Trace mistakes'}
                    </button>
                    {!archived && (
                      <button
                        type="button"
                        className="nw-btn primary"
                        onClick={() => onLearn(chain.concept_id)}
                      >
                        {zh ? '从这里补起' : 'Start here'}
                        <ArrowRight />
                      </button>
                    )}
                  </div>
                </header>

                <ol aria-label={zh ? '薄弱传导路径' : 'Weak link path'}>
                  {chain.path.map((id, i) => {
                    const isStart = i === 0;
                    const isEnd = i === chain.path.length - 1;
                    const stepRole =
                      isStart && isEnd
                        ? zh
                          ? '补习起点 · 错题考点'
                          : 'Start & mistake'
                        : isStart
                          ? zh
                            ? '补习起点'
                            : 'Repair start'
                          : isEnd
                            ? zh
                              ? '错题对应考点'
                              : 'Mistake topic'
                            : zh
                              ? '关联节点'
                              : 'Link';
                    return (
                      <li key={id}>
                        {i > 0 && <ChevronRight aria-hidden="true" />}
                        <button type="button" onClick={() => open(id)}>
                          <small className="nw-path-role" data-role={isEnd ? 'target' : isStart ? 'start' : 'mid'}>
                            {stepRole}
                          </small>
                          <span>{chain.titles[i]}</span>
                        </button>
                      </li>
                    );
                  })}
                </ol>

                {signals.length > 0 && (
                  <div className="nw-weak-signals">
                    <p>{signals.map(([label, n]) => `${label} ${n}`).join(' · ')}</p>
                    {!!chain.t0_red && (
                      <details className="nw-inline-explain">
                        <summary>
                          <HelpCircle />
                          {zh ? '什么是 T0 红牌？' : 'What is T0 red?'}
                        </summary>
                        <p>
                          {zh
                            ? 'T0 是课程中的考前核心真题/必考资料；红牌说明曾做错或未完成闭卷验证，建议点「查看错题链」回看对应原题与先修依据。'
                            : 'T0 denotes highest-priority exam items; red means a prior miss or pending closed-book check.'}
                        </p>
                      </details>
                    )}
                  </div>
                )}
              </article>
            );
          })}

          {rows.length > limit && (
            <button type="button" className="nw-btn" onClick={() => setLimit((n) => n + 20)}>
              {zh ? '更多路径' : 'More paths'}
            </button>
          )}
        </>
      )}
    </section>
  );
}

export function GraphView({
  course,
  dataVersion = 0,
  onSelectConceptForTutor,
  lang,
  archived,
  onPlan,
  openingPlan,
  initialTraceId,
  initialTraceQuestionId,
}: TracePlan & {
  course: string;
  dataVersion?: number;
  onSelectConceptForTutor: Open;
  lang: Lang;
  initialTraceId?: number;
  initialTraceQuestionId?: number;
}) {
  const ui = useWorkspace();
  const zh = lang === 'zh';
  const [graph, setGraph] = useState<StudyGraph>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [tab, setTab] = useState<(typeof modes)[number][0]>('trace');
  const [chain, setChain] = useState<WeakChain>();
  const [dagFocusedId, setDagFocusedId] = useState<number | null>(null);
  const [dagMode, setDagMode] = useState<'focus' | 'all'>('focus');
  const [dagFocusTrigger, setDagFocusTrigger] = useState(0);
  const [exportingMermaid, setExportingMermaid] = useState(false);
  const mermaidBoxRef = useRef<HTMLDivElement>(null);

  const open = (conceptId: number) => {
    warmOverlay('nodeDigest');
    const evergreen = !!graph?.nodes.find((n) => n.id === conceptId)?.evergreen;
    ui.panel.set({ kind: 'nodeDigest', course, conceptId, evergreen });
  };

  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    const apply = (result: StudyGraph) => {
      if (!current) return;
      setGraph(result);
      setDagFocusedId((prev) =>
        prev != null && result.nodes.some((n) => n.id === prev)
          ? prev
          : pickInitialDagFocus(result, initialTraceId),
      );
    };
    setFailed(false);
    apiPost<StudyGraph>('graph', { course }, apply, controller.signal)
      .then(apply)
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [course, dataVersion, retry, initialTraceId]);

  const effectiveDagFocus = useMemo(() => {
    if (!graph) return null;
    if (dagFocusedId != null && graph.nodes.some((n) => n.id === dagFocusedId)) return dagFocusedId;
    return pickInitialDagFocus(graph, chain?.concept_id ?? initialTraceId);
  }, [graph, dagFocusedId, chain?.concept_id, initialTraceId]);

  const total = graph?.nodes.length ?? 0;

  const handleCopyMermaid = async () => {
    if (!graph) return;
    try {
      await navigator.clipboard.writeText(graph.mermaid);
      toast.success(zh ? '已复制 Mermaid 源码' : 'Mermaid source copied');
    } catch {
      toast.error(zh ? '无法写入剪贴板' : 'Clipboard unavailable');
    }
  };

  const handleExportMermaidPng = async () => {
    if (exportingMermaid) return;
    setExportingMermaid(true);
    try {
      const ok = await exportRenderedSvgAsPng(
        mermaidBoxRef.current,
        `${course.replace(/[\\/:*?"<>|]/g, '_')}-先修关系图`,
      );
      if (ok) toast.success(zh ? '已导出关系图图片 (PNG)' : 'Diagram PNG exported');
      else toast.error(zh ? '请切换到图形视图后再导出图片' : 'Switch to diagram view to export PNG');
    } finally {
      setExportingMermaid(false);
    }
  };

  return (
    <div className="nw-page nw-graph" data-testid="graph-view">
      <header className="nw-heading">
        <h1>{zh ? '知识图谱' : 'Knowledge graph'}</h1>
        <div className="nw-segment" role="group" aria-label={zh ? '图谱视图' : 'Graph view'}>
          {modes.map(([id, cn, en]) => (
            <button
              key={id}
              type="button"
              aria-pressed={tab === id}
              data-testid={'graph-tab-' + id}
              onClick={() => setTab(id)}
            >
              {zh ? cn : en}
              {id === 'paths' && !!graph?.weak_chains?.length && ' · ' + graph.weak_chains.length}
            </button>
          ))}
        </div>
      </header>
      {failed ? (
        <div className="nw-blank" role="alert">
          <p>{zh ? '图谱暂时无法加载' : 'Could not load graph'}</p>
          <button type="button" className="nw-btn" onClick={() => setRetry((n) => n + 1)}>
            {zh ? '重试' : 'Retry'}
          </button>
        </div>
      ) : !graph ? (
        <p role="status" className="nw-loading">
          {zh ? '读取考点…' : 'Loading…'}
        </p>
      ) : !total ? (
        <p className="nw-sheet nw-blank">
          {zh ? '还没有考点。在分步课堂中完成本地分章后再打开图谱。' : 'No topics. Build an outline in Tutor first.'}
        </p>
      ) : (
        <>
          <div className="nw-graph-stats">
            {(Object.keys(labels) as GraphNodeData['status'][]).map((k) => (
              <span key={k} className="nw-state" data-state={k}>
                {labels[k][zh ? 0 : 1]} {graph.nodes.filter((n) => n.status === k).length}
              </span>
            ))}
            <span>
              {zh ? '到期 ' : 'Due '}
              {graph.nodes.reduce((sum, node) => sum + node.fsrs_due_count, 0)}
            </span>
          </div>

          {tab === 'trace' && (
            <GraphTrace
              key={graph.scope_id}
              course={course}
              graph={graph}
              open={open}
              lang={lang}
              archived={archived}
              initialTraceId={chain?.path.at(-1) ?? initialTraceId}
              initialTraceQuestionId={chain ? undefined : initialTraceQuestionId}
              initialVia={chain?.path.at(-2)}
              initialStartId={chain?.concept_id}
              onPlan={onPlan}
              openingPlan={openingPlan}
            />
          )}

          {tab === 'dag' && (
            <div className="nw-graph-grid">
              <Suspense
                fallback={
                  <p role="status" className="nw-loading">
                    {zh ? '加载中…' : 'Loading…'}
                  </p>
                }
              >
                <PrerequisiteMap
                  graph={graph}
                  zh={zh}
                  open={open}
                  onLearn={onSelectConceptForTutor}
                  archived={archived}
                  focusedId={effectiveDagFocus}
                  onFocusChange={(id) => {
                    setDagFocusedId(id);
                    setDagFocusTrigger((n) => n + 1);
                  }}
                  mode={dagMode}
                  onModeChange={setDagMode}
                  focusTrigger={dagFocusTrigger}
                />
              </Suspense>
              <GraphIndex
                nodes={graph.nodes}
                zh={zh}
                active={effectiveDagFocus}
                onSelect={(id) => {
                  setDagFocusedId(id);
                  setDagFocusTrigger((n) => n + 1);
                }}
                onOpenDigest={open}
              />
            </div>
          )}

          {tab === 'paths' && (
            <WeakPaths
              rows={graph.weak_chains ?? []}
              open={open}
              zh={zh}
              archived={archived}
              onTrace={(item) => {
                setChain(item);
                setTab('trace');
                window.scrollTo({ top: 0, behavior: 'instant' });
              }}
              onLearn={onSelectConceptForTutor}
            />
          )}

          {tab === 'mindmap' && (
            <Suspense
              fallback={
                <p role="status" className="nw-loading">
                  {zh ? '正在准备交互式思维导图…' : 'Loading interactive mind map…'}
                </p>
              }
            >
              <ChapterMindMap
                graph={graph}
                course={course}
                zh={zh}
                archived={archived}
                onOpenLesson={archived ? open : onSelectConceptForTutor}
              />
            </Suspense>
          )}

          {tab === 'mermaid' && (
            <section className="nw-sheet nw-mermaid" ref={mermaidBoxRef}>
              <header className="nw-mermaid-header">
                <div>
                  <h2>{zh ? '先修关系流程图' : 'Prerequisite flowchart'}</h2>
                  <p className="nw-mermaid-sub">
                    {zh
                      ? '可复制 Mermaid 源码粘贴到笔记软件，或直接导出为 PNG 图片分享。'
                      : 'Copy Mermaid source for note apps or export as PNG.'}
                  </p>
                </div>
                <div className="nw-actions">
                  <button
                    type="button"
                    className="nw-btn"
                    data-testid="mermaid-copy-source"
                    onClick={() => void handleCopyMermaid()}
                  >
                    <Copy />
                    {zh ? '复制 Mermaid 源码' : 'Copy Mermaid source'}
                  </button>
                  <button
                    type="button"
                    className="nw-btn primary"
                    data-testid="mermaid-export-png"
                    disabled={exportingMermaid}
                    onClick={() => void handleExportMermaidPng()}
                  >
                    <Download />
                    {exportingMermaid ? (zh ? '导出中…' : 'Exporting…') : zh ? '导出图片' : 'Export PNG'}
                  </button>
                </div>
              </header>
              <StrictMermaidDiagram source={graph.mermaid} onNodeClick={open} lang={lang} />
            </section>
          )}
        </>
      )}
    </div>
  );
}
