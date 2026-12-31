import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookmarkPlus,
  CheckCircle2,
  History,
  ImagePlus,
  Loader2,
  Settings2,
  Sparkles,
  Upload,
} from 'lucide-react';
import { apiPost, getMediaUrl, studyApi, uploadMedia, type SourceReference, type TeacherImage } from '@/lib/api';
import { teacherStatus } from '@/lib/teacherSetup';
import { canReadScans } from '@/components/preferences/modelPrivacy';
import { connectionIssue } from '@/components/preferences/ConnectionRecovery';
import { MISTAKE_TAGS, VISION_ERROR_META, mistakeTagLabel } from '@/lib/i18n';
import { patchSolutionSaveState, type SolutionSaveMap } from '@/lib/tutorStudio';
import type {
  Lang,
  MediaItem,
  MistakeTag,
  OutlineResponse,
  SettingsConfig,
  VisionSolution,
} from '@/lib/types';
import { cn } from '@/lib/utils';
import { playSound } from '@/lib/prismSound';
import { useStepMotion } from '@/lib/prismMotion';
import { StreamMarkdown } from '@/components/ui/StreamMarkdown';
import { DropzoneField } from '@/components/ui/DropzoneField';
import { TraceCapsule } from '@/components/ui/TraceCapsule';
import { UnverifiedReply } from '@/components/ui/UnverifiedReply';
import { PrismImageLightbox } from '@/components/ui/PrismPrimitives';
import { ContextManifestStrip } from '@/components/ContextManifestStrip';
import { VersionedCitePill } from '@/components/VersionedCitePill';
import '@/styles/vision.css';
import { AICitationsBar, ChainOfThought } from '@/components/ui/AIWorkbench';
import { toast } from '@/components/ui/sonner';

interface RecentVisionEntry {
  solution_id: number;
}

