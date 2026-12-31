import { useMemo, useState } from 'react';
import { ArrowRight, Check, ChevronDown, Play } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { NumberFlow, NumberFlowGroup } from '@/components/ui/NumberFlow';
import { depthLabel, lessonPath } from '@/lib/today';
import { toast } from '@/components/ui/sonner';
import type { ConceptSummary, Lang, OutlineResponse } from '@/lib/types';
import { StudyLandscape } from './StudyLandscape';
import { StudyProgressTrack } from '../StudyProgressTrack';

type Props = {
  course: string;
  outline: OutlineResponse;
  lang: Lang;
  onLearn: (id: number) => void;
  onRefresh: () => Promise<void>;
  onMock: () => void;
};

type ChapterInfo = ReturnType<typeof lessonPath>['chapters'][number];

function Placement({ course, samples, zh, onRefresh, onClose }: Pick<Props, 'course' | 'onRefresh'> & {
  samples: ConceptSummary[]; zh: boolean; onClose: () => void;
}) {
  const [levels, setLevels] = useState<Record<number, number>>(() =>
    Object.fromEntries(samples.filter(n => n.assessed).map(n => [n.id, n.assessment])));
  const [busy, setBusy] = useState(false);
  const labels = zh ? ['完全不懂', '有点印象', '基本理解'] : ['New to me', 'Familiar', 'I get it'];
  const ready = samples.every(n => levels[n.id] != null);
  async function save() {
    if (!ready || busy) return;
    setBusy(true);
    try {
      const answers = samples.map(({ id }) => ({ id, assessment: levels[id] }));
      await apiPost('placement', { course, answers });
      await onRefresh();
      onClose();
    } catch {
      toast.error(zh ? '未能保存摸底结果，请刷新课程再试。' : 'Could not save. Refresh the course and try again.');
    } finally { setBusy(false); }
  }
  return <div className="nw-placement nw-swap-in" data-testid="placement">
    <h3>{zh ? '30 秒摸底' : '30-second check-in'}</h3>
    <p className="nw-caption">{zh ? '凭第一感觉选。老师会结合考期和每天可用时间调整讲解深度，复习记录不变。'
      : 'Go with your first impression. This adjusts lesson depth alongside your exam date and daily time. Review history stays intact.'}</p>
    {samples.map(item => <fieldset key={item.id} disabled={busy}>
      <legend>{item.title}</legend>
      <div className="nw-segment">
        {labels.map((label, index) => <button key={label} aria-pressed={levels[item.id] === index}
          onClick={() => setLevels(previous => ({ ...previous, [item.id]: index }))}>{label}</button>)}
      </div>
    </fieldset>)}
    <div className="nw-actions">
      <button className="nw-btn primary" disabled={busy || !ready} data-testid="save-placement" onClick={save}>
        {busy ? (zh ? '正在调整…' : 'Applying…') : (zh ? '调整讲解深度' : 'Apply to lessons')}
      </button>
      <button className="nw-btn" disabled={busy} onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
    </div>
  </div>;
}

function Coverage({ row, zh }: { row?: NonNullable<OutlineResponse['coverage']>[number]; zh: boolean }) {
  if (!row) return null;
  const notes = row.missing_lecture ? (zh ? '缺讲义' : 'No lecture') : (zh ? '讲义 ' + row.lecture_pages + ' 页' : row.lecture_pages + ' lecture pages');
  const bank = row.missing_bank ? (zh ? '缺题库' : 'No exercises') : (zh ? '原题 ' + row.questions + ' 道' : row.questions + ' exercises');
  return <span className="nw-caption">{notes} · {bank}
    {row.reference_pages > 0 && (zh ? ' · 参考 ' + row.reference_pages + ' 页' : ' · ' + row.reference_pages + ' reference pages')}
  </span>;
}

function Chapter({ chapter, coverage, zh, current, onLearn }: Pick<Props, 'onLearn'> & {
  chapter: ChapterInfo;
  coverage?: NonNullable<OutlineResponse['coverage']>[number];
  zh: boolean;
  current: number;
}) {
  const [limit, setLimit] = useState(10);
  const [open, setOpen] = useState(false);
  return <details className="nw-details" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>
      <span><strong>{chapter.title}</strong><Coverage row={coverage} zh={zh} /></span>
      <span>{chapter.passed} / {chapter.lessons.length}</span><ChevronDown />
    </summary>
    {open && <div className="nw-chapter-lessons">
      {chapter.lessons.slice(0, limit).map(item =>
        <button className="nw-review-link" key={item.id} onClick={() => onLearn(item.id)} aria-current={item.id === current ? 'step' : undefined}>
          {item.lesson_passed ? <Check /> : <Play />}
          <span>{item.title}</span>
          <small>{item.lesson_passed ? (zh ? '已通' : 'Passed') : depthLabel(item.depth, zh)}</small>
        </button>
      )}
      {chapter.lessons.length > limit && <button className="nw-link" onClick={() => setLimit(n => n + 20)}>
        {zh ? '更多小节' : 'More lessons'}<ChevronDown />
      </button>}
    </div>}
  </details>;
}

