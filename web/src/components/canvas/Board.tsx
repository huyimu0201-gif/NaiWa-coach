import { Fragment, useCallback, useEffect, useState } from 'react';
import 'konva/lib/shapes/Image.js';
import 'konva/lib/shapes/Rect.js';
import 'konva/lib/shapes/Text.js';
import { Image as KonvaImage, Layer, Rect, Stage, Text } from 'react-konva/es/ReactKonvaCore.js';
import type { StudyBox } from '@/lib/types';
import { isCovered } from './geometry';
import './canvas.css';

export function useBoardWidth() {
  const [width, setWidth] = useState(0);
  const ref = useCallback((host: HTMLDivElement | null) => {
    if (!host) return;
    const fit = () => setWidth(Math.floor(host.clientWidth));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

export function usePicture(src: string | Blob | undefined) {
  const [result, setResult] = useState<{ src?: string | Blob; image?: HTMLImageElement; failed?: boolean }>({});
  useEffect(() => {
    if (!src) return;
    const image = new Image();
    const url = typeof src === 'string' ? src : URL.createObjectURL(src);
    image.onload = () => {
      const pixels = image.naturalWidth * image.naturalHeight;
      setResult(pixels && pixels <= 24_000_000 && Math.max(image.naturalWidth, image.naturalHeight) <= 8192
        ? { src, image } : { src, failed: true });
    };
    image.onerror = () => setResult({ src, failed: true });
    image.src = url;
    return () => {
      image.onload = image.onerror = null;
      if (typeof src !== 'string') URL.revokeObjectURL(url);
    };
  }, [src]);
  return result.src === src ? result : {};
}

// The picture and every occluder are painted together in one Konva layer.
// The uncovered original never appears as a standalone DOM image.
export function Board({ image, width, height, masks, mode, target, revealed = false, editing = false, draft }: {
  image: HTMLImageElement; width: number; height: number; masks: StudyBox[];
  mode: 'all' | 'one' | 'excerpt'; target: number; revealed?: boolean; editing?: boolean; draft?: StudyBox | null;
}) {
  const coords = (box: StudyBox) => {
    const x = Math.floor(box.x * width), y = Math.floor(box.y * height);
    return { x, y, width: Math.ceil((box.x + box.w) * width) - x, height: Math.ceil((box.y + box.h) * height) - y };
  };
  if (!width || !height) return null;
  return (
    <Stage width={width} height={height} listening={false}>
      <Layer listening={false}>
        <KonvaImage image={image} width={width} height={height} />
        {masks.map((box, i) => {
          const selected = i === target;
          const hidden = !editing && isCovered(mode, i, target, revealed);
          if (!editing && !selected && !hidden) return null;
          const rect = coords(box);
          const ink = selected ? '#075a89' : '#485668';
          return (
            <Rect key={i} {...rect}
              fill={hidden ? ink : editing ? (selected ? '#2996e339' : '#53637635') : 'transparent'}
              stroke={hidden ? ink : selected && revealed ? '#01805b' : ink}
              strokeWidth={selected ? 3 : 1.5} dash={editing && !selected ? [6, 3] : undefined}
            />
          );
        })}
        {masks.map((box, i) => {
          const rect = coords(box);
          const size = Math.min(22, Math.floor(Math.min(rect.height, rect.width) * .66));
          const label = editing ? String(i + 1) : i === target && !revealed ? '?' : '';
          if (size < 8 || !label) return null;
          if (editing) {
            // A small corner label leaves the formula itself readable.
            const badge = Math.min(22, size + 6);
            const pos = { x: Math.max(0, rect.x - 3), y: Math.max(0, rect.y - badge / 2),
              width: badge, height: badge };
            return <Fragment key={i}>
              <Rect {...pos} cornerRadius={4} fill={i === target ? '#075a89' : '#485668'} />
              <Text {...pos} text={label} fontSize={Math.min(13, size)} fontStyle="bold"
                fontFamily="system-ui" fill="#fff" align="center" verticalAlign="middle" />
            </Fragment>;
          }
          return <Text key={i} {...rect} text={label} fontSize={size} fontStyle="bold"
            fontFamily="system-ui" fill="#fff" align="center" verticalAlign="middle" />;
        })}
        {draft && <Rect {...coords(draft)} fill="#19876535" stroke="#03694f" dash={[6, 4]} strokeWidth={2} />}
      </Layer>
    </Stage>
  );
}
