import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, CircleCheck, Cloud, HardDrive, Loader2, Monitor, Radio, SlidersHorizontal } from 'lucide-react';
import { apiPost, startModelJob } from '@/lib/api';
import { MASCOT_ASSETS } from '@/lib/assets';
import type { DoctorResult, Lang, ModelJobResult, SettingsConfig } from '@/lib/types';
import {
  detectedModels, localProviders, providerInfo, serviceName, teacherDestination, teacherStatus, teacherTestPassed,
} from '@/lib/teacherSetup';
import { toast } from '@/components/ui/sonner';
import { ConnectionRecovery, connectionIssue } from './ConnectionRecovery';
import { ModelCombobox } from './ModelCombobox';
import { ProviderQuickSetup } from './ProviderQuickSetup';
import { SectionTitle } from './Panel';
import { roleIsCustom } from './modelPrivacy';
import '@/styles/teacher-setup.css';

type Props = {
  settings: SettingsConfig;
  report: DoctorResult | null;
  lang: Lang;
  disabled: boolean;
  onConfigured: (settings: SettingsConfig) => void;
  onAdvanced: () => void;
  onLocalGuide: () => void;
  onRoles?: () => void;
  onSavingChange?: (saving: boolean) => void;
  onVerified?: (provider: string) => void;
};

