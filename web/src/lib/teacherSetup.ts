import type { DoctorEntry, DoctorResult, Lang, ModelJobResult, ProviderPreset, SettingsConfig } from './types';
import type { TeacherConnection, TeacherSettings } from './api';
import { CLI_NAMES, isEmbedding, validEndpoint, type ModelRole } from '@/components/preferences/modelPrivacy';

export type TeacherRole = 'tutor' | 'reasoning' | 'indexing' | 'index' | 'core' | 'light' | 'vision' | 'auxiliary';
export type TeacherSettingsLike = SettingsConfig & Partial<Pick<TeacherSettings, 'connection' | 'vision_route'>>;
export type TeacherToolEntry = Omit<Partial<DoctorEntry>, 'auth_status'> & {
  binary_detected?: boolean;
  auth_status?: string;
  connection?: TeacherConnection;
};
export const localProviders = ['local', ...CLI_NAMES] as const;
export const TEACHER_CONNECTION_CHANGED = 'naiwa:teacher-connection-changed';

export function notifyTeacherConnectionChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(TEACHER_CONNECTION_CHANGED));
}

export type ConnectionStateValue = 'ok' | 'fail' | 'unknown';
export interface ConnectionDimension {
  key: 'binary_detected' | 'config_saved' | 'connection_reachable' | 'protocol_ok' | 'turn_ready';
  label: string;
  state: ConnectionStateValue;
  detail: string;
}

/**
 * Merge local binary scan results into an existing DoctorResult without EVER
 * erasing a known sign-in failure or prior verified/connection evidence (#63).
 */
export function mergeLocalToolsReport(
  previous: DoctorResult | null,
  tools: Record<string, TeacherToolEntry>,
): DoctorResult {
  const merged: DoctorResult = { ...(previous ?? {}) };
  for (const [name, incoming] of Object.entries(tools)) {
    if (!incoming || typeof incoming !== 'object') continue;
    const prev = previous?.[name];
    const binaryDetected = typeof incoming.binary_detected === 'boolean'
      ? incoming.binary_detected
      : incoming.installed ?? incoming.available;
    const incomingAuth = incoming.auth_status as DoctorEntry['auth_status'] | undefined;
    const prevAuthFailed = prev?.auth_status === 'unauthenticated';
    const incomingConnFailed = incoming.connection?.last_error === 'not_signed_in';
    const authStatus: DoctorEntry['auth_status'] =
      incomingConnFailed || incomingAuth === 'unauthenticated'
        ? 'unauthenticated'
        : prevAuthFailed && (!incomingAuth || incomingAuth === 'unknown')
          ? 'unauthenticated'
          : incomingAuth ?? prev?.auth_status ?? 'unknown';

    // Never grant verified=true merely from detecting a local executable on disk.
    const verified = authStatus === 'unauthenticated'
      ? false
      : incoming.connection
        ? Boolean(incoming.connection.turn_ready)
        : Boolean(prev?.verified && binaryDetected !== false);

    merged[name] = {
      flags: [],
      security: '',
      ...(prev ?? {}),
      ...incoming,
      available: typeof incoming.available === 'boolean'
        ? incoming.available
        : Boolean(binaryDetected ?? prev?.available),
      installed: typeof binaryDetected === 'boolean' ? binaryDetected : prev?.installed,
      auth_status: authStatus,
      verified,
    };
  }
  delete merged.recommendation;
  return merged;
}

/**
 * Effective-route fingerprint for deduplicating connection tests across core /
 * reasoning / inherited roles without ever storing raw secret keys (#64).
 */
