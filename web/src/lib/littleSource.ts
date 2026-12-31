import type { LittleSource } from './types';

const maxEntries = 256;
const maxChars = 2_000_000;
const texts = new Map<string, string>();
let chars = 0;

function remove(key: string) {
  chars -= texts.get(key)?.length ?? 0;
  texts.delete(key);
}

export const sourceTextRegistry = {
  get(key: string) {
    const text = texts.get(key);
    if (text !== undefined) {
      texts.delete(key);
      texts.set(key, text);
    }
    return text;
  },
  clear() {
    texts.clear();
    chars = 0;
  },
};

export function registerLittleSourceText(
  source: Exclude<LittleSource, 'text'>,
  id: number,
  rawText: string,
) {
  const key = `${source}:${id}`;
  remove(key);
  // A miss falls back to unbound selected text. Never bind to a truncated source.
  if (!rawText || rawText.length > maxChars) return;
  texts.set(key, rawText);
  chars += rawText.length;
  while (texts.size > maxEntries || chars > maxChars) remove(texts.keys().next().value!);
}

