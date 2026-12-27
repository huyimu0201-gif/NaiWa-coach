import type { Lang } from './types';

/** A transient picker result. Never persist a File or a local path in browser storage. */
export interface MaterialSelection {
  files?: File[];
  folder?: string;
  appendTo?: string;
}

export type StudyGoal = 'pass' | 'master' | 'practice';
export type StartStudy = (name: string, goal: StudyGoal | null) => void;

export const MATERIAL_TYPES = '.pdf,.ppt,.pptx,.doc,.docx,.txt,.md,.csv,.json,.png,.jpg,.jpeg,.webp,.http,.log,.sql,.sh,.py,.c';
const extensions = new Set(MATERIAL_TYPES.split(','));
const excluded = new Set(['node_modules', '__macosx', '__pycache__', 'venv', 'site-packages', 'package-lock.json']);
const MiB = 1024 * 1024;

// File-selector supplies a relative path for a dragged folder. Never post that
// path as a server-side directory. Only the native picker returns such a path.
function relativePath(file: File) {
  const path = file.webkitRelativePath || (file as File & { path?: string }).path || file.name;
  return path.replace(/^\.?\//, '');
}

export function selectMaterialFiles(files: File[], lang: Lang, previous: File[] = []) {
  const zh = lang === 'zh';
  const accepted = files.filter(file => {
    const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
    return extensions.has(ext) && !file.name.startsWith('~$')
      && !relativePath(file).split('/').some(part => part.startsWith('.') || excluded.has(part.toLowerCase()));
  });
  const combined = previous.concat(accepted);
  const oversized = accepted.find(f => !f.size || f.size > 50 * MiB);
  if (oversized) throw new Error(zh
    ? `「${oversized.name}」为空或超过 50 MB，请换一份文件。`
    : `“${oversized.name}” is empty or over 50 MB. Choose another file.`);
  if (combined.length > 256 || combined.reduce((sum, f) => sum + f.size, 0) > 512 * MiB) {
    throw new Error(zh ? '请分批选择，每次最多 256 份，共 512 MB。' : 'Choose up to 256 files and 512 MB at a time.');
  }
  if (!accepted.length) throw new Error(zh
    ? '没找到能读取的资料。请试试 PDF、PPTX、DOCX 或文本文件。'
    : 'No readable materials found. Try PDF, PPTX, DOCX or text files.');
  return { files: accepted, skipped: files.length - accepted.length };
}

export function suggestedCourseName(selection: MaterialSelection, used: string[], lang: Lang) {
  if (selection.appendTo) return selection.appendTo;
  const first = selection.files?.[0];
  const folder = selection.folder?.split(/[\\/]/).filter(Boolean).pop();
  const path = first && relativePath(first);
  const title = folder || (path?.includes('/') ? path.split('/')[0] : first?.name.replace(/\.[^.]+$/, ''));
  if (!title) return '';
  const stem = title.replace(/[\p{C}\p{Z}]+/gu, ' ').trim() || (lang === 'zh' ? '新课程' : 'New course');
  const chars = Array.from(stem).slice(0, 120);
  let name = chars.join('').trimEnd();
  for (let i = 2; used.includes(name); i++) {
    const suffix = ' (' + i + ')';
    name = chars.slice(0, 120 - suffix.length).join('').trimEnd() + suffix;
  }
  return name;
}

export function materialSize(bytes: number) {
  return bytes < MiB ? Math.ceil(bytes / 1024) + ' KB' : (bytes / MiB).toFixed(1) + ' MB';
}

/** Only called on explicit confirmation. Reuse one server-issued batch for
 * all selected files and run a single ordinary ingest against its directory. */
export async function stageMaterials(files: File[], lang: Lang, progress: (done: number) => void) {
  let batch = '';
  let path = '';
  for (const [index, file] of files.entries()) {
    const params = new URLSearchParams({ name: file.name });
    if (batch) params.set('batch', batch);
    let invalid = false;
    try {
      const result = await fetch('/api/materials?' + params, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
      });
      if (!result.ok) {
        invalid = result.status === 400;
        throw new Error();
      }
      const saved: { batch: string; path: string } = await result.json();
      if (!saved.batch || !saved.path || (batch && (batch !== saved.batch || path !== saved.path))) throw new Error();
      batch = saved.batch;
      path = saved.path;
      progress(index + 1);
    } catch {
      if (invalid) throw new Error(lang === 'zh'
        ? `请缩短「${file.name}」的文件名，并检查后缀是否正确后再试。`
        : `Shorten the name of “${file.name}” and check its extension before trying again.`);
      throw new Error(lang === 'zh'
        ? `未能保存「${file.name}」。请检查文件是否可读和本机剩余空间，再重试。`
        : `Could not save “${file.name}”. Check file access and free space, then try again.`);
    }
  }
  return path;
}