export function effectiveRouteFingerprint(
  draft: Partial<SettingsConfig> & { api_key?: string; anthropic_api_key?: string },
  role: ModelRole,
): string {
  const isBase = role === 'core' || role === 'light';
  const base = role === 'light' ? 'light' : 'core';
  const provider = (!isBase && draft[`${role}_provider`]) || draft[base] || 'offline';
  const model = ((!isBase && draft[`${role}_model`]) || (provider === draft[base] ? draft[`${base}_model`] : '') || '').trim();
  const effort = (!isBase && draft[`${role}_effort`]) || (provider === draft[base] ? draft[`${base}_effort`] : '') || '';
  const endpoint = provider === 'openai'
    ? (draft.base_url ?? '')
    : provider === 'anthropic'
      ? (draft.anthropic_url ?? '')
      : provider === 'local'
        ? (draft.local_url ?? '')
        : CLI_NAMES.includes(provider as (typeof CLI_NAMES)[number])
          ? String(draft[`${provider as (typeof CLI_NAMES)[number]}_path`] ?? '')
          : '';
  const hasDraftKey = Boolean(
    (provider === 'openai' && draft.api_key !== undefined) ||
    (provider === 'anthropic' && draft.anthropic_api_key !== undefined),
  );
  return JSON.stringify([provider, endpoint, model, effort, draft.timeout,
    provider === 'openai' && Boolean(draft.custom_openai), hasDraftKey ? 'draft-key' : 'saved-key']);
}

export type RouteTestRecord = {
  fingerprint: string;
  testedAt: number;
  connection?: TeacherConnection;
  ok: boolean;
  latencyMs: number;
  model?: string;
  source?: 'reported' | 'requested' | 'default';
  error?: string;
  detail?: string;
};

const routeTestCache = new Map<string, RouteTestRecord>();

export function getCachedRouteTest(fingerprint: string): RouteTestRecord | null {
  return routeTestCache.get(fingerprint) ?? null;
}

export function setCachedRouteTest(record: RouteTestRecord): void {
  if (routeTestCache.size >= 24) {
    const oldest = routeTestCache.keys().next().value;
    if (oldest) routeTestCache.delete(oldest);
  }
  routeTestCache.set(record.fingerprint, record);
}

export function clearRouteTestCache(): void {
  routeTestCache.clear();
}

function timedOut(conn: TeacherConnection) {
  return conn.last_error === 'timeout' || conn.last_error === 'queue_timeout';
}

/**
 * Derive honest 5-state TeacherConnection for the active route (#63, #64, #100).
 * Keeps unknown states strictly null and NEVER collapses binary detection or
 * connection reachability into turn_ready.
 */
