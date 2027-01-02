import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cubicBezier } from 'motion';
import {
  Background, BaseEdge, Controls, EdgeLabelRenderer, Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  useStore as useFlowStore, type Node, type NodeProps, type Edge, type EdgeProps,
} from '@xyflow/react';
import { ArrowLeft, ArrowRight, FolderTree, Maximize2, Minimize2, Sparkles, Square, X } from 'lucide-react';
import { apiPost, studyApi, type LogicCanvasData, type LogicNode } from '@/lib/api';
import { courseLocalOnly, useCourseLocalOnly } from '@/lib/coursePrivacy';
import { useDialogFocus } from '@/lib/dialogFocus';
import { labels } from '@/lib/graphTrace';
import {
  canvasCurve, canvasGenerationRequest, captionWidth, edgeMargin, filterCanvas, layoutCanvas, logicChain, relations,
  routeCanvasEdges, topicHeight, topicWidth, weights, type CanvasFilter,
} from '@/lib/logicCanvas';
import { useOverlayLayer } from '@/lib/overlayStack';
import { motionDuration, motionTiming, useMotionTier } from '@/lib/prismMotion';
import { useTeacher } from '@/lib/teacher';
import type { TeacherSettingsLike } from '@/lib/teacherSetup';
import type { useJobController } from '@/lib/useJobController';
import { useWorkspace, useStore } from '@/lib/workspaceStore';
import { VersionedCitePill } from './VersionedCitePill';
import { StudentText } from './ui/StreamMarkdown';

export interface CanvasControls {
  jobs: Pick<ReturnType<typeof useJobController>, 'runAsyncJob' | 'handleCancelJob'>;
  settings: TeacherSettingsLike | null;
}
export interface LogicCanvasProps extends CanvasControls {
  course: string;
  scopeId: string;
  dataVersion: number;
  archived: boolean;
  zh: boolean;
  focusedId: number | null;
  onFocus: (id: number | null) => void;
  onOpenLesson: (id: number) => void;
  showTree: () => void;
}

type Topic = Node<{
  item: LogicNode; zh: boolean; active: boolean; linked: boolean;
  select: (id: number, button: HTMLElement) => void;
  learn: (id: number) => void;
}, 'topic'>;
type Heading = Node<{ title: string; index: number; count: number }, 'chapter'>;
type Link = Edge<{
  path: ReturnType<typeof routeCanvasEdges>[number];
  zh: boolean;
  active: boolean;
  adjacent: boolean;
}, 'relation'>;
const filters = [
  ['all', '全部', 'All'], ['core', '核心必考', 'Core'],
  ['weak', '薄弱点', 'Weak'], ['cross', '跨章关联', 'Cross-chapter'],
] as const;

function TopicCard({ data }: NodeProps<Topic>) {
  const { item, zh, active, linked, select, learn } = data;
  return (
    <>
      <button type="button" className="nw-logic-node nodrag nopan" data-testid={'logic-node-' + item.id}
        aria-pressed={active} data-linked={linked} data-weight={item.exam_weight} title={item.title}
        onClick={e => select(item.id, e.currentTarget)} onDoubleClick={() => learn(item.id)}>
        <span className="nw-logic-weight">{weights[item.exam_weight][zh ? 0 : 1]}</span>
        <span className="nw-logic-progress" data-status={item.status}>
          {labels[item.status][zh ? 0 : 1]} · {item.mastery_level}/5
        </span>
        <strong>{item.title}</strong>
      </button>
      {Object.values(Position).map(side => (
        <span key={side}>
          <Handle type="target" id={side} position={side} />
          <Handle type="source" id={side} position={side} />
        </span>
      ))}
    </>
  );
}

function ChapterHeading({ data }: NodeProps<Heading>) {
  return (
    <div className="nw-logic-cluster" title={data.title}>
      <b>{String(data.index + 1).padStart(2, '0')}</b>
      <strong>{data.title}</strong><span>{data.count}</span>
    </div>
  );
}