function loadRecent(course: string): RecentVisionEntry[] {
  try {
    const raw = localStorage.getItem(`cc_vision_recent_${course}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(item => Number.isSafeInteger(item?.solution_id)).map(({ solution_id }) => ({ solution_id }))
      : [];
  } catch {
    return [];
  }
}

function saveRecent(course: string, list: RecentVisionEntry[]) {
  try {
    localStorage.setItem(`cc_vision_recent_${course}`, JSON.stringify(list.slice(0, 12)));
  } catch {
    // Ignore storage quota errors
  }
}

function recoveryMessage(solution: VisionSolution, lang: Lang) {
  if (solution.error_code && !['image_unavailable', 'source_changed'].includes(solution.error_code)) {
    return connectionIssue(solution, lang).title;
  }
  if (solution.error_code === 'source_changed' && lang === 'en') {
    return 'The course now uses a different legal version. Retry with the current material.';
  }
  return VISION_ERROR_META[solution.code ?? '']?.[lang] || solution.warning;
}

/**
 * Fallback standalone Vision Solver view with #14 strictly fixed:
 * - Solve/upload requests have their own `solveSeqRef` and always clean up `solving` in `finally`.
 * - Card saves (`vision_save` / `studyApi.saveImageCard`) are strictly isolated per `solution_id`,
 *   never touching `solveSeqRef`, never deadlocking a concurrent or subsequent solve!
 */
export function VisionSolverView({
  course,
  outline,
  settings,
  onRunAsyncJob,
  onOpenPage,
  onOpenSettings,
  onJumpToFsrs,
  initialMedia,
  lang,
}: {
  course: string;
  outline: OutlineResponse | null;
  settings: SettingsConfig | null;
  onRunAsyncJob: <T>(
    task: string,
    params: Record<string, unknown>,
    label: string,
    onDone?: (result: T) => void,
  ) => Promise<T | null>;
  onOpenPage: (pageId: number, cite?: string) => void;
  onOpenSettings: () => void;
  onJumpToFsrs: () => void;
  initialMedia?: MediaItem | null;
  lang: Lang;
}) {
  const [media, setMedia] = useState<MediaItem | null>(null);
  const [uploading, setUploading] = useState(false);
  const [questionNote, setQuestionNote] = useState('');
  const [diagnose, setDiagnose] = useState(false);
  const [conceptId, setConceptId] = useState<number | ''>('');
  const [solving, setSolving] = useState(false);
  const [solution, setSolution] = useState<TeacherImage | null>(null);
  const [saveTag, setSaveTag] = useState<MistakeTag>('no_idea');
  const [saveStates, setSaveStates] = useState<SolutionSaveMap>({});
  const [recent, setRecent] = useState<RecentVisionEntry[]>(() => loadRecent(course));
  const [lightbox, setLightbox] = useState<{ src: string; alt: string; meta: string } | null>(null);

  // Separate monotonic counters: upload/solve/load NEVER collide with per-solution card saves (#14)!
  const solveSeqRef = useRef(0);
  const uploadSeqRef = useRef(0);
  const courseRef = useRef(course);
  courseRef.current = course;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    solveSeqRef.current++;
    uploadSeqRef.current++;
    setMedia(initialMedia ?? null);
    setSolution(null);
    setQuestionNote('');
    setDiagnose(false);
    setConceptId('');
    setRecent(loadRecent(course));
    setUploading(false);
    setSolving(false);
    setSaveStates({});
    return () => {
      solveSeqRef.current++;
      uploadSeqRef.current++;
    };
  }, [course, initialMedia]);

  const handleUploadFile = useCallback(
    async (file: Blob) => {
      if (!course) return;
      const reqCourse = course;
      const uploadId = ++uploadSeqRef.current;
      solveSeqRef.current++;
      setUploading(true);
      setSolving(false);
      setSolution(null);
      try {
        const uploaded = await uploadMedia(reqCourse, file);
        if (!mountedRef.current || uploadId !== uploadSeqRef.current || courseRef.current !== reqCourse) return;
        playSound('glint');
        setMedia(uploaded);
        toast.success(
          lang === 'zh'
            ? `已上传图片 (${uploaded.width}×${uploaded.height})`
            : `Uploaded image (${uploaded.width}×${uploaded.height})`,
        );
      } catch (err) {
        if (mountedRef.current && courseRef.current === reqCourse) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current && uploadId === uploadSeqRef.current) setUploading(false);
      }
    },
    [course, lang],
  );

  const handleSolve = async () => {
    if (!media || solving || uploading || !canReadScans(settings)) {
      if (!media) toast.error(lang === 'zh' ? '请先粘贴或上传题目截图' : 'Upload or paste a screenshot first');
      return;
    }
    const reqCourse = course;
    const solveId = ++solveSeqRef.current;
    setSolving(true);
    const params: Record<string, unknown> = {
      course: reqCourse,
      media_id: media.id,
      diagnose,
      ...(questionNote.trim() ? { question: questionNote.trim() } : {}),
      ...(conceptId !== '' ? { concept_id: conceptId } : {}),
    };
    try {
      const res = await onRunAsyncJob<TeacherImage>(
        'vision_solve',
        params,
        lang === 'zh' ? '正在识图并检索本课公式解题...' : 'Solving screenshot with course context...',
      );
      if (!res || !mountedRef.current || solveId !== solveSeqRef.current || courseRef.current !== reqCourse) return;
      if (res.error) {
        toast.error(res.error);
        return;
      }
      setSolution(res);
      if (res.code) {
        toast.warning(recoveryMessage(res, lang));
        return;
      }
      playSound('crystal');
      if (res.solution_id && res.media) {
        const nextEntry: RecentVisionEntry = { solution_id: res.solution_id };
        setRecent((prev) => {
          const next = [nextEntry, ...prev.filter((x) => x.solution_id !== res.solution_id)].slice(0, 12);
          saveRecent(reqCourse, next);
          return next;
        });
      }
    } finally {
      // Strictly isolated to solveSeqRef — saving a previous card can NEVER orphan solving=true (#14)!
      if (mountedRef.current && solveId === solveSeqRef.current) setSolving(false);
    }
  };

  const handleLoadRecent = async (sid: number) => {
    const reqCourse = course;
    const loadId = ++solveSeqRef.current;
    setSolving(false);
    try {
      const res = await apiPost<TeacherImage>('vision_get', { course: reqCourse, solution_id: sid });
      if (!mountedRef.current || loadId !== solveSeqRef.current || courseRef.current !== reqCourse) return;
      setSolution(res);
      setDiagnose(Boolean(res.diagnosis));
      setQuestionNote('');
      setConceptId('');
      if (res.media) setMedia(res.media);
      if (res.mistake_tag) setSaveTag(res.mistake_tag);
    } catch (err) {
      if (mountedRef.current && courseRef.current === reqCourse) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleSaveToRadar = async (targetSolutionId: number) => {
    if (!targetSolutionId || saveStates[targetSolutionId]?.busy) return;
    const reqCourse = course;
    setSaveStates((prev) => patchSolutionSaveState(prev, targetSolutionId, { busy: true, error: null }));
    try {
      const updated = saveTag
        ? await apiPost<TeacherImage>('vision_save', {
            course: reqCourse,
            solution_id: targetSolutionId,
            mistake_tag: saveTag,
          })
        : await studyApi.saveImageCard(reqCourse, targetSolutionId);
      if (!mountedRef.current || courseRef.current !== reqCourse) return;
      setSaveStates((prev) =>
        patchSolutionSaveState(prev, targetSolutionId, {
          busy: false,
          error: null,
          cardId: updated.card_id ?? null,
        }),
      );
      setSolution((cur) => (cur?.solution_id === targetSolutionId ? { ...cur, ...updated } : cur));
      playSound('crystal');
      toast.success(
        lang === 'zh'
          ? `已加入错题，并生成带图复习卡`
          : `Saved to radar & created FSRS card`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (mountedRef.current && courseRef.current === reqCourse) {
        setSaveStates((prev) => patchSolutionSaveState(prev, targetSolutionId, { busy: false, error: msg }));
        toast.error(msg);
      }
    } finally {
      if (mountedRef.current) {
        setSaveStates((prev) =>
          prev[targetSolutionId]?.busy
            ? patchSolutionSaveState(prev, targetSolutionId, { busy: false })
            : prev,
        );
      }
    }
  };

  const vision = teacherStatus(settings, null, lang, 'vision');
  const visionDisabled = !canReadScans(settings) || !vision.configured;
  const activeSaveState = solution?.solution_id ? saveStates[solution.solution_id] : undefined;
  const savingCurrentCard = Boolean(activeSaveState?.busy);
  const savedCardId = solution?.card_id ?? activeSaveState?.cardId ?? null;
  const busy = solving || uploading;
  const answer = useStepMotion<HTMLElement>(solution?.code ?? solution?.solution_id ?? 'empty');
  const zh = lang === 'zh';

  const openVerifiedCitation = (ref: SourceReference) => {
    onOpenPage(ref.page_id, ref.cite);
  };

  return (
    <div className="nw-page nw-vision">
      <header className="nw-heading">
        <h1>{zh ? '识图解题' : 'Solve a screenshot'}</h1>
        <button type="button" onClick={onOpenSettings} className="nw-btn" data-testid="vision-provider">
          <Settings2 />
          {visionDisabled || !settings ? (zh ? '设置识图服务' : 'Configure vision') :
            (zh ? '识图服务 · ' : 'Vision · ') + vision.destination}
        </button>
      </header>
      <div className="grid gap-5 lg:grid-cols-[minmax(320px,0.92fr)_minmax(0,1.25fr)] items-start">
        <section className="space-y-4">
          <div className="nw-sheet surface-card rounded-2xl p-5 space-y-4">
            <DropzoneField
              testId="vision-dropzone"
              accept={{ 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'] }}
              maxSize={6 * 1024 * 1024}
              disabled={busy}
              onFiles={(files) => {
                if (files[0]) void handleUploadFile(files[0]);
              }}
              onReject={(msg) => toast.error(msg)}
              className="flex min-h-[220px] flex-col items-center justify-center p-5 text-center"
            >
              {uploading ? (
                <div className="flex flex-col items-center gap-2 text-[var(--accent)]">
                  <Loader2 className="size-7 animate-spin" />
                  <span className="text-sm font-medium">{lang === 'zh' ? '正在检查图片…' : 'Uploading...'}</span>
                </div>
              ) : media ? (
                <div
                  className="w-full space-y-2"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setLightbox({
                        src: getMediaUrl(course, media.id),
                        alt: `Uploaded screenshot`,
                        meta: `${media.width} × ${media.height} · ${media.mime}`,
                      })
                    }
                    className="block w-full overflow-hidden rounded-xl border border-[var(--line)] bg-black/[0.03] cursor-zoom-in"
                  >
                    <img
                      decoding="async"
                      src={getMediaUrl(course, media.id)}
                      alt="Uploaded problem"
                      className="max-h-72 w-full object-contain"
                    />
                  </button>
                  <div className="flex items-center justify-between text-[13px] text-[var(--mute)]">
                    <span className="font-mono">
                      {media.width}×{media.height} · {media.mime}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        solveSeqRef.current++;
                        setMedia(null);
                        setSolution(null);
                      }}
                      className="font-semibold text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {lang === 'zh' ? '更换图片' : 'Replace'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-[var(--tint)] text-[var(--accent)]">
                    <Upload className="size-5" />
                  </div>
                  <div className="text-sm font-semibold text-[var(--ink)]">
                    {lang === 'zh' ? '拖入图片、选择文件或按 Ctrl+V' : 'Press Ctrl+V to paste, or drop/click image'}
                  </div>
                  <p className="text-[13px] text-[var(--mute)]">
                    {lang === 'zh'
                      ? '支持 PNG / JPEG，单文件 ≤ 6 MiB（自动剥离元数据并按课程去重）'
                      : 'PNG / JPEG up to 6 MiB (metadata stripped, deduplicated)'}
                  </p>
                </div>
              )}
            </DropzoneField>

            <div className="space-y-3 text-sm">
              <label className="flex items-start gap-2 rounded-xl bg-[var(--side)] p-3">
                <input
                  type="checkbox"
                  data-testid="vision-diagnose"
                  className="mt-1 accent-[var(--accent)]"
                  checked={diagnose}
                  disabled={busy}
                  onChange={event => setDiagnose(event.target.checked)}
                />
                <span>
                  <strong className="block">{zh ? '检查我的手写步骤' : 'Check my handwritten work'}</strong>
                  <span className="text-[var(--mute)]">
                    {zh ? '直接看原图，定位第一处错误并说明如何修正。' : 'Read the original image, find the first error and explain the correction.'}
                  </span>
                </span>
              </label>
              <label className="block space-y-1">
                <span className="font-semibold text-[var(--ink)]">
                  {lang === 'zh' ? '补充要求（可选，最多 2000 字）' : 'Additional prompt (optional)'}
                </span>
                <textarea
                  rows={2}
                  maxLength={2000}
                  value={questionNote}
                  onChange={(e) => setQuestionNote(e.target.value)}
                  placeholder={lang === 'zh' ? '例如，请解释这里为什么用面积公式' : 'e.g., Explain why this formula applies'}
                  className="nw-input w-full rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[var(--ink)]">
                  {lang === 'zh' ? '关联考点（可选）' : 'Target concept (optional)'}
                </span>
                <select
                  value={conceptId === '' ? '' : String(conceptId)}
                  onChange={(e) => setConceptId(e.target.value ? Number(e.target.value) : '')}
                  className="nw-input w-full rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)]"
                >
                  <option value="">{lang === 'zh' ? '自动全课检索' : 'Auto course-wide recall'}</option>
                  {(outline?.concepts ?? []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.chapter} · {c.title}
                    </option>
                  ))}
                </select>
              </label>

              <p className="nw-help nw-vision-privacy break-words" data-testid="vision-boundary">
                {visionDisabled
                  ? zh ? '图片只保存在本机。请连接 AI 老师，在「学习与资料隐私」里允许 AI 看图。' : 'Images are stored locally. Enable vision before solving.'
                  : settings && (zh
                    ? `点击解题后，图片、补充要求和必要的资料片段将发送到 ${vision.destination}。`
                    : `Solving sends the image, your prompt and relevant excerpts to ${vision.destination}.`)}
              </p>
              <button
                type="button"
                data-testid="vision-solve-btn"
                disabled={!media || busy || visionDisabled}
                onClick={() => void handleSolve()}
                className="cc-press flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--solid)] py-2.5 text-sm font-semibold text-[var(--solid-ink)] shadow-sm hover:brightness-110 cursor-pointer disabled:opacity-50"
              >
                {solving ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
                {solving ? (
                  <span className="text-[var(--solid-ink)]">
                    {lang === 'zh' ? '识图推理中...' : 'Solving...'}
                  </span>
                ) : (
                  <span>{diagnose ? (zh ? '诊断手写步骤' : 'Check my steps') : (zh ? '识图并结合课件解题' : 'Solve Screenshot')}</span>
                )}
              </button>
            </div>
          </div>

          {recent.length > 0 ? (
            <div className="nw-sheet surface-card rounded-2xl p-4 space-y-2">
              <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--mute)]">
                <History className="size-3.5" />
                <span>{lang === 'zh' ? '本课最近解题记录' : 'Recent Solutions'}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {recent.map((r) => (
                  <button
                    key={r.solution_id}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleLoadRecent(r.solution_id)}
                    className={cn(
                      'rounded-xl border px-2.5 py-1 text-[13px] transition-colors cursor-pointer max-w-[180px] truncate',
                      solution?.solution_id === r.solution_id
                        ? 'border-[var(--accent)] bg-[var(--tint)] text-[var(--accent)] font-semibold'
                        : 'border-[var(--line)] bg-[var(--paper)] text-[var(--ink)] hover:border-[var(--accent)]',
                    )}
                  >
                    {zh ? '解题记录' : 'Solution'} #{r.solution_id}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </section>

        <section ref={answer} aria-busy={solving} className="nw-sheet relative surface-card overflow-hidden rounded-2xl p-5 sm:p-6 min-h-[380px] cc-reading-prose">
          {!solution ? (
            <div className="flex h-full min-h-[320px] flex-col items-center justify-center text-center text-sm text-[var(--mute)] space-y-2">
              <ImagePlus className="size-9 text-[var(--accent)]" />
              <p className="font-medium text-[var(--ink)]">
                {lang === 'zh' ? '这里会显示解题步骤' : 'Your solution will appear here'}
              </p>
              <p className="text-sm max-w-sm">
                {lang === 'zh'
                  ? '对照课件检查题干和推导。确认无误后可以把它存成带图复习卡。'
                  : 'Check the transcription and reasoning against the sources before saving a review card.'}
              </p>
            </div>
          ) : solution.code ? (
            <div
              data-testid="vision-error-card"
              role="alert"
              className="rounded-2xl border border-[var(--warn)]/50 bg-[var(--warn-tint)]/70 p-5 space-y-3"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="size-5 shrink-0 text-[var(--warn)] mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-[var(--warn)]">
                    {solution.partial
                      ? zh ? '仅收到部分回复' : 'Partial reply'
                      : solution.code === 'vision_unavailable' && solution.error_code !== 'schema_parse'
                        ? lang === 'zh' ? '识图请求未完成' : 'Vision request incomplete'
                        : solution.code === 'image_unavailable'
                          ? lang === 'zh' ? '无法读取这张图片' : 'Image Unavailable'
                          : lang === 'zh' ? '暂时无法核实解题结果' : 'Invalid Vision Result'}
                  </h3>
                  <p className="text-sm text-[var(--ink)] leading-relaxed">
                    {recoveryMessage(solution, lang)}
                  </p>
                </div>
              </div>
              <UnverifiedReply text={solution.raw_output} lang={lang} expanded />
              <div className="flex flex-wrap gap-2 pt-1">
                <button type="button" onClick={() => void handleSolve()} disabled={!media || busy || visionDisabled} className="nw-btn">
                  {zh ? '重试' : 'Retry'}
                </button>
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--solid)] px-3.5 py-2 text-sm font-semibold text-[var(--solid-ink)] cursor-pointer"
                >
                  <Settings2 className="size-3.5" />
                  <span>{lang === 'zh' ? '打开 AI 老师设置' : 'Open Vision Settings'}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div data-testid="vision-solution-card" className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
                  <div className="flex items-center gap-2 text-sm">
                    <span className="rounded-full bg-[var(--side)] px-2.5 py-0.5 font-mono text-[var(--mute)]">
                      {solution.provider}
                    </span>
                  </div>
                  {solution.warning ? (
                    <span className="text-[13px] text-[var(--warn)]">{solution.warning}</span>
                  ) : null}
                </div>

                {solution.question ? (
                  <div className="rounded-xl border border-[var(--line)] bg-[var(--paper)]/75 p-3.5 space-y-1">
                    <div className="text-[13px] font-semibold text-[var(--mute)]">
                      {lang === 'zh' ? '识别题干' : 'Transcribed Question'}
                    </div>
                    <StreamMarkdown content={solution.question} lang={lang} />
                  </div>
                ) : null}

                {solution.diagnosis && (
                  <div className="rounded-xl border border-[var(--accent)]/35 bg-[var(--tint)]/35 p-3.5 space-y-1">
                    <h3 className="text-sm font-semibold text-[var(--accent)]">{zh ? '手写步骤诊断' : 'Handwriting feedback'}</h3>
                    <StreamMarkdown content={solution.diagnosis} lang={lang} />
                  </div>
                )}

                <div className="grid gap-3 sm:grid-cols-2">
                  {solution.intuition ? (
                    <div className="rounded-xl border border-[var(--accent)]/35 bg-[var(--tint)]/35 p-3.5 space-y-1">
                      <div className="text-[13px] font-semibold text-[var(--accent)]">
                        {lang === 'zh' ? '直觉切入' : 'Intuition'}
                      </div>
                      <StreamMarkdown content={solution.intuition} lang={lang} className="text-sm" />
                    </div>
                  ) : null}
                  {solution.formula ? (
                    <div className="rounded-xl border border-[var(--good)]/40 bg-[var(--good-tint)]/45 p-3.5 space-y-1">
                      <div className="text-[13px] font-semibold text-[var(--good)]">
                        {lang === 'zh' ? '起始公式 / 规则' : 'Core Formula'}
                      </div>
                      <StreamMarkdown content={solution.formula} lang={lang} className="text-sm font-semibold" />
                    </div>
                  ) : null}
                </div>

                {(solution.steps ?? []).length > 0 ? (
                  <ChainOfThought
                    defaultOpen
                    title={lang === 'zh' ? `分步推导 (${solution.steps!.length} 步)` : `Derivation (${solution.steps!.length} steps)`}
                    steps={solution.steps!.map((st, idx) => ({
                      label: lang === 'zh' ? `第 ${idx + 1} 步` : `Step ${idx + 1}`,
                      detail: <StreamMarkdown content={st} lang={lang} />,
                      tone: idx === solution.steps!.length - 1 ? 'good' : 'neutral',
                    }))}
                  />
                ) : null}

                {(solution.pitfalls ?? []).length > 0 ? (
                  <div className="rounded-xl border border-[var(--warn)]/40 bg-[var(--warn-tint)]/55 p-3.5 space-y-1.5">
                    <div className="text-sm font-semibold text-[var(--warn)]">
                      {lang === 'zh' ? '易错警示' : 'Pitfalls'}
                    </div>
                    <ul className="list-disc pl-4 space-y-1 text-sm text-[var(--ink)]">
                      {solution.pitfalls!.map((pf, i) => (
                        <li key={i}>
                          <StreamMarkdown content={pf} lang={lang} />
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <div className="text-sm font-semibold text-[var(--mute)]">
                    {lang === 'zh' ? '课内出处' : 'Course Sources'}
                  </div>
                  {(solution.citations ?? []).length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {solution.citations!.map((ref, idx) => (
                        <VersionedCitePill
                          key={`${ref.page_id}-${idx}`}
                          course={course}
                          reference={ref}
                          lang={lang}
                          onVerifiedOpen={openVerifiedCitation}
                        />
                      ))}
                    </div>
                  ) : (solution.sources ?? []).length > 0 ? (
                    <AICitationsBar sources={solution.sources!} onOpenPage={onOpenPage} lang={lang} />
                  ) : (
                    <div className="rounded-xl border border-[var(--warn)]/35 bg-[var(--warn-tint)]/45 px-3 py-2 text-[13px] text-[var(--warn)]">
                      {lang === 'zh'
                        ? 'AI 老师未提供可核实的课内出处，解答请结合原教材核对。'
                        : 'No verifiable course sources provided — please double-check with your textbook.'}
                    </div>
                  )}
                </div>

                {solution.context_manifest && (
                  <ContextManifestStrip manifest={solution.context_manifest} lang={lang} />
                )}

                <TraceCapsule trace={solution.trace} onOpenPage={onOpenPage} lang={lang} />

                <div className="rounded-2xl border border-[var(--line)] bg-[var(--side)]/55 p-4 space-y-3">
                  {savedCardId ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <div className="flex items-center gap-2 text-[var(--good)] font-semibold">
                        <CheckCircle2 className="size-4 nw-state-icon" />
                        <span>
                          {lang === 'zh'
                            ? `已收进错题并生成带图复习卡（错因：${mistakeTagLabel(solution.mistake_tag || 'no_idea', lang)}）`
                            : `Saved to FSRS Card (${mistakeTagLabel(solution.mistake_tag || 'no_idea', lang)})`}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={onJumpToFsrs}
                        className="cc-badge-good rounded-xl px-3 py-1.5 text-[13px] font-semibold cursor-pointer"
                      >
                        {lang === 'zh' ? '去复习队列查看' : 'Open Review Queue'}
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="text-sm font-semibold text-[var(--ink)]">
                        {lang === 'zh' ? '收入错题 & 生成带图复习卡' : 'Save to Mistakes & Create Image Card'}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {MISTAKE_TAGS.map((t) => (
                          <button
                            key={t.tag}
                            type="button"
                            onClick={() => setSaveTag(t.tag)}
                            className={cn(
                              'rounded-full border px-2.5 py-1 text-[13px] cursor-pointer transition-colors',
                              saveTag === t.tag
                                ? 'border-[var(--warn)] bg-[var(--warn-tint)] text-[var(--warn)] font-semibold'
                                : 'border-[var(--line)] bg-[var(--card)] text-[var(--mute)]',
                            )}
                          >
                            {lang === 'zh' ? t.zh : t.en}
                          </button>
                        ))}
                      </div>
                      {activeSaveState?.error && (
                        <p className="text-xs text-[var(--danger)]" role="alert">
                          {activeSaveState.error}
                        </p>
                      )}
                      <button
                        type="button"
                        data-testid="vision-save-btn"
                        disabled={savingCurrentCard || !solution.solution_id}
                        onClick={() => solution.solution_id && void handleSaveToRadar(solution.solution_id)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--solid)] px-4 py-2 text-sm font-semibold text-[var(--solid-ink)] cursor-pointer disabled:opacity-60"
                      >
                        {savingCurrentCard ? <Loader2 className="size-3.5 animate-spin" /> : <BookmarkPlus className="size-3.5" />}
                        <span>{lang === 'zh' ? '确认收入错题并建卡' : 'Save & Create Card'}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>
      </div>

      <PrismImageLightbox
        src={lightbox?.src ?? null}
        alt={lightbox?.alt}
        meta={lightbox?.meta}
        onClose={() => setLightbox(null)}
        lang={lang}
      />
    </div>
  );
}
