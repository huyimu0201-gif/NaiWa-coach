import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type ViewportHelperFunctions,
} from '@xyflow/react';
import {
  ArrowRight,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  Maximize2,
  Star,
} from 'lucide-react';
import { warmOverlay } from '@/lib/overlayModules';
import type { GraphNodeData, GraphResponse } from '@/lib/types';
import { labels } from '@/lib/graphTrace';
import { toast } from '@/components/ui/sonner';
import { LogicCanvas, useViewportMotion, type LogicCanvasProps } from './LogicCanvas';

type Open = (id: number) => void;
export type FocusRole = 'prereq' | 'focus' | 'dependent' | 'overview';

type ConceptFlowNode = Node<
  {
    item: GraphNodeData;
    zh: boolean;
    role: FocusRole;
    focused: boolean;
    onDigest: Open;
  },
  'concept'
>;

type MindRootNode = Node<
  {
    title: string;
    chapters: number;
    concepts: number;
    mastered: number;
    weak: number;
    zh: boolean;
  },
  'mindRoot'
>;

type MindChapterNode = Node<
  {
    key: string;
    title: string;
    total: number;
    mastered: number;
    weak: number;
    expanded: boolean;
    zh: boolean;
    onToggle: (chapterKey: string) => void;
  },
  'mindChapter'
>;

type MindLeafNode = Node<
  {
    item: GraphNodeData;
    zh: boolean;
  },
  'mindLeaf'
>;

type MindFlowNode = MindRootNode | MindChapterNode | MindLeafNode;

export interface FocusedSubgraph {
  focus: GraphNodeData | null;
  prereqs: GraphNodeData[];
  dependents: GraphNodeData[];
  nodes: GraphNodeData[];
  edges: Array<{ source: number; target: number }>;
}

