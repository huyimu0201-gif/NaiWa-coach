import type { DoctorEntry, DoctorResult, Lang, ModelJobResult, ProviderPreset, SettingsConfig } from './types';
import { CLI_NAMES, isEmbedding, validEndpoint } from '@/components/preferences/modelPrivacy';

export type TeacherRole = 'tutor' | 'reasoning' | 'indexing' | 'index' | 'core' | 'light' | 'vision' | 'auxiliary';
export const localProviders = ['local', ...CLI_NAMES] as const;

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
  settings: SettingsConfig | null, report: DoctorResult | null, lang: Lang, role: TeacherRole = 'tutor',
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
  const verified = info?.verified && (info.verified_model === undefined || info.verified_model === model);
  const result = (status: string, configured = false, ready = false) =>
    ({ provider, model, destination, configured, ready, status });
  if (provider === 'offline') return result(zh ? '尚未连接' : 'Not connected');
  if (api) {
    if (!validEndpoint(endpoint)) return result(zh ? '需检查服务' : 'Check service');
    if (provider === 'anthropic' ? !settings?.has_anthropic_key : !settings?.has_api_key)
      return result(zh ? '需要密钥' : 'Key needed');
  }
  if (info?.auth_status === 'unauthenticated') return result(zh ? '需要登录' : 'Sign in required');
  if (!api && provider !== 'local' && info && !info.available && !info.skipped) {
    return result(zh ? '暂时无法连接' : 'Unavailable');
  }
  if (provider === 'local' || api) {
    if (!model || !isChat(model)) return result(zh ? '请选择模型' : 'Choose a model');
    // Other compatible local servers may support chat without supporting list discovery.
    if (provider === 'local' && info && !verified && !detectedModels(info).includes(model)) {
      return result(zh ? '需检查本机模型' : 'Check on-device model', true);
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
  return !!provider && provider !== 'offline' && result.provider === provider && !result.error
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
