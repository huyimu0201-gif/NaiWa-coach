import type { LogicCanvasData, LogicEdge, LogicNode } from './api';

export type CanvasFilter = 'all' | 'core' | 'weak' | 'cross';

export function canvasGenerationRequest(canvas: LogicCanvasData, token: string | undefined, localOnly: boolean) {
  if (localOnly || !token || !canvas.scope_id || !canvas.source_revision) return null;
  return {
    course: canvas.course, scope_id: canvas.scope_id, source_revision: canvas.source_revision,
    force: canvas.mode === 'ai' || canvas.stale, route_token: token,
  };
}

export function canvasGenerationWarning(result: unknown, zh: boolean) {
  const value = result as { mode?: string; warning?: string } | null;
  if (value?.mode === 'ai' && !value.warning) return null;
  return zh ? value?.warning || 'AI 未生成新画布，已保留本地结果。'
    : 'No new AI canvas was generated. The existing map is still available.';
}
export const weights = {
  core: ['核心必考', 'Core'],
  key: ['高频重点', 'Key'],
  context: ['一般了解', 'Context'],
} as const;
export const relations = {
  prereq: ['先修', 'Prereq'], contrast: ['对比', 'Contrast'], cause: ['因果', 'Cause'],
  system: ['体系', 'System'], apply: ['应用', 'Apply'],
} as const;

export function filterCanvas(canvas: LogicCanvasData, filter: CanvasFilter) {
  const cross = new Set<number>();
  for (const e of canvas.edges) if (e.cross_chapter) cross.add(e.source).add(e.target);
  const nodes = canvas.nodes.filter(n => {
    switch (filter) {
      case 'core': return n.exam_weight === 'core';
      case 'weak': return n.status === 'weak';
      case 'cross': return cross.has(n.id);
      default: return true;
    }
  });
  const ids = new Set(nodes.map(n => n.id));
  const edges = canvas.edges.filter(e => ids.has(e.source) && ids.has(e.target) &&
    (filter !== 'cross' || e.cross_chapter));
  return { nodes, edges };
}

// Walk each direction independently. A prerequisite's other dependents aren't
// in the selected chain, and cycles in conceptual relations must terminate.
export function logicChain(edges: LogicEdge[], focus: number | null) {
  const nodes = new Set<number>();
  const links = new Set<string>();
  if (focus == null) return { nodes, links };
  for (const from of ['source', 'target'] as const) {
    const index = new Map<number, LogicEdge[]>();
    for (const edge of edges) {
      const list = index.get(edge[from]) ?? [];
      list.push(edge);
      index.set(edge[from], list);
    }
    const walk = new Set([focus]);
    for (const id of walk) {
      nodes.add(id);
      for (const e of index.get(id) ?? []) {
        links.add(e.id);
        walk.add(from === 'source' ? e.target : e.source);
      }
    }
  }
  return { nodes, links };
}

export const topicWidth = 228;
export const topicHeight = 100;
const stepX = topicWidth + 104;
const stepY = topicHeight + 44;
const headingHeight = 52;
export const captionWidth = 80;
export const edgeMargin = (stepX - topicWidth + captionWidth) / 2 + 2;
const rank = { core: 0, key: 1, context: 2 };
type Point = { x: number; y: number };
type Column = Point & { title: string; count: number; index: number };