export function TeacherSetup({
  settings, report, lang, disabled, onConfigured, onAdvanced, onLocalGuide, onRoles, onSavingChange, onVerified,
}: Props) {
  const zh = lang === 'zh';
  const teacher = teacherStatus(settings, report, lang);
  const index = teacherStatus(settings, report, lang, 'index');
  const hasOverrides = roleIsCustom(settings, 'reasoning') || roleIsCustom(settings, 'index');
  const usesTool = [teacher, index].some(({ provider }) => !['openai', 'local', 'offline'].includes(provider));
  const available = localProviders.filter(provider => {
    const info = providerInfo(report, provider);
    return info?.available && info.auth_status !== 'unauthenticated'
      && (provider !== 'local' || detectedModels(info).length > 0);
  });
  const [device, setDevice] = useState(() => localProviders.some(id => id === settings.core));
  const [selection, setSelection] = useState(settings.core);
  const local = available.find(id => id === selection) ?? available[0];
  const info = providerInfo(report, local);
  const [model, setModel] = useState<{ provider: string; value: string } | null>(null);
  const value = model && model.provider === local ? model.value : local === settings.core ? settings.core_model : '';
  const defaultModel = detectedModels(info)[0] || '';
  const choice = value.trim() || defaultModel;
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState(false);
  const [testError, setTestError] = useState<unknown>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const controller = useRef<AbortController | null>(null);
  const summary = useRef<HTMLElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const locked = disabled || saving || testing;
  const ready = !testError && (tested || teacher.ready);
  const login = providerInfo(report, teacher.provider)?.auth_status === 'unauthenticated'
    || (!!testError && connectionIssue(testError, lang).kind === 'login');

  useEffect(() => {
    setTested(false);
    setTesting(false);
    setTestError(null);
    setSaveError(null);
    return () => {
      controller.current?.abort();
      controller.current = null;
    };
  }, [settings]);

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
        values: { core: local, light: local, core_model: choice, light_model: choice, core_effort: '', light_effort: '' },
      });
      configured(updated);
      if (updated.core !== local) {
        toast.warning(zh ? '服务没有切换，请核对当前设置。' : 'The service did not change. Check your settings.');
      } else toast.success(zh ? '已保存，可测试连接' : 'Saved. You can now test the connection.');
    } catch (error) {
      setSaveError(error);
    } finally {
      savingChange(false);
    }
  }
  async function test() {
    if (locked || controller.current || !teacher.configured) return;
    const job = new AbortController();
    controller.current = job;
    setTesting(true);
    setTested(false);
    setTestError(null);
    function finish(error?: unknown, cancelled = false) {
      if (job.signal.aborted || job !== controller.current) return;
      controller.current = null;
      setTesting(false);
      if (cancelled) return;
      setTested(!error);
      setTestError(error || null);
      onVerified?.(error ? '' : teacher.provider);
    }
    try {
      await startModelJob<ModelJobResult>('test_teacher', {}, {
        onDone: result => {
          if (result && teacherTestPassed(result, teacher.provider)) finish();
          else finish(result?.error || result?.warning || 'No usable response');
        },
        onError: error => finish(error),
        onCancelled: () => finish(undefined, true),
      }, { signal: job.signal });
    } catch (error) {
      finish(error || 'No usable response');
    }
  }

  return (
    <>
      <section ref={summary} className="nw-form-card nw-teacher-status" data-testid="teacher-status">
        <div className="nw-teacher-lead">
          <div>
            <h3 role="status" data-ready={ready || undefined}>
              {testing ? <Loader2 className="animate-spin" size={18} aria-hidden /> : ready
                ? <CircleCheck size={18} aria-hidden /> : <Radio size={18} aria-hidden />}
              {testing ? (zh ? '正在联系 AI 老师…' : 'Contacting your tutor…')
                : login ? (zh ? '需要登录' : 'Sign in required')
                  : testError ? (zh ? '连接未成功' : 'Connection failed')
                    : ready ? (zh ? '已就绪' : 'Ready') : teacher.status}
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
        {teacher.configured && (
          <div className="nw-teacher-test">
            <button type="button" className="nw-form-button" disabled={locked} data-testid="test-teacher"
              onClick={() => void test()}>
              {zh ? '测试连接' : 'Test connection'}
            </button>
            <small>{zh ? '只发一句测试消息，不带课件。服务商可能收费。'
              : 'Sends a short test message without course files. Fees may apply.'}</small>
          </div>
        )}
        {login && !testError && <button type="button" className="nw-form-button" onClick={onLocalGuide} disabled={locked}>
          {zh ? '重新登录' : 'Sign in again'}<ArrowRight size={15} aria-hidden />
        </button>}
        {!!testError && <ConnectionRecovery lang={lang} error={testError} onRecover={login ? onLocalGuide
          : () => { setDevice(false); options.current?.scrollIntoView({ block: 'start' }); }} />}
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
      <div ref={options} className="nw-teacher-paths" role="group" aria-label={zh ? '连接方式' : 'Connection options'}>
        <button type="button" disabled={locked} aria-pressed={!device} onClick={() => setDevice(false)}
          data-testid="teacher-online">
          <Cloud size={19} aria-hidden />
          <span>{zh ? '在线服务' : 'Online'}<small>{zh ? '推荐 · 免安装' : 'Recommended · No install'}</small></span>
        </button>
        <button type="button" disabled={locked} aria-pressed={device} onClick={() => setDevice(true)}
          data-testid="teacher-device">
          <Monitor size={19} aria-hidden />
          <span>{zh ? '这台电脑' : 'This computer'}
            <small>{available.length ? (zh ? `发现 ${available.length} 项` : `${available.length} detected`)
              : (zh ? '进阶 · 安装指南' : 'Advanced · Setup guide')}</small></span>
        </button>
      </div>
      {device ? (
        <section className="nw-form-card">
          <SectionTitle icon={Monitor}>{zh ? '使用电脑上的工具' : 'Use a tool on this computer'}</SectionTitle>
          {available.length > 0 ? <>
            <div className="nw-form-actions" role="group" aria-label={zh ? '已发现的工具' : 'Detected tools'}>
              {available.map(provider => (
                <button key={provider} type="button" className="nw-form-button" disabled={locked}
                  data-testid={`teacher-tool-${provider}`} aria-pressed={provider === local}
                  onClick={() => { setSelection(provider); setModel(null); setSaveError(null); }}>
                  {provider === local && <Check size={14} aria-hidden />}{serviceName(provider, lang)}
                </button>
              ))}
            </div>
            <ModelCombobox lang={lang} provider={local} info={info} label={zh ? '选择模型（可选）' : 'Model (optional)'}
              testId="teacher-device-model" value={value} onChange={next => setModel({ provider: local, value: next })}
              disabled={locked} />
            <p className="nw-form-help">
              {local === 'local' ? (zh ? `由${teacherDestination(local, choice, '', lang)}处理对话和相关资料片段。`
                : `Chats and relevant excerpts go to ${teacherDestination(local, choice, '', lang)}.`)
                : (zh ? '需要登录后使用。该工具可能将对话和相关资料片段发送到在线服务。'
                  : 'Requires sign-in. This tool may send chats and relevant excerpts to its online service.')}
            </p>
            <button type="button" className="nw-form-button primary" onClick={() => void saveDevice()}
              data-testid="teacher-device-save" disabled={locked}>
              <Check size={15} aria-hidden />{zh ? `使用 ${serviceName(local, lang)}` : `Use ${serviceName(local, lang)}`}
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
        </section>
      ) : (
        <ProviderQuickSetup settings={settings} report={report} lang={lang} disabled={locked}
          onConfigured={configured} onSavingChange={savingChange} />
      )}
      <button type="button" className="nw-form-button plain" disabled={locked} onClick={onAdvanced}
        data-testid="teacher-manual">
        <SlidersHorizontal size={15} aria-hidden />{zh ? '高级设置 · 手动连接' : 'Advanced · Manual connection'}
      </button>
    </>
  );
}