export function deriveTeacherConnection(
  settings: TeacherSettingsLike | null,
  report: DoctorResult | null,
  role: TeacherRole = 'reasoning',
  liveConnection?: TeacherConnection | null,
): TeacherConnection | null {
  if (!settings) return liveConnection ?? null;
  const route = role === 'tutor' ? 'reasoning' : role === 'indexing' ? 'index' : role;
  const base = route === 'light' ? 'light' : 'core';
  const override = route !== 'light' && route !== 'core' ? route : null;
  const provider = (route === 'vision' && !settings.vision) ? 'offline'
    : (override && settings[`${override}_provider`]) || settings[base] || 'offline';
  const model = (override && settings[`${override}_model`])
    || (provider === settings[base] ? settings[`${base}_model`] : '')
    || (route === 'reasoning' ? settings.reasoning_effective_model ?? '' : '')
    || '';

  const authoritative = liveConnection ?? (route === 'reasoning' ? settings.connection ?? null : null);
  const info = providerInfo(report, provider);
  const isApi = provider === 'openai' || provider === 'anthropic';
  const endpoint = (provider === 'anthropic' ? settings.anthropic_url : settings.base_url) ?? '';
  const configSaved = provider !== 'offline' && (
    !isApi || (validEndpoint(endpoint) && (provider === 'anthropic' ? Boolean(settings.has_anthropic_key) : Boolean(settings.has_api_key)))
  );

  if (authoritative && authoritative.provider === provider && authoritative.model === model) {
    const authFailed = authoritative.last_error === 'not_signed_in'
      || (authoritative.connection_reachable === null && info?.auth_status === 'unauthenticated');
    return {
      ...authoritative,
      provider: authoritative.provider || provider,
      model: authoritative.model || model,
      config_saved: authoritative.config_saved && configSaved,
      binary_detected: isApi ? null : (authoritative.binary_detected ?? (info ? Boolean(info.installed ?? info.available) : null)),
      connection_reachable: authFailed ? false : authoritative.connection_reachable,
      // A prior login scan cannot establish the format of a reply that never arrived.
      protocol_ok: timedOut(authoritative) ? null : authoritative.protocol_ok,
      turn_ready: authFailed ? false : Boolean(authoritative.turn_ready),
      last_error: authFailed ? (authoritative.last_error || 'not_signed_in') : authoritative.last_error,
    };
  }

  if (provider === 'offline') {
    return {
      provider: 'offline',
      model: '',
      binary_detected: null,
      config_saved: false,
      connection_reachable: null,
      protocol_ok: null,
      turn_ready: false,
      last_error: null,
      checked_at: null,
      last_turn_at: null,
    };
  }

  const binaryDetected = isApi
    ? null
    : info
      ? Boolean(info.installed ?? info.available)
      : null;
  const authFailed = info?.auth_status === 'unauthenticated';
  return {
    provider,
    model,
    binary_detected: binaryDetected,
    config_saved: configSaved,
    connection_reachable: authFailed ? false : null,
    protocol_ok: null,
    turn_ready: false,
    last_error: authFailed ? 'not_signed_in' : null,
    checked_at: null,
    last_turn_at: null,
  };
}

/**
 * Format all 5 TeacherConnection states in plain student language (strictly zero developer jargon).
 */
export function describeConnectionStates(
  conn: TeacherConnection,
  lang: Lang,
): ConnectionDimension[] {
  const zh = lang === 'zh';
  const tri = (v: boolean | null): ConnectionStateValue => v === true ? 'ok' : v === false ? 'fail' : 'unknown';
  const isApi = conn.provider === 'openai' || conn.provider === 'anthropic';
  const authFail = conn.last_error === 'not_signed_in';
  const protocol = timedOut(conn) ? null : conn.protocol_ok;

  return [
    {
      key: 'binary_detected',
      label: zh ? '本机程序检测' : 'Local app check',
      state: isApi ? 'ok' : tri(conn.binary_detected),
      detail: isApi
        ? (zh ? '在线服务免安装' : 'Online · no install needed')
        : conn.binary_detected === true
          ? (zh ? '已找到本机程序' : 'Detected on this computer')
          : conn.binary_detected === false
            ? (zh ? '未找到本机程序' : 'Not detected on this computer')
            : (zh ? '尚未检测' : 'Not checked yet'),
    },
    {
      key: 'config_saved',
      label: zh ? '配置已保存' : 'Settings saved',
      state: conn.config_saved ? 'ok' : 'fail',
      detail: conn.config_saved
        ? (zh ? '已保存' : 'Saved')
        : (zh ? '尚未保存完整配置' : 'Not saved yet'),
    },
    {
      key: 'connection_reachable',
      label: zh ? '服务连接可达' : 'Service reachable',
      state: tri(conn.connection_reachable),
      detail: conn.connection_reachable === true
        ? (zh ? '已连通' : 'Reachable')
        : conn.connection_reachable === false
          ? (authFail ? (zh ? '需要重新登录' : 'Sign-in required') : (zh ? '未能连通' : 'Unreachable'))
          : (zh ? '待测试' : 'Not tested'),
    },
    {
      key: 'protocol_ok',
      label: zh ? '响应格式符合' : 'Response format',
      state: tri(protocol),
      detail: protocol === true
        ? (zh ? '回复正常' : 'Valid reply')
        : protocol === false
          ? (authFail ? (zh ? '未通过身份校验' : 'Auth check failed') : (zh ? '回复格式异常' : 'Unexpected reply'))
          : timedOut(conn)
            ? (zh ? '等待超时，未收到可检查的回复' : 'Timed out before a reply could be checked')
            : conn.connection_reachable
              ? (zh ? '尚未确认完整回复' : 'Full reply not verified')
              : (zh ? '待测试' : 'Not tested'),
    },
    {
      key: 'turn_ready',
      label: zh ? '课堂实测通过' : 'Verified in lesson',
      state: conn.turn_ready ? 'ok' : 'unknown',
      detail: conn.turn_ready
        ? (zh ? '已实际授课成功' : 'Verified by a live turn')
        : (zh ? '待首轮课堂验证' : 'Awaiting first live turn'),
    },
  ];
}

