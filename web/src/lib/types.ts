export type ThemeName = 'alabaster' | 'obsidian' | 'crystal' | 'warm';
export type Lang = 'zh' | 'en';
export type MainView = 'dashboard' | 'tutor' | 'practice' | 'vision' | 'graph' | 'mock' | 'library';
export type CoachMode = 'strict' | 'free';
export type CourseStudyMode = 'cram' | 'deep';
export type MotionTier = 'standard' | 'subtle' | 'off';
export type MasteryLevel = 0 | 1 | 2 | 3 | 4 | 5;
export type MistakeTag =
  | 'no_idea'
  | 'forgot_formula'
  | 'wrong_method'
  | 'calc_error'
  | 'misread'
  | 'too_slow'
  | 'guessed';

export interface StudyIntake {
  exam: string | null;
  remaining_hours: number | null;
  baseline: string;
  goal: string;
  focus: string;
}

export interface ModelOutcome {
  error_code?: string;
  partial?: boolean;
  raw_output?: string;
}

export interface CourseInfo {
  intake?: StudyIntake;
  scope_id?: string;
  status?: CourseStatus;
  term?: string;
  name: string;
  mode: 'open' | 'closed';
  exam: string | null;
  template: 'stem_formula' | 'domain_anchor' | 'cybersec_ops';
  is_demo?: boolean;
  weights: string;
  daily_hours: number;
  coach_mode: CoachMode;
  study_mode?: CourseStudyMode;
  old_syllabus?: boolean;
}

export interface SettingsConfig {
  current_version: string;
  codex_path: string;
  claude_path: string;
  agy_path: string;
  doubao_path: string;
  gemini_path?: string;
  qwen_path?: string;
  opencode_path?: string;
  aider_path?: string;
  kimi_path?: string;
  openai_name?: string;
  custom_openai?: boolean;
  anthropic_url?: string;
  anthropic_name?: string;
  has_anthropic_key?: boolean;
  light: string;
  core: string;
  light_model: string;
  light_effort?: string;
  core_model: string;
  core_effort?: string;
  index_provider: string;
  index_model: string;
  index_effort?: string;
  reasoning_provider: string;
  reasoning_model: string;
  reasoning_effective_model?: string;
  reasoning_destination?: string;
  reasoning_route_token?: string;
  reasoning_effort?: string;
  vision_provider: string;
  vision_model: string;
  vision_effort?: string;
  auxiliary_provider: string;
  auxiliary_model: string;
  auxiliary_effort?: string;
  cache_enabled?: boolean;
  embedding_provider?: '' | 'local' | 'openai' | 'offline';
  embedding_model?: string;
  base_url: string;
  local_url: string;
  timeout: number;
  context_limit: number;
  vision: boolean;
  has_api_key: boolean;
}

export interface ExamLockInfo {
  exam_id: number;
  mode: 'open' | 'closed';
  deadline: string;
  remaining_seconds: number;
}

export interface ExamLockResponse {
  locked: boolean;
  exam: ExamLockInfo | null;
}

export interface WeakChain {
  memory_count?: number;
  t0_red?: number;
  review_red?: number;
  fsrs_lapses?: number;
  concept_id: number;
  title: string;
  chapter: string;
  count: number;
  affected: number;
  depth: number;
  path: number[];
  titles: string[];
}

export interface OverviewCourseStat {
  t0_mastery: T0Mastery;
  recommended?: WeakChain | null;
  course: string;
  exam: string | null;
  days: number | null;
  due_count: number;
  red_count: number;
  locked: boolean;
  suggested_minutes: number;
  share_percent: number;
}

export interface OverviewResponse {
  date: string;
  minutes: number;
  courses: OverviewCourseStat[];
}

export interface DashboardDueCard {
  id: number;
  tier: MaterialTier | null;
  question_id: number | null;
  concept_id: number | null;
  card_type: string;
  due_at: string;
}

export interface DashboardResume {
  concept_id?: number | null;
  kind: 'practice' | 'tutor' | 'review';
  target_id: number;
  updated_at: string | null;
  step?: number;
}

export interface DashboardWeakPoint {
  concept_id: number | null;
  title: string | null;
  chapter: string;
  count: number;
  by_tag: Record<string, number>;
}

export interface DashboardResponse {
  t0_mastery: T0Mastery;
  recommended?: WeakChain | null;
  weak_chains?: WeakChain[];
  course: string;
  exam: string | null;
  days: number | null;
  due_count: number;
  red_count: number;
  locked: boolean;
  active_exam: ExamLockInfo | null;
  due_cards: DashboardDueCard[];
  weak_points: DashboardWeakPoint[];
  resume: DashboardResume | null;
}

export type TraceEvent =
  | { kind: 'concept'; concept_id: number }
  | { kind: 'question'; question_id: number }
  | { kind: 'page'; page_id: number; num?: number }
  | { kind: 'formula'; page_id: number; num?: number }
  | { kind: 'memory'; layer: MemoryLayer | string; count: number; ids?: number[] }
  | { kind: 'media'; media_id: number }
  | { kind: 'handwriting'; media_id: number }
  | { kind: 'cross_grade'; item_id: number; selected?: string }
  | { kind: 'task'; [key: string]: unknown }
  | { kind: 'local'; [key: string]: unknown }
  | { kind: string; [key: string]: unknown };

export interface InlineMediaItem {
  digest?: string;
  media_id: number;
  kind: 'question' | 'lecture' | 'formula' | 'answer' | 'draft' | string;
  page_id: number | null;
  after_line: number;
  mime: string;
  width: number;
  height: number;
}

export interface LineGrade {
  number: number;
  text: string;
  mark: '✓' | '✗' | string;
  reason: string;
}

export interface ProblemFirstProblem {
  snippet?: { language: string; text: string; page_id: number; cite: string };
  question_id: number;
  page_id: number;
  source: 'paper' | 'example' | 'generated' | string;
  number: string | null;
  points: number | null;
  stem: string;
  options: string;
  keywords: string[];
  cite: string;
}

export interface ProblemFirstVariant {
  stem: string;
  options: string;
  change: { before: string; after: string };
  verified: boolean;
}

