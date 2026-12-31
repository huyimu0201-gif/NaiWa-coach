import { useContext, useState } from 'react';
import { CitationContext } from '@/lib/citationScope';
import { AnimatePresence, motion } from 'motion/react';
import {
  Brain,
  ChevronRight,
  Cpu,
  FileText,
  FunctionSquare,
  HelpCircle,
  Image as ImageIcon,
  PenTool,
  Scale,
  SearchCheck,
  Target,
} from 'lucide-react';
import type { Lang, TraceEvent } from '@/lib/types';
import { motionTiming, useMotionTier } from '@/lib/prismMotion';
import { playSound } from '@/lib/prismSound';
import { cn } from '@/lib/utils';

const KNOWN_KINDS = new Set([
  'concept',
  'question',
  'page',
  'formula',
  'memory',
  'media',
  'handwriting',
  'cross_grade',
  'task',
  'local',
]);

const MEMORY_LAYER_LABELS: Record<string, { zh: string; en: string }> = {
  L1: { zh: '本节记录', en: 'Topic notes' },
  L2: { zh: '本课错因', en: 'Course mistakes' },
  L3: { zh: '讲解偏好', en: 'Style prefs' },
};

export interface TraceCapsuleProps {
  trace?: TraceEvent[] | null;
  lang?: Lang;
  onOpenPage?: (pageId: number, cite?: string) => void;
  onJumpToConcept?: (conceptId: number) => void;
  onOpenMemory?: () => void;
  onOpenMedia?: (mediaId: number) => void;
  defaultExpanded?: boolean;
  className?: string;
}

/**
 * Human-readable collapsible provenance capsule (#88).
 * Displays server-attributed `trace[]` references using readable filenames, printed page numbers,
 * and plain labels — hiding internal retrieval codes (H1/T2/p#.../L1) from primary labels.
 */