// A custom OpenAI-compatible service must never inherit the OpenAI brand (or its model list).
const hosts: Record<string, string> = {
  'api.openai.com': 'openai',
  'api.deepseek.com': 'deepseek',
  'api.anthropic.com': 'anthropic',
  'ark.cn-beijing.volces.com': 'doubao',
  'dashscope.aliyuncs.com': 'qwen',
  'generativelanguage.googleapis.com': 'gemini',
  'openrouter.ai': 'openrouter',
  'api.groq.com': 'groq',
};

const names: Record<string, [string, string]> = {
  openai: ['OpenAI', 'OpenAI'], deepseek: ['DeepSeek', 'DeepSeek'], anthropic: ['Claude', 'Claude'],
  doubao: ['豆包', 'Doubao'], qwen: ['通义千问', 'Qwen'], gemini: ['Gemini', 'Gemini'],
  openrouter: ['OpenRouter', 'OpenRouter'], groq: ['Groq', 'Groq'], codex: ['Codex', 'Codex'],
  agy: ['Antigravity', 'Antigravity'], claude: ['Claude Code', 'Claude Code'],
  local: ['本机模型', 'On-device AI'], cli: ['自选工具', 'Custom tool'],
  opencode: ['OpenCode', 'OpenCode'], aider: ['Aider', 'Aider'], kimi: ['Kimi', 'Kimi'],
};

export function toolName(provider: string, lang: Lang) {
  return provider === 'qwen' ? 'Qwen Code' : serviceName(provider, lang);
}

export function serviceName(provider: string, lang: Lang) {
  return names[provider]?.[lang === 'zh' ? 0 : 1] ?? (lang === 'zh' ? '自选服务' : 'Custom service');
}

export function presetIdForUrl(url: string) {
  if (!validEndpoint(url)) return '';
  const host = new URL(url).hostname;
  return Object.hasOwn(hosts, host) ? hosts[host] : '';
}

export function teacherDestination(provider: string, model: string, endpoint: string, lang: Lang) {
  const zh = lang === 'zh';
  if (!provider || provider === 'offline') return zh ? '尚未连接' : 'Not connected';
  if (provider === 'local' && /(?:^|[:-])cloud(?:$|[:-])/i.test(model)) {
    return zh ? '本机工具的云端服务' : 'Cloud service via this device';
  }
  if (provider !== 'openai' && provider !== 'anthropic') return toolName(provider, lang);
  if (!validEndpoint(endpoint)) return zh ? '自选服务' : 'Custom service';
  if (validEndpoint(endpoint, true)) return zh ? '本机服务' : 'Service on this device';
  const preset = presetIdForUrl(endpoint);
  return preset ? serviceName(preset, lang) : new URL(endpoint).hostname;
}

export function providerInfo(report: DoctorResult | null, provider: string) {
  return report?.[provider === 'local' ? 'ollama' : provider];
}

function isChat(id: string) {
  return typeof id === 'string' && !!id.trim() && !isEmbedding(id)
    && !/tts|whisper|dall-e|moderation|image-gen|gpt-image|transcribe|realtime/i.test(id);
}

