import { useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useDialogFocus } from '@/lib/dialogFocus';
import { useOverlayLayer } from '@/lib/overlayStack';
import type { Lang } from '@/lib/types';

/** Discard is always an explicit choice. Escape and scrim keep the draft. */
export function DiscardDialog({ lang, name, onCancel, onDiscard }: {
  lang: Lang;
  name: 'settings' | 'concept';
  onCancel: () => void;
  onDiscard: () => void;
}) {
  const zh = lang === 'zh';
  const ref = useRef<HTMLDivElement>(null);
  const { zClass } = useOverlayLayer(useId(), 'lightbox', true, onCancel);
  useDialogFocus(ref, true);
  return createPortal(
    <div className={'nw-shade ' + zClass} onClick={event => {
      if (event.target === event.currentTarget) onCancel();
    }}>
      <div className="nw-sheet nw-discard" role="alertdialog" aria-modal="true" ref={ref}
        data-testid={name + '-discard-confirm'}>
        <h2>{zh ? '放弃还没保存的修改？' : 'Discard unsaved changes?'}</h2>
        <div className="nw-actions">
          <button className="nw-btn" type="button" data-autofocus onClick={onCancel}>
            {zh ? '继续编辑' : 'Keep editing'}
          </button>
          <button className="nw-btn primary" type="button" data-testid={name + '-confirm-discard'} onClick={onDiscard}>
            {zh ? '放弃修改' : 'Discard changes'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
