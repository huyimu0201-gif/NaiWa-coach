import type { DoctorRole, Lang, SettingsConfig } from '@/lib/types';

export const CLI_NAMES = ['codex', 'claude', 'agy', 'doubao', 'gemini', 'qwen', 'opencode', 'aider', 'kimi'] as const;
export const PROVIDERS = [
  { id: 'offline', zh: '关闭模型', en: 'Off' },
  { id: 'local', zh: '本机 Ollama', en: 'Local Ollama' },
  { id: 'openai', zh: 'OpenAI 兼容 API', en: 'OpenAI-compatible API' },
  { id: 'anthropic', zh: 'Anthropic 兼容 API', en: 'Anthropic-compatible API' },
  { id: 'codex', zh: 'Codex CLI', en: 'Codex CLI' },
  { id: 'claude', zh: 'Claude Code CLI', en: 'Claude Code CLI' },
  { id: 'agy', zh: 'Antigravity CLI', en: 'Antigravity CLI' },
  { id: 'doubao', zh: '豆包 CLI', en: 'Doubao CLI' },
  { id: 'gemini', zh: 'Gemini CLI', en: 'Gemini CLI' },
  { id: 'qwen', zh: 'Qwen Code', en: 'Qwen Code' },
  { id: 'opencode', zh: 'OpenCode', en: 'OpenCode' },
  { id: 'aider', zh: 'Aider', en: 'Aider' },
  { id: 'kimi', zh: 'Kimi CLI', en: 'Kimi CLI' },
  { id: 'cli', zh: '自定义 CLI', en: 'Custom CLI' },
] as const;

export type ModelRole = 'core' | 'light' | DoctorRole;
export type EmbeddingRoute = NonNullable<SettingsConfig['embedding_provider']>;
export type IndexMode = 'auto' | 'directory' | 'ai';
export type ImportTask = 'ingest' | 'sync' | 'index' | 'paper_split';

export function modelProvider(settings: SettingsConfig, role: ModelRole) {
  return role === 'core' || role === 'light' ? settings[role] : settings[`${role}_provider`] || settings.core;
}

export const overrideRoles: DoctorRole[] = ['index', 'reasoning', 'vision', 'auxiliary'];

export function roleIsCustom(settings: SettingsConfig, role: DoctorRole) {
  return Boolean(settings[`${role}_provider`] || settings[`${role}_model`] || settings[`${role}_effort`]);
}

export function clearRoleOverrides(roles = overrideRoles): Partial<SettingsConfig> {
  return Object.fromEntries(roles.flatMap(role => ['provider', 'model', 'effort'].map(field => [role + '_' + field, ''])));
}

export function hasModel(settings: SettingsConfig | null | undefined, role: ModelRole) {
  if (!settings || (role === 'vision' && !settings.vision)) return false;
  const provider = modelProvider(settings, role);
  return !!provider && provider !== 'offline';
}

export function providerName(provider: string, lang: Lang) {
  return PROVIDERS.find(p => p.id === provider)?.[lang] ?? provider;
}

export function isEmbedding(id: string) {
  return /embed|rerank|(?:^|\/)(?:bge-|all-minilm|e5-|multilingual-e5|gte-)/i.test(id);
}

export const sameEndpoint = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

