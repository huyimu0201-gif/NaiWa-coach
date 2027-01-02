import { FileScan, ListTree, Loader2 } from 'lucide-react';
import type { IngestStats, Lang, PaperSplitResult, SettingsConfig } from '@/lib/types';
import type { OutlineMap } from '@/lib/outlinePublication';
import { TraceCapsule } from '@/components/ui/TraceCapsule';
import { UnverifiedReply } from '@/components/ui/UnverifiedReply';
import { useStore, useWorkspace } from '@/lib/workspaceStore';
import { useTeacher } from '@/lib/teacher';
import { teacherStatus } from '@/lib/teacherSetup';
import { STAGE_LABELS } from '@/lib/i18n';
import { toast } from '@/components/ui/sonner';
import { SectionTitle } from './Panel';
import {
  canReadScans, offersAIIndex, type ImportTask, type IndexMode,
} from './modelPrivacy';

export interface MaterialProps {
  lang: Lang;
  settings?: SettingsConfig | null;
  course: string;
  busy: boolean;
  onRun: (
    task: ImportTask,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: IngestStats & PaperSplitResult) => void,
  ) => Promise<(IngestStats & PaperSplitResult) | null>;
  onImported: (course: string, stats?: IngestStats, restored?: OutlineMap) => Promise<void>;
  runTask: (work: () => Promise<void>) => Promise<void>;
  notify: (course: string, result: IngestStats & PaperSplitResult, batch?: boolean) => void;
}

export function ScanConsent({ task, permitted, onChange, lang, settings, marked = false }: {
  task: ImportTask;
  permitted: boolean;
  onChange: (value: boolean) => void;
  lang: Lang;
  settings?: SettingsConfig | null;
  marked?: boolean;
}) {
  const zh = lang === 'zh';
  const available = canReadScans(settings);
  const scope = task === 'paper_split'
    ? (zh ? '允许识别本次所拆试卷和配对答案的扫描页' : 'Allow scans from the selected papers and their answer keys')
    : task === 'sync'
      ? (zh ? '本次同步允许识别本课扫描页，包括已标记的试卷和答案' : 'Allow course scans on this sync, including marked papers and answer keys')
      : (zh ? '本次允许识别课程中未封存的扫描页' : 'Allow unsealed course scans this time');
  if (marked) return (
    <p className="nw-form-help">
      {zh ? '本次不发送扫描图像。若需识别封存试卷，请在「拆卷」中单独授权。'
        : 'No scan images will be sent. Authorize sealed paper images separately under Papers.'}
    </p>
  );
  return (
    <div>
      <label className="nw-form-option">
        <input type="checkbox" disabled={!available}
          data-testid={`${task}-recognize-scans`} checked={available && permitted}
          onChange={e => onChange(e.target.checked)} />
        <span>{scope}</span>
      </label>
      {settings && available ? (
        <p className={permitted ? 'nw-form-note warn' : 'nw-form-help'}>
          {zh ? '勾选后，符合条件的页面图像会逐页发送至 ' : 'If allowed, eligible page images go to '}
          <bdi>{teacherStatus(settings, null, lang, 'vision').destination}</bdi>
          {task === 'sync' && (zh ? '。只需普通资料时，请改用「重新分章」。'
            : '. Choose Re-index to scan unsealed materials only.')}
        </p>
      ) : (
        <p className="nw-form-help">{zh ? '需要读图片时，可在设置中连接 AI 老师并开启识图。'
          : 'To read scans, connect an AI teacher and enable image reading in Settings.'}</p>
      )}
    </div>
  );
}

