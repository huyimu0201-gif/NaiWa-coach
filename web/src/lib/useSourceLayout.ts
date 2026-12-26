import { useCallback, useEffect, useRef, useState } from 'react';

// Pick a host when the reader opens. Moving a live reader into a portal on
// resize would unmount its page, selection, and unsaved card editor.
export function useSourceLayout() {
  const [sourceMode, setMode] = useState<'sidebar' | 'drawer' | null>(null);
  const sourceHost = useRef<HTMLDivElement>(null);
  const closeSource = useCallback(() => setMode(null), []);
  const showSource = (focusMode = false) => {
    if (!focusMode && sourceHost.current) {
      sourceHost.current.scrollIntoView({ block: 'nearest' });
      return;
    }
    setMode(focusMode || window.innerWidth < 1024 ? 'drawer' : 'sidebar');
  };

  useEffect(() => {
    if (sourceMode !== 'sidebar') return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const reflow = () => {
      if (!mq.matches) sourceHost.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    };
    mq.addEventListener('change', reflow);
    return () => mq.removeEventListener('change', reflow);
  }, [sourceMode]);

  return { sourceMode, sourceHost, showSource, closeSource };
}
