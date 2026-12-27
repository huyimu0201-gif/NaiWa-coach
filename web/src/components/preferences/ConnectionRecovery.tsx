import { ArrowRight, LifeBuoy } from 'lucide-react';
import type { Lang } from '@/lib/types';
import '@/styles/teacher-setup.css';

// Only the failure category and a recognised status code can be shown. Provider
// errors can contain a pasted key, a local path, or fragments of the course.
export function connectionIssue(error: unknown, lang: Lang) {
  const zh = lang === 'zh';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const status = message.match(/\b(?:HTTP\s*)?(400|401|402|403|404|408|413|429|5\d\d)\b/i)?.[1];
  function issue(kind: string, detail: string, cn: string, en: string) {
    return { kind, title: zh ? cn : en, detail: status ? `HTTP ${status} · ${detail}` : detail };
  }
  if (/quota|billing|balance|额度|余额|欠费/i.test(message) || status === '402') {
    return issue('quota', 'Quota exhausted', '这家服务的可用额度不足。', 'This service has run out of credit.');
  }
  if (/rate.limit|too many|限流|频繁/i.test(message) || status === '429') {
    return issue('busy', 'Rate limited', '请求有点多，请稍等片刻再试。', 'Too many requests. Try again in a moment.');
  }
  if (/context length|too large|内容过长/i.test(message) || status === '413') {
    return issue('length', 'Request or response too large', '这次内容太长，请分成几段再问。', 'Try a shorter question or a smaller selection.');
  }
  if (/API.?key|密钥/i.test(message) || status === '401' || status === '403') {
    return issue('key', 'Key or access denied', '服务未接受密钥，请检查密钥和使用权限。', 'Check your key and access to this service.');
  }
  if (/sign[ -]?in|log[ -]?in|unauth|authentication|登录/i.test(message)) {
    return issue('login', 'Authentication required', '需要重新登录，才能继续使用这个账号。', 'Sign in again to use this account.');
  }
  if (/timeout|timed out|超时/i.test(message) || status === '408') {
    return issue('timeout', 'Request timeout', '这次等得有点久，AI 老师还没回复。', 'The AI tutor took too long to reply.');
  }
  if (/network|failed to fetch|disconnect|网络|离线/i.test(message)) {
    return issue('network', 'Network error', '连接中断了，请检查网络后再试。', 'The connection dropped. Check your network and try again.');
  }
  if (/model|模型/i.test(message) || status === '404') {
    return issue('model', 'Model or route unavailable', '暂时用不了这个模型，请试试其他推荐。', 'This model is unavailable. Try another suggestion.');
  }
  if (/executable|CLI path|not installed|未安装/i.test(message)) {
    return issue('tool', 'Tool not found', '没有找到选中的工具，请检查它是否已安装。', 'The selected tool could not be found. Check its installation.');
  }
  return issue('unavailable', 'No usable response', 'AI 老师暂时连不上，请稍后再试或更换服务。', 'Your tutor is unavailable. Try again later or switch services.');
}

export function ConnectionRecovery({ lang, error, onRecover, actionLabel }: {
  lang: Lang;
  error: unknown;
  onRecover: () => void;
  actionLabel?: string;
}) {
  const zh = lang === 'zh';
  const issue = connectionIssue(error, lang);
  return (
    <div className="nw-recovery" data-testid="connection-recovery">
      <div className="nw-recovery-top">
        <strong role="alert"><LifeBuoy size={17} aria-hidden />{issue.title}</strong>
        <button type="button" onClick={onRecover}>
          {actionLabel || (issue.kind === 'login' ? (zh ? '重新登录' : 'Sign in again') : (zh ? '更换 AI' : 'Change AI'))}
          <ArrowRight size={14} aria-hidden />
        </button>
      </div>
      <p>{zh ? '你的资料和学习记录已保留，可继续阅读。' : 'Your files and progress are safe. You can keep reading.'}</p>
      <details>
        <summary>{zh ? '技术详情' : 'Technical details'}</summary>
        <code>{issue.detail}</code>
      </details>
    </div>
  );
}
