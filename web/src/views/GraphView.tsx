import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GraphTrace } from '@/components/GraphTrace';
import { GraphIndex } from '@/components/GraphIndex';
import { labels, type StudyGraph, type TracePlan } from '@/lib/graphTrace';
import { AlertTriangle, ArrowRight, ChevronDown, ChevronRight, Copy, Download, HelpCircle, Layers, Play, Sparkles, Workflow } from 'lucide-react';
import { apiPost, studyApi, type RepairPath, type TeacherTrace } from '@/lib/api';
import { warmOverlay } from '@/lib/overlayModules';
import { useWorkspace } from '@/lib/workspaceStore';
import type { GraphNodeData, Lang, WeakChain } from '@/lib/types';
import type { HistoryGraphMode } from '@/lib/viewHistory';
import type { CanvasControls } from '@/components/LogicCanvas';
import { StrictMermaidDiagram } from '@/components/ui/StrictMermaidDiagram';
import { toast } from '@/components/ui/sonner';
import '@/styles/graph.css';

const PrerequisiteMap = lazy(() => import('@/components/PrerequisiteMap'));
const ChapterMindMap = lazy(() =>
  import('@/components/PrerequisiteMap').then((m) => ({ default: m.ChapterMindMap })),
);

export type GraphMode = HistoryGraphMode;

const FULL_MODES = [
  ['trace', '错题溯源', 'Trace mistakes', 'Trace'],
  ['dag', '先修关系', 'Prerequisites', 'Prereqs'],
  ['paths', '薄弱路径', 'Weak links', 'Weak'],
  ['mermaid', '流程图源码', 'Mermaid', 'Mermaid'],
] as const;

type Open = (id: number) => void;

function pickInitialDagFocus(graph: StudyGraph, preferredId?: number | null): number | null {
  if (!graph.nodes.length) return null;
  if (preferredId != null && graph.nodes.some((n) => n.id === preferredId)) return preferredId;
  const weakChainTarget = graph.weak_chains?.[0]?.path.at(-1) ?? graph.weak_chains?.[0]?.concept_id;
  if (weakChainTarget != null && graph.nodes.some((n) => n.id === weakChainTarget)) return weakChainTarget;
  const deg = new Map<number, number>();
  for (const e of graph.edges) {
    deg.set(e.source, (deg.get(e.source) ?? 0) + 1);
    deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
  }
  const hasEdge = (n: GraphNodeData) => (deg.get(n.id) ?? 0) > 0;
  return (
    graph.nodes.find((n) => n.status === 'weak' && hasEdge(n))?.id ??
    graph.nodes.find((n) => n.status === 'weak')?.id ??
    graph.nodes.find((n) => n.status === 'learning' && hasEdge(n))?.id ??
    graph.nodes.find(hasEdge)?.id ??
    graph.nodes[0].id
  );
}

/**
 * Find the actual rendered Mermaid diagram SVG — never an icon SVG inside a button (#39).
 */
export function findMermaidDiagramSvg(container: HTMLElement | null): SVGSVGElement | null {
  if (!container) return null;
  return Array.from(container.querySelectorAll<SVGSVGElement>('svg[data-mermaid-diagram]'))
    .find(svg => !svg.closest('button') && svg.querySelector('rect.cc-mermaid-node')) ?? null;
}

/** Serialize the renderer-owned SVG with standalone colors and intrinsic dimensions. */
async function exportRenderedSvgAsPng(svg: SVGSVGElement, filename: string): Promise<boolean> {
  if (!svg.isConnected || !svg.querySelector('text.cc-mermaid-label')?.textContent?.trim()) return false;
  const { width, height } = svg.viewBox.baseVal;
  if (!(width >= 168 && height >= 52)) return false;
  const scale = Math.min(3, 16384 / Math.max(width, height), Math.sqrt(32_000_000 / (width * height)));
  const pixelsX = Math.ceil(width * scale);
  const pixelsY = Math.ceil(height * scale);
  const rootStyle = getComputedStyle(document.documentElement);
  const col = (name: string, fallback: string) => rootStyle.getPropertyValue(name).trim() || fallback;
  const bg = col('--paper', '#0c1114');
  const card = col('--card', '#172125');
  const ink = col('--ink', '#eef5f4');
  const mute = col('--mute', '#b4c9ce');
  const accent = col('--accent', '#7ed4c0');

  const clone = svg.cloneNode(true) as SVGSVGElement;
  // XMLSerializer supplies the namespace. A second xmlns breaks decoding in Chromium.
  clone.setAttribute('width', String(pixelsX));
  clone.setAttribute('height', String(pixelsY));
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
    const cv = document.createElement('canvas');
    cv.width = pixelsX;
    cv.height = pixelsY;
    const ctx = cv.getContext('2d');
    if (!ctx) return false;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, pixelsX, pixelsY);
    ctx.drawImage(img, 0, 0, pixelsX, pixelsY);

    const pngBlob = await new Promise<Blob | null>((resolve) => {
      cv.toBlob((b) => {
        cv.width = 0;
        cv.height = 0;
        resolve(b);
      }, 'image/png');
    });
    if (!pngBlob?.size || pngBlob.type !== 'image/png') return false;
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

