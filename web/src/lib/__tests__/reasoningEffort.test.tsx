import { describe, expect, it } from 'bun:test';
import { useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TeacherSetup } from '../../components/preferences/TeacherSetup';
import { ProviderQuickSetup } from '../../components/preferences/ProviderQuickSetup';
import { ModelWithEffort, useModelEffort } from '../../components/preferences/ModelWithEffort';
import { studyApi } from '../api';
import { connectionTarget } from '../modelConnection';
import { reasoningLevels } from '../teacherSetup';
import type { DoctorEntry, ModelInfo, SettingsConfig } from '../types';

const noop = () => {};
const entry: DoctorEntry = { available: true, security: '', flags: [] };
const settings = {
  core: 'openai', light: 'openai', core_model: 'gpt-5.4', core_effort: 'xhigh',
  base_url: 'https://example.invalid/v1', custom_openai: true, has_api_key: true,
  anthropic_url: 'https://messages.invalid/v1', has_anthropic_key: true,
} as SettingsConfig;
const detail = (id: string, capabilities: Partial<ModelInfo>): ModelInfo =>
  ({ id, source: 'detected', supports_vision: false, ...capabilities });

describe('reasoning effort in quick setup', () => {
  it('respects exact per-model lists, including explicitly empty or unsupported levels', () => {
    const info = { ...entry, effort_levels: ['minimal', 'low', 'medium', 'high', 'xhigh'], model_details: [
      detail('chat', { supported_reasoning_levels: [{ effort: 'high' }, 'low', 'bad', 'low'] }),
      detail('gpt-5.4', { effort_levels: ['high'], supported_reasoning_levels: [] }),
      detail('gpt-5', { supports_effort: false }),
      detail('gpt-5-mini', { effort_levels: [] }),
    ] };
    expect(reasoningLevels('openai', 'chat', info)).toEqual(['low', 'high']);
    for (const model of ['gpt-5.4', 'gpt-5', 'gpt-5-mini', 'plain']) {
      expect(reasoningLevels('openai', model, info)).toEqual([]);
    }
    expect(reasoningLevels('codex', 'custom', { ...entry, effort_levels: ['medium'] })).toEqual(['medium']);
    expect(reasoningLevels('openai', 'plain', { ...entry, models: ['chat'], effort_levels: ['high'] })).toEqual([]);
    expect(reasoningLevels('openai', '', { ...entry, effort_levels: ['medium'] })).toEqual([]);
    expect(reasoningLevels('openai', 'text-embedding', info)).toEqual([]);
  });

  it('applies a new selection immediately and discards it across models, endpoints or capability changes', () => {
    // Keep the hook mounted between the initial selection and the changed draft.
    function Change({ model = 'gpt-5.4', endpoint = 'one', info }: {
      model?: string; endpoint?: string; info?: DoctorEntry;
    }) {
      const [selected, setSelected] = useState(false);
      const effort = useModelEffort('openai', selected ? model : 'gpt-5.4', selected ? info : undefined,
        undefined, selected ? endpoint : 'one');
      if (!selected) {
        effort.onChange('high');
        setSelected(true);
      }
      return <output>{effort.draft.core_effort}</output>;
    }
    expect(renderToStaticMarkup(<Change />)).toBe('<output>high</output>');
    expect(renderToStaticMarkup(<Change model="gpt-5.5" />)).toBe('<output></output>');
    expect(renderToStaticMarkup(<Change endpoint="two" />)).toBe('<output></output>');
    expect(renderToStaticMarkup(<Change info={{ ...entry, effort_levels: ['low'] }} />)).toBe('<output></output>');
    expect(renderToStaticMarkup(<Change info={{ ...entry, effort_levels: ['high'] }} />)).toBe('<output>high</output>');
  });

  it('matches protocol-specific fallback hints before the first model refresh', () => {
    const standard = ['low', 'medium', 'high'];
    for (const id of ['gpt-5', 'openai/gpt-5-nano', 'gpt-5-mini-2025-08-07']) {
      expect(reasoningLevels('openai', id)).toEqual(['minimal', ...standard]);
    }
    expect(reasoningLevels('openai', 'gpt-5.4')).toEqual([...standard, 'xhigh']);
    expect(reasoningLevels('openai', 'gpt-4.1')).toEqual([]);
    expect(reasoningLevels('local', 'gpt-oss:20b')).toEqual(standard);
    expect(reasoningLevels('local', 'qwen3:4b')).toEqual([]);
    expect(reasoningLevels('opencode', 'openai/gpt-5.4')).toEqual([]);
    expect(reasoningLevels('anthropic', 'claude-sonnet-4-5')).toEqual([]);
    expect(reasoningLevels('anthropic', 'claude-sonnet-4-6')).toEqual(standard);
    expect(reasoningLevels('anthropic', 'claude-opus-4-6')).toEqual([...standard, 'max']);
    expect(reasoningLevels('anthropic', 'claude-opus-4-7')).toEqual([...standard, 'xhigh', 'max']);
  });

  it('shows the saved local effort in Chinese and hides the picker if discovery rules it out', () => {
    const render = (effort_levels: string[]) => renderToStaticMarkup(
      <TeacherSetup settings={{ ...settings, core: 'codex' }} disabled={false} lang="zh"
        report={{ codex: { ...entry, model_details: [detail('gpt-5.4', { effort_levels })] } }}
        onConfigured={noop} onAdvanced={noop} onLocalGuide={noop} />,
    );
    const html = render(['minimal', 'low', 'medium', 'high', 'xhigh']);
    expect(html).toContain('teacher-device-effort');
    expect(html).toContain('思考强度');
    expect(html).toContain('>默认</option>');
    expect(html).toContain('>极低</option>');
    expect(html).toContain('value="xhigh" selected="">极高</option>');
    expect(render(['low'])).toContain('value="" selected="">默认</option>');
    expect(render([])).not.toContain('teacher-device-effort');
  });

  it('reuses only the correct saved custom endpoint metadata, with English labels', () => {
    const report = { openai: { ...entry, model_details: [detail('opaque-id', { effort_levels: ['xhigh'] })] } };
    for (const [core, core_model] of [['openai', 'opaque-id'], ['anthropic', 'claude-opus-4-7']]) {
      const html = renderToStaticMarkup(<ProviderQuickSetup settings={{ ...settings, core, core_model }}
        report={report} disabled={false} lang="en" onConfigured={noop} />);
      expect(html).toContain('custom-' + core + '-effort');
      expect(html).toContain('Reasoning effort');
      expect(html).toContain('value="xhigh" selected="">Extra high</option>');
      expect(html.includes('>Maximum</option>')).toBe(core === 'anthropic');
    }
  });

  it('retains just a saved opaque ID level after restart until explicit capability data arrives', () => {
    const saved = { ...settings, core_model: 'unlisted' };
    function Reload({ url = saved.base_url, info }: { url?: string; info?: DoctorEntry }) {
      const effort = useModelEffort('openai', saved.core_model, info, saved, url);
      return <output>{effort.levels.join(',')}/{effort.draft.core_effort}</output>;
    }
    expect(renderToStaticMarkup(<Reload />)).toBe('<output>xhigh/xhigh</output>');
    expect(renderToStaticMarkup(<Reload url="https://another.invalid/v1" />)).toBe('<output>/</output>');
    expect(renderToStaticMarkup(<Reload info={{ ...entry, effort_levels: [] }} />)).toBe('<output>/</output>');
    expect(renderToStaticMarkup(<Reload info={{ ...entry, effort_levels: ['low'] }} />)).toBe('<output>low/</output>');
    expect(renderToStaticMarkup(<Reload info={{ ...entry, supports_effort: false }} />)).toBe('<output>/</output>');
  });

  it('sends the same sanitized preset route to test and configure, without carrying effort to other models', async () => {
    let draft: ReturnType<typeof useModelEffort>['draft'];
    function Preset({ model }: { model: string }) {
      const effort = useModelEffort('openai', model, undefined, settings, settings.base_url);
      draft = effort.draft;
      return <ModelWithEffort lang="en" label="Model" provider="openai" value={model} onChange={noop}
        effort={effort} effortTestId="quick-provider-effort" />;
    }
    expect(renderToStaticMarkup(<Preset model="gpt-5.4" />)).toContain('quick-provider-effort');
    const target = connectionTarget(draft!, 'core');
    expect(target.params.draft).toMatchObject({ core_model: 'gpt-5.4', core_effort: 'xhigh' });
    expect(target.discovery.draft).not.toHaveProperty('core_effort');
    const original = globalThis.fetch;
    try {
      const requests: unknown[] = [];
      globalThis.fetch = (async (_, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return Response.json(settings);
      }) as typeof fetch;
      await studyApi.configureProvider({ preset: 'openai', api_key: 'example',
        model: draft!.core_model, core_effort: draft!.core_effort });
      expect(requests[0]).toMatchObject({ model: 'gpt-5.4', core_effort: 'xhigh' });
    } finally {
      globalThis.fetch = original;
    }
    renderToStaticMarkup(<Preset model="gpt-5.5" />);
    expect(draft!.core_effort).toBe('');
    expect(renderToStaticMarkup(<Preset model="gpt-4.1" />)).not.toContain('quick-provider-effort');
    expect(draft!.core_effort).toBe('');
  });
});