function RelationEdge({ data, sourceX, sourceY, targetX, targetY }: EdgeProps<Link>) {
  const [hover, setHover] = useState(false);
  if (!data) return null;
  const { path, active, zh } = data;
  const { edge, target } = path;
  const caption = hover ? path.hoverCaption : data.adjacent ? path.caption : undefined;
  const curve = canvasCurve(path, { x: sourceX, y: sourceY }, { x: targetX, y: targetY });
  const angle = target === 'top' ? 90 : target === 'bottom' ? -90 : target === 'left' ? 0 : 180;
  const relation = relations[edge.relation][zh ? 0 : 1];
  return (
    <g className="nw-logic-link" data-linked={active || hover} data-cross={edge.cross_chapter}
      onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}>
      <title>{edge.label} · {edge.rationale}</title>
      <BaseEdge path={curve} interactionWidth={18} />
      <circle cx={sourceX} cy={sourceY} r="2.5" />
      <path className="nw-logic-tip" d="M0 0 L-7 -3.5 L-7 3.5 Z"
        transform={`translate(${targetX} ${targetY}) rotate(${angle})`} />
      {caption && (
        <EdgeLabelRenderer>
          <svg className="nw-logic-caption" width="1" height="1" aria-hidden>
            <g className="nw-logic-edge-pill" transform={`translate(${caption.x} ${caption.y})`}>
              <rect x={-captionWidth / 2} y="-13" width={captionWidth} height="26" rx="13" />
              <text y="1" textAnchor="middle" dominantBaseline="middle">
                {edge.cross_chapter && (zh ? '跨章·' : '↗ ')}{relation}
              </text>
            </g>
          </svg>
        </EdgeLabelRenderer>
      )}
    </g>
  );
}
const nodeTypes = { topic: TopicCard, chapter: ChapterHeading };
const edgeTypes = { relation: RelationEdge };

// Only deliberate jumps pan the camera. Pointer input and resize stay direct.
export function useViewportMotion() {
  const tier = useMotionTier();
  return useMemo(() => ({
    duration: motionDuration('enter', tier),
    ease: cubicBezier(...motionTiming('enter', tier).ease),
    interpolate: 'linear' as const,
  }), [tier]);
}

function canvasInsets(width: number) {
  return width < 720 ? { top: 116, bottom: 92 } : { top: 68, bottom: 68 };
}

// Fit small courses completely. Open a large course at a readable scale,
// retaining a one-click overview in the flow controls. Never re-fit on focus.
function CanvasViewport({ layout, focus }: { layout: ReturnType<typeof layoutCanvas>; focus: number | null }) {
  const flow = useReactFlow();
  const width = useFlowStore(s => s.width);
  const height = useFlowStore(s => s.height);
  const motion = useViewportMotion();
  const { top, bottom } = canvasInsets(width);
  const side = Math.min(106, width * .14);
  const current = useRef(focus);
  current.current = focus;
  useLayoutEffect(() => {
    if (!width || !height || !layout.width) return;
    const usableHeight = Math.max(1, height - top - bottom);
    const fit = Math.min(1.1, (width - 2 * side) / layout.width, usableHeight / layout.height);
    const preferred = layout.previewHeight < layout.height
      ? Math.min(1.25, usableHeight / layout.previewHeight)
      : Math.max(layout.minZoom, fit);
    const zoom = Math.min(preferred, width / (layout.width + 2 * edgeMargin));
    const topic = current.current != null ? layout.positions.get(current.current) : undefined;
    const offset = (size: number, length: number, center: number) => {
      const extra = size - length * zoom;
      return extra >= 0 ? extra / 2 : Math.max(extra, Math.min(0, size / 2 - center * zoom));
    };
    void flow.setViewport({
      x: (width - layout.width * zoom) / 2,
      y: top + offset(usableHeight, layout.height, (topic?.y ?? 0) + topicHeight / 2),
      zoom,
    });
  }, [layout, width, height, flow, side, top, bottom]);
  return <Controls showInteractive={false} orientation="horizontal"
    fitViewOptions={{ padding: { top: `${top}px`, bottom: `${bottom}px`, x: `${side}px` }, maxZoom: 1.1, ...motion }} />;
}