export interface ProblemFirstGrading {
  rubric?: MockRubricItem[];
  score: number | null;
  passed?: boolean;
  mistake_tag?: string;
  feedback: string[];
  lines: LineGrade[];
  response: string;
  media_id: number | null;
  attempt_id?: number;
  question_id?: number;
  answer?: string;
}

export type LensContext =
  | 'tutor_followup'
  | 'little_ask'
  | 'concept'
  | 'question'
  | 'mistake'
  | 'dashboard';

export interface LensMeta {
  id: string;
  title: string;
  category: string;
  summary: string;
  builtin: boolean;
  recommended_contexts: LensContext[];
  requires_compare_target: boolean;
}

export interface LensSection {
  title: string;
  content: string;
}

export interface LensRunResponse extends ModelOutcome {
  evidence_hops?: EvidenceHop[];
  lens_id: string;
  topic: string;
  concept_id: number | null;
  question_id: number | null;
  content: string;
  sections: LensSection[];
  sources: LittleSourceRef[];
  trace: TraceEvent[];
  provider: string;
  warning: string;
  compare_target?: string;
  probe_id?: number;
  round?: number;
  complete?: boolean;
  error?: string;
}

export interface PaperSourceItem {
  file_id: number;
  filename: string;
  role: 'document' | 'candidate' | 'paper' | 'answer';
  pages: number;
  questions: number;
  answer_file_id: number | null;
  completed_pages: number;
}

export interface PaperSplitItem {
  question_id: number;
  file_id: number;
  number: string;
  points: number | null;
  page_id: number;
  has_answer: number;
}

export interface PaperSplitResult {
  recognized_pages?: number;
  cached_scans?: number;
  papers?: number;
  questions?: number;
  new_questions?: number;
  items?: PaperSplitItem[];
  new_batches?: number;
  reused_pages?: number;
  unreadable_pages?: number;
  warning?: string;
  trace?: TraceEvent[];
  index?: IngestStats['index'];
  paper_candidates?: PaperSourceItem[];
  error?: string;
}

export interface ReasoningCapabilities {
  supported_reasoning_levels?: (string | { effort: string })[];
  effort_levels?: string[];
  supports_effort?: boolean;
  default_effort?: string;
}

export interface ModelInfo extends ReasoningCapabilities {
  effort_models?: Record<string, string>;
  id: string;
  source: 'detected' | 'preset';
  supports_vision: boolean;
}

export interface DoctorEntry extends ReasoningCapabilities {
  installed?: boolean;
  running?: boolean;
  embedding_models?: string[];
  auth_status?: 'authenticated' | 'unauthenticated' | 'unknown';
  models_timeout?: boolean;
  login_command?: string;
  model_details?: ModelInfo[];
  default_model?: string;
  skipped?: boolean;
  image?: boolean;
  models?: string[];
  values?: Partial<SettingsConfig>;
  available: boolean;
  flags: string[];
  security: string;
  verified?: boolean;
  verified_model?: string;
}

export type DoctorRole = 'index' | 'reasoning' | 'auxiliary' | 'vision';
export type DoctorValues = Pick<SettingsConfig,
  'core' | 'core_model' | 'core_effort' | `${DoctorRole}_provider` | `${DoctorRole}_model` | `${DoctorRole}_effort`
> & { local_url?: string; base_url?: string };
export type DoctorResult = Record<string, DoctorEntry> & {
  recommendation?: DoctorEntry & (
    { available: true; values: DoctorValues } |
    { available: false; values: Record<string, never> }
  );
};

export interface MediaItem {
  digest?: string;
  id: number;
  mime: string;
  width: number;
  height: number;
}

export type KnowledgeType = 'fact' | 'concept' | 'procedure' | 'rule' | 'reasoning' | 'application';
export type StudyState = 'unseen' | 'remedial' | 'learned' | 'verified';
export type ErrorProfileTag =
  | 'prerequisite'
  | 'recognition'
  | 'condition'
  | 'derivation'
  | 'calculation'
  | 'hint_dependence'
  | 'english';
export type VerificationKind = 'holdout' | 'verified_variant';
export type VerificationOutcome =
  | 'passed'
  | 'miss'
  | 'skipped'
  | 'assisted'
  | 'uncertain'
  | 'pending_verification'
  | 'start_unverified';
export type MaterialHealthIssue =
  | 'scan'
  | 'duplicate'
  | 'version'
  | 'conflict'
  | 'unverified'
  | 'pending_review';

export interface VerificationCheck {
  token: string;
  stem: string;
  options: string;
  kind: VerificationKind;
  concept_id?: number;
  title?: string;
  chapter?: string;
  cite?: string;
}

export interface VerificationStartResponse {
  available: boolean;
  check: VerificationCheck | null;
  reason?: string;
}

export interface BlindTestResponse {
  available: boolean;
  items: VerificationCheck[];
  reason?: string;
}

export interface VerificationSubmitInput {
  token: string;
  answer?: string;
  first_step?: string;
  skip?: boolean;
  closed_book?: boolean;
  used_hint?: boolean;
  peeked_answer?: boolean;
  uncertain?: boolean;
  guessed?: boolean;
}

export interface VerificationSubmitResult {
  concept_id: number;
  title: string;
  chapter: string;
  kind: VerificationKind;
  cite: string;
  grade: Pick<ProblemFirstGrading, 'score' | 'passed' | 'mistake_tag' | 'feedback' | 'lines'> | null;
  first_step_matched: boolean | null;
  outcome: VerificationOutcome;
  pending_verification?: boolean;
  verified_mastery: boolean;
  feedback?: string;
  answer?: string;
}

export interface LessonSkipResponse {
  ok: boolean;
  concept_id: number;
  in_remediation: boolean;
}

export interface RemediationItem {
  concept_id: number;
  chapter: string;
  title: string;
  reason: string;
  tag: ErrorProfileTag | string;
  due_at: string;
  due: boolean;
  failures: number;
}

export interface RemediationQueueResponse {
  total: number;
  due_count: number;
  items: RemediationItem[];
}

