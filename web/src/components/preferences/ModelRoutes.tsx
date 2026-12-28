import { ArrowUpRight, Copy, Database, Layers3, RefreshCw, RotateCcw, Search, SlidersHorizontal } from 'lucide-react';
import { ModelCombobox } from './ModelCombobox';
import { ConnectionActions } from './ConnectionActions';
import { copyCommand } from './ConnectionOptions';
import { detectedEmbeddings, providerInfo, recommendedModel, teacherStatus } from '@/lib/teacherSetup';
import { resolveDefaults } from '@/lib/modelConnection';
import type { DoctorEntry, DoctorResult, Lang, SettingsConfig, ProviderPreset } from '@/lib/types';
import { MODEL_ROLE_META } from '@/lib/i18n';
import { SectionTitle, Toggle } from './Panel';
import {
  clearRoleOverrides, roleIsCustom, changeEmbedding, validEndpoint, destination, modelProvider, providerName, PROVIDERS,
  type EmbeddingRoute, type ModelRole,
} from './modelPrivacy';

type RoutesProps = {
  draft: SettingsConfig;
  preset?: ProviderPreset;
  saved: SettingsConfig;
  report: DoctorResult | null;
  lang: Lang;
  update: (changes: Partial<SettingsConfig>) => void;
  apiKey?: string;
  onRefresh?: (provider: string, info: DoctorEntry) => void;
};

function ModelFields({ draft, saved, report, lang, update, role, label, preset, apiKey, onRefresh }: RoutesProps & {
  role: ModelRole; label: string;
}) {
  const zh = lang === 'zh';
  const provider = modelProvider(draft, role);
  const providerKey = role === 'core' || role === 'light' ? role : `${role}_provider` as const;
  const modelKey = `${role}_model` as const;
  const effortKey = `${role}_effort` as const;
  const info = providerInfo(report, provider);
  const inherit = providerKey !== role && provider === draft.core;
  const fallback = (inherit && draft.core_model) || recommendedModel(info, provider === 'openai' ? preset : undefined);
  const model = draft[modelKey] || fallback;
  const detail = info?.model_details?.find(item => item?.id === model ||
    (model && item?.effort_models && Object.values(item.effort_models).includes(model)));
  const variants = detail?.effort_models;
  const savedAgy = provider === 'agy' && !detail && model && model === saved[modelKey]
    ? /^(.*)-(low|medium|high|xhigh)$/.exec(model) : null;
  const displayModel = variants ? detail.id : savedAgy?.[1];
  const savedLevel = variants ? Object.keys(variants).find(level => variants[level] === model) : savedAgy?.[2];
  const inherited = inherit ? draft.core_effort : '';
  const effort = draft[effortKey] || savedLevel || inherited || '';
  const levels = savedAgy ? [savedAgy[2]] : detail?.effort_levels ?? (provider === 'agy' && info?.models?.length
    ? [] : info?.effort_levels ?? (effort ? [effort] : []));
  const supportsEffort = (detail ?? info)?.supports_effort !== false && levels.length > 0;
  return (
    <div className="nw-form-stack">
      <label className="nw-form-field">
        <span>{label}</span>
        <select className="nw-form-input" data-testid={`settings-${providerKey}`} value={draft[providerKey] ?? ''}
          onChange={e => update({ [providerKey]: e.target.value, [modelKey]: '', [effortKey]: '' })}>
          {providerKey !== role && (
            <option value="">
              {zh ? '沿用主模型' : 'Inherit core'} · {providerName(draft.core, lang)}
            </option>
          )}
          {PROVIDERS.map(p => <option key={p.id} value={p.id}>{p[lang]}</option>)}
        </select>
      </label>
      {provider !== 'offline' && (
        <div className="nw-form-model">
          <ModelCombobox lang={lang} label={zh ? '选择模型' : 'Model'} testId={'settings-' + modelKey}
            provider={provider} info={info} preset={provider === 'openai' ? preset : undefined}
            value={draft[modelKey] ? displayModel ?? draft[modelKey] : ''}
            onChange={value => update({ [modelKey]: value, [effortKey]: '' })}
            placeholder={(displayModel ?? fallback) || undefined} />
          {supportsEffort && (
            <label className="nw-form-field">
              <span>{zh ? '思考强度' : 'Effort'}</span>
              <select className="nw-form-input" data-testid={`settings-${effortKey}`} disabled={!!savedAgy}
                value={levels.includes(effort) ? effort : variants ? detail.default_effort : ''}
                onChange={e => update({ ...(variants ? { [modelKey]: detail.id } : {}), [effortKey]: e.target.value })}>
                {!variants && !savedAgy && <option value="">{zh ? '自动' : 'Auto'}</option>}
                {levels.map(level => <option key={level} value={level}>{level}</option>)}
              </select>
            </label>
          )}
        </div>
      )}
      {provider !== 'offline' && (
        <ConnectionActions lang={lang} testId={'settings-test-' + role} role={role}
          draft={{ ...resolveDefaults(draft, saved, report, preset), api_key: apiKey }}
          onRefresh={onRefresh && (info => onRefresh(provider, info))} />
      )}
    </div>
  );
}