export function detectedModels(info?: DoctorEntry) {
  return [...new Set([
    info?.default_model ?? '', ...(info?.models ?? []), ...(info?.model_details ?? []).map(m => m?.id),
  ].filter(id => isChat(id) && !info?.embedding_models?.includes(id)))];
}

export function detectedEmbeddings(info?: DoctorEntry) {
  return [...new Set([
    ...(info?.embedding_models ?? []),
    ...(info?.models ?? []).filter(isEmbedding),
    ...(info?.model_details ?? []).map(m => m?.id).filter(isEmbedding),
  ].filter(id => typeof id === 'string' && id.trim() && !/rerank/i.test(id)))];
}

export function recommendedModel(info?: DoctorEntry, preset?: ProviderPreset) {
  const ids = detectedModels(info);
  if (preset && (!ids.length || ids.includes(preset.model))) return preset.model;
  return ids[0] || '';
}

// Match providers/capabilities.py when typing a model before discovery. CLI
// switches are provider-specific, so a model name alone cannot enable them.
const standardEffort = ['low', 'medium', 'high'];
const effortOrder = ['minimal', ...standardEffort, 'xhigh', 'max'];

function inferredEffort(provider: string, model: string, info?: DoctorEntry) {
  if (provider === 'codex') return [...standardEffort, 'xhigh'];
  if (provider === 'claude') {
    return info?.flags?.includes('--effort') && /sonnet|opus/i.test(model) ? [...standardEffort, 'max'] : [];
  }
  if (provider === 'local' || provider === 'ollama') return /gpt-oss/i.test(model) ? standardEffort : [];
  if (provider === 'anthropic') {
    if (/opus-4[.-][7-9]|(?:opus|sonnet|haiku)-5/i.test(model)) return [...standardEffort, 'xhigh', 'max'];
    if (/opus-4[.-]6/i.test(model)) return [...standardEffort, 'max'];
    return /sonnet-4[.-]6|opus-4[.-]5/i.test(model) ? standardEffort : [];
  }
  if (provider !== 'openai') return [];
  if (/(?:^|\/)gpt-5(?:-mini|-nano)?(?:-\d{4}-\d{2}-\d{2})?$/i.test(model)) return ['minimal', ...standardEffort];
  if (/gpt-[56]|codex/i.test(model)) return [...standardEffort, 'xhigh'];
  if (/claude-(?:3[.-]7|[45])|sonnet|opus/i.test(model)) return [...standardEffort, 'max'];
  if (/(?:^|[/_.:-])o[134](?!\d)|gpt-oss|gemini-(?:2[.-]5|[34])|(?:^|[/_.:-]|deepseek)(?:r1|reasoner)(?!\d)|qwen3|qwq|grok-[34]/i.test(model)) {
    return standardEffort;
  }
  return [];
}

export function modelDetail(info: DoctorEntry | undefined, model: string) {
  return info?.model_details?.find(item => item?.id === model ||
    (model && item?.effort_models && Object.values(item.effort_models).includes(model)));
}

export function reasoningLevels(provider: string, model: string, info?: DoctorEntry, savedLevel = ''): string[] {
  if (!provider || provider === 'offline') return [];
  if (!model && ['local', 'ollama', 'openai', 'anthropic'].includes(provider)) return [];
  if (model && (!isChat(model) || info?.embedding_models?.includes(model))) return [];
  const detail = modelDetail(info, model);
  // The provider summary is a union of every advertised model. Only use that
  // legacy form if there are no model-specific records to consult.
  const listed = !model || !info?.models?.length || info.models.includes(model) || info.default_model === model;
  const caps = detail ?? (listed && !info?.model_details?.length && info?.available ? info : undefined);
  if (caps?.supports_effort === false) return [];
  const explicit = caps?.supported_reasoning_levels ?? caps?.effort_levels
    ?? (detail?.effort_models && Object.keys(detail.effort_models));
  if (Array.isArray(explicit)) {
    const values = explicit.map(level => typeof level === 'string' ? level : level?.effort);
    return effortOrder.filter(level => values.includes(level));
  }
  const inferred = inferredEffort(provider, model, info);
  // Opaque IDs may have no offline hints after a restart. Until the next
  // discovery preserve only the level previously saved for this exact route.
  if (!inferred.length && (provider === 'openai' || provider === 'anthropic') && effortOrder.includes(savedLevel)) {
    return [savedLevel];
  }
  return inferred;
}

