import type { Ref } from 'react';
import type { StudyBox } from '@/lib/types';

// The pointer owns this temporary outline. Commit to the transcript or the
// canvas only on release, so dragging never repaints a scan or its masks.
export function RegionPreview({ ref }: { ref: Ref<SVGRectElement> }) {
  return (
    <svg aria-hidden className="absolute inset-0 size-full pointer-events-none" viewBox="0 0 1 1" preserveAspectRatio="none">
      <rect ref={ref} width="1" height="1" transform="scale(0)" fill="#19876535"
        stroke="#00685d" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function previewRegion(rect: SVGRectElement | null, box: StudyBox | null) {
  rect?.setAttribute('transform', box ? `translate(${box.x} ${box.y}) scale(${box.w} ${box.h})` : 'scale(0)');
}
