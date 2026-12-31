import { CLI_NAMES, modelProvider, type ModelRole } from '@/components/preferences/modelPrivacy';
import { providerInfo, recommendedModel, teacherTestPassed } from './teacherSetup';
import type { DoctorResult, Lang, ModelJobResult, ProviderPreset, SettingsConfig } from './types';
import type { TeacherConnection } from './api';

export type ConnectionDraft = Partial<SettingsConfig> & { api_key?: string; anthropic_api_key?: string };
export type ConnectionResult = ModelJobResult & {
  connection?: TeacherConnection;
  latency_ms?: number;
  model?: string;
  model_source?: 'reported' | 'requested' | 'default';
  error_code?: string;
  diagnostic?: string;
};

// Match the default used on Save. Keep an inherited model empty so changing the
// core route still updates every uncustomized task. A CLI can pick its own model.
export function resolveDefaults(
  draft: SettingsConfig, saved: SettingsConfig, report: DoctorResult | null, preset?: ProviderPreset,
) {
  const next = { ...draft };
  for (const role of ['core', 'light', 'reasoning', 'index', 'vision', 'auxiliary'] as const) {
    const provider = modelProvider(next, role);
    const key = `${role}_model` as const;
    if (next[key]?.trim() || !['openai', 'anthropic', 'local'].includes(provider)) continue;
    if (role !== 'core' && role !== 'light' && provider === next.core) continue;
    const url = provider === 'openai' ? 'base_url' : provider === 'anthropic' ? 'anthropic_url' : 'local_url';
    if (modelProvider(saved, role) === provider && saved[key] === next[key] && next[url] === saved[url]) continue;
    const value = recommendedModel(providerInfo(report, provider), provider === 'openai' ? preset : undefined);
    if (value) next[key] = value;
  }
  return next;
}

// Limit a one-shot job to the route shown. Never send another route's credentials,
// even to the local server. An omitted key reuses the key bound to this URL only.
export function connectionTarget(draft: ConnectionDraft, role: ModelRole) {
  const isBase = role === 'core' || role === 'light';
  const base = role === 'light' ? 'light' : 'core';
  const provider = (!isBase && draft[`${role}_provider`]) || draft[base] || 'offline';
  const cli = CLI_NAMES.find(id => id === provider);
  const transport: ConnectionDraft = provider === 'openai'
    ? { base_url: draft.base_url, ...(draft.custom_openai !== undefined ? { custom_openai: draft.custom_openai } : {}),
      ...(draft.api_key !== undefined ? { api_key: draft.api_key } : {}) }
    : provider === 'anthropic'
    ? { anthropic_url: draft.anthropic_url,
      ...(draft.anthropic_api_key !== undefined ? { api_key: draft.anthropic_api_key } : {}) }
    : provider === 'local' ? { local_url: draft.local_url } : cli ? { [`${cli}_path`]: draft[`${cli}_path`] } : {};
  const route: ConnectionDraft = {
    ...transport, timeout: draft.timeout,
    [base]: draft[base], [`${base}_model`]: draft[`${base}_model`]?.trim(),
    [`${base}_effort`]: draft[`${base}_effort`],
  };
  if (!isBase) {
    route[`${role}_provider`] = draft[`${role}_provider`];
    route[`${role}_model`] = draft[`${role}_model`]?.trim();
    route[`${role}_effort`] = draft[`${role}_effort`];
  }
  return {
    provider,
    task: role === 'core' ? 'test' : role === 'light' ? 'test_light' : 'test_teacher',
    params: { role, draft: route },
    discovery: { provider, draft: transport },
  };
}

function diagnosticDetails(warning: string, diagnostic?: string) {
  const safe = warning.match(/^(?:HTTP \d{3}|CLI failed \(exit -?\d+\))$/)?.[0];
  // Never display free-form CLI output, secrets, paths or account metadata.
  const fields = typeof diagnostic === 'string' ? diagnostic.split(' · ').filter(item =>
    /^(?:stage=(?:launcher|queue|login|first_frame|first_answer|stream|final|protocol|request)|timeout=\d{1,3}(?:\.\d{1,2})?s|exit=(?:None|-?\d{1,12})(?: \(terminated\))?|stdin_eof=(?:sent|broken_pipe|pending)|stdout_eof=(?:received|missing)|stderr=(?:empty|redacted|quota|auth|network|transport|timeout|cli_protocol|not_signed_in))$/.test(item)) : [];
  return [safe, ...fields].filter(Boolean).join(' · ') || undefined;
}

export function responseStatus(result: ConnectionResult | undefined, provider: string, elapsed: number) {
  const latency = typeof result?.latency_ms === 'number' && Number.isFinite(result.latency_ms)
    ? result.latency_ms : elapsed;
  const latencyMs = Math.max(0, Math.round(latency));
  const conn = result?.connection;
  const reachableOnly = Boolean(conn && conn.provider === provider && provider !== 'offline'
    && result?.provider === provider && !result.error && !result.warning && !result.cache_hit
    && conn.connection_reachable && conn.protocol_ok === null && !conn.last_error);
  if (result && (reachableOnly || teacherTestPassed(result, provider))) {
    // Do not display arbitrary service output, endpoint paths or tokens as model IDs.
    const model = typeof result.model === 'string' && /^[\w.][\w.:+/@-]{0,191}$/.test(result.model)
      && !/(?:^|\/)(?:sk-|sess-|rk-|AIza|gsk_|ghp_)|:\/|^file:/i.test(result.model) ? result.model : '';
    return { ok: true as const, model, source: result.model_source, latencyMs, reachableOnly };
  }
  const warning = typeof result?.warning === 'string' ? result.warning : '';
  return {
    ok: false as const, latencyMs,
    error: warning === 'API key missing' ? warning : result?.error_code || conn?.last_error || result?.error || warning || 'unavailable',
    detail: diagnosticDetails(warning, result?.diagnostic),
  };
}

export type TestStatus = ReturnType<typeof responseStatus>;

export function responseLabel(status: Extract<TestStatus, { ok: true }>, lang: Lang) {
  const zh = lang === 'zh';
  const name = !status.model ? (zh ? '服务未返回模型名' : 'Model not reported')
    : status.source === 'requested' ? (zh ? '请求模型 ' : 'Requested ') + status.model : status.model;
  const label = status.reachableOnly ? (zh ? '服务可达' : 'Reachable') : (zh ? '连接成功' : 'Connected');
  return [label, `${status.latencyMs} ms`, name].join(' · ');
}