export function IndexOptions({ mode, setMode, task, recognize, setRecognize, lang, settings, marked, safe, newCourse }: {
  mode: IndexMode;
  setMode: (next: IndexMode) => void;
  task: Exclude<ImportTask, 'paper_split'>;
  recognize: boolean;
  setRecognize: (value: boolean) => void;
  lang: Lang;
  settings?: SettingsConfig | null;
  marked?: boolean;
  safe?: boolean;
  newCourse?: boolean;
}) {
  const zh = lang === 'zh';
  const teacher = useTeacher();
  const localOnly = !offersAIIndex(task, newCourse);
  const index = teacherStatus(settings ?? null, null, lang, 'index');
  return (
    <section className="nw-form-card">
      <SectionTitle icon={ListTree}>{zh ? '整理方式' : 'Organize materials'}</SectionTitle>
      {localOnly ? <p className="nw-form-help">{zh
        ? '仅在本机整理新增资料。导入后可在「来源与分级 → 重新分章」预览并确认 AI 增量合并。'
        : 'New files are organized locally. Go to Sources → Re-index to preview and confirm an AI merge.'}</p> : <>
      <div className="nw-form-radio-row" role="group" aria-label={zh ? '整理方式' : 'Organize materials'}>
        {([
          ['auto', '在本机整理', 'On this computer'],
          ['ai', '用 AI 编排课程', 'Organize with AI'],
        ] as const).map(([value, cn, en]) => (
          <button key={value} type="button" aria-pressed={mode === value} className="nw-form-button"
            data-testid={`${task}-index-${value}`} onClick={() => {
              if (value === 'ai' && !teacher.request('indexing')) return;
              setMode(value);
              if (value === 'auto' || task === 'index') setRecognize(false);
            }}>
            {zh ? cn : en}
          </button>
        ))}
      </div>
      {mode === 'ai' ? (
        task === 'index' ? <p className="nw-form-help">{zh ? '若需识图，请先在「在本机整理」中单独识别，再预览 AI 分章范围。'
          : 'For scans, recognize them separately under On this computer before previewing the AI request.'}</p> : index.configured
          ? <p className="nw-form-note warn">
            {zh ? '按真题与先修关系编排课程。相对路径、文件名、资料分类、抽样内容、题干、页面摘要和大纲会发送至 '
              : 'Build a prerequisite-based course. Relative paths, filenames, classifications, samples, question text, summaries and outline go to '}
            <bdi>{index.destination}</bdi>
            {zh ? '。中断后可在「重新分章」中继续。' : '. Re-index with AI to resume.'}
          </p>
          : <p className="nw-form-help">{zh ? '请先连接 AI 老师，也可以选择在本机整理。'
            : 'Connect an AI teacher or choose to organize on this computer.'}</p>
      ) : <p className="nw-form-help">
        {mode === 'auto' ? (zh ? '根据资料内容自动分章。' : 'Organize chapters from your materials.')
          : (zh ? '用文件夹结构快速建立目录。' : 'Create a quick outline from folders.')}
        {!recognize && (zh ? '无需连接 AI。' : ' No AI needed.')}
      </p>}
      </>}
      {!safe && !(task === 'index' && mode === 'ai') && (task !== 'ingest' || canReadScans(settings)) && <ScanConsent task={task} lang={lang} settings={settings} permitted={recognize}
        onChange={setRecognize} marked={marked} />}
    </section>
  );
}

export function ImportProgress({ lang }: { lang: Lang }) {
  const jobs = useStore(useWorkspace().jobs);
  const current = Object.values(jobs).find(job => job.isIndexJob);
  const progress = current?.progress;
  const zh = lang === 'zh';
  return (
    <div className="nw-form-note nw-form-actions" role="status">
      <Loader2 size={17} className="animate-spin" />
      <span>{progress ? `${STAGE_LABELS[progress.stage]?.[lang] ?? progress.stage} ${progress.current} / ${progress.total}`
        : (zh ? '正在处理资料…' : 'Processing materials…')}</span>
      {current && <span>{zh ? '关闭面板后仍会继续。' : 'You can close this panel.'}</span>}
    </div>
  );
}

type Stats = IngestStats & PaperSplitResult;
function paperStats(stats: Stats) {
  return stats.paper_split ?? (stats.papers !== undefined ? stats : undefined);
}