export function LessonPath({ course, outline, lang, onLearn, onRefresh, onMock }: Props) {
  const zh = lang === 'zh';
  const [checking, setChecking] = useState(false);
  const [limit, setLimit] = useState(5);
  const { chapters, current, chapter, passed, samples, done, coverage, sprint } = useMemo(() => lessonPath(outline), [outline]);
  if (!current || !chapter) return null;
  const emergency = outline.emergency;
  const assessed = samples.length > 0 && samples.every(n => n.assessed);
  const total = outline.concepts.length;
  const minutes = Math.max(1, Math.round(outline.daily_hours * 60));
  const position = chapters.indexOf(chapter);
  const heading = done ? (zh ? '全部小节已通' : 'All lessons passed') : current.title;
  return <>
    <section className="nw-sheet nw-pack nw-lessons" data-testid="lesson-path">
      <div className="nw-next">
        <StudyLandscape />
        <div className="nw-next-copy">
          <div className="nw-eyebrow">{zh ? '跟老师按章学' : 'Learn with your tutor'}
            {' · '}{zh ? '第 ' + (position + 1) + ' / ' + chapters.length + ' 章' : 'Chapter ' + (position + 1) + ' / ' + chapters.length}
          </div>
          <h2 title={heading} data-testid="next-lesson">{heading}</h2>
          <p className="nw-lesson-context">{chapter.title !== heading && chapter.title + ' · '}{zh ? '本章已通 ' : 'Passed '}
            {chapter.passed} / {chapter.lessons.length}</p>
          <p><strong data-testid="lesson-depth">{depthLabel(current.depth, zh)}</strong> · {zh ? '每天 ' + minutes + ' 分钟' : minutes + ' min/day'}</p>
          <div className="nw-actions">
            <button className="nw-btn primary" data-testid="dashboard-primary-cta" onClick={() => onLearn(current.id)}>
              <Play fill="currentColor" />
              {done ? (zh ? '重听第一节' : 'Revisit first lesson') : passed ? (zh ? '继续上课' : 'Continue lesson') : (zh ? '跟老师上课' : 'Start lesson')}
            </button>
            {!!samples.length && <button className="nw-btn" data-testid="start-placement" aria-expanded={checking}
              onClick={() => setChecking(v => !v)}>
              {assessed ? (zh ? '重新摸底' : 'Reassess') : (zh ? '30 秒摸底' : '30-second check-in')}
            </button>}
          </div>
        </div>
      </div>
      {checking && <Placement course={course} samples={samples} zh={zh} onRefresh={onRefresh} onClose={() => setChecking(false)} />}
      <div className="nw-lesson-progress">
        <div>
          <span aria-label={(zh ? '全课已通 ' : 'Course progress ') + passed + ' / ' + total}>
            <NumberFlowGroup>
              {zh ? '全课已通 ' : 'Course progress '}<NumberFlow value={passed} /> / <NumberFlow value={total} />
            </NumberFlowGroup>
          </span>
          <StudyProgressTrack value={passed} max={total} label={zh ? '全课进度' : 'Course progress'} />
        </div>
        <Coverage row={coverage.get(current.chapter)} zh={zh} />
      </div>
    </section>
    {emergency && <section className="nw-sheet nw-urgent" data-testid="emergency-mode">
      <div>
        <h3>{zh ? '紧急模式' : 'Exam sprint'}</h3>
        <p className="nw-caption">{zh ? '先学高频考点和它们的先修知识。核心内容仍会逐步讲透。'
          : 'High-frequency topics and their prerequisites come first. Core topics stay in depth.'}</p>
        {!!sprint.length && <ol className="nw-sprint-chain" aria-label={zh ? '核心考点顺序' : 'Core lessons'}>
          {sprint.map((item, index) => <li key={item.id}>
            {index > 0 && <ArrowRight aria-hidden="true" />}
            <button className="nw-link" onClick={() => onLearn(item.id)}>{item.title}</button>
          </li>)}
        </ol>}
      </div>
      <button className="nw-btn" onClick={onMock}>{zh ? '冲刺模考' : 'Mock exam'}<ArrowRight /></button>
    </section>}
    <section className="nw-sheet nw-queue nw-chapters" data-testid="chapter-coverage">
      <h2 className="nw-section-title">{zh ? '章节与资料' : 'Chapters and sources'}</h2>
      {chapters.slice(0, limit).map(row => <Chapter key={row.title} chapter={row}
        coverage={coverage.get(row.title)} zh={zh} current={current.id} onLearn={onLearn} />)}
      {limit < chapters.length && <button className="nw-link" onClick={() => setLimit(n => n + 12)}>
        {zh ? '更多章节' : 'More chapters'} · {chapters.length - limit}<ChevronDown />
      </button>}
    </section>
  </>;
}
