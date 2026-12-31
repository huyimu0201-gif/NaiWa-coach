import { useCallback, useRef, useState } from 'react';
import { SPLIT_MIN_WIDTH } from './streamStability';

// Pick a host when the reader opens. Moving a live reader into a portal on
// resize would unmount its page, selection, and unsaved card editor.
// An open sidebar stacks via CSS below the split breakpoint.
export function useSourceLayout() {
  const [sourceMode, setMode] = useState<'sidebar' | 'drawer' | null>(null);
  const sourceHost = useRef<HTMLDivElement>(null);
  const closeSource = useCallback(() => setMode(null), []);
  const showSource = (focusMode = false) => {
    if (sourceHost.current) {
      sourceHost.current.scrollIntoView({ block: 'nearest' });
      return;
    }
    setMode(focusMode || window.innerWidth < SPLIT_MIN_WIDTH ? 'drawer' : 'sidebar');
  };

  return { sourceMode, sourceHost, showSource, closeSource };
}
