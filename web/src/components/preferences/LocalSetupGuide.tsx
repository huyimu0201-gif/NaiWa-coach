import { useState } from 'react';
import { ArrowUpRight, Check, Copy, Monitor, RefreshCw } from 'lucide-react';
import type { DoctorResult, Lang } from '@/lib/types';
import { detectedModels, localProviders, providerInfo, serviceName } from '@/lib/teacherSetup';
import { SectionTitle } from './Panel';
import '@/styles/teacher-setup.css';

type Guide = { url: string; commands: [string, string, string][] };
const guides: Record<string, Guide> = {
  local: {
    url: 'https://ollama.com/download/windows',
    commands: [
      ['下载对话模型', 'Download chat model', 'ollama pull qwen3:4b'],
      ['选装检索用的嵌入模型', 'Optional embedding model for search', 'ollama pull nomic-embed-text'],
    ],
  },
  codex: {
    url: 'https://github.com/openai/codex',
    commands: [
      ['安装（需要 Node.js）', 'Install (requires Node.js)', 'npm install -g @openai/codex'],
      ['登录', 'Sign in', 'codex login'],
    ],
  },
  claude: {
    url: 'https://code.claude.com/docs/en/setup',
    commands: [['安装', 'Install', 'winget install Anthropic.ClaudeCode'], ['登录', 'Sign in', 'claude auth login']],
  },
  agy: {
    url: 'https://antigravity.google/docs/getting-started/?tab=cli',
    commands: [['登录', 'Sign in', 'agy login']],
  },
  doubao: {
    url: 'https://www.doubao.com/work/docs/zh-cn/doubao-cli',
    commands: [
      ['安装（Windows x64，需 Node.js 18+）', 'Install (Windows x64, Node.js 18+)', 'npm install -g @bytedance/doubao-cli --foreground-scripts'],
      ['登录', 'Sign in', 'doubao login'],
    ],
  },
};

export function LocalSetupGuide({ lang, report, onDetect, detecting, disabled }: {
  lang: Lang;
  report: DoctorResult | null;
  onDetect: () => void;
  detecting: boolean;
  disabled?: boolean;
}) {
  const zh = lang === 'zh';
  const [copied, setCopied] = useState('');
  const [failed, setFailed] = useState('');
  async function copy(command: string) {
    setCopied('');
    setFailed('');
    try {
      await navigator.clipboard.writeText(command);
      setCopied(command);
    } catch {
      setFailed(command);
    }
  }
  return (
    <section className="nw-form-card nw-local-guide" data-testid="local-setup-guide">
      <SectionTitle icon={Monitor} action={
        <button type="button" className="nw-form-button" data-testid="local-setup-detect"
          onClick={onDetect} disabled={disabled || detecting}>
          <RefreshCw size={15} aria-hidden className={detecting ? 'animate-spin' : ''} />
          {detecting ? (zh ? '检测中…' : 'Checking…') : (zh ? '重新检测' : 'Check again')}
        </button>
      }>
        {zh ? '安装与登录' : 'Install & sign in'}
      </SectionTitle>
      <p className="nw-form-help">
        {zh ? '选择工具，按官网说明安装。在 Windows 终端中逐条运行需要的命令，再回到这里检测。复制不会执行命令。'
          : 'Choose a tool and follow its official guide. Run the commands you need in Windows Terminal, then check again. Copying never runs a command.'}
      </p>
      <p className="nw-form-help">
        {zh ? '重新检测会检查登录状态和模型列表，部分工具可能联网。不会发送课件。'
          : 'Checking accounts and models can contact the service. No course materials are sent.'}
      </p>
      <div>
        {localProviders.map(provider => {
          const info = providerInfo(report, provider);
          const guide = guides[provider];
          const name = provider === 'local' ? 'Ollama' : `${serviceName(provider, lang)} CLI`;
          const login = info?.auth_status === 'unauthenticated';
          const status = login ? (zh ? '需要登录' : 'Sign in required')
            : info?.auth_status === 'authenticated' ? (zh ? '已登录' : 'Signed in')
              : provider === 'local' && detectedModels(info).length ? (zh ? '已找到对话模型' : 'Chat model found')
                : info?.available || (info && 'installed' in info && info.installed)
                  ? (zh ? '已发现' : 'Detected') : '';
          return (
            <details key={provider} className="nw-form-stack" data-testid={`setup-guide-${provider}`}
              open={login || undefined}>
              <summary>{name}{status && <small> · {status}</small>}</summary>
              <a className="nw-official" target="_blank" rel="noopener noreferrer" href={guide.url}>
                {zh ? `查看 ${name} 官方安装说明` : `Official ${name} setup guide`}<ArrowUpRight size={14} aria-hidden />
              </a>
              {provider === 'local' && <p className="nw-form-help">
                {zh ? '请先启动 Ollama。模型下载可能需要数 GB 空间，检索模型无法单独用于对话。'
                  : 'Start Ollama first. Downloads may need several GB. Search models alone cannot answer questions.'}
              </p>}
              {guide.commands.map(([cn, en, command]) => (
                <div key={command}>
                  <small>{zh ? cn : en}</small>
                  <div className="nw-form-row nw-setup-command">
                    <code>{command}</code>
                    <button type="button" className="nw-form-button plain" disabled={disabled}
                      onClick={() => void copy(command)} aria-label={(zh ? '复制 ' : 'Copy ') + command}>
                      {copied === command ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
                      <span role="status">{copied === command ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}</span>
                    </button>
                  </div>
                  {failed === command && <p role="alert" className="nw-form-help">
                    {zh ? '无法访问剪贴板，请选中命令手动复制。' : 'Clipboard unavailable. Select the command to copy it manually.'}
                  </p>}
                </div>
              ))}
            </details>
          );
        })}
      </div>
    </section>
  );
}