export interface ErrorProfileItem {
  id: number;
  concept_id: number;
  title: string;
  tag: ErrorProfileTag | string;
  origin: string;
  corrected: boolean;
  occurred_at: string;
  attempt_id: number | null;
  review_log_id: number | null;
}

export interface ErrorProfileResponse {
  tags: Record<string, string>;
  counts: Record<string, number>;
  total: number;
  items: ErrorProfileItem[];
}

export interface MaterialHealthPage {
  errata?: Array<{ question_id: number; stem: string }>;
  page_id: number;
  file_id: number;
  filename: string;
  num: number;
  tier: MaterialTier | null;
  flags: string[];
  can_transcribe: boolean;
  conflicts?: Partial<Record<'claim' | 'answer', number[]>>;
}

export interface MaterialHealthSummary {
  files: number;
  pages: number;
  scan_pages: number;
  low_text_pdfs: number;
  pending_review: number;
  duplicate_copies: number;
  conflicts: number;
  unverified_pages: number;
  version_files: number;
}

export interface MaterialHealthResponse {
  summary: MaterialHealthSummary;
  concept: {
    id: number;
    stars: number;
    source_count: number;
    questions: number;
    reasons: string[];
    warnings: MaterialHealthIssue[];
  } | null;
  files: Array<{
    file_id: number;
    filename: string;
    pages: number;
    scan_pages: number;
    duplicate_copies: number;
    duplicate_names: string[];
    related_file_ids: number[];
    text_page_ratio: number;
    low_text_pdf: boolean;
  }>;
  pages: MaterialHealthPage[];
  total: number;
  offset: number;
  has_more: boolean;
}

export interface CourseErratumInput {
  question_id: number;
  page_id: number;
  answer: string;
  analysis: string;
  version_notes: string;
}

export interface CourseErratumResponse {
  ok: boolean;
  question_id: number;
  page_id: number;
  version_notes: string;
}

export interface ProviderPreset {
  id: string;
  name: string;
  base_url: string;
  model: string;
}

export interface ProviderPresetsResponse {
  presets: ProviderPreset[];
  detected: string | null;
  selected: ProviderPreset | null;
  needs_selection: boolean;
}

export interface ConfigureProviderInput {
  api_key: string;
  preset?: string;
  model?: string;
  core_effort?: string;
}

export interface ScanTranscribeResult {
  status?: 'pending_review' | string;
  verified?: boolean;
  text?: string;
  label?: string;
  warning?: string;
  provider?: string;
  id?: number;
  num?: number;
  filename?: string;
  code?: string;
  error?: string;
}

export interface NaiwaRestoreResult {
  ok: boolean;
  course: string;
  package_id: string;
  revision: string;
  version_notes: string;
  created: boolean;
  private_imported: boolean;
  private_ignored: boolean;
  concepts: number;
  questions: number;
  sources: number;
}

export interface LiveStrategy {
  knowledge_type: KnowledgeType;
  label: string;
  teaching: string;
  probe?: string;
}

export interface ConceptSummary {
  lesson_passed?: 0 | 1;
  assessed?: 0 | 1;
  sample?: boolean;
  depth?: 'deep' | 'standard' | 'brief';
  evergreen?: boolean | 0 | 1;
  knowledge_type?: KnowledgeType;
  holdout_remaining?: number;
  verified_mastery?: boolean | 0 | 1;
  pending_verification?: boolean;
  verified_at?: string | null;
  verified_via?: string | null;
  in_remediation?: boolean | 0 | 1;
  study_state?: StudyState;
  id: number;
  course: string;
  chapter: string;
  section?: string;
  title: string;
  stars: number;
  prereqs: number[];
  assessment: number;
  mastery: number;
  active: number;
  origin: string;
  mastery_level: number | null;
  locked?: number;
  question_count: number;
  has_card: number;
  core: boolean;
}

export interface DayPlan {
  date: string;
  learn: number;
  reinforce: number;
  sprint: number;
  reserve?: number;
  items?: (PriorityItem & {
    phase: 'learn' | 'reinforce' | 'sprint';
    continuation: boolean;
    remaining_minutes: number;
  })[];
}

export interface OutlineResponse {
  study_mode?: CourseStudyMode;
  new_concept_ids?: number[];
  coverage?: Array<{
    chapter: string; lecture_pages: number; reference_pages: number; bank_pages: number;
    questions: number; missing_lecture: boolean; missing_bank: boolean;
  }>;
  concepts: ConceptSummary[];
  daily_hours: number;
  days: number | null;
  emergency: boolean;
  plan: DayPlan[];
  plan_more: boolean;
}

export interface TreeConcept {
  id: number;
  title: string;
  stars: number;
  prereqs: number[];
  pages: number[];
  locked?: number;
}

export interface TreeSection {
  title: string;
  concepts: TreeConcept[];
}

export interface TreeChapter {
  title: string;
  sections: TreeSection[];
}

export interface TreeResponse {
  chapters: TreeChapter[];
}

export interface FolderInfo {
  id: number;
  name: string;
  safe: boolean;
  files: number;
}

export interface ScanRecognition extends ModelOutcome {
  pending: number;
  recognized: number;
  cached: number;
  failed: number;
  questions: number;
  code?: 'vision_unavailable';
}
export interface IngestStats extends ModelOutcome {
  scan_recognition?: ScanRecognition;
  material_health?: MaterialHealthSummary;
  new_t0_detected?: boolean;
  skipped_noise?: number;
  missing_adapter?: number;
  files: number;
  pages: number;
  questions: number;
  duplicates: number;
  oversize: number;
  blocked: number;
  issues: number;
  ocr: number;
  unchanged: number;
  updated: number;
  missing_folders?: number;
  job?: string;
  warning?: string;
  trace?: TraceEvent[];
  paper_candidates?: PaperSourceItem[];
  paper_split?: PaperSplitResult;
  index?: ModelOutcome & {
    id_map?: Record<string, number[]>;
    pending_ids?: number[];
    undo_id?: number | null;
    published?: boolean;
    pages: number;
    batches: number;
    concepts: number;
    mode: string;
    new_batches?: number;
    reused_batches?: number;
    duplicates?: number;
    isolated_pages?: number;
    repaired_pages?: number;
    paused?: boolean;
    warning?: string;
    trace?: TraceEvent[];
    requested_mode?: string;
  };
  error?: string;
}

