import { useMemo } from 'react';
import { Background, Controls, Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { Star } from 'lucide-react';
import { warmOverlay } from '@/lib/overlayModules';
import type { GraphNodeData, GraphResponse } from '@/lib/types';
import { labels } from '@/lib/graphTrace';

type FlowNode = Node<{ item: GraphNodeData; zh: boolean }, 'concept'>;
type Open = (id: number) => void;

function ConceptNode({ data }: NodeProps<FlowNode>) {
  const { item, zh } = data;
  return <div data-testid={'graph-node-' + item.id} className="nw-flow-node" data-status={item.status} title={item.title}>
    <Handle type="target" position={Position.Top} />
    <div>
      <span className="nw-state" data-state={item.status}>{labels[item.status]?.[zh ? 0 : 1]}</span>
      {item.fsrs_due_count > 0 && <span>{zh ? '到期 ' : 'Due '}{item.fsrs_due_count}</span>}
      <span><Star fill={item.evergreen ? 'currentColor' : 'none'} /> {item.stars}</span>
    </div>
    <strong>{item.title}</strong>
    <div><small>{item.chapter}</small>
      <span>{item.tutor_completed ? (zh ? '精讲通过' : 'Lesson done') : (zh ? '掌握 ' : 'Mastery ') + item.mastery_level + '/5'}</span>
    </div>
    <Handle type="source" position={Position.Bottom} />
  </div>;
}
const nodeTypes = { concept: ConceptNode };

// Compute levels once. Iterate by cursor rather than shifting an array on every node.
function layout(graph: GraphResponse, zh: boolean) {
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
  const order = graph.nodes.filter(node => !incoming.get(node.id)).map(node => node.id);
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
  const nodes: FlowNode[] = [];
  let top = 0;
  for (const [, items] of [...levels.entries()].sort(([a], [b]) => a - b)) {
    const columns = graph.edges.length ? items.length : Math.min(items.length, Math.max(2, Math.ceil(Math.sqrt(items.length))));
    items.forEach((item, i) => {
      nodes.push({
        id: String(item.id), type: 'concept', data: { item, zh }, ariaLabel: item.title,
        position: { x: ((i % columns) - (columns - 1) / 2) * 276, y: top + Math.floor(i / columns) * 160 },
      });
    });
    top += Math.ceil(items.length / columns) * 174;
  }
  const edges: Edge[] = graph.edges.map(e => ({
    id: 'e-' + e.source + '-' + e.target, source: String(e.source), target: String(e.target), animated: false, className: 'cc-flow-edge',
  }));
  return { nodes, edges };
}

export default function PrerequisiteMap({ graph, zh, open }: { graph: GraphResponse; zh: boolean; open: Open }) {
  const { nodes, edges } = useMemo(() => layout(graph, zh), [graph, zh]);
  return <div data-testid="graph-dag-canvas" className="nw-sheet nw-graph-map" onKeyDown={e => {
      if (!(e.target instanceof Element) || !['Enter', ' '].includes(e.key)) return;
      const node = e.target.closest<HTMLElement>('.react-flow__node');
      if (node?.dataset.id) { e.preventDefault(); open(+node.dataset.id); }
    }}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView minZoom={.08} maxZoom={2.5}
        fitViewOptions={{ padding: .22, maxZoom: 1.24 }} onNodeClick={(_, n) => open(Number(n.id))}
        nodesDraggable={false} nodesConnectable={false} deleteKeyCode={null} edgesFocusable={false}
        onNodeMouseEnter={() => warmOverlay('nodeDigest')} onlyRenderVisibleElements={nodes.length > 80}
        proOptions={{ hideAttribution: true }}>
        <Background gap={24} size={1} color="var(--line)" />
        <Controls showInteractive={false} fitViewOptions={{ padding: .22, maxZoom: 1.24 }} />
      </ReactFlow>
    </div>;
}
