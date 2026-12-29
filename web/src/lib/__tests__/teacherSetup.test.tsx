import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { TeacherSetup } from '../../components/preferences/TeacherSetup';
import { LocalSetupGuide } from '../../components/preferences/LocalSetupGuide';
import { ModelCombobox } from '../../components/preferences/ModelCombobox';
import { ConnectionRecovery, connectionIssue } from '../../components/preferences/ConnectionRecovery';
import {
  deriveTeacherConnection, describeConnectionStates, detectedModels, modelOptions, presetIdForUrl,
  teacherDestination, teacherStatus, teacherTestPassed,
} from '../teacherSetup';
import type { DoctorEntry, DoctorResult, ProviderPreset, SettingsConfig } from '../types';

const noop = () => {};
const config: SettingsConfig = {
  current_version: '1.0', codex_path: '', claude_path: '', agy_path: '', doubao_path: '',
  core: 'openai', light: 'offline', core_model: 'deepseek-flash', light_model: '',
  index_provider: '', index_model: '', reasoning_provider: '', reasoning_model: '',
  vision_provider: '', vision_model: '', auxiliary_provider: '', auxiliary_model: '',
  base_url: 'https://api.deepseek.com', local_url: 'http://127.0.0.1:11434/v1',
  timeout: 120, context_limit: 5000, vision: false, has_api_key: true,
};
const entry: DoctorEntry = { available: true, security: '', flags: [], verified: false, auth_status: 'unknown' };
const ready: DoctorEntry = { ...entry, verified: true };
const model = 'qwen3:4b';
const report: DoctorResult = {
  codex: entry, claude: { ...entry, auth_status: 'unauthenticated' },
  ollama: { ...entry, models: [model, 'nomic-embed-text'] },
};
const props = { disabled: false, onConfigured: noop, onAdvanced: noop, onLocalGuide: noop };
const jargon = /回环|JSON|stdio|\bCLI\b|Ollama|嵌入模型|Token 预算|MCP|127\.0\.0\.1|localhost/i;

describe('teacher routing', () => {
  it('keeps agy reply format unknown after timeout even with a stale sign-in report', () => {
    const teacher = { ...config, core: 'agy', core_model: 'gemini-4-neon-medium' };
    const stale: DoctorResult = { agy: { ...entry, auth_status: 'unauthenticated' } };
    for (const last_error of ['timeout', 'queue_timeout']) {
      const connection = {
        provider: 'agy', model: teacher.core_model, binary_detected: true, config_saved: true,
        connection_reachable: false, protocol_ok: null, turn_ready: false,
        last_error, checked_at: null, last_turn_at: null,
      };
      const latest = deriveTeacherConnection(teacher, stale, 'reasoning', connection);
      expect(latest).toMatchObject({ protocol_ok: null, last_error, turn_ready: false });
      const dimensions = describeConnectionStates(latest!, 'zh');
      const reply = dimensions.find(item => item.key === 'protocol_ok');
      expect(reply?.state).toBe('unknown');
      expect(reply?.detail).toContain('超时');
      expect(reply?.detail).not.toContain('回复格式异常');
    }
  });

  it('uses the tutor route, gives indexing and grading independent defaults, and respects explicit off', () => {
    expect(teacherStatus(null, report, 'zh').configured).toBe(false);
    const roles = { ...config, reasoning_provider: 'codex', index_provider: 'local', index_model: model,
      auxiliary_provider: 'offline', light: 'claude', vision_provider: 'openai' };
    expect(teacherStatus(roles, report, 'zh')).toMatchObject({
      provider: 'codex', model: '', destination: 'Codex', configured: true, ready: false,
    });
    expect(teacherStatus(roles, report, 'en', 'indexing')).toEqual(teacherStatus(roles, report, 'en', 'index'));
    expect(teacherStatus(roles, report, 'zh', 'index').destination).toBe('本机模型');
    expect(teacherStatus(roles, report, 'en', 'core').destination).toBe('DeepSeek');
    expect(teacherStatus(roles, report, 'zh', 'light').status).toBe('需要登录');
    expect(teacherStatus(roles, report, 'en', 'auxiliary').configured).toBe(false);
    expect(teacherStatus(roles, report, 'en', 'vision').configured).toBe(false);
    expect(teacherStatus({ ...roles, vision: true }, report, 'en', 'vision').model).toBe(config.core_model);
    expect(teacherStatus({ ...roles, reasoning_provider: 'offline' }, report, 'zh').configured).toBe(false);
    expect(teacherStatus({ ...config, reasoning_model: 'alternate' }, report, 'zh').model).toBe('alternate');
  });

  it('distinguishes finding a service, saving a key, signing in and verifying a real response', () => {
    expect(teacherStatus(config, null, 'zh')).toMatchObject({ ready: false, configured: true });
    expect(teacherStatus({ ...config, has_api_key: false }, { openai: ready }, 'en').configured).toBe(false);
    expect(teacherStatus(config, { openai: entry }, 'en').ready).toBe(false);
    expect(teacherStatus(config, { openai: ready }, 'zh').ready).toBe(true);
    const tool = { ...config, core: 'codex', core_model: '' };
    expect(teacherStatus(tool, { codex: { ...entry, available: false } }, 'en').configured).toBe(false);
    expect(teacherStatus(tool, { codex: { ...entry, auth_status: 'authenticated' } }, 'en')).toMatchObject({
      ready: false, configured: true, status: 'Signed in, not tested',
    });
    expect(teacherStatus(tool, { codex: { ...ready, auth_status: 'unauthenticated' } }, 'en').ready).toBe(false);
    const result = { text: 'reply', provider: 'codex' };
    expect(teacherTestPassed(result, 'codex')).toBe(true);
    for (const changed of [{ text: ' ' }, { provider: 'offline' }, { warning: 'No response' },
      { error: 'failed' }, { cache_hit: true }, { provider: 'openai' }]) {
      expect(teacherTestPassed({ ...result, ...changed }, 'codex')).toBe(false);
    }
  });

  it('permits an explicitly configured compatible local server without a model listing', () => {
    const local = { ...config, core: 'local', core_model: 'custom' };
    const result = teacherStatus(local, { ollama: { ...entry, available: false } }, 'en');
    expect(result.configured).toBe(true);
    expect(result.ready).toBe(false);
    expect(teacherStatus(local, { ollama: ready }, 'en').ready).toBe(true);
    expect(teacherStatus({ ...local, core_model: 'nomic-embed-text' }, report, 'zh').configured).toBe(false);
    expect(teacherDestination('local', 'model:123b-cloud', '', 'zh')).toContain('云端');
  });

  it('names actual endpoints without exposing credentials, paths or local addresses', () => {
    const publicEndpoint = 'https://api.openai.com/v1';
    const unrelatedEndpoint = 'https://api.openai.com.example.org';
    expect(presetIdForUrl(publicEndpoint)).toBe('openai');
    expect(presetIdForUrl(unrelatedEndpoint)).toBe('');
    expect(teacherDestination('openai', '', 'https://example.org/private', 'zh')).toBe('example.org');
    expect(teacherDestination('openai', '', 'https://private@example.org/private', 'en')).not.toContain('private');
    expect(teacherDestination('openai', '', config.local_url, 'zh')).toBe('本机服务');
    expect(teacherDestination('openai', '', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'zh')).toBe('通义千问');
  });
});

