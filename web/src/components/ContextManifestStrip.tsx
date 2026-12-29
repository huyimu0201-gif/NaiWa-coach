import { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Cpu,
  FileText,
  History,
  Image as ImageIcon,
  ShieldCheck,
  Sparkles,
  WifiOff,
} from 'lucide-react';
import type { ContextManifest, SourceLocator, SourceReference } from '@/lib/api';
import { formatReadableSourceLabel, toSourceLocator } from '@/lib/tutorStudio';
import type { Lang } from '@/lib/types';
import { cn } from '@/lib/utils';

const MEMORY_GROUP_LABELS: Record<string, { zh: string; en: string }> = {
  weaknesses: { zh: '本课薄弱点', en: 'Weaknesses' },
  preferences: { zh: '跨课讲解偏好', en: 'Shared preferences' },
  notes: { zh: '本节笔记', en: 'Topic notes' },
  L1: { zh: '本节记录', en: 'Topic record' },
  L2: { zh: '本课错因', en: 'Course mistakes' },
  L3: { zh: '跨课偏好', en: 'Shared preferences' },
};

function memoryGroupLabel(group: string, lang: Lang): string {
  const meta = MEMORY_GROUP_LABELS[group];
  if (meta) return meta[lang];
  return group;
}

export interface ContextManifestStripProps {
  manifest: ContextManifest | null | undefined;
  lang?: Lang;
  onInspectSource?: (ref: SourceLocator) => void;
  className?: string;
}

/**
 * Truthful, expandable "本轮参考了什么" strip rendered beside teacher turns (#88, Phase 2A §9).
 * Always reads `turn.meta?.context_manifest ?? turn.context_manifest`, displaying "未记录" when absent.
 */