export interface PageRecord {
  snippet?: string;
  id: number;
  course?: string;
  file_id?: number;
  filename: string;
  num: number;
  title: string;
  body: string;
  ocr?: number;
  anchor: string;
  partial?: boolean;
  current?: boolean;
  media?: MediaItem[];
}

export interface ConceptCardCheck {
  question: string;
  hint: string;
  answer: string;
}

export interface ConceptCard {
  intuition: string;
  definition: string;
  reasoning: string;
  example: string;
  mistakes: string;
  checks: ConceptCardCheck[];
}

export interface ConceptDetail {
  total?: number;
  offset?: number;
  has_more?: boolean;
  concept: Omit<ConceptSummary, 'question_count' | 'has_card' | 'core'>;
  pages: PageRecord[];
  truncated: boolean;
  card: ConceptCard | null;
  note: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  questions: Array<{ id: number; stem: string; label: string }>;
}

export interface CourseInfoSummary {
  anchors: Array<{ id: number; anchor: string; filename: string; num: number }>;
  issues: Record<string, number>;
}

export interface CourseIssueItem {
  path: string;
  reason: string;
}

export interface SearchHit {
  id: number;
  title: string;
  anchor: string;
  filename: string;
  num: number;
  ocr: number;
  excerpt: string;
  cite: string;
  partial?: boolean;
}

export interface TutorDetour {
  concept_id: number;
  title: string;
  page_id: number;
  cite: string;
  quote: string;
  question: string;
}

export interface RubricItem {
  id: string;
  dimension: 'claim' | 'reasoning' | 'boundary' | 'transfer';
  reference: string;
  status: 'met' | 'missing' | 'contradicted';
  evidence: string;
  feedback: string;
}

export type TeachingBlock =
  | {
      type: 'intuition';
      concept: string;
      intuition: string;
      principle: string;
      cite: string;
    }
  | {
      type: 'matrix';
      columns: string[];
      rows: Array<{
        concept_id: number;
        chapter: string;
        cells: string[];
        page_id: number;
        cite: string;
      }>;
    }
  | {
      type: 'steps';
      steps: Array<{ number: number; text: string }>;
      cite: string;
    }
  | {
      type: 'mermaid';
      source: string;
    };

export interface TutorSession {
  id: number;
  course: string;
  concept_id: number;
  mode: 'interactive' | 'quick_card';
  current_step: number;
  hint_tier: number;
  feynman_score: number | null;
  status: 'active' | 'completed';
  created_at: string;
  updated_at: string;
}

export interface TutorTurn {
  id: number;
  session_id: number;
  step: number;
  role: 'user' | 'assistant';
  kind:
    | 'teach'
    | 'check_prompt'
    | 'student_reply'
    | 'hint'
    | 'reveal'
    | 'followup'
    | 'feynman_submit'
    | 'feynman_eval';
  content: string;
  created_at: string;
  inline_media?: InlineMediaItem[];
  trace?: TraceEvent[];
  meta: {
    check_id?: string;
    phase?: 'question' | 'keywords' | 'intuition' | 'formula' | 'derivation' | 'worked_answer' | 'variant' | 'grading' | string;
    correct?: boolean;
    mastery_level?: number;
    tier?: number;
    score?: number | null;
    passed?: boolean;
    gaps?: string[];
    reteach?: string;
    card?: ConceptCard;
    rubric?: RubricItem[];
    detour?: 'push' | 'hint' | 'pop';
    line_grades?: LineGrade[];
    media_id?: number | null;
    lens_id?: string;
    topic?: string;
    sections?: LensSection[];
    sources?: LittleSourceRef[];
    compare_target?: string;
    provider?: string;
    warning?: string;
    [key: string]: unknown;
  };
}

export interface MistakeRecall {
  id: number;
  label: string;
  tag: string;
  stem: string;
  options: string;
  cue: string;
}

export interface TutorResponse extends ModelOutcome {
  scope_id?: string;
  recall_miss?: boolean;
  can_reveal_step?: boolean;
  tutor_mode?: 'gated' | 'speedrun';
  speedrun_available?: boolean;
  evidence_hops?: EvidenceHop[];
  session: TutorSession;
  turns: TutorTurn[];
  flow?: 'problem_first' | 'concept' | 'live';
  live?: {
    intake?: StudyIntake;
    study_mode?: CourseStudyMode;
    feedback?: { mastery_level: MasteryLevel; mistake_tag: MistakeTag | null; remediation?: string } | null;
    phase: 'check' | 'passed' | 'listened' | 'complete';
    depth: 'deep' | 'standard' | 'brief';
    sections: string[];
    skipped: number[];
    sources: Array<{ page_id: number; cite: string; quote: string; tier: string }>;
    check: { check_id: string; stem: string; options: string; cite: string; page_id: number; question_id?: number; kind: string;
      format?: 'mcq' | 'true_false' | 'short_answer' | 'term' };
    recall?: MistakeRecall | null;
    exit_recall?: MistakeRecall;
    pending_teach?: boolean;
    can_generate?: boolean;
    can_reveal: boolean;
    bank_size: number;
    bank_remaining?: number;
    can_draw_bank?: boolean;
    strategy?: LiveStrategy;
    verified_mastery?: boolean;
    pending_verification?: boolean;
    verified_at?: string | null;
    verified_via?: string | null;
    in_remediation?: boolean;
    study_state?: StudyState;
    holdout_remaining?: number;
  };
  local_exhausted?: boolean;
  pool_count?: number;
  phase?: 'intuition' | 'variant' | 'graded' | string;
  step_name: string;
  pages: number[];
  truncated: boolean;
  practice_unlocked: boolean;
  coach_mode?: CoachMode;
  due_count?: number;
  reminder?: string;
  detours?: TutorDetour[];
  blocks?: TeachingBlock[];
  problem?: ProblemFirstProblem;
  variant?: ProblemFirstVariant;
  grading?: ProblemFirstGrading;
  inline_media?: InlineMediaItem[];
  trace?: TraceEvent[];
  transcript?: string;
  lens_id?: string;
  sections?: LensSection[];
  sources?: LittleSourceRef[];
  compare_target?: string;
  provider?: string;
  warning?: string;
  prompt?: string;
  error?: string;
  passed?: boolean;
  code?: string;
  message?: string;
  keep_draft?: boolean;
}