// Each column holds one cluster (or a contiguous slice of a large one).
// A shared baseline leaves clear routing channels even for uneven chapters.
export function layoutCanvas(clusters: LogicCanvasData['clusters'], nodes: LogicNode[], usableHeight = Infinity, stageWidth = Infinity) {
  const minZoom = nodes.length <= 4 ? .62 : .76;
  const room = usableHeight / minZoom;
  const limit = Math.max(1, Math.min(4, 1 + Math.floor((room - headingHeight - topicHeight) / stepY)));
  const groups = new Map(clusters.map(c => [c.id, { title: c.title, items: [] as LogicNode[] }]));
  for (const n of nodes) {
    if (!groups.has(n.cluster_id)) groups.set(n.cluster_id, { title: n.chapter, items: [] });
    groups.get(n.cluster_id)!.items.push(n);
  }
  const columns: { title: string; items: LogicNode[] }[] = [];
  for (const { title, items } of groups.values()) {
    if (!items.length) continue;
    items.sort((a, b) => rank[a.exam_weight] - rank[b.exam_weight] || a.id - b.id);
    const size = Math.ceil(items.length / Math.ceil(items.length / limit));
    for (let start = 0; start < items.length; start += size) {
      columns.push({ title, items: items.slice(start, start + size) });
    }
  }
  const rows = Math.max(1, Math.round(Math.sqrt(columns.length / 1.65)));
  // Wrap whole columns, leaving both outside edge lanes in the viewport.
  const capacity = Math.floor((stageWidth / minZoom - edgeMargin * 2 - topicWidth) / stepX) + 1;
  const across = Math.max(1, Math.min(capacity, Math.ceil(columns.length / rows)));
  const headers: Column[] = [];
  const positions = new Map<number, Point>();
  let y = 0;
  let previewHeight = 0;
  for (let start = 0; start < columns.length; start += across) {
    const row = columns.slice(start, start + across);
    row.forEach(({ title, items }, col) => {
      const x = col * stepX;
      headers.push({ x, y, title, count: items.length, index: start + col });
      items.forEach((n, i) => positions.set(n.id, { x, y: y + headingHeight + i * stepY }));
    });
    const rowHeight = headingHeight + (Math.max(...row.map(c => c.items.length)) - 1) * stepY + topicHeight;
    y += rowHeight;
    if (y <= room || start === 0) previewHeight = y;
    if (start + across < columns.length) y += nodes.length > 4 ? 120 : 66;
  }
  const width = (Math.min(across, columns.length) - 1) * stepX + topicWidth;
  return { headers, positions, width: Math.max(0, width), height: y, previewHeight, minZoom };
}

// Prefer a free space beside a terminal. Reserve at most one caption per
// space, with the current concept's cross-chapter links taking priority.
export function routeCanvasEdges(edges: LogicEdge[], positions: Map<number, Point>, focus: number | null) {
  const occupied = new Set<string>();
  const priority = (e: LogicEdge) => Number(e.cross_chapter) + 2 * Number(e.source === focus || e.target === focus);
  return [...edges].sort((a, b) => priority(b) - priority(a)).map(edge => {
    const a = positions.get(edge.source)!;
    const b = positions.get(edge.target)!;
    const vertical = a.x === b.x && Math.abs(a.y - b.y) === stepY;
    const down = b.y > a.y;
    const sameColumn = a.x === b.x;
    const right = sameColumn ? a.x > 0 : b.x > a.x;
    const source = vertical ? (down ? 'bottom' : 'top') : right ? 'right' : 'left';
    const target = vertical ? (down ? 'top' : 'bottom') : sameColumn ? source : right ? 'left' : 'right';
    const gap = (pt: Point, side: string) => ({
      x: pt.x + topicWidth / 2 + (side === 'right' ? stepX / 2 : -stepX / 2),
      y: pt.y + topicHeight / 2,
    });
    const start = gap(a, source);
    const end = gap(b, target);
    const middle = { x: vertical ? a.x + topicWidth / 2 : start.x, y: (start.y + end.y) / 2 };
    const options = vertical || sameColumn || start.x === end.x ? [middle] : [start, end];
    const caption = options.find(p => !occupied.has(p.x + ',' + p.y));
    if (caption) occupied.add(caption.x + ',' + caption.y);
    return { edge, source, target, caption, hoverCaption: options[0], start, end, vertical };
  });
}

// Keep Bézier control points in the gutters. A long link crosses intervening
// chapters below the higher endpoint, never through a title or a topic.
export function canvasCurve(route: ReturnType<typeof routeCanvasEdges>[number], from: Point, to: Point) {
  const { start, end, vertical, source, target } = route;
  const move = `M${from.x} ${from.y}`;
  const finish = `${to.x} ${to.y}`;
  if (vertical) {
    const dy = (to.y - from.y) / 3;
    return `${move} C${from.x + 7} ${from.y + dy} ${to.x + 7} ${to.y - dy} ${finish}`;
  }
  if (source === target) {
    const x = from.x + (start.x - from.x) * 4 / 3;
    return `${move} C${x} ${from.y} ${x} ${to.y} ${finish}`;
  }
  if (start.x === end.x) {
    const dx = (to.x - from.x) / 3;
    const lift = from.y === to.y ? 12 : 0;
    return `${move} C${from.x + dx} ${from.y - lift} ${to.x - dx} ${to.y - lift} ${finish}`;
  }
  const y = Math.min(start.y, end.y) + stepY / 2;
  const bend = Math.sign(end.x - start.x) * 32;
  return `${move} C${start.x} ${from.y} ${start.x} ${y} ${start.x + bend} ${y}` +
    ` C${start.x + 3 * bend} ${y} ${end.x - 3 * bend} ${y} ${end.x - bend} ${y}` +
    ` C${end.x} ${y} ${end.x} ${to.y} ${finish}`;
}