export function TraceCapsule({
  trace,
  lang = 'zh',
  onOpenPage: open,
  onJumpToConcept,
  onOpenMemory,
  onOpenMedia,
  defaultExpanded = false,
  className,
}: TraceCapsuleProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const tier = useMotionTier();
  const scope = useContext(CitationContext);
  const onOpenPage = scope?.course === '' ? undefined : open ?? scope?.onOpenPage;
  const zh = lang === 'zh';

  const items = (trace ?? []).filter(
    (ev): ev is TraceEvent => Boolean(ev && typeof ev.kind === 'string' && KNOWN_KINDS.has(ev.kind)),
  );

  if (items.length === 0) return null;

  const renderChip = (ev: TraceEvent, idx: number) => {
    const baseCls =
      'nw-cite-pill inline-flex items-center gap-1 rounded-full border border-[var(--line)] bg-[var(--card)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ink)] transition-colors';
    const extra = ev as Record<string, unknown>;
    const filename = typeof extra.filename === 'string' ? extra.filename.trim() : '';
    const title = typeof extra.title === 'string' ? extra.title.trim() : '';
    const quote = typeof extra.quote === 'string' ? extra.quote.trim() : '';

    switch (ev.kind) {
      case 'page': {
        const pid = typeof ev.page_id === 'number' ? ev.page_id : null;
        const num = typeof ev.num === 'number' ? ev.num : null;
        if (pid === null) return null;
        const label = filename && num !== null
          ? `${filename} · ${zh ? `第 ${num} 页` : `p.${num}`}`
          : num !== null
            ? (zh ? `第 ${num} 页` : `p.${num}`)
            : filename || (zh ? '讲义原页' : 'Source page');
        return onOpenPage ? (
          <button
            key={idx}
            type="button"
            title={quote || label}
            onClick={() => onOpenPage(pid)}
            className={cn(baseCls, 'hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer')}
          >
            <FileText className="size-3 text-[var(--accent)]" />
            <span>{label}</span>
          </button>
        ) : (
          <span key={idx} className={baseCls} title={quote || label}>
            <FileText className="size-3 text-[var(--accent)]" />
            <span>{label}</span>
          </span>
        );
      }
      case 'formula': {
        const pid = typeof ev.page_id === 'number' ? ev.page_id : null;
        const num = typeof ev.num === 'number' ? ev.num : null;
        if (pid === null) return null;
        const label = filename && num !== null
          ? `${zh ? '公式' : 'Formula'} · ${filename} ${zh ? `第 ${num} 页` : `p.${num}`}`
          : num !== null
            ? (zh ? `公式 · 第 ${num} 页` : `Formula · p.${num}`)
            : (zh ? '课内公式' : 'Course formula');
        return onOpenPage ? (
          <button
            key={idx}
            type="button"
            title={quote || label}
            onClick={() => onOpenPage(pid)}
            className={cn(baseCls, 'hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer')}
          >
            <FunctionSquare className="size-3 text-[var(--accent)]" />
            <span>{label}</span>
          </button>
        ) : (
          <span key={idx} className={baseCls} title={quote || label}>
            <FunctionSquare className="size-3 text-[var(--accent)]" />
            <span>{label}</span>
          </span>
        );
      }
      case 'concept': {
        const cid = typeof ev.concept_id === 'number' ? ev.concept_id : null;
        if (cid === null) return null;
        const label = title || (zh ? '关联知识点' : 'Related topic');
        return onJumpToConcept ? (
          <button
            key={idx}
            type="button"
            onClick={() => onJumpToConcept(cid)}
            className={cn(baseCls, 'hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer')}
          >
            <Target className="size-3 text-[var(--accent)]" />
            <span>{label}</span>
          </button>
        ) : (
          <span key={idx} className={baseCls}>
            <Target className="size-3 text-[var(--accent)]" />
            <span>{label}</span>
          </span>
        );
      }
      case 'question': {
        const qid = typeof ev.question_id === 'number' ? ev.question_id : null;
        if (qid === null) return null;
        return (
          <span key={idx} className={baseCls}>
            <HelpCircle className="size-3 text-[var(--warn)]" />
            <span>{title || (zh ? '课内原题' : 'Course question')}</span>
          </span>
        );
      }
      case 'memory': {
        const layer = typeof ev.layer === 'string' ? ev.layer : '';
        const count = typeof ev.count === 'number' ? ev.count : 0;
        const readableLayer = MEMORY_LAYER_LABELS[layer]?.[lang] ?? (zh ? '学习记录' : 'Study notes');
        const label = count > 0 ? `${readableLayer} · ${count} ${zh ? '条' : ''}`.trim() : readableLayer;
        return onOpenMemory ? (
          <button
            key={idx}
            type="button"
            onClick={onOpenMemory}
            className={cn(baseCls, 'hover:border-[var(--accent)] cursor-pointer')}
          >
            <Brain className="size-3 text-[var(--good)]" />
            <span>{label}</span>
          </button>
        ) : (
          <span key={idx} className={baseCls}>
            <Brain className="size-3 text-[var(--good)]" />
            <span>{label}</span>
          </span>
        );
      }
      case 'media': {
        const mid = typeof ev.media_id === 'number' ? ev.media_id : null;
        if (mid === null) return null;
        const label = zh ? '题目配图' : 'Attached image';
        return onOpenMedia ? (
          <button
            key={idx}
            type="button"
            onClick={() => onOpenMedia(mid)}
            className={cn(baseCls, 'hover:border-[var(--accent)] cursor-pointer')}
          >
            <ImageIcon className="size-3 text-[var(--accent)]" />
            <span>{label}</span>
          </button>
        ) : (
          <span key={idx} className={baseCls}>
            <ImageIcon className="size-3 text-[var(--accent)]" />
            <span>{label}</span>
          </span>
        );
      }
      case 'handwriting': {
        const mid = typeof ev.media_id === 'number' ? ev.media_id : null;
        if (mid === null) return null;
        const label = zh ? '手写解题稿' : 'Handwritten work';
        return onOpenMedia ? (
          <button
            key={idx}
            type="button"
            onClick={() => onOpenMedia(mid)}
            className={cn(baseCls, 'hover:border-[var(--warn)] cursor-pointer')}
          >
            <PenTool className="size-3 text-[var(--warn)]" />
            <span>{label}</span>
          </button>
        ) : (
          <span key={idx} className={baseCls}>
            <PenTool className="size-3 text-[var(--warn)]" />
            <span>{label}</span>
          </span>
        );
      }
      case 'cross_grade': {
        const selected = typeof ev.selected === 'string' ? ev.selected : '';
        return (
          <span key={idx} className={baseCls}>
            <Scale className="size-3 text-[var(--danger)]" />
            <span>
              {zh ? '双评复核' : 'Dual review'}
              {selected ? ` (${selected === 'primary' ? (zh ? '主评' : 'primary') : (zh ? '副评' : 'secondary')})` : ''}
            </span>
          </span>
        );
      }
      case 'local':
        return (
          <span key={idx} className={cn(baseCls, 'text-[var(--mute)]')}>
            <Cpu className="size-3" />
            <span>{zh ? '本地核验' : 'Local check'}</span>
          </span>
        );
      case 'task':
        return (
          <span key={idx} className={cn(baseCls, 'text-[var(--mute)]')}>
            <Cpu className="size-3" />
            <span>{zh ? '模型生成' : 'Model turn'}</span>
          </span>
        );
      default:
        return null;
    }
  };

  return (
    <div data-testid="trace-capsule" className={cn('mt-2', className)}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          playSound('pebble');
          setExpanded((v) => !v);
        }}
        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--side)]/75 px-2.5 py-0.5 text-[11px] font-medium text-[var(--mute)] hover:border-[var(--accent)] hover:text-[var(--ink)] transition-colors cursor-pointer"
      >
        <SearchCheck className="size-3 text-[var(--accent)]" />
        <span>
          {zh ? `依据来源 · ${items.length} 项` : `Sources · ${items.length} items`}
        </span>
        <ChevronRight className="nw-disclosure size-3" />
      </button>

      <div inert={!expanded}>
        <AnimatePresence initial={false}>
          {expanded && (
            <motion.div
              initial={tier === 'off' ? false : { opacity: 0, transform: tier === 'standard' ? 'translateY(-4px)' : 'none' }}
              animate={{ opacity: 1, transform: 'none' }}
              exit={{ opacity: 0, transition: motionTiming('exit', tier) }}
              transition={motionTiming('swap', tier)}
              className="mt-1.5 flex flex-wrap gap-1.5 rounded-xl border border-[var(--line)]/80 bg-[var(--paper)]/80 p-2"
            >
              {items.map((ev, idx) => renderChip(ev, idx))}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
