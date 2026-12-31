import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronRight, HelpCircle } from 'lucide-react';
import { apiPost } from '@/lib/api';
import { getLocalTimezone } from '@/lib/utils';
import { mistakeTagLabel } from '@/lib/i18n';
import { useWorkspace } from '@/lib/workspaceStore';
import { useStepMotion } from '@/lib/prismMotion';
import { defaultStep, formulaMarkup, labels, tracePrompt, traceQuestions } from '@/lib/graphTrace';
import type { StudyGraph, Trace, TracePlan, TraceQuestion, TraceSource } from '@/lib/graphTrace';
import type { Lang, PriorityItem } from '@/lib/types';
import { StreamMarkdown } from '@/components/ui/StreamMarkdown';
import { GraphIndex } from './GraphIndex';
import '@/styles/graph-trace.css';

type Props = TracePlan & {
  graph: StudyGraph;
  course: string;
  lang: Lang;
  open: (id: number) => void;
  initialTraceId?: number;
  initialTraceQuestionId?: number;
  initialVia?: number;
  initialStartId?: number;
};
type Choice = { concept_id?: number; via?: number };
const names = {
  paper: ['试卷原题', 'Exam item'],
  t0: ['T0 原题', 'T0 original'],
  original: ['关联原题', 'Original'],
  added: ['补充练习', 'Extra practice'],
};
const oldTags: Record<string, [string, string]> = {
  calculation: ['计算粗心', 'Calculation error'],
  omission: ['漏掉得分点', 'Missing step'],
  choice: ['选项误判', 'Wrong choice'],
  uncertain: ['不确定', 'Uncertain'],
};

function Source({ item, zh }: { item: TraceSource; zh: boolean }) {
  const ui = useWorkspace();
  return (
    <button
      type="button"
      className="nw-trace-source"
      data-testid="trace-source"
      title={zh ? '核对原文页' : 'Check source page'}
      onClick={() => ui.source.set({ pageId: item.page_id, cite: item.cite, quote: item.quote })}
    >
      {item.cite}
    </button>
  );
}

function Cycle({
  items,
  value,
  onChange,
  label,
}: {
  items: TraceQuestion[];
  value: TraceQuestion;
  onChange: (id: number) => void;
  label: string;
}) {
  if (items.length < 2) return null;
  const index = items.indexOf(value);
  return (
    <button
      type="button"
      aria-label={label}
      className="nw-trace-cycle"
      onClick={() => onChange(items[(index + 1) % items.length].question_id)}
    >
      {index + 1} / {items.length}
      <ChevronRight />
    </button>
  );
}