export function LogicFocusCard({ item, canvas, zh, archived, close, learn, follow, left }: {
  item: LogicNode; canvas: LogicCanvasData; zh: boolean; archived: boolean; left: boolean;
  close: () => void; learn: () => void; follow: (id: number) => void;
}) {
  const { source } = useWorkspace();
  const ref = useRef<HTMLElement>(null);
  const byId = useMemo(() => new Map(canvas.nodes.map(n => [n.id, n])), [canvas]);
  const related = canvas.edges.filter(e => e.source === item.id || e.target === item.id);
  return (
    <aside ref={ref} className="nw-logic-focus nowheel nw-swap-in" data-left={left} data-testid="logic-focus" aria-label={item.title}>
      <header>
        <span>{item.chapter} · {weights[item.exam_weight][zh ? 0 : 1]}</span>
        <button type="button" className="nw-icon" aria-label={zh ? '关闭考点卡片' : 'Close topic'} onClick={close}><X /></button>
      </header>
      <h3>{item.title}</h3>
      <StudentText content={item.logic_summary} />
      <p className="nw-logic-reason">{item.weight_reason}</p>
      <small>{zh ? `掌握 ${item.mastery_level}/5 · 到期复习 ${item.fsrs_due_count} 项`
        : `Mastery ${item.mastery_level}/5 · ${item.fsrs_due_count} due`}</small>
      {item.source_ref?.source_revision && item.source_ref.page_id > 0 && (
        <VersionedCitePill reference={item.source_ref} course={canvas.course} scopeId={canvas.scope_id}
          lang={zh ? 'zh' : 'en'} onVerifiedOpen={verified => {
            // A slow source resolution must not open a page in a different course.
            if (ref.current && verified.verified) {
              source.set({ pageId: verified.page_id, cite: verified.cite ?? '', quote: verified.quote });
            }
          }} />
      )}
      <button type="button" className="nw-btn primary" data-testid="logic-learn" onClick={learn}>
        {archived ? (zh ? '查看考点精华 →' : 'Open digest →') : zh ? '进入本节学习 →' : 'Study this topic →'}
      </button>
      {related.map(e => {
        const previous = e.target === item.id;
        const peer = byId.get(previous ? e.source : e.target);
        if (!peer) return null;
        const Arrow = previous ? ArrowLeft : ArrowRight;
        return (
          <button type="button" key={e.id} className="nw-logic-neighbor" onClick={() => follow(peer.id)}>
            <strong><Arrow size={14} aria-hidden />{e.label} · {peer.title}</strong>
            <span>{e.rationale}</span>
          </button>
        );
      })}
    </aside>
  );
}

