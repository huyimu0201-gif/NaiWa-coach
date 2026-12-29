import { useEffect, useState } from 'react';
import { Check, Loader2, PlugZap, Sparkles } from 'lucide-react';
import { apiPost } from '@/lib/api';
import type { Lang } from '@/lib/types';
import { CopyButton } from '@/components/ui/CopyButton';
import { SectionTitle } from './Panel';

type Installation = { command: string; args: string[]; tools: number; custom_data_dir: boolean };
type CheckResult = { ok: boolean; tools: number; courses: number; error?: string };

// Keep individual arguments separate in configuration. Quote only for the PowerShell examples.
function quote(value: string) {
  return /^[a-zA-Z0-9_.:/\\-]+$/.test(value) ? value : "'" + value.replaceAll("'", "''") + "'";
}

export function setupInstructions({ command, args }: Installation, lang: Lang) {
  const launch = [command, ...args].map(quote).join(' ');
  const config = JSON.stringify({ mcpServers: { 'naiwa-coach': { command, args } } }, null, 2);
  const prompt = lang === 'zh' ? [
    '请为你当前使用的 AI 客户端配置 NaiWa Coach 本地 MCP 服务，名称为 naiwa-coach，使用 stdio。',
    '可执行文件为 ' + command,
    '按顺序传入这些参数 ' + JSON.stringify(args),
    '请用客户端支持的配置方式，仅新增或更新这一项，保留其他配置。不要安装软件或上传文件。',
    '连接后只调用一次 list_courses 测试，只告诉我是否成功和课程数量，不要输出课程名或读取课程内容。若需重启或授权，请告诉我下一步。',
  ] : [
    'Set up a local stdio MCP server called naiwa-coach in your current AI client.',
    'Executable: ' + command, 'Arguments in order: ' + JSON.stringify(args),
    'Add or update only this entry using the client’s supported configuration. Keep all other settings, do not install software or upload files.',
    'Call list_courses once to verify. Report only success and the count, without printing names or reading course content. Tell me if a restart or consent is needed.',
  ];
  return {
    prompt: prompt.join('\n'),
    examples: [
      ['Codex CLI', 'codex mcp add naiwa-coach -- ' + launch],
      ['Claude Code', 'claude mcp add naiwa-coach -- ' + launch],
      ['stdio', (launch.startsWith("'") ? '& ' : '') + launch],
      ['JSON', config],
    ],
  };
}

export function AutomationSetup({ lang }: { lang: Lang }) {
  const zh = lang === 'zh';
  const [mode, setMode] = useState<'assistant' | 'developer'>('assistant');
  const [info, setInfo] = useState<Installation | null>(null);
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<CheckResult | null>(null);
  useEffect(() => {
    let current = true;
    setFailed(false);
    void apiPost<Installation>('mcp_info').then(res => { if (current) setInfo(res); })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [retry]);
  async function test() {
    setTesting(true);
    setResult(null);
    try { setResult(await apiPost<CheckResult>('mcp_test')); }
    catch { setResult({ ok: false, courses: 0, tools: 0 }); }
    finally { setTesting(false); }
  }
  const steps = info && setupInstructions(info, lang);
  const easy = mode === 'assistant';
  const copySuccess = zh ? '已复制，请粘贴到你信任的助手中' : 'Copied. Paste into a trusted client.';
  return <>
    <section className="nw-form-card">
      <SectionTitle icon={PlugZap}>{zh ? '开发者与自动化 · MCP' : 'Automation · MCP'}</SectionTitle>
      <div className="nw-segment nw-mcp-mode" role="tablist" aria-label={zh ? '接入方式' : 'Setup method'}>
        {(['assistant', 'developer'] as const).map(id => <button key={id} type="button" role="tab"
          id={'mcp-' + id} aria-selected={id === mode} aria-pressed={id === mode} aria-controls="mcp-instructions"
          data-testid={'mcp-' + id} onClick={() => setMode(id)}>
          {id === 'assistant' ? (zh ? '小白一键接入（推荐）' : 'Ask your assistant') : (zh ? '开发者模式' : 'Developer mode')}
        </button>)}
      </div>
      <div className="nw-form-stack" role="tabpanel" id="mcp-instructions" aria-labelledby={'mcp-' + mode}>
        <p className="nw-form-help">{zh ? '指令含本机路径，复制不会自动发送。接入后，助手可能读取课程资料，请只交给你信任的客户端。'
          : 'The instructions include local paths. Nothing is sent when you copy. Connect only clients you trust with course access.'}</p>
        {!steps ? failed ? <button type="button" className="nw-form-button" onClick={() => setRetry(v => v + 1)}>
          {zh ? '重新获取程序位置' : 'Find installation again'}</button> : <p>{zh ? '正在获取程序位置…' : 'Finding installation…'}</p>
        : easy ? <>
          <pre className="nw-mcp-text" data-testid="mcp-prompt">{steps.prompt}</pre>
          <CopyButton
            text={steps.prompt}
            lang={lang}
            icon={<Sparkles size={16} aria-hidden />}
            iconSize={16}
            label={zh ? '一键复制，发给你的 AI 助手' : 'Copy for your AI assistant'}
            copiedLabel={zh ? '已复制，去粘贴给 AI 助手' : 'Copied for your assistant'}
            successMessage={copySuccess}
            testId="mcp-copy-prompt"
            className="nw-form-button primary nw-mcp-copy"
          />
          <p className="nw-form-help">Codex · Claude · Antigravity · Cursor</p>
        </> : <>
          <p className="nw-form-help">{zh ? '在 PowerShell 中任选对应命令，或合并配置文件。' : 'Choose a PowerShell command or merge the configuration.'}</p>
          {steps.examples.map(([label, value]) => <div key={label}>
            <SectionTitle action={
              <CopyButton
                text={value}
                lang={lang}
                iconSize={14}
                successMessage={copySuccess}
                className="nw-form-button plain"
              />
            }>{label}</SectionTitle>
            <pre className="nw-mcp-text">{value}</pre>
          </div>)}
        </>}
      </div>
    </section>
    <section className="nw-form-card">
      <SectionTitle action={<button type="button" className="nw-form-button" disabled={testing || !info}
        data-testid="mcp-test" onClick={test}>
        {testing ? <Loader2 size={16} className="animate-spin" /> : result?.ok && <Check size={16} />}
        {zh ? '测试连接' : 'Test connection'}
      </button>}>{zh ? '本机连接测试' : 'Local connection check'}</SectionTitle>
      <p className="nw-form-help" role="status">{result ? result.ok
        ? (zh ? 'list_courses 调用成功，发现 ' + result.courses + ' 门课程、' + result.tools + ' 个工具。'
          : 'list_courses succeeded · ' + result.courses + ' courses · ' + result.tools + ' tools.')
        : (zh ? '没有完成检测，请稍候重试。本机资料未改动。' : 'Could not finish the check. Try again. No files changed.')
        : (zh ? '只在本机启动服务并调用 list_courses，不代表外部助手已完成接入。'
          : 'Runs list_courses locally. This does not test your external client.')}</p>
    </section>
  </>;
}
