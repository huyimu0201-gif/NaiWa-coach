import { ArrowRight, LifeBuoy } from 'lucide-react';
import type { Lang } from '@/lib/types';
import '@/styles/teacher-setup.css';

// The server returns a stable code. Older local builds may still return a fixed
// message. Never display untrusted exception strings, command lines or bodies.
function failureCode(error: unknown, explicit?: string) {
  const data = error && typeof error === 'object'
    ? error as { error_code?: unknown; code?: unknown; payload?: { error_code?: unknown } } : {};
  const code = explicit || data.error_code || data.payload?.error_code || data.code;
  if (typeof code === 'string') return code;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (/^(?:CLI authentication required|not signed in)\b/i.test(message)) return 'not_signed_in';
  if (/^(?:CLI|Node) executable unavailable$/i.test(message)) return 'not_installed';
  if (/^(?:CLI |Request )?timeout$/i.test(message)) return 'timeout';
  if (/^(?:CLI )?quota exhausted$/i.test(message)) return 'quota';
  if (/^(?:CLI )?rate limited$/i.test(message)) return 'rate_limit';
  if (/^(?:CLI )?network error$|^failed to fetch$/i.test(message)) return 'transport';
  if (/^context length exceeded$/i.test(message)) return 'context_length';
  if (/^invalid (?:CLI )?response$/i.test(message)) return message.includes('CLI') ? 'cli_protocol' : 'schema_parse';
  if (/^invalid JSON$/i.test(message)) return 'schema_parse';
  if (/^model not found$/i.test(message)) return 'model_not_found';
  if (/^HTTP \d{3}$/.test(message)) {
    const status = Number(message.slice(5));
    if (status === 401 || status === 403) return 'auth';
    if (status === 402) return 'quota';
    if (status === 408 || status === 504) return 'timeout';
    if (status === 413) return 'context_length';
    if (status === 429) return 'rate_limit';
    return 'transport';
  }
  return message;
}

export function connectionIssue(error: unknown, lang: Lang, errorCode?: string) {
  const zh = lang === 'zh';
  const code = failureCode(error, errorCode);
  const status = typeof error === 'string' && !errorCode ? error.match(/^HTTP (\d{3})$/)?.[1] : undefined;
  function issue(kind: string, detail: string, cn: string, en: string) {
    return { kind, title: zh ? cn : en, detail: status ? `HTTP ${status} · ${detail}` : detail };
  }
  if (code === 'not_installed') {
    return issue('tool', 'Tool not found', '没有找到选中的工具，请检查它是否已安装。', 'The selected tool could not be found. Check its installation.');
  }
  if (code === 'invalid') {
    return issue('invalid', 'Invalid settings', '请检查服务地址、模型和连接设置。', 'Check the endpoint, model and connection settings.');
  }
  if (code === 'offline') {
    return issue('offline', 'Disabled route', '这个任务已关闭模型。', 'Models are disabled for this task.');
  }
  if (code === 'model_not_found') {
    return issue('model', 'Model not found', '未找到所选模型，请刷新模型列表后选择。', 'Model not found. Refresh the list and choose another model.');
  }
  if (code === 'API key missing') {
    return issue('key', 'API key missing', '请先填写这家服务的密钥。', 'Enter an API key for this service first.');
  }
  if (code === 'quota') {
    return issue('quota', 'Quota exhausted', '这家服务的可用额度不足。', 'This service has run out of credit.');
  }
  if (code === 'rate_limited' || code === 'rate_limit') {
    return issue('busy', 'Rate limited', '请求有点多，请稍等片刻再试。', 'Too many requests. Try again in a moment.');
  }
  if (code === 'context_length') {
    return issue('length', 'Request or response too large', '这次内容太长，请分成几段再问。', 'Try a shorter question or a smaller selection.');
  }
  if (code === 'auth') {
    return issue('key', 'Key or access denied', '服务未接受密钥，请检查密钥和使用权限。', 'Check your key and access to this service.');
  }
  if (code === 'not_signed_in') {
    return issue('login', 'Authentication required', '需要重新登录，才能继续使用这个账号。', 'Sign in again to use this account.');
  }
  if (code === 'timeout') {
    return issue('timeout', 'Request timeout', '这次等得有点久，AI 老师还没回复。', 'The AI tutor took too long to reply.');
  }
  if (code === 'queue_timeout') {
    return issue('busy', 'Queue timeout', '排队已超时，本次未启动模型，请稍后重试。', 'The queue expired before the model started. Retry later.');
  }
  if (code === 'network' || code === 'transport') {
    return issue('network', 'Network error', '连接中断了，请检查网络后再试。', 'The connection dropped. Check your network and try again.');
  }
  if (code === 'schema_parse' || code === 'invalid_vision_result') {
    return issue('schema', 'Response format or citation check failed', '回复格式或引用未通过校验。请核对原始回复，或重试这一步。', 'The reply format or citations could not be verified. Review the original reply or retry this step.');
  }
  if (code === 'cli_protocol') {
    return issue('protocol', 'Unexpected CLI response', '命令行工具的回复格式无法识别，请检查工具版本和输出设置。', 'Check the CLI version and its output settings.');
  }
  if (code === 'unexpected_reply') {
    return issue('protocol', 'Unexpected test reply', '服务已响应，但回复没有通过测试。请核对模型与输出设置。', 'The service replied but did not pass the test. Check the model and output settings.');
  }
  if (code === 'vision_unsupported' || code === 'vision_unavailable') {
    return issue('vision', 'Image input unavailable', '当前连接没有可用的图片输入，请检查识图设置或选择支持图片的连接。', 'Check vision settings or select a connection that accepts images.');
  }
  if (code === 'cancelled') {
    return issue('cancelled', 'Cancelled', '已停止本次请求。', 'Request stopped.');
  }
  return issue('unavailable', 'No usable response', 'AI 老师暂时连不上，请稍后再试或更换服务。', 'Your tutor is unavailable. Try again later or switch services.');
}

export function ConnectionRecovery({ lang, error, errorCode, onRecover, actionLabel }: {
  lang: Lang;
  error: unknown;
  errorCode?: string;
  onRecover: () => void;
  actionLabel?: string;
}) {
  const zh = lang === 'zh';
  const issue = connectionIssue(error, lang, errorCode);
  return (
    <div className="nw-recovery" data-testid="connection-recovery">
      <div className="nw-recovery-top">
        <strong role="alert"><LifeBuoy size={17} aria-hidden />{issue.title}</strong>
        <button type="button" onClick={onRecover}>
          {actionLabel || (issue.kind === 'schema' ? (zh ? '查看设置' : 'Settings') : issue.kind === 'login' ? (zh ? '重新登录' : 'Sign in again') : (zh ? '更换 AI' : 'Change AI'))}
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
