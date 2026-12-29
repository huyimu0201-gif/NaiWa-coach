import type { LensMeta } from './types';

type LensIdentity = Pick<LensMeta, 'id' | 'title' | 'builtin'>;

// Only the separate confirmation control can supply a matching target.
export async function trashLens(lens: LensIdentity, confirmed: LensIdentity | null,
  send: (action: string, payload: { id: string }) => Promise<unknown>) {
  if (!confirmed || confirmed.builtin || lens.builtin || lens.id !== confirmed.id || lens.title !== confirmed.title) return false;
  await send('lens_delete', { id: lens.id });
  return true;
}