function signalSummary(signals: Record<string, Record<string, number>> | undefined, zh: boolean): string[] {
  if (!signals) return [];
  const totals: Record<string, number> = {};
  for (const bucket of Object.values(signals)) {
    for (const [key, count] of Object.entries(bucket ?? {})) {
      if (count > 0) totals[key] = (totals[key] ?? 0) + count;
    }
  }
  const names: Record<string, [string, string]> = {
    remediation: ['待补救', 'Remediation'],
    t0_red: ['T0 红牌', 'T0 red'],
    review_red: ['复习红牌', 'Review red'],
    fsrs_lapses: ['遗忘记录', 'Lapses'],
    memory: ['错因线索', 'Memory clues'],
    missed: ['错题', 'Missed'],
  };
  return Object.entries(totals).map(([k, n]) => `${names[k]?.[zh ? 0 : 1] ?? k} ${n}`);
}

function ActionableRepairView({
  course,
  graph,
  targetId,
  onSelectTarget,
  openDigest,
  onLearn,
  onPlan,
  openingPlan,
  archived,
  onExpandFull,
  zh,
}: {
  course: string;
  graph: StudyGraph;
  targetId: number | null;
  onSelectTarget: (id: number) => void;
  openDigest: Open;
  onLearn: Open;
  onPlan: TracePlan['onPlan'];
  openingPlan: boolean;
  archived: boolean;
  onExpandFull: () => void;
  zh: boolean;
}) {
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);
  const [trace, setTrace] = useState<TeacherTrace | null>(null);
  const [repair, setRepair] = useState<RepairPath | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const reqRef = useRef(0);

  useEffect(() => {
    if (targetId == null) {
      setTrace(null);
      setRepair(null);
      return;
    }
    const req = ++reqRef.current;
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    Promise.all([
      studyApi.teacherTrace(course, targetId, graph.scope_id, controller.signal),
      studyApi.repairPath(course, targetId, graph.scope_id),
    ])
      .then(([traceRes, repairRes]) => {
        if (req !== reqRef.current || controller.signal.aborted) return;
        setTrace(traceRes);
        setRepair(repairRes);
      })
      .catch(() => {
        if (req === reqRef.current && !controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (req === reqRef.current && !controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      reqRef.current++;
    };
  }, [course, targetId, graph.scope_id]);

  const orderedPath = useMemo(() => {
    const raw = repair?.path?.length ? repair.path : trace?.path?.length ? trace.path : targetId != null ? [targetId] : [];
    return raw.filter((id) => byId.has(id));
  }, [repair, trace, targetId, byId]);

  const weakSet = useMemo(() => new Set([...(repair?.weak_ids ?? []), ...(trace?.weak_ids ?? [])]), [repair, trace]);
  const earliestWeakId = orderedPath.find((id) => weakSet.has(id)) ?? orderedPath[0] ?? targetId;
  const reasons = useMemo(() => signalSummary(repair?.signals ?? trace?.signals, zh), [repair, trace, zh]);
  const omitted = trace?.omitted ?? 0;

  return (
    <section className="nw-sheet nw-repair-card" data-testid="graph-repair-card">
      <div className="nw-batch-header">
        <div>
          <p className="nw-eyebrow">
            <Sparkles size={14} aria-hidden />
            {zh ? '先修补救路径（推荐下一步）' : 'Recommended prerequisite repair path'}
          </p>
          <h2>
            {targetId != null && byId.get(targetId)
              ? byId.get(targetId)!.title
              : zh ? '选择一个考点查看前置链' : 'Select a concept'}
          </h2>
        </div>
        <label className="text-xs flex items-center gap-1.5 text-[var(--mute)]">
          <span>{zh ? '排查考点' : 'Target'}</span>
          <select
            className="nw-input"
            data-testid="repair-target-select"
            value={targetId ?? ''}
            onChange={(e) => onSelectTarget(Number(e.target.value))}
          >
            {graph.nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.status === 'weak' ? '⚠ ' : ''}{n.title}
              </option>
            ))}
          </select>
        </label>
      </div>

      {loading ? (
        <p className="nw-loading" role="status">{zh ? '正在沿完整先修链定位薄弱前置…' : 'Tracing full prerequisite chain…'}</p>
      ) : error ? (
        <div className="nw-notice danger" role="alert">
          <AlertTriangle size={15} />
          <span>{zh ? '暂时无法计算先修补救路径。' : 'Could not compute prerequisite repair path.'}</span>
        </div>
      ) : (
        <>
          <p className="nw-caption" data-testid="repair-why">
            {reasons.length > 0
              ? (zh ? `推荐原因：沿完整先修链检测到 ${reasons.join(' · ')}，建议先补最上游薄弱前置再回攻目标考点。`
                : `Why recommended: detected ${reasons.join(' · ')} along this prerequisite chain.`)
              : (zh ? '按先修依赖从基础到目标顺序排列；点击任一节点可查看考点精华与多轮讨论记录。'
                : 'Ordered from foundational prerequisites to target. Click any step for its digest and rounds.')}
          </p>

          {omitted > 0 && (
            <div className="nw-repair-omitted" data-testid="repair-omitted-banner">
              <Layers size={14} aria-hidden />
              <span>
                {zh
                  ? `精简图谱中折叠了 ${omitted} 个中间节点，但下方先修补救顺序与练习队列已完整保留所有 ${orderedPath.length} 个节点（含全部薄弱前置）。`
                  : `${omitted} intermediate step(s) are folded in compact views, but this repair path and practice queue keep all ${orderedPath.length} steps intact.`}
              </span>
            </div>
          )}

          <ol className="nw-repair-chain" aria-label={zh ? '完整先修补救顺序' : 'Ordered prerequisite repair chain'}>
            {orderedPath.map((id, idx) => {
              const node = byId.get(id)!;
              const isWeak = weakSet.has(id) || node.status === 'weak';
              const isStart = id === earliestWeakId;
              const isTarget = id === targetId;
              return (
                <li key={id} className="nw-repair-step" data-weak={isWeak ? 'true' : undefined} data-testid={`repair-step-${id}`}>
                  {idx > 0 && <ChevronRight size={14} className="shrink-0 opacity-60" aria-hidden />}
                  <button type="button" className="nw-btn quiet" onClick={() => openDigest(id)}>
                    <span className="nw-state" data-state={node.status}>
                      {isStart && isWeak ? (zh ? '先补这里' : 'Fix first')
                        : isTarget ? (zh ? '目标' : 'Target')
                          : labels[node.status][zh ? 0 : 1]}
                    </span>
                    <strong>{node.title}</strong>
                  </button>
                </li>
              );
            })}
          </ol>

          <div className="nw-actions flex-wrap">
            {!archived && repair && repair.queue.length > 0 && (
              <button
                type="button"
                className="nw-btn primary"
                data-testid="repair-start-practice"
                disabled={openingPlan}
                onClick={() => void onPlan(repair.queue)}
              >
                <Play fill="currentColor" size={14} />
                {zh
                  ? `按先修顺序补链练习（${repair.queue.length} 项 · 约 ${repair.planned_minutes} 分钟）`
                  : `Practice repair queue (${repair.queue.length} · ~${repair.planned_minutes} min)`}
              </button>
            )}
            {!archived && earliestWeakId != null && (
              <button
                type="button"
                className="nw-btn"
                data-testid="repair-ask-teacher"
                onClick={() => onLearn(earliestWeakId)}
              >
                {zh ? `去问老师：${byId.get(earliestWeakId)?.title ?? ''}` : `Ask teacher: ${byId.get(earliestWeakId)?.title ?? ''}`}
                <ArrowRight size={14} />
              </button>
            )}
            <button type="button" className="nw-btn quiet" data-testid="repair-expand-full-graph" onClick={onExpandFull}>
              {zh ? '按需展开完整图谱视图' : 'Explore full graph views'}
            </button>
          </div>
        </>
      )}
    </section>
  );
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
  initialMode,
  initialFocusId,
  onStateChange,
  jobs,
  settings,
}: TracePlan & CanvasControls & {
  course: string;
  dataVersion?: number;
  onSelectConceptForTutor: Open;
  lang: Lang;
  initialTraceId?: number;
  initialTraceQuestionId?: number;
  initialMode?: GraphMode;
  initialFocusId?: number | null;
  onStateChange?: (state: { mode: GraphMode; nodeId: number | null }) => void;
}) {
  const ui = useWorkspace();
  const zh = lang === 'zh';
  const [graph, setGraph] = useState<StudyGraph>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  // Default to ONE actionable prerequisite repair path (#37, #38, #99);
  // jump to 'trace' only if explicitly launched from a question trace or restored from history (#57).
  const [tab, setTab] = useState<GraphMode>(() => initialMode ?? (initialTraceQuestionId ? 'trace' : 'repair'));
  const [showFullModes, setShowFullModes] = useState(() => Boolean(initialMode && initialMode !== 'repair' && initialMode !== 'mindmap') || Boolean(initialTraceQuestionId));
  const [canvasFocus, setCanvasFocus] = useState<number | null>(initialMode === 'mindmap' ? initialFocusId ?? null : null);
  const [chain, setChain] = useState<WeakChain>();
  const [dagFocusedId, setDagFocusedId] = useState<number | null>(initialFocusId ?? initialTraceId ?? null);
  const [dagMode, setDagMode] = useState<'focus' | 'all'>('focus');
  const [dagFocusTrigger, setDagFocusTrigger] = useState(0);
  const [exportingMermaid, setExportingMermaid] = useState(false);
  const [diagram, setDiagram] = useState<SVGSVGElement | null>(null);

  useEffect(() => {
    if (initialMode && initialMode !== tab) {
      setTab(initialMode);
      if (initialMode !== 'repair' && initialMode !== 'mindmap') setShowFullModes(true);
    }
  }, [initialMode]);

  useEffect(() => {
    if (initialMode === 'mindmap') {
      setCanvasFocus(initialFocusId ?? null);
      return;
    }
    if (initialFocusId != null && initialFocusId !== dagFocusedId) {
      setDagFocusedId(initialFocusId);
    }
  }, [initialFocusId, initialMode]);

  const selectMode = (next: GraphMode) => {
    setTab(next);
    if (next !== 'repair' && next !== 'mindmap') setShowFullModes(true);
    onStateChange?.({ mode: next, nodeId: next === 'mindmap' ? canvasFocus : effectiveDagFocus });
  };

  const open = useCallback((conceptId: number) => {
    warmOverlay('nodeDigest');
    const evergreen = !!graph?.nodes.find((n) => n.id === conceptId)?.evergreen;
    ui.panel.set({ kind: 'nodeDigest', course, conceptId, evergreen });
  }, [graph, course, ui.panel]);

  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    const apply = (result: StudyGraph) => {
      if (!current) return;
      setGraph(result);
      setDagFocusedId((prev) =>
        prev != null && result.nodes.some((n) => n.id === prev)
          ? prev
          : pickInitialDagFocus(result, initialFocusId ?? initialTraceId),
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
    return pickInitialDagFocus(graph, chain?.concept_id ?? initialFocusId ?? initialTraceId);
  }, [graph, dagFocusedId, chain?.concept_id, initialFocusId, initialTraceId]);

  useEffect(() => {
    if (graph) onStateChange?.({ mode: tab, nodeId: tab === 'mindmap' ? canvasFocus : effectiveDagFocus });
  }, [tab, effectiveDagFocus, canvasFocus, graph, onStateChange]);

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
    if (!diagram || findMermaidDiagramSvg(diagram.parentElement) !== diagram) {
      toast.error(zh ? '请切换到流程图图形视图后再导出图片' : 'Switch to the rendered diagram view to export PNG');
      return;
    }
    setExportingMermaid(true);
    try {
      const ok = await exportRenderedSvgAsPng(
        diagram,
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
      <header className="nw-heading nw-graph-heading">
        <h1>{zh ? '知识图谱与先修补救' : 'Knowledge graph & repair'}</h1>
        <div className="nw-subtabs nw-graph-modes" role="group" aria-label={zh ? '图谱视图' : 'Graph view'}>
          <button
            type="button"
            aria-pressed={tab === 'repair'}
            data-testid="graph-tab-repair"
            onClick={() => selectMode('repair')}
          >
            {zh ? '先修补救' : 'Repair path'}
          </button>
          <button type="button" aria-pressed={tab === 'mindmap'}
            title={zh ? '考试轻重逻辑大画布' : 'Exam logic canvas'}
            data-testid="graph-tab-mindmap" onClick={() => selectMode('mindmap')}>
            <Workflow aria-hidden />{zh ? '逻辑画布' : 'Logic canvas'}
          </button>
          {!showFullModes ? (
            <button
              type="button"
              data-testid="graph-show-full-views"
              onClick={() => setShowFullModes(true)}
            >
              {zh ? '更多视图' : 'More views'}
              <ChevronDown size={14} />
            </button>
          ) : (
            FULL_MODES.map(([id, cn, en, short]) => (
              <button
                key={id}
                type="button"
                title={zh ? cn : en}
                aria-pressed={tab === id}
                data-testid={'graph-tab-' + id}
                onClick={() => selectMode(id)}
              >
                {zh ? cn : <><span className="nw-graph-long">{en}</span><span className="nw-graph-short">{short}</span></>}
                {id === 'paths' && !!graph?.weak_chains?.length && ' · ' + graph.weak_chains.length}
              </button>
            ))
          )}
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
          {zh ? '还没有考点。在「问老师」或「课程」完成分章后再打开图谱。' : 'No topics yet. Organize chapters first.'}
        </p>
      ) : (
        <>
          {tab !== 'mindmap' && <div className="nw-graph-stats">
            {(Object.keys(labels) as GraphNodeData['status'][]).map((k) => (
              <span key={k} className="nw-state" data-state={k}>
                {labels[k][zh ? 0 : 1]} {graph.nodes.filter((n) => n.status === k).length}
              </span>
            ))}
            <span>
              {zh ? '到期 ' : 'Due '}
              {graph.nodes.reduce((sum, node) => sum + node.fsrs_due_count, 0)}
            </span>
          </div>}

          {tab === 'repair' && (
            <ActionableRepairView
              course={course}
              graph={graph}
              targetId={effectiveDagFocus}
              onSelectTarget={(id) => {
                setDagFocusedId(id);
                onStateChange?.({ mode: 'repair', nodeId: id });
              }}
              openDigest={open}
              onLearn={onSelectConceptForTutor}
              onPlan={onPlan}
              openingPlan={openingPlan}
              archived={archived}
              onExpandFull={() => {
                setShowFullModes(true);
                selectMode('dag');
              }}
              zh={zh}
            />
          )}

          {tab === 'trace' && (
            <GraphTrace
              key={graph.scope_id}
              course={course}
              graph={graph}
              open={open}
              lang={lang}
              archived={archived}
              initialTraceId={chain?.path.at(-1) ?? effectiveDagFocus ?? initialTraceId}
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
                selectMode('trace');
                window.scrollTo({ top: 0, behavior: 'instant' });
              }}
              onLearn={onSelectConceptForTutor}
            />
          )}

          {tab === 'mindmap' && (
            <Suspense
              fallback={
                <p role="status" className="nw-loading">
                  {zh ? '正在准备逻辑画布…' : 'Loading logic canvas…'}
                </p>
              }
            >
              <ChapterMindMap
                key={graph.scope_id}
                graph={graph}
                scopeId={graph.scope_id}
                course={course}
                zh={zh}
                dataVersion={dataVersion}
                jobs={jobs}
                settings={settings}
                focusedId={canvasFocus}
                onFocus={setCanvasFocus}
                archived={archived}
                onOpenLesson={archived ? open : onSelectConceptForTutor}
              />
            </Suspense>
          )}

          {tab === 'mermaid' && (
            <section className="nw-sheet nw-mermaid">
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
                    disabled={exportingMermaid || !diagram}
                    onClick={() => void handleExportMermaidPng()}
                  >
                    <Download />
                    {exportingMermaid ? (zh ? '导出中…' : 'Exporting…') : zh ? '导出图片' : 'Export PNG'}
                  </button>
                </div>
              </header>
              <StrictMermaidDiagram diagramRef={setDiagram} source={graph.mermaid} onNodeClick={open} lang={lang} />
            </section>
          )}
        </>
      )}
    </div>
  );
}
