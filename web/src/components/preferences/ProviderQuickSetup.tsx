import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, KeyRound, Loader2, LockKeyhole } from 'lucide-react';
import { apiPost, studyApi, type TeacherConnection } from '@/lib/api';
import type { DoctorEntry, DoctorResult, Lang, ProviderPresetsResponse, SettingsConfig } from '@/lib/types';
import { recommendedModel, serviceName } from '@/lib/teacherSetup';
import { ConnectionActions } from './ConnectionActions';
import { BrandIcon } from './BrandIcons';
import { CustomEndpoint } from './CustomEndpoint';
import { SectionTitle } from './Panel';
import { ConnectionRecovery } from './ConnectionRecovery';
import { ModelWithEffort, useModelEffort } from './ModelWithEffort';
import { sameEndpoint } from './modelPrivacy';
import { toast } from '@/components/ui/sonner';
import '@/styles/teacher-setup.css';

const keyPages: Record<string, string> = {
  deepseek: 'https://platform.deepseek.com/api_keys',
  doubao: 'https://ark.volcengine.com/region:cn-beijing/apiKey',
  qwen: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key',
  gemini: 'https://aistudio.google.com/apikey',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://platform.claude.com/keys/api-keys',
  openrouter: 'https://openrouter.ai/settings/keys',
  groq: 'https://console.groq.com/keys',
};
const order = Object.keys(keyPages);

const custom = ['openai', 'anthropic'] as const;

