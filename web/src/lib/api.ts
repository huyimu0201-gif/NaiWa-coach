import { QueryCache, observe } from './queryCore';
import { notifyTeacherConnectionChanged } from './teacherSetup';
import { operationId, traceOperation } from './jobLifecycle';
import { getLocalTimezone } from './utils';
import type {
  BackupHealth, BlindTestResponse, ConfigureProviderInput, CourseErratumInput, CourseErratumResponse,
  ErrorProfileResponse, ErrorProfileTag, LessonSkipResponse, LocalSnapshot, CourseDeletion, ExamReadiness,
  MaterialHealthIssue, MaterialHealthResponse, NaiwaRestoreResult, Panorama, PriorityQueue,
  ProviderPresetsResponse, RemediationQueueResponse, SettingsConfig, SrsOptimization,
  VerificationStartResponse, VerificationSubmitInput, VerificationSubmitResult,
  CourseStatus, CourseStatusResult, EvergreenTarget, EvergreenResult, LanInfo,
  MobileEvent, MobileSnapshot, NodeDigest, SyncEventsResult,
  CourseImportResult, DashboardResponse, DoctorResult, DrillOptions, EvidenceSearch,
  ExamLockInfo, FileTier, GraphResponse, HomeSummary, IngestPreview, JobFrame, JobProgress, JobStatus,
  Lang, LensBundle, LensImportResult, LensRunResponse, MaterialTier, MediaItem, OverviewResponse, PracticeSrsMeta, PracticeState,
  GraphNodeData, ReviewInput, SnapshotRestoreResult, SrsCard, StudyMode, T0Attempt, T0Mastery,
  TutorResponse, TutorTurn, VerificationCheck, VisionSolution,
} from './types';

export class ApiError extends Error {
  status: number;
  payload: unknown;

  constructor(message: string, status: number, payload?: unknown) {
    const zh = typeof document !== 'undefined' && document.documentElement.lang.startsWith('zh');
    super(zh && /^(?:未覆盖\s*\/\s*)?No coverage$/i.test(message)
      ? '当前资料未覆盖这项内容，请换个考点或补充课程资料。' : message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }

  get isExamLocked(): boolean {
    return (
      this.status === 423 ||
      (typeof this.payload === 'object' &&
        this.payload !== null &&
        (this.payload as { error?: unknown }).error === 'exam_locked')
    );
  }

  get lockedExam(): ExamLockInfo | null {
    if (typeof this.payload === 'object' && this.payload !== null && 'exam' in this.payload) {
      const ex = (this.payload as { exam?: ExamLockInfo | null }).exam;
      return ex ?? null;
    }
    return null;
  }
}

type ExamLockedHandler = (course: string, exam: ExamLockInfo) => void;
let examLockedHandler: ExamLockedHandler | null = null;

export function setExamLockedHandler(fn: ExamLockedHandler | null) {
  examLockedHandler = fn;
}

function maybeNotifyExamLocked(status: number, data: unknown, course?: string) {
  if (status !== 423) return;
  invalidateLockedCourse(course);
  notifyExamLocked(data, course);
}

function notifyExamLocked(data: unknown, course?: string) {
  if (!examLockedHandler) return;
  if (typeof data === 'object' && data !== null && 'exam' in data) {
    const exam = (data as { exam?: ExamLockInfo | null }).exam;
    if (exam && course) {
      examLockedHandler(course, exam);
    }
  }
}

// A validator never authorizes replay on its own. Every hit first goes to
// the server, which runs the exam guard before comparing the ETag.
const conditionalReads = new Set([
  'home_summary', 'courses', 'overview', 'dashboard', 'tree', 'graph', 'outline',
  'tutor_state', 'exam_lock', 'review_queue', 'lens_list', 'file_tiers', 't0_mastery',
  'exam_readiness', 'priority_queue',
]);
const zonedRequests = new Set([
  'outline', 'placement', 'tutor_live', 'study_batch',
  'verification_start', 'blind_test', 'verification_submit', 'remediation_queue', 'error_profile',
  'audio_brief', 't0_attempt', 't0_mastery', 'practice', 'practice_reveal', 'status', 'next',
  'review', 'grade', 'review_queue', 'flashcards', 'submit-intuition', 'confidence', 'drill',
  'dashboard', 'home_summary', 'overview', 'panorama', 'priority_queue', 'exam_readiness',
  'lesson_start', 'tutor_start', 'tutor_state', 'tutor_next', 'tutor_reply', 'explain',
  'mock_create', 'mock_submit', 'mock_adjudicate', 'vision_save',
]);
type CourseAccess = { locked: boolean; scope_id?: string };
type AccessByCourse = Map<string, CourseAccess>;
const pendingReads = new Set<AccessByCourse>();
const validators = new Map<string, { course?: string; etag: string; value: unknown; access?: AccessByCourse }>();
let validatorEpoch = 0;
function clearValidators(course?: string) {
  validatorEpoch++;
  for (const [key, entry] of validators) {
    if (!course || !entry.course || entry.course === course) validators.delete(key);
  }
}

function invalidateLockedCourse(course?: string) {
  if (course) for (const pending of pendingReads) pending.set(course, { locked: true });
  clearStudyCache();
}

function conflictsWithAccess(updates: AccessByCourse, access?: AccessByCourse) {
  if (!access) return false;
  for (const [course, prior] of access) {
    const current = updates.get(course);
    if (current && (prior.locked !== current.locked ||
      (prior.scope_id && current.scope_id && prior.scope_id !== current.scope_id))) return true;
  }
  return false;
}

function reconcileAccess(updates: AccessByCourse) {
  for (const [course, access] of updates) {
    for (const pending of pendingReads) {
      // A dashboard has no scope. Keep the identity from an earlier exam_lock.
      pending.set(course, { locked: access.locked, scope_id: access.scope_id ?? pending.get(course)?.scope_id });
    }
    if (access.locked) navigationCache.invalidate(prefix(course));
  }
  for (const [key, entry] of validators) {
    if (conflictsWithAccess(updates, entry.access)) validators.delete(key);
  }
}

async function request<T>(
  action: string,
  params: Record<string, unknown> = {},
  notify = true,
  signal?: AbortSignal,
  retry = false,
): Promise<T> {
  const task = action === 'start' ? params.task : action;
  const timezone = typeof task === 'string' && zonedRequests.has(task) && params.timezone === undefined
    ? getLocalTimezone() : undefined;
  const body = JSON.stringify({ action, ...params, ...(timezone && { timezone }),
    ...(action === 'start' && !params.operation_id && { operation_id: operationId() }) });
  const epoch = validatorEpoch;
  const timedPlan = action === 'graph' && !!params.plan;
  const prior = timedPlan || retry ? undefined : validators.get(body);
  // Remember decisions observed while waiting, including on the very first read.
  const pending = conditionalReads.has(action) || navigation.has(action) ? new Map<string, CourseAccess>() : undefined;
  if (pending) pendingReads.add(pending);
  let res, data;
  try {
    res = await fetch(action === 'study_cards' ? '/api/study-cards' : '/api', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(prior && { 'If-None-Match': prior.etag }),
      },
      body,
      signal,
    });
    if (res.status === 304 && prior) {
      if (validators.get(body) !== prior) return request<T>(action, params, notify, signal, true);
      data = prior.value;
    } else {
      const ct = res.headers.get('content-type') || '';
      data = ct.includes('application/json') ? await res.json() : await res.text();
    }
  } finally {
    if (pending) pendingReads.delete(pending);
  }
  const course = typeof params.course === 'string' ? params.course : undefined;
  if (!res.ok && !(res.status === 304 && prior)) {
    if (notify) maybeNotifyExamLocked(res.status, data, course);
    else if (res.status === 423) invalidateLockedCourse(course);
    const msg =
      typeof data === 'object' && data && 'error' in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new ApiError(msg, res.status, data);
  }
  // A protected response requires an unlocked course. Only explicit reports
  // can change the permission observed by another request.
  const reportsLock = (action === 'exam_lock' || action === 'dashboard') && typeof data?.locked === 'boolean';
  const summary = (action === 'overview' || action === 'home_summary') && Array.isArray(data?.courses);
  let access: AccessByCourse | undefined;
  if (summary) {
    access = new Map((data as OverviewResponse).courses.map(row => [row.course, { locked: row.locked }]));
  } else if (pending && course) {
    access = new Map([[course, { locked: reportsLock && data.locked, scope_id: data?.scope_id }]]);
  }
  if (pending?.size && conflictsWithAccess(pending, access)) {
    if (retry) throw new DOMException('Course access changed during revalidation', 'AbortError');
    return request<T>(action, params, notify, signal, true);
  }
  if (access && (reportsLock || summary)) reconcileAccess(access);
  if (res.status === 304) return data as T;
  const etag = res.headers.get('etag');
  if (etag && !timedPlan && conditionalReads.has(action) && epoch === validatorEpoch) {
    validators.delete(body);
    if (validators.size >= 32) validators.delete(validators.keys().next().value!);
    validators.set(body, { course, etag, value: data, access });
  }
  return data as T;
}