export function announceResult(stats: Stats, lang: Lang) {
  const zh = lang === 'zh';
  const scans = stats.scan_recognition;
  const paper = paperStats(stats);
  const summary: string[] = [];
  if (stats.pages !== undefined) summary.push(zh ? `${stats.pages} 页` : `${stats.pages} pages`);
  if (stats.questions !== undefined) summary.push(zh ? `${stats.questions} 题` : `${stats.questions} questions`);
  if (scans) summary.push(scans.code === 'vision_unavailable'
    ? (zh ? '暂时无法看图' : 'Vision unavailable')
    : zh ? `识别 ${scans.recognized}，缓存 ${scans.cached}，待处理 ${scans.pending}，失败 ${scans.failed}，新增 ${scans.questions} 题`
      : `Scanned ${scans.recognized}, cached ${scans.cached}, pending ${scans.pending}, failed ${scans.failed}, added ${scans.questions} questions`);
  if (paper) summary.push(zh ? `试卷识别 ${paper.recognized_pages ?? 0} 页，缓存 ${paper.cached_scans ?? 0}，未读 ${paper.unreadable_pages ?? 0}`
    : `Paper scans ${paper.recognized_pages ?? 0}, cached ${paper.cached_scans ?? 0}, unreadable ${paper.unreadable_pages ?? 0}`);
  if (stats.missing_folders) summary.push(zh ? `${stats.missing_folders} 个目录离线，保留原内容` : `${stats.missing_folders} folders offline, contents kept`);
  if (stats.index?.published === false) {
    toast.warning([zh ? '本次未发布新目录' : 'No new outline was published', stats.warning || stats.index.warning].filter(Boolean).join('\n'));
    return;
  }
  const message = [stats.index?.paused ? zh ? '分章进度已保存' : 'Progress saved' : zh ? '处理完成' : 'Completed', ...summary].join(' · ');
  if (scans?.code || scans?.failed || paper?.unreadable_pages || stats.missing_folders || stats.warning) {
    toast.warning([message, stats.warning].filter(Boolean).join('\n'));
  } else toast.success(message);
}

