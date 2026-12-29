import type { MainView } from './types';

export type ManualTarget = MainView | 'settings' | 'importer' | 'lanPairing' | 'studio' | 'memory' | 'cheatsheet' | 'focus' | 'brief';
export interface ManualSection {
  id: string;
  title: string;
  summary: string;
  keywords: string[];
  route_target: ManualTarget;
  items: { title: string; body: string }[];
}

function tip(id: string, title: string, summary: string, route_target: ManualTarget, keywords = ''): ManualSection {
  return { id, title, summary, route_target, keywords: keywords.split(' '), items: [] };
}

const essentials = [
  tip('start', '今天', '设置考试日期和今天能用的时间，先复习到期内容，再开始一节新课。', 'dashboard', '计划'),
  tip('class', '问老师', '选一个考点，阅读讲义并完成随堂抽查。点击引用可核对原页。', 'tutor', 'AI 讲解'),
  tip('map', '知识图谱', '选择考点，沿先修关系查找需要补习的内容。', 'graph', '思维导图'),
  tip('library', '课程', '在这里切换课程、核对资料，并管理课程备份。', 'library', '快照'),
  tip('preferences', '设置', '在 AI 老师中查看实际生效的服务、测试连接。备份前先核对本机数据位置。', 'settings', '模型 路由'),
];

const shortcuts = tip('keys', '常用快捷键', '按 F1 打开使用手册，按 Esc 关闭当前弹层。Ctrl+K 打开搜索与命令。Alt+1 前往今天，Alt+2 前往问老师，Alt+3 前往复习，Alt+4 前往课程。', 'dashboard');
const tools = [
  tip('import', '导入课程资料', '选择追加到当前课程或新建课程，再选择资料。导入后到课程页核对章节和原页。', 'importer', '文件 课件'),
  tip('review', '到期复习与挖空回忆', '先尝试独立回忆，再翻面自评。按空格翻面，按 0 到 5 评分。找不到卡片时，检查是否只看错题。', 'practice', '闪卡 筛选'),
  tip('vision', '识图解题', '上传题目图片，核对识别出的题干与条件后再解题。', 'vision', '截图'),
  tip('exam', '模拟考场', '选好范围和时长，开始计时后独立作答，交卷核分。', 'mock', '模考'),
  tip('sheet', '速查表', '选择开卷或闭卷，按章节查找重点与错题。', 'cheatsheet', 'A4'),
  tip('memory', '学情记忆', '查看本课反复出错的原因和待补弱点。', 'memory', '错因'),
  tip('lens', '认知透镜', '选一种讲解方式，用不同角度理解当前考点。', 'studio'),
  tip('phone', '手机配对', '先检查电脑是否允许局域网访问。手机与电脑连上同一可信网络后，按配对页提示操作。', 'lanPairing', '口袋版 扫码'),
  tip('brief', '音频简报', '选择当前课程或今日到期，用系统语音朗读。', 'brief', '通勤速听'),
  tip('focus', '专注计时与环境声', '选择专注时长，按需开启环境声并调节音量。', 'focus', '计时器'),
];

export const fallbackManual = [...essentials, shortcuts, ...tools];
const englishTools = [
  tip('import', 'Import materials', 'Create a course or add files to an existing one. Check the outline after import.', 'importer'),
  tip('review', 'Due review and cloze', 'Recall, reveal with Space, then rate from 0 to 5.', 'practice', 'FSRS'),
  tip('vision', 'Vision solver', 'Upload a problem and check the text and conditions before solving.', 'vision'),
  tip('exam', 'Mock exam', 'Select a scope and time limit. Submit to see the results.', 'mock'),
  tip('sheet', 'Study sheet', 'Choose open or closed book and review key topics by chapter.', 'cheatsheet', 'A4'),
  tip('memory', 'Coach memory', 'Check repeated mistakes and weak topics by course.', 'memory'),
  tip('lens', 'Lenses', 'Choose another way to explain the current topic.', 'studio'),
  tip('phone', 'Pair a phone', 'Enable LAN mode on the computer first. Use a trusted network to pair.', 'lanPairing', 'pocket'),
  tip('brief', 'Audio brief', 'Listen to the current course or due reviews with a system voice.', 'brief'),
  tip('focus', 'Focus timer and sounds', 'Choose a duration, optional background sounds and volume.', 'focus'),
];
export const englishManual = [
  tip('start', 'Today', 'Set an exam date and a time budget. Start with due reviews.', 'dashboard'),
  tip('class', 'Ask the teacher', 'Ask a question, request a hint or try a problem in one thread. Open a citation to check the source.', 'tutor'),
  tip('map', 'Knowledge map', 'Follow prerequisite links or export a Mermaid diagram as PNG.', 'graph'),
  tip('library', 'Courses', 'Switch courses, check source material and manage backups.', 'library'),
  tip('preferences', 'Settings', 'Check the active AI route and library path.', 'settings', 'model MCP'),
  tip('keys', 'Keyboard shortcuts', 'F1 opens help. Esc closes the top layer. Ctrl+K or Ctrl+/ opens search. Alt+1 Today, Alt+2 Ask the teacher, Alt+3 Review, Alt+4 Courses. Use [ and ] in exams.', 'dashboard'),
  ...englishTools,
];
const targets = new Set(fallbackManual.map(s => s.route_target));

function validSection(value: unknown): value is ManualSection {
  if (!value || typeof value !== 'object') return false;
  const s = value as ManualSection;
  return [s.id, s.title, s.summary].every(t => typeof t === 'string' && t.trim())
    && targets.has(s.route_target) && Array.isArray(s.keywords) && s.keywords.every(k => typeof k === 'string')
    && Array.isArray(s.items) && s.items.every(i => typeof i?.title === 'string' && typeof i.body === 'string');
}

export function readManual(data: unknown, lang = 'zh'): ManualSection[] {
  if (lang === 'en' && (data as { language?: string })?.language !== 'en') return englishManual;
  const sections = (data as { sections?: unknown })?.sections;
  if (!Array.isArray(sections) || !sections.length || !sections.every(validSection)
    || new Set(sections.map(s => s.id)).size !== sections.length) return lang === 'en' ? englishManual : fallbackManual;
  const indexed = lang === 'en' ? sections : sections.map(s => s.id === 'shortcuts-and-help'
    ? { ...s, items: [{ title: '使用手册', body: '按 F1 打开，按 Esc 关闭。' }, ...s.items] } : s);
  // The server groups several utilities under Courses. Give each a direct entry too.
  return [...indexed, ...(lang === 'en' ? englishTools : tools).filter(t => !sections.some(s => s.id === t.id || s.route_target === t.route_target))];
}

export function searchManual(sections: ManualSection[], query: string) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = sections.filter(s => {
    const text = [s.title, s.summary, ...s.keywords, ...s.items.flatMap(i => [i.title, i.body])].join(' ').toLowerCase();
    return terms.every(term => text.includes(term));
  });
  // Prefer a direct destination over a passing mention in a longer chapter.
  const inTitle = (s: ManualSection) => terms.every(term => s.title.toLowerCase().includes(term));
  return matches.sort((a, b) => Number(inTitle(b)) - Number(inTitle(a)));
}