/** Match providers._route, including explicit offline and same-provider inheritance. */
export function teacherStatus(
  settings: TeacherSettingsLike | null, report: DoctorResult | null, lang: Lang, role: TeacherRole = 'tutor',
) {
  const zh = lang === 'zh';
  const route = role === 'tutor' ? 'reasoning' : role === 'indexing' ? 'index' : role;
  const base = route === 'light' ? 'light' : 'core';
  const override = route !== 'light' && route !== 'core' ? route : null;
  const provider = !settings || (route === 'vision' && !settings.vision) ? 'offline'
    : (override && settings[`${override}_provider`]) || settings[base] || 'offline';
  const model = (override && settings?.[`${override}_model`])
    || (provider === settings?.[base] ? settings[`${base}_model`] : '') || '';
  const api = provider === 'openai' || provider === 'anthropic';
  const endpoint = (provider === 'anthropic' ? settings?.anthropic_url : settings?.base_url) ?? '';
  const custom = provider === 'anthropic' || (provider === 'openai' && settings?.custom_openai);
  const title = provider === 'anthropic' ? settings?.anthropic_name : settings?.openai_name;
  const destination = custom && validEndpoint(endpoint)
    ? [title?.trim(), new URL(endpoint).host].filter(Boolean).join(' · ')
    : teacherDestination(provider, model, endpoint, lang);
  const info = providerInfo(report, provider);
  const conn = route === 'reasoning' ? settings?.connection : undefined;
  const connMatches = Boolean(conn && conn.provider === provider && conn.model === model);
  const verified = !settings?.connection && info?.verified
    && (info.verified_model === undefined || info.verified_model === model);
  const result = (status: string, configured = false, ready = false) =>
    ({ provider, model, destination, configured, ready, status });
  if (provider === 'offline') return result(zh ? '尚未连接' : 'Not connected');
  if (api) {
    if (!validEndpoint(endpoint)) return result(zh ? '需检查服务' : 'Check service');
    if (provider === 'anthropic' ? !settings?.has_anthropic_key : !settings?.has_api_key)
      return result(zh ? '需要密钥' : 'Key needed');
  }
  if ((info?.auth_status === 'unauthenticated' && !(connMatches && conn?.connection_reachable != null))
    || (connMatches && conn?.last_error === 'not_signed_in')) {
    return result(zh ? '需要登录' : 'Sign in required');
  }
  if (!api && provider !== 'local' && info && !info.available && !info.skipped) {
    return result(zh ? '暂时无法连接' : 'Unavailable');
  }
  if (provider === 'local' || api) {
    if (!model || !isChat(model)) return result(zh ? '请选择模型' : 'Choose a model');
    // Other compatible local servers may support chat without supporting list discovery.
    if (provider === 'local' && info && !verified && !(connMatches && conn?.connection_reachable)
      && !detectedModels(info).includes(model)) {
      return result(zh ? '需检查本机模型' : 'Check on-device model', true);
    }
  }
  // Honest 5-state progression when backend TeacherConnection is present (#63, #64, #100):
  // connection pass never grants turn_ready on its own.
  if (connMatches && conn) {
    if (conn.turn_ready) {
      return result(zh ? '已就绪' : 'Ready', true, true);
    }
    if (conn.connection_reachable === true && conn.protocol_ok === true) {
      return result(zh ? '连接正常，待首轮课堂验证' : 'Reachable, awaiting first turn', true, false);
    }
    if (conn.connection_reachable === false || conn.protocol_ok === false) {
      return result(zh ? '上次测试未通过' : 'Last check failed', true, false);
    }
    if (conn.connection_reachable === true) {
      return result(zh ? '服务可达，尚未确认完整回复' : 'Reachable, full reply not verified', true, false);
    }
  }
  // Discovering an executable or listing models alone does not verify a conversation.
  if (info?.available && verified) {
    return result(zh ? '已就绪' : 'Ready', true, true);
  }
  if (info?.available && info.auth_status === 'authenticated') {
    return result(zh ? '已登录，待测试' : 'Signed in, not tested', true);
  }
  return result(zh ? '已保存，待测试' : 'Saved, not tested', true);
}