/** Pick a readable default focal concept when entering Prerequisite Graph. */
export function pickDefaultFocusId(
  graph: GraphResponse,
  preferredId?: number | null,
): number | null {
  if (!graph.nodes.length) return null;
  if (preferredId != null && graph.nodes.some((n) => n.id === preferredId)) {
    return preferredId;
  }
  const degree = new Map<number, number>();
  for (const e of graph.edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const connected = (n: GraphNodeData) => (degree.get(n.id) ?? 0) > 0;
  const weakConnected = graph.nodes.find((n) => n.status === 'weak' && connected(n));
  if (weakConnected) return weakConnected.id;
  const learningConnected = graph.nodes.find((n) => n.status === 'learning' && connected(n));
  if (learningConnected) return learningConnected.id;
  let bestConnected: GraphNodeData | null = null;
  let bestDeg = 0;
  for (const n of graph.nodes) {
    const d = degree.get(n.id) ?? 0;
    if (d > bestDeg) {
      bestDeg = d;
      bestConnected = n;
    }
  }
  if (bestConnected) return bestConnected.id;
  return graph.nodes.find((n) => n.status === 'weak')?.id ?? graph.nodes[0].id;
}

/** Build the 1-hop prerequisite & dependent neighborhood centered on focusId. */
export function buildFocusedSubgraph(
  graph: GraphResponse,
  focusId: number | null,
): FocusedSubgraph {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const focus = (focusId != null ? byId.get(focusId) : undefined) ?? graph.nodes[0] ?? null;
  if (!focus) {
    return { focus: null, prereqs: [], dependents: [], nodes: [], edges: [] };
  }
  const prereqIds = new Set<number>();
  const dependentIds = new Set<number>();
  for (const edge of graph.edges) {
    if (edge.target === focus.id && edge.source !== focus.id && byId.has(edge.source)) {
      prereqIds.add(edge.source);
    }
    if (edge.source === focus.id && edge.target !== focus.id && byId.has(edge.target)) {
      dependentIds.add(edge.target);
    }
  }
  const prereqs = [...prereqIds].map((id) => byId.get(id)!);
  const dependents = [...dependentIds]
    .filter((id) => !prereqIds.has(id))
    .map((id) => byId.get(id)!);
  const memberIds = new Set<number>([focus.id, ...prereqIds, ...dependentIds]);
  const edges = graph.edges.filter(
    (e) =>
      memberIds.has(e.source) &&
      memberIds.has(e.target) &&
      (e.source === focus.id || e.target === focus.id),
  );
  return {
    focus,
    prereqs,
    dependents,
    nodes: [...prereqs, focus, ...dependents],
    edges,
  };
}

export interface ChapterGroup {
  key: string;
  title: string;
  items: GraphNodeData[];
}

export function groupChapters(graph: GraphResponse, zh: boolean): ChapterGroup[] {
  const map = new Map<string, GraphNodeData[]>();
  for (const node of graph.nodes) {
    const key = node.chapter || '';
    const arr = map.get(key);
    if (arr) arr.push(node);
    else map.set(key, [node]);
  }
  return [...map.entries()].map(([key, items]) => ({
    key,
    title: key || (zh ? '未分章考点' : 'Other'),
    items,
  }));
}

export function defaultExpandedChapters(graph: GraphResponse): string[] {
  const groups = groupChapters(graph, true);
  if (graph.nodes.length <= 28) {
    return groups.map((g) => g.key);
  }
  const chosen: string[] = [];
  let leafBudget = 0;
  // Prioritize chapters with weak or due topics, then fall back to the first chapters.
  const prioritized = [
    ...groups.filter((g) => g.items.some((n) => n.status === 'weak' || n.fsrs_due_count > 0)),
    ...groups.filter((g) => !g.items.some((n) => n.status === 'weak' || n.fsrs_due_count > 0)),
  ];
  for (const g of prioritized) {
    if (chosen.includes(g.key)) continue;
    chosen.push(g.key);
    leafBudget += g.items.length;
    if (chosen.length >= 2 && leafBudget >= 10) break;
    if (chosen.length >= 3) break;
  }
  return chosen;
}

export interface MindMapLayout {
  nodes: MindFlowNode[];
  edges: Edge[];
  chapters: ChapterGroup[];
  expandedCount: number;
  visibleLeafCount: number;
}

/** Build a genuine left-to-right horizontal tree layout: Course Root -> Chapters -> Concept Leaves. */
export function buildMindMapTree(
  graph: GraphResponse,
  course: string,
  expandedChapters: ReadonlySet<string>,
  zh: boolean,
  onToggle: (chapterKey: string) => void = () => {},
): MindMapLayout {
  const chapters = groupChapters(graph, zh);
  const ROOT_X = 0;
  const CHAPTER_X = 320;
  const LEAF_X = 670;
  const LEAF_PITCH = 64;
  const COLLAPSED_PITCH = 92;
  const CHAPTER_GAP = 28;

  const nodes: MindFlowNode[] = [];
  const edges: Edge[] = [];
  let cursorY = 0;
  let visibleLeafCount = 0;
  let expandedCount = 0;
  const chapterCenters: number[] = [];

  chapters.forEach((group, idx) => {
    const isExpanded = expandedChapters.has(group.key);
    if (isExpanded) expandedCount++;
    const mastered = group.items.filter((n) => n.status === 'mastered').length;
    const weak = group.items.filter((n) => n.status === 'weak').length;
    const chapterNodeId = `ch-${idx}`;

    const blockHeight = isExpanded
      ? Math.max(COLLAPSED_PITCH, group.items.length * LEAF_PITCH)
      : COLLAPSED_PITCH;
    const chapterCenterY = cursorY + blockHeight / 2;
    chapterCenters.push(chapterCenterY);

    nodes.push({
      id: chapterNodeId,
      type: 'mindChapter',
      position: { x: CHAPTER_X, y: Math.round(chapterCenterY - 36) },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      ariaLabel: group.title,
      data: {
        key: group.key,
        title: group.title,
        total: group.items.length,
        mastered,
        weak,
        expanded: isExpanded,
        zh,
        onToggle,
      },
    });

    edges.push({
      id: `mm-root-${idx}`,
      source: 'mm-root',
      target: chapterNodeId,
      type: 'default',
      animated: false,
      className: 'cc-mindmap-edge cc-mindmap-edge--branch',
    });

    if (isExpanded) {
      const startLeafY = chapterCenterY - ((group.items.length - 1) * LEAF_PITCH) / 2;
      group.items.forEach((item, leafIdx) => {
        visibleLeafCount++;
        const leafId = `leaf-${item.id}`;
        const leafY = startLeafY + leafIdx * LEAF_PITCH - 24;
        nodes.push({
          id: leafId,
          type: 'mindLeaf',
          position: { x: LEAF_X, y: Math.round(leafY) },
          sourcePosition: Position.Right,
          targetPosition: Position.Left,
          ariaLabel: item.title,
          data: { item, zh },
        });
        edges.push({
          id: `mm-ch-${idx}-leaf-${item.id}`,
          source: chapterNodeId,
          target: leafId,
          type: 'default',
          animated: false,
          className: `cc-mindmap-edge cc-mindmap-edge--leaf cc-mindmap-edge--${item.status}`,
        });
      });
    }

    cursorY += blockHeight + CHAPTER_GAP;
  });

  const rootCenterY = chapterCenters.length
    ? (chapterCenters[0] + chapterCenters[chapterCenters.length - 1]) / 2
    : 48;

  const totalMastered = graph.nodes.filter((n) => n.status === 'mastered').length;
  const totalWeak = graph.nodes.filter((n) => n.status === 'weak').length;
  const rootNode: MindRootNode = {
    id: 'mm-root',
    type: 'mindRoot',
    position: { x: ROOT_X, y: Math.round(rootCenterY - 46) },
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    ariaLabel: course,
    data: {
      title: course,
      chapters: chapters.length,
      concepts: graph.nodes.length,
      mastered: totalMastered,
      weak: totalWeak,
      zh,
    },
  };

  return {
    nodes: [rootNode, ...nodes],
    edges,
    chapters,
    expandedCount,
    visibleLeafCount,
  };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const cr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, cr);
    return;
  }
  ctx.moveTo(x + cr, y);
  ctx.arcTo(x + w, y, x + w, y + h, cr);
  ctx.arcTo(x + w, y + h, x, y + h, cr);
  ctx.arcTo(x, y + h, x, y, cr);
  ctx.arcTo(x, y, x + w, y, cr);
  ctx.closePath();
}