function TraceSheet({
  graph,
  course,
  lang,
  open,
  trace,
  via,
  startId,
  select,
  onPlan,
  archived,
  openingPlan,
  initialTraceQuestionId,
}: Props & {
  trace: Trace;
  via?: number;
  startId?: number;
  select: (choice: Choice) => void;
}) {
  const zh = lang === 'zh';
  const ui = useWorkspace();
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);
  const target = byId.get(trace.concept_id)!;
  const parents = useMemo(
    () => graph.edges.filter((e) => e.target === target.id).map((e) => byId.get(e.source)!),
    [byId, graph.edges, target.id],
  );
  const [focus, setFocus] = useState<number>();
  const [showOmittedExplain, setShowOmittedExplain] = useState(false);
  const [showT0Explain, setShowT0Explain] = useState(false);
  const step = trace.steps.find((s) => s.id === focus) ?? defaultStep(trace.steps);
  const node = byId.get(step.id)!;
  const evidence = useStepMotion<HTMLDivElement>(trace.steps.indexOf(step), 'auto');
  const startNode =
    (startId != null ? byId.get(startId) : undefined) ??
    (trace.steps.length > 1 ? byId.get(trace.steps[0].id) : target);
  const startStepId = startNode && trace.steps.some((s) => s.id === startNode.id) ? startNode.id : undefined;
  const { examples, missed } = traceQuestions(trace.questions);
  const [exampleId, setExampleId] = useState(initialTraceQuestionId);
  const [missId, setMissId] = useState(initialTraceQuestionId);
  const example = examples.find((q) => q.question_id === exampleId) ?? examples[0];
  const miss =
    missed.find((q) => q.question_id === missId) ??
    missed.find((q) => q === example) ??
    missed[0];
  const examplePanel = useStepMotion<HTMLElement>(example?.question_id ?? '', 1);
  const missPanel = useStepMotion<HTMLElement>(miss?.question_id ?? '', 1);
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const busy = pending || openingPlan;
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function launch(plan: 'repair' | 'rescue' | 'minimum' | 'retry', question_id?: number) {
    if (busy || archived) return;
    setPending(true);
    setNotice('');
    try {
      const result = await apiPost<{ scope_id: string; queue: PriorityItem[] }>('graph', {
        trace: true,
        course,
        scope_id: graph.scope_id,
        concept_id: target.id,
        via,
        plan,
        question_id,
        timezone: getLocalTimezone(),
        cram_24h_mode: ui.study.cram24h.get(),
      });
      if (!alive.current || result.scope_id !== graph.scope_id) return;
      if (result.queue.length) await onPlan(result.queue);
      else
        setNotice(
          zh
            ? '当前没有可练的题目。请检查复测间隔、考前顺延或考点归属。'
            : 'No eligible exercises. Check retest timing, exam deferrals or topic links.',
        );
    } catch {
      if (alive.current)
        setNotice(zh ? '练习暂不可用，请重新打开图谱。' : 'Practice unavailable. Reopen the graph.');
    } finally {
      if (alive.current) setPending(false);
    }
  }
  const source = step.formula ?? step.core;
  const heading = example ? names[example.kind][zh ? 0 : 1] : zh ? '关联原题' : 'Original';
  const isT0Example = example?.kind === 't0';
  const errorTag = miss?.tag
    ? oldTags[miss.tag]?.[zh ? 0 : 1] ?? mistakeTagLabel(miss.tag, lang)
    : zh
      ? '待复测'
      : 'Retest';

  return (
    <section className="nw-sheet nw-trace" data-testid="graph-trace" aria-label={target.title}>
      <header>
        <div className="nw-trace-heading">
          <span className="nw-role-badge" data-role="target">
            {zh ? '错题对应考点' : 'Mistake topic'}
          </span>
          <h2>{target.title}</h2>
        </div>
        {!archived && (
          <div className="nw-actions">
            <button
              type="button"
              className="nw-btn primary"
              data-testid="trace-repair"
              disabled={busy}
              onClick={() => void launch('repair')}
            >
              {zh ? '补链练习' : 'Practise this path'}
              <ArrowRight />
            </button>
            <button
              type="button"
              className="nw-btn"
              data-testid="trace-rescue"
              disabled={busy}
              onClick={() => void launch('rescue')}
            >
              {zh ? '3 分钟救急' : '3 min rescue'}
            </button>
            <button
              type="button"
              className="nw-btn"
              data-testid="trace-minimum"
              disabled={busy}
              onClick={() => void launch('minimum')}
            >
              {zh ? '15 分钟巩固' : '15 min review'}
            </button>
          </div>
        )}
      </header>
      {notice && (
        <p className="nw-notice" role="status">
          {notice}
        </p>
      )}

      {/* Explicit 3-role orientation strip so learners always know Start vs Mistake Target vs Inspected Evidence */}
      <div className="nw-trace-roles" data-testid="trace-role-banner">
        {startNode && (
          <button
            type="button"
            className="nw-trace-role-card"
            data-role="start"
            data-active={node.id === startNode.id ? 'true' : undefined}
            onClick={() => {
              if (startStepId != null) setFocus(startStepId);
              else open(startNode.id);
            }}
          >
            <small>{zh ? '补习起点' : 'Repair start'}</small>
            <strong>{startNode.title}</strong>
          </button>
        )}
        <button
          type="button"
          className="nw-trace-role-card"
          data-role="target"
          data-active={node.id === target.id ? 'true' : undefined}
          onClick={() => setFocus(target.id)}
        >
          <small>{zh ? '错题对应考点' : 'Mistake topic'}</small>
          <strong>{target.title}</strong>
        </button>
        <div className="nw-trace-role-card" data-role="evidence" data-active="true">
          <small>{zh ? '当前查看证据' : 'Viewing evidence'}</small>
          <strong>{node.title}</strong>
        </div>
      </div>

      <div className="nw-trace-tools">
        <p>
          {trace.related
            ? zh
              ? '同名或同式参照，可回到原文核对关联。'
              : 'Shared name or formula. Check the source to confirm relevance.'
            : trace.steps.length > 1
              ? zh
                ? '沿先修关系查找可能的薄弱点。点击下方任意节点可切换「当前查看证据」。'
                : 'Follow prerequisites to check possible gaps. Select any node below to inspect its evidence.'
              : zh
                ? '本考点暂未关联先修内容，以下为直接依据。'
                : 'This topic has no linked prerequisite. Showing direct evidence.'}
        </p>
        {parents.length > 1 && (
          <label>
            {zh ? '先修分支' : 'Branch'}
            <select
              data-testid="trace-branch"
              disabled={busy}
              value={via ?? trace.steps.at(-2)?.id}
              onChange={(e) => select({ concept_id: target.id, via: +e.target.value })}
            >
              {parents.map((parent) => (
                <option key={parent.id} value={parent.id}>
                  {parent.title}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <ol className="nw-trace-path" aria-label={zh ? '考点路径' : 'Topic path'}>
        {trace.steps.map((s, index) => {
          const item = byId.get(s.id)!;
          const isStartStep = startNode?.id === item.id;
          const isTargetStep = target.id === item.id;
          const isEvidenceStep = node.id === item.id;
          return (
            <li key={s.id}>
              {index > 0 &&
                (index === 1 && trace.omitted ? (
                  <button
                    type="button"
                    className="nw-trace-gap nw-trace-gap-btn"
                    data-testid="trace-omitted-toggle"
                    aria-expanded={showOmittedExplain}
                    onClick={() => setShowOmittedExplain((v) => !v)}
                  >
                    <span>{zh ? `略 ${trace.omitted} 项` : `${trace.omitted} folded`}</span>
                    <ChevronDown />
                  </button>
                ) : (
                  <ArrowRight aria-hidden="true" />
                ))}
              <button
                type="button"
                data-testid={'trace-step-' + item.id}
                aria-pressed={isEvidenceStep}
                onClick={() => setFocus(item.id)}
              >
                <div className="nw-trace-step-tags">
                  {isStartStep && (
                    <span className="nw-role-badge" data-role="start">
                      {zh ? '补习起点' : 'Start'}
                    </span>
                  )}
                  {isTargetStep && (
                    <span className="nw-role-badge" data-role="target">
                      {zh ? '错题对应考点' : 'Mistake'}
                    </span>
                  )}
                  {isEvidenceStep && (
                    <span className="nw-role-badge" data-role="evidence">
                      {zh ? '当前查看证据' : 'Viewing'}
                    </span>
                  )}
                </div>
                <small>{item.chapter || (zh ? '未分章' : 'Other')}</small>
                <span>{item.title}</span>
                <span className="nw-state" data-state={item.status}>
                  {labels[item.status][zh ? 0 : 1]}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      {trace.omitted > 0 && showOmittedExplain && (
        <div className="nw-trace-explain-box nw-swap-in" data-testid="trace-omitted-explain" role="region">
          <strong>
            {zh
              ? `为什么显示「略 ${trace.omitted} 项」？`
              : `Why are ${trace.omitted} steps folded?`}
          </strong>
          <p>
            {zh
              ? `这条先修链路中间共有 ${trace.omitted} 个过渡考点，系统默认折叠它们以便一眼对比「补习起点」与「错题对应考点」。点「补链练习」仍会按先修顺序覆盖关键缺口，也可以切到「先修关系 → 全课总览」查看完整连线。`
              : `${trace.omitted} intermediate prerequisites are folded here so you can compare the start and mistake topics directly.`}
          </p>
        </div>
      )}

      <div ref={evidence} className="nw-evidence-grid" aria-live="polite">
        <article data-testid="trace-formula">
          <h3>
            <span>01</span>
            {step.formula ? (zh ? '公式' : 'Formula') : zh ? '原页要点' : 'Source'}
          </h3>
          {source ? (
            <>
              <StreamMarkdown
                lang={lang}
                className={step.formula ? 'nw-trace-equation' : ''}
                content={step.formula ? formulaMarkup(source.quote) : source.quote}
              />
              <Source item={source} zh={zh} />
            </>
          ) : (
            <p>{zh ? '未找到公开的公式或要点。' : 'No public formula or key point found.'}</p>
          )}
          <button type="button" className="nw-trace-link" onClick={() => open(node.id)}>
            {zh ? '查看考点精华' : 'Open digest'}
            <ChevronRight />
          </button>
        </article>
        <article data-testid="trace-condition">
          <h3>
            <span>02</span>
            {zh ? '适用条件' : 'Conditions'}
          </h3>
          {step.condition ? (
            <>
              <StreamMarkdown
                lang={lang}
                content={step.condition.quote.replace(/^(?:适用条件|条件|前提)\s*[:：]\s*/, '')}
              />
              <Source item={step.condition} zh={zh} />
            </>
          ) : (
            <p>
              {zh
                ? '未找到明确条件。请核对原页的适用对象、范围与例外。'
                : 'No explicit condition found. Check assumptions and exceptions on the source page.'}
            </p>
          )}
        </article>
        <article ref={examplePanel} data-testid="trace-example">
          <h3>
            <span>03</span>
            {heading}
            {isT0Example && (
              <button
                type="button"
                className="nw-t0-help-btn"
                data-testid="trace-t0-toggle"
                aria-expanded={showT0Explain}
                onClick={() => setShowT0Explain((v) => !v)}
              >
                <HelpCircle />
                {zh ? 'T0 说明' : 'About T0'}
              </button>
            )}
            <Cycle
              items={examples}
              value={example}
              label={zh ? '下一道关联题' : 'Next example'}
              onChange={(id) => {
                setExampleId(id);
                setMissId(undefined);
              }}
            />
          </h3>
          {isT0Example && showT0Explain && (
            <p className="nw-t0-explain nw-swap-in" data-testid="trace-t0-explain">
              {zh
                ? 'T0 代表课程中最高优先级的考前真题或核心复习题，直接影响考试得分，建议优先闭卷重做。'
                : 'T0 denotes highest-priority exam paper or core review questions; retry closed-book first.'}
            </p>
          )}
          {example ? (
            <>
              {example.number && (
                <small>
                  {zh ? '第 ' + example.number + ' 题' : 'Q' + example.number}
                  {example.points != null && ' · ' + example.points + (zh ? ' 分' : ' pt')}
                </small>
              )}
              <StreamMarkdown
                lang={lang}
                content={
                  example.quote ||
                  (zh ? '题干不完整，请核对原页。' : 'Incomplete question. Check the source page.')
                }
              />
              <Source item={example} zh={zh} />
              {!archived && example !== miss && (
                <button
                  type="button"
                  disabled={busy}
                  className="nw-trace-link"
                  onClick={() => void launch('retry', example.question_id)}
                >
                  {zh ? '练这道题' : 'Practise'}
                  <ChevronRight />
                </button>
              )}
            </>
          ) : (
            <p>{zh ? '暂无明确归属的题目。' : 'No unambiguous question link.'}</p>
          )}
        </article>
        <article ref={missPanel} data-testid="trace-miss" data-missed={!!miss}>
          <h3>
            <span>04</span>
            {zh ? '错题记录' : 'Mistakes'}
            <Cycle
              items={missed}
              value={miss}
              label={zh ? '下一道错题' : 'Next mistake'}
              onChange={setMissId}
            />
          </h3>
          {miss ? (
            <>
              <strong>
                {errorTag}
                {miss.score != null && ' · ' + miss.score + '%'}
              </strong>
              {example === miss ? (
                <p>{tracePrompt(miss.tag, lang)}</p>
              ) : (
                <StreamMarkdown
                  lang={lang}
                  content={
                    miss.quote ||
                    (zh ? '题干不完整，请核对原页。' : 'Incomplete question. Check the source page.')
                  }
                />
              )}
              <Source item={miss} zh={zh} />
              {!archived && (
                <button
                  type="button"
                  disabled={busy}
                  data-testid="trace-retry"
                  className="nw-trace-link"
                  onClick={() => void launch('retry', miss.question_id)}
                >
                  {zh ? '重练错题' : 'Retry'}
                  <ChevronRight />
                </button>
              )}
            </>
          ) : (
            <p>{zh ? '这条路径暂无待复测错题。' : 'No outstanding mistakes on this path.'}</p>
          )}
        </article>
      </div>
    </section>
  );
}

export function GraphTrace(props: Props) {
  const { graph, course, initialTraceId, initialTraceQuestionId, initialVia, initialStartId, lang } = props;
  const zh = lang === 'zh';
  const [choice, setChoice] = useState<Choice>({ concept_id: initialTraceId, via: initialVia });
  const [manualSelect, setManualSelect] = useState(false);
  const question_id = choice.concept_id === initialTraceId ? initialTraceQuestionId : undefined;
  const startId = manualSelect ? undefined : initialStartId;
  const [entry, setEntry] = useState<{ choice: Choice; data?: Trace }>();
  const start = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    const receive = (data: Trace) => {
      if (!current) return;
      const valid =
        data.scope_id === graph.scope_id &&
        data.steps.length &&
        data.steps.every((s) => graph.nodes.some((n) => n.id === s.id));
      setEntry({ choice, data: valid ? data : undefined });
    };
    apiPost<Trace>('graph', { course, scope_id: graph.scope_id, trace: true, ...choice, question_id }, receive)
      .then(receive)
      .catch(() => {
        if (current) setEntry({ choice });
      });
    return () => {
      current = false;
    };
  }, [choice, course, graph, question_id]);
  const trace = entry?.choice === choice ? entry.data : undefined;
  return (
    <Fragment>
      <div ref={start} tabIndex={-1} className="nw-trace-start">
        {trace ? (
          <TraceSheet
            {...props}
            trace={trace}
            via={choice.via}
            startId={startId}
            select={(next) => {
              setManualSelect(false);
              setChoice(next);
            }}
            initialTraceQuestionId={question_id}
            key={trace.steps.map((s) => s.id).join('/')}
          />
        ) : entry?.choice === choice ? (
          <div className="nw-blank" role="alert">
            <p>{zh ? '暂时无法读取这条路径。' : 'This path is unavailable.'}</p>
            <button type="button" className="nw-btn" onClick={() => setChoice({ ...choice })}>
              {zh ? '重试' : 'Retry'}
            </button>
          </div>
        ) : (
          <p className="nw-blank" role="status">
            {zh ? '正在查找原页依据…' : 'Checking sources…'}
          </p>
        )}
      </div>
      <GraphIndex
        nodes={graph.nodes}
        trace
        active={trace?.concept_id}
        zh={zh}
        onSelect={(id) => {
          setManualSelect(true);
          setChoice({ concept_id: id });
          start.current?.focus({ preventScroll: true });
          start.current?.scrollIntoView({ block: 'nearest' });
        }}
      />
    </Fragment>
  );
}