// Only read-only navigation data is eligible for stale replay.
const navigation = new Set(['tree', 'graph', 'outline', 'review_queue', 'mistake_radar']);
const reads = new Set([
  'logic_canvas', 'active_jobs', 'legal_status', 'question_bank', 'pages', 'tutor_thread', 'source_resolve', 'study_batch',
  'remediation_queue', 'error_profile', 'material_health', 'provider_presets', 'local_tools', 'mcp_info', 'mcp_test', 'error_context',
  'courses', 'info', 'settings', 'lens_list', 'overview', 'dashboard', 'exam_lock', 'poll',
  'audio_brief', 'source_context', 'resolve_citation', 'doctor', 'check_update', 'pause', 'resume', 'concept', 'page', 'status', 'tutor_state',
  'folders', 'issues', 'paper_sources', 'ingest_preview', 'index_preview', 'mock_get', 'mock_disputes',
  'file_tiers', 't0_mastery', 'search_evidence', 'home_summary', 'lens_export',
  'exam_readiness', 'priority_queue', 'panorama', 'backup_health', 'snapshot_list', 'course_trash',
]);
const navigationCache = new QueryCache();
// Coalesce simultaneous permission checks but never reuse a completed decision.
const permissions = new QueryCache(0);
const prefix = (course: string) => JSON.stringify(course) + '/';
const navKey = (action: string, course: string, params: Record<string, unknown>) =>
  prefix(course) + action + '/' + JSON.stringify(params);
let generation = 0;

export function clearStudyCache(course?: string) {
  generation++;
  navigationCache.invalidate(course ? prefix(course) : '');
  permissions.invalidate(course ? prefix(course) : '');
  clearValidators(course);
}

export function prefetchView(course: string, view: string, options: DrillOptions = {}) {
  if (!course) return;
  const actions = view === 'practice' ? ['review_queue', 'mistake_radar']
    : [view === 'tutor' ? 'tree' : view === 'dashboard' ? 'outline' : view];
  for (const action of actions) {
    if (!navigation.has(action)) continue;
    const params = action === 'review_queue' ? { course, limit: 100, ...options } : { course };
    const key = navKey(action, course, params);
    void navigationCache.swr(key, () => request(action, params, false)).catch(() => {});
  }
}

export async function apiPost<T = unknown>(
  action: string,
  params: Record<string, unknown> = {},
  onRefresh?: (data: T) => void,
  signal?: AbortSignal,
): Promise<T> {
  const course = typeof params.course === 'string' ? params.course : undefined;
  if (action === 'graph' && params.plan) {
    return request<T>(action, params, true, signal);
  }
  if (navigation.has(action) && course) {
    const key = navKey(action, course, params);
    const epoch = generation;
    const notify = (error: unknown) => {
      if (error instanceof ApiError && error.status === 423) notifyExamLocked(error.payload, course);
    };
    try {
      // A signalled read always revalidates. Join only an identical request
      // still in flight, never a completed permission decision.
      if (signal) {
        signal.throwIfAborted();
        const read = () => request<T>(action, params, false);
        const data = await observe(navigationCache.load(key, read), signal);
        signal.throwIfAborted();
        return epoch === generation ? data : request<T>(action, params, true, signal);
      }
      // A second tab may have started a closed exam since hover.
      if (navigationCache.peek(key)) {
        const lock = await permissions.load(prefix(course), () =>
          request<{ locked: boolean; exam: ExamLockInfo | null; scope_id?: string }>('exam_lock', { course }, false));
        if (lock.locked) {
          invalidateLockedCourse(course);
          throw new ApiError('exam_locked', 423, lock);
        }
        const prior = navigationCache.peek<{ scope_id?: string }>(key)?.data.scope_id;
        if (prior && prior !== lock.scope_id) clearStudyCache(course);
      }
      const data = await navigationCache.swr(key, () => request<T>(action, params, false), onRefresh, notify);
      return epoch === generation ? data : request<T>(action, params);
    } catch (error) {
      notify(error);
      throw error;
    }
  }
  // A mode change affects future coaching decisions, not cached navigation.
  // The courses validator still goes to the server on the next explicit read.
  const readOnly = reads.has(action) || navigation.has(action)
    || action === 'tutor_draft'
    || (action === 'outline_order' && params.order === undefined)
    || (action === 'tutor_live' && params.preview === true && params.offline === true && !params.intent);
  const writes = (action === 'source_context' && params.reveal === true) ||
    (action !== 'coach_mode' && !readOnly);
  if (writes) clearStudyCache(course);
  const data = await request<T>(action, params, true, signal);
  if (writes || (action === 'poll' && ['done', 'completed'].includes((data as {state: string})?.state))) clearStudyCache(course);
  return data;
}