export function PrivacyOptions(props: RoutesProps & {
  onConnections: () => void; hasKey: boolean; section: 'models' | 'search' | 'privacy';
  onDetect: () => void; detecting: boolean;
}) {
  const { draft, lang, update, report, onConnections, hasKey } = props;
  const zh = lang === 'zh';
  const route = draft.embedding_provider || (draft.embedding_model ? 'local' : '');
  const manual = route === 'local' || route === 'openai';
  const remote = route === 'openai';
  const vision = teacherStatus(draft, report, lang, 'vision');
  const localEmbeddings = detectedEmbeddings(report?.ollama);
  const routes = new Set(['core', 'light', ...MODEL_ROLE_META.map(r => r.id)]
    .filter(role => role !== 'vision' || draft.vision).map(role => modelProvider(draft, role as ModelRole)));
  const apis = [routes.has('openai') && draft.base_url, routes.has('anthropic') && draft.anthropic_url]
    .filter(Boolean).join(' · ');
  const usesCli = Array.from(routes).some(p => !['local', 'offline', 'openai', 'anthropic'].includes(p));
  return (
    <>
      {props.section === 'models' && <section className="nw-form-card">
        <SectionTitle icon={Layers3} action={<button type="button" className="nw-form-button plain" onClick={onConnections}>
          {zh ? '管理连接' : 'Manage connections'}<ArrowUpRight size={15} aria-hidden />
        </button>}>
          {zh ? '对话与教学' : 'Teaching & chat'}
        </SectionTitle>
        <div className="nw-form-grid">
          <ModelFields {...props} role="core" label={zh ? '主模型' : 'Core model'} />
          <ModelFields {...props} role="light" label={zh ? '轻量模型' : 'Light model'} />
        </div>
        <p className="nw-form-help">{zh ? '按上方选择测试，只发送一条短消息，不带课件，也不会保存设置。'
          : 'Tests use the selections above without saving. Only a short message is sent, without course files.'}</p>
        <div className={apis || usesCli ? 'nw-form-note warn' : 'nw-form-help'}>
          {apis && <p>{zh ? '启用 API 的任务会将必要的提问、作答或资料片段发送到 ' :
            'API tasks send relevant prompts, answers or course excerpts to '}{apis}</p>}
          {usesCli && <p>{zh ? 'CLI 在电脑上运行，也可能将上述内容发送至其登录的服务。' :
            'CLIs run here and may forward prompts, answers or course excerpts to a connected provider.'}</p>}
          {!apis && !usesCli && (zh
            ? '本机服务通过回环地址访问。关闭模型后仍可练习本地题库。可在「任务与角色覆盖」单独设置不同任务使用的模型。'
            : 'Local services use loopback. You can still study offline with models off. Choose task-specific models in Roles & limits.')}
        </div>
      </section>}
      {props.section === 'search' && <><section className="nw-form-card">
        <SectionTitle icon={Search}>{zh ? '检索与索引' : 'Search & indexing'}</SectionTitle>
        <p className="nw-form-help">{zh
          ? '语义检索能找到用词不同、意思相近的讲义段落。不安装 Ollama 也能用内置本地关键词检索正常上课。'
          : 'Semantic search finds similar ideas in different words. Built-in keyword search works without Ollama.'}</p>
        <label className="nw-form-field">
          <span className="sr-only">{zh ? '向量服务' : 'Embedding service'}</span>
          <select data-testid="settings-embedding-provider"
            className="nw-form-input" value={route}
            onChange={e => update(changeEmbedding(draft, e.target.value as EmbeddingRoute))}>
            <option value="">{zh ? '自动发现本机 Ollama' : 'Auto-detect local Ollama'}</option>
            <option value="local">{zh ? '指定本机嵌入模型' : 'Choose a local embedding model'}</option>
            <option value="openai">{zh ? '指定 OpenAI 兼容 API' : 'Choose an OpenAI-compatible API'}</option>
            <option value="offline">{zh ? '仅本地全文检索' : 'Local full-text search only'}</option>
          </select>
        </label>
        {manual && <>
          <ModelCombobox lang={lang} provider={route} info={providerInfo(report, route)} embeddingsOnly
            label={zh ? '嵌入模型' : 'Embedding model'} testId="settings-embedding-model"
            value={draft.embedding_model ?? ''} onChange={value => update({ embedding_model: value })}
            placeholder={remote ? (zh ? '请选择模型' : 'Choose a model')
              : (zh ? '留空自动发现' : 'Leave blank for auto-detection')} />
          {props.onRefresh && <ConnectionActions lang={lang} testId="settings-embedding" role="core" embeddingsOnly
            draft={{ ...draft, core: route, api_key: props.apiKey }} disabled={remote && !hasKey}
            onRefresh={info => props.onRefresh?.(route, info)} />}
        </>}
        {remote ? (
          <div className="nw-form-note warn" data-testid="settings-embedding-disclosure">
            <p>{zh ? '搜索时会将查询和相关课程片段发往 ' : 'Search sends queries and relevant course excerpts to '}
              <bdi>{draft.base_url}</bdi>
            </p>
            <p>{zh ? '需要显式填写嵌入模型。外部端点缺少绑定密钥时，仍使用本地全文检索。'
              : 'Requires an explicit model ID. Remote endpoints without a bound key fall back to local text search.'}</p>
            {!hasKey && !validEndpoint(draft.base_url, true) && (
              <button type="button" className="nw-form-button plain" onClick={onConnections}>
                {zh ? '前往连接页配置密钥' : 'Set a key in Connections'}
              </button>
            )}
          </div>
        ) : (
          <p className="nw-form-help" data-testid="settings-embedding-disclosure">
            {route === 'offline'
              ? (zh ? '保留本地全文、数字、选项和公式检索。关闭模型自动发现，不向外部发送检索内容。'
                : 'Local text, number, option and formula search only. No embedding discovery or external search requests.')
              : zh ? '只探测回环地址上已安装的 Ollama 模型，不下载模型。仅配置对话服务不会启用外部向量检索。'
                : 'Looks for installed Ollama models on loopback only. No downloads. A chat API never opts you into external embeddings.'}
          </p>
        )}
        <details>
          <summary>{zh ? '本地索引与词表' : 'Local indexes & synonyms'}</summary>
          <p className="nw-form-help">{zh
            ? '向量不可用时，自动改用本地全文检索。可在数据目录的 glossary.tsv 逐行添加同义词，每行用 Tab 分隔 2 至 12 个词。向量缓存仅保存内容哈希和向量。'
            : 'Full-text search works without embeddings. Add 2–12 tab-separated synonyms per line to glossary.tsv in the data folder. The vector cache stores hashes and vectors.'}</p>
        </details>
      </section>
      <section className="nw-form-card">
        <SectionTitle icon={Database} action={<button type="button" className="nw-form-button" data-testid="search-redetect"
          onClick={props.onDetect} disabled={props.detecting}><RefreshCw size={15} className={props.detecting ? 'animate-spin' : ''} />
          {zh ? '重新检测' : 'Check again'}</button>}>
          {zh ? '本机语义检索' : 'On-device semantic search'}
        </SectionTitle>
        {localEmbeddings.length > 0 ? <p className="nw-form-help" role="status">
          {zh ? '已找到嵌入模型 · ' : 'Installed · '}{localEmbeddings.join(' · ')}
        </p> : <>
          <p className="nw-form-help" role="status">{report?.ollama?.running || report?.ollama?.available
            ? (zh ? '已连接 Ollama。还需要一个嵌入模型。' : 'Ollama is running. Add an embedding model.')
            : (zh ? '如需升级检索，请先从官网下载并打开 Ollama。' : 'For semantic search, download and open Ollama first.')}</p>
          <p className="nw-form-help">{zh ? '在终端运行下方命令，下载完成后点「重新检测」。' : 'Run this in a terminal, then check again after the download.'}</p>
          <code className="nw-mcp-text">ollama pull bge-m3</code>
          <div className="nw-form-actions">
            <a className="nw-form-button" href="https://ollama.com/download" target="_blank" rel="noopener noreferrer">
              {zh ? '官网下载' : 'Download Ollama'}<ArrowUpRight size={14} /></a>
            <button type="button" className="nw-form-button primary" data-testid="copy-embedding-command"
              onClick={() => copyCommand('ollama pull bge-m3', zh ? '命令已复制' : 'Command copied', lang)}>
              <Copy size={15} />{zh ? '复制下载命令' : 'Copy command'}</button>
          </div>
        </>}
      </section></>}
      {props.section === 'privacy' && <section className="nw-form-card nw-form-list">
        <Toggle testId="settings-vision-toggle" title={zh ? '允许 AI 看图' : 'Image recognition'}
          checked={!!draft.vision} onChange={vision => update({ vision })}>
          {zh ? '支持图片的连接默认开启，可手动关闭。仅在识图时发送所选图片，封存试卷须单独授权。'
            : 'On by default for compatible models. Only selected images are sent for recognition. Sealed papers need separate consent.'}
          {draft.vision && <span className="block mt-1">
            {!vision.configured
              ? (zh ? '请在高级设置中为看图选择 AI 老师。' : 'Choose a vision model under Roles.')
              : <>{zh ? '发送至 ' : 'Destination '}{vision.destination}</>}
          </span>}
        </Toggle>
        <Toggle testId="settings-cache-toggle" title={zh ? '在本机保留 AI 回复' : 'Cache model replies locally'}
          checked={draft.cache_enabled !== false} onChange={cache_enabled => update({ cache_enabled })}>
          {zh ? '回复可能含课内资料。最多保留 30 天、2,048 条或 64 MB。判分和手写作答不保留，这些回复不会随备份导出。'
            : 'Replies may include private material. Kept up to 30 days, 2,048 replies or 64 MiB. Grading and handwriting are excluded. Backups omit caches.'}
        </Toggle>
      </section>}
    </>
  );
}