describe('teacher controls', () => {
  it('uses the backend recommendation and service-specific alternatives for every preset', () => {
    for (const id of ['openai', 'deepseek', 'anthropic', 'doubao', 'qwen', 'gemini', 'openrouter', 'groq']) {
      const preset: ProviderPreset = { id, name: id, model: 'from-backend', base_url: 'https://example.org' };
      const choices = modelOptions('openai', undefined, preset, 'zh');
      expect(choices[0]).toEqual({ id: preset.model, tag: '推荐 · 均衡' });
      expect(choices.length).toBeGreaterThan(1);
    }
    expect(modelOptions('openai', undefined, undefined, 'en')).toEqual([]);
    expect(detectedModels({ ...entry, default_model: model, models: ['bge-large', 'nomic-embed-text', 'whisper', model] })).toEqual([model]);
    expect(modelOptions('claude', entry, undefined, 'zh').map(m => m.id)).toContain('haiku');
    expect(modelOptions('agy', { ...entry, models: ['custom-agent'] }, undefined, 'zh')[0].id).toBe('custom-agent');
    const html = renderToStaticMarkup(<ModelCombobox lang="en" provider="codex" value="manual-model"
      onChange={noop} label="Model" />);
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('value="manual-model"');
    expect(html).not.toContain('datalist');
  });

  it('shows two paths and only discovered services with no developer jargon on the student screen', () => {
    for (const lang of ['zh', 'en'] as const) {
      const cold = renderToStaticMarkup(<TeacherSetup {...props} lang={lang} settings={{ ...config, core: 'offline' }} report={null} />);
      expect(cold).toContain('data-testid="teacher-online"');
      expect(cold).toContain('data-testid="teacher-device"');
      expect(cold).not.toContain('data-testid="test-teacher"');
      expect(cold.replace(/<[^>]*>/g, '')).not.toMatch(jargon);
      const active = renderToStaticMarkup(<TeacherSetup {...props} lang={lang}
        settings={{ ...config, core: 'local', core_model: model, index_provider: 'openai', index_model: config.core_model }} report={report} />);
      expect(active).toContain('DeepSeek');
      expect(active).toContain('data-testid="teacher-tool-codex"');
      expect(active).not.toContain('data-testid="teacher-tool-claude"');
      expect(active).toContain('data-testid="test-teacher"');
      expect(active.replace(/<[^>]*>/g, '')).not.toMatch(jargon);
      expect(active).not.toContain('nomic-embed-text');
    }
  });

  it('renders the official links, explicit local command choices and manual recheck only in advanced setup', () => {
    const html = renderToStaticMarkup(<LocalSetupGuide lang="zh" report={report} onDetect={noop} detecting={false} />);
    expect(html.match(/target="_blank"/g)?.length).toBe(10);
    for (const command of ['codex login', 'claude auth login', 'agy login', 'doubao login', 'ollama pull nomic-embed-text']) {
      expect(html).toContain(command);
    }
    expect(html).toContain('重新检测');
  });

  it('maps common errors into a recovery action and reassurance, excluding raw diagnostics', () => {
    for (const [reason, kind] of [['HTTP 403', 'key'], ['CLI authentication required', 'login'],
      ['Network error', 'network'], ['Request timeout', 'timeout'], ['Quota exhausted', 'quota'],
      ['HTTP 429', 'busy'], ['Context length exceeded', 'length'], ['CLI executable unavailable', 'tool']]) {
      expect(connectionIssue(new Error(reason), 'en').kind).toBe(kind);
    }
    const html = renderToStaticMarkup(<ConnectionRecovery lang="zh" error="CLI authentication required / private-value" onRecover={noop} />);
    expect(html).toContain('重新登录');
    expect(html).toContain('你的资料和学习记录已保留，可继续阅读');
    expect(html).toContain('<details>');
    expect(html).not.toContain('private-value');
    expect(html).not.toContain('CLI');
  });
});
