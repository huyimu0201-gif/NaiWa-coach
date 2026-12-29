export interface IndexPreview {
  preview_token: string;
  provider: string;
  model: string;
  destination: string;
  fields: string[];
  page_count: number;
  question_count: number;
  samples: string[];
  force_recompute: boolean;
  protocol: string;
}

export function indexSubmission(course: string, force: boolean, preview?: IndexPreview) {
  if (!course || !preview || preview.force_recompute !== force ||
      ![preview.preview_token, preview.provider, preview.destination, preview.protocol].every(
        field => typeof field === 'string' && field.trim()) ||
      typeof preview.model !== 'string' || !Array.isArray(preview.fields) || !preview.fields.length ||
      !preview.fields.every(field => typeof field === 'string' && field.trim()) ||
      !Array.isArray(preview.samples) || !preview.samples.every(sample => typeof sample === 'string') ||
      ![preview.page_count, preview.question_count].every(count => Number.isSafeInteger(count) && count >= 0)) return null;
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
