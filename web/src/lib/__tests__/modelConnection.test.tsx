import { afterEach, describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConnectionActions, ConnectionFeedback } from '../../components/preferences/ConnectionActions';
import { connectionIssue } from '../../components/preferences/ConnectionRecovery';
import { PrivacyOptions, RoleOptions } from '../../components/preferences/ModelRoutes';
import { TeacherSetup } from '../../components/preferences/TeacherSetup';
import { clearRoleOverrides } from '../../components/preferences/modelPrivacy';
import { MockSaveQueue } from '../examDrafts';
import { startDoctorJob, startModelJob } from '../api';
import { connectionTarget, resolveDefaults, responseStatus } from '../modelConnection';
import { detectedEmbeddings, detectedModels, modelOptions, recommendedModel, teacherStatus } from '../teacherSetup';
import type { DoctorEntry, SettingsConfig } from '../types';
import { examTitle } from '../v5Helpers';

const noop = () => {};
const entry: DoctorEntry = { available: true, security: '', flags: [] };
const settings = {
  current_version: '1', codex_path: '', claude_path: '', agy_path: '', doubao_path: '',
  core: 'offline', light: 'offline', core_model: '', light_model: '', ...clearRoleOverrides(),
  timeout: 90, context_limit: 6000, vision: false, has_api_key: true,
  base_url: 'https://api.openai.com/v1', local_url: 'http://127.0.0.1:11434/v1',
} as SettingsConfig;
const nativeFetch = globalThis.fetch;
const nativeSource = globalThis.EventSource;
afterEach(() => {
  globalThis.fetch = nativeFetch;
  globalThis.EventSource = nativeSource;
});

