import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, BookOpen, Check, ShieldCheck, Loader2, Smartphone } from 'lucide-react';
import { apiPost, startDoctorJob, studyApi } from '@/lib/api';
import type { DoctorResult, Lang, ModelJobResult, SettingsConfig, ProviderPreset } from '@/lib/types';
import { playSound } from '@/lib/prismSound';
import { VaulDrawerShell } from '@/components/ui/VaulDrawerShell';
import { toast } from '@/components/ui/sonner';
import { ConnectionOptions, copyCommand, type ProbeScope } from './preferences/ConnectionOptions';
import { PrivacyOptions, RoleOptions } from './preferences/ModelRoutes';
import { changedSettings, CLI_NAMES, sameEndpoint, validEndpoint } from './preferences/modelPrivacy';
import type { TeachingTask } from '@/lib/teacher';
import { presetIdForUrl, teacherDestination, teacherStatus } from '@/lib/teacherSetup';
import { TopUtilities, type UtilitiesProps } from './TopUtilities';
import { TeacherSetup } from './preferences/TeacherSetup';
import { AdvancedMenu, type ExpertPage } from './preferences/AdvancedMenu';
import { AutomationSetup } from './preferences/AutomationSetup';
import { LocalSetupGuide } from './preferences/LocalSetupGuide';
import { Panel, SectionTitle } from './preferences/Panel';
import '@/styles/student-settings.css';

interface UpdateResult {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  release_url: string;
  upgrade_cmd: string;
  message?: string;
}

function VersionSection({ version, lang }: { version: string; lang: Lang }) {
  const zh = lang === 'zh';
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<UpdateResult | null>(null);
  const [error, setError] = useState('');

  async function checkUpdate() {
    setChecking(true);
    setResult(null);
    setError('');
    try {
      setResult(await apiPost<UpdateResult>('check_update'));
    } catch {
      setError(zh ? '暂时无法检查新版本，请稍后再试。' : 'Update check unavailable. Try again later.');
    } finally {
      setChecking(false);
    }
  }

  return (
    <section className="nw-form-card">
      <SectionTitle action={
        <button type="button" disabled={checking} onClick={checkUpdate} className="nw-form-button">
          {checking ? (zh ? '正在检查…' : 'Checking…') : (zh ? '检查新版本' : 'Check for updates')}
        </button>
      }>
        NaiWa Coach {version}
      </SectionTitle>
      <div role="status" className="nw-form-help">
        {error || (result?.message && (zh ? result.message : 'Could not get release information from GitHub.')) || (result?.has_update ? (
          <div className="nw-form-stack">
            <div className="nw-form-actions">
              <strong>{zh ? '发现新版本' : 'Update available'} {result.latest_version}</strong>
              <a href={result.release_url} target="_blank" rel="noopener noreferrer" className="text-[var(--accent)] underline">
                GitHub Releases ↗
              </a>
              <button type="button" className="nw-form-button"
                onClick={() => copyCommand(result.upgrade_cmd, zh ? '已复制升级命令' : 'Upgrade command copied', lang)}>
                {zh ? '复制升级命令' : 'Copy upgrade command'}
              </button>
            </div>
            <code className="block select-all">{result.upgrade_cmd}</code>
          </div>
        ) : result ? (zh ? '已是最新版本' : 'You’re up to date')
          : (zh ? '仅在点击检查时连接 GitHub。' : 'Contacts GitHub only when you check.'))}
      </div>
    </section>
  );
}

type SettingsTab = 'teacher' | 'privacy' | 'devices' | 'general' | 'advanced';