async function route<T>(path: string, course?: string, body?: object, signal?: AbortSignal): Promise<T> {
  const write = body && path !== '/api/lan/pair';
  if (write) clearStudyCache(course);
  const res = await courseTransfer(course ?? '', path, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...(signal && { signal }),
  } : { cache: 'no-store', ...(signal && { signal }) });
  if (write) clearStudyCache(course);
  return res.json();
}

// The action form of file-tier and home-summary uses the same guards and
// response schema as the direct routes, plus the shared invalidation path.
// Offsets are Unicode code points, end exclusive. Only verified spans can be reopened.
export type SourceSpan = { start: number; end: number; field?: 'anchor' };
export type SourceReference = {
  file_id: number | null; page_id: number; source_revision: string; span: SourceSpan | null;
  verified: boolean; quote: string; cite?: string; filename?: string; num?: number;
  tier?: string; match: 'exact' | 'related' | 'page' | 'unverified'; partial?: boolean;
  references?: SourceReference[];
};
export type SourceLocator = Pick<SourceReference, 'file_id' | 'page_id' | 'source_revision' | 'span'>
  & Partial<SourceReference>;
export type LogicNode = Pick<GraphNodeData,
  'id' | 'title' | 'chapter' | 'status' | 'mastery_level' | 'fsrs_due_count'> & {
  cluster_id: string;
  exam_weight: 'core' | 'key' | 'context';
  weight_reason: string;
  logic_summary: string;
  source_ref: SourceLocator | null;
};
export interface LogicEdge {
  id: string;
  source: number;
  target: number;
  relation: 'prereq' | 'contrast' | 'cause' | 'system' | 'apply';
  label: string;
  rationale: string;
  cross_chapter: boolean;
}
export interface LogicCanvasData {
  course: string;
  scope_id: string;
  source_revision: string;
  generated_at: string;
  mode: 'ai' | 'fallback';
  stale: boolean;
  exam_focus_detected: boolean;
  clusters: { id: string; title: string }[];
  nodes: LogicNode[];
  edges: LogicEdge[];
}
export type VersionedSearch = Omit<EvidenceSearch, 'results'> & {
  results: Array<EvidenceSearch['results'][number] & SourceLocator & Pick<SourceReference, 'verified' | 'match'>>;
};
export type TeacherSelection = SourceReference | { turn_id: number; span: SourceSpan; quote: string };
export interface ContextManifest {
  sent: boolean; shared_preferences: boolean;
  requests: Array<{
    task: string; request: string; provider: string; model: string; destination: string | null;
    material_sha256: string; characters: number; fields: string[]; selection: boolean;
    sources: Array<Partial<SourceReference> & { characters: number }>;
    images: number; history_count: number; mistake_count: number;
    memory: Record<string, Array<number | null>>; intake_fields: string[];
  }>;
}
export interface TeacherConnection {
  provider: string; model: string; binary_detected: boolean | null; config_saved: boolean;
  connection_reachable: boolean | null; protocol_ok: boolean | null; turn_ready: boolean;
  last_error: string | null; checked_at: string | null; last_turn_at: string | null;
}
export type TeacherSettings = SettingsConfig & {
  connection: TeacherConnection;
  vision_route: { provider: string; destination: string; model: string; profile: string; budget: number };
};
export interface Progression {
  order: number[]; order_revision: string; next_concept_id: number | null; complete: boolean;
}
type Scope = { course: string; scope_id: string };
type Exercise = NonNullable<TutorResponse['live']>['check'] & { source?: SourceLocator };
export type ThreadMeta = TutorTurn['meta'] & {
  context_manifest?: ContextManifest | null; collapsible?: boolean; exercise?: Exercise;
  citations?: SourceReference[]; coverage?: 'unknown' | 'course'; selection?: TeacherSelection;
  parent_turn_id?: number; solution_id?: number; media_id?: number; attempt?: number; outcome?: string;
  plan?: boolean;
  assisted?: boolean; independent?: boolean; revealed?: boolean; hint_count?: number;
};
export type TeacherState = Omit<TutorResponse, 'turns' | 'live'> & {
  scope_id: string; conversation_id: string; context_manifest: ContextManifest | null;
  progression: Progression; solution_id?: number; verification?: VerificationSubmitResult;
  source_changes: { baseline_known: boolean; added_file_ids: number[]; removed_file_ids: number[] };
  available?: boolean; reason?: string;
  turns: Array<TutorTurn & { meta: ThreadMeta }>;
  live: NonNullable<TutorResponse['live']> & {
    attempt: number; practice_only: boolean; sources: SourceReference[]; check: Exercise;
    retest: (VerificationCheck & { assisted: boolean; attempt: number }) | null;
  };
};
export type TeacherImage = VisionSolution & { citations?: SourceReference[]; context_manifest?: ContextManifest };
export type TeacherLens = Omit<LensRunResponse, 'sources'> & {
  sources: SourceReference[]; formulas: SourceReference[]; context_manifest: ContextManifest;
};
export type TeacherResult = TeacherState | { read_only: true } |
  (VisionSolution & { keep_draft: true; context_manifest: ContextManifest });
export type ThreadInput = Scope & { session_id: number; last_turn_id: number; check_id: string;
  offline?: boolean; route_token?: string; defer_check?: boolean; lang?: Lang; mistake_tag?: string;
  operation_id?: string } & (
  | { intent: 'ask'; message: string; parent_turn_id?: number; selection?: TeacherSelection;
      after_operation_id?: string; file_id?: number; page_id?: number; on_check?: boolean }
  | { intent: 'image'; media_id: number; message?: string; diagnose?: boolean; route_token: string }
  | { intent: 'retest_submit'; closed_book: boolean } & VerificationSubmitInput
  | { intent: 'recall_answer'; recall_id: number; message: string }
  | { intent: 'recall_skip'; recall_id: number }
  | { intent: 'answer'; message: string }
  | { intent: Exclude<import('./liveClass').LiveIntent, 'ask' | 'answer' | 'recall_answer' | 'recall_skip'> | 'retest'; message?: string }
);
export type ConversationStats = { conversation_id: string; rounds: number;
  error_causes: Record<string, number>; revision: { legacy?: number; tutor?: number } };
export type Discussion = ConversationStats & {
  collapsed: boolean; citations: SourceReference[];
  messages: Array<{
    source: 'concept_messages' | 'tutor_turns'; source_id: number; concept_id: number;
    session_id: number | null; created_at: string | null; role: string; content: string;
    step: number | null; kind: string; meta: ThreadMeta; citations: SourceReference[];
  }>;
};
export type TutorThread = Scope & Discussion & { progression: Progression };
export type TeacherDigest = Omit<NodeDigest, 'conversation'> & {
  conversation: Discussion & { collapsed: true }; core_reference: SourceReference | null;
};
export type DraftKey = Scope & { session_id: number; check_id: string; attempt: number;
  purpose: 'answer' | 'ask' | 'recall' | 'retest'; parent_turn_id?: number; anchor?: string };
