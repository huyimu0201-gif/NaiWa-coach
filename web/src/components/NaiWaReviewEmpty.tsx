import type { ReactNode } from 'react';
import { EMPTY_ASSETS, MASCOT_ASSETS } from '@/lib/assets';

const artwork = {
  clear: { scene: EMPTY_ASSETS.redcardClear, cutout: MASCOT_ASSETS.cheer },
  thinking: { cutout: MASCOT_ASSETS.thinking },
  desk: { scene: EMPTY_ASSETS.desk, cutout: MASCOT_ASSETS.focus },
};

export function NaiWaReviewEmpty({ title, detail, pose, children }: {
  title: string;
  detail: string;
  pose: keyof typeof artwork;
  children?: ReactNode;
}) {
  const selected = artwork[pose];
  return (
    <div className="study-review-empty" data-pose={pose}>
      <div className="study-review-empty-copy">
        <div role="status">
          <h3>{title}</h3>
          <p>{detail}</p>
        </div>
        {children}
      </div>
      <div className="study-review-art" aria-hidden="true">
        {'scene' in selected && (
          <img className="study-review-scene" src={selected.scene} alt="" decoding="async" />
        )}
        <img className="study-review-cutout" src={selected.cutout} alt="" decoding="async" />
      </div>
    </div>
  );
}
