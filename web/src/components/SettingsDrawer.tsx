import { DiscardDialog } from './ui/DiscardDialog';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, BookOpen, Brain, Check, ShieldCheck, Loader2, Smartphone, Sparkles } from 'lucide-react';
import { apiPost, startDoctorJob, studyApi, type TeacherConnection } from '@/lib/api';
import type { DoctorEntry, DoctorResult, Lang, SettingsConfig, ProviderPreset } from '@/lib/types';
import { resolveDefaults } from '@/lib/modelConnection';
import { playSound } from '@/lib/prismSound';
import { VaulDrawerShell } from '@/components/ui/VaulDrawerShell';
import { toast } from '@/components/ui/sonner';
import { ConnectionOptions, copyCommand, type ProbeScope } from './preferences/ConnectionOptions';
import { PrivacyOptions, RoleOptions } from './preferences/ModelRoutes';
import { changedSettings, CLI_NAMES, sameEndpoint, validEndpoint } from './preferences/modelPrivacy';
import type { TeachingTask } from '@/lib/teacher';
import {
  clearRouteTestCache,
  mergeLocalToolsReport,
  presetIdForUrl,
  teacherDestination,
  teacherStatus,
  type TeacherSettingsLike,
} from '@/lib/teacherSetup';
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

type BuildIdentity = {
  channel: 'test' | 'release';
  commit: string;
  dirty: boolean;
  built_at: string;
  assets_sha256: string;
  host_sha256: string;
};