export function validEndpoint(value: string, local = false) {
  if (/[^\x21-\x7e]|[\\?#@]/.test(value) || !/^https?:\/\//i.test(value)) return false;
  try {
    if (/^https?:\/\/\//i.test(value)) return false;
    const parsed = new URL(value);
    if (parsed.port === '0') return false;
    // Check the typed host too. The URL parser normalises abbreviated IPv4 literals.
    const loopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)/i.test(value);
    return loopback || (!local && parsed.protocol === 'https:');
  } catch {
    return false;
  }
}

/** Accept a host, proxy prefix, version root or pasted full API method. */
export function customEndpoint(input: string, provider: 'openai' | 'anthropic') {
  const value = input.trim();
  if (!validEndpoint(value)) return '';
  const target = new URL(value);
  const suffix = provider === 'anthropic' ? /\/(?:messages|models)$/ : /\/(?:chat\/completions|models)$/;
  const path = target.pathname.replace(/\/+$/, '').replace(suffix, '').replace(/\/+$/, '')
    .replace(/(?:\/v1){2,}$/, '/v1');
  return target.origin + path + (/\/v\d+(?:beta\d*)?$/.test(path) ? '' : '/v1');
}

/** Only writables that actually changed. Avoid copying effective environment overrides into config.toml. */
export function changedSettings(current: SettingsConfig, draft: SettingsConfig) {
  const fields = [
    'core', 'light', 'core_model', 'light_model', 'core_effort', 'light_effort',
    'index_provider', 'index_model', 'index_effort',
    'reasoning_provider', 'reasoning_model', 'reasoning_effort',
    'vision_provider', 'vision_model', 'vision_effort',
    'auxiliary_provider', 'auxiliary_model', 'auxiliary_effort',
    ...CLI_NAMES.map(name => `${name}_path` as const),
    'openai_name', 'custom_openai', 'anthropic_url', 'anthropic_name',
    'local_url', 'base_url', 'timeout', 'context_limit', 'vision',
    'embedding_provider', 'embedding_model', 'cache_enabled',
  ] as const satisfies readonly (keyof SettingsConfig)[];
  return Object.fromEntries(
    fields.filter(k => draft[k] !== current[k] && draft[k] !== undefined).map(k => [k, draft[k]]),
  );
}

// Changing providers must never silently transfer a model ID from one route to another.
export function changeEmbedding(settings: SettingsConfig, route: EmbeddingRoute): SettingsConfig {
  return { ...settings, embedding_provider: route, embedding_model: '' };
}

export function offersAIIndex(task: ImportTask, newCourse = false) {
  return task === 'index' || (task === 'ingest' && newCourse);
}

/**
 * The backend treats a missing flag as consent for public scans in AI mode.
 * Marked paper directories can implicitly run paper_split, so keep them
 * local until the user opts in on the dedicated Papers tab. A sync may
 * include marked papers and has a separate, explicit consent label.
 */
export function indexOptions(
  task: ImportTask, mode: IndexMode, recognize: boolean,
  { markedDirectory = false, newCourse = false }: { markedDirectory?: boolean; newCourse?: boolean } = {},
) {
  // Existing courses require a separate, preview-bound index job for AI.
  const index_mode = task === 'paper_split' || (mode === 'ai' && !offersAIIndex(task, newCourse)) ? 'auto' : mode;
  const recognize_scans = recognize && !(task === 'ingest' && markedDirectory);
  return { index_mode, recognize_scans, offline: index_mode !== 'ai' && !recognize_scans };
}

export function canReadScans(settings?: SettingsConfig | null) {
  return hasModel(settings, 'vision');
}

export type GradingTier = 'local' | 'core' | 'light';

/** OCR, the primary grader and a second grader each need a separate opt-in. */
export function examSubmission(
  settings: SettingsConfig | null, selected: GradingTier, dual: boolean, readPhotos: boolean,
) {
  const tier = selected !== 'local' && hasModel(settings, selected === 'core' ? 'reasoning' : 'light')
    ? selected : 'local';
  return {
    tier,
    dual_grade: tier !== 'local' && dual && hasModel(settings, 'auxiliary'),
    text_only: !(readPhotos && canReadScans(settings)),
  };
}

export function destination(settings: SettingsConfig, role: ModelRole, lang: Lang) {
  const provider = modelProvider(settings, role);
  if (provider === 'openai') return settings.base_url;
  if (provider === 'anthropic') return settings.anthropic_url || providerName(provider, lang);
  if (provider === 'local') return settings.local_url;
  return providerName(provider, lang);
}