function clipText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxW) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

/** CSP-safe PNG export via Canvas 2D -> Blob (zero data: URLs, zero inline HTML styles). */
export function exportMindMapPng(
  graph: GraphResponse,
  course: string,
  expandedChapters: ReadonlySet<string>,
  zh: boolean,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve(null);
      return;
    }
    const tree = buildMindMapTree(graph, course, expandedChapters, zh);
    const rootStyle = getComputedStyle(document.documentElement);
    const col = (name: string, fallback: string) => rootStyle.getPropertyValue(name).trim() || fallback;
    const bg = col('--paper', '#0c1114');
    const card = col('--card', '#172125');
    const ink = col('--ink', '#eef5f4');
    const mute = col('--mute', '#b4c9ce');
    const line = col('--line-strong', '#42595e');
    const accent = col('--accent', '#7ed4c0');
    const good = col('--good', '#87dca9');
    const danger = col('--danger', '#f5a6ae');
    const statusColor: Record<GraphNodeData['status'], string> = {
      mastered: good,
      weak: danger,
      learning: accent,
      unstarted: mute,
    };

    const nodeDims = (n: MindFlowNode) =>
      n.type === 'mindRoot' ? { w: 230, h: 92 } : n.type === 'mindChapter' ? { w: 252, h: 72 } : { w: 268, h: 48 };

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const byId = new Map<string, { node: MindFlowNode; w: number; h: number }>();
    for (const n of tree.nodes) {
      const { w, h } = nodeDims(n);
      byId.set(n.id, { node: n, w, h });
      minX = Math.min(minX, n.position.x);
      minY = Math.min(minY, n.position.y);
      maxX = Math.max(maxX, n.position.x + w);
      maxY = Math.max(maxY, n.position.y + h);
    }

    const pad = 48;
    const contentW = Math.max(400, maxX - minX + pad * 2);
    const contentH = Math.max(240, maxY - minY + pad * 2);
    const scale = Math.min(2, 4096 / Math.max(contentW, contentH));
    const cv = document.createElement('canvas');
    cv.width = Math.round(contentW * scale);
    cv.height = Math.round(contentH * scale);
    const ctx = cv.getContext('2d');
    if (!ctx) {
      resolve(null);
      return;
    }

    ctx.scale(scale, scale);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, contentW, contentH);
    ctx.translate(pad - minX, pad - minY);

    // Draw smooth horizontal bezier edges first
    for (const edge of tree.edges) {
      const src = byId.get(edge.source);
      const tgt = byId.get(edge.target);
      if (!src || !tgt) continue;
      const x1 = src.node.position.x + src.w;
      const y1 = src.node.position.y + src.h / 2;
      const x2 = tgt.node.position.x;
      const y2 = tgt.node.position.y + tgt.h / 2;
      const cx = (x1 + x2) / 2;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.bezierCurveTo(cx, y1, cx, y2, x2, y2);
      ctx.lineWidth = src.node.type === 'mindRoot' ? 2.1 : 1.5;
      ctx.strokeStyle =
        tgt.node.type === 'mindLeaf' ? statusColor[tgt.node.data.item.status] : accent;
      ctx.globalAlpha = tgt.node.type === 'mindLeaf' ? 0.65 : 0.72;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Draw nodes
    for (const { node, w, h } of byId.values()) {
      const { x, y } = node.position;
      ctx.fillStyle = card;
      drawRoundedRect(ctx, x, y, w, h, 14);
      ctx.fill();
      ctx.lineWidth = node.type === 'mindRoot' ? 2 : 1.4;
      ctx.strokeStyle =
        node.type === 'mindRoot'
          ? accent
          : node.type === 'mindLeaf'
            ? statusColor[node.data.item.status]
            : line;
      ctx.stroke();

      ctx.textBaseline = 'middle';
      if (node.type === 'mindRoot') {
        ctx.fillStyle = accent;
        ctx.font = '600 12px "Microsoft YaHei UI", system-ui, sans-serif';
        ctx.fillText(zh ? '课程思维导图' : 'Course mind map', x + 16, y + 24);
        ctx.fillStyle = ink;
        ctx.font = '700 16px "Microsoft YaHei UI", system-ui, sans-serif';
        ctx.fillText(clipText(ctx, node.data.title, w - 32), x + 16, y + 48);
        ctx.fillStyle = mute;
        ctx.font = '500 12px "Microsoft YaHei UI", system-ui, sans-serif';
        ctx.fillText(
          zh
            ? `${node.data.chapters} 章 · ${node.data.concepts} 考点 · 已掌握 ${node.data.mastered}`
            : `${node.data.chapters} ch · ${node.data.concepts} topics`,
          x + 16,
          y + 72,
        );
      } else if (node.type === 'mindChapter') {
        ctx.fillStyle = ink;
        ctx.font = '600 14px "Microsoft YaHei UI", system-ui, sans-serif';
        ctx.fillText(clipText(ctx, node.data.title, w - 32), x + 16, y + 26);
        ctx.fillStyle = mute;
        ctx.font = '500 12px "Microsoft YaHei UI", system-ui, sans-serif';
        const sub = zh
          ? `${node.data.total} 考点 · 已掌握 ${node.data.mastered}${node.data.weak ? ` · 薄弱 ${node.data.weak}` : ''}`
          : `${node.data.total} topics · ${node.data.mastered} mastered`;
        ctx.fillText(clipText(ctx, sub, w - 32), x + 16, y + 50);
      } else {
        const dotColor = statusColor[node.data.item.status];
        ctx.fillStyle = dotColor;
        ctx.beginPath();
        ctx.arc(x + 18, y + h / 2, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = ink;
        ctx.font = '550 13px "Microsoft YaHei UI", system-ui, sans-serif';
        ctx.fillText(clipText(ctx, node.data.item.title, w - 42), x + 30, y + h / 2);
      }
    }

    cv.toBlob((blob) => {
      cv.width = 0;
      cv.height = 0;
      resolve(blob);
    }, 'image/png');
  });
}