function LogicStage({ canvas, filtered, focusedId, onFocus, learn, zh, archived, resetFilter }: {
  canvas: LogicCanvasData; filtered: ReturnType<typeof filterCanvas>; learn: (id: number) => void; resetFilter: () => void;
} & Pick<LogicCanvasProps, 'focusedId' | 'onFocus' | 'zh' | 'archived'>) {
  const stage = useRef<HTMLDivElement>(null);
  const flow = useReactFlow();
  const viewportMotion = useViewportMotion();
  const [left, setLeft] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  const selected = filtered.nodes.find(n => n.id === focusedId);
  const focus = selected?.id ?? null;
  const usableHeight = useFlowStore(s => {
    const { top, bottom } = canvasInsets(s.width);
    return s.height ? s.height - top - bottom : Infinity;
  });
  const width = useFlowStore(s => s.width);
  const layout = useMemo(() => layoutCanvas(canvas.clusters, filtered.nodes, usableHeight, width || Infinity),
    [canvas, filtered, usableHeight, width]);
  const chain = useMemo(() => logicChain(filtered.edges, focus), [filtered, focus]);
  const select = useCallback((id: number, button: HTMLElement) => {
    // Keep the second click aimed at the same topic, even near a screen edge.
    const rect = stage.current?.getBoundingClientRect();
    const box = button.getBoundingClientRect();
    setLeft(!!rect && box.left + box.width / 2 > rect.left + rect.width / 2);
    onFocus(id);
  }, [onFocus]);
  const nodes = useMemo<(Topic | Heading)[]>(() => [
    ...layout.headers.map(h => ({
      id: 'cluster-' + h.index, type: 'chapter' as const, position: { x: h.x, y: h.y }, data: h,
      width: topicWidth, height: 34, focusable: false,
    })),
    ...filtered.nodes.map(item => ({
      id: String(item.id), type: 'topic' as const, position: layout.positions.get(item.id)!,
      width: topicWidth, height: topicHeight,
      data: { item, zh, select, learn, active: focus === item.id, linked: chain.nodes.has(item.id) },
    })),
  ], [layout, filtered, zh, select, learn, focus, chain]);
  const edges = useMemo<Link[]>(() => routeCanvasEdges(filtered.edges, layout.positions, hovered ?? focus).map(path => {
    const { edge } = path;
    const adjacent = edge.source === hovered || edge.target === hovered || edge.source === focus || edge.target === focus;
    const active = chain.links.has(edge.id) || adjacent;
    return {
      id: edge.id, source: String(edge.source), target: String(edge.target),
      type: 'relation', sourceHandle: path.source, targetHandle: path.target,
      zIndex: active ? 1 : 0, data: { path, zh, active, adjacent },
    };
  }), [layout, filtered, focus, hovered, chain, zh]);
  const follow = (id: number) => {
    const point = layout.positions.get(id);
    if (!point) resetFilter();
    else void flow.setCenter(point.x + topicWidth / 2, point.y + topicHeight / 2, { zoom: flow.getZoom(), ...viewportMotion });
    onFocus(id);
  };
  return (
    <div className="nw-logic-stage" ref={stage}>
      {nodes.length ? (
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
          nodesDraggable={false} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false}
          elementsSelectable={false} deleteKeyCode={null} zoomOnDoubleClick={false} minZoom={.05} maxZoom={2}
          onNodeMouseEnter={(_, node) => setHovered(node.type === 'topic' ? node.data.item.id : null)}
          onNodeMouseLeave={() => setHovered(null)}
          onlyRenderVisibleElements={nodes.length > 90} onPaneClick={() => onFocus(null)}
          proOptions={{ hideAttribution: true }}>
          <CanvasViewport layout={layout} focus={focus} />
          <Background gap={24} size={1} color="var(--line)" />
        </ReactFlow>
      ) : (
        <div className="nw-blank">
          <p>{zh ? '没有符合条件的考点。' : 'No matching topics.'}</p>
          <button type="button" className="nw-btn" onClick={resetFilter}>{zh ? '查看全部' : 'Show all'}</button>
        </div>
      )}
      {selected && (
        <LogicFocusCard key={selected.id} item={selected} canvas={canvas} zh={zh} archived={archived}
          left={left} close={() => onFocus(null)} learn={() => learn(selected.id)} follow={follow} />
      )}
    </div>
  );
}

