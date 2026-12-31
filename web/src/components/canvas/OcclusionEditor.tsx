import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useOverlayLayer } from '@/lib/overlayStack';
import { Eye, ImagePlus, Plus, Redo2, Trash2, Undo2, X } from 'lucide-react';
import { apiPost, MAX_UPLOAD_BYTES } from '@/lib/api';
import { drawingKey, fingerprint, loadDrawing, removeDrawing, saveDrawing } from '@/lib/drawingStore';
import type { Lang, StudyBox } from '@/lib/types';
import type { CardSave } from '../SourceReader';
import { Board, useBoardWidth, usePicture } from './Board';
import { previewRegion, RegionPreview } from './RegionPreview';
import { append, intersects, moveBox, position, rasterSize, selection, start, step, type Mask, type Point, type Timeline } from './geometry';

type Mode = 'all' | 'one';
type Source = { page_id: number; page_version: string; region: StudyBox };
type Props = {
  course: string; scopeId: string; lang: Lang; source?: Source; image?: Blob;
  onSaved: (ids: number[], receipt: CardSave) => void; onClose: () => void;
};
type Draft = { front: string; mode: Mode; boxes: Timeline<Mask[]> };
type Gesture = { id: number; start: Point; hit: number; resize: boolean };
const limit = 24;
const acceptable = (file: Blob) => ['image/jpeg', 'image/png'].includes(file.type)
  && file.size > 0 && file.size <= MAX_UPLOAD_BYTES;

