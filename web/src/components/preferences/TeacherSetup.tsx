import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, CircleCheck, Cloud, HardDrive, Monitor, Radio, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { apiPost, type TeacherConnection } from '@/lib/api';
import { MASCOT_ASSETS } from '@/lib/assets';
import type { DoctorEntry, DoctorResult, Lang, SettingsConfig } from '@/lib/types';
import {
  deriveTeacherConnection,
  describeConnectionStates,
  detectedModels,
  localProviders,
  providerInfo,
  toolName,
  teacherDestination,
  teacherStatus,
  type TeacherSettingsLike,
} from '@/lib/teacherSetup';
import { toast } from '@/components/ui/sonner';
import { ConnectionRecovery } from './ConnectionRecovery';
import { ConnectionActions } from './ConnectionActions';
import { ModelWithEffort, useModelEffort } from './ModelWithEffort';
import { installed, RecommendedTools } from './LocalSetupGuide';
import { ProviderQuickSetup } from './ProviderQuickSetup';
import { SectionTitle } from './Panel';
import { roleIsCustom } from './modelPrivacy';
import '@/styles/teacher-setup.css';

type Props = {
  settings: TeacherSettingsLike;
  report: DoctorResult | null;
  lang: Lang;
  disabled: boolean;
  onConfigured: (settings: SettingsConfig) => void;
  onAdvanced: () => void;
  onLocalGuide: () => void;
  onRoles?: () => void;
  onSavingChange?: (saving: boolean) => void;
  onVerified?: (provider: string) => void;
  onConnection?: (connection: TeacherConnection) => void;
  onRescan?: () => Promise<void>;
  scanning?: boolean;
};

