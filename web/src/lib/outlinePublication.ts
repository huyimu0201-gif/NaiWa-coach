export interface IndexPreview {
  preview_token: string;
  provider: string;
  model: string;
  destination: string;
  fields: string[];
  scope: 'full' | 'incremental' | 'empty';
  file_count: number;
  page_count: number;
  question_count: number;
  skeleton_count: number;
  skeleton: [string, string][];
  samples: string[];
  force_recompute: boolean;
  protocol: string;
}

// A lesson can commit a new course revision while its opening state loads.
// Use the same key to gate both fetching a preview and using a prior receipt.
export function indexPreviewKey(course: string, force: boolean, revision: number, attempt: number,
  open: boolean, writing: boolean) {
  return open && !writing && course ? JSON.stringify([course, force, revision, attempt]) : '';
}

export function indexSubmission(course: string, force: boolean, preview?: IndexPreview) {
  if (!course || !preview || preview.force_recompute !== force ||
      (preview.scope !== 'full' && preview.scope !== 'incremental') ||
      (force && preview.scope !== 'full') ||
      !Array.isArray(preview.skeleton) || preview.skeleton_count !== preview.skeleton.length ||
      (preview.scope === 'full' && preview.skeleton_count !== 0) ||
      !preview.skeleton.every(row => Array.isArray(row) && row.length === 2 &&
        row.every(label => typeof label === 'string')) ||
      ![preview.preview_token, preview.provider, preview.destination, preview.protocol].every(
        field => typeof field === 'string' && field.trim()) ||
      typeof preview.model !== 'string' || !Array.isArray(preview.fields) || !preview.fields.length ||
      !preview.fields.every(field => typeof field === 'string' && field.trim()) ||
      !Array.isArray(preview.samples) || !preview.samples.every(sample => typeof sample === 'string') ||
      ![preview.file_count, preview.page_count].every(count => Number.isSafeInteger(count) && count > 0) ||
      !Number.isSafeInteger(preview.question_count) || preview.question_count < 0) return null;
  return { course, index_mode: 'ai', recognize_scans: false, preview_token: preview.preview_token, force_recompute: force };
}

export type OutlineMap = Record<string, number[]>;
export function publishedTopic(previous: number | null, topics: { id: number }[], map: OutlineMap = {}) {
  const ids = new Set(topics.map(topic => topic.id));
  if (previous !== null) {
    if (ids.has(previous)) return previous;
    const mapped = map[previous]?.find(id => ids.has(id));
    if (mapped != null) return mapped;
  }
  return topics[0]?.id ?? null;
}