export function RoleOptions(props: RoutesProps) {
  const { lang, draft, update } = props;
  const zh = lang === 'zh';
  return (
    <>
      <section className="nw-form-card">
        <SectionTitle icon={SlidersHorizontal} action={<button type="button" className="nw-form-button"
          data-testid="settings-roles-reset" disabled={!MODEL_ROLE_META.some(r => roleIsCustom(draft, r.id))}
          onClick={() => update(clearRoleOverrides())}>
          <RotateCcw size={15} />{zh ? '全部恢复为全局设置' : 'Reset all to global'}
        </button>}>{zh ? '任务与角色覆盖' : 'Task overrides'}</SectionTitle>
        <p className="nw-form-help">{zh ? '默认沿用主模型。单独关闭某个角色后，这类任务仅使用本地规则。' :
          'Roles inherit the core model by default. Turning a role off keeps its tasks on local rules.'}</p>
        <div className="nw-form-list">
          {MODEL_ROLE_META.map(role => {
            const custom = roleIsCustom(draft, role.id);
            const names = { index: '整理讲义', reasoning: '讲解与主评', vision: '看图与手写识别', auxiliary: '辅助阅卷' };
            return (
            <details key={role.id} className="nw-form-stack">
              <summary>
                {zh ? names[role.id] : role.en}
                <span className="nw-role-state" data-custom={custom}>
                  {custom ? (zh ? '已单独设置' : 'Customized') : (zh ? '跟随全局设置' : 'Follows global')}
                </span>
              </summary>
              <p className="nw-form-help">{zh ? role.descZh : role.descEn}</p>
              {custom && <button type="button" className="nw-form-button plain" onClick={() => update(clearRoleOverrides([role.id]))}>
                <RotateCcw size={14} />{zh ? '恢复为全局设置' : 'Use global settings'}</button>}
              <ModelFields {...props} role={role.id} label={zh ? '提供方' : 'Provider'} />
              {modelProvider(draft, role.id) !== 'offline' && <p className="nw-form-help">
                {zh ? '任务数据将发送至 ' : 'Task data goes to '}{destination(draft, role.id, lang)}
                {role.id === 'vision' && !draft.vision && (zh ? '（视觉识图已关闭）' : ' (vision disabled)')}
              </p>}
            </details>
            );
          })}
        </div>
      </section>
      <section className="nw-form-card">
        <SectionTitle icon={Database}>{zh ? '单次请求预算' : 'Request limits'}</SectionTitle>
        <div className="nw-form-grid">
          <label className="nw-form-field">
            <span>{zh ? '字符上限' : 'Character limit'}</span>
            <input className="nw-form-input" type="number" min={1} max={200000} value={draft.context_limit || ''}
              onChange={e => update({ context_limit: Number(e.target.value) })} />
            <small>{zh ? '默认按模型调整。手动指定范围为 1 到 200,000。' : 'Automatic per model unless you specify 1–200,000.'}</small>
          </label>
          <label className="nw-form-field">
            <span>{zh ? '超时（秒）' : 'Timeout (s)'}</span>
            <input className="nw-form-input" type="number" min={1} max={900} value={draft.timeout || ''}
              onChange={e => update({ timeout: Number(e.target.value) })} />
            <small>1 – 900</small>
          </label>
        </div>
      </section>
    </>
  );
}
