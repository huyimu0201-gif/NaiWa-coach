import { memo, useEffect, useRef, useState, type PointerEvent } from 'react';
import 'konva/lib/shapes/Line.js';
import type { Line as KonvaLine } from 'konva/lib/shapes/Line.js';
import { Layer, Line, Stage } from 'react-konva/es/ReactKonvaCore.js';
import { Eraser, Highlighter, Pencil, Redo2, Trash2, Undo2 } from 'lucide-react';
import type { Lang } from '@/lib/types';
import { drawingKey, fingerprint, loadDrawing, removeDrawing, saveDrawing } from '@/lib/drawingStore';
import { position } from './geometry';
import { useBoardWidth, usePicture } from './Board';

type Tool = 'pen' | 'mark' | 'erase';
type Stroke = { tool: Tool; color: string; size: number; points: number[] };
type Sketch = { strokes: Array<Stroke | null>; cursor: number };
type Props = { scopeId: string; item: string; version: string; lang: Lang; image?: string };
const blank: Sketch = { strokes: [], cursor: 0 };
const colors = ['#144572', '#ad2b49', '#086455'];
const max = 400;

function strokeAttrs(line: Stroke) {
  return {
    points: line.points, stroke: line.color, strokeWidth: line.size,
    opacity: line.tool === 'mark' ? .38 : 1,
    globalCompositeOperation: line.tool === 'erase' ? 'destination-out' : 'source-over',
  } as const;
}

const StrokePath = memo(function StrokePath({ line }: { line: Stroke }) {
  return <Line {...strokeAttrs(line)} lineCap="round" lineJoin="round"
    perfectDrawEnabled={false} listening={false} />;
});

