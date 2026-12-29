import { useId, useLayoutEffect, useRef, type RefObject } from 'react';

const sequence: HTMLElement[] = [];
let overflow = '';
const tabbable = [
  'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea',
  '[contenteditable=true]', '[tabindex]', 'summary',
].join(',');

/** Keep nested citations keyboard-accessible and return to their exact trigger. */
export function useDialogFocus(ref: RefObject<HTMLElement | null>, open: boolean) {
  const titleId = useId();
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !open) return;
    // StrictMode replays layout effects after the first autofocus. Preserve
    // the outside trigger while focus already belongs to this same dialog.
    if (document.activeElement instanceof HTMLElement && !node.contains(document.activeElement)) {
      opener.current = document.activeElement;
    }
    const trigger = opener.current;
    // Menu items may unmount before a lazy panel renders. Its persistent
    // opener is the right place to return keyboard users in that case.
    const returnTo = trigger?.closest('[data-menu]')?.querySelector<HTMLElement>(':scope > button[aria-expanded]');
    if (sequence.length === 0) {
      overflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    sequence.push(node);
    node.tabIndex = -1;
    const title = node.querySelector('h1,h2,h3');
    if (title && !node.hasAttribute('aria-label') && !node.hasAttribute('aria-labelledby')) {
      title.id ||= 'nw-dialog-title-' + titleId;
      node.setAttribute('aria-labelledby', title.id);
    }
    const targets = () => Array.from(node.querySelectorAll<HTMLElement>(tabbable)).filter(
      el => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert],[aria-hidden=true]') &&
        el.getClientRects().length && getComputedStyle(el).visibility === 'visible',
    );
    const first = node.querySelector<HTMLElement>('[data-autofocus]') ?? targets()[0] ?? node;
    if (!node.contains(document.activeElement)) first.focus({ preventScroll: true });
    function wrap(event: KeyboardEvent) {
      if (event.key !== 'Tab' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || sequence.at(-1) !== node) return;
      const list = targets();
      const i = list.indexOf(document.activeElement as HTMLElement);
      if (i === -1 || (event.shiftKey ? i === 0 : i === list.length - 1)) {
        event.preventDefault();
        (event.shiftKey ? list.at(-1) ?? node : list[0] ?? node)?.focus();
      }
    }
    document.addEventListener('keydown', wrap);
    return () => {
      document.removeEventListener('keydown', wrap);
      const index = sequence.indexOf(node);
      if (index >= 0) sequence.splice(index, 1);
      if (!sequence.length) document.body.style.overflow = overflow;
      if (index >= 0) {
        queueMicrotask(() => {
          const parent = sequence.at(-1);
          if (sequence.length > index) return; // A new modal took focus.
          const target = [trigger, returnTo].find(el => el && el !== document.body && !node.contains(el) &&
            el.isConnected && !el.matches(':disabled') && (!parent || parent.contains(el)) && el.getClientRects().length);
          if (target) target.focus({ preventScroll: true });
          else if (!parent?.contains(document.activeElement)) parent?.focus({ preventScroll: true });
        });
      }
    };
  }, [titleId, ref, open]);
}