describe('model discovery and draft connections', () => {
  it('offers real alternatives for every tool and uses the detected models first', () => {
    for (const provider of ['agy', 'codex', 'claude', 'doubao', 'local']) {
      const choices = modelOptions(provider, entry, undefined, 'en');
      expect(choices.length).toBeGreaterThanOrEqual(2);
      expect(choices.every(choice => !!choice.id)).toBe(true);
      const live = { ...entry, models: ['current', 'current', 'second', 'bge-m3:latest'] };
      expect(modelOptions(provider, live, undefined, 'en').map(option => option.id)).toEqual(['current', 'second']);
    }
    const preset = { id: 'deepseek', base_url: 'https://api.deepseek.com', model: 'suggestion', name: 'DeepSeek' };
    const live = { ...entry, default_model: 'account', models: ['account'] };
    expect(modelOptions('openai', live, preset, 'zh').map(option => option.id)).toEqual(['account']);
    expect(recommendedModel(live, preset)).toBe('account');
    expect(recommendedModel(entry, preset)).toBe('suggestion');
    expect(modelOptions('openai', entry, undefined, 'zh')).toEqual([]);
    expect(modelOptions('agy', entry, undefined, 'zh').every(option => !option.id.startsWith('codex/'))).toBe(true);
  });

  it('separates bge-m3 and declared embeddings from chat even for embedding-only Ollama', () => {
    const ollama = {
      ...entry, available: false, running: true, models: ['bge-m3:latest', 'custom', 'reranker'],
      embedding_models: ['bge-m3:latest', 'custom'],
    };
    expect(detectedEmbeddings(ollama)).toEqual(['bge-m3:latest', 'custom']);
    expect(detectedModels(ollama)).toEqual([]);
    expect(modelOptions('local', ollama, undefined, 'en').map(option => option.id)).toContain('qwen3:4b');
    const teacher = renderToStaticMarkup(<TeacherSetup settings={{ ...settings, core: 'local' }} report={{ ollama }}
      disabled={false} onConfigured={noop} onAdvanced={noop} onLocalGuide={noop} lang="en" />);
    expect(teacher).toContain('teacher-tool-local');
    expect(teacher).toContain('No chat models detected');
    expect(teacher).not.toContain('bge-m3');
    expect(detectedEmbeddings({ ...entry, embedding_models: [], models: ['bge-m3'] })).toEqual(['bge-m3']);
    const html = renderToStaticMarkup(<PrivacyOptions saved={settings} draft={{ ...settings, embedding_provider: 'local' }}
      report={{ ollama }} lang="en" section="search" update={noop} hasKey onConnections={noop}
      onRefresh={noop} onDetect={noop} detecting={false} />);
    expect(html).toContain('bge-m3:latest');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('data-testid="settings-embedding-refresh"');
    expect(html).not.toContain('ollama pull');
  });

  it('sends only the selected draft target and never writes settings or forwards unrelated keys', async () => {
    const calls: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({ job: String(calls.length) });
    }) as typeof fetch;
    globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
    const draft = { ...settings, core: 'agy', core_model: ' account-agent:low ', core_effort: 'low',
      api_key: 'private-value', agy_path: 'C:\\apps\\agy.exe' };
    const target = connectionTarget(draft, 'core');
    const test = await startModelJob(target.task, target.params, {});
    test.close();
    const refresh = await startDoctorJob({}, {}, target.discovery);
    refresh.close();
    expect(calls).toEqual([
      { action: 'start', operation_id: expect.stringMatching(/^[a-f0-9]{32}$/), task: 'test', role: 'core', draft: {
        core: 'agy', core_model: 'account-agent:low', core_effort: 'low', agy_path: draft.agy_path, timeout: 90,
      } },
      { action: 'doctor', provider: 'agy', draft: { agy_path: draft.agy_path } },
    ]);
    expect(draft.core_model).toBe(' account-agent:low ');
    expect(JSON.stringify(calls)).not.toContain('private-value');
  });

  it('distinguishes a new API key, clearing a key and reusing the URL-bound key', () => {
    const cloud = { ...settings, core: 'openai', core_model: 'chat' };
    expect(connectionTarget(cloud, 'core').discovery.draft).toEqual({ base_url: cloud.base_url });
    for (const api_key of ['', 'new-key']) {
      const target = connectionTarget({ ...cloud, api_key }, 'core');
      expect(target.params.draft).toMatchObject({ core_model: 'chat', api_key, base_url: cloud.base_url });
      expect(target.discovery.draft).toEqual({ api_key, base_url: cloud.base_url });
    }
    const light = connectionTarget({ ...cloud, light: 'local', light_model: 'qwen3', api_key: 'private' }, 'light');
    expect(light.task).toBe('test_light');
    expect(light.params.draft).toMatchObject({ light: 'local', light_model: 'qwen3', local_url: cloud.local_url });
    expect(JSON.stringify(light)).not.toContain('private');
  });

  it('keeps empty same-provider overrides inherited and resolves new API or local defaults for both test and save', () => {
    const draft = { ...settings, core: 'local', index_provider: 'openai', reasoning_provider: 'local' };
    const next = resolveDefaults(draft, settings, {
      openai: { ...entry, models: ['chat'] }, ollama: { ...entry, models: ['bge-m3', 'local-chat'] },
    });
    expect(next).toMatchObject({ core_model: 'local-chat', index_model: 'chat', reasoning_model: '' });
    expect(draft.core_model).toBe('');
    for (const role of ['reasoning', 'index', 'vision', 'auxiliary'] as const) {
      const request = connectionTarget(next, role);
      expect(request.task).toBe('test_teacher');
      expect(request.params.role).toBe(role);
      expect(request.provider).toBe(role === 'index' ? 'openai' : 'local');
      expect(request.params.draft[role + '_model']).toBe(next[role + '_model']);
    }
  });

  it('offers refresh and test beside both selectors and all four inherited roles in both languages', () => {
    const draft = { ...settings, core: 'agy', light: 'codex', core_model: 'custom-agent' };
    const report = { agy: { ...entry, models: ['custom-agent'] } };
    for (const lang of ['zh', 'en'] as const) {
      const props = { lang, draft, report, saved: settings, update: noop, onRefresh: noop };
      const html = renderToStaticMarkup(<>
        <TeacherSetup lang={lang} settings={draft} disabled={false} onConfigured={noop} onAdvanced={noop}
          onLocalGuide={noop} report={report} />
        <PrivacyOptions {...props} hasKey onConnections={noop} section="models" onDetect={noop} detecting={false} />
        <RoleOptions {...props} />
      </>);
      expect(html).toContain(lang === 'zh' ? '测试连接' : 'Test connection');
      expect(html).toContain(lang === 'zh' ? '刷新模型' : 'Refresh models');
      expect(html).toContain('teacher-device-test');
      for (const role of ['core', 'light', 'index', 'vision', 'reasoning', 'auxiliary']) {
        expect(html).toContain('data-testid="settings-test-' + role + '"');
        expect(html).toContain('data-testid="settings-test-' + role + '-refresh"');
      }
    }
    const secret = 'test-private-secret';
    const html = renderToStaticMarkup(<ConnectionActions role="core" testId="online" lang="en"
      draft={{ ...settings, core: 'openai', api_key: secret }} onRefresh={noop} />);
    expect(html).not.toContain(secret);
  });

  it('uses the responding model and latency, distinguishing requested models from reported ones', () => {
    const reply = { provider: 'agy', model: 'account/real:low', text: 'OK', latency_ms: 321 };
    const feedback = renderToStaticMarkup(<ConnectionFeedback lang="en"
      status={responseStatus({ ...reply, model_source: 'reported' }, 'agy', 678)} />);
    expect(feedback).toContain('Connected · 321 ms · account/real:low');
    expect(feedback).toContain('nw-connection-success');
    const fallback = renderToStaticMarkup(<ConnectionFeedback lang="en"
      status={responseStatus({ ...reply, model_source: 'requested' }, 'agy', 678)} />);
    expect(fallback).toContain('Requested account/real:low');
    expect(responseStatus({ ...reply, cache_hit: true }, 'agy', 678).ok).toBe(false);
    expect(responseStatus(reply, 'local', 678).ok).toBe(false);
    expect(responseStatus(undefined, 'agy', 0).ok).toBe(false);
    const config = { ...settings, core: 'agy', core_model: 'first', reasoning_model: 'second' };
    const report = { agy: { ...entry, verified: true, verified_model: 'second' } };
    expect(teacherStatus(config, report, 'en').ready).toBe(true);
    expect(teacherStatus(config, report, 'en', 'core').ready).toBe(false);
  });

  it('classifies failures in plain language and renders only safe diagnostics', () => {
    for (const [error_code, kind] of Object.entries({
      not_installed: 'tool', not_signed_in: 'login', quota: 'quota', auth: 'key',
      timeout: 'timeout', model_not_found: 'model', network: 'network', rate_limited: 'busy',
    })) {
      const warning = 'C:\\private\\notes sk-secret-key';
      const status = responseStatus({ provider: 'offline', error_code, warning, diagnostic: warning }, 'agy', 456);
      const issue = connectionIssue(error_code, 'en');
      expect(issue.kind).toBe(kind);
      const html = renderToStaticMarkup(<ConnectionFeedback lang="en" status={status} />);
      expect(html).toContain(issue.title);
      expect(html).toContain('<details>');
      expect(html).toContain('456 ms');
      expect(html).not.toMatch(/private|sk-secret/);
    }
  });
});