export interface SubmittedExamSummary {
  exam_id: number;
  course: string;
  title: string;
  mode: 'open' | 'closed';
  score: number | null;
  total_points: number;
  submitted_at: string | null;
  dispute_count?: number;
}

export interface PracticeSrsMeta {
  duration_ms?: number;
  confidence?: number | null;
  calibration_gap?: number | null;
  mastery_level: number;
  mistake_tag: string;
  note: string;
  card_id: number;
}

export interface PracticeState {
  assisted?: boolean;
  pending_verification?: boolean;
  tutor_mode?: 'gated' | 'speedrun';
  can_reveal?: boolean;
  speedrun_available?: boolean;
  retest?: Pick<T0Recommendation, 'qid' | 'closed_book_passes' | 'retest_at' | 'retest_local' | 'timezone'>
    & { last_pass_at?: string | null; mastered?: number } | null;
  step: number;
  id: number | null;
  page_id: number | null;
  stem: string;
  options: string;
  label: string;
  cite: string;
  keywords: string[];
  intuition: string;
  anchor: string;
  derivation: string[];
  answer: string;
  feedback: string[];
  exam_sentence: string;
  days: number | null;
  sprint: boolean;
  score: number;
  mistakes: number;
  status: string;
  heat: Record<string, number>;
  chapter: string;
  total_count: number;
  graded_score: number | null;
  rubric_label: string;
  review: string;
  mistake_tag: string;
  uncertain: boolean;
  practice_concept: number | null;
  practice_remaining: number;
  content?: string;
  srs?: PracticeSrsMeta | null;
  rubric?: MockRubricItem[];
  inline_media?: InlineMediaItem[];
  trace?: TraceEvent[];
  line_grades?: LineGrade[];
  analysis?: string;
  media_id?: number | null;
  transcript?: string;
}

export type StudyBox = { x: number; y: number; w: number; h: number };
export type CardAnchor = {
  page_id: number | null;
  page_version: string;
  region: StudyBox | null;
  media_id: number | null;
  mode: 'one' | 'all' | 'excerpt';
  digest: string;
  masks: StudyBox[];
  target: number;
  version: string;
};
export interface SrsCard {
  scope_id?: string;
  anchor?: CardAnchor;
  recall_target?: string | null;
  choice_retest?: Pick<T0Recommendation, 'qid' | 'closed_book_passes' | 'retest_at'> & { options: string };
  post_exam?: boolean;
  manual_evergreen?: boolean;
  evergreen?: boolean | 0 | 1;
  tier?: MaterialTier | null;
  desired_retention?: number;
  id: number;
  course: string;
  concept_id: number | null;
  question_id: number | null;
  card_type: 'reasoning' | 'transfer' | 'question' | 'check' | 'vision' | string;
  front: string;
  back: string;
  source_ref: string;
  fsrs_state_json: string;
  due_at: string;
  stability: number | null;
  difficulty: number | null;
  reps: number;
  lapses: number;
  created_at: string;
  session_id: number | null;
  media?: MediaItem[];
  dispute_priority?: boolean;
}

export interface MistakeRadarResponse {
  by_chapter: Record<string, number>;
  by_tag: Record<string, number>;
  weak_points: Array<{
    concept_id: number | null;
    title: string | null;
    chapter: string;
    count: number;
    by_tag: Record<string, number>;
  }>;
  recent_notes: Array<{
    concept_id: number | null;
    card_id: number | null;
    review_time_ms: number;
    mistake_tag: string;
    note: string;
  }>;
}

export interface GraphNodeData {
  t0_red?: number;
  review_red?: number;
  fsrs_lapses?: number;
  evergreen?: boolean | 0 | 1;
  verified_mastery?: boolean | 0 | 1;
  study_state?: StudyState;
  knowledge_type?: KnowledgeType;
  id: number;
  chapter: string;
  title: string;
  stars: number;
  mastery_level: number;
  tutor_step: number;
  tutor_completed: boolean;
  fsrs_due_count: number;
  status: 'unstarted' | 'learning' | 'weak' | 'mastered';
}

export interface GraphResponse {
  weak_chains?: WeakChain[];
  nodes: GraphNodeData[];
  edges: Array<{ source: number; target: number }>;
  mermaid: string;
  markmap_md: string;
}

export interface LittleSourceRef {
  page_id: number;
  cite: string;
  quote: string;
}

export type LittleSource = 'page' | 'tutor' | 'mock' | 'text';

export interface LittleTurn {
  evidence_hops?: EvidenceHop[];
  id: number;
  message: string;
  answer: string;
  sources: LittleSourceRef[];
  provider: string;
  warning: string;
  created_at: string;
  lens_id?: string;
  sections?: LensSection[];
  trace?: TraceEvent[];
  topic?: string;
  concept_id?: number | null;
  question_id?: number | null;
  compare_target?: string;
}

export interface LittleThread extends ModelOutcome {
  evidence_hops?: EvidenceHop[];
  thread_id: number;
  course: string;
  source: LittleSource;
  source_id: number | null;
  selection: string;
  turns: LittleTurn[];
  lens_id?: string;
  provider?: string;
  warning?: string;
  sources?: LittleSourceRef[];
  trace?: TraceEvent[];
  error?: string;
}

export interface VisionSolution extends ModelOutcome {
  diagnosis?: string;
  solution_id?: number;
  provider: string;
  warning: string;
  code?: 'vision_unavailable' | 'image_unavailable' | 'invalid_vision_result' | string;
  media?: MediaItem;
  question?: string;
  intuition?: string;
  formula?: string;
  steps?: string[];
  pitfalls?: string[];
  sources?: Array<{ page_id: number; cite: string }>;
  trace?: TraceEvent[];
  card_id?: number | null;
  mistake_tag?: MistakeTag | null;
  error?: string;
}