export function SettingsDrawer({
  open, onClose, settings, doctor, onDoctorUpdate, onSettingsUpdated, onRunAsyncJob,
  onReplayOnboarding, onOpenLanPairing, onOpenLibrary, lang, appearance, prompt,
}: {
  open: boolean;
  appearance?: Omit<UtilitiesProps, 'lang'>;
  prompt?: TeachingTask | null;
  onClose: () => void;
  settings: SettingsConfig | null;
  doctor: DoctorResult | null;
  onDoctorUpdate: (res: DoctorResult) => void;
  onSettingsUpdated: (s: SettingsConfig) => void;
  onRunAsyncJob: <T>(
    task: string, params: Record<string, unknown>, label: string, onDone?: (result: T) => void,
  ) => Promise<T | null>;
  onReplayOnboarding?: () => void;
  onOpenLanPairing?: () => void;
  onOpenLibrary?: () => void;
  lang: Lang;
}) {
  const zh = lang === 'zh';
  const [tab, setTab] = useState<SettingsTab>('teacher');
  const [expert, setExpert] = useState<ExpertPage>('menu');
  const fields = useRef<HTMLFieldSetElement>(null);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const jump = (page: ExpertPage) => { setTab('advanced'); setExpert(page); };
  useLayoutEffect(() => {
    const page = fields.current?.closest('.nw-form-page');
    if (page) page.scrollTop = 0;
  }, [tab, expert]);
  useEffect(() => {
    if (tab !== 'advanced' || presets.length) return;
    void studyApi.providerPresets().then(r => setPresets(r.presets)).catch(() => {});
  }, [tab, presets.length]);
  const [draft, setDraft] = useState<SettingsConfig | null>(settings);
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probing, setProbing] = useState<ProbeScope | null>(null);
  const [pendingReport, setPendingReport] = useState<DoctorResult | null>(null);
  const [error, setError] = useState('');
  const probeController = useRef<AbortController | null>(null);

  useEffect(() => {
    setTab('teacher');
    setExpert('menu');
    setError('');
    return () => { probeController.current?.abort(); };
  }, [open]);

  useEffect(() => {
    setDraft(settings);
    setApiKey('');
    setClearKey(false);
    setProbing(null);
    setPendingReport(null);
    return () => { probeController.current?.abort(); };
  }, [open, settings]);

  if (!draft || !settings) return null;

  const report = pendingReport ?? doctor;
  const preset = presets.find(p => p.id === presetIdForUrl(draft.base_url));
  const hasKey = !clearKey && (!!apiKey || (settings.has_api_key && sameEndpoint(draft.base_url, settings.base_url)));
  const dirty = !!apiKey || clearKey || !!Object.keys(changedSettings(settings, draft)).length;
  const disabled = !!probing || saving || testing;

  const invalidate = (provider: string) => {
    const next = { ...report };
    delete next[provider];
    delete next.recommendation;
    setPendingReport(next);
  };

  const update = (changes: Partial<SettingsConfig>) => {
    setError('');
    if (changes.base_url !== undefined && !sameEndpoint(changes.base_url, draft.base_url)) {
      // Unsaved keys are scoped to the endpoint shown when they were entered.
      setApiKey('');
      setClearKey(false);
      invalidate('openai');
    }
    if (changes.local_url !== undefined && !sameEndpoint(changes.local_url, draft.local_url)) invalidate('ollama');
    for (const name of CLI_NAMES) {
      const key = `${name}_path` as const;
      if (changes[key] !== undefined && changes[key] !== draft[key]) invalidate(name);
    }
    setDraft({ ...draft, ...changes });
  };

  const save = async (next: SettingsConfig) => {
    if (disabled) return;
    const fail = (page: ExpertPage, message: string) => { jump(page); setError(message); };
    for (const tier of ['core', 'light'] as const) {
      const key = `${tier}_model` as const;
      if ((next[tier] === settings[tier] && next[key] === settings[key]) || next[key]?.trim()) continue;
      const value = next[tier] === 'openai' ? preset?.model || report?.openai?.default_model
        : next[tier] === 'local' ? report?.ollama?.default_model : '';
      if (value) next = { ...next, [key]: value };
    }
    if (next.embedding_provider === 'openai' && !next.embedding_model?.trim()) {
      return fail('search', zh ? '请填写外部嵌入模型名称，或选择本机检索。' : 'Enter the embedding model ID or select local search.');
    }
    if (!validEndpoint(next.local_url, true) || !validEndpoint(next.base_url)) {
      return fail('connections', zh ? '请检查地址。本机服务只允许回环地址，远程服务需要 HTTPS。'
        : 'Check both URLs. Local services require loopback. Remote services require HTTPS.');
    }
    if (!Number.isInteger(next.timeout) || next.timeout < 1 || next.timeout > 900 ||
        !Number.isInteger(next.context_limit) || next.context_limit < 1 || next.context_limit > 200000) {
      return fail('roles', zh ? '字符上限和超时需填写范围内的整数。' : 'Enter whole numbers within the request limits.');
    }
    setSaving(true);
    setError('');
    try {
      const values = changedSettings(settings, next);
      const updated = await apiPost<SettingsConfig>('save', {
        values,
        ...(clearKey || apiKey ? { api_key: clearKey ? '' : apiKey, api_key_url: next.base_url } : {}),
      });
      if (pendingReport) onDoctorUpdate(pendingReport);
      setDraft(updated);
      setApiKey('');
      setClearKey(false);
      onSettingsUpdated(updated);
      playSound('snap');
      const override = Object.entries(values).some(([k, v]) => updated[k as keyof SettingsConfig] !== v);
      if (override || (clearKey && updated.has_api_key) || (apiKey && !updated.has_api_key)) {
        toast.warning(zh ? '部分设置受环境变量或模型命名规则影响，页面已显示实际生效值。'
          : 'The environment or model naming rules changed some settings. Effective values are shown.');
      } else {
        toast.success(zh ? '设置已保存' : 'Settings saved');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('API endpoint changed.')) {
        setApiKey('');
        fail('connections', zh ? '服务地址已被其他窗口或环境变量更改。密钥未保存，请刷新页面后核对地址。' : message);
      } else setError(message);
    } finally {
      setSaving(false);
    }
  };

  const probe = async (scope: ProbeScope) => {
    if (disabled) return;
    const controller = new AbortController();
    probeController.current = controller;
    setProbing(scope);
    setError('');
    const complete = (message?: string) => {
      if (controller.signal.aborted) return;
      setProbing(null);
      if (message) setError(message);
      probeController.current = null;
    };
    try {
      await startDoctorJob<DoctorResult>({
        onDone: res => {
          if (controller.signal.aborted) return;
          const merged = scope === 'openai' ? { ...report, openai: res.openai } : res;
          if (scope === 'openai') delete merged.recommendation;
          if (dirty) setPendingReport(merged);
          else {
            setPendingReport(null);
            onDoctorUpdate(merged);
          }
          complete();
          toast.info(zh ? '已更新检测结果' : 'Detection results updated');
        },
        onCancelled: () => complete(),
        onError: err => complete(err.message),
      }, { signal: controller.signal }, {
        scope: scope === 'openai' ? 'openai' : 'all',
        base_url: scope === 'local' ? settings.base_url : draft.base_url,
        cli_paths: scope === 'openai' ? undefined : Object.fromEntries(CLI_NAMES.map(name => [name, draft[`${name}_path`]])),
        ...(scope === 'local' ? { api_key: '' } : apiKey ? { api_key: apiKey } : {}),
      });
    } catch (err) {
      complete(err instanceof Error ? err.message : String(err));
    }
  };

  const testProvider = async (tier: 'test' | 'test_light') => {
    if (disabled || dirty) return;
    setTesting(true);
    try {
      const res = await onRunAsyncJob<ModelJobResult>(tier, {}, tier === 'test'
        ? (zh ? '测试主模型' : 'Testing core model') : (zh ? '测试轻量模型' : 'Testing light model'));
      if (!res) return;
      if (res.error || res.warning) toast.warning(res.error || res.warning || '');
      else if (res.provider === 'offline') toast.info(zh ? '当前模型已关闭，未发起模型请求。' : 'This model is off. No request sent.');
      else toast.success(zh ? `${res.provider} 连接成功` : `Connected to ${res.provider}`);
    } finally {
      setTesting(false);
    }
  };

  const configured = (updated: SettingsConfig) => {
    const next = { ...doctor };
    delete next.openai;
    delete next.recommendation;
    const target = updated.core === 'local' ? 'ollama' : updated.core;
    if (next[target] && (updated.core !== settings.core || updated.core_model !== settings.core_model)) {
      next[target] = { ...next[target], verified: false };
    }
    onDoctorUpdate(next);
    setDraft(updated);
    setApiKey('');
    setClearKey(false);
    setError('');
    onSettingsUpdated(updated);
  };
  const verified = (provider: string) => {
    if (!provider) {
      const current = teacherStatus(settings, doctor, lang);
      const name = current.provider === 'local' ? 'ollama' : current.provider;
      const info = doctor?.[name];
      if (info) onDoctorUpdate({ ...doctor, [name]: { ...info, verified: false, auth_status: 'unknown' } });
      return;
    }
    const id = provider === 'local' ? 'ollama' : provider;
    onDoctorUpdate({ ...doctor, [id]: {
      flags: [], security: '', ...doctor?.[id], available: true, verified: true, auth_status: 'authenticated',
    } });
  };
  const refreshSearch = async () => {
    if (disabled) return;
    setProbing('local');
    setError('');
    try {
      const result = await apiPost<DoctorResult>('local_tools');
      const merged = { ...report, ollama: result.ollama };
      if (dirty) setPendingReport(merged);
      else onDoctorUpdate(merged);
      toast.info(zh ? '已更新本机检索状态' : 'Local search status updated');
    } catch {
      setError(zh ? '暂时无法检查本机服务，请稍后重试。' : 'Could not check local search. Please retry.');
    } finally { setProbing(null); }
  };
  const common = { draft, saved: settings, report, update, lang, preset };
  const routeOptions = { ...common, hasKey, onConnections: () => jump('connections'),
    onDetect: refreshSearch, detecting: !!probing };
  const close = () => { if (!saving) onClose(); };
  const action = (id: string, label: string, go?: () => void) => go && (
    <button type="button" className="nw-form-button" data-testid={'settings-' + id + '-btn'}
      disabled={dirty} onClick={() => { close(); go(); }}>{label}<ArrowUpRight size={15} aria-hidden /></button>
  );
  const schoolTabs = [
    { id: 'teacher', label: zh ? 'AI 老师' : 'AI teacher', compact: 'Tutor' },
    { id: 'privacy', label: zh ? '学习与资料隐私' : 'Study & privacy', compact: 'Privacy' },
    { id: 'devices', label: zh ? '设备同步' : 'Devices' },
    { id: 'general', label: zh ? '通用外观' : 'Appearance', compact: 'Theme' },
    { id: 'advanced', label: zh ? '高级设置' : 'Advanced', compact: 'More' },
  ] as const;
  const guidedTabs = schoolTabs.filter(t => t.id === 'teacher' || t.id === 'advanced');
  const current = teacherStatus(settings, doctor, lang, prompt ?? 'reasoning');
  return (
    <VaulDrawerShell open={open} onClose={close} overlayId="settings-drawer" testId="settings-drawer" aboveDialog={!!prompt}
      maxWidthClass="max-w-[720px]" panelClassName="nw-form nw-settings">
      <Panel<SettingsTab> name="settings" title={prompt ? (zh ? '开启 AI 老师' : 'Connect your AI teacher') : (zh ? '设置' : 'Settings')} lang={lang}
        tabs={prompt ? guidedTabs : schoolTabs}
        active={tab} onTab={value => { setTab(value); setExpert('menu'); }} onClose={close} locked={saving}
        footer={(dirty || !!error || !!prompt || !!probing || testing) && <>
          {error && <div role="alert" className="nw-form-note danger w-full">{error}</div>}
          <span role="status" className="nw-form-change">
            {saving ? (zh ? '保存中…' : 'Saving…') : probing ? (zh ? '检测中…' : 'Detecting…') : testing ? (zh ? '测试中…' : 'Testing…')
              : dirty ? (zh ? '尚未保存' : 'Unsaved changes') : ''}
          </span>
          <button type="button" className={'nw-form-button' + (prompt && current.configured && !dirty ? ' primary' : '')}
            disabled={saving} onClick={close} data-testid="settings-return">
            {dirty ? (zh ? '放弃修改' : 'Discard') : prompt ? (zh ? '返回继续' : 'Return') : (zh ? '关闭' : 'Close')}
          </button>
          {dirty && <button type="button" className="nw-form-button primary" data-testid="settings-save-btn"
            disabled={disabled} onClick={() => save(draft)}>
            {saving ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} aria-hidden />}
            {zh ? '保存设置' : 'Save'}
          </button>}
        </>}>
        <fieldset ref={fields} disabled={disabled} className="nw-form-config">
          {tab === 'teacher' && <>
            {prompt && <p className="nw-form-note">{current.configured
              ? (zh ? '设置已保存。返回后再点击刚才的操作，才会发送资料。' : 'Saved. Return and repeat the action to share materials.')
              : prompt === 'indexing'
                ? (zh ? '让 AI 整理章节需要先连接老师。已选资料会保留，也可以返回用本机整理。' : 'Connect to organize with AI or return to use local organization. Your selection is kept.')
                : (zh ? '连接后就能请 AI 讲解。你也可以随时返回，继续读讲义和做题。' : 'Connect for explanations or return to your notes and practice at any time.')}</p>}
            {dirty && <p className="nw-form-help">{zh ? '请先保存设置，再更换 AI 老师。' : 'Save changes before switching teachers.'}</p>}
            <TeacherSetup lang={lang} settings={settings} report={doctor} disabled={disabled || dirty}
              onConfigured={configured} onVerified={verified} onSavingChange={setSaving}
              onRoles={() => jump('roles')} onAdvanced={() => jump('connections')} onLocalGuide={() => jump('local')} />
          </>}
          {tab === 'privacy' && <>
            <section className="nw-form-card">
              <SectionTitle icon={ShieldCheck}>{zh ? '课程和学习进度保存在本机' : 'Courses and progress are stored on this computer'}</SectionTitle>
              <p className="nw-form-help">{zh ? '阅读讲义和本地练习无需连接 AI。' : 'Read and practice without AI. '}
                {current.configured && (zh ? '使用 AI 讲解时，问题、作答与必要的讲义片段由 ' + current.destination + ' 处理。'
                  : 'AI explanations send questions, answers and relevant excerpts to ' + current.destination + '.')}</p>
              {draft.embedding_provider === 'openai' && <p className="nw-form-note warn">{zh
                ? '已选择外部检索，搜索内容和相关课程片段可能发给 ' : 'External search can send queries and excerpts to '}
                {teacherDestination('openai', '', draft.base_url, lang)}</p>}
              {action('library', zh ? '课程与时间机器' : 'Courses & backups', onOpenLibrary)}
            </section>
            <PrivacyOptions {...routeOptions} section="privacy" />
          </>}
          {tab === 'devices' && <section className="nw-form-card">
            <SectionTitle icon={Smartphone}>{zh ? '在手机或平板上继续学习' : 'Study on a phone or tablet'}</SectionTitle>
            <p className="nw-form-help">{zh ? '让两台设备连上同一个可信的无线网络，再用手机扫码配对。学习记录仍保存在这台电脑上，使用时请保持奶蛙打开。'
              : 'Connect both devices to the same trusted Wi-Fi, then scan the pairing code. Keep NaiWa open. Progress stays on this computer.'}</p>
            {action('lan-pair', zh ? '配对手机或平板' : 'Pair a phone or tablet', onOpenLanPairing)}
          </section>}
          {tab === 'general' && <>
            {appearance && <TopUtilities embedded lang={lang} {...appearance} />}
            <section className="nw-form-card">
              <SectionTitle icon={BookOpen} action={action('replay-onboarding', zh ? '打开指南' : 'Open guide', onReplayOnboarding)}>
                {zh ? '使用指南与离线示例课' : 'Guide & offline lessons'}
              </SectionTitle>
            </section>
            <VersionSection version={draft.current_version} lang={lang} />
          </>}
          {tab === 'advanced' && <>
            <AdvancedMenu page={expert} settings={draft} lang={lang} onPage={jump} />
            {expert === 'roles' && <RoleOptions {...common} />}
            {expert === 'models' && <PrivacyOptions {...routeOptions} section="models" />}
            {expert === 'search' && <PrivacyOptions {...routeOptions} section="search" />}
            {expert === 'automation' && <AutomationSetup lang={lang} />}
            {expert === 'local' && <>
              <LocalSetupGuide lang={lang} report={report} disabled={disabled} detecting={!!probing} onDetect={() => probe('local')} />
              <button type="button" className="nw-form-button primary" onClick={() => setTab('teacher')}>
                {zh ? '返回 AI 老师选择服务' : 'Choose a teacher'}
              </button>
            </>}
            {expert === 'connections' && <ConnectionOptions {...common}
              disabled={disabled} probing={probing} dirty={dirty} apiKey={apiKey} hasKey={hasKey} clearKey={clearKey}
              setKey={(key, clear) => {
                setApiKey(key);
                setClearKey(!!clear);
                invalidate('openai');
                setError('');
              }}
              onQuickConfigured={configured}
              onProbe={probe} onBind={values => save({ ...draft, ...values })} onTest={testProvider} />}
          </>}
        </fieldset>
      </Panel>
    </VaulDrawerShell>
  );
}
