import { useEffect, useRef, useState, type FormEvent } from 'react';
import { BookOpen, CalendarDays, FileSearch, FileText, FolderPlus, Loader2, Plus, Trash2 } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { useTeacher } from '@/lib/teacher';
import { MaterialPicker } from '../MaterialPicker';
import { materialSize, stageMaterials, suggestedCourseName, type MaterialSelection } from '@/lib/materialSelection';
import type { CourseInfo, IngestPreview, Lang, MaterialLayer, MaterialPreview } from '@/lib/types';
import { toast } from '@/components/ui/sonner';
import { SectionTitle } from './Panel';
import { IndexOptions, type MaterialProps } from './MaterialOptions';
import { canReadScans, indexOptions, type IndexMode } from './modelPrivacy';

const roleLabels = {
  lecture: ['讲义', 'Lecture'], question_bank: ['题库', 'Question bank'],
  review: ['复习', 'Revision'], lab: ['实训', 'Lab'], other: ['其他', 'Other'],
};

const layers = {
  lecture: ['主干讲义', 'Lectures'], bank: ['真题题库', 'Questions'],
  reference: ['辅助参考', 'References'], ignore: ['建议忽略', 'Metadata'],
} as const;

function LayerSummary({ counts, zh }: { counts: MaterialPreview['layers']; zh: boolean }) {
  return <dl className="nw-form-kpis" data-testid="material-layers">
    {(Object.keys(layers) as MaterialLayer[]).map(k => (
      <div key={k}><dt>{layers[k][zh ? 0 : 1]}</dt><dd>{counts[k]}</dd></div>
    ))}
  </dl>;
}

type Setup = Pick<CourseInfo, 'template' | 'mode' | 'coach_mode' | 'daily_hours' | 'exam'>;
const defaults: Setup = { template: 'stem_formula', mode: 'closed', coach_mode: 'free', daily_hours: 2, exam: null };

function CourseSettings({ setup, change, lang, showPlan }: {
  setup: Setup; change: (s: Setup) => void; lang: Lang; showPlan: boolean;
}) {
  const zh = lang === 'zh';
  function setDate(days: number) {
    const date = new Date();
    date.setDate(date.getDate() + days);
    const exam = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map(n => String(n).padStart(2, '0')).join('-');
    change({ ...setup, exam });
  }
  return (
    <section className="nw-form-card">
      {showPlan && <>
      <SectionTitle icon={CalendarDays}>{zh ? '备考安排' : 'Study plan'}</SectionTitle>
      <div className="nw-form-grid">
        <label className="nw-form-field">
          <span>{zh ? '考试日期（可选）' : 'Exam date (optional)'}</span>
          <input type="date" className="nw-form-input" value={setup.exam ?? ''} data-testid="import-exam-date"
            onChange={e => change({ ...setup, exam: e.target.value || null })} />
        </label>
        <label className="nw-form-field">
          <span>{zh ? '每天学习几小时' : 'Hours per day'}</span>
          <input type="number" className="nw-form-input" min={0.01} max={24} step="any" required
            value={setup.daily_hours || ''} data-testid="import-daily-hours"
            onChange={e => change({ ...setup, daily_hours: Number(e.target.value) })} />
        </label>
      </div>
      <div className="nw-form-actions nw-date-options">
        {[3, 7, 14, 30].map(days => (
          <button type="button" key={days} className="nw-form-button plain" onClick={() => setDate(days)}>
            +{days}{zh ? ' 天' : 'd'}
          </button>
        ))}
        {setup.exam && <button type="button" className="nw-form-button plain"
          onClick={() => change({ ...setup, exam: null })}>{zh ? '清除日期' : 'Clear date'}</button>}
      </div>
      <div className="nw-form-grid">
        <label className="nw-form-field">
          <span>{zh ? '考试形式' : 'Exam mode'}</span>
          <select className="nw-form-input" value={setup.mode} data-testid="import-exam-mode"
            onChange={e => change({ ...setup, mode: e.target.value as CourseInfo['mode'] })}>
            <option value="closed">{zh ? '闭卷' : 'Closed book'}</option>
            <option value="open">{zh ? '开卷' : 'Open book'}</option>
          </select>
        </label>
        <label className="nw-form-field">
          <span>{zh ? '引导方式' : 'Coach mode'}</span>
          <select className="nw-form-input" value={setup.coach_mode} data-testid="import-coach-mode"
            onChange={e => change({ ...setup, coach_mode: e.target.value as CourseInfo['coach_mode'] })}>
            <option value="strict">{zh ? '逐步引导' : 'Step by step'}</option>
            <option value="free">{zh ? '自由探索' : 'Free exploration'}</option>
          </select>
        </label>
      </div>
      </>}
      <label className="nw-form-field">
        <span>{zh ? '学科模板' : 'Subject template'}</span>
        <select className="nw-form-input" value={setup.template} data-testid="import-template"
          onChange={e => change({ ...setup, template: e.target.value as CourseInfo['template'] })}>
          <option value="stem_formula">{zh ? '理工公式' : 'STEM & formulas'}</option>
          <option value="domain_anchor">{zh ? '人文规则' : 'Humanities & rules'}</option>
          <option value="cybersec_ops">{zh ? '网安与计算机实务' : 'Cybersecurity & CS'}</option>
        </select>
      </label>
    </section>
  );
}