export default function Scratchpad({ scopeId, item, version, lang, image }: Props) {
  const zh = lang === 'zh';
  const [tool, setTool] = useState<Tool>('pen');
  const [color, setColor] = useState(0);
  const [size, setSize] = useState(1);
  const [failed, setFailed] = useState(false);
  const [sketch, setSketch] = useState<Sketch | null>(null);
  const activeLine = useRef<KonvaLine>(null);
  const key = useRef<string[] | null>(null);
  const pointer = useRef<{ id: number; stroke: Stroke } | null>(null);
  const board = useBoardWidth();
  const host = useRef<HTMLElement>(null);
  const [trace, setTrace] = useState(false);
  const picture = usePicture(trace ? image : undefined);
  const aspect = picture.image ? picture.image.naturalHeight / picture.image.naturalWidth : .56;
  const ratio = Math.min(1.2, Math.max(.56, aspect));
  const width = board.width;
  const height = Math.round(width * ratio);

  useEffect(() => {
    let active = true;
    key.current = null;
    setSketch(null);
    activeLine.current?.points([]);
    pointer.current = null;
    setFailed(false);
    void fingerprint(version).then(async hash => {
      const id = drawingKey(scopeId, item + (trace ? ':trace' : ':paper'), hash);
      const saved = await loadDrawing<Sketch>(id);
      if (active) {
        key.current = id;
        setSketch(saved ?? blank);
      }
    }).catch(() => {
      if (active) { setFailed(true); setSketch(blank); }
    });
    return () => { active = false; };
  }, [scopeId, item, version, trace]);

  const ready = !!width && !!sketch;
  useEffect(() => {
    if (!ready) return;
    const frame = requestAnimationFrame(() => {
      host.current?.querySelector('.nw-canvas')?.scrollIntoView({ block: 'center', inline: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [ready]);

  const { cursor, strokes } = sketch ?? blank;
  function commit(next: Sketch) {
    setSketch(next);
    if (key.current) void (next.strokes.length ? saveDrawing(key.current, next) : removeDrawing(key.current))
      .catch(() => setFailed(true));
  }

  function push(line: Stroke | null) {
    if (!sketch || cursor >= max) return;
    commit({ strokes: [...strokes.slice(0, cursor), line], cursor: cursor + 1 });
  }

  function go(direction: number) {
    if (pointer.current || cursor + direction < 0 || cursor + direction > strokes.length) return;
    commit({ strokes, cursor: cursor + direction });
  }

  function draw(e: PointerEvent<HTMLDivElement>) {
    const session = pointer.current;
    if (!session || e.pointerId !== session.id) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const points = session.stroke.points;
    const batch = e.nativeEvent.getCoalescedEvents?.() ?? [];
    for (const sample of batch.length ? batch : [e]) {
      const p = position(sample, rect);
      const x = Math.round(1000 * p.x), y = Math.round(1000 * ratio * p.y);
      if (points.length > 2 && Math.hypot(x - points.at(-2)!, y - points.at(-1)!) < 1.5) continue;
      points.push(x, y);
    }
    if (e.type === 'pointerup' || points.length >= 8192) {
      pointer.current = null;
      activeLine.current?.points([]);
      push(session.stroke);
    } else {
      // Konva batches the active path into the next draw. Leave the React
      // history and its point arrays untouched until the stroke is complete.
      activeLine.current?.points(points);
    }
  }

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (!sketch || pointer.current || cursor >= max || !e.isPrimary || (e.button !== 0 && e.button !== 5)) return;
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    const pen = e.button === 5 ? 'erase' : tool;
    pointer.current = {
      id: e.pointerId,
      stroke: { points: [], tool: pen, color: pen === 'mark' ? '#ffb21e' : colors[color],
        size: (pen === 'pen' ? 3.5 : pen === 'mark' ? 24 : 34) * size },
    };
    activeLine.current?.setAttrs(strokeAttrs(pointer.current.stroke));
    draw(e);
  }

  const visible = strokes.slice(0, cursor);
  const from = visible.lastIndexOf(null) + 1;
  return (
    <section ref={host} data-keep-desktop className="nw-board nw-scratch" data-testid="scratchpad" data-shortcuts="off"
      aria-label={zh ? '演草纸' : 'Scratchpad'}
      onKeyDown={e => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.nativeEvent.isComposing) return;
        const k = e.key.toLowerCase();
        if (k === 'z' || k === 'y') {
          e.preventDefault();
          go(k === 'y' || e.shiftKey ? 1 : -1);
        }
      }}>
      <div className="nw-board-tools">
        {(['pen', 'mark', 'erase'] as const).map((t, i) => {
          const Icon = [Pencil, Highlighter, Eraser][i];
          const text = (zh ? ['笔', '荧光笔', '橡皮'] : ['Pen', 'Highlight', 'Eraser'])[i];
          return <button type="button" aria-pressed={tool === t} key={t} data-testid={'scratch-' + t}
            onClick={() => setTool(t)}><Icon size={16} />{text}</button>;
        })}
        <select aria-label={zh ? '线宽' : 'Line thickness'} value={size} onChange={e => setSize(Number(e.target.value))}>
          <option value={.6}>{zh ? '细' : 'Thin'}</option>
          <option value={1}>{zh ? '中' : 'Medium'}</option>
          <option value={1.8}>{zh ? '粗' : 'Thick'}</option>
        </select>
        {colors.map((ink, i) => <button type="button" className="nw-ink" key={ink}
          aria-label={(zh ? ['蓝墨', '红墨', '绿墨'] : ['Blue', 'Red', 'Green'])[i]} aria-pressed={color === i && tool === 'pen'}
          onClick={() => { setColor(i); setTool('pen'); }}><span data-ink={i} /></button>)}
        {image && <button type="button" aria-pressed={trace} onClick={() => setTrace(!trace)}>
          {zh ? '在题图上写' : 'Annotate diagram'}
        </button>}
      </div>
      <div className="nw-frame nw-paper" ref={board.ref} data-trace={trace}>
        {trace && picture.image && <img src={image} alt="" />}
        <div role="group" aria-label={zh ? '手写区域' : 'Drawing area'} className="nw-canvas" data-editing="true"
          tabIndex={0} data-testid="ink-surface" data-strokes={cursor - from}
          onPointerDown={begin} onPointerMove={draw} onPointerUp={draw}
          onLostPointerCapture={e => {
            if (pointer.current?.id !== e.pointerId) return;
            pointer.current = null;
            activeLine.current?.points([]);
          }}>
          {ready && <Stage width={width} height={height} scaleX={width / 1000} scaleY={width / 1000} listening={false}>
            <Layer listening={false}>
              {visible.slice(from).map((line, i) => line && <StrokePath key={i} line={line} />)}
              <Line ref={activeLine} lineCap="round" lineJoin="round" perfectDrawEnabled={false} listening={false} />
            </Layer>
          </Stage>}
        </div>
      </div>
      <div className="nw-board-row">
        <div className="nw-board-tools">
          <button type="button" data-testid="scratch-undo" disabled={!cursor} onClick={() => go(-1)} aria-keyshortcuts="Control+z">
            <Undo2 size={16} />{zh ? '撤销' : 'Undo'}
          </button>
          <button type="button" data-testid="scratch-redo" disabled={cursor >= strokes.length} onClick={() => go(1)} aria-keyshortcuts="Control+y">
            <Redo2 size={16} />{zh ? '重做' : 'Redo'}
          </button>
          <button type="button" data-testid="scratch-clear" disabled={from === cursor && cursor < max}
            onClick={() => cursor === max ? commit(blank) : push(null)}>
            <Trash2 size={16} />{zh ? '清空' : 'Clear'}
          </button>
        </div>
        <small>{zh ? '仅存本机 · 不参与判分' : 'Local only · not graded'}</small>
      </div>
      {failed && <small role="status">{zh ? '无法存储草稿，关闭后可能丢失。' : 'Storage unavailable. Your work may be lost after closing.'}</small>}
      {picture.failed && <small role="status">{zh ? '暂时无法读取题图。' : 'Diagram unavailable.'}</small>}
      {cursor >= max && <small role="status">{zh ? '已达 400 笔。清空将一并删除撤销记录。' : '400 strokes reached. Clearing will also reset history.'}</small>}
    </section>
  );
}