export default function OcclusionEditor({ course, scopeId, lang, source, image: seed, onSaved, onClose }: Props) {
  const zh = lang === 'zh';
  const [file, setFile] = useState(seed);
  const [identity, setIdentity] = useState('');
  const [error, setError] = useState('');
  const host = useRef<HTMLElement>(null);
  const { image, failed } = usePicture(file && acceptable(file) ? file : undefined);
  const changed = useRef(false);
  const layerId = useId();
  function requestClose() {
    if (host.current?.querySelector('fieldset:disabled')) return;
    if ((changed.current || (file && !seed)) && !window.confirm(zh
      ? '还有未加入复习的图片或草稿。确认关闭制卡？取消可继续编辑。'
      : 'An image or draft has not been added to review. Close the editor? Cancel to keep editing.')) return;
    onClose();
  }
  useOverlayLayer(layerId, 'popover', true, requestClose);
  useEffect(() => {
    const root = host.current;
    if (!root) return;
    root.focus({ preventScroll: true });
    if (seed) return;
    const paste = (event: ClipboardEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !event.clipboardData || event.defaultPrevented ||
        (target !== document.body && !root.contains(target)) || target.isContentEditable ||
        target.closest('input,textarea,select') || root.querySelector('fieldset:disabled') ||
        root.closest('[inert],[aria-hidden="true"]') || document.querySelector('[aria-modal="true"]')) return;
      const file = Array.from(event.clipboardData.files).find(f => ['image/png', 'image/jpeg'].includes(f.type));
      if (!file) return;
      event.preventDefault();
      setFile(file);
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [seed]);
  const identitySource = JSON.stringify(source ?? null);
  useEffect(() => {
    if (!file) return;
    let active = true;
    setIdentity('');
    if (!acceptable(file)) {
      setError(zh ? '请选择不超过 6 MiB 的 PNG 或 JPEG 图片。' : 'Choose a PNG or JPEG of up to 6 MiB.');
      return;
    }
    setError('');
    void fingerprint(file).then(hash => {
      if (active) setIdentity(hash);
    }).catch(() => {
      if (active) setError(zh ? '无法校验图片。请在本机工作台打开。' : 'Open the local workspace to verify this image.');
    });
    return () => { active = false; };
  }, [file, zh]);

  return (
    <section ref={host} tabIndex={-1} data-keep-desktop className="nw-board nw-editor" data-testid="occlusion-editor" data-shortcuts="off"
      aria-label={zh ? '图像遮挡制卡' : 'Make image occlusion cards'}>
      <header className="nw-board-row">
        <strong>{zh ? '图像遮挡制卡' : 'Image occlusion'}</strong>
        <button type="button" aria-label={zh ? '关闭制卡' : 'Close editor'} onClick={requestClose}><X size={17} /></button>
      </header>
      {!seed && <label className="nw-file">
        <ImagePlus size={19} aria-hidden />{file ? (zh ? '更换图片' : 'Change image') : (zh ? '选择插图或截图' : 'Choose a diagram or screenshot')}
        <input type="file" data-testid="occlusion-file" accept="image/png,image/jpeg" onChange={e => {
          const next = e.target.files?.[0];
          if (next) setFile(next);
          e.target.value = '';
        }} />
        <small>PNG / JPEG · 6 MiB · {zh ? '可粘贴图片' : 'Paste supported'}</small>
      </label>}
      {(failed || error) && <p role="alert">{error || (zh ? '图片过大或无法解码，请尝试较小的截图。' : 'Image too large or unreadable. Try a smaller crop.')}</p>}
      {file && image && identity && !error &&
        <EditLayer key={JSON.stringify([scopeId, identitySource, identity])} course={course} source={source}
          lang={lang} scopeId={scopeId} raster={image} file={file} identity={identity} onClose={requestClose}
          onDirty={() => { changed.current = true; }} onSaved={onSaved} />}
      <small>{zh ? '遮挡和答案只存入本地课程。每个区域独立排期，不做视觉识别。'
        : 'Each region gets its own schedule. Saved locally without visual recognition.'}</small>
    </section>
  );
}

function EditLayer({ course, scopeId, lang, source, file, raster, identity, onSaved, onDirty }: Props & {
  file: Blob; raster: HTMLImageElement; identity: string; onDirty: () => void;
}) {
  const zh = lang === 'zh';
  const [draft, setDraft] = useState<Draft | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(0);
  const [preview, setPreview] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [dragging, setDragging] = useState(false);
  const outline = useRef<SVGRectElement>(null);
  const [error, setError] = useState('');
  const board = useBoardWidth();
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<Gesture | null>(null);
  const live = useRef(true);
  const saving = useRef(false);
  const [key] = useState(() => drawingKey(scopeId, 'masks:' + JSON.stringify(source ?? 'image'), identity));

  useEffect(() => {
    live.current = true;
    let active = true;
    void loadDrawing<Draft>(key).catch(() => {
      if (active) setFailed(true);
    }).then(saved => {
      if (active && saved) onDirty();
      if (active) setDraft(saved || {
        front: zh ? '问号处是什么？' : 'What is under the question mark?', mode: 'all', boxes: start([]),
      });
    });
    return () => { live.current = false; active = false; };
  }, [key]);

  if (!draft) return <small role="status">{zh ? '正在读取草稿…' : 'Loading draft…'}</small>;
  const { boxes, front, mode } = draft;
  const masks = boxes.entries[boxes.index];
  const target = Math.max(0, Math.min(selected, masks.length - 1));
  const { width, height, cap } = rasterSize(board.width, raster);

  function update(patch: Partial<Draft>) {
    if (saving.current) return;
    onDirty();
    const next = { ...draft!, ...patch };
    setDraft(next);
    setError('');
    void saveDrawing(key, next).catch(() => setFailed(true));
  }

  function commit(box: StudyBox, hit = -1) {
    if (box.w * width < 5 || box.h * height < 5 || box.w * raster.naturalWidth < 1 || box.h * raster.naturalHeight < 1) {
      setError(zh ? '请框选稍大一些的区域。' : 'Select a larger region.');
      return;
    }
    if (masks.some((m, i) => i !== hit && intersects(m, box))) {
      setError(zh ? '区域不能重叠，请留出间隙。' : 'Leave a gap between regions.');
      return;
    }
    const next = masks.slice();
    const index = hit < 0 ? masks.length : hit;
    if (index >= limit) {
      setError(zh ? '每组最多 24 个区域。' : 'Up to 24 regions per set.');
      return;
    }
    next[index] = { ...box, label: next[index]?.label ?? '' };
    update({ boxes: append(boxes, next) });
    setSelected(index);
  }

  function addBox() {
    for (let y = .05; y < .86; y += .15) {
      for (let x = .03; x < .81; x += .2) {
        const box = { x, y, w: .16, h: .11 };
        if (!masks.some(m => intersects(m, box))) {
          commit(box);
          surface.current?.focus();
          return;
        }
      }
    }
    setError(zh ? '请在空白处拖出新区域。' : 'Drag in a free area to add a mask.');
  }

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button || drag.current || preview || busy) return;
    e.currentTarget.focus({ preventScroll: true });
    const p = position(e, e.currentTarget.getBoundingClientRect());
    const hit = masks.findIndex(m => p.x >= m.x && p.x <= m.x + m.w && p.y >= m.y && p.y <= m.y + m.h);
    if (hit >= 0) setSelected(hit);
    const m = masks[hit];
    drag.current = { id: e.pointerId, start: p, hit, resize: !!m && (e.shiftKey ||
      ((m.x + m.w - p.x) * width < 10 && (m.y + m.h - p.y) * height < 10)) };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  }

  function endGesture() {
    drag.current = null;
    previewRegion(outline.current, null);
    setDragging(false);
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    const p = position(e, e.currentTarget.getBoundingClientRect());
    const dx = p.x - d.start.x, dy = p.y - d.start.y;
    const box = d.hit < 0 ? selection(d.start, p) : moveBox(masks[d.hit], dx, dy, d.resize);
    if (e.type === 'pointerup') {
      endGesture();
      if (Math.abs(dx) * width + Math.abs(dy) * height >= 3) commit(box, d.hit);
    } else previewRegion(outline.current, box);
  }

  function adjust(e: KeyboardEvent<HTMLDivElement>) {
    if (preview || busy || !masks.length || drag.current) return;
    const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft');
    const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp');
    if (dx || dy) {
      e.preventDefault();
      commit(moveBox(masks[target], dx * .01, dy * .01, e.shiftKey), target);
    }
  }

  async function save() {
    if (saving.current || !masks.length || !front.trim()) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const encoded = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      if (!live.current) return;
      const result = await apiPost<CardSave>('study_cards', {
        course, scope_id: scopeId, ...source, front, mode, masks, lang, mime: file.type, image: encoded,
        ...(source && { include_links: true }),
      });
      await removeDrawing(key).catch(() => {});
      if (live.current) onSaved(result.card_ids, result);
    } catch {
      if (live.current) setError(zh ? '未能保存。请检查课程、原页版本与连接，草稿已保留。' : 'Could not save. Check the course, source and connection. Your draft is still here.');
    } finally {
      saving.current = false;
      if (live.current) setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className="nw-box-field">
      <label className="nw-board-label">
        {zh ? '正面提问' : 'Front prompt'}
        <input type="text" data-testid="occlusion-prompt" value={front} maxLength={1000} onChange={e => update({ front: e.target.value })} />
      </label>
      <div className="nw-board-tools">
        {(['all', 'one'] as const).map(id => <button key={id} type="button" aria-pressed={mode === id}
          data-testid={'occlusion-mode-' + id} onClick={() => { update({ mode: id }); setReveal(false); }}>
          {id === 'all' ? (zh ? '全遮猜一' : 'Hide all, guess one') : (zh ? '遮一猜一' : 'Hide one, guess one')}
        </button>)}
        <button type="button" aria-pressed={preview} disabled={!masks.length} data-testid="occlusion-preview"
          onClick={() => { setPreview(!preview); setReveal(false); }}>
          <Eye size={15} />{preview ? (zh ? '返回编辑' : 'Edit') : (zh ? '预览' : 'Preview')}
        </button>
      </div>
      <div ref={board.ref} className="nw-frame" style={{ maxWidth: cap + 2, alignSelf: 'center' }}>
        <div ref={surface} className="nw-canvas" data-testid="occlusion-board" data-editing={!preview} tabIndex={0}
          role="group" aria-label={zh ? '拖动框选，方向键移动，按住 Shift 调整大小' : 'Drag to select. Arrow keys to move. Shift with arrows to resize.'}
          onKeyDown={adjust} onPointerDown={begin} onPointerMove={move} onPointerUp={move}
          onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) endGesture(); }}>
          <Board image={raster} width={width} height={height} masks={masks} target={target} mode={mode}
            editing={!preview} revealed={reveal} />
          <RegionPreview ref={outline} />
        </div>
      </div>
      {preview ? <div className="nw-board-tools">
        <button type="button" onClick={() => { setSelected((target + 1) % masks.length); setReveal(false); }}>
          {zh ? '下一区域' : 'Next area'} · {target + 1}/{masks.length}
        </button>
        <button type="button" onClick={() => setReveal(!reveal)}>{reveal ? (zh ? '重新遮挡' : 'Hide') : (zh ? '揭晓' : 'Reveal')}</button>
        {reveal && <strong>{masks[target]?.label}</strong>}
      </div> : <>
        <small>{zh ? '拖动框选或添加区域。拖动框体移动，右下角调整大小。也可用方向键移动、Shift + 方向键缩放。'
          : 'Drag to add or move. Resize from the bottom right. Arrows move, Shift + arrows resize.'}</small>
        <div className="nw-board-tools">
          <button type="button" disabled={masks.length >= limit} onClick={addBox}><Plus size={15} />{zh ? '添加区域' : 'Add region'}</button>
          <button type="button" disabled={!boxes.index} data-testid="mask-undo" onClick={() => update({ boxes: step(boxes, -1) })}><Undo2 size={15} />{zh ? '撤销' : 'Undo'}</button>
          <button type="button" disabled={boxes.index === boxes.entries.length - 1} data-testid="mask-redo" onClick={() => update({ boxes: step(boxes, 1) })}><Redo2 size={15} />{zh ? '重做' : 'Redo'}</button>
        </div>
        {masks.length > 0 && <small>{zh ? '填写答案后会核对输入。留空则自行对照图片评分。' : 'Enter answers for exact checking, or leave blank to self-rate from the image.'}</small>}
        {masks.map((m, i) => <div key={i} className="nw-mask-row">
          <button type="button" aria-pressed={target === i} aria-label={(zh ? '选择区域 ' : 'Select area ') + (i + 1)}
            onClick={() => { setSelected(i); surface.current?.focus(); }}>{i + 1}</button>
          <input type="text" data-testid={'mask-label-' + i} aria-label={(zh ? '区域答案 ' : 'Area answer ') + (i + 1)}
            placeholder={zh ? '答案（选填）' : 'Answer (optional)'} value={m.label} maxLength={300}
            onFocus={() => setSelected(i)}
            onChange={e => {
              const entries = boxes.entries.slice(0, boxes.index + 1);
              entries[boxes.index] = masks.map((box, n) => n === i ? { ...box, label: e.target.value } : box);
              update({ boxes: { ...boxes, entries } });
            }} />
          <button type="button" aria-label={(zh ? '删除区域 ' : 'Remove area ') + (i + 1)}
            onClick={() => update({ boxes: append(boxes, masks.filter((_, n) => n !== i)) })}><Trash2 size={15} /></button>
        </div>)}
      </>}
      {error && <p role="alert">{error}</p>}
      {failed && <small role="status">{zh ? '本机空间不足或存储不可用，关闭后草稿可能丢失。' : 'Draft storage unavailable. Save before closing.'}</small>}
      <button type="button" className="nw-board-primary" data-testid="occlusion-save"
        disabled={!front.trim() || !masks.length || dragging || busy} onClick={() => void save()}>
        {busy ? (zh ? '正在保存…' : 'Saving…') : zh ? '加入复习 · ' + masks.length + ' 张' : 'Add to review · ' + masks.length}
      </button>
    </fieldset>
  );
}
