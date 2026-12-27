import { useEffect, useState } from 'react';
import {
  Asterisk, Check, Cloud, Diamond, Flower2, KeyRound, Loader2, LockKeyhole,
  Route, Sparkles, Waves, Zap, type LucideIcon,
} from 'lucide-react';
import { studyApi } from '@/lib/api';
import type { Lang, ProviderPresetsResponse, SettingsConfig } from '@/lib/types';
import { SectionTitle } from './Panel';
import { toast } from '@/components/ui/sonner';

const marks: Record<string, LucideIcon> = {
  openai: Flower2, deepseek: Waves, anthropic: Asterisk, doubao: Cloud,
  qwen: Diamond, gemini: Sparkles, openrouter: Route, groq: Zap,
};

export function ProviderQuickSetup({
  lang,
  disabled,
  onConfigured,
}: {
  lang: Lang;
  disabled: boolean;
  onConfigured: (updated: SettingsConfig) => void;
}) {
  const zh = lang === 'zh';
  const [apiKey, setApiKey] = useState('');
  const [presetInfo, setPresetInfo] = useState<ProviderPresetsResponse | null>(null);
  const [selection, setSelection] = useState<{ key: string; preset: string }>({ key: '', preset: '' });
  const [identifiedKey, setIdentifiedKey] = useState('');
  const [modelOverride, setModelOverride] = useState('');
  const [identifyError, setIdentifyError] = useState('');
  const [saving, setSaving] = useState(false);
  const key = apiKey.trim();
  const identifying = key !== identifiedKey;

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
          if (current) setIdentifyError(zh ? '无法识别此密钥。请检查格式后重试。' : 'Unable to identify this key. Check its format and try again.');
        })
        .finally(() => { if (current) setIdentifiedKey(key); });
    }, key ? 180 : 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [key, zh]);

  const presets = presetInfo?.presets ?? [];
  const detected = key && !identifying && !identifyError ? presetInfo?.detected : null;
  const picked = selection.key === key ? selection.preset : '';
  const activePreset = presets.find(p => p.id === (detected || picked));
  const needsSelection = Boolean(key && !identifying && !identifyError && !activePreset);
  const model = modelOverride || activePreset?.model || '';

  async function handleConfigure() {
    if (!key || saving || identifying || identifyError || !activePreset) return;
    setSaving(true);
    try {
      const updated = await studyApi.configureProvider({
        api_key: key,
        preset: activePreset.id,
        ...(model.trim() ? { model: model.trim() } : {}),
      });
      setApiKey('');
      setSelection({ key: '', preset: '' });
      setModelOverride('');
      onConfigured(updated);
      toast.success(zh ? '服务商已配置并启用' : 'Provider configured');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="nw-form-card nw-provider" data-testid="provider-quick-setup">
      <SectionTitle icon={KeyRound}>{zh ? '快速连接模型' : 'Quick model setup'}</SectionTitle>
      <p className="nw-form-help">
        {zh
          ? '粘贴密钥后，奶蛙会在本机识别服务商。保存前请核对模型和服务地址。'
          : 'NaiWa checks the key prefix locally. Confirm the model and endpoint before saving.'}
      </p>
      <label className="nw-form-field">
        <span className="nw-form-row">
          API Key
          <span className="nw-provider-status" role="status">
            {identifying ? <><Loader2 size={14} className="animate-spin" />{zh ? '正在识别…' : 'Identifying…'}</>
              : detected && activePreset ? <span data-testid="provider-auto-detected">
                <Check size={14} aria-hidden />
                {zh ? `已识别 ${activePreset.name}` : `Detected ${activePreset.name}`}
              </span> : <><LockKeyhole size={13} aria-hidden />{zh ? '本机识别' : 'Local detection'}</>}
          </span>
        </span>
        <input
          type="password"
          aria-label="API Key"
          autoComplete="new-password"
          spellCheck={false}
          data-testid="quick-provider-key"
          className="nw-form-input nw-form-code"
          disabled={disabled || saving}
          value={apiKey}
          placeholder={zh ? '粘贴 API Key' : 'Paste API key'}
          onChange={e => {
            const next = e.target.value;
            setApiKey(next);
            if (next.trim() !== key) {
              setSelection({ key: '', preset: '' });
              setModelOverride('');
            }
          }}
        />
      </label>

      {needsSelection && (
        <p className="nw-form-note" role="status" data-testid="provider-needs-selection">
          {zh ? '此前缀无法唯一匹配，请选择你使用的服务商。' : 'This prefix has no unique match. Choose your provider.'}
        </p>
      )}

      {!identifying && identifyError && <p className="nw-form-note danger" role="alert">{identifyError}</p>}

      {presets.length > 0 && (
        <div className="nw-provider-choices" role="group" aria-label={zh ? '选择服务商' : 'Choose provider'}>
          {presets.map(p => {
            const selected = activePreset?.id === p.id;
            const Mark = selected ? Check : marks[p.id] ?? Sparkles;
            const name = !zh && p.id === 'doubao' ? 'Doubao · Volcengine'
              : !zh && p.id === 'qwen' ? 'Qwen · Beijing' : p.name;
            return (
              <button
                key={p.id}
                type="button"
                className="nw-form-button"
                data-testid={`provider-preset-${p.id}`}
                aria-pressed={selected}
                aria-label={name}
                title={name}
                disabled={disabled || saving || identifying || Boolean(detected && detected !== p.id)}
                onClick={() => {
                  setSelection({ key, preset: p.id });
                  setModelOverride('');
                }}
              >
                <Mark aria-hidden size={16} />
                {name.split(' · ')[0]}
              </button>
            );
          })}
        </div>
      )}

      {activePreset && (
        <div className="nw-provider-target">
          <label className="nw-form-field">
            <span>{zh ? '默认模型（可修改）' : 'Model (optional override)'}</span>
            <input
              type="text"
              className="nw-form-input nw-form-code"
              value={model}
              disabled={disabled || saving || identifying}
              onChange={e => setModelOverride(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="nw-form-button primary"
            data-testid="quick-provider-save"
            disabled={disabled || saving || !key || identifying || Boolean(identifyError)}
            onClick={() => void handleConfigure()}
          >
            {saving ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
            {zh ? '保存并启用服务商' : 'Save & enable'}
          </button>
          <p className="nw-form-help nw-form-code">{activePreset.base_url}</p>
        </div>
      )}
    </section>
  );
}