export function LogicCanvas({
  course, scopeId, dataVersion, archived, zh, focusedId, onFocus, onOpenLesson, jobs, settings, showTree,
}: LogicCanvasProps) {
  const [canvas, setCanvas] = useState<LogicCanvasData>();
  const [filter, setFilter] = useState<CanvasFilter>('all');
  const [fullscreen, setFullscreen] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const dialog = useRef<HTMLElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  const expanded = useRef(false);
  const { zClass } = useOverlayLayer('logic-canvas-fullscreen', 'logic-fullscreen', fullscreen, () => setFullscreen(false));
  useDialogFocus(dialog, fullscreen);
  useLayoutEffect(() => {
    if (!fullscreen && expanded.current) expand.current?.focus({ preventScroll: true });
    expanded.current = fullscreen;
  }, [fullscreen]);
  const teacher = useTeacher();
  const localOnly = useCourseLocalOnly(scopeId || course);
  const jobStore = useWorkspace().jobs;
  const active = useStore(jobStore);
  const job = Object.values(active).find(j => j.task === 'logic_canvas_generate' && j.course === course);
  const busy = Boolean(job);
  const [checkingJobs, setCheckingJobs] = useState(true);
  const { runAsyncJob } = jobs;

  // A reload loses the local handle, but not the server's running operation.
  // Only cancel the lookup on navigation. The shared controller owns the stream.
  useEffect(() => {
    const task = 'logic_canvas_generate';
    const attached = () => Object.values(jobStore.get()).some(j => j.task === task && j.course === course);
    if (attached()) {
      setCheckingJobs(false);
      return;
    }
    const controller = new AbortController();
    setCheckingJobs(true);
    type Receipt = { job: string; course: string; task: string; operation_id: string };
    void apiPost<{ jobs: Receipt[] }>('active_jobs', { course, task }, undefined, controller.signal)
      .then(({ jobs: pending }) => {
        if (controller.signal.aborted || attached()) return;
        const prior = pending.find(j => j.course === course && j.task === task && j.job && j.operation_id);
        if (prior) void runAsyncJob(task, { course, operation_id: prior.operation_id },
          zh ? '生成逻辑画布' : 'Generate exam canvas', () => setRetry(v => v + 1),
          undefined, undefined, prior.job);
      })
      .catch(() => { /* The local canvas remains usable even if the lookup fails. */ })
      .finally(() => { if (!controller.signal.aborted) setCheckingJobs(false); });
    return () => controller.abort();
  }, [course, scopeId, jobStore, runAsyncJob, zh]);

  useEffect(() => {
    if (busy && canvas) return;
    const controller = new AbortController();
    setError(false);
    studyApi.logicCanvas(course, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result.course !== course || result.scope_id !== scopeId) {
        setError(true);
        return;
      }
      setCanvas(result);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [course, scopeId, retry, dataVersion, busy]);

  const filtered = useMemo(() => canvas && filterCanvas(canvas, filter), [canvas, filter]);
  const learn = useCallback((id: number) => {
    setFullscreen(false);
    onOpenLesson(id);
  }, [onOpenLesson]);
  const generate = () => {
    if (!canvas || busy || archived || courseLocalOnly(scopeId || course)) return;
    if (!teacher.request('reasoning') || !settings?.reasoning_route_token) {
      setFullscreen(false);
      teacher.open();
      return;
    }
    const destination = [teacher.destination, settings.reasoning_effective_model || settings.reasoning_model || settings.core_model]
      .filter(Boolean).join(' · ');
    if (!window.confirm(zh ? `将「${course}」的公开课件摘录、考点权重依据和章节分组发送至 ${destination} 生成画布？`
      : `Send public excerpts, exam priorities and chapter groups from “${course}” to ${destination} to generate the canvas?`)) return;
    const request = canvasGenerationRequest(canvas, settings.reasoning_route_token, courseLocalOnly(scopeId || course));
    if (request) void jobs.runAsyncJob('logic_canvas_generate', request,
      zh ? '生成逻辑画布' : 'Generate exam canvas', () => setRetry(v => v + 1));
  };

  const content = (
    <section className={fullscreen ? 'nw-logic nw-logic-full ' + zClass : 'nw-logic'}
      data-testid="logic-canvas" data-fullscreen={fullscreen}
      role={fullscreen ? 'dialog' : undefined} aria-modal={fullscreen || undefined}
      aria-label={zh ? '考试轻重逻辑大画布' : 'Exam logic canvas'} ref={dialog}>
      <header className="nw-logic-header">
        <div className="nw-subtabs nw-logic-filters" role="group" aria-label={zh ? '筛选考点' : 'Filter topics'}>
          {filters.map(([id, cn, en]) => (
            <button key={id} type="button" data-testid={'logic-filter-' + id} aria-pressed={filter === id}
              onClick={() => { setFilter(id); onFocus(null); }}>{zh ? cn : en}</button>
          ))}
        </div>
        <div className="nw-actions nw-logic-actions">
          {!fullscreen && (
            <button type="button" className="nw-btn quiet" onClick={showTree}>
              <FolderTree aria-hidden /><span>{zh ? '章节树' : 'Outline'}</span>
            </button>
          )}
          {job ? (
            <button type="button" className="nw-btn" data-testid="logic-cancel"
              disabled={job.phase === 'committing' || job.phase === 'cancel_requested'}
              onClick={() => void jobs.handleCancelJob(job.jobId)}>
              <Square />{zh ? '停止生成' : 'Cancel'}
            </button>
          ) : !archived && (localOnly ? (
            <span className="nw-logic-local">{zh ? '仅本地' : 'Local only'}</span>
          ) : (
            <button className="nw-btn" type="button" data-testid="logic-generate" onClick={generate} disabled={!canvas || error || checkingJobs}>
              <Sparkles />{canvas?.mode === 'ai' ? zh ? '重新生成' : 'Regenerate' : zh ? 'AI 生成' : 'Generate'}
            </button>
          ))}
          <button type="button" className="nw-btn" data-testid="logic-fullscreen" ref={expand}
            title={fullscreen ? zh ? '退出全屏' : 'Exit full screen' : zh ? '全屏' : 'Full screen'}
            aria-pressed={fullscreen} data-autofocus onClick={() => setFullscreen(v => !v)}>
            {fullscreen ? <Minimize2 /> : <Maximize2 />}
            <span>{fullscreen ? zh ? '退出全屏' : 'Exit full screen' : zh ? '全屏' : 'Full screen'}</span>
          </button>
        </div>
      </header>
      {error ? (
        <div className="nw-blank" role="alert">
          <p>{zh ? '画布暂时无法读取。' : 'Could not load the canvas.'}</p>
          <button type="button" className="nw-btn" onClick={() => setRetry(v => v + 1)}>{zh ? '重试' : 'Retry'}</button>
        </div>
      ) : !canvas || !filtered ? (
        <p className="nw-loading" role="status">{zh ? '正在读取考点…' : 'Loading topics…'}</p>
      ) : (
        <>
          <ReactFlowProvider>
            <LogicStage canvas={canvas} filtered={filtered} focusedId={focusedId} onFocus={onFocus}
              zh={zh} archived={archived} learn={learn} resetFilter={() => setFilter('all')} />
          </ReactFlowProvider>
          <footer className="nw-logic-footer">
            <span role="status">
              {canvas.mode === 'ai' ? (zh ? 'AI 画布' : 'AI') : (zh ? '本地推断' : 'Local estimate')}
              {' · '}{filtered.nodes.length}/{canvas.nodes.length}{zh ? ' 个考点' : ' topics'}
              {canvas.stale && (zh ? ' · 资料已变更，建议重新生成' : ' · Sources changed. Regenerate to update.')}
              {!canvas.exam_focus_detected && (zh ? ' · 未标明考试重点' : ' · No explicit exam focus')}
            </span>
            <span>{zh ? '单击看关联，双击' : 'Click for links, double-click to '}
              {archived ? (zh ? '查看精华' : 'open digest') : (zh ? '问老师' : 'ask the teacher')}</span>
          </footer>
        </>
      )}
    </section>
  );
  return (
    <div data-testid="graph-mindmap-canvas" className="nw-logic-host">
      {fullscreen ? createPortal(content, document.body) : content}
    </div>
  );
}