export function teacherTestPassed(result: ModelJobResult, provider: string) {
  const conn = result.connection as TeacherConnection | undefined;
  return !!provider && provider !== 'offline' && result.provider === provider && !result.error
    && (!conn || (conn.provider === provider && conn.connection_reachable === true && conn.protocol_ok === true))
    && !result.warning && !result.cache_hit && typeof result.text === 'string' && !!result.text.trim();
}

// Only offer alternatives for the corresponding service, never for a custom endpoint.
const alternatives: Record<string, string[]> = {
  deepseek: ['deepseek-v4-pro'],
  doubao: ['doubao-seed-2-1-pro-260915'],
  qwen: ['qwen-max', 'qwen-flash'],
  gemini: ['gemini-3.5-flash-lite'],
  openai: ['gpt-4.1', 'gpt-4.1-nano'],
  anthropic: ['claude-haiku-4-5-20251001'],
  openrouter: ['openai/gpt-oss-120b'],
  groq: ['openai/gpt-oss-20b'],
};

// Suggestions are not evidence that a tool is installed or an account has access.
const toolModels: Record<string, string[]> = {
  gemini: ['auto', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  qwen: ['qwen3-coder-plus', 'qwen3-coder-flash'],
  opencode: ['anthropic/claude-sonnet-4-6', 'openai/gpt-5.4'],
  aider: ['openai/gpt-4.1', 'anthropic/claude-sonnet-4-6'],
  kimi: ['kimi-code/k3', 'kimi-code/kimi-for-coding'],
  agy: ['gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon'],
  doubao: ['seed-2-2-preview', 'seed-lite-7b'],
  codex: ['gpt-5.4', 'gpt-5-codex'],
  claude: ['sonnet', 'opus', 'haiku'],
  local: ['qwen3:4b', 'llama3.2:3b'],
};

export function modelOptions(provider: string, info: DoctorEntry | undefined, preset: ProviderPreset | undefined, lang: Lang) {
  const zh = lang === 'zh';
  const detected = detectedModels(info);
  const suggestions = preset ? [preset.model, ...(alternatives[preset.id] ?? [])]
    : toolModels[provider] ?? [];
  const ids = [...new Set((detected.length ? detected : suggestions).filter(isChat))];
  const first = recommendedModel(info, preset) || ids[0];
  return ids.map(id => {
    if (!detected.length && !preset) {
      const tag = provider === 'local' ? (zh ? '需在本机安装' : 'Install locally first')
        : (zh ? '示例 · 以账号为准' : 'Suggested · Check access');
      return { id, tag };
    }
    const recommended = id === first;
    const fast = /mini|nano|lite|flash|haiku|instant|turbo|fast|\b20b\b/i.test(id);
    const deep = /opus|(?:^|[-/])pro\b|reason|think|max|120b/i.test(id)
      || info?.model_details?.some(m => m?.id === id && m.supports_effort);
    const tag = recommended ? (zh ? '推荐 · 均衡' : 'Recommended · Balanced')
      : fast ? (zh ? '轻量快速' : 'Quick')
        : deep ? (zh ? '深度推理' : 'In-depth') : (zh ? '日常答疑' : 'Everyday');
    return { id, tag };
  });
}