export interface PageRecognizeResult extends ModelOutcome {
  id?: number;
  provider: string;
  warning: string;
  code?: 'vision_unavailable' | 'image_unavailable' | 'invalid_vision_result' | string;
  text?: string;
  ocr?: number;
  error?: string;
}

export type MemoryLayer = 'L1' | 'L2' | 'L3';

export interface MemoryItem {
  id: number;
  layer: MemoryLayer;
  course: string | null;
  kind: string;
  concept_id: number | null;
  text: string;
  count: number;
  mastered: boolean;
  revision: number;
  source_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryListResponse {
  items: MemoryItem[];
  next_before_id: number | null;
}

export interface MemoryHistoryResponse {
  items: MemoryItem[];
  next_before_revision: number | null;
}

export type QuestionKind = 'choice' | 'calculation' | 'short';

export interface BlueprintGroup {
  type: QuestionKind;
  count: number;
  points: number;
}

export interface SprintPackComparison {
  label: string;
  evidence: string;
  page_id: number | null;
  cite: string;
}

export interface SprintPackItem {
  item_id: number;
  concept_id: number | null;
  card_id: number | null;
  lost_points: number;
  mistake_tag: string;
  missed: string[];
  comparison: SprintPackComparison[];
  retry: string;
}

export interface MockRubricItem {
  reference?: string;
  mark?: string;
  weight?: number;
  evidence?: string;
  hit: boolean;
  feedback: string;
  points: number;
  earned_points: number;
}

export interface CrossGradeSide {
  earned_points: number;
  rubric: MockRubricItem[];
}

export interface CrossGradeInfo {
  primary: CrossGradeSide;
  auxiliary: CrossGradeSide;
  gap_ratio: number;
  disputed: boolean;
  selected: 'primary' | 'auxiliary';
  adjudicated?: boolean;
  warning?: string;
}

export interface MockExamItem {
  passed?: boolean;
  position: number;
  question_id: number;
  concept_id: number | null;
  chapter: string;
  points: number;
  stem: string;
  options: string;
  student_answer: string;
  mistake_tag: string;
  item_id: number;
  label: string;
  flagged: boolean;
  guessed: boolean;
  type?: QuestionKind;
  media?: MediaItem[];
  media_id?: number | null;
  transcript?: string;
  answer?: string;
  analysis?: string;
  cite?: string;
  page_id?: number;
  earned_points?: number;
  rubric?: MockRubricItem[];
  cross_grade?: CrossGradeInfo | null;
  dispute_saved?: boolean;
  dispute_card_id?: number | null;
}

export interface MockExamReport {
  score: number;
  total_points: number;
  chapters: Record<string, { score: number; total_points: number; rate: number }>;
  mistake_counts: Record<string, number>;
  review_count: number;
  model_items: number;
  dispute_count?: number;
  cross_graded_items?: number;
  sprint_pack?: SprintPackItem[];
}

export interface MockExam {
  course: string;
  title: string;
  mode?: 'open' | 'closed';
  dual_grade?: boolean;
  duration_min: number;
  total_points: number;
  status: 'active' | 'submitted';
  started_at: string;
  submitted_at: string | null;
  score: number | null;
  revision: number;
  exam_id: number;
  report: MockExamReport | null;
  items: MockExamItem[];
  blueprint?: BlueprintGroup[] | null;
  deadline: string;
  remaining_seconds: number;
  warning?: string;
  error?: string;
}

export interface DisputeItem {
  item_id: number;
  exam_id: number;
  title: string;
  submitted_at: string | null;
  question_id: number;
  concept_id: number | null;
  chapter: string;
  points: number;
  earned_points: number;
  card_id: number | null;
  media_id: number | null;
  student_answer: string;
  transcript?: string;
  stem: string;
  options: string;
  cross_grade: CrossGradeInfo;
}

export interface MockDisputesResponse {
  items: DisputeItem[];
  next_before_item_id: number | null;
}

export interface CheatsheetFormula {
  concept_id: number;
  chapter: string;
  title: string;
  page_id: number;
  cite: string;
  anchor: string;
  formula: string;
  media: MediaItem[];
}

export interface CheatsheetConfusion {
  left: CheatsheetFormula;
  right: CheatsheetFormula;
  shared: string[];
}

export interface CheatsheetPitfall {
  stem: string;
  tag: string;
  frequency: number;
  cite: string;
  media: MediaItem[];
  question_id: number | null;
  tip: string;
  correction: string;
  attempt_id?: number;
  card_id?: number;
}

export interface CheatsheetItem {
  topic: string;
  chapter: string;
  priority?: number;
  triggers?: string[];
  location?: string;
  quote?: string;
  page_id: number;
  cite: string;
  source?: {
    file_id?: number | null;
    page_id: number;
    source_revision?: string;
    span?: { start: number; end: number } | null;
    verified?: boolean;
  };
  concept?: string;
  rule?: string;
  formula?: string;
  contrast?: string;
  essay?: string;
}

export interface CheatsheetPreviewResponse {
  provider: string;
  model: string;
  destination: string;
  preview_token: string;
  source_revision: string;
  regenerate: boolean;
  available: boolean;
  cache_hit: boolean;
  basis: 'explicit' | 'inferred';
  page_count: number;
  material?: {
    language?: string;
    basis?: 'explicit' | 'inferred';
    exam_points?: string[];
  };
}

export interface CheatsheetResponse extends PracticeState {
  print_layout?: { paper: string; columns: number; margin_mm: number };
  formulas?: CheatsheetFormula[];
  confusion_matrix?: CheatsheetConfusion[];
  pitfalls?: CheatsheetPitfall[];
  items?: CheatsheetItem[];
  provider?: string;
  cache_hit?: boolean;
  warning?: string;
  preview_required?: boolean;
  source_revision?: string;
  basis?: 'explicit' | 'inferred' | 'local';
}

export interface SnapshotRestoreResult {
  ok: boolean;
  undo_snapshot_id?: string;
  course: string | null;
  media: number;
  remapped: boolean;
}

export interface ModelJobResult extends ModelOutcome {
  cache_hit?: boolean;
  scan_recognition?: ScanRecognition;
  evidence_hops?: EvidenceHop[];
  provider?: string;
  text?: string;
  prompt?: string;
  warning?: string;
  trace?: TraceEvent[];
  error?: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface JobProgress {
  stage: 'scan' | 'split' | 'pair' | 'map' | 'reduce' | 'publish' | string;
  current: number;
  total: number;
  file: string;
  name?: string;
  retry_seconds?: number;
  remaining_seconds?: number;
}

export interface ActiveJobState {
  stage?: string;
  evidence_hops?: EvidenceHop[];
  hasBridge?: boolean;
  jobId: string;
  operationId?: string;
  lensId?: string;
  task: string;
  course?: string;
  label: string;
  phase: JobStatus['state'] | 'starting' | 'pause_requested' | 'streaming' | 'done' | 'error' | 'cancelled';
  isIndexJob: boolean;
  startedAt: number;
  deltaText: string;
  progress: JobProgress | null;
  error?: string;
}

export type MaterialTier = 'T0' | 'T1' | 'T2';
export interface TierPrediction {
  path: string;
  tier: MaterialTier;
  source: 'rule' | 'ai' | 'manual';
  confidence: number;
  reason: string;
}
export interface FileTier extends TierPrediction {
  file_id: number;
  course: string;
  manual_override: 0 | 1;
}
interface PreviewCounts {
  documents: number;
  skipped_noise: number;
  oversize: number;
}
export type MaterialLayer = 'lecture' | 'bank' | 'reference' | 'ignore';
export interface MaterialPreview extends PreviewCounts {
  layers: Record<MaterialLayer, number>;
  files: Array<{ path: string; layer: MaterialLayer }>;
}
export interface IngestPreview extends PreviewCounts {
  courses: Array<PreviewCounts & {
    layers?: MaterialPreview['layers'];
    course: string;
    selected: boolean;
    files: TierPrediction[];
    roles: Array<{
      name: string;
      role: 'lecture' | 'question_bank' | 'review' | 'lab' | 'other';
      documents: number;
    }>;
  }>;
}

export interface T0Recommendation {
  qid: number;
  red_card: 0 | 1;
  closed_book_passes: number;
  spaced_passes: number;
  consecutive_clean: number;
  last_pass_at: string | null;
  retest_at: string | null;
  retest_local?: string | null;
  timezone?: string;
  variant_qid: number | null;
  // Summary endpoints omit the problem text. Full progress can return null.
  variant?: { stem: string; options: string; change?: ProblemFirstVariant['change'] } | null;
}
export interface T0Mastery {
  timezone?: string;
  course: string;
  total: number;
  mastered: number;
  green: number;
  red_card: number;
  remaining: number;
  pass_rate: number;
  cram_24h_mode: boolean;
  recommendations: T0Recommendation[];
}
export interface AttemptFlags {
  confidence?: number;
  duration_ms?: number;
  timezone?: string;
  closed_book?: boolean;
  used_hint?: boolean;
  peeked_answer?: boolean;
  uncertain?: boolean;
}
export type T0Attempt = AttemptFlags & { qid: number } &
  ({ correct: boolean } | { peeked_answer: true; correct?: boolean });
export interface DrillFilters {
  only_mistakes?: boolean;
  min_stars?: 1 | 2 | 3;
}
export interface StudyMode { cram_24h_mode?: boolean; timezone?: string }
export type CourseStatus = 'active' | 'archived';
export interface CourseStatusResult {
  ok: true;
  course: string;
  status: CourseStatus;
  term: string;
}
export interface CourseDeletion {
  course: string;
  undo_id: string;
  expires_at: string;
}
export interface LocalSnapshot {
  snapshot_id: string;
  day: string;
  created_at: string;
  bytes: number;
  kind: 'daily' | 'manual' | 'undo';
}
export interface BackupHealth {
  healthy: boolean;
  checking?: boolean;
  error_code: string | null;
  last_attempt_at: string | null;
  latest_daily: string | null;
  retention_days: number;
  snapshots: LocalSnapshot[];
}
export interface RetentionSummary {
  cards: number;
  reviewed: number;
  unseen: number;
  coverage: number;
  current_retention: number | null;
  projected_retention: number | null;
  projected_exam_readiness: number | null;
}
export interface ExamReadiness extends RetentionSummary {
  course: string;
  timezone: string;
  as_of: string;
  exam_date: string | null;
  projected_at: string | null;
  state: 'no_exam' | 'post_exam' | 'today' | 'scheduled';
  personalized: boolean;
  review_streak: number;
  by_tier: Partial<Record<MaterialTier | 'unclassified', RetentionSummary>>;
  metrics: {
    timed_reviews: number; mean_solve_ms: number | null;
    calibrated_reviews: number; calibration_gap: number | null; mean_absolute_gap: number | null;
  };
}
export interface SrsOptimization {
  course: string;
  status: 'insufficient_history' | 'optimized' | 'no_improvement';
  applied: boolean;
  sample_count: number;
  minimum_samples: number;
  validation_count: number;
  truncated_history: boolean;
  trained_time_ms?: number;
  baseline_loss: number | null;
  optimized_loss: number | null;
  parameters: number[];
}
export interface PriorityItem {
  question_id: number | null;
  concept_id: number | null;
  page_id: number;
  card_id: number | null;
  source: string;
  tier: MaterialTier | null;
  frequency: number;
  exam_weight: number;
  points: number;
  forgetting_risk: number;
  fsrs_retention: number | null;
  recency_factor: number;
  red_rate: number;
  red_card: boolean;
  priority: number;
  protected: boolean;
  minutes: number;
  estimated_minutes: number;
  first_step_only: boolean;
  ready_at: string | null;
}
export interface PriorityQueue {
  course: string;
  date: string;
  timezone: string;
  days: number | null;
  energy: 'normal' | 'minimum' | 'rescue';
  total: number;
  minutes: number;
  planned_minutes: number;
  remediation?: RemediationQueueResponse;
  holdout_count?: number;
  queue: PriorityItem[];
  postponed: (PriorityItem & {
    reason: 'spacing' | 'capacity' | 'exam_first';
    scheduled_for: string;
    remaining_minutes: number;
    continuation: boolean;
    outside_exam_window: boolean;
  })[];
  postponed_count: number;
  postponed_more: boolean;
  protected_pending: number;
  overloaded: boolean;
  overload_minutes: number;
  outside_exam_window_minutes: number;
}
export interface Panorama extends PriorityQueue, OutlineResponse {
  packs: Record<'minimum' | 'rescue', Pick<PriorityQueue, 'minutes' | 'planned_minutes' | 'queue'>>;
}
export type EvergreenTarget = { concept_id: number; card_id?: never } | { card_id: number; concept_id?: never };
export type EvergreenResult = EvergreenTarget & {
  ok: true; evergreen: boolean;
  scheduled: number; previous_due_at: string | null; due_at: string | null;
  exam_date: string | null; post_exam: boolean;
};
export interface LanInfo {
  enabled?: boolean;
  urls: string[];
  qr_svg: string;
  pin: string | null;
}
export interface DigestQuestion {
  qid: number;
  stem: string;
  options: string;
  answer: string;
  analysis: string;
  mistake_tag: string;
  red_card: boolean;
}
export interface NodeDigest {
  course: string;
  concept_id: number;
  title: string;
  core: string;
  note: string;
  summary: string[];
  t0_questions: DigestQuestion[];
  red_cards: DigestQuestion[];
  lenses: Array<{ lens_id: string; summary: string }>;
  conversation: {
    collapsed: true;
    rounds: number;
    messages: Array<{ role: string; content: string }>;
  };
}
export type MobileQuestion = DigestQuestion & {
  closed_book_passes?: number;
  retest_at?: string | null;
};
export type PocketTarget =
  | { kind: 't0_attempt'; qid: number }
  | { kind: 'review'; card_id: number; card_version?: string }
  | { kind: 'daily_review'; qid: number; concept_id?: never }
  | { kind: 'daily_review'; concept_id: number; qid?: never };
export interface MobileSnapshot {
  study_cards?: { card_id: number; front: string; back: string; card_version: string; target?: string; faces?: [string, string] }[];
  study_deferred?: number;
  course: string;
  scope_id?: string;
  mode?: 'open' | 'closed';
  generated_at: string;
  daily?: {
    date: string;
    timezone: string;
    postponed_count: number;
    items: (PocketTarget & {
      tier: MaterialTier | null;
      minutes: number;
      first_step_only: boolean;
      source: string;
      question?: Pick<DigestQuestion, 'qid' | 'stem' | 'options' | 'answer' | 'analysis'> & { label: string };
    })[];
  };
  t0_questions: MobileQuestion[];
  red_cards: MobileQuestion[];
  clozes: Array<({ card_id: number; qid?: never } | { qid: number; card_id?: never }) & {
    front: string; back: string; target?: string; masked_stem?: string;
  }>;
  nodes: NodeDigest[];
  cheatsheet: {
    print_layout: NonNullable<CheatsheetResponse['print_layout']>;
    formulas: CheatsheetFormula[];
    confusion_matrix: Array<{
      left: Omit<CheatsheetFormula, 'formula'>;
      right: Omit<CheatsheetFormula, 'formula'>;
      shared: string[];
    }>;
    pitfalls: CheatsheetPitfall[];
  };
}
export type MobileEventInput = { course: string; scope_id?: string; occurred_at?: string } & AttemptFlags & (
  | (Exclude<PocketTarget, { kind: 't0_attempt' }> & { mastery_level: 1 | 2 | 3 | 4; recall_score?: number })
  | { kind: 't0_attempt'; qid: number; correct: boolean }
);
export type MobileEvent = MobileEventInput & { event_id: string };
export interface SyncEventsResult { accepted: string[]; duplicates: string[] }
export type DrillOptions = DrillFilters & StudyMode & { question_id?: number };
export interface ReviewInput extends AttemptFlags {
  scope_id?: string;
  card_version?: string;
  recall_score?: number;
  card_id: number;
  mastery_level: MasteryLevel;
  mistake_tag?: MistakeTag | '';
  note?: string;
  day_start?: number;
}
export interface HomeSummary extends OverviewResponse {
  due_count: number;
  doctor: { checked: boolean; available: string[]; offline_available: boolean };
  lan_enabled?: boolean;
}
export interface LensBundle {
  version: 1;
  lenses: Array<Pick<LensMeta, 'title' | 'summary'> &
    Partial<Pick<LensMeta, 'category' | 'recommended_contexts'>> & { template: string }>;
}
export interface LensImportResult { imported: number; lenses: LensMeta[] }
export interface CourseImportResult extends SnapshotRestoreResult {
  course: string;
  imported_lenses: number;
}

export interface EvidenceHop {
  hop: 1 | 2;
  page_id: number;
  concept_id: number | null;
  tier: MaterialTier;
  authority?: 'T0_final_review';
}
export interface EvidenceSearch {
  results: Array<Pick<EvidenceHop, 'tier' | 'authority'> & {
    id: number;
    filename: string;
    num: number;
    body: string;
    partial: boolean;
  }>;
  truncated: boolean;
  evidence_hops: EvidenceHop[];
}
export interface JobStatus {
  state: 'accepted' | 'running' | 'paused' | 'cancel_requested' | 'committing';
  pause_requested?: boolean;
  paused?: boolean;
  stage?: string;
  evidence_hops?: EvidenceHop[];
  progress?: JobProgress;
}
export type JobFrame<T> = {
  cursor?: number;
  snapshot?: boolean;
  delta?: string;
} & (
  | JobStatus
  | { delta: string }
  | { state: 'done' | 'completed' | 'failed'; result: T; error?: string }
  | { state: 'cancelled'; error?: string }
);
