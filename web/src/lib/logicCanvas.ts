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
const rank = { core: 0, key: 1, context: 2 };
type Point = { x: number; y: number };
type Column = Point & { title: string; count: number; index: number };

// Each column holds one cluster (or a contiguous slice of a large one).
// A shared baseline leaves clear routing channels even for uneven chapters.
export function layoutCanvas(clusters: LogicCanvasData['clusters'], nodes: LogicNode[]) {
  const groups = new Map(clusters.map(c => [c.id, { title: c.title, items: [] as LogicNode[] }]));
  for (const n of nodes) {
    if (!groups.has(n.cluster_id)) groups.set(n.cluster_id, { title: n.chapter, items: [] });
    groups.get(n.cluster_id)!.items.push(n);
  }
  const columns: { title: string; items: LogicNode[] }[] = [];
  for (const { title, items } of groups.values()) {
    if (!items.length) continue;
    items.sort((a, b) => rank[a.exam_weight] - rank[b.exam_weight] || a.id - b.id);
    const size = Math.ceil(items.length / Math.ceil(items.length / 4));
    for (let start = 0; start < items.length; start += size) {
      columns.push({ title, items: items.slice(start, start + size) });
    }
  }
  const across = Math.max(1, Math.ceil(Math.sqrt(columns.length * 1.65)));
  const headers: Column[] = [];
  const positions = new Map<number, Point>();
  let y = 0;
  for (let start = 0; start < columns.length; start += across) {
    const row = columns.slice(start, start + across);
    row.forEach(({ title, items }, col) => {
      const x = col * stepX;
      headers.push({ x, y, title, count: items.length, index: start + col });
      items.forEach((n, i) => positions.set(n.id, { x, y: y + headingHeight + i * stepY }));
    });
    y += headingHeight + Math.max(...row.map(c => c.items.length)) * stepY + 22;
  }
  const width = (Math.min(across, columns.length) - 1) * stepX + topicWidth;
  return { headers, positions, width: Math.max(0, width), height: Math.max(0, y - 66) };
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
    const right = b.x >= a.x;
    const source = vertical ? (down ? 'bottom' : 'top') : right ? 'right' : 'left';
    const target = vertical ? (down ? 'top' : 'bottom') : b.x === a.x || !right ? 'right' : 'left';
    const gap = (pt: Point, side: string) => ({
      x: pt.x + topicWidth / 2 + (side === 'right' ? stepX / 2 : -stepX / 2),
      y: pt.y + topicHeight / 2,
    });
    const start = gap(a, source);
    const end = gap(b, target);
    const options = vertical
      ? [{ x: a.x + topicWidth / 2, y: (a.y + b.y + topicHeight) / 2 }]
      : [start, end];
    const caption = edge.cross_chapter || priority(edge) > 1
      ? options.find(p => !occupied.has(p.x + ',' + p.y))
      : undefined;
    if (caption) occupied.add(caption.x + ',' + caption.y);
    return { edge, source, target, caption, start, end, vertical };
  });
}
