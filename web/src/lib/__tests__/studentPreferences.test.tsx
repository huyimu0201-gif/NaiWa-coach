import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { setupInstructions } from '../../components/preferences/AutomationSetup';
import { PrivacyOptions, RoleOptions } from '../../components/preferences/ModelRoutes';
import { clearRoleOverrides, changedSettings, overrideRoles, roleIsCustom } from '../../components/preferences/modelPrivacy';
import { studyPrompt } from '../../components/ShareStudy';
import type { SettingsConfig } from '../types';

const saved = {
  current_version: '6.3.0', codex_path: '', claude_path: '', agy_path: '', doubao_path: '',
  light: 'offline', core: 'offline', light_model: '', core_model: '', cache_enabled: true,
  ...clearRoleOverrides(), embedding_provider: '', embedding_model: '', base_url: 'https://example.org/v1',
  local_url: 'http://127.0.0.1:11434/v1', timeout: 120, context_limit: 5000,
  vision: false, has_api_key: false,
} as SettingsConfig;
const noop = () => {};
const props = { saved, draft: saved, update: noop, lang: 'zh' as const, report: null };

it('marks provider-only, effort-only and model-only overrides and resets just those fields', () => {
  const draft = { ...saved, index_model: 'specific', reasoning_provider: 'offline', vision_effort: 'high' };
  const html = renderToStaticMarkup(<RoleOptions {...props} draft={draft} />);
  expect(html.match(/已单独设置/g)).toHaveLength(3);
  expect(html.match(/跟随全局设置/g)).toHaveLength(1);
  expect(html).toContain('全部恢复为全局设置');
  const restored = { ...draft, ...clearRoleOverrides() };
  expect(overrideRoles.some(r => roleIsCustom(restored, r))).toBe(false);
  expect(changedSettings(draft, restored)).toEqual({ index_model: '', reasoning_provider: '', vision_effort: '' });
});

it('keeps local keyword search available without exposing setup jargon in privacy', () => {
  const controls = { ...props, onConnections: noop, onDetect: noop, detecting: false, hasKey: false };
  const basic = renderToStaticMarkup(<PrivacyOptions {...controls} section="privacy" />);
  expect(basic).toContain('允许 AI 看图');
  expect(basic).not.toMatch(/Ollama|CLI|MCP|stdio|JSON|127\.0\.0\.1|嵌入模型|回环/);
  const advanced = renderToStaticMarkup(<PrivacyOptions {...controls} section="search" />);
  expect(advanced).toContain('ollama pull bge-m3');
  expect(advanced).toContain('内置本地关键词检索');
  expect(advanced).toContain('重新检测');
});

it('uses actual installation, preserving spaces and quotes in both command and JSON', () => {
  const command = "Nai Wa/Student's copy/奶蛙.exe";
  const args = ['mcp', '--data-dir', 'sample library'];
  const { prompt, examples } = setupInstructions({ command, args, tools: 9, custom_data_dir: true }, 'zh');
  expect(prompt).toContain(command);
  expect(prompt).toContain('list_courses');
  expect(prompt).toContain(JSON.stringify(args));
  expect(examples[0][1]).toContain("codex mcp add naiwa-coach -- 'Nai Wa/Student''s copy/奶蛙.exe' mcp --data-dir 'sample library'");
  expect(examples[1][1]).toContain('claude mcp add');
  expect(examples[2][1]).toStartWith("& '");
  expect(JSON.parse(examples[3][1]).mcpServers['naiwa-coach']).toEqual({ command, args });
});

it('shares only review fields and never infers a missing answer or reference', () => {
  const data = { course: 'hidden-course', source: 'private-path', question: '3 × 5', answer: '12', mistake: '计算错误' };
  const text = studyPrompt(data, 'zh');
  expect(text).toContain('【我的作答】\n12');
  expect(text).toContain('计算错误');
  expect(text).not.toMatch(/参考答案|hidden-course|private-path|MCP/);
  expect(studyPrompt({ ...data, reference: '15', answer: '' }, 'zh')).toContain('没有书面作答');
});