function VersionSection({ settings, lang }: {
  settings: SettingsConfig & { build_identity?: BuildIdentity | null };
  lang: Lang;
}) {
  const zh = lang === 'zh';
  const build = settings.build_identity;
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
        NaiWa Coach {settings.current_version}
      </SectionTitle>
      <div className="nw-form-help">
        {build ? (
          <details>
            <summary>
              {build.channel === 'release' ? (zh ? '正式版' : 'Release') : (zh ? '测试构建' : 'Test build')}
              {' · '}{build.commit.slice(0, 12)}{build.dirty ? (zh ? '（含本地修改）' : ' (modified)') : ''}
              {' · '}{build.built_at}
            </summary>
            <code className="block break-all select-all">Git {build.commit}</code>
            <code className="block break-all select-all">{zh ? '资源' : 'Assets'} SHA-256 {build.assets_sha256}</code>
            <code className="block break-all select-all">{zh ? '桌面宿主' : 'Host'} SHA-256 {build.host_sha256}</code>
          </details>
        ) : (zh ? '当前环境没有匹配的桌面构建清单。' : 'No matching desktop build manifest.')}
      </div>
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

type RuntimeSummary = {
  ai_routing: Record<string, { provider: string; mode: string; status: string }>;
  local_data_directory: { path: string; purpose: string };
};

const routeTasks = [
  ['teaching', '教学', 'Teaching'], ['vision', '识图', 'Vision'],
  ['organizing', '整理', 'Organizing'], ['grading', '评分', 'Grading'],
] as const;
const routeStates: Record<string, [string, string]> = {
  offline: ['无需联网', 'Offline'], untested: ['待测试', 'Untested'],
  disabled: ['已关闭', 'Disabled'], invalid_settings: ['请检查设置', 'Check settings'],
  missing_api_key: ['请填写密钥', 'Key needed'], tool_unavailable: ['工具不可用', 'Tool unavailable'],
};

export function EffectiveRoutes({ summary, zh }: { summary?: RuntimeSummary | null; zh: boolean }) {
  return <section className="nw-form-card" data-testid="settings-effective-routes">
    <SectionTitle>{zh ? 'AI 实际生效设置' : 'Effective AI settings'}</SectionTitle>
    {summary?.ai_routing ? <>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        {routeTasks.map(([task, cn, en]) => {
          const route = summary.ai_routing[task];
          const status = routeStates[route?.status]?.[zh ? 0 : 1];
          return <div key={task} className="contents">
            <dt>{zh ? cn : en}</dt>
            <dd className="break-words">{route && typeof route.provider === 'string' && typeof route.mode === 'string'
              ? [route.provider, route.mode, status].filter(Boolean).join(' · ')
              : zh ? '暂未获取' : 'Unavailable'}</dd>
          </div>;
        })}
      </dl>
      <p className="nw-form-help">{zh ? '本机工具也可能联网。这里显示已保存的安排，不会自动测试连接。'
        : 'Desktop tools may use the internet. These saved routes are shown without running a connection test.'}</p>
    </> : <p className="nw-form-help">{summary === undefined ? (zh ? '正在读取…' : 'Loading…')
      : (zh ? '暂时无法读取，请重新打开设置。' : 'Unavailable. Reopen settings to retry.')}</p>}
  </section>;
}

type SettingsTab = 'teacher' | 'privacy' | 'devices' | 'general' | 'advanced';

export function SettingsDrawer({
  open, onClose, guardRef, settings, doctor, onDoctorUpdate, onSettingsUpdated,
  onManual, onReplayOnboarding, onOpenLanPairing, onOpenLibrary, onOpenMemory, onOpenLensStudio, lang, appearance, prompt,
}: {
  open: boolean;
  appearance?: Omit<UtilitiesProps, 'lang'>;
  prompt?: TeachingTask | null;
  guardRef?: React.Ref<(leave: () => void) => void>;
  onClose: () => void;
  settings: TeacherSettingsLike | null;
  doctor: DoctorResult | null;
  onDoctorUpdate: (res: DoctorResult) => void;
  onSettingsUpdated: (s: TeacherSettingsLike) => void;
  onManual?: () => void;
  onReplayOnboarding?: () => void;
  onOpenLanPairing?: () => void;
  onOpenLibrary?: () => void;
  onOpenMemory?: () => void;
  onOpenLensStudio?: () => void;
  lang: Lang;
}) {
  const zh = lang === 'zh';
  const [summary, setSummary] = useState<RuntimeSummary | null>();
  useEffect(() => {
    if (!open || !settings) return;
    const controller = new AbortController();
    setSummary(undefined);
    void fetch('/api/manual', { signal: controller.signal, cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (!controller.signal.aborted) setSummary(data?.runtime_summary ?? null); })
      .catch(() => { if (!controller.signal.aborted) setSummary(null); });
    return () => controller.abort();
  }, [open, settings]);
  const [tab, setTab] = useState<SettingsTab>('teacher');
  const [expert, setExpert] = useState<ExpertPage>('menu');
  const fields = useRef<HTMLFieldSetElement>(null);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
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
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  const [probing, setProbing] = useState<ProbeScope | null>(null);
  const [pendingReport, setPendingReport] = useState<DoctorResult | null>(null);
  const [error, setError] = useState('');
  const probeController = useRef<AbortController | null>(null);

  useEffect(() => {
    setTab('teacher');
    setExpert('menu');
    setError('');
    setPendingLeave(null);
  }, [open]);

  // Connection checks refresh the parent object. Only a new editing session
  // or the initial settings response should initialise the local form.
  useEffect(() => {
    setDraft(settings);
    setApiKey('');
    setClearKey(false);
    setPendingLeave(null);
    setProbing(null);
    setPendingReport(null);
    return () => {
      probeController.current?.abort();
      probeController.current = null;
    };
  }, [open, Boolean(settings)]);

  const dirty = !!apiKey || clearKey || !!(settings && draft && Object.keys(changedSettings(settings, draft)).length);
  const guard = (leave: () => void, changingTab = false) => {
    if (saving || pendingLeave) return;
    // Nested provider forms own their drafts. Read only their boolean marker.
    if ((!changingTab && dirty) || fields.current?.querySelector('[data-unsaved=true]')) {
      setPendingLeave(() => leave);
    } else leave();
  };
  useImperativeHandle(guardRef, () => guard);
  const jump = (page: ExpertPage) => guard(() => { setTab('advanced'); setExpert(page); }, true);
  if (!draft || !settings) return null;

  const report = pendingReport ?? doctor;
  const preset = draft.custom_openai ? undefined : presets.find(p => p.id === presetIdForUrl(draft.base_url));
  const hasKey = !clearKey && (!!apiKey || (settings.has_api_key && sameEndpoint(draft.base_url, settings.base_url)));
  const disabled = !!probing || saving;

  const updateReport = (provider: string, entry?: DoctorEntry) => {
    setPendingReport(previous => {
      const next = { ...(previous ?? doctor) };
      const id = provider === 'local' ? 'ollama' : provider;
      if (entry) next[id] = entry;
      else delete next[id];
      delete next.recommendation;
      return next;
    });
  };

  const update = (changes: Partial<SettingsConfig>) => {
    setError('');
    if (changes.base_url !== undefined && !sameEndpoint(changes.base_url, draft.base_url)) {
      // Unsaved keys are scoped to the endpoint shown when they were entered.
      setApiKey('');
      setClearKey(false);
      updateReport('openai');
    }
    if (changes.local_url !== undefined && !sameEndpoint(changes.local_url, draft.local_url)) updateReport('ollama');
    for (const name of CLI_NAMES) {
      const key = `${name}_path` as const;
      if (changes[key] !== undefined && changes[key] !== draft[key]) updateReport(name);
    }
    setDraft({ ...draft, ...changes });
  };

  const save = async (next: SettingsConfig) => {
    if (disabled) return;
    const fail = (page: ExpertPage, message: string) => { jump(page); setError(message); };
    next = resolveDefaults(next, settings, report, preset);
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
      const updated = await apiPost<TeacherSettingsLike>('save', {
        values,
        ...(clearKey || apiKey ? { api_key: clearKey ? '' : apiKey, api_key_url: next.base_url } : {}),
      });
      clearRouteTestCache();
      const updatedReport = { ...report };
      if (apiKey || clearKey || Object.keys(values).some(k => /^(?:core|reasoning|base_url|local_url)|_path$/.test(k))) {
        for (const [name, entry] of Object.entries(updatedReport)) {
          if (entry?.verified) updatedReport[name] = { ...entry, verified: false };
        }
      }
      if (report) onDoctorUpdate(updatedReport);
      setDraft(updated);
      setApiKey('');
      setClearKey(false);
      setPendingLeave(null);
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
    if (disabled || probeController.current) return;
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
          if (!res || (scope === 'openai' && !res.openai)) {
            return complete(zh ? '未收到检测结果，请重试。' : 'No detection results. Please retry.');
          }
          const merged = scope === 'openai' ? { ...report, openai: res.openai } : res;
          if (report?.anthropic) merged.anthropic = report.anthropic;
          if (scope === 'local' && report?.openai) merged.openai = report.openai;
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
        local_url: scope === 'openai' ? undefined : draft.local_url,
        base_url: scope === 'local' ? settings.base_url : draft.base_url,
        cli_paths: scope === 'openai' ? undefined : Object.fromEntries(CLI_NAMES.map(name => [name, draft[`${name}_path`]])),
        ...(scope === 'local' ? { api_key: '' } : apiKey ? { api_key: apiKey } : {}),
      });
    } catch (err) {
      complete(err instanceof Error ? err.message : String(err));
    }
  };

  const configured = (updated: TeacherSettingsLike) => {
    clearRouteTestCache();
    const next = { ...doctor };
    delete next.openai;
    delete next.anthropic;
    delete next.recommendation;
    const target = updated.core === 'local' ? 'ollama' : updated.core;
    if (next[target] && (updated.core !== settings.core || updated.core_model !== settings.core_model)) {
      next[target] = { ...next[target], verified: false };
    }
    onDoctorUpdate(next);
    setDraft(updated);
    setApiKey('');
    setClearKey(false);
    setPendingLeave(null);
    setError('');
    onSettingsUpdated(updated);
  };
  const rescan = async () => {
    if (disabled || probeController.current) return;
    const controller = new AbortController();
    probeController.current = controller;
    setProbing('local');
    setError('');
    try {
      // Never erase a known sign-in failure when rescanning local binaries (#63).
      const [tools, latestSettings] = await Promise.all([
        studyApi.teacherTools(),
        studyApi.teacherSettings().catch(() => null),
      ]);
      if (controller.signal.aborted) return;
      const merged = mergeLocalToolsReport(doctor, tools);
      onDoctorUpdate(merged);
      if (latestSettings?.connection) {
        onSettingsUpdated({ ...settings, connection: latestSettings.connection });
      }
      toast.success(zh ? '本机工具列表已更新' : 'Local tool list refreshed');
    } catch {
      if (!controller.signal.aborted) setError(zh ? '无法重新扫描本机工具。' : 'Could not scan local tools.');
    } finally {
      if (probeController.current === controller) {
        probeController.current = null;
        setProbing(null);
      }
    }
  };
  const handleConnection = (conn: TeacherConnection) => {
    const id = conn.provider === 'local' ? 'ollama' : conn.provider;
    const prev = doctor?.[id];
    const authStatus: DoctorEntry['auth_status'] = conn.last_error === 'not_signed_in'
      ? 'unauthenticated'
      : conn.connection_reachable === true ? 'authenticated' : prev?.auth_status ?? 'unknown';
    // Connection test pass NEVER grants turn_ready on its own (#64).
    onDoctorUpdate({
      ...doctor,
      [id]: {
        flags: [],
        security: '',
        ...prev,
        available: conn.binary_detected ?? prev?.available ?? true,
        verified: Boolean(conn.turn_ready),
        auth_status: authStatus,
        ...(conn.turn_ready && conn.model ? { verified_model: conn.model } : {}),
      },
    });
    onSettingsUpdated({ ...settings, connection: conn });
  };
  const verified = (provider: string) => {
    const current = teacherStatus(settings, doctor, lang);
    if (!provider) {
      const name = current.provider === 'local' ? 'ollama' : current.provider;
      const info = doctor?.[name];
      if (info) onDoctorUpdate({ ...doctor, [name]: { ...info, verified: false } });
      return;
    }
    const id = provider === 'local' ? 'ollama' : provider;
    const existingConn = settings.connection;
    // Preserve honest turn_ready: only mark verified if backend confirmed turn_ready or no TeacherConnection object exists.
    const turnReady = existingConn ? Boolean(existingConn.turn_ready) : false;
    onDoctorUpdate({ ...doctor, [id]: {
      flags: [], security: '', ...doctor?.[id], available: true, verified: turnReady, auth_status: 'authenticated',
      ...(turnReady ? { verified_model: current.model } : {}),
    } });
  };
  const refreshSearch = async () => {
    if (disabled || probeController.current) return;
    const controller = new AbortController();
    probeController.current = controller;
    setProbing('local');
    setError('');
    const finish = (failure = false) => {
      if (controller.signal.aborted) return;
      probeController.current = null;
      setProbing(null);
      if (failure) setError(zh ? '暂时无法检查本机服务，请稍后重试。' : 'Could not check local search. Please retry.');
    };
    try {
      await startDoctorJob({
        onDone: result => {
          if (controller.signal.aborted) return;
          if (!result?.ollama) return finish(true);
          if (dirty) updateReport('ollama', result.ollama);
          else {
            setPendingReport(null);
            onDoctorUpdate({ ...report, ollama: result.ollama });
          }
          finish();
          toast.info(zh ? '已更新本机检索状态' : 'Local search status updated');
        },
        onCancelled: () => finish(),
        onError: () => finish(true),
      }, { signal: controller.signal }, { provider: 'local', draft: { local_url: draft.local_url } });
    } catch { finish(true); }
  };
  const common = { draft, saved: settings, report, update, lang, preset, onRefresh: updateReport,
    apiKey: clearKey ? '' : apiKey || undefined };
  const routeOptions = { ...common, hasKey, onConnections: () => jump('connections'),
    onDetect: refreshSearch, detecting: !!probing };
  const close = () => guard(onClose);
  const action = (id: string, label: string, go?: () => void) => go && (
    <button type="button" className="nw-form-button" data-testid={'settings-' + id + '-btn'}
      disabled={saving} onClick={() => guard(() => { onClose(); go(); })}>{label}<ArrowUpRight size={15} aria-hidden /></button>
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
        active={tab} onTab={value => guard(() => { setTab(value); setExpert('menu'); }, true)} onClose={close} locked={saving}
        footer={<>
          {onManual && <button type="button" className="nw-form-button" data-testid="settings-manual-btn"
            disabled={saving} onClick={onManual}>{zh ? '查看完整使用手册' : 'View full manual'}</button>}
          {error && <div role="alert" className="nw-form-note danger w-full">{error}</div>}
          {pendingLeave && <DiscardDialog lang={lang} name="settings"
            onCancel={() => setPendingLeave(null)}
            onDiscard={() => { setPendingLeave(null); pendingLeave(); }} />}
          <span role="status" className="nw-form-change">
            {saving ? (zh ? '保存中…' : 'Saving…') : probing ? (zh ? '检测中…' : 'Detecting…')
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
            <EffectiveRoutes summary={summary} zh={zh} />
            <TeacherSetup lang={lang} settings={settings} report={doctor} disabled={disabled || dirty}
              onRescan={rescan} scanning={!!probing}
              onConfigured={configured} onVerified={verified} onConnection={handleConnection} onSavingChange={setSaving}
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
            {onOpenMemory && (
              <section className="nw-form-card" data-testid="settings-memory-card">
                <SectionTitle icon={Brain} action={action('open-memory', zh ? '管理学情记忆' : 'Manage study memory', onOpenMemory)}>
                  {zh ? '学情记忆与跨课偏好' : 'Study memory & preferences'}
                </SectionTitle>
                <p className="nw-form-help">
                  {zh ? '按课程隔离薄弱点与答题记录；仅你主动添加的讲解偏好会跨课共享，可随时更正或标记已攻克。'
                    : 'Weaknesses stay isolated per course; only explicit explanation preferences are shared across courses.'}
                </p>
              </section>
            )}
            <PrivacyOptions {...routeOptions} section="privacy" />
          </>}
          {tab === 'devices' && <section className="nw-form-card">
            <SectionTitle icon={Smartphone}>{zh ? '在手机或平板上继续学习' : 'Study on a phone or tablet'}</SectionTitle>
            <p className="nw-form-help">{zh ? '先打开配对页面检查是否已开启局域网访问。开启后，让两台设备连接同一个可信的无线网络，再用手机扫码。使用时请保持奶蛙打开。'
              : 'Check that local network access is enabled. Connect both devices to the same trusted Wi-Fi, then scan the pairing code. Keep NaiWa open. Progress stays on this computer.'}</p>
            {action('lan-pair', zh ? '配对手机或平板' : 'Pair a phone or tablet', onOpenLanPairing)}
          </section>}
          {tab === 'general' && <>
            {appearance && <TopUtilities embedded lang={lang} {...appearance} />}
            <section className="nw-form-card">
              <SectionTitle icon={BookOpen} action={action('replay-onboarding', zh ? '打开指南' : 'Open guide', onReplayOnboarding)}>
                {zh ? '使用指南与离线示例课' : 'Guide & offline lessons'}
              </SectionTitle>
            </section>
            <VersionSection settings={draft} lang={lang} />
          </>}
          {tab === 'advanced' && <>
            {expert === 'menu' && onOpenLensStudio && (
              <section className="nw-form-card" data-testid="settings-lens-studio-card">
                <SectionTitle icon={Sparkles} action={action('open-lens-studio', zh ? '打开认知透镜工作室' : 'Open Lens Studio', onOpenLensStudio)}>
                  {zh ? '认知透镜与个人指令模板' : 'Thinking lenses & prompt templates'}
                </SectionTitle>
                <p className="nw-form-help">
                  {zh ? '在「问老师」里可直接输入指令触发；需要管理、导入或导出自定义模板时再进入工作室。'
                    : 'Use slash commands directly inside Ask Teacher; open the studio to manage or export custom templates.'}
                </p>
              </section>
            )}
            {expert === 'menu' && <section className="nw-form-card" data-testid="settings-data-directory">
              <SectionTitle>{zh ? '本机数据位置（只读）' : 'Local data folder (read only)'}</SectionTitle>
              <p className="select-all break-all">{typeof summary?.local_data_directory?.path === 'string'
                ? summary.local_data_directory.path : zh ? '暂未获取本机路径' : 'Path unavailable'}</p>
              <p className="nw-form-help">{zh ? '存放课程资料、学习记录、配置和本机备份。' : 'Stores materials, progress, settings and local backups.'}</p>
            </section>}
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
                updateReport('openai');
                setError('');
              }}
              onQuickConfigured={configured}
              onProbe={probe} onBind={values => save({ ...draft, ...values })} />}
          </>}
        </fieldset>
      </Panel>
    </VaulDrawerShell>
  );
}