const roleCopy: Record<FocusRole, [string, string]> = {
  prereq: ['先修前置', 'Prerequisite'],
  focus: ['当前聚焦', 'Focused'],
  dependent: ['后续解锁', 'Dependent'],
  overview: ['考点', 'Topic'],
};

function ConceptNode({ data }: NodeProps<ConceptFlowNode>) {
  const { item, zh, role, focused, onDigest } = data;
  return (
    <div
      data-testid={'graph-node-' + item.id}
      className="nw-flow-node"
      data-status={item.status}
      data-role={role}
      data-focused={focused ? 'true' : undefined}
      title={item.title}
    >
      <Handle type="target" position={Position.Top} />
      <div className="nw-flow-head">
        <span className="nw-state" data-state={item.status}>
          {labels[item.status]?.[zh ? 0 : 1]}
        </span>
        {role !== 'overview' && (
          <span className="nw-role-pill" data-role={role}>
            {roleCopy[role][zh ? 0 : 1]}
          </span>
        )}
        <span className="nw-flow-stars">
          <Star fill={item.evergreen ? 'currentColor' : 'none'} /> {item.stars}
        </span>
      </div>
      <strong>{item.title}</strong>
      <div className="nw-flow-foot">
        <small>{item.chapter || (zh ? '未分章' : 'Other')}</small>
        <span>
          {item.fsrs_due_count > 0
            ? (zh ? '到期 ' : 'Due ') + item.fsrs_due_count
            : item.tutor_completed
              ? zh
                ? '精讲通过'
                : 'Lesson done'
              : (zh ? '掌握 ' : 'Mastery ') + item.mastery_level + '/5'}
        </span>
        <button
          type="button"
          className="nw-flow-digest-btn"
          data-testid={'graph-node-digest-' + item.id}
          onClick={(e) => {
            e.stopPropagation();
            onDigest(item.id);
          }}
        >
          {zh ? '精华' : 'Digest'}
        </button>
      </div>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

const conceptNodeTypes = { concept: ConceptNode };

function MindRootCard({ data }: NodeProps<MindRootNode>) {
  const { title, chapters, concepts, mastered, weak, zh } = data;
  return (
    <div className="nw-mm-node nw-mm-root" data-testid="mindmap-root">
      <span className="nw-mm-eyebrow">{zh ? '课程总纲' : 'Course'}</span>
      <strong>{title}</strong>
      <div className="nw-mm-meta">
        <span>{zh ? `${chapters} 章 · ${concepts} 考点` : `${chapters} ch · ${concepts} topics`}</span>
        <span>{zh ? `已掌握 ${mastered}` : `Mastered ${mastered}`}</span>
        {weak > 0 && <span className="nw-mm-weak">{zh ? `薄弱 ${weak}` : `Weak ${weak}`}</span>}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function MindChapterCard({ data }: NodeProps<MindChapterNode>) {
  const { key, title, total, mastered, weak, expanded, zh, onToggle } = data;
  return (
    <div
      className="nw-mm-node nw-mm-chapter"
      data-expanded={expanded ? 'true' : 'false'}
      data-testid={'mindmap-chapter-' + title}
    >
      <Handle type="target" position={Position.Left} />
      <button
        type="button"
        className="nw-mm-chapter-btn"
        aria-expanded={expanded}
        onClick={(e) => {
          e.stopPropagation();
          onToggle(key);
        }}
      >
        <span className="nw-mm-chevron" aria-hidden="true">
          <ChevronRight className="nw-disclosure" />
        </span>
        <span className="nw-mm-chapter-copy">
          <strong>{title}</strong>
          <small>
            {zh
              ? `${total} 考点 · 已掌握 ${mastered}${weak ? ` · 薄弱 ${weak}` : ''}`
              : `${total} topics · ${mastered} mastered`}
          </small>
        </span>
        <span className="nw-mm-toggle-tag">{expanded ? (zh ? '收起' : 'Hide') : zh ? '展开' : 'Open'}</span>
      </button>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function MindLeafCard({ data }: NodeProps<MindLeafNode>) {
  const { item, zh } = data;
  return (
    <div
      className="nw-mm-node nw-mm-leaf"
      data-status={item.status}
      data-testid={'mindmap-leaf-' + item.id}
      title={zh ? `${item.title}（点击进入分步课堂）` : item.title}
    >
      <Handle type="target" position={Position.Left} />
      <span className="nw-mm-dot" data-state={item.status} aria-hidden="true" />
      <span className="nw-mm-leaf-title">{item.title}</span>
      <span className="nw-state" data-state={item.status}>
        {labels[item.status]?.[zh ? 0 : 1]}
      </span>
      {item.fsrs_due_count > 0 && (
        <span className="nw-mm-due">{zh ? `到期 ${item.fsrs_due_count}` : `Due ${item.fsrs_due_count}`}</span>
      )}
    </div>
  );
}

const mindNodeTypes = {
  mindRoot: MindRootCard,
  mindChapter: MindChapterCard,
  mindLeaf: MindLeafCard,
};

function layoutFocused(
  sub: FocusedSubgraph,
  zh: boolean,
  open: Open,
): { nodes: ConceptFlowNode[]; edges: Edge[] } {
  if (!sub.focus) return { nodes: [], edges: [] };
  const nodes: ConceptFlowNode[] = [];
  const gapX = 284;
  const maxPerRow = 4;

  const placeRow = (items: GraphNodeData[], role: FocusRole, startY: number) => {
    const rows = Math.max(1, Math.ceil(items.length / maxPerRow));
    items.forEach((item, i) => {
      const row = Math.floor(i / maxPerRow);
      const rowStart = row * maxPerRow;
      const rowCount = Math.min(maxPerRow, items.length - rowStart);
      const col = i - rowStart;
      nodes.push({
        id: String(item.id),
        type: 'concept',
        ariaLabel: item.title,
        data: { item, zh, role, focused: role === 'focus', onDigest: open },
        position: {
          x: (col - (rowCount - 1) / 2) * gapX,
          y: startY + row * 158,
        },
      });
    });
    return rows * 158;
  };

  let y = 0;
  if (sub.prereqs.length) {
    y += placeRow(sub.prereqs, 'prereq', y) + 46;
  }
  y += placeRow([sub.focus], 'focus', y) + 46;
  if (sub.dependents.length) {
    placeRow(sub.dependents, 'dependent', y);
  }

  const edges: Edge[] = sub.edges.map((e) => ({
    id: `ef-${e.source}-${e.target}`,
    source: String(e.source),
    target: String(e.target),
    type: 'default',
    animated: false,
    className:
      e.target === sub.focus!.id
        ? 'cc-flow-edge cc-flow-edge--prereq'
        : 'cc-flow-edge cc-flow-edge--dependent',
  }));
  return { nodes, edges };
}

// Compute topological levels once for full-course overview.
function layoutAll(
  graph: GraphResponse,
  zh: boolean,
  focusedId: number | null,
  open: Open,
): { nodes: ConceptFlowNode[]; edges: Edge[] } {
  const children = new Map<number, number[]>();
  const incoming = new Map<number, number>();
  for (const node of graph.nodes) {
    children.set(node.id, []);
    incoming.set(node.id, 0);
  }
  for (const edge of graph.edges) {
    children.get(edge.source)?.push(edge.target);
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
  }
  const order = graph.nodes.filter((node) => !incoming.get(node.id)).map((node) => node.id);
  const ranks = new Map<number, number>();
  for (let i = 0; i < order.length; i++) {
    const source = order[i];
    for (const id of children.get(source) ?? []) {
      ranks.set(id, Math.max(ranks.get(id) ?? 0, (ranks.get(source) ?? 0) + 1));
      incoming.set(id, (incoming.get(id) ?? 1) - 1);
      if (incoming.get(id) === 0) order.push(id);
    }
  }
  const levels = new Map<number, GraphNodeData[]>();
  for (const node of graph.nodes) {
    const rank = ranks.get(node.id) ?? 0;
    if (!levels.has(rank)) levels.set(rank, []);
    levels.get(rank)!.push(node);
  }
  const nodes: ConceptFlowNode[] = [];
  let top = 0;
  for (const [, items] of [...levels.entries()].sort(([a], [b]) => a - b)) {
    const columns = graph.edges.length
      ? Math.min(items.length, 6)
      : Math.min(items.length, Math.max(2, Math.ceil(Math.sqrt(items.length))));
    items.forEach((item, i) => {
      const row = Math.floor(i / columns);
      const rowStart = row * columns;
      const rowCount = Math.min(columns, items.length - rowStart);
      const col = i - rowStart;
      nodes.push({
        id: String(item.id),
        type: 'concept',
        data: {
          item,
          zh,
          role: item.id === focusedId ? 'focus' : 'overview',
          focused: item.id === focusedId,
          onDigest: open,
        },
        ariaLabel: item.title,
        position: { x: (col - (rowCount - 1) / 2) * 280, y: top + row * 162 },
      });
    });
    top += Math.ceil(items.length / columns) * 182;
  }
  const edges: Edge[] = graph.edges.map((e) => ({
    id: 'e-' + e.source + '-' + e.target,
    source: String(e.source),
    target: String(e.target),
    animated: false,
    className:
      focusedId != null && (e.source === focusedId || e.target === focusedId)
        ? 'cc-flow-edge cc-flow-edge--active'
        : 'cc-flow-edge',
  }));
  return { nodes, edges };
}

// D3's built-in double click has a fixed 250ms tween, even with reduced
// motion. Use the same camera settings as fit and keep the cursor anchored.
function useMapZoom(minZoom: number) {
  const flow = useRef<ViewportHelperFunctions | null>(null);
  const timing = useViewportMotion();
  const onInit = useCallback((instance: ViewportHelperFunctions) => { flow.current = instance; }, []);
  const onDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!flow.current || !(event.target as Element).classList.contains('react-flow__pane')) return;
    const view = flow.current.getViewport();
    const zoom = Math.min(2.2, Math.max(minZoom, view.zoom * (event.shiftKey ? .5 : 2)));
    if (zoom === view.zoom) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    const ratio = zoom / view.zoom;
    void flow.current.setViewport({
      x: x - (x - view.x) * ratio,
      y: y - (y - view.y) * ratio,
      zoom,
    }, timing);
  };
  return { minZoom, maxZoom: 2.2, zoomOnDoubleClick: false, onInit, onDoubleClick };
}

function DagViewportSync({
  mode,
  focusedId,
  nodes,
  focusTrigger,
}: {
  mode: 'focus' | 'all';
  focusedId: number | null;
  nodes: ConceptFlowNode[];
  focusTrigger: number;
}) {
  const rf = useReactFlow();
  const prevMode = useRef(mode);
  const viewportMotion = useViewportMotion();

  useEffect(() => {
    const modeChanged = prevMode.current !== mode;
    prevMode.current = mode;
    const id = window.requestAnimationFrame(() => {
      if (mode === 'focus' || modeChanged) {
        void rf.fitView({ padding: 0.24, maxZoom: mode === 'focus' ? 1.1 : 1.18, ...viewportMotion });
        return;
      }
      if (focusedId != null) {
        const target = nodes.find((n) => n.id === String(focusedId));
        if (target) {
          void rf.setCenter(target.position.x + 124, target.position.y + 62, {
            zoom: 0.92,
            ...viewportMotion,
          });
        }
      }
    });
    return () => window.cancelAnimationFrame(id);
  }, [rf, mode, focusedId, nodes, focusTrigger]);

  return null;
}

export interface PrerequisiteMapProps {
  graph: GraphResponse;
  zh: boolean;
  open: Open;
  onLearn?: Open;
  archived?: boolean;
  focusedId: number | null;
  onFocusChange: (id: number) => void;
  mode: 'focus' | 'all';
  onModeChange: (mode: 'focus' | 'all') => void;
  focusTrigger?: number;
}

export default function PrerequisiteMap({
  graph,
  zh,
  open,
  onLearn,
  archived = false,
  focusedId,
  onFocusChange,
  mode,
  onModeChange,
  focusTrigger = 0,
}: PrerequisiteMapProps) {
  const viewportMotion = useViewportMotion();
  const zoomProps = useMapZoom(0.12);
  const focused = useMemo(() => buildFocusedSubgraph(graph, focusedId), [graph, focusedId]);
  const { nodes, edges } = useMemo(
    () => (mode === 'focus' ? layoutFocused(focused, zh, open) : layoutAll(graph, zh, focused.focus?.id ?? null, open)),
    [mode, focused, graph, zh, open],
  );
  const isolated = mode === 'focus' && focused.focus != null && focused.prereqs.length === 0 && focused.dependents.length === 0;

  return (
    <div
      data-testid="graph-dag-canvas"
      className="nw-sheet nw-graph-map"
      onKeyDown={(e) => {
        if (!(e.target instanceof Element) || !['Enter', ' '].includes(e.key)) return;
        const node = e.target.closest<HTMLElement>('.react-flow__node');
        if (node?.dataset.id) {
          e.preventDefault();
          const id = +node.dataset.id;
          if (id === focused.focus?.id) open(id);
          else onFocusChange(id);
        }
      }}
    >
      <div className="nw-dag-toolbar">
        <div className="nw-segment" role="group" aria-label={zh ? '先修关系视图范围' : 'Graph scope'}>
          <button
            type="button"
            data-testid="dag-mode-focus"
            aria-pressed={mode === 'focus'}
            onClick={() => onModeChange('focus')}
          >
            {zh ? '聚焦视图' : 'Focused'}
          </button>
          <button
            type="button"
            data-testid="dag-mode-all"
            aria-pressed={mode === 'all'}
            onClick={() => onModeChange('all')}
          >
            {zh ? `全课总览 (${graph.nodes.length})` : `Full course (${graph.nodes.length})`}
          </button>
        </div>

        {focused.focus && (
          <div className="nw-dag-focus-info">
            <span className="nw-dag-focus-title" title={focused.focus.title}>
              {zh ? '当前：' : 'Focus: '}
              <b>{focused.focus.title}</b>
            </span>
            <span className="nw-dag-counts">
              {zh
                ? `先修 ${focused.prereqs.length} · 后续 ${focused.dependents.length}`
                : `${focused.prereqs.length} prereq · ${focused.dependents.length} next`}
            </span>
            <div className="nw-dag-focus-actions">
              <button type="button" className="nw-btn" onClick={() => open(focused.focus!.id)}>
                {zh ? '查看精华' : 'Digest'}
              </button>
              {!archived && onLearn && (
                <button type="button" className="nw-btn primary" onClick={() => onLearn(focused.focus!.id)}>
                  {zh ? '进入精讲' : 'Study'}
                  <ArrowRight />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="nw-dag-canvas-wrap">
        {isolated && (
          <div className="nw-dag-empty-hint" role="status">
            {zh
              ? '该考点暂未关联先修或后续节点，可点右侧列表切换考点，或切到「全课总览」。'
              : 'This topic has no linked prerequisites or dependents yet.'}
          </div>
        )}
        <ReactFlowProvider>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={conceptNodeTypes}
            fitView
            {...zoomProps}
            fitViewOptions={{ padding: 0.24, maxZoom: 1.15 }}
            onNodeClick={(_, n) => {
              const id = Number(n.id);
              if (id === focused.focus?.id) open(id);
              else onFocusChange(id);
            }}
            nodesDraggable={false}
            nodesConnectable={false}
            deleteKeyCode={null}
            edgesFocusable={false}
            onNodeMouseEnter={() => warmOverlay('nodeDigest')}
            onlyRenderVisibleElements={nodes.length > 80}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={24} size={1} color="var(--line)" />
            <Controls showInteractive={false} fitViewOptions={{ padding: 0.24, maxZoom: 1.15, ...viewportMotion }} />
            <DagViewportSync mode={mode} focusedId={focused.focus?.id ?? null} nodes={nodes} focusTrigger={focusTrigger} />
          </ReactFlow>
        </ReactFlowProvider>
        <p className="nw-canvas-legend">
          {zh
            ? '操作提示：拖拽画布平移 · 滚轮或左下角缩放 · 适应画布居中 · 点击相邻节点切换聚焦，再次点击或点「精华」看详情'
            : 'Drag to pan · Scroll or bottom-left controls to zoom & fit · Click neighbor to focus, click again for digest'}
        </p>
      </div>
    </div>
  );
}

function MindMapViewportSync({ fitCounter }: { fitCounter: number }) {
  const rf = useReactFlow();
  const viewportMotion = useViewportMotion();
  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      void rf.fitView({ padding: 0.18, maxZoom: 1.08, ...viewportMotion });
    });
    return () => window.cancelAnimationFrame(id);
  }, [rf, fitCounter]);
  return null;
}

// Keep the chapter outline and its Markdown / PNG exports within the same
// history mode, so neither the navigation lanes nor old history entries change.
export function ChapterMindMap({ graph, ...props }: Omit<LogicCanvasProps, 'showTree'> & { graph: GraphResponse }) {
  const [tree, setTree] = useState(false);
  return tree
    ? <ChapterTree graph={graph} {...props} showLogic={() => setTree(false)} />
    : <LogicCanvas {...props} showTree={() => setTree(true)} />;
}

function ChapterTree({
  graph,
  course,
  zh,
  onOpenLesson,
  showLogic,
  archived = false,
}: Pick<LogicCanvasProps, 'course' | 'zh' | 'onOpenLesson' | 'archived'> & { graph: GraphResponse; showLogic: () => void }) {
  const allChapters = useMemo(() => groupChapters(graph, zh).map((g) => g.key), [graph, zh]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(defaultExpandedChapters(graph)));
  const [fitCounter, setFitCounter] = useState(0);
  const viewportMotion = useViewportMotion();
  const zoomProps = useMapZoom(0.14);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    setExpanded(new Set(defaultExpandedChapters(graph)));
    setFitCounter((n) => n + 1);
  }, [graph]);

  const toggleChapter = useCallback((chapterKey: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(chapterKey)) next.delete(chapterKey);
      else next.add(chapterKey);
      return next;
    });
  }, []);

  const expandAll = () => {
    setExpanded(new Set(allChapters));
    setFitCounter((n) => n + 1);
  };

  const collapseAll = () => {
    setExpanded(new Set());
    setFitCounter((n) => n + 1);
  };

  const tree = useMemo(
    () => buildMindMapTree(graph, course, expanded, zh, toggleChapter),
    [graph, course, expanded, zh, toggleChapter],
  );

  const handleCopyMarkdown = async () => {
    try {
      await navigator.clipboard.writeText(graph.markmap_md);
      toast.success(zh ? '已复制章节提纲 (Markdown)' : 'Chapter outline (Markdown) copied');
    } catch {
      toast.error(zh ? '无法写入剪贴板' : 'Clipboard unavailable');
    }
  };

  const handleCopyMermaid = async () => {
    try {
      await navigator.clipboard.writeText(graph.mermaid);
      toast.success(zh ? '已复制 Mermaid 源码' : 'Mermaid source copied');
    } catch {
      toast.error(zh ? '无法写入剪贴板' : 'Clipboard unavailable');
    }
  };

  const handleExportPng = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const blob = await exportMindMapPng(graph, course, expanded, zh);
      if (!blob) throw new Error('export failed');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${course.replace(/[\\/:*?"<>|]/g, '_')}-思维导图.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(zh ? '已导出思维导图图片 (PNG)' : 'Mind map PNG exported');
    } catch {
      toast.error(zh ? '导出图片失败，请重试' : 'Image export failed');
    } finally {
      setExporting(false);
    }
  };

  return (
    <section data-testid="graph-mindmap-canvas" className="nw-sheet nw-mindmap">
      <header className="nw-mindmap-header">
        <div className="nw-mindmap-title">
          <h2>{course}</h2>
          <span className="nw-mindmap-stat">
            {zh
              ? `共 ${tree.chapters.length} 章 · ${graph.nodes.length} 考点 · 已展开 ${tree.expandedCount} 章`
              : `${tree.chapters.length} chapters · ${graph.nodes.length} topics · ${tree.expandedCount} open`}
          </span>
        </div>
        <div className="nw-actions nw-mindmap-actions">
          <button type="button" className="nw-btn" onClick={showLogic}>
            {zh ? '返回逻辑画布' : 'Back to logic canvas'}
          </button>
          <button type="button" className="nw-btn" data-testid="mindmap-expand-all" onClick={expandAll}>
            {zh ? '展开全部' : 'Expand all'}
          </button>
          <button type="button" className="nw-btn" data-testid="mindmap-collapse-all" onClick={collapseAll}>
            {zh ? '折叠全部' : 'Collapse all'}
          </button>
          <button type="button" className="nw-btn" onClick={() => setFitCounter((n) => n + 1)}>
            <Maximize2 />
            {zh ? '适应画布' : 'Fit view'}
          </button>
          <button type="button" className="nw-btn" data-testid="mindmap-copy-md" onClick={() => void handleCopyMarkdown()}>
            <Copy />
            {zh ? '复制章节提纲 (Markdown)' : 'Copy outline (Markdown)'}
          </button>
          <button type="button" className="nw-btn" data-testid="mindmap-copy-mermaid" onClick={() => void handleCopyMermaid()}>
            <FileCode2 />
            {zh ? '复制 Mermaid 源码' : 'Copy Mermaid source'}
          </button>
          <button
            type="button"
            className="nw-btn primary"
            data-testid="mindmap-export-png"
            disabled={exporting}
            onClick={() => void handleExportPng()}
          >
            <Download />
            {exporting ? (zh ? '导出中…' : 'Exporting…') : zh ? '导出图片' : 'Export PNG'}
          </button>
        </div>
      </header>

      <div
        className="nw-mindmap-stage"
        onKeyDown={(e) => {
          if (!(e.target instanceof Element) || !['Enter', ' '].includes(e.key)) return;
          const nodeEl = e.target.closest<HTMLElement>('.react-flow__node');
          const id = nodeEl?.dataset.id;
          if (!id) return;
          e.preventDefault();
          if (id.startsWith('leaf-')) {
            onOpenLesson(Number(id.slice(5)));
          } else if (id.startsWith('ch-')) {
            const idx = Number(id.slice(3));
            const group = tree.chapters[idx];
            if (group) toggleChapter(group.key);
          }
        }}
      >
        <ReactFlowProvider>
          <ReactFlow
            nodes={tree.nodes}
            edges={tree.edges}
            nodeTypes={mindNodeTypes}
            fitView
            {...zoomProps}
            fitViewOptions={{ padding: 0.18, maxZoom: 1.08 }}
            onNodeClick={(_, n) => {
              if (n.type === 'mindChapter') {
                toggleChapter((n.data as MindChapterNode['data']).key);
              } else if (n.type === 'mindLeaf') {
                onOpenLesson((n.data as MindLeafNode['data']).item.id);
              }
            }}
            nodesDraggable={false}
            nodesConnectable={false}
            deleteKeyCode={null}
            edgesFocusable={false}
            onlyRenderVisibleElements={tree.nodes.length > 90}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={26} size={1} color="var(--line)" />
            <Controls showInteractive={false} fitViewOptions={{ padding: 0.18, maxZoom: 1.08, ...viewportMotion }} />
            <MindMapViewportSync fitCounter={fitCounter} />
          </ReactFlow>
        </ReactFlowProvider>
        <p className="nw-canvas-legend">
          {zh
            ? `操作提示：拖拽平移 · 滚轮或左下角缩放与适应 · 点击章节展开/收起 · 点击考点${archived ? '查看精华' : '直接进入分步课堂'}`
            : 'Drag to pan · Scroll to zoom · Click chapter to toggle · Click topic to open lesson'}
        </p>
      </div>
    </section>
  );
}
