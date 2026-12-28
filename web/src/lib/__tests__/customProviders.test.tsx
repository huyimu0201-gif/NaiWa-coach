import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProviderQuickSetup } from '../../components/preferences/ProviderQuickSetup';
import { TeacherSetup } from '../../components/preferences/TeacherSetup';
import { LocalSetupGuide } from '../../components/preferences/LocalSetupGuide';
import { CLI_NAMES, PROVIDERS, customEndpoint } from '../../components/preferences/modelPrivacy';
import { connectionTarget } from '../modelConnection';
import { localProviders, teacherStatus } from '../teacherSetup';
import type { SettingsConfig } from '../types';

const config: SettingsConfig = {
  current_version: 'test', codex_path: '', claude_path: '', agy_path: '', doubao_path: '',
  core: 'openai', light: 'openai', core_model: 'chat-v2', light_model: 'chat-v2',
  index_provider: '', index_model: '', reasoning_provider: '', reasoning_model: '',
  vision_provider: '', vision_model: '', auxiliary_provider: '', auxiliary_model: '',
  local_url: 'http://127.0.0.1:11434/v1', base_url: 'https://proxy.invalid/v1', has_api_key: true,
  anthropic_url: 'https://messages.invalid/api/v1', has_anthropic_key: true, anthropic_name: 'Study',
  openai_name: 'Example', custom_openai: true,
  timeout: 30, context_limit: 4000, vision: false,
};
const noop = () => {};

describe('custom services and local tool setup', () => {
  it('renders the eight offline, inline SVG marks and both compatible service choices', () => {
    const html = renderToStaticMarkup(
      <ProviderQuickSetup settings={config} lang="zh" disabled={false} onConfigured={noop} />,
    );
    for (const id of ['deepseek', 'doubao', 'qwen', 'gemini', 'openai', 'anthropic', 'openrouter', 'groq',
      'custom-openai', 'custom-anthropic']) {
      expect(html).toContain('<svg data-brand="' + id + '"');
    }
    expect(html).toContain('自定义 OpenAI 兼容接口');
    expect(html).toContain('自定义 Anthropic 兼容接口');
    expect(html).not.toContain('<img');
  });

  it('offers manual IDs, model discovery and draft testing for each protocol', () => {
    for (const core of ['openai', 'anthropic']) {
      const html = renderToStaticMarkup(
        <ProviderQuickSetup settings={{ ...config, core }} lang="zh" disabled={false} onConfigured={noop} />,
      );
      for (const field of ['url', 'name', 'model', 'key', 'test', 'test-refresh', 'save']) {
        expect(html).toContain('data-testid="custom-' + core + '-' + field + '"');
      }
      expect(html).toContain('拉取模型列表');
      expect(html).toContain('测试连接');
      expect(html).toContain('type="password"');
      expect(html).toContain('role="combobox"');
      expect(html).toContain(core === 'openai' ? 'proxy.invalid/v1/chat/completions' : 'messages.invalid/api/v1/messages');
      expect(html).not.toContain('quick-provider-key');
    }
  });

  it('binds each native or compatible draft strictly to its own URL and its own key', () => {
    const draft = { ...config, reasoning_provider: 'anthropic', reasoning_model: 'native',
      api_key: 'openai-only', anthropic_api_key: 'messages-only' };
    const native = connectionTarget(draft, 'reasoning');
    expect(native.discovery.draft).toEqual({ anthropic_url: config.anthropic_url, api_key: 'messages-only' });
    expect(JSON.stringify(native)).not.toContain('openai-only');
    expect(JSON.stringify(connectionTarget(draft, 'core'))).not.toContain('messages-only');
    const settings = { ...draft, has_anthropic_key: false };
    expect(teacherStatus(settings, null, 'en').configured).toBe(false);
    expect(teacherStatus(draft, null, 'zh').destination).toBe('Study · messages.invalid');
    expect(teacherStatus(draft, null, 'zh', 'light').destination).toBe('Example · proxy.invalid');
    expect(customEndpoint('https://proxy.invalid/path/v1/chat/completions/', 'openai')).toBe('https://proxy.invalid/path/v1');
    expect(customEndpoint('https://messages.invalid/v1/v1/messages', 'anthropic')).toBe('https://messages.invalid/v1');
    expect(customEndpoint('http://localhost:8181/', 'anthropic')).toBe('http://localhost:8181/v1');
    expect(customEndpoint('http://external.invalid/', 'openai')).toBe('');
    expect(customEndpoint('https://user:secret@example.org', 'anthropic')).toBe('');
  });

  it('renders installed tools before collapsed install instructions and keeps a local rescan button', () => {
    expect(localProviders).toHaveLength(10);
    const report = { kimi: { available: true, installed: true, flags: [], security: '', models: ['choice'] } };
    const html = renderToStaticMarkup(
      <TeacherSetup settings={{ ...config, core: 'kimi' }} lang="zh" report={report}
        onConfigured={noop} onAdvanced={noop} onLocalGuide={noop} onRescan={async () => {}} disabled={false} />,
    );
    expect(html).toContain('重新扫描本机工具');
    expect(html).toContain('已安装');
    expect(html.indexOf('teacher-tool-kimi')).toBeGreaterThan(-1);
    expect(html.indexOf('teacher-tool-kimi')).toBeLessThan(html.indexOf('推荐安装的本机工具'));
    const guide = renderToStaticMarkup(
      <LocalSetupGuide lang="zh" report={report} onDetect={noop} detecting={false} />,
    );
    expect(guide.indexOf('setup-guide-kimi')).toBeLessThan(guide.indexOf('recommended-tools'));
    expect(guide.indexOf('setup-guide-qwen')).toBeGreaterThan(guide.indexOf('recommended-tools'));
    for (const name of CLI_NAMES) {
      expect(PROVIDERS.some(item => item.id === name)).toBe(true);
      expect(guide).toContain('setup-guide-' + name);
    }
    for (const command of ['@google/gemini-cli', '@qwen-code/qwen-code', '@opencode/cli',
      'pipx install aider-chat', '@moonshot-ai/kimi-code']) expect(guide).toContain(command);
  });
});