export type DraftRecord = DraftKey & { text: string; revision: number; cursor: number; updated_at: string };
export type StudyBatch = Scope & Pick<PriorityQueue, 'minutes' | 'planned_minutes' | 'queue'> & {
  goal: string; reason: string; stop_after: number; practice_available: boolean; exam_retest_card_ids: number[];
  resume: { kind: string; target_id: number; concept_id?: number | null; updated_at: string } | null;
  drafts: Omit<DraftRecord, 'course' | 'scope_id' | 'text' | 'cursor'>[];
};
export type RepairPath = { scope_id: string; concept_id: number; path: number[];
  weak_ids: number[]; signals: Record<string, Record<string, number>>; planned_minutes: number; queue: PriorityQueue['queue'] };
export type TeacherTrace = ConversationStats & Omit<RepairPath, 'queue' | 'planned_minutes'> & {
  omitted: number; related: boolean;
  steps: Array<{ id: number; references: Record<'core' | 'condition' | 'formula', SourceReference | null> }>;
  questions: Array<SourceReference & { question_id: number; concept_id: number; score: number | null }>;
};
type HealthIssue = MaterialHealthIssue | 'empty' | 'low_density' | 'stale_draft' | 'erratum';
export type HealthReport<C extends number | undefined = number | undefined> =
  Omit<MaterialHealthResponse, 'concept' | 'pages'> & {
    concept: C extends number
      ? Omit<NonNullable<MaterialHealthResponse['concept']>, 'warnings'> & { warnings: HealthIssue[] }
      : null;
    summary: { readable_pages: number; empty_pages: number; low_density_pages: number; stale_drafts: number };
    pages: Array<MaterialHealthResponse['pages'][number] & {
      page_state: 'text' | 'empty' | 'low_density' | 'scan' | 'restricted' | 'pending_review';
    }>;
  };
export type ScanReview = { course: string; id: number } & (
  | { review: 'read' | 'retry'; offline?: boolean }
  | { review: 'confirm' | 'reject'; draft_revision: string; text?: string; offline: true }
);
export type ScanResult = { id: number; status: 'pending_review' | 'confirmed' | 'rejected';
  draft_revision: string; verified: boolean; text: string; provider: string } |
  { code: string; warning: string; error_code: string };
type Edition = { year: string; status: 'updated' | 'current' | 'unchecked' | 'repealed';
  reason?: string; source: SourceReference | null; page_count: number };
export type LegalGroups = { grouped: true; anomaly_count: number; has_more: boolean;
  total: number; offset: number; old_syllabus: boolean;
  items: Array<Edition & { title: string; article: string; page_id: number; editions: Edition[] }> };

let selectionTab: string | undefined;
let selectionSeq = 0;
type LessonOpen = TeacherState | { read_only: true };

async function teacherState(course: string, id: number, signal?: AbortSignal, scope_id?: string) {
  const choice = {
    course, id, offline: true, allow_read_only: true, scope_id: scope_id || undefined,
    selection_tab: selectionTab ??= operationId(), selection_seq: ++selectionSeq,
  };
  const preview = await apiPost<LessonOpen | { open_token: string; scope_id: string }>(
    'tutor_live', { ...choice, preview: true }, undefined, signal,
  );
  signal?.throwIfAborted();
  if (!('open_token' in preview)) return preview;
  const confirmed = { ...choice, open_token: preview.open_token, scope_id: preview.scope_id };
  const withdraw = () => {
    // The server may still be planning the lesson after fetch is aborted.
    void apiPost('tutor_live', { ...confirmed, withdraw_open: true }).catch(() => {});
  };
  signal?.addEventListener('abort', withdraw, { once: true });
  try {
    return await apiPost<LessonOpen>('tutor_live', confirmed, undefined, signal);
  } finally {
    signal?.removeEventListener('abort', withdraw);
  }
}

