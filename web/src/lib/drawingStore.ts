// Local drawings have a different lifetime from pending scores. A storage
// failure here must never upgrade, clear or block the offline review database.
const database = 'naiwa-drawings';
const store = 'drafts';

export function drawingKey(scope: string, item: string, version: string) {
  if (!scope || !item || !version) throw new Error('Missing drawing identity');
  return [scope, item, version];
}

export async function fingerprint(input: Blob | string) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : await input.arrayBuffer();
  const bytes = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

// Open/close per operation, in request order. Resolve only on transaction
// commit, including deletes, so failed writes never claim to be saved.
function access<T>(mode: IDBTransactionMode, work: (drafts: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open(database, 1);
    open.onupgradeneeded = () => { open.result.createObjectStore(store); };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction(store, mode);
        const request = work(tx.objectStore(store));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export const loadDrawing = <T>(key: string[]) =>
  access<T | undefined>('readonly', db => db.get(key));
export const saveDrawing = (key: string[], value: unknown) =>
  access('readwrite', db => db.put(value, key));
export const removeDrawing = (key: string[]) =>
  access('readwrite', db => db.delete(key));

export const forgetDrawings = (scope?: string) =>
  access('readwrite', db => scope ? db.delete(IDBKeyRange.bound([scope], [scope, []])) : db.clear());