export function MaterialResult({ course, stats, lang, onPapers }: {
  course: string;
  stats: Stats;
  lang: Lang;
  onPapers?: () => void;
}) {
  const zh = lang === 'zh';
  const scans = stats.scan_recognition;
  const paper = paperStats(stats);
  const candidates = stats.paper_candidates?.filter(s => s.role === 'candidate').length ?? 0;
  const counters = [
    [zh ? '文件' : 'Files', stats.files], [zh ? '页面' : 'Pages', stats.pages],
    [zh ? '题目' : 'Questions', stats.questions], [zh ? '考点' : 'Topics', stats.index?.concepts],
    [zh ? '已更新' : 'Updated', stats.updated], [zh ? '无变化' : 'Unchanged', stats.unchanged],
    [zh ? '图像页' : 'Scans', stats.ocr || undefined], [zh ? '已跳过' : 'Skipped', stats.skipped_noise || undefined],
    [zh ? '复用批次' : 'Reused', stats.index?.reused_batches],
    [zh ? '待核验考点' : 'Topics to verify', stats.index?.pending_ids?.length],
    [zh ? '去重页' : 'Duplicates', stats.index?.duplicates || undefined],
    [zh ? '补齐页' : 'Repaired', stats.index?.repaired_pages || undefined],
    [zh ? '局部兜底' : 'Local fallback', stats.index?.isolated_pages || undefined],
  ] as const;
  return (
    <section className="nw-form-card" role="status" data-testid="material-result">
      <SectionTitle icon={FileScan}>{course} · {zh ? '处理结果' : 'Results'}</SectionTitle>
      {stats.index?.published === false && <p className="nw-form-note warn">{zh ? '本次未发布新目录' : 'No new outline was published'}</p>}
      <dl className="nw-form-kpis">
        {counters.map(([label, value]) => value != null && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      {stats.pages > 0 && stats.questions === 0 && (
        <p className="nw-form-note" data-testid="material-reading-guide">
          {zh ? '本批资料可在「问老师」阅读和自测。要练原题，可追加带题干和答案的题库，例如分两行写「Q: 3 × 5 = ?」和「Answer: 15」。'
            : 'Read and self-check in Ask Teacher. To practice original questions, add a file with “Q: 3 × 5 = ?” and “Answer: 15” on separate lines.'}
        </p>
      )}
      {scans && (
        <div data-testid="scan-recognition" className={scans.code || scans.failed ? 'nw-form-note warn' : 'nw-form-note good'}>
          <strong>{zh ? '普通资料识别' : 'Unsealed scans'}</strong>
          {scans.code === 'vision_unavailable' && <p>{zh ? '暂时无法看图。请检查 AI 老师连接，并在「学习与资料隐私」中允许看图。'
            : 'Vision unavailable. Check your vision settings before retrying.'}</p>}
          <p>{zh ? `已识别 ${scans.recognized} 页，命中缓存 ${scans.cached} 页，待处理 ${scans.pending} 页，失败 ${scans.failed} 页，新增 ${scans.questions} 题。`
            : `Scanned ${scans.recognized}, cached ${scans.cached}, pending ${scans.pending}, failed ${scans.failed}, added ${scans.questions} questions.`}</p>
        </div>
      )}
      {paper && (
        <div data-testid="paper-recognition" className={paper.unreadable_pages ? 'nw-form-note warn' : 'nw-form-note good'}>
          <strong>{zh ? '试卷与答案' : 'Papers & answer keys'}</strong>
          <p>{zh ? `已识别 ${paper.recognized_pages ?? 0} 页，命中缓存 ${paper.cached_scans ?? 0} 页，未读取 ${paper.unreadable_pages ?? 0} 页，新增 ${paper.new_questions ?? 0} 题。`
            : `Scanned ${paper.recognized_pages ?? 0}, cached ${paper.cached_scans ?? 0}, unreadable ${paper.unreadable_pages ?? 0}, added ${paper.new_questions ?? 0} questions.`}</p>
        </div>
      )}
      {!!stats.missing_folders && <p className="nw-form-note warn">{zh ? `${stats.missing_folders} 个目录离线，已保留上次有效内容。`
        : `${stats.missing_folders} folders offline. Last valid content kept.`}</p>}
      {!!stats.missing_adapter && <p className="nw-form-note warn">{zh ? `${stats.missing_adapter} 份资料缺少转换器，请尝试先转成 DOCX 或 PPTX。`
        : `${stats.missing_adapter} documents need a reader. Try DOCX or PPTX.`}</p>}
      {stats.pages === 0 && !stats.unchanged && <p className="nw-form-note warn">
        {zh ? '没有读到可学习的内容。请检查文件是否为空或受密码保护，也可以换一份讲义。'
          : 'No readable pages found. Check for empty or password-protected files, or try different notes.'}
      </p>}
      {stats.material_health && (stats.pages !== 0 || !!stats.unchanged) && (
        <div data-testid="import-material-health" className="nw-form-note">
          <strong>{zh ? '资料健康摘要' : 'Material health'}</strong>
          <p>
            {[
              stats.material_health.scan_pages ? (zh ? `扫描页 ${stats.material_health.scan_pages}（可按需转写）` : `${stats.material_health.scan_pages} scan pages`) : '',
              stats.material_health.conflicts ? (zh ? `来源冲突 ${stats.material_health.conflicts}` : `${stats.material_health.conflicts} conflicts`) : '',
              stats.material_health.duplicate_copies ? (zh ? `重复 ${stats.material_health.duplicate_copies}` : `${stats.material_health.duplicate_copies} duplicates`) : '',
              stats.material_health.version_files ? (zh ? `相近版本 ${stats.material_health.version_files}` : `${stats.material_health.version_files} related versions`) : '',
              stats.material_health.unverified_pages ? (zh ? `未核验 ${stats.material_health.unverified_pages}` : `${stats.material_health.unverified_pages} unverified`) : '',
              stats.material_health.pending_review ? (zh ? `待核对 ${stats.material_health.pending_review}` : `${stats.material_health.pending_review} pending review`) : '',
            ].filter(Boolean).join(' · ') || (zh ? '全部已导入资料结构完整，无异常项。' : 'All imported pages look clean.')}
          </p>
        </div>
      )}
      {stats.new_t0_detected && <p className="nw-form-note">{zh ? '发现新的重点资料。' : 'New priority materials found.'}</p>}
      {(stats.warning || stats.index?.warning) && <p className="nw-form-note warn">{stats.warning || stats.index?.warning}</p>}
      <UnverifiedReply text={stats.index?.raw_output} lang={lang} />
      {stats.index?.paused && <p className="nw-form-note">{zh ? '已保存进度。在「来源与分级」选择「重新分章」，再用 AI 编排课程即可继续。' : 'Progress saved. Choose Re-index in Sources, then organize with AI to resume.'}</p>}
      {candidates > 0 && onPapers && (
        <button type="button" className="nw-form-button" onClick={onPapers}>
          {zh ? `确认 ${candidates} 份候选试卷` : `Review ${candidates} candidate papers`}
        </button>
      )}
      <TraceCapsule trace={stats.trace} lang={lang} />
    </section>
  );
}