type Props = MaterialProps & {
  courses?: CourseInfo[];
  courseNames: string[];
  selection?: MaterialSelection;
  onIntentChange?: (appendTo?: string) => void;
  onReady: (course: string) => void;
  onClose: () => void;
  active: boolean;
};

export function MaterialIntake({
  lang, settings, course, courses, courseNames, busy, active, onClose, runTask, notify,
  onImported, onRun, onReady, selection, onIntentChange,
}: Props) {
  const zh = lang === 'zh';
  const teacher = useTeacher();
  const [name, setName] = useState(() => selection && !selection.appendTo ? suggestedCourseName(selection, courseNames, lang) : '');
  const [dirs, setDirs] = useState([selection?.folder ?? '']);
  const [files, setFiles] = useState<File[]>(selection?.files ?? []);
  const [copied, setCopied] = useState<number | null>(null);
  const [appendTarget, setAppendTarget] = useState(selection?.appendTo);
  const [safe, setSafe] = useState(false);
  const [marked, setMarked] = useState(false);
  const [recognize, setRecognize] = useState(false);
  const [mode, setMode] = useState<IndexMode>('auto');
  const [setup, setSetup] = useState<Setup>(defaults);
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState<IngestPreview | null>(null);
  const [scan, setScan] = useState<MaterialPreview[] | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [includeMeta, setIncludeMeta] = useState(false);
  const [scanning, setScanning] = useState(false);
  const previewVersion = useRef(0);
  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => () => { mountedRef.current = false; }, []);
  const paths = Array.from(new Set(dirs.flatMap(path => path.split(/\r?\n/))
    .map(p => p.trim().replace(/^"(.+)"$/, '$1')).filter(Boolean)));
  const target = appendTarget || name.trim();
  const duplicate = !appendTarget && !preview && courseNames.includes(target);
  function chooseIntent(next?: string) {
    if (next === appendTarget) return;
    setAppendTarget(next);
    onIntentChange?.(next);
    setCourseName(name || (!next ? suggestedCourseName({ files, folder: paths[0] }, courseNames, lang) : ''));
  }
  const hasMaterials = !!files.length || !!paths.length;
  const existing = !!appendTarget && courseNames.includes(target);
  const targetInfo = courses?.find(c => c.name === target);
  const selected = preview?.courses.filter(c => c.selected && c.documents > 0 && !courseNames.includes(c.course)) ?? [];
  const showSettings = !existing || editing;
  const scanKey = JSON.stringify(paths);
  useEffect(() => {
    setScan(null);
    setPreviewError(false);
    setIncludeMeta(false);
    if (!active || preview || scanKey === '[]') return;
    let obsolete = false;
    const timer = window.setTimeout(async () => {
      try {
        const results: MaterialPreview[] = [];
        for (const path of JSON.parse(scanKey) as string[]) {
          results.push(await apiPost<MaterialPreview>('ingest_preview', { path, safe, single: true }));
          if (obsolete) return;
        }
        setScan(results);
      } catch { if (!obsolete) setPreviewError(true); }
    }, 300);
    return () => { obsolete = true; window.clearTimeout(timer); };
  }, [active, safe, scanKey, Boolean(preview)]);
  const counts = scan?.reduce((sum, row) => {
    for (const key of Object.keys(layers) as MaterialLayer[]) sum[key] += row.layers[key];
    return sum;
  }, { lecture: 0, bank: 0, reference: 0, ignore: 0 });
  const waitingForScan = !preview && paths.length > 0 && !scan;

  useEffect(() => {
    previewVersion.current++;
    setPreview(null);
    setScanning(false);
    setRecognize(false);
    setMode('auto');
    if (!paths.length) {
      setSafe(false);
      setMarked(false);
    }
  }, [dirs, files, safe]);

  useEffect(() => {
    if (!active) {
      setRecognize(false);
      setMode('auto');
    }
  }, [active]);

  function setCourseName(value: string) {
    if (editing) setSetup(defaults);
    setEditing(false);
    setRecognize(false);
    setMode('auto');
    setName(value);
  }

  function addMaterials(next: MaterialSelection) {
    if (!target) setCourseName(suggestedCourseName(next, courseNames, lang));
    const picked = next.files;
    if (picked) {
      // The legacy safe filter only understands question-bank directories.
      // Preview the expanded selection before confirming a mixed import.
      if (safe) {
        setSafe(false);
        toast.info(zh ? '加入单独文件后会同时整理文件夹内的其他资料，请重新核对范围。'
          : 'Adding files includes other documents in the folder. Review the updated preview before importing.');
      }
      setFiles(old => old.concat(picked));
    }
    if (next.folder && !paths.includes(next.folder)) setDirs([...paths, next.folder]);
  }

  async function previewSemester() {
    if (scanning || paths.length !== 1 || files.length || appendTarget) return;
    setRecognize(false);
    setMode('auto');
    if (preview) {
      setPreview(null);
      return;
    }
    const version = ++previewVersion.current;
    setScanning(true);
    try {
      const result = await apiPost<IngestPreview>('ingest_preview', { path: paths[0], safe });
      if (version !== previewVersion.current) return;
      setMarked(false);
      setEditing(false);
      setSetup(defaults);
      setPreview({
        ...result,
        courses: result.courses.map(c => ({ ...c, selected: c.selected && !courseNames.includes(c.course) })),
      });
    } catch (err) {
      if (version === previewVersion.current) toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      if (version === previewVersion.current) setScanning(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    const flags = indexOptions('ingest', mode, recognize && !safe && canReadScans(settings),
      { markedDirectory: marked, newCourse: !existing });
    if (flags.index_mode === 'ai' && !teacher.request('indexing')) return;
    const fields = showSettings ? {
      template: setup.template, mode: setup.mode, coach_mode: setup.coach_mode,
      daily_hours: setup.daily_hours, ...(setup.exam || editing ? { exam_date: setup.exam } : {}),
    } : {};
    setRecognize(false);
    void runTask(async () => {
      if (!hasMaterials) {
        await apiPost('setup', { course: target, ...fields });
        await onImported(target);
        toast.success(zh ? '课程已保存' : 'Course saved');
        if (mountedRef.current && activeRef.current) onClose();
        return;
      }
      const targets = preview ? selected.map(c => c.course) : [target];
      const completed = [];
      const allPaths = [...paths];
      if (files.length) {
        setCopied(0);
        try {
          allPaths.push(await stageMaterials(files, lang, setCopied));
        } finally {
          setCopied(null);
        }
      }
      for (const candidate of targets) {
        const source = preview ? { path: paths[0] + '/' + candidate } : allPaths.length === 1 ? { path: allPaths[0] } : { paths: allPaths };
        const result = await onRun('ingest', {
          course: candidate, ...source, ...fields, ...flags, safe, paper_source: !safe && marked,
          include_meta: includeMeta,
          ...(!existing ? { new_only: true } : {}),
        }, (zh ? '导入 · ' : 'Import · ') + candidate);
        if (!result) break;
        if (result.error) {
          toast.error(candidate + ' · ' + result.error);
          continue;
        }
        notify(candidate, result, !!preview);
        completed.push({ name: candidate, result });
      }
      if (preview) toast.info(zh ? `已导入 ${completed.length} / ${targets.length} 门课`
        : `Imported ${completed.length} / ${targets.length} courses`);
      if (completed.length) {
        const first = completed[0];
        await onImported(first.name, first.result);
        if (mountedRef.current && activeRef.current && !preview && !existing && !first.result.index?.paused && first.result.pages > 0) {
          onReady(first.name);
        }
        if (!mountedRef.current) return;
        setDirs(['']);
        setFiles([]);
        setAppendTarget(undefined);
        onIntentChange?.();
        setName('');
        setMarked(false);
        setSafe(false);
        setEditing(false);
        setSetup(defaults);
      }
    });
  }

  const ready = !busy && !scanning && !waitingForScan && (preview ? !!selected.length
    : !!target && !duplicate && targetInfo?.status !== 'archived' && (!appendTarget || existing) && (!existing || editing || hasMaterials));
  return (
    <form onSubmit={submit} className="nw-form-config">
      <fieldset className="nw-form-config" disabled={busy}>
        {!preview && (
          <section className="nw-form-card">
            <SectionTitle icon={BookOpen}>{zh ? '导入目标' : 'Destination'}</SectionTitle>
            <div className="nw-form-actions" role="group" aria-label={zh ? '导入方式' : 'Import mode'}>
              {courseNames.includes(selection?.appendTo || course) && (
                <button type="button" className={appendTarget ? 'nw-form-button primary' : 'nw-form-button'}
                  data-testid="import-append" aria-pressed={!!appendTarget} disabled={scanning}
                  onClick={() => chooseIntent(selection?.appendTo || course)}>
                  {selection?.appendTo && selection.appendTo !== course
                    ? (zh ? '追加到指定课程' : 'Append to selected course')
                    : (zh ? '追加到当前课程' : 'Append to current course')}
                </button>
              )}
              <button type="button" className={appendTarget ? 'nw-form-button' : 'nw-form-button primary'}
                aria-pressed={!appendTarget} disabled={scanning} onClick={() => chooseIntent()}>
                {zh ? '新建课程' : 'New course'}
              </button>
            </div>
            <label className="nw-form-field">
              <span>{appendTarget ? (zh ? '追加到' : 'Append to') : (zh ? '新课程名称' : 'New course name')}</span>
              {appendTarget
                ? <input className="nw-form-input" readOnly value={appendTarget} title={appendTarget} />
                : <input className="nw-form-input" type="text" autoComplete="off" aria-label={zh ? '课程名称' : 'Course name'}
                  placeholder={zh ? '选好资料后自动填写，也可以自己起名' : 'Choose materials for a suggested name'} data-testid="import-name" required maxLength={120}
                  value={name} onChange={e => setCourseName(e.target.value)} />}
            </label>
            {duplicate && targetInfo?.status !== 'archived' && <p role="alert" className="nw-form-note warn">
              {zh ? '此课程已存在。请换个名字，或打开对应课程后选择追加。' : 'Name already taken. Rename or append from that course.'}
            </p>}
            {targetInfo?.status === 'archived' ? <p role="alert" className="nw-form-note warn">
              {zh ? '这门课已归档。请换一个名字，或在课程库取消归档后再追加。' : 'Course archived. Choose another name or unarchive to add materials.'}
            </p> : existing && (
              <label className="nw-form-option">
                <input type="checkbox" checked={editing} data-testid="import-edit-config"
                  onChange={e => {
                    setEditing(e.target.checked);
                    setSetup(e.target.checked && targetInfo ? targetInfo : defaults);
                  }} />
                <span>{zh ? '同时修改这门课的备考安排' : 'Also change this course’s study plan'}</span>
              </label>
            )}
            {existing && !editing && targetInfo?.status !== 'archived' && <p className="nw-form-help">
              {zh ? '仅追加资料，保留原有备考安排。' : 'Adds material and preserves the study plan.'}
            </p>}
          </section>
        )}
        {!preview && <MaterialPicker lang={lang} variant="drawer" onSelect={addMaterials}
          disabled={busy || scanning || !active} appendTo={appendTarget} previous={files} />}
        {!!files.length && <section className="nw-form-card nw-picked" data-testid="picked-materials">
          <SectionTitle icon={FileText} action={<span className="nw-form-help">
            {materialSize(files.reduce((n, f) => n + f.size, 0))}
          </span>}>
            {zh ? `已选 ${files.length} 份文件` : `${files.length} file${files.length === 1 ? '' : 's'} selected`}
          </SectionTitle>
          <ul>
            {files.map((file, index) => (
              <li key={index}>
                <bdi title={file.name}>{file.name}</bdi>
                <small>{materialSize(file.size)}</small>
                <button type="button" className="nw-form-button plain icon" aria-label={(zh ? '移除 ' : 'Remove ') + file.name}
                  onClick={() => setFiles(old => old.filter((_, i) => i !== index))}><Trash2 size={16} aria-hidden /></button>
              </li>
            ))}
          </ul>
          <p className="nw-form-help">{zh ? '文件会复制到本机学习库。原件改动后，请重新添加。' : 'Your library keeps a local copy. Add the file again if the original changes.'}</p>
          {!paths.length && <label className="nw-form-option">
            <input type="checkbox" checked={marked} data-testid="import-paper-source"
              onChange={e => { setMarked(e.target.checked); setRecognize(false); }} />
            <span>{zh ? '这些都是真题，整理成试卷' : 'Treat all these files as past papers'}</span>
          </label>}
        </section>}
        {(!files.length || !!paths.length) && (
        <section className="nw-form-card nw-form-folders">
          <SectionTitle icon={FolderPlus} action={
            <button type="button" className="nw-form-button plain" onClick={() => setDirs(old => [...old, ''])}>
              <Plus size={15} aria-hidden />{zh ? '添加目录' : 'Add folder'}
            </button>
          }>{zh ? '资料文件夹' : 'Material folders'}</SectionTitle>
          {dirs.map((dir, index) => (
            <div className="nw-form-inline" key={index}>
              <input type="text" autoComplete="off" spellCheck={false} className="nw-form-input nw-form-code" value={dir}
                aria-label={(zh ? '资料目录 ' : 'Folder ') + (index + 1)} data-testid={`import-folder-${index}`}
                placeholder={zh ? '粘贴本地文件夹路径' : 'Paste a folder path'}
                onChange={e => {
                  const value = e.target.value;
                  setDirs(old => old.map((p, i) => index === i ? value : p));
                }}
                onPaste={e => {
                  const lines = e.clipboardData.getData('text/plain').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                  if (lines.length < 2) return;
                  e.preventDefault();
                  setDirs(old => old.flatMap((p, i) => index === i ? lines : [p]));
                }} />
              {(dirs.length > 1 || dir) && (
                <button type="button" className="nw-form-button plain icon" aria-label={(zh ? '移除目录 ' : 'Remove folder ') + (index + 1)}
                  onClick={() => setDirs(old => old.length === 1 ? [''] : old.filter((_, i) => i !== index))}>
                  <Trash2 size={16} aria-hidden />
                </button>
              )}
            </div>
          ))}
          {!paths.length ? <p className="nw-form-help">{zh
            ? '支持一次粘贴多行路径。新建课程可留空，稍后再补资料。' : 'Paste multiple paths, one per line. You can add material after creating a course.'}</p> : (
            <div className="nw-form-actions">
              {!files.length && <label className="nw-form-option">
                <input type="checkbox" checked={safe} onChange={e => { setSafe(e.target.checked); if (e.target.checked) setMarked(false); }} />
                <span>{zh ? '仅导入题库目录下的 MD / TXT 文本' : 'Only MD / TXT files in question bank folders'}</span>
              </label>}
              {!preview && !safe && <label className="nw-form-option">
                <input type="checkbox" checked={marked} data-testid="import-paper-source"
                  onChange={e => { setMarked(e.target.checked); setRecognize(false); }} />
                <span>{zh ? '标记为真题目录并拆卷' : 'Mark as past papers and split'}</span>
              </label>}
            </div>
          )}
          {paths.length === 1 && !files.length && !appendTarget && (
            <button type="button" className="nw-form-button" data-testid="semester-preview" disabled={scanning}
              onClick={previewSemester}>
              {scanning ? <Loader2 size={16} className="animate-spin" /> : <FileSearch size={16} aria-hidden />}
              {preview ? (zh ? '返回单课导入' : 'Back to one course')
                : (zh ? '预览学期目录，批量建课' : 'Preview semester folder')}
            </button>
          )}
          {waitingForScan && <p role="status" className="nw-form-help">{previewError
            ? zh ? '暂时无法预览，请检查目录路径和读取权限。' : 'Check the folder path and access.'
            : zh ? '正在本机预览目录…' : 'Scanning locally…'}</p>}
          {counts && <div className="nw-form-stack">
            <LayerSummary counts={counts} zh={zh} />
            <details>
              <summary>{zh ? '检查分类与忽略项' : 'Inspect classifications'}</summary>
              <div className="nw-form-list nw-form-compact-list">
                {scan?.flatMap((result, i) => [...result.files].sort((a, b) => Number(b.layer === 'ignore') - Number(a.layer === 'ignore'))
                  .slice(0, 50).map(f => <p key={i + f.path} className="nw-form-help">
                    {layers[f.layer][zh ? 0 : 1]} · {f.path}
                  </p>))}
                <small>{zh ? '每个目录预览前 50 项，优先显示忽略项。' : 'First 50 per folder, ignored items first.'}</small>
              </div>
            </details>
          </div>}
          {Boolean(counts?.ignore || selected.some(c => c.layers?.ignore)) && (
            <label className="nw-form-option">
              <input type="checkbox" data-testid="include-meta" checked={includeMeta} onChange={e => setIncludeMeta(e.target.checked)} />
              <span>{zh ? '也导入建议忽略的学习记录、索引和杂项' : 'Include suggested exclusions such as logs and metadata'}</span>
            </label>
          )}
          {preview && (
            <div data-testid="semester-courses" className="nw-form-stack">
              <p className="nw-form-help">{zh ? `${preview.courses.length} 门候选课，${preview.documents} 份文档。跳过 ${preview.skipped_noise} 项，超限 ${preview.oversize} 项。`
                : `${preview.courses.length} courses, ${preview.documents} files, ${preview.skipped_noise} skipped, ${preview.oversize} oversized.`}</p>
              <div className="nw-form-list nw-form-compact-list">
                {preview.courses.map((item, idx) => {
                  const duplicate = courseNames.includes(item.course);
                  return <div key={item.course}>
                    <label className="nw-form-option">
                      <input type="checkbox" checked={!duplicate && item.selected}
                        disabled={duplicate || !item.documents}
                        onChange={() => {
                          setRecognize(false);
                          setMode('auto');
                          setPreview({ ...preview, courses: preview.courses.map((v, i) =>
                            idx === i ? { ...v, selected: !v.selected } : v) });
                        }} />
                      <strong>{item.course}</strong>
                      <small>{duplicate ? (zh ? '已存在' : 'Already exists')
                        : (zh ? `${item.documents} 份资料` : `${item.documents} files`)}</small>
                    </label>
                    {item.layers && <LayerSummary counts={item.layers} zh={zh} />}
                    {item.roles.map(r => <p className="nw-form-help" key={r.name}>
                      {roleLabels[r.role][zh ? 0 : 1]} · {r.name} ({r.documents})
                    </p>)}
                    {!!item.files?.length && (
                      <details><summary>{zh ? '预估资料优先级' : 'Estimated priorities'}</summary>
                        {item.files.map(f => <p className="nw-form-help" key={f.path}>
                          <strong>{f.tier}</strong> · {f.path} · {f.reason}
                        </p>)}
                      </details>
                    )}
                  </div>;
                })}
              </div>
            </div>
          )}
        </section>
        )}
        {hasMaterials && (
          <IndexOptions task="ingest" newCourse={!existing} lang={lang} settings={settings} mode={mode} setMode={setMode}
            recognize={recognize} setRecognize={setRecognize} marked={marked} safe={safe} />
        )}
        {showSettings && <details className="nw-form-stack" open={editing || undefined}>
          <summary>{editing ? (zh ? '备考安排' : 'Study plan') : (zh ? '更多课程选项' : 'More course options')}</summary>
          <CourseSettings setup={setup} change={setSetup} lang={lang} showPlan={editing || !hasMaterials} />
        </details>}
      </fieldset>
      <div className="nw-form-sticky-submit">
        {copied !== null && <span role="status" className="nw-form-help nw-copy-count">
          {zh ? '正在复制' : 'Copying'} {copied} / {files.length}</span>}
        <button type="button" className="nw-form-button" onClick={onClose}>
          {busy ? (zh ? '后台运行' : 'Run in background') : (zh ? '取消' : 'Cancel')}
        </button>
        <button type="submit" className="nw-form-button primary" data-testid="import-submit-btn" disabled={!ready}>
          {busy && <Loader2 size={16} className="animate-spin" />}
          {preview ? (zh ? `导入 ${selected.length} 门课` : `Import ${selected.length} courses`)
            : appendTarget ? (editing && !hasMaterials ? (zh ? '保存课程' : 'Save course') : (zh ? '追加资料' : 'Add materials'))
            : hasMaterials ? (zh ? '新建课程并导入' : 'Create and import') : (zh ? '新建课程' : 'Create course')}
        </button>
      </div>
    </form>
  );
}