export const studyApi = {
  teacherSettings: (signal?: AbortSignal) => apiPost<TeacherSettings>('settings', {}, undefined, signal),
  teacherTools: (signal?: AbortSignal) => apiPost<Record<string, { binary_detected: boolean; auth_status: string;
    connection?: TeacherConnection }>>('local_tools', {}, undefined, signal),
  testTeacher: (draft: (Partial<SettingsConfig> & { api_key?: string }) | undefined, callbacks: JobStreamCallbacks<{
    provider: string; text: string; latency_ms: number; warning: string; error_code?: string;
    connection: TeacherConnection;
  }>, opts?: JobStreamOptions) => startModelJob('test_teacher', { draft }, callbacks, opts),
  sampleTrial: () => apiPost<TeacherState>('sample_trial'),
  teacherState,
  teacherTurn: (input: ThreadInput, callbacks: JobStreamCallbacks<TeacherResult>, opts?: JobStreamOptions) =>
    startModelJob<TeacherResult>('tutor_live', { ...input, defer_check: input.defer_check ?? true }, callbacks, opts),
  thread: (course: string, concept_id: number, signal?: AbortSignal, exclude_session_id?: number) =>
    apiPost<TutorThread>('tutor_thread', { course, concept_id, exclude_session_id }, undefined, signal),
  draft: (key: DraftKey, change?: { revision: number; text: string; cursor?: number }) =>
    apiPost<Scope & { draft: Omit<DraftRecord, 'scope_id'> | null }>('tutor_draft', { ...key, ...change }),
  outlineOrder: (course: string, concept_id?: number, change?: Pick<Progression, 'order' | 'order_revision'> & { scope_id: string }) =>
    apiPost<Scope & Progression>('outline_order', { course, concept_id, ...change }),
  resolveSource: (course: string, reference: SourceLocator, scope_id?: string) =>
    apiPost<SourceReference>('source_resolve', { course, scope_id, reference }),
  studyBatch: (course: string, minutes: number, exam_reminder = true) =>
    apiPost<StudyBatch>('study_batch', { course, minutes, exam_reminder }),
  saveImageCard: (course: string, solution_id: number) =>
    apiPost<TeacherImage>('vision_save', { course, solution_id }),
  logicCanvas: (course: string, signal?: AbortSignal) =>
    apiPost<LogicCanvasData>('logic_canvas', { course }, undefined, signal),
  teacherTrace: (course: string, concept_id: number, scope_id?: string, signal?: AbortSignal) =>
    apiPost<TeacherTrace>('graph', { course, concept_id, scope_id, trace: true }, undefined, signal),
  repairPath: (course: string, concept_id: number, scope_id?: string) =>
    apiPost<RepairPath>('graph', { course, concept_id, scope_id, trace: true, plan: 'repair' }),
  scanReview: (input: ScanReview, callbacks: JobStreamCallbacks<ScanResult>, opts?: JobStreamOptions) =>
    startModelJob<ScanResult>('scan_transcribe',
      { ...input, offline: input.offline ?? (input.review === 'read') }, callbacks, opts),
  legalGroups: (course: string, options: { anomalies_only?: boolean; offset?: number; limit?: number; concept_id?: number } = {}) =>
    apiPost<LegalGroups>('legal_status', { course, grouped: true, ...options }),
  backupHealth: (retry = false) => apiPost<BackupHealth>('backup_health', { retry }),
  listSnapshots: () => apiPost<BackupHealth>('snapshot_list'),
  createSnapshot: () => apiPost<{ ok: true; snapshot: LocalSnapshot }>('snapshot_create'),
  restoreSnapshot: (snapshot_id: string) =>
    apiPost<SnapshotRestoreResult & { snapshot_id: string; undo_snapshot_id: string }>(
      'snapshot_restore', { snapshot_id, confirm: true }),
  courseTrash: () =>
    apiPost<{ courses: (CourseDeletion & { deleted_at: string })[] }>('course_trash'),
  renameCourse: (course: string, new_name: string) =>
    apiPost<{ ok: true; course: string; previous_name: string }>('course_rename', { course, new_name }),
  deleteCourse: (course: string, confirm: string) =>
    apiPost<CourseDeletion & { ok: true }>('course_delete', { course, confirm }),
  undoDelete: (course: string, undo_id: string) =>
    apiPost<SnapshotRestoreResult>('course_undo', { course, undo_id }),
  examReadiness: (course: string, timezone?: string) =>
    apiPost<ExamReadiness>('exam_readiness', { course, timezone }),
  optimizeSrs: (course: string) => apiPost<SrsOptimization>('srs_optimize', { course }),
  priorityQueue: (course: string, options: StudyMode & { energy?: PriorityQueue['energy']; minutes?: number } = {}) =>
    apiPost<PriorityQueue>('priority_queue', { course, ...options }),
  panorama: (course: string, options: StudyMode & { minutes?: number; offset?: number } = {}) =>
    apiPost<Panorama>('panorama', { course, ...options }),
  setCourseStatus: (course: string, status: CourseStatus, term?: string) =>
    route<CourseStatusResult>('/api/course/status', course, { course, status, term }),
  setEvergreen: (course: string, target: EvergreenTarget, evergreen: boolean) =>
    route<EvergreenResult>('/api/course/evergreen', course, { course, ...target, evergreen }),
  nodeDigest: (course: string, conceptId: number) =>
    route<TeacherDigest>('/api/course/node-digest?' + new URLSearchParams({ course, concept_id: String(conceptId) }), course),
  summarizeNodeDigest: (course: string, conceptId: number) =>
    route<TeacherDigest>('/api/course/node-digest/summarize', course, { course, concept_id: conceptId }),
  lanInfo: () => route<LanInfo>('/api/lan/info'),
  pairLan: (pin: string) => route<{ ok: true }>('/api/lan/pair', undefined, { pin }),
  mobileSnapshot: (course: string, timezone?: string, signal?: AbortSignal) =>
    route<MobileSnapshot>('/api/mobile/snapshot/' + encodeURIComponent(course)
      + (timezone ? '?timezone=' + encodeURIComponent(timezone) : ''), course, undefined, signal),
  syncEvents: (events: MobileEvent[], signal?: AbortSignal) => route<SyncEventsResult>('/api/mobile/sync-events', undefined, { events }, signal),
  home: (options: StudyMode & { minutes?: number } = {}) =>
    apiPost<HomeSummary>('home_summary', { ...options }),
  overview: (options: StudyMode & { minutes?: number } = {}) =>
    apiPost<OverviewResponse>('overview', { ...options }),
  dashboard: (course: string, options: StudyMode = {}, signal?: AbortSignal) =>
    apiPost<DashboardResponse>('dashboard', { course, ...options }, undefined, signal),
  tiers: (course: string, offset?: number, query?: string, signal?: AbortSignal) =>
    apiPost<{ files: FileTier[]; total: number }>('file_tiers', { course, offset, query }, undefined, signal),
  setFileTier: (course: string, file_id: number, tier: MaterialTier) =>
    apiPost<Omit<FileTier, 'path'>>('file_tier', { course, file_id, tier }),
  mastery: (course: string, options: StudyMode & { limit?: number } = {}) =>
    apiPost<T0Mastery>('t0_mastery', { course, ...options }),
  // External self-tests only. Never replay a grade, review or mock submission.
  attempt: (course: string, attempt: T0Attempt & StudyMode) =>
    apiPost<T0Mastery>('t0_attempt', { course, ...attempt }),
  preview: (path: string, safe = false) => apiPost<IngestPreview>('ingest_preview', { path, safe }),
  weakChains: async (course: string) =>
    (await apiPost<GraphResponse>('graph', { course })).weak_chains ?? [],
  practice: (course: string, id: number, options: DrillOptions & { lang?: Lang } = {}) =>
    apiPost<PracticeState>('practice', { course, id, ...options }),
  drill: (course: string, question_id: number, concept_id?: number | null, options: StudyMode & { lang?: Lang } = {}) =>
    apiPost<PracticeState>('drill', { course, question_id, concept_id, ...options }),
  next: (course: string, options: DrillOptions & { lang?: Lang } = {}) =>
    apiPost<PracticeState>('next', { course, ...options }),
  reviewQueue: (course: string, options: DrillOptions & { limit?: number; focus_card_id?: number } = {}) =>
    apiPost<{ cards: SrsCard[] }>('review_queue', { course, ...options }),
  review: (course: string, input: ReviewInput) =>
    apiPost<{ card: SrsCard; metrics?: Pick<PracticeSrsMeta, 'duration_ms' | 'confidence' | 'calibration_gap'> }>('review', { course, ...input }),
  grade: (course: string, answer: string, options: Partial<Omit<ReviewInput, 'card_id'>> & { lang?: Lang } = {}) =>
    apiPost<PracticeState>('grade', { course, answer, ...options }),
  searchEvidence: (course: string, query: string, concept_id?: number) =>
    apiPost<VersionedSearch>('search_evidence', { course, query, concept_id, embedding_destination: '' }),
  exportLenses: (id?: string) => apiPost<LensBundle>('lens_export', { id }),
  importLenses: (bundle: LensBundle) => apiPost<LensImportResult>('lens_import', { bundle }),

  // v6.2 verification, blind test, remediation, error profile, material health & provider auto-detect
  // NOTE: verification_start, tutor_live(intent=test_me), and blind_test occupy single-use tokens: never prefetch or cache.
  verificationStart: (course: string, concept_id: number) =>
    apiPost<VerificationStartResponse>('verification_start', { course, concept_id }),
  tutorTestMe: (course: string, id: number) =>
    apiPost<VerificationStartResponse>('tutor_live', { course, id, intent: 'test_me' }),
  blindTest: (course: string, count = 5) =>
    apiPost<BlindTestResponse>('blind_test', { course, count }),
  verificationSubmit: (course: string, input: VerificationSubmitInput) =>
    apiPost<VerificationSubmitResult>('verification_submit', { course, ...input }),
  lessonSkip: (course: string, concept_id: number) =>
    apiPost<LessonSkipResponse>('lesson_skip', { course, concept_id }),
  remediationQueue: (course: string, due_only?: boolean) =>
    apiPost<RemediationQueueResponse>('remediation_queue', {
      course, ...(due_only !== undefined ? { due_only } : {}),
    }),
  errorProfile: (course: string, opts: { concept_id?: number; limit?: number; offset?: number } = {}) =>
    apiPost<ErrorProfileResponse>('error_profile', { course, ...opts }),
  correctError: (
    course: string,
    input: { id: number; tag: ErrorProfileTag | null } | { concept_id: number; tag: ErrorProfileTag },
  ) => apiPost<ErrorProfileResponse>('correct_error', { course, ...input }),
  materialHealth: <C extends number | undefined = undefined>(
    course: string, opts: { concept_id?: C; limit?: number; offset?: number; issue?: HealthIssue } = {},
  ) => apiPost<HealthReport<C>>('material_health', { course, ...opts }),
  courseErratum: (course: string, input: CourseErratumInput) =>
    apiPost<CourseErratumResponse>('course_erratum', { course, ...input }),
  providerPresets: (opts: { api_key?: string; preset?: string } = {}) =>
    apiPost<ProviderPresetsResponse>('provider_presets', opts),
  configureProvider: (input: ConfigureProviderInput) =>
    apiPost<TeacherSettings>('configure_provider', { ...input }),
};

