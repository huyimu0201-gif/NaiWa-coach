import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { GraphView } from '@/views/GraphView';
import { LibraryView } from '@/views/LibraryView';
import { LogicFocusCard } from '@/components/LogicCanvas';
import { WorkspaceProvider } from '../workspaceStore';
import { apiPost, studyApi, type LogicCanvasData, type LogicEdge, type LogicNode } from '../api';
import {
  canvasGenerationRequest, canvasGenerationWarning, filterCanvas, layoutCanvas, logicChain,
  routeCanvasEdges, topicHeight, topicWidth,
} from '../logicCanvas';
import { getOverlayZClass, masksNativeCaption, OVERLAY_Z_ORDER } from '../overlayStack';

function node(id: number, cluster_id: string, exam_weight: LogicNode['exam_weight']): LogicNode {
  return {
    id, title: '考点 ' + id, cluster_id, chapter: cluster_id, exam_weight,
    weight_reason: '对应原题', logic_summary: '先复习定义', status: id === 2 ? 'weak' : 'learning',
    mastery_level: 1, fsrs_due_count: 2, source_ref: null,
  };
}
function edge(source: number, target: number, cross_chapter: boolean): LogicEdge {
  return { source, target, id: source + '-' + target, relation: 'prereq', cross_chapter,
    label: '先修', rationale: '先掌握前一节' };
}
const canvas: LogicCanvasData = {
  course: 'Atlas', scope_id: 's1', source_revision: 'r1', generated_at: '', mode: 'fallback',
  stale: false, exam_focus_detected: true,
  clusters: [{ id: 'one', title: '第一章' }, { id: 'two', title: '第二章' }],
  nodes: [node(1, 'one', 'key'), node(2, 'one', 'core'), node(3, 'two', 'core'), node(4, 'two', 'context')],
  edges: [edge(1, 2, false), edge(2, 3, true), edge(1, 4, true)],
};

test('the graph and each course have a direct canvas entry, repair remains the default', () => {
  const html = renderToStaticMarkup(
    <WorkspaceProvider>
      <GraphView course="Atlas" lang="zh" archived={false} onPlan={() => {}}
        openingPlan={false} onSelectConceptForTutor={() => {}} settings={null}
        jobs={{ runAsyncJob: async () => null, handleCancelJob: async () => {} }} />
      <LibraryView courses={[{ name: 'Atlas', mode: 'closed', exam: null, template: 'stem_formula',
        weights: '', daily_hours: 1, coach_mode: 'free', scope_id: 's1' }]}
        course="Atlas" lang="zh" health={null} undoId={null} onHealth={() => {}}
        onChange={async () => {}} onStudy={() => {}} onTabChange={() => {}} onOpenGraph={() => {}} />
    </WorkspaceProvider>,
  );
  expect(html).toMatch(/aria-pressed="true" data-testid="graph-tab-repair"/);
  expect(html).toContain('graph-tab-mindmap');
  expect(html).toContain('course-logic-canvas-Atlas');
  expect(html.match(/考试轻重逻辑大画布/g)).toHaveLength(2);
  expect(OVERLAY_Z_ORDER['logic-fullscreen']).toBeLessThan(OVERLAY_Z_ORDER['source-page']);
  expect(getOverlayZClass('logic-fullscreen')).toBe('cc-z-logic-canvas');
});

test('fullscreen owns the title bar until a reader or another real scrim covers it', () => {
  const canvas = { kind: 'logic-fullscreen' } as const;
  const reader = { kind: 'source-page' } as const;
  expect(masksNativeCaption([canvas])).toBe(false);
  expect(masksNativeCaption([{ kind: 'drawer' }, canvas, { kind: 'popover' }])).toBe(false);
  expect(masksNativeCaption([canvas, reader])).toBe(true);
  expect(masksNativeCaption([canvas, reader, { kind: 'popover' }])).toBe(true);
  expect(masksNativeCaption([{ kind: 'drawer' }])).toBe(true);
  expect(masksNativeCaption([])).toBe(false);
});

test('filters keep only complete links and distinct endpoints of cross-chapter edges', () => {
  expect(filterCanvas(canvas, 'all').nodes).toEqual(canvas.nodes);
  expect(filterCanvas(canvas, 'weak').nodes.map(n => n.id)).toEqual([2]);
  expect(filterCanvas(canvas, 'weak').edges).toEqual([]);
  expect(filterCanvas(canvas, 'core').edges).toEqual([canvas.edges[1]]);
  const cross = filterCanvas({ ...canvas, edges: canvas.edges.slice(0, 2) }, 'cross');
  expect(cross.nodes.map(n => n.id)).toEqual([2, 3]);
  expect(cross.edges).toEqual([canvas.edges[1]]);
});

test('logic chains are cycle safe and exclude siblings linked to the same parent', () => {
  const chain = logicChain([...canvas.edges, edge(3, 2, true)], 2);
  expect([...chain.nodes].sort()).toEqual([1, 2, 3]);
  expect(chain.links.has('1-4')).toBe(false);
  expect(logicChain(canvas.edges, null).nodes.size).toBe(0);
});

