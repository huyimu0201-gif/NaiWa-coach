import type { DoctorEntry, DoctorResult, Lang, ModelJobResult, ProviderPreset, SettingsConfig } from './types';
import { isEmbedding, validEndpoint } from '@/components/preferences/modelPrivacy';

export type TeacherRole = 'tutor' | 'reasoning' | 'indexing' | 'index' | 'core' | 'light' | 'vision' | 'auxiliary';
export const localProviders = ['local', 'codex', 'claude', 'agy', 'doubao'] as const;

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
};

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
  if (provider !== 'openai') return serviceName(provider, lang);
  if (!validEndpoint(endpoint)) return zh ? '自选服务' : 'Custom service';
  if (validEndpoint(endpoint, true)) return zh ? '本机服务' : 'Service on this device';
  const preset = presetIdForUrl(endpoint);
  return preset ? serviceName(preset, lang) : new URL(endpoint).hostname;
}

export function providerInfo(report: DoctorResult | null, provider: string) {
  return report?.[provider === 'local' ? 'ollama' : provider];
}

function isChat(id: string) {
  return !!id && !isEmbedding(id) && !/tts|whisper|dall-e|moderation|image-gen|gpt-image|transcribe|realtime/i.test(id);
}

export function detectedModels(info?: DoctorEntry) {
  return [...new Set([
    info?.default_model ?? '', ...(info?.models ?? []), ...(info?.model_details ?? []).map(m => m.id),
  ].filter(isChat))];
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
  const endpoint = settings?.base_url ?? '';
  const destination = teacherDestination(provider, model, endpoint, lang);
  const info = providerInfo(report, provider);
  const result = (status: string, configured = false, ready = false) =>
    ({ provider, model, destination, configured, ready, status });
  if (provider === 'offline') return result(zh ? '尚未连接' : 'Not connected');
  if (provider === 'openai') {
    if (!validEndpoint(endpoint)) return result(zh ? '需检查服务' : 'Check service');
    if (!settings?.has_api_key) return result(zh ? '需要密钥' : 'Key needed');
  }
  if (info?.auth_status === 'unauthenticated') return result(zh ? '需要登录' : 'Sign in required');
  if (provider !== 'openai' && provider !== 'local' && info && !info.available && !info.skipped) {
    return result(zh ? '暂时无法连接' : 'Unavailable');
  }
  if (provider === 'local' || provider === 'openai') {
    if (!model || !isChat(model)) return result(zh ? '请选择模型' : 'Choose a model');
    // Other compatible local servers may support chat without supporting list discovery.
    if (provider === 'local' && info && !info.verified && !detectedModels(info).includes(model)) {
      return result(zh ? '需检查本机模型' : 'Check on-device model', true);
    }
  }
  // Discovering an executable or listing models alone does not verify a conversation.
  if (info?.available && info.verified) {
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

// The first recommendation always comes from the installed backend's current preset.
// Only offer these alternatives for the corresponding service, never for a custom endpoint.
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

export function modelOptions(provider: string, info: DoctorEntry | undefined, preset: ProviderPreset | undefined, lang: Lang) {
  const zh = lang === 'zh';
  const detected = detectedModels(info);
  const suggestions = preset ? [preset.model, ...(alternatives[preset.id] ?? [])]
    : provider === 'codex' ? ['gpt-5.4', 'gpt-5-codex']
      : provider === 'claude' ? ['sonnet', 'opus', 'haiku'] : [];
  const ids = [...new Set((detected.length ? detected : suggestions).filter(isChat))];
  if (preset && !ids.includes(preset.model) && isChat(preset.model)) ids.unshift(preset.model);
  return ids.map(id => {
    const recommended = id === (preset?.model || ids[0]);
    const fast = /mini|nano|lite|flash|haiku|instant|turbo|fast|\b20b\b/i.test(id);
    const deep = /opus|(?:^|[-/])pro\b|reason|think|max|120b/i.test(id)
      || info?.model_details?.some(m => m.id === id && m.supports_effort);
    const tag = recommended ? (zh ? '推荐 · 均衡' : 'Recommended · Balanced')
      : fast ? (zh ? '轻量快速' : 'Quick')
        : deep ? (zh ? '深度推理' : 'In-depth') : (zh ? '日常答疑' : 'Everyday');
    return { id, tag };
  });
}
