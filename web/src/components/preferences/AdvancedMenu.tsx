import {
  ArrowLeft, Cable, ChevronRight, Layers3, MonitorDown, Search, SlidersHorizontal, Workflow,
} from 'lucide-react';
import type { Lang, SettingsConfig } from '@/lib/types';
import { overrideRoles, roleIsCustom } from './modelPrivacy';

const topics = [
  ['roles', SlidersHorizontal, '任务与角色覆盖', 'Task overrides', '分配不同的老师，设置单次请求预算', 'Choose a teacher per task and set limits'],
  ['search', Search, '检索与索引', 'Search & indexing', '本地词表、语义检索与嵌入模型', 'Local synonyms and semantic search'],
  ['models', Layers3, '全局模型', 'Global models', '主模型、轻量模型与思考强度', 'Core, light and reasoning effort'],
  ['local', MonitorDown, '安装与登录', 'Install & sign in', '本机工具的安装说明与重新检测', 'Install local tools and check sign-in'],
  ['connections', Cable, '连接管理', 'Connections', '自定义地址、密钥、程序路径与连接测试', 'Addresses, keys, paths and diagnostics'],
  ['automation', Workflow, '开发者与自动化', 'Developer tools', '接入 AI 助手、MCP 配置与测试', 'Connect an assistant and test MCP'],
] as const;

export type ExpertPage = typeof topics[number][0] | 'menu';

export function AdvancedMenu({ page, settings, lang, onPage }: {
  page: ExpertPage; settings: SettingsConfig; lang: Lang; onPage: (value: ExpertPage) => void;
}) {
  const zh = lang === 'zh';
  const count = overrideRoles.filter(role => roleIsCustom(settings, role)).length;
  if (page !== 'menu') {
    return <button type="button" className="nw-form-button plain" data-testid="advanced-back" onClick={() => onPage('menu')}>
      <ArrowLeft size={16} />{zh ? '返回高级设置' : 'Back to advanced settings'}
    </button>;
  }
  return <section className="nw-form-card nw-advanced-menu">
    {topics.map(([id, Icon, title, en, desc, sub]) => (
      <button type="button" key={id} data-testid={'advanced-' + id} onClick={() => onPage(id)}>
        <Icon size={18} aria-hidden />
        <span><strong>{zh ? title : en}</strong>
          <small>{zh ? desc : sub}</small>
        </span>
        {id === 'roles' && count > 0 && <b>{count}{zh ? ' 项已单独设置' : ' overrides'}</b>}
        <ChevronRight aria-hidden size={17} />
      </button>
    ))}
  </section>;
}