export function TeacherSetup({
  settings, report, lang, disabled, onConfigured, onAdvanced, onLocalGuide, onRoles, onSavingChange, onVerified,
  onConnection, onRescan, scanning,
}: Props) {
  const zh = lang === 'zh';
  const teacher = teacherStatus(settings, report, lang);
  const index = teacherStatus(settings, report, lang, 'index');
  const hasOverrides = roleIsCustom(settings, 'reasoning') || roleIsCustom(settings, 'index');
  const usesTool = [teacher, index].some(({ provider }) => !['openai', 'anthropic', 'local', 'offline'].includes(provider));
  const found = localProviders.filter(id => installed(report, id));
  const available = localProviders.filter(provider => {
    const info = providerInfo(report, provider);
    if (provider === 'local') return info?.running || info?.available;
    return info?.available && info.auth_status !== 'unauthenticated'
      && !info.skipped;
  });
  const [device, setDevice] = useState(() => localProviders.some(id => id === settings.core));
  const [selection, setSelection] = useState(settings.core);
  const local = available.find(id => id === selection)
    ?? available.find(id => id !== 'local' || detectedModels(providerInfo(report, id)).length) ?? available[0];
  const source = local === 'local' ? settings.local_url : settings[`${local}_path`];
  const sourceKey = JSON.stringify([local, source]);
  const [refreshed, setRefreshed] = useState<Record<string, DoctorEntry>>({});
  const info = refreshed[sourceKey] ?? providerInfo(report, local);
  const [model, setModel] = useState<{ provider: string; value: string } | null>(null);
  const value = model && model.provider === local ? model.value : local === settings.core ? settings.core_model ?? '' : '';
  const defaultModel = detectedModels(info)[0] || '';
  const choice = value.trim() || defaultModel;
  const effort = useModelEffort(local, choice, info, settings, source);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const summary = useRef<HTMLElement>(null);
  const locked = disabled || saving;
  const [liveConn, setLiveConn] = useState<TeacherConnection | null>(null);
  const connection = deriveTeacherConnection(settings, report, 'reasoning', liveConn ?? settings.connection ?? null);
  const dimensions = connection && connection.provider !== 'offline' ? describeConnectionStates(connection, lang) : [];
  const ready = teacher.ready;
  const login = providerInfo(report, teacher.provider)?.auth_status === 'unauthenticated'
    || connection?.last_error === 'not_signed_in';

  useEffect(() => {
    setModel(null);
    setSelection(settings.core);
    setSaveError(null);
    setLiveConn(null);
  }, [settings]);

  const handleConnectionUpdate = (conn: TeacherConnection) => {
    setLiveConn(conn);
    onConnection?.(conn);
  };

  function savingChange(next: boolean) {
    setSaving(next);
    onSavingChange?.(next);
  }
  function configured(updated: SettingsConfig) {
    onConfigured(updated);
    setModel(null);
    setSelection(updated.core);
    setDevice(localProviders.some(provider => provider === updated.core));
    summary.current?.scrollIntoView({ block: 'nearest' });
  }
  async function saveDevice() {
    if (locked || !local || !info?.available || (local === 'local' && !choice)) return;
    savingChange(true);
    setSaveError(null);
    try {
      const updated = await apiPost<SettingsConfig>('save', {
        values: { ...effort.draft, light: local, light_model: effort.draft.core_model, light_effort: '' },
      });
      configured(updated);
      if (updated.core !== local || (updated.core_effort || '') !== effort.draft.core_effort) {
        toast.warning(zh ? '部分设置未生效，请核对当前服务。' : 'Some changes did not apply. Check the current service.');
      } else toast.success(zh ? '已保存' : 'Saved');
    } catch (error) {
      setSaveError(error);
    } finally {
      savingChange(false);
    }
  }

  return (
    <>
      <section ref={summary} className="nw-form-card nw-teacher-status" data-testid="teacher-status">
        <div className="nw-teacher-lead">
          <div>
            <h3 role="status" data-ready={ready || undefined}>
              {ready
                ? <CircleCheck size={18} aria-hidden /> : <Radio size={18} aria-hidden />}
              {teacher.status}
            </h3>
            <p className="nw-form-help"><HardDrive size={14} aria-hidden />
              {zh ? '课程资料和学习记录保存在本机。' : 'Course files and study progress are stored on this device.'}
            </p>
            {teacher.provider === 'offline'
              ? <p>{zh ? '不连接也能看课、做基础复习。' : 'You can read and review without AI.'}</p>
              : <p>{zh ? '对话和相关资料片段由 ' : 'Chats and related excerpts go to '}
                <strong><bdi>{teacher.destination}</bdi></strong>{zh ? ' 处理。' : '.'}</p>}
            {teacher.destination !== index.destination && (index.provider === 'offline'
              ? <p>{zh ? '整理课程时不使用 AI。' : 'AI is off for course preparation.'}</p>
              : <p>{zh ? '整理课程使用 ' : 'Course preparation uses '}
                <strong><bdi>{index.destination}</bdi></strong></p>)}
            {usesTool && <p className="nw-form-help">{zh
              ? '电脑上的工具也可能将内容发送到登录账号所用的在线服务。'
              : 'Tools on this computer may forward content to the online service you signed in to.'}</p>}
          </div>
          <img alt="" src={ready ? MASCOT_ASSETS.cheer : MASCOT_ASSETS.thinking} />
        </div>
        {dimensions.length > 0 && (
          <div className="nw-sheet nw-conn-matrix" data-testid="teacher-connection-matrix" aria-label={zh ? '连接五项状态' : '5-state connection status'}>
            {dimensions.map(dim => (
              <div key={dim.key} className="nw-conn-row" data-testid={`conn-state-${dim.key}`}>
                <span className="nw-conn-dot" data-state={dim.state} aria-hidden="true" />
                <span className="nw-conn-label">{dim.label}</span>
                <span className="nw-conn-badge" data-state={dim.state}>{dim.detail}</span>
              </div>
            ))}
          </div>
        )}
        {teacher.configured && (
          <div className="nw-teacher-test">
            <ConnectionActions lang={lang} draft={settings} role="reasoning" testId="test-teacher"
              label={zh ? '测试已保存的老师' : 'Test saved teacher'} onVerified={onVerified}
              onConnection={handleConnectionUpdate} disabled={locked} />
            <small>{zh ? '只发一句测试消息，不带课件。服务商可能收费。'
              : 'Sends a short test message without course files. Fees may apply.'}</small>
          </div>
        )}
        {login && <button type="button" className="nw-form-button" onClick={onLocalGuide} disabled={locked}>
          {zh ? '重新登录' : 'Sign in again'}<ArrowRight size={15} aria-hidden />
        </button>}
        {hasOverrides && (
          <div className="nw-teacher-test">
            <small>{zh ? '讲课或整理课程已有单独设置，优先于下方选择。'
              : 'Separate tutor or course preparation settings take precedence.'}</small>
            <button className="nw-form-button plain" type="button" onClick={onRoles ?? onAdvanced} disabled={locked}>
              {zh ? '检查分工' : 'Check assignments'}<ArrowRight size={14} aria-hidden />
            </button>
          </div>
        )}
      </section>
      <div className="nw-teacher-paths" role="group" aria-label={zh ? '连接方式' : 'Connection options'}>
        <button type="button" disabled={locked} aria-pressed={!device} onClick={() => setDevice(false)}
          data-testid="teacher-online">
          <Cloud size={19} aria-hidden />
          <span>{zh ? '在线服务' : 'Online'}<small>{zh ? '推荐 · 免安装' : 'Recommended · No install'}</small></span>
        </button>
        <button type="button" disabled={locked} aria-pressed={device} onClick={() => setDevice(true)}
          data-testid="teacher-device">
          <Monitor size={19} aria-hidden />
          <span>{zh ? '这台电脑' : 'This computer'}
            <small>{found.length ? (zh ? `发现 ${found.length} 项` : `${found.length} detected`)
              : (zh ? '进阶 · 安装指南' : 'Advanced · Setup guide')}</small></span>
        </button>
      </div>
      {device ? (
        <section className="nw-form-card" data-unsaved={Boolean(model && value !== (settings.core_model ?? '')) || undefined}>
          <SectionTitle icon={Monitor} action={onRescan && (
            <button type="button" className="nw-form-button" disabled={locked} data-testid="teacher-rescan"
              onClick={() => { setRefreshed({}); void onRescan(); }}>
              <RefreshCw size={15} className={scanning ? 'animate-spin' : ''} aria-hidden />
              {zh ? '重新扫描本机工具' : 'Rescan local tools'}
            </button>
          )}>{zh ? '使用电脑上的工具' : 'Use a tool on this computer'}</SectionTitle>
          {found.filter(id => !available.includes(id)).map(id =>
            <button key={id} type="button" className="nw-form-button" disabled={locked} onClick={onLocalGuide}>
              {toolName(id, lang)}
              <small className="nw-tool-status">{providerInfo(report, id)?.auth_status === 'unauthenticated'
                ? (zh ? '需要登录' : 'Sign in required') : (zh ? '已安装，需检查' : 'Installed, check setup')}</small>
            </button>)}
          {available.length > 0 ? <>
            <div className="nw-form-actions" role="group" aria-label={zh ? '已发现的工具' : 'Detected tools'}>
              {available.map(provider => (
                <button key={provider} type="button" className="nw-form-button" disabled={locked}
                  data-testid={`teacher-tool-${provider}`} aria-pressed={provider === local}
                  onClick={() => { setSelection(provider); setModel(null); setSaveError(null); }}>
                  {provider === local && <Check size={14} aria-hidden />}{toolName(provider, lang)}
                  <small className="nw-tool-status" data-found="true">
                    {providerInfo(report, provider)?.verified ? (zh ? '已验证' : 'Verified') : (zh ? '已安装' : 'Installed')}
                  </small>
                </button>
              ))}
            </div>
            <ModelWithEffort lang={lang} provider={local} info={info} label={zh ? '选择模型（可选）' : 'Model (optional)'}
              effort={effort} effortTestId="teacher-device-effort"
              testId="teacher-device-model" value={value} onChange={next => setModel({ provider: local, value: next })}
              disabled={locked} />
            <ConnectionActions lang={lang} testId="teacher-device-test" disabled={locked} role="core"
              draft={{ ...settings, ...effort.draft }}
              onConnection={handleConnectionUpdate}
              onRefresh={entry => setRefreshed(prev => ({ ...prev, [sourceKey]: entry }))} />
            {local === 'local' && !defaultModel && <p className="nw-form-note">
              {zh ? '尚未检测到对话模型。请先安装一款对话模型，再刷新列表。'
                : 'No chat models detected. Install a chat model, then refresh the list.'}
            </p>}
            <p className="nw-form-help">
              {local === 'local' ? (zh ? `由${teacherDestination(local, choice, '', lang)}处理对话和相关资料片段。`
                : `Chats and relevant excerpts go to ${teacherDestination(local, choice, '', lang)}.`)
                : (zh ? '需要登录后使用。该工具可能将对话和相关资料片段发送到在线服务。'
                  : 'Requires sign-in. This tool may send chats and relevant excerpts to its online service.')}
            </p>
            <small>{zh ? '刷新会查询可用模型。测试只发一句短消息，不带课件，也不会保存。'
              : 'Refresh checks available models. Testing sends one short message without course files and does not save changes.'}</small>
            <button type="button" className="nw-form-button primary" onClick={() => void saveDevice()}
              data-testid="teacher-device-save" disabled={locked || !info?.available || (local === 'local' && !choice)}>
              <Check size={15} aria-hidden />{zh ? `使用 ${toolName(local, lang)}` : `Use ${toolName(local, lang)}`}
            </button>
            {!!saveError && <ConnectionRecovery lang={lang} error={saveError} onRecover={onAdvanced}
              actionLabel={zh ? '检查设置' : 'Check settings'} />}
          </> : <p className="nw-form-help">{zh ? '可以安装一个工具并登录，也可以下载模型在本机使用。'
            : 'Install a tool and sign in, or download a model to use on this computer.'}</p>}
          <div className="nw-form-actions">
            <button className="nw-form-button" type="button" data-testid="teacher-local-guide"
              onClick={onLocalGuide} disabled={locked}>
              {zh ? '安装与登录指南' : 'Installation & sign-in guide'}<ArrowRight size={15} aria-hidden />
            </button>
          </div>
          <RecommendedTools lang={lang} report={report} disabled={locked} lazy />
        </section>
      ) : (
        <ProviderQuickSetup settings={settings} report={report} lang={lang} disabled={locked}
          onConfigured={configured} onConnection={handleConnectionUpdate} onSavingChange={savingChange} />
      )}
      <button type="button" className="nw-form-button plain" disabled={locked} onClick={onAdvanced}
        data-testid="teacher-manual">
        <SlidersHorizontal size={15} aria-hidden />{zh ? '高级设置 · 手动连接' : 'Advanced · Manual connection'}
      </button>
    </>
  );
}
