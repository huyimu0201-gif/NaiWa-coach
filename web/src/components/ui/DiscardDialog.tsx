import { useId } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence } from 'motion/react';
import { DialogSurface } from './VaulDrawerShell';
import type { Lang } from '@/lib/types';

/** Discard is always an explicit choice. Escape and scrim keep the draft. */
export function DiscardDialog({ open, lang, name, onCancel, onDiscard }: {
  open: boolean;
  lang: Lang;
  name: 'settings' | 'concept';
  onCancel: () => void;
  onDiscard: () => void;
}) {
  const zh = lang === 'zh';
  const id = useId();
  if (typeof document === 'undefined') return null;
  return createPortal(
    <AnimatePresence>
      {open && <DialogSurface overlayId={id} layer="lightbox" onClose={onCancel}
        className="nw-sheet nw-discard" role="alertdialog"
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
      </DialogSurface>}
    </AnimatePresence>,
    document.body,
  );
}