test('layout is deterministic, prioritizes core topics, and keeps rows disjoint on large courses', () => {
  const many = Array.from({ length: 103 }, (_, i) => node(i + 10, i < 20 ? 'one' : 'two', 'context'));
  const nodes = [...canvas.nodes, ...many];
  const layout = layoutCanvas(canvas.clusters, nodes);
  expect(layout).toEqual(layoutCanvas(canvas.clusters, nodes.toReversed()));
  expect(layout.positions.size).toEqual(nodes.length);
  expect(layout.positions.get(2)!.y).toBeLessThan(layout.positions.get(1)!.y);
  for (const [id, p] of layout.positions) {
    for (const [other, q] of layout.positions) {
      if (id === other) continue;
      expect(Math.abs(p.x - q.x) >= topicWidth || Math.abs(p.y - q.y) >= topicHeight).toBe(true);
    }
  }
  const small = layoutCanvas(canvas.clusters, canvas.nodes);
  const captions = routeCanvasEdges(canvas.edges, small.positions, 2).flatMap(e => e.caption ? [e.caption] : []);
  expect(captions).toHaveLength(3);
  expect(new Set(captions.map(p => JSON.stringify(p))).size).toBe(3);
});

test('four short chapters balance across two rows and route the outer links clear of headings', () => {
  const topics = [1, 2, 3, 4].map(i => node(i, String(i), 'key'));
  const { headers, positions } = layoutCanvas([], topics);
  expect(headers[0].y).toBe(headers[1].y);
  expect(headers[2].y).toBe(headers[3].y);
  expect(headers[0].y).toBeLessThan(headers[2].y);
  const [left, right] = routeCanvasEdges([edge(1, 3, true), edge(2, 4, true)], positions, null);
  expect(left.hoverCaption.x).toBeLessThan(positions.get(1)!.x);
  expect(right.hoverCaption.x).toBeGreaterThan(positions.get(2)!.x + topicWidth);
});

test('a short window opens a dense course on complete chapter columns without losing topics', () => {
  const topics = Array.from({ length: 36 }, (_, i) => node(i, String(Math.floor(i / 4)), 'key'));
  const compact = layoutCanvas([], topics, 286);
  const wide = layoutCanvas([], topics, 478);
  expect(compact.positions.size).toBe(topics.length);
  expect(compact.headers[0].count).toBeLessThan(wide.headers[0].count);
  for (const layout of [compact, wide]) {
    expect(layout.previewHeight).toBeLessThan(layout.height);
    for (const { y } of layout.positions.values()) {
      expect(y + topicHeight <= layout.previewHeight || y > layout.previewHeight).toBe(true);
    }
  }
});

test('dense initial rows fit the available stage without clipping the last column', () => {
  const topics = Array.from({ length: 162 }, (_, i) => node(i, String(Math.floor(i / 4)), 'key'));
  for (const width of [806, 952, 1070, 1250]) {
    const layout = layoutCanvas([], topics, 478, width);
    expect(layout.positions.size).toBe(162);
    expect(layout.width * layout.minZoom).toBeLessThanOrEqual(width);
    for (const { x } of layout.positions.values()) expect(x + topicWidth).toBeLessThanOrEqual(layout.width);
  }
});

test('a focus card offers a verified citation and a lesson, never an unversioned jump', () => {
  const ref = { file_id: 1, page_id: 5, source_revision: 'v1', span: null, filename: '讲义.pdf', num: 3 };
  const render = (source_ref: LogicNode['source_ref'], archived = false) => renderToStaticMarkup(
    <WorkspaceProvider>
      <LogicFocusCard item={{ ...canvas.nodes[1], source_ref }} canvas={canvas} zh archived={archived} left={false}
        close={() => {}} learn={() => {}} follow={() => {}} />
    </WorkspaceProvider>,
  );
  expect(render(ref)).toContain('versioned-cite-pill');
  expect(render(ref)).toContain('进入本节学习 →');
  expect(render(ref)).toContain('先掌握前一节');
  expect(render({ ...ref, source_revision: '' })).not.toContain('versioned-cite-pill');
  expect(render(null, true)).not.toContain('进入本节学习');
});

test('local-only never authorizes generation, and a warning never reports fresh AI results', () => {
  expect(canvasGenerationRequest(canvas, 'token', true)).toBeNull();
  expect(canvasGenerationRequest(canvas, undefined, false)).toBeNull();
  expect(canvasGenerationRequest({ ...canvas, stale: true }, 'token', false)?.force).toBe(true);
  expect(canvasGenerationWarning({ mode: 'ai' }, true)).toBeNull();
  expect(canvasGenerationWarning({ mode: 'ai', warning: '已保留旧结果' }, true)).toBe('已保留旧结果');
  expect(canvasGenerationWarning(canvas, true)).toContain('本地');
});

test('opening a map only reads it, explicit generation carries operation, source and route identity', async () => {
  const fetch = globalThis.fetch;
  const calls: unknown[] = [];
  try {
    globalThis.fetch = (async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json(canvas);
    }) as typeof fetch;
    const data = await studyApi.logicCanvas('Atlas');
    expect(calls).toEqual([{ action: 'logic_canvas', course: 'Atlas' }]);
    await apiPost('start', { task: 'logic_canvas_generate', ...canvasGenerationRequest(data, 'token', false) });
    expect(calls[1]).toEqual({
      action: 'start', task: 'logic_canvas_generate', course: 'Atlas', scope_id: 's1',
      source_revision: 'r1', route_token: 'token', force: false, operation_id: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
  } finally {
    globalThis.fetch = fetch;
  }
});
