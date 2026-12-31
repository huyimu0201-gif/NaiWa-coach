import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { PAGE_SIZE, WindowNav } from './CatalogWindow';
import {
  DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronDown, GripVertical, Lock, Pencil, RefreshCw, Search, Star, Wand2, X } from 'lucide-react';
import { studyApi, type Progression } from '@/lib/api';
import { playSound } from '@/lib/prismSound';
import { motionDuration, settleEasing, useMotionTier } from '@/lib/prismMotion';
import { warmOverlay } from '@/lib/overlayModules';
import { isVerifiedMastery } from '@/lib/i18n';
import { applySublistReorderToFlatOrder } from '@/lib/tutorStudio';
import type { ConceptSummary, Lang, OutlineResponse, TreeResponse } from '@/lib/types';
import { toast } from '@/components/ui/sonner';

type Row = Pick<ConceptSummary, 'id' | 'title' | 'stars' | 'locked'>;
type Chapter = { title: string; sections: Array<{ title: string; concepts: Row[] }> };
type RowProps = {
  selected: number | null;
  onChoose: (id: number) => void;
  onEdit: (item: ConceptSummary) => void;
  lang: Lang;
};

function fallbackTree(concepts: ConceptSummary[]): Chapter[] {
  const grouped = new Map<string, Map<string, ConceptSummary[]>>();
  for (const c of concepts) {
    const chapter = grouped.get(c.chapter) ?? new Map<string, ConceptSummary[]>();
    const name = c.section || c.chapter;
    const rows = chapter.get(name) ?? [];
    rows.push(c);
    chapter.set(name, rows);
    grouped.set(c.chapter, chapter);
  }
  return Array.from(grouped, ([title, groups]) => ({
    title, sections: Array.from(groups, ([title, concepts]) => ({ title, concepts })),
  }));
}

function masteryColor(summary?: ConceptSummary) {
  if (isVerifiedMastery(summary?.verified_mastery)) return 'good';
  if (summary?.in_remediation || summary?.study_state === 'remedial') return 'warn';
  if (summary?.lesson_passed || summary?.study_state === 'learned') return 'learned';
  return 'new';
}

const ConceptRow = memo(function ConceptRow({ selected, item, summary, onChoose, onEdit, lang, duration }: RowProps & {
  item: Row;
  summary?: ConceptSummary;
  duration: number;
}) {
  const { attributes, listeners, setActivatorNodeRef, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: item.id, transition: duration ? { duration, easing: settleEasing } : null });
  const zh = lang === 'zh';
  return (
    <div
      className="study-concept"
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-dragging={isDragging}
      data-selected={selected === item.id}
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        ref={setActivatorNodeRef}
        data-no-press
        aria-label={`${zh ? '调整考点顺序' : 'Reorder'} ${item.title}`}
        className="study-grip"
      >
        <GripVertical size={14} />
      </button>
      <button
        type="button"
        data-testid={`outline-concept-${item.id}`}
        onClick={() => onChoose(item.id)}
        aria-current={item.id === selected ? 'true' : undefined}
        className="study-concept-name"
        title={item.title}
      >
        <i aria-hidden className="study-dot" data-mastery={masteryColor(summary)} />
        <span>{item.title}</span>
        {isVerifiedMastery(summary?.verified_mastery)
          ? <small>{zh ? '已掌握' : 'Verified'}</small>
          : summary?.in_remediation
            ? <small>{zh ? '待补救' : 'Remedial'}</small>
            : Boolean(summary?.lesson_passed) && <small>{zh ? '已听' : 'Learned'}</small>}
        {Boolean(item.locked ?? summary?.locked) && <Lock size={12} aria-label={zh ? '已锁定' : 'Locked'} />}
        {item.stars > 0 && (
          <small aria-label={zh ? `${item.stars} 星` : `${item.stars} stars`}>
            <Star size={12} aria-hidden />{item.stars}
          </small>
        )}
      </button>
      {summary && (
        <button
          type="button"
          className="study-edit"
          data-testid={`edit-concept-${item.id}`}
          onMouseEnter={() => warmOverlay('concept')}
          aria-label={`${zh ? '编辑考点' : 'Edit'} ${item.title}`}
          onClick={() => onEdit(summary)}
        >
          <Pencil size={14} />
        </button>
      )}
    </div>
  );
});

/**
 * Authoritative flat-order aware outline (#26, #25).
 * Displays chapters/sections sorted by the server-persisted `progression.order` and saves
 * manual drag-reorders via `studyApi.outlineOrder()` so "下一节" always follows visible order.
 */