describe('mock exam display and saving', () => {
  it('localizes only the default title when reopening old reports', () => {
    expect(examTitle('模拟考试', 'en')).toBe('Mock exam');
    expect(examTitle('', 'en')).toBe('Mock exam');
    expect(examTitle(null, 'zh')).toBe('模拟考试');
    expect(examTitle('模拟考试 · 算法', 'en')).toBe('模拟考试 · 算法');
  });

  it('keeps a failed answer attached to a later flag edit and waits for the final write', async () => {
    const writes: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_, init) => {
      writes.push(JSON.parse(String(init?.body)));
      return writes.length === 1 ? Response.json({ error: 'Interrupted' }, { status: 500 })
        : Response.json({ exam_id: 7, item_id: 1, revision: writes.length - 1 });
    }) as typeof fetch;
    const item = { course: 'Demo', exam_id: 7, item_id: 1 };
    const queue = new MockSaveQueue(0);
    const one = queue.enqueue({ ...item, student_answer: 'B' });
    const flush = queue.flush();
    const two = queue.enqueue({ ...item, flagged: true });
    expect(await one).toBe(false);
    expect((await flush).ok).toBe(true);
    expect(await two).toBe(true);
    expect(writes[1]).toMatchObject({ student_answer: 'B', flagged: true, revision: 0 });
    expect(queue.getRevision()).toBe(1);
  });

  it('refuses to advance the exam revision on a response for a different item', async () => {
    globalThis.fetch = (async () => Response.json({ exam_id: 7, item_id: 2, revision: 1 })) as typeof fetch;
    const queue = new MockSaveQueue(0);
    expect(await queue.enqueue({ course: 'Demo', exam_id: 7, item_id: 1, student_answer: 'C' })).toBe(false);
    expect(queue.getRevision()).toBe(0);
    expect(await queue.flush()).toEqual({ ok: false, failedItemIds: [1] });
  });
});

describe('workflow error codes', () => {
  it('uses structured failures before message fragments and redacts diagnostics', () => {
    const warnings = ['Model JSON parsing failed', '模型回复解析失败', 'HTTP 404', 'C:/Users/private sk-secret'];
    for (const [error_code, kind] of Object.entries({
      schema_parse: 'schema', cli_protocol: 'protocol', transport: 'network', vision_unsupported: 'vision',
      model_not_found: 'model', timeout: 'timeout', auth: 'key', rate_limit: 'busy', quota: 'quota',
    })) {
      for (const message of warnings) {
        const issue = connectionIssue({ error_code, message }, 'zh');
        expect(issue.kind).toBe(kind);
        expect(connectionIssue({ payload: { error_code } }, 'en').kind).toBe(kind);
        expect(JSON.stringify(issue)).not.toContain('private');
        expect(connectionIssue(message, 'en', error_code).kind).toBe(kind);
      }
    }
    for (const message of warnings) expect(connectionIssue(message, 'zh').kind).not.toBe('model');
  });
});