export async function fetchPagePreview(
  course: string,
  id: number,
  signal?: AbortSignal,
): Promise<{ kind: 'image'; blobUrl: string } | { kind: 'none' }> {
  const res = await fetch('/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'preview', course, id }),
    signal,
  });
  if (!res.ok) {
    if (res.status === 423) {
      try {
        const data = await res.json();
        maybeNotifyExamLocked(423, data, course);
      } catch {
        // ignore parse error
      }
    }
    return { kind: 'none' };
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.startsWith('image/')) {
    const blob = await res.blob();
    return { kind: 'image', blobUrl: URL.createObjectURL(blob) };
  }
  await res.text();
  return { kind: 'none' };
}

export const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;

export function getMediaUrl(course: string, id: number): string {
  return `/media/${encodeURIComponent(course)}/${id}`;
}

export async function uploadMedia(course: string, file: Blob): Promise<MediaItem> {
  const mime = (file.type || '').toLowerCase();
  if (mime !== 'image/png' && mime !== 'image/jpeg') {
    throw new ApiError('Only PNG or JPEG images are supported', 400);
  }
  if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
    throw new ApiError('Image must be between 1 byte and 6 MiB', 400);
  }
  const res = await fetch(`/upload/${encodeURIComponent(course)}`, {
    method: 'POST',
    headers: { 'Content-Type': mime },
    body: file,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    maybeNotifyExamLocked(res.status, data, course);
    const msg =
      typeof data === 'object' && data && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Upload failed (${res.status})`;
    throw new ApiError(msg, res.status, data);
  }
  return data as MediaItem;
}

export interface JobStreamCallbacks<T> {
  onStatus?: (frame: JobStatus & { after_operation_id?: string }) => void;
  onRunning?: () => void;
  onPaused?: (progress?: JobProgress) => void;
  onProgress?: (progress: JobProgress, state: 'running' | 'paused') => void;
  onDelta?: (delta: string, replace?: boolean) => void;
  onDone?: (result: T) => void;
  onCancelled?: () => void;
  onError?: (err: Error, result?: T) => void;
}

export interface JobStreamOptions {
  isIndexJob?: boolean;
  existingJob?: string;
  /** A queued job can be submitted and cancelled before its predecessor releases the transcript. */
  waitForStream?: Promise<void>;
  operationId?: string;
  onPending?: (handle: JobHandle) => void;
  signal?: AbortSignal;
  course?: string;
}

export interface JobHandle {
  jobId: string;
  operationId?: string;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  cancel: () => Promise<void>;
  close: () => void;
}

type JobSnapshot<T> = Exclude<JobFrame<T>, { delta: string }> & {
  result?: T | null;
  progress?: JobProgress;
};

export async function pollJob<T = Record<string, unknown>>(jobId: string, signal?: AbortSignal) {
  const snap = await request<JobSnapshot<T>>('poll', { job: jobId }, true, signal);
  if (snap.state === 'done' || snap.state === 'completed') clearStudyCache();
  return snap;
}

export async function startModelJob<T = Record<string, unknown>>(
  task: string,
  params: Record<string, unknown>,
  callbacks: JobStreamCallbacks<T>,
  opts?: JobStreamOptions,
): Promise<JobHandle> {
  opts?.signal?.throwIfAborted();
  const course = typeof params.course === 'string' ? params.course : opts?.course;
  if (opts?.existingJob) return attachJobStream<T>(opts.existingJob, callbacks, { ...opts, course, task });
  const id = opts?.operationId ?? (typeof params.operation_id === 'string' ? params.operation_id : operationId());
  traceOperation(id, 'start');
  let detached = false;
  let accepted: JobHandle | undefined;
  const wait = async () => { throw new Error('等待任务受理 / Waiting for acceptance'); };
  opts?.onPending?.({
    operationId: id, jobId: id, pause: wait, resume: wait,
    close() { detached = true; accepted?.close(); },
    async cancel() {
      if (accepted) return accepted.cancel();
      const receipt = await apiPost<JobFrame<T>>('cancel', { operation_id: id });
      // The server can already be committing a follow-up while this client is
      // still receiving its predecessor. Keep that result attached.
      if (opts?.waitForStream && (!('state' in receipt) ||
          (receipt.state !== 'cancel_requested' && receipt.state !== 'cancelled'))) {
        throw new Error('Queued cancellation not confirmed');
      }
      // The start receipt and stream own completion, even for a job that
      // finished before the start reply reached this view.
      if (!detached && !opts.signal?.aborted && 'state' in receipt &&
          (receipt.state === 'cancel_requested' || receipt.state === 'committing')) {
        callbacks.onStatus?.(receipt);
      }
    },
  });
  type Ticket = { job: string; operation_id?: string; state?: string };
  let ticket: Ticket;
  try {
    // Losing the receipt must never trigger another start or cancel.
    ticket = await apiPost<Ticket>('start', { task, ...params, operation_id: id });
  } catch (error) {
    if (error instanceof ApiError || opts?.signal?.aborted || detached) {
      traceOperation(id, opts?.signal?.aborted || detached ? 'detached' : 'failed');
      throw error;
    }
    // A network process restart can lose both the start reply and the first
    // lookup. Retry only that idempotent lookup, never the submitted payload.
    for (let attempt = 0; ; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
      if (opts?.signal?.aborted || detached) {
        traceOperation(id, 'detached');
        throw error;
      }
      try {
        ticket = await apiPost<Ticket>('poll', { operation_id: id, cursor: 0 }, undefined, opts?.signal);
        break;
      } catch (lookup) {
        if (attempt === 3 || opts?.signal?.aborted || detached ||
            (lookup instanceof ApiError && lookup.status < 500)) {
          traceOperation(id, 'detached');
          throw error;
        }
      }
    }
  }
  if (!ticket.job) {
    traceOperation(id, 'failed');
    throw new Error('Missing job receipt');
  }
  if (ticket.operation_id && ticket.operation_id !== id) traceOperation(id, 'detached');
  const actual = ticket.operation_id || id;
  traceOperation(actual, 'accepted');
  if (opts?.waitForStream) await opts.waitForStream;
  accepted = attachJobStream<T>(ticket.job, callbacks, {
    ...opts, course, task, operationId: actual, signal: detached ? AbortSignal.abort() : opts?.signal,
  });
  return accepted;
}

export async function startDoctorJob<T = DoctorResult>(
  callbacks: JobStreamCallbacks<T>,
  opts?: JobStreamOptions,
  // The existing CLI-only shortcut must never use a saved API key.
  params: {
    scope?: 'all' | 'openai';
    provider?: string;
    draft?: Partial<SettingsConfig> & { api_key?: string };
    local_url?: string;
    base_url?: string;
    api_key?: string;
    cli_paths?: Partial<Record<'codex' | 'claude' | 'agy' | 'doubao' | 'gemini' | 'qwen' | 'opencode' | 'aider' | 'kimi', string>>;
  } = { api_key: '' },
): Promise<JobHandle> {
  opts?.signal?.throwIfAborted();
  const { job: jobId } = await apiPost<{ job: string }>('doctor', params);
  return attachJobStream<T>(jobId, callbacks, opts);
}

// HTTP/1.1 browsers typically allow six same-origin connections. Reserve
// capacity for control requests without changing or limiting model work.
let openStreams = 0;
const MAX_STREAMS = 4;
let activePolls = 0;
const waitingPolls = new Set<() => void>();

function resumePolls() {
  while (openStreams + activePolls < MAX_STREAMS + 1 && waitingPolls.size) {
    const next = waitingPolls.values().next().value!;
    waitingPolls.delete(next);
    next();
  }
}

export function attachJobStream<T = Record<string, unknown>>(
  jobId: string,
  callbacks: JobStreamCallbacks<T>,
  opts: JobStreamOptions & { task?: string } = {},
): JobHandle {
  let source: EventSource | undefined;
  let closed = false;
  let cursor = 0;
  let stopping: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const polling = new AbortController();

  function releaseStream() {
    if (!source) return;
    source.close();
    source = undefined;
    openStreams--;
    resumePolls();
  }

  function finish(phase: 'detached' | 'completed' | 'failed' | 'cancelled') {
    if (closed) return;
    closed = true;
    traceOperation(opts.operationId, phase);
    releaseStream();
    clearTimeout(timer);
    waitingPolls.delete(startPoll);
    polling.abort();
    opts.signal?.removeEventListener('abort', close);
  }

  function close() { finish('detached'); }

  async function cancel() {
    if (closed) return;
    stopping ??= apiPost<JobFrame<T>>('cancel', { job: jobId }).then(frame => {
      // Cancellation is only a receipt until a terminal state arrives.
      if ('state' in frame && (frame.state === 'completed' || frame.state === 'done') && !('result' in frame)) return;
      receive(frame);
    }).finally(() => { stopping = undefined; });
    await stopping;
  }

  function fail(error: unknown, result?: T) {
    if (closed) return;
    finish('failed');
    const err = error instanceof Error ? error : new Error(String(error));
    if (err instanceof ApiError && err.isExamLocked) maybeNotifyExamLocked(423, err.payload, opts.course);
    callbacks.onError?.(err, result);
  }

  function receive(frame: JobFrame<T>) {
    if (closed) return;
    if (frame.delta !== undefined) {
      if (typeof frame.delta !== 'string') throw new Error('Invalid delta');
      if (frame.cursor === undefined || frame.cursor > cursor) {
        if (frame.cursor !== undefined) cursor = frame.cursor;
        callbacks.onDelta?.(frame.delta, frame.snapshot);
      }
    }
    if (!('state' in frame)) {
      if (frame.delta === undefined) throw new Error('Missing job state');
      return;
    }
    if (frame.state === 'cancelled') {
      finish('cancelled');
      callbacks.onCancelled?.();
    } else if (frame.state === 'done' || frame.state === 'completed' || frame.state === 'failed') {
      if (opts.task === 'tutor_live') notifyTeacherConnectionChanged();
      clearStudyCache(opts.course);
      const reason = frame.error || (frame.result as { error?: string } | null)?.error ||
        (frame.state === 'failed' ? 'Job failed' : undefined);
      if (reason) {
        fail(new ApiError(reason, reason === 'exam_locked' ? 423 : 500, frame.result), frame.result);
        return;
      }
      finish('completed');
      callbacks.onDone?.(frame.result);
    } else if (frame.state === 'running' || frame.state === 'paused' ||
               frame.state === 'accepted' || frame.state === 'cancel_requested' || frame.state === 'committing') {
      callbacks.onStatus?.(frame);
      const paused = frame.state === 'paused' || frame.paused;
      if (frame.progress) callbacks.onProgress?.(frame.progress, paused ? 'paused' : 'running');
      if (paused) callbacks.onPaused?.(frame.progress);
      else if (frame.state === 'running' && !frame.pause_requested) callbacks.onRunning?.();
    } else throw new Error('Invalid job state');
  }

  // Reserve a control slot even when multiple long streams fail together.
  let failures = 0;
  function poll() {
    if (closed) return;
    waitingPolls.add(startPoll);
    resumePolls();
  }
  function startPoll() {
    activePolls++;
    void pollOnce().finally(() => {
      activePolls--;
      resumePolls();
    });
  }
  async function pollOnce() {
    if (closed) return;
    let snap;
    try {
      snap = await request<JobSnapshot<T>>('poll', { job: jobId, cursor }, true, polling.signal);
      failures = 0;
    } catch (error) {
      if (closed) return;
      if (failures >= 3 || (error instanceof ApiError && error.status < 500)) return fail(error);
      timer = setTimeout(poll, 500 * 2 ** failures++);
      return;
    }
    try { receive(snap); }
    catch (error) { fail(error); }
    if (!closed) timer = setTimeout(() => void poll(), snap.state === 'paused' ? 2000 : 800);
  }

  function message(event: Event) {
    if (closed || !source) return;
    const data = (event as MessageEvent).data;
    if (event.type === 'error' && !data) {
      releaseStream();
      void poll();
      return;
    }
    try {
      const frame = JSON.parse(data);
      if (event.type === 'error' && frame.state !== 'cancelled') {
        frame.state = 'failed';
        frame.error ||= frame.result?.error || 'Job failed';
      }
      receive(frame);
    } catch (error) { fail(error); }
  }

  if (opts.signal?.aborted) close();
  else {
    opts.signal?.addEventListener('abort', close, { once: true });
    try {
      if (openStreams >= MAX_STREAMS || openStreams + activePolls >= MAX_STREAMS + 1) poll();
      else {
        source = new EventSource(`/events/${encodeURIComponent(jobId)}?format=sse&cursor=0`);
        openStreams++;
        for (const type of ['status', 'delta', 'done', 'error', 'message']) {
          source.addEventListener(type, message);
        }
      }
    } catch {
      releaseStream();
      void poll();
    }
  }

  return {
    jobId, operationId: opts.operationId, close, cancel,
    pause: async () => { receive(await apiPost<JobFrame<T>>('pause', { job: jobId })); },
    resume: async () => { receive(await apiPost<JobFrame<T>>('resume', { job: jobId })); },
  };
}

export function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function safeFileName(raw: string): string {
  return raw.replace(/[^\w\u4e00-\u9fa5-]+/g, '_') || 'naiwa-coach';
}

export async function downloadAnkiPackage(course: string): Promise<'ok' | 'no_cards'> {
  const res = await fetch(`/export/anki/${encodeURIComponent(course)}`);
  if (res.status === 404) {
    return 'no_cards';
  }
  if (!res.ok) {
    if (res.status === 423) {
      try {
        maybeNotifyExamLocked(423, await res.json(), course);
      } catch {
        // ignore
      }
    }
    throw new ApiError(`Export failed (${res.status})`, res.status);
  }
  const blob = await res.blob();
  triggerBlobDownload(blob, `naiwa-coach-${safeFileName(course)}.apkg`);
  return 'ok';
}

export async function downloadObsidianPackage(course: string): Promise<void> {
  const res = await fetch(`/export/obsidian/${encodeURIComponent(course)}`);
  if (!res.ok) {
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      // ignore
    }
    maybeNotifyExamLocked(res.status, data, course);
    throw new ApiError(
      typeof data === 'object' && data && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Obsidian export failed (${res.status})`,
      res.status,
      data,
    );
  }
  const blob = await res.blob();
  triggerBlobDownload(blob, `${safeFileName(course)}-obsidian.zip`);
}