export function ProviderQuickSetup({
  lang,
  disabled,
  onConfigured,
  onConnection,
  settings,
  report,
  onSavingChange,
}: {
  lang: Lang;
  disabled: boolean;
  onConfigured: (updated: SettingsConfig) => void;
  onConnection?: (connection: TeacherConnection) => void;
  settings?: SettingsConfig;
  report?: DoctorResult | null;
  onSavingChange?: (saving: boolean) => void;
}) {
  const zh = lang === 'zh';
  const keyField = useRef<HTMLInputElement>(null);
  const [apiKey, setApiKey] = useState('');
  const [presetInfo, setPresetInfo] = useState<ProviderPresetsResponse | null>(null);
  const [selection, setSelection] = useState(() => settings?.core === 'anthropic' ? 'custom-anthropic'
    : settings?.core === 'openai' && settings.custom_openai ? 'custom-openai' : '');
  const protocol = custom.find(name => selection === 'custom-' + name);
  const [identifying, setIdentifying] = useState(false);
  const [modelOverride, setModelOverride] = useState<{ preset: string; value: string } | null>(null);
  const [identifyError, setIdentifyError] = useState('');
  const [retry, setRetry] = useState(0);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [refreshed, setRefreshed] = useState<{ preset: string; info: DoctorEntry }>();
  const key = apiKey.trim();

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      void studyApi.providerPresets(key ? { api_key: key } : {})
        .then(res => {
          if (!current) return;
          setPresetInfo(res);
          setIdentifyError('');
        })
        .catch(() => {
          if (current) setIdentifyError(key
            ? (zh ? '请检查密钥是否完整，包括开头和结尾。' : 'Check that you copied the entire key.')
            : (zh ? '暂时无法读取服务列表。' : 'Could not load the service list.'));
        })
        .finally(() => { if (current) setIdentifying(false); });
    }, key ? 180 : 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [key, zh, retry]);

  const presets = presetInfo?.presets ?? [];
  const detected = key && !identifying && !identifyError ? presetInfo?.detected : null;
  const saved = settings?.has_api_key && !settings.custom_openai && presets.find(p => sameEndpoint(p.base_url, settings.base_url));
  const current = saved && settings?.core === 'openai' ? saved.id : '';
  // Pasting an ambiguous key must never select the previous service implicitly.
  const activePreset = presets.find(p => p.id === (detected || selection || (!key && current)));
  const reuse = !!(saved && !key && activePreset?.id === saved.id);
  const needsSelection = Boolean(key && !identifying && !identifyError && !activePreset);
  const model = modelOverride && modelOverride.preset === activePreset?.id ? modelOverride.value
    : reuse && current ? settings?.core_model ?? '' : '';
  const name = activePreset ? serviceName(activePreset.id, lang) : '';
  const info = refreshed && refreshed.preset === activePreset?.id ? refreshed.info : reuse ? report?.openai : undefined;
  const chosenModel = model.trim() || recommendedModel(info, activePreset);
  const effort = useModelEffort('openai', chosenModel, info, reuse ? settings : undefined, activePreset?.base_url);
  const canConnect = !!(key || reuse) && !disabled && !saving && !identifying && !identifyError;

  async function handleConfigure() {
    if (!canConnect || !activePreset) return;
    setSaving(true);
    onSavingChange?.(true);
    setSaveError(null);
    try {
      const updated = reuse ? await apiPost<SettingsConfig>('save', {
        values: { ...effort.draft, light: 'openai', light_model: chosenModel, light_effort: '' },
      }) : await studyApi.configureProvider({
        api_key: key,
        preset: activePreset.id,
        model: chosenModel,
        core_effort: effort.draft.core_effort,
      });
      setApiKey('');
      setSelection('');
      setModelOverride(null);
      setRefreshed(info && sameEndpoint(updated.base_url, activePreset.base_url)
        ? { preset: activePreset.id, info } : undefined);
      onConfigured(updated);
      if (updated.core !== 'openai' || !updated.has_api_key || updated.core_model !== chosenModel
        || (updated.core_effort || '') !== effort.draft.core_effort
        || !sameEndpoint(updated.base_url, activePreset.base_url)) {
        toast.warning(zh ? '部分设置未生效，请核对当前服务。' : 'Some changes did not apply. Check the current service.');
      } else {
        toast.success(zh ? '已保存' : 'Saved');
      }
    } catch (err) {
      setSaveError(err);
    } finally {
      setSaving(false);
      onSavingChange?.(false);
    }
  }

  return (
    <section className="nw-form-card nw-provider" data-testid="provider-quick-setup"
      data-unsaved={Boolean(apiKey || modelOverride && model !== (settings?.core_model ?? '')) || undefined}>
      <SectionTitle icon={KeyRound}>
        {zh ? '连接在线服务' : 'Connect a service'}
      </SectionTitle>
      <p className="nw-form-help">
        {zh
          ? '选一家服务，到官网创建并复制密钥（API Key），再粘贴到这里。服务商可能按用量收费。'
          : 'Pick a service, create a key on its site and paste it here. Usage fees may apply.'}
      </p>
      <div className="nw-provider-choices" role="group" aria-label={zh ? '选择服务商' : 'Choose provider'}>
          {order.map(id => {
            const p = presets.find(item => item.id === id);
            const selected = activePreset?.id === id;
            const label = serviceName(id, lang);
            return (
              <button key={id} type="button" className="nw-form-button" data-testid={`provider-preset-${id}`}
                aria-pressed={selected} aria-label={label} title={zh && p ? p.name : label}
                disabled={!p || disabled || saving || identifying || Boolean(detected && detected !== id)}
                onClick={() => {
                  if (!selected && selection && key) setApiKey('');
                  setSelection(id);
                  if (!selected) { setModelOverride(null); setRefreshed(undefined); }
                  setSaveError(null);
                }}>
                <BrandIcon id={id} />{label}
              </button>
            );
          })}
          {custom.map(name => {
            const id = 'custom-' + name;
            const protocolName = name === 'openai' ? 'OpenAI' : 'Anthropic';
            return <button key={id} type="button" className="nw-form-button nw-custom-choice"
              data-testid={'provider-' + id} disabled={disabled || saving} aria-pressed={protocol === name}
              onClick={() => {
                setApiKey('');
                setSelection(id);
                setSaveError(null);
                setModelOverride(null);
                setRefreshed(undefined);
              }}>
              <BrandIcon id={id} />
              {zh ? `自定义 ${protocolName} 兼容接口` : `Custom ${protocolName}-compatible`}
            </button>;
          })}
      </div>
      {protocol ? <CustomEndpoint key={protocol} provider={protocol} settings={settings} info={report?.[protocol]} lang={lang}
        disabled={disabled} onConfigured={onConfigured} onSavingChange={onSavingChange} /> : <>
      {activePreset && keyPages[activePreset.id] && (
        <a className="nw-official" href={keyPages[activePreset.id]} target="_blank" rel="noopener noreferrer">
          {zh ? `去 ${activePreset.name} 获取密钥` : `Get a key from ${name}${['qwen', 'doubao'].includes(activePreset.id) ? ' (Beijing)' : ''}`}
          <ArrowUpRight size={15} aria-hidden />
        </a>
      )}
      <label className="nw-form-field">
        <span className="nw-form-row">
          {zh ? '服务密钥' : 'API key'}
          <span className="nw-provider-status" role="status">
            {identifying ? <><Loader2 size={14} className="animate-spin" />{zh ? '正在识别…' : 'Identifying…'}</>
              : detected && activePreset ? <span data-testid="provider-auto-detected">
                <Check size={14} aria-hidden />
                {zh ? `已识别 ${name}` : `Detected ${name}`}
              </span> : <><LockKeyhole size={13} aria-hidden />{zh ? '本机识别' : 'Local detection'}</>}
          </span>
        </span>
        <input
          type="password"
          ref={keyField}
          aria-label="API Key"
          autoComplete="new-password"
          spellCheck={false}
          data-testid="quick-provider-key"
          className="nw-form-input nw-form-code"
          disabled={disabled || saving}
          value={apiKey}
          placeholder={reuse ? (zh ? '已保存，粘贴新密钥可替换' : 'Key saved. Paste to replace') : (zh ? '粘贴 API Key' : 'Paste API key')}
          onChange={e => {
            const next = e.target.value;
            setApiKey(next);
            if (next.trim() !== key) {
              setRefreshed(undefined);
              setIdentifying(true);
              setSaveError(null);
              // Preserve an explicit choice made before the first paste. A replacement
              // key must be identified and confirmed again before it can be saved.
              if (!selection || !next.trim().startsWith(key)) {
                setSelection('');
                setModelOverride(null);
              }
            }
          }}
        />
      </label>

      {needsSelection && (
        <p className="nw-form-note" role="status" data-testid="provider-needs-selection">
          {zh ? '请在上方选择提供这把密钥的服务商。' : 'Choose the service that issued this key above.'}
        </p>
      )}

      {!identifying && identifyError && (
        <div className="nw-form-row nw-form-note warn" role="alert">
          {identifyError}
          <button type="button" className="nw-form-button plain" onClick={() => setRetry(n => n + 1)}>
            {zh ? '重试' : 'Try again'}
          </button>
        </div>
      )}

      {activePreset && (
        <div className="nw-provider-target">
          <ModelWithEffort lang={lang} value={model} provider="openai" effort={effort} effortTestId="quick-provider-effort"
            onChange={next => setModelOverride({ preset: activePreset.id, value: next })}
            info={info} preset={activePreset} testId="quick-provider-model"
            label={zh ? '选择模型（可选）' : 'Model (optional)'} disabled={disabled || saving || identifying} />
          <button
            type="button"
            className="nw-form-button primary"
            data-testid="quick-provider-save"
            disabled={!canConnect}
            onClick={() => void handleConfigure()}
          >
            {saving ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
            {zh ? `使用 ${name}` : `Use ${name}`}
          </button>
          <ConnectionActions lang={lang} testId="quick-provider-test" role="core" disabled={!canConnect}
            draft={{ ...effort.draft, base_url: activePreset.base_url, custom_openai: false,
              timeout: settings?.timeout, ...(reuse ? {} : { api_key: key }) }}
            onConnection={onConnection}
            onRefresh={entry => setRefreshed({ preset: activePreset.id, info: entry })} />
          <p className="nw-form-help">
            {zh ? `刷新和测试只向 ${name} 查询模型或发送一句测试消息，不带课件，不保存密钥。上课时，相关提问和资料片段会发给 ${name}。`
              : `Refresh and Test contact ${name} without course files or saving your key. AI lessons share relevant questions and excerpts with ${name}.`}
          </p>
        </div>
      )}
      {!!saveError && <ConnectionRecovery lang={lang} error={saveError}
        onRecover={() => { setSaveError(null); keyField.current?.focus(); }}
        actionLabel={zh ? '检查设置' : 'Check settings'} />}
      </>}
    </section>
  );
}
