import { useEffect, useState } from 'react';
import { Undo2 } from 'lucide-react';
import type { CourseInfo, Lang } from '@/lib/types';

const previousKey = 'naiwa.demo.previous';
export function DemoReturn({ course, courses, lang, onSelectCourse }: {
  course: string;
  courses: CourseInfo[];
  lang: Lang;
  onSelectCourse: (name: string) => Promise<void>;
}) {
  const [previous, setPrevious] = useState(() => {
    try { return sessionStorage.getItem(previousKey); } catch { return null; }
  });
  const current = courses.find(c => c.name === course);
  useEffect(() => {
    if (!current || current.is_demo || current.status === 'archived') return;
    setPrevious(current.name);
    try { sessionStorage.setItem(previousKey, current.name); } catch { /* Keep the in-memory value. */ }
  }, [current]);
  if (!current?.is_demo || !previous || !courses.some(c =>
    c.name === previous && !c.is_demo && c.status !== 'archived')) return null;
  const label = lang === 'zh' ? '返回我原来的课程' : 'Return to my course';
  return <button className="nw-link shrink-0" type="button" data-testid="demo-return"
    title={label + ' · ' + previous} aria-label={label} onClick={() => void onSelectCourse(previous)}>
    <Undo2 size={15} /><span className="hidden xl:inline">{label}</span>
  </button>;
}
