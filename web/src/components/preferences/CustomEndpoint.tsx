import { useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { apiPost } from '@/lib/api';
import type { DoctorEntry, Lang, SettingsConfig } from '@/lib/types';
import { toast } from '@/components/ui/sonner';
import { ConnectionActions } from './ConnectionActions';
import { ConnectionRecovery } from './ConnectionRecovery';
import { ModelWithEffort, useModelEffort } from './ModelWithEffort';
import { customEndpoint, sameEndpoint } from './modelPrivacy';

type Props = {
  provider: 'openai' | 'anthropic';
  lang: Lang;
  settings?: SettingsConfig;
  info?: DoctorEntry;
  disabled: boolean;
  onConfigured: (updated: SettingsConfig) => void;
  onSavingChange?: (saving: boolean) => void;
};

// Keep pasted credentials out of automatic provider detection and remount on
// protocol changes. A saved key can only be reused at the exact saved URL.
export function CustomEndpoint({ provider, settings, info, lang, disabled, onConfigured, onSavingChange }: Props) {
  const zh = lang === 'zh';
  const native = provider === 'anthropic';
  const prefix = 'custom-' + provider;
  const savedUrl = (native ? settings?.anthropic_url : settings?.base_url) || '';
  const hasKey = native ? settings?.has_anthropic_key : settings?.has_api_key;
  const current = settings?.core === provider && (native || settings.custom_openai);
  const [url, setUrl] = useState((native ? hasKey : settings?.custom_openai) ? savedUrl : '');
  const [name, setName] = useState((native ? settings?.anthropic_name : settings?.openai_name) || '');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(current ? settings?.core_model || '' : '');
  const [models, setModels] = useState<DoctorEntry>();
  const [error, setError] = useState<unknown>();
  const [saving, setSaving] = useState(false);
  const address = customEndpoint(url, provider);
  const key = apiKey.trim();
  const reuse = hasKey && !!address && sameEndpoint(address, savedUrl);
  const locked = saving || disabled;
  const canConnect = !locked && !!address && !!(key || reuse);
  const chosen = model.trim();
  const bound = current && reuse && !key;
  const discovered = models ?? (bound ? info : undefined);
  const effort = useModelEffort(provider, chosen, discovered, bound ? settings : undefined, address);
  const target = native ? { anthropic_url: address } : { base_url: address, custom_openai: true };
  const draft = {
    ...target, ...effort.draft, timeout: settings?.timeout,
    ...(key ? native ? { anthropic_api_key: key } : { api_key: key } : {}),
  };

  async function save(clear = false) {
    if (locked || (clear ? !reuse : !canConnect || !chosen)) return;
    setSaving(true);
    onSavingChange?.(true);
    setError(undefined);
    try {
      const updated = await apiPost<SettingsConfig>('save', {
        values: clear ? {} : {
          ...target, [provider + '_name']: name.trim(),
          ...effort.draft, light: provider, light_model: chosen, light_effort: '',
        },
        api_key_provider: provider, api_key_url: address,
        ...(clear || key ? { api_key: clear ? '' : key } : {}),
      });
      setApiKey('');
      setModels(clear ? undefined : discovered);
      onConfigured(updated);
      const active = native ? updated.has_anthropic_key : updated.has_api_key;
      if (clear ? active : !active || updated.core !== provider || updated.core_model !== chosen
        || (updated.core_effort || '') !== effort.draft.core_effort
        || !sameEndpoint(address, (native ? updated.anthropic_url : updated.base_url) || '')) {
        toast.warning(zh ? '部分设置未生效，请核对当前服务。' : 'Check your current service and settings.');
      } else toast.success(clear ? (zh ? '已清除密钥' : 'Key removed') : (zh ? '已保存' : 'Saved'));
    } catch (reason) {
      setError(reason);
    } finally {
      setSaving(false);
      onSavingChange?.(false);
    }
  }

  return (
    <div className="nw-form-stack nw-custom-endpoint" data-testid={prefix + '-form'}
      data-unsaved={Boolean(apiKey || url !== ((native ? hasKey : settings?.custom_openai) ? savedUrl : '') ||
        name !== ((native ? settings?.anthropic_name : settings?.openai_name) || '') ||
        model !== (current ? settings?.core_model || '' : '')) || undefined}>
      <label className="nw-form-field">
        <span>{zh ? '服务地址（Base URL）' : 'Base URL'}</span>
        <input type="url" className="nw-form-input nw-form-code" autoComplete="off" spellCheck={false}
          disabled={locked} data-testid={prefix + '-url'} value={url} placeholder="https://example.com/v1"
          onChange={e => {
            if (customEndpoint(e.target.value, provider) !== address) {
              setApiKey('');
              setModels(undefined);
              setError(undefined);
            }
            setUrl(e.target.value);
          }} />
        {address ? <small><bdi>{address}{native ? '/messages' : '/chat/completions'}</bdi></small>
          : <small>{zh ? '请使用 HTTPS。本机服务也可以填写本机 HTTP 地址。'
            : 'Use HTTPS. HTTP is supported on this device only.'}</small>}
      </label>
      <div className="nw-form-grid">
        <label className="nw-form-field">
          <span>API Key</span>
          <input type="password" autoComplete="new-password" className="nw-form-input nw-form-code"
            disabled={locked || !address} data-testid={prefix + '-key'} value={apiKey} spellCheck={false}
            placeholder={reuse ? (zh ? '已保存，留空沿用' : 'Saved, leave blank to keep') : 'API Key'}
            onChange={e => { setApiKey(e.target.value); setModels(undefined); setError(undefined); }} />
        </label>
        <label className="nw-form-field">
          <span>{zh ? '显示名称（可选）' : 'Display name (optional)'}</span>
          <input className="nw-form-input" autoComplete="off" maxLength={60} data-testid={prefix + '-name'}
            disabled={locked} value={name} onChange={e => setName(e.target.value)} />
        </label>
      </div>
      <ModelWithEffort provider={provider} label={zh ? '模型 ID（Model ID）' : 'Model ID'} testId={prefix + '-model'}
        effort={effort} effortTestId={prefix + '-effort'}
        lang={lang} info={discovered} value={model} onChange={setModel} disabled={locked} required
        placeholder={zh ? '直接输入或从列表选择' : 'Type an ID or choose from the list'} />
      <ConnectionActions draft={draft} lang={lang} role="core" testId={prefix + '-test'}
        onRefresh={setModels} disabled={!canConnect} testDisabled={!chosen}
        refreshLabel={zh ? '拉取模型列表' : 'Fetch model list'} />
      <p className="nw-form-help">{zh
        ? '查询模型和测试只联系上方地址，不发送课程资料。保存后，相关问题和讲义片段会交给该服务。'
        : 'Listing models and testing contact only this address without course data. Lessons share relevant prompts and excerpts.'}</p>
      <div className="nw-form-actions">
        <button type="button" className="nw-form-button primary" data-testid={prefix + '-save'}
          disabled={!canConnect || !chosen} onClick={() => void save()}>
          {saving ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
          {zh ? '保存并使用' : 'Save and use'}
        </button>
        {reuse && !key && <button type="button" className="nw-form-button plain" disabled={locked}
          onClick={() => void save(true)}>{zh ? '清除密钥' : 'Remove key'}</button>}
      </div>
      {!!error && <ConnectionRecovery lang={lang} error={error}
        onRecover={() => { setError(undefined); setApiKey(''); setModels(undefined); }} />}
    </div>
  );
}