export async function downloadSnapshot(course?: string): Promise<void> {
  const url = course ? `/export/snapshot/${encodeURIComponent(course)}` : '/export/snapshot';
  const res = await fetch(url);
  if (!res.ok) {
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      // ignore
    }
    maybeNotifyExamLocked(res.status, data, course);
    throw new ApiError(
      typeof data === 'object' && data && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Snapshot export failed (${res.status})`,
      res.status,
      data,
    );
  }
  const blob = await res.blob();
  const name = course
    ? `${safeFileName(course)}-snapshot.zip`
    : 'naiwa-coach-library-snapshot.zip';
  triggerBlobDownload(blob, name);
}

export async function restoreSnapshot(
  file: Blob,
  opts: { course?: string; replace?: boolean } = {},
): Promise<SnapshotRestoreResult> {
  const base = opts.course
    ? `/restore/snapshot/${encodeURIComponent(opts.course)}`
    : '/restore/snapshot';
  const url = opts.replace ? `${base}?replace=1` : base;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    maybeNotifyExamLocked(res.status, data, opts.course);
    const msg =
      typeof data === 'object' && data && 'error' in data
        ? String((data as { error: unknown }).error)
        : `Snapshot restore failed (${res.status})`;
    throw new ApiError(msg, res.status, data);
  }
  clearStudyCache();
  return data as SnapshotRestoreResult;
}

async function courseTransfer(course: string, path: string, init?: RequestInit) {
  const res = await fetch(path, init);
  if (res.ok) return res;
  const data = await res.json().catch(() => null);
  maybeNotifyExamLocked(res.status, data, course);
  throw new ApiError(data?.error || `HTTP ${res.status}`, res.status, data);
}

export async function downloadExamKit(course: string) {
  const res = await courseTransfer(course, `/export/exam-kit/${encodeURIComponent(course)}`);
  triggerBlobDownload(await res.blob(), 'exam-kit.html');
}

/** Includes private course records and all global custom lens templates. */
export async function downloadCoursePackage(course: string) {
  const res = await courseTransfer(course, `/export/course/${encodeURIComponent(course)}`);
  triggerBlobDownload(await res.blob(), `${safeFileName(course)}.cram.zip`);
}

export const MAX_NAIWA_PACKAGE_BYTES = 64 * 1024 * 1024;

export async function downloadNaiwaPackage(
  course: string,
  opts: { private?: boolean; version_notes?: string } = {},
) {
  const params = new URLSearchParams();
  if (opts.private) params.set('private', '1');
  if (opts.version_notes?.trim()) params.set('version_notes', opts.version_notes.trim());
  const qs = params.toString();
  const path = `/export/naiwa/${encodeURIComponent(course)}${qs ? `?${qs}` : ''}`;
  const res = await courseTransfer(course, path);
  triggerBlobDownload(await res.blob(), `${safeFileName(course)}.naiwa`);
}

export async function importNaiwaPackage(
  course: string,
  file: Blob,
  opts: { private?: boolean } = {},
): Promise<NaiwaRestoreResult> {
  if (file.size <= 0 || file.size > MAX_NAIWA_PACKAGE_BYTES) {
    throw new ApiError('Course package must be between 1 byte and 64 MiB', 400);
  }
  const path = `/restore/naiwa/${encodeURIComponent(course)}${opts.private ? '?private=1' : ''}`;
  const res = await courseTransfer(course, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/vnd.naiwa.course+zip' },
    body: file,
  });
  clearStudyCache();
  return res.json();
}

export async function importCoursePackage(
  course: string, file: Blob, opts: { replace?: boolean } = {},
): Promise<CourseImportResult> {
  const path = `/restore/course/${encodeURIComponent(course)}${opts.replace ? '?replace=1' : ''}`;
  const res = await courseTransfer(course, path, {
    method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file,
  });
  clearStudyCache();
  return res.json();
}