export function TutorOutline({
  course, tree, outline, conceptMap, onIndex, onMerge, onClose,
  progression, scopeId, onOrderChanged, ...rows
}: RowProps & {
  course: string;
  tree: TreeResponse | null;
  outline: OutlineResponse | null;
  conceptMap: Map<number, ConceptSummary>;
  progression?: Progression | null;
  scopeId?: string;
  onOrderChanged?: (next: Progression) => void;
  onIndex: () => void;
  onMerge: () => void;
  onClose?: () => void;
}) {
  const { lang } = rows;
  const duration = motionDuration('quick', useMotionTier());
  const zh = lang === 'zh';
  const [search, setSearch] = useState('');
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const [localOrder, setLocalOrder] = useState<Record<string, number[]>>({});
  const [savingOrder, setSavingOrder] = useState(false);
  const [offset, setOffset] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const lastScrolledSelected = useRef<number | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const chapters = useMemo<Chapter[]>(() => tree?.chapters.length
    ? tree.chapters : fallbackTree(outline?.concepts ?? []), [tree, outline]);

  useEffect(() => {
    try {
      setLocalOrder(JSON.parse(localStorage.getItem(`cc_tree_order_${course}`) || '{}') ?? {});
    } catch {
      setLocalOrder({});
    }
  }, [course]);

  const flatRank = useMemo(() => {
    const seq = progression?.order ?? [];
    return seq.length > 0 ? new Map(seq.map((id, i) => [id, i])) : null;
  }, [progression?.order]);

  const query = search.trim().toLocaleLowerCase();
  const matches = useMemo(() => {
    if (!query) return chapters;
    return chapters.map(chapter => ({
      ...chapter,
      sections: chapter.sections.map(section => ({
        ...section,
        concepts: section.concepts.filter(row =>
          [chapter.title, section.title, row.title].some(name => name.toLocaleLowerCase().includes(query))),
      })).filter(section => section.concepts.length),
    })).filter(chapter => chapter.sections.length);
  }, [chapters, query]);

  const groups = useMemo(() => {
    let count = 0;
    const all = matches.map(chapter => {
      const single = chapter.sections.length === 1 && chapter.sections[0].title === chapter.title;
      const sections = chapter.sections.map(section => {
        const key = chapter.title + '::' + (single ? 'default' : section.title);
        const localSeq = Array.isArray(localOrder[key]) ? localOrder[key] : [];
        const concepts = flatRank
          ? [...section.concepts].sort((a, b) => (flatRank.get(a.id) ?? Infinity) - (flatRank.get(b.id) ?? Infinity))
          : localSeq.length
            ? (() => {
                const rank = new Map(localSeq.map((id, i) => [id, i]));
                return [...section.concepts].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
              })()
            : section.concepts;
        const start = count;
        count += concepts.length;
        return { ...section, key, start, concepts };
      });
      return { ...chapter, sections, single };
    });
    return { all, count };
  }, [matches, localOrder, flatRank]);

  useEffect(() => {
    setOffset(current => Math.min(current, PAGE_SIZE * Math.max(0, Math.ceil(groups.count / PAGE_SIZE) - 1)));
  }, [groups.count]);

  useEffect(() => {
    if (query || !rows.selected) return;
    for (const group of groups.all) for (const section of group.sections) {
      const i = section.concepts.findIndex(c => c.id === rows.selected);
      if (i >= 0) {
        setOffset(Math.floor((section.start + i) / PAGE_SIZE) * PAGE_SIZE);
        const chapterKey = `chapter:${group.title}`;
        setClosed(current => {
          if (!current[chapterKey] && !current[section.key]) return current;
          return { ...current, [chapterKey]: false, [section.key]: false };
        });
        return;
      }
    }
  }, [rows.selected, query, groups]);

  useEffect(() => {
    if (query || !rows.selected || lastScrolledSelected.current === rows.selected) return;
    const container = list.current;
    if (!container || typeof requestAnimationFrame !== 'function') return;
    const targetId = rows.selected;
    const raf = requestAnimationFrame(() => {
      const el = container.querySelector<HTMLElement>(`[data-testid="outline-concept-${targetId}"]`);
      if (el) {
        // Center only within the outline. Scrolling its ancestors can pull the
        // lesson away from an incoming reply after the tree finishes loading.
        const box = container.getBoundingClientRect();
        const item = el.getBoundingClientRect();
        if (item.top < box.top || item.bottom > box.bottom) {
          container.scrollTop += item.top - box.top + (item.height - box.height) / 2;
        }
        lastScrolledSelected.current = targetId;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [rows.selected, offset, closed, query]);

  const visible = useMemo(() => groups.all.map(chapter => ({
    ...chapter, sections: chapter.sections.filter(s => s.start < offset + PAGE_SIZE && s.start + s.concepts.length > offset),
  })).filter(c => c.sections.length), [groups, offset]);

  async function reorder(key: string, ordered: Row[], { active, over }: DragEndEvent) {
    if (!over || active.id === over.id || query || savingOrder) return;
    const from = ordered.findIndex(item => item.id === active.id);
    const to = ordered.findIndex(item => item.id === over.id);
    if (from === -1 || to === -1) return;
    const nextSectionIds = arrayMove(ordered, from, to).map(item => item.id);
    playSound('pebble');

    // Authoritative flat server order (#26)
    const effectiveScope = scopeId;
    if (progression && effectiveScope) {
      const baseFlat = progression.order.length
        ? progression.order
        : groups.all.flatMap(ch => ch.sections.flatMap(sec => sec.concepts.map(c => c.id)));
      const nextFlat = applySublistReorderToFlatOrder(baseFlat, nextSectionIds);
      setSavingOrder(true);
      try {
        const saved = await studyApi.outlineOrder(course, rows.selected ?? undefined, {
          order: nextFlat,
          order_revision: progression.order_revision,
          scope_id: effectiveScope,
        });
        onOrderChanged?.(saved);
      } catch (err) {
        // Re-read authoritative order on revision conflict without silent drift
        try {
          const latest = await studyApi.outlineOrder(course, rows.selected ?? undefined);
          onOrderChanged?.(latest);
        } catch { /* ignore */ }
        toast.warning(
          err instanceof Error
            ? err.message
            : (zh ? '目录顺序已被更新，已重新同步最新顺序。' : 'Outline order changed; refreshed latest order.'),
        );
      } finally {
        setSavingOrder(false);
      }
      return;
    }

    // Fallback when rendered standalone without scopeId/progression
    const updated = { ...localOrder, [key]: nextSectionIds };
    setLocalOrder(updated);
    try {
      localStorage.setItem(`cc_tree_order_${course}`, JSON.stringify(updated));
    } catch { /* ignore */ }
  }

  function toggle(key: string, title: string) {
    return (
      <button
        type="button"
        className="study-chapter"
        aria-expanded={!closed[key]}
        onClick={() => setClosed(current => ({ ...current, [key]: !current[key] }))}
      >
        <ChevronDown size={15} aria-hidden />
        <span>{title}</span>
      </button>
    );
  }

  return (
    <div className="study-tree" data-filtering={Boolean(query)}>
      <div className="study-tree-head">
        <strong>{zh ? '课程目录' : 'Outline'}</strong>
        <span>{conceptMap.size} {zh ? '个考点' : 'topics'}</span>
        {onClose && (
          <button type="button" className="study-icon" aria-label={zh ? '收起课程目录' : 'Close outline'} onClick={onClose}>
            <X size={17} />
          </button>
        )}
      </div>
      {conceptMap.size > 8 && (
        <label className="study-tree-search">
          <Search size={15} aria-hidden />
          <input
            type="search"
            autoComplete="off"
            aria-label={zh ? '搜索考点' : 'Find a topic'}
            placeholder={zh ? '搜索考点' : 'Find a topic'}
            value={search}
            onChange={event => { setOffset(0); setSearch(event.target.value); }}
          />
        </label>
      )}
      <WindowNav lang={lang} total={groups.count} offset={offset} move={n => {
        setOffset(n); list.current?.scrollTo(0, 0);
      }} />
      <div className="study-tree-list" ref={list}>
        {!matches.length && <p className="study-caption">{zh ? '没有匹配的考点' : 'No matching topics'}</p>}
        {visible.map(chapter => {
          const { single } = chapter;
          const chapterKey = `chapter:${chapter.title}`;
          return (
            <div key={chapter.title}>
              {toggle(chapterKey, chapter.title)}
              {!closed[chapterKey] && chapter.sections.map(section => {
                const { key, concepts, start } = section;
                const items = concepts.slice(Math.max(0, offset - start), offset + PAGE_SIZE - start);
                return (
                  <div key={key} className="study-tree-section">
                    {!single && toggle(key, section.title)}
                    {(single || !closed[key]) && (
                      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={event => void reorder(key, concepts, event)}>
                        <SortableContext items={items} strategy={verticalListSortingStrategy}>
                          {items.map(item =>
                            <ConceptRow {...rows} key={item.id} item={item} summary={conceptMap.get(item.id)} duration={duration} />,
                          )}
                        </SortableContext>
                      </DndContext>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
      <div className="study-tree-tools">
        <button type="button" className="study-quiet" data-testid="outline-reindex-local" onClick={onIndex}>
          <RefreshCw size={14} aria-hidden />{zh ? '在本机重新分章' : 'Re-index locally'}
        </button>
        <button type="button" className="study-quiet" data-testid="outline-reindex-ai" onClick={onMerge}>
          <Wand2 size={14} aria-hidden />{zh ? '用 AI 建议章节' : 'Suggest with AI'}
        </button>
      </div>
    </div>
  );
}
