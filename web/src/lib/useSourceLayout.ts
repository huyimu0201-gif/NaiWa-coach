import { useCallback, useEffect, useRef, useState } from 'react';
import { SPLIT_MIN_WIDTH } from './streamStability';

// Pick a host when the reader opens. Moving a live reader into a portal on
// resize would unmount its page, selection, and unsaved card editor.
// Automatically falls back to overlay drawer on narrow screens (< 1120px) so
// we never squeeze 3 cramped columns.
export function useSourceLayout() {
  const [sourceMode, setMode] = useState<'sidebar' | 'drawer' | null>(null);
  const sourceHost = useRef<HTMLDivElement>(null);
  const closeSource = useCallback(() => setMode(null), []);
  const showSource = (focusMode = false) => {
    if (!focusMode && sourceHost.current) {
      sourceHost.current.scrollIntoView({ block: 'nearest' });
      return;
    }
    setMode(focusMode || window.innerWidth < SPLIT_MIN_WIDTH ? 'drawer' : 'sidebar');
  };

  useEffect(() => {
    if (sourceMode !== 'sidebar') return;
    const mq = window.matchMedia(`(min-width: ${SPLIT_MIN_WIDTH}px)`);
    const reflow = () => {
      if (!mq.matches) setMode('drawer');
    };
    mq.addEventListener('change', reflow);
    return () => mq.removeEventListener('change', reflow);
  }, [sourceMode]);

  return { sourceMode, sourceHost, showSource, closeSource };
}