export function ContextManifestStrip({
  manifest,
  lang = 'zh',
  onInspectSource,
  className,
}: ContextManifestStripProps) {
  const [expanded, setExpanded] = useState(false);
  const zh = lang === 'zh';

  if (!manifest) {
    return (
      <div
        className={cn('nw-manifest-strip', className)}
        data-sent="false"
        data-testid="context-manifest-strip"
      >
        <div className="nw-manifest-summary">
          <History className="size-3.5 shrink-0 opacity-70" aria-hidden />
          <span>{zh ? '本轮参考：未记录' : 'Context used: Not recorded'}</span>
        </div>
      </div>
    );
  }

  const requests = Array.isArray(manifest.requests) ? manifest.requests : [];
  const totalSources = requests.reduce((sum, req) => sum + (req.sources?.length ?? 0), 0);
  const totalImages = requests.reduce((sum, req) => sum + (req.images ?? 0), 0);
  const totalHistory = requests.reduce((sum, req) => sum + (req.history_count ?? 0), 0);
  const totalMistakes = requests.reduce((sum, req) => sum + (req.mistake_count ?? 0), 0);
  const primaryReq = requests[0];

  const summaryBits: string[] = [];
  if (!manifest.sent) {
    summaryBits.push(zh ? '本机生成 · 未外发' : 'Local · not sent');
  } else if (primaryReq) {
    summaryBits.push(primaryReq.model || primaryReq.provider);
  }
  if (totalSources > 0) summaryBits.push(zh ? `${totalSources} 处课件原页` : `${totalSources} source(s)`);
  if (totalImages > 0) summaryBits.push(zh ? `${totalImages} 张图片` : `${totalImages} image(s)`);
  if (totalHistory > 0) summaryBits.push(zh ? `${totalHistory} 条上文` : `${totalHistory} prior turns`);
  if (totalMistakes > 0) summaryBits.push(zh ? `${totalMistakes} 条错因` : `${totalMistakes} mistake(s)`);
  if (manifest.shared_preferences) summaryBits.push(zh ? '含跨课偏好' : 'shared prefs');

  return (
    <div
      className={cn('nw-manifest-strip', className)}
      data-sent={manifest.sent ? 'true' : 'false'}
      data-testid="context-manifest-strip"
    >
      <button
        type="button"
        className="nw-manifest-summary"
        aria-expanded={expanded}
        data-testid="context-manifest-toggle"
        onClick={() => setExpanded((v) => !v)}
      >
        {manifest.sent ? (
          <Sparkles className="size-3.5 shrink-0 text-[var(--accent)]" aria-hidden />
        ) : (
          <WifiOff className="size-3.5 shrink-0 text-[var(--mute)]" aria-hidden />
        )}
        <span>{zh ? '本轮参考了什么' : 'What this turn used'}</span>
        {summaryBits.length > 0 && (
          <span className="opacity-80">· {summaryBits.join(' · ')}</span>
        )}
        {expanded ? (
          <ChevronDown className="size-3.5 shrink-0 ml-auto" aria-hidden />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 ml-auto" aria-hidden />
        )}
      </button>

      {expanded && (
        <div className="nw-manifest-body" data-testid="context-manifest-body">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--mute)]">
            <span className="inline-flex items-center gap-1">
              <ShieldCheck className="size-3.5 text-[var(--good)]" aria-hidden />
              {manifest.sent
                ? (zh ? '以下为本轮实际调度的发送清单' : 'Actual requests dispatched this turn')
                : (zh ? '本轮纯本地生成，未向外部模型发送任何数据' : 'Generated locally — nothing sent to external models')}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--line)] px-2 py-0.5 text-[11px]">
              {manifest.shared_preferences
                ? (zh ? '跨课偏好：已附带' : 'Cross-course preferences: included')
                : (zh ? '跨课偏好：未使用' : 'Cross-course preferences: unused')}
            </span>
          </div>

          {requests.length === 0 ? (
            <p className="text-xs text-[var(--mute)]">
              {zh ? '无外部模型请求。' : 'No external model requests.'}
            </p>
          ) : (
            requests.map((req, idx) => {
              const memoryEntries = Object.entries(req.memory ?? {}).filter(([, ids]) => Array.isArray(ids) && ids.length > 0);
              return (
                <div key={`${req.task}-${req.material_sha256}-${idx}`} className="nw-manifest-req">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--ink)]">
                      <Cpu className="size-3.5 text-[var(--accent)]" aria-hidden />
                      <span>{req.provider}{req.model ? ` · ${req.model}` : ''}</span>
                    </span>
                    {req.destination && (
                      <span className="font-mono text-[11px] text-[var(--mute)] break-all">
                        <bdi>{req.destination}</bdi>
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2 text-[11px] text-[var(--mute)]">
                    <span>{zh ? `选区：${req.selection ? '已附带' : '无'}` : `Selection: ${req.selection ? 'yes' : 'no'}`}</span>
                    <span>· {zh ? `上文 ${req.history_count} 条` : `History: ${req.history_count}`}</span>
                    <span>· {zh ? `错因 ${req.mistake_count} 条` : `Mistakes: ${req.mistake_count}`}</span>
                    {req.images > 0 && (
                      <span className="inline-flex items-center gap-1">
                        · <ImageIcon className="size-3" aria-hidden />
                        {zh ? `图片 ${req.images} 张` : `${req.images} image(s)`}
                      </span>
                    )}
                    <span>· {zh ? `材料 ${req.characters} 字` : `${req.characters} chars`}</span>
                  </div>

                  {req.sources && req.sources.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {req.sources.map((src, sIdx) => {
                        const label = formatReadableSourceLabel(src, lang);
                        const canOpen = Boolean(onInspectSource && typeof src.page_id === 'number' && src.source_revision);
                        const match = src.verified === true ? (src.match ?? 'page') : 'unverified';
                        return canOpen ? (
                          <button
                            key={`${src.page_id}-${sIdx}`}
                            type="button"
                            className="nw-cite-pill"
                            data-match={match}
                            title={src.quote || label}
                            onClick={() => onInspectSource!(toSourceLocator(src as SourceReference))}
                          >
                            <FileText className="size-3" aria-hidden />
                            <span>{label}</span>
                            <small className="opacity-70">({src.characters}字)</small>
                          </button>
                        ) : (
                          <span key={`${src.page_id ?? sIdx}-${sIdx}`} className="nw-cite-pill" data-match={match} title={src.quote || label}>
                            <FileText className="size-3" aria-hidden />
                            <span>{label}</span>
                            <small className="opacity-70">({src.characters}字)</small>
                          </span>
                        );
                      })}
                    </div>
                  )}

                  {memoryEntries.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 text-[11px] text-[var(--mute)]">
                      <span>{zh ? '记忆引用：' : 'Memory: '}</span>
                      {memoryEntries.map(([group, ids]) => (
                        <span key={group} className="rounded-full border border-[var(--line)] px-2 py-0.5">
                          {memoryGroupLabel(group, lang)} ({ids.filter((id) => id !== null).map((id) => `#${id}`).join(', ') || ids.length})
                        </span>
                      ))}
                    </div>
                  )}

                  {req.material_sha256 && (
                    <details className="text-[11px] text-[var(--mute)]">
                      <summary className="cursor-pointer select-none">
                        {zh ? '核验摘要 (SHA-256)' : 'Verification digest (SHA-256)'}
                      </summary>
                      <div className="mt-1 space-y-0.5 font-mono break-all">
                        <div>sha256: {req.material_sha256.slice(0, 16)}…</div>
                        {req.fields?.length > 0 && <div>fields: {req.fields.join(', ')}</div>}
                        {req.intake_fields?.length > 0 && <div>intake: {req.intake_fields.join(', ')}</div>}
                      </div>
                    </details>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
