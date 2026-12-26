import { useLayoutEffect } from 'react';
import { getMediaUrl } from '@/lib/api';
import type { CardAnchor, Lang } from '@/lib/types';
import { rasterSize } from './geometry';
import { Board, useBoardWidth, usePicture } from './Board';

export default function OcclusionReview({ course, scopeId, anchor, revealed, onReady, lang }: {
  course: string; scopeId: string; anchor: CardAnchor; revealed: boolean; onReady: (version: string) => void; lang: Lang;
}) {
  const { ref, width } = useBoardWidth();
  const src = getMediaUrl(course, anchor.media_id!) + '?' + new URLSearchParams({ scope: scopeId, version: anchor.digest });
  const { image, failed } = usePicture(src);
  const zh = lang === 'zh';
  const size = image && rasterSize(width, image);
  useLayoutEffect(() => {
    if (image && width) onReady(anchor.version);
  }, [image, width, anchor.version, onReady]);
  return (
    <figure data-keep-desktop className="nw-board nw-figure" data-testid="occlusion-review" data-revealed={revealed}
      data-target={anchor.target} data-mode={anchor.mode}>
      <div className="nw-frame" ref={ref} style={size ? { maxWidth: Math.min(850, size.cap + 2) } : undefined}>
        {image && size && <Board image={image} width={size.width} height={size.height}
          masks={anchor.masks} mode={anchor.mode} target={anchor.target} revealed={revealed} />}
      </div>
      <figcaption>
        {failed ? (zh ? '原图暂不可用，请检查连接后刷新。' : 'Image unavailable. Check your connection and reload.')
          : !image ? (zh ? '正在打开题图…' : 'Opening diagram…')
          : revealed ? (zh ? '对照绿框内的内容。' : 'Check the green outline.')
          : (zh ? '回忆蓝色问号处的内容。' : 'Recall what is under the blue question mark.')}
        {' · '}{anchor.mode === 'all' ? (zh ? '全遮猜一' : 'Hide all') : (zh ? '遮一猜一' : 'Hide one')}
      </figcaption>
    </figure>
  );
}
