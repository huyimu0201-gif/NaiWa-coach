import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { studyApi, type TeacherConnection } from './api';
import {
  deriveTeacherConnection,
  mergeLocalToolsReport,
  teacherStatus,
  type TeacherSettingsLike,
} from './teacherSetup';
import { useStore, useWorkspace } from './workspaceStore';
import type { Lang } from './types';

export type TeachingTask = 'reasoning' | 'indexing' | 'core' | 'vision' | 'light' | 'auxiliary';
interface Access {
  ready: boolean;
  configured: boolean;
  status: string;
  destination: string;
  connection: TeacherConnection | null;
  prompt: TeachingTask | null;
  request: (role?: TeachingTask) => boolean;
  open: () => void;
  dismiss: () => void;
}

export const TeacherContext = createContext<Access>({
  ready: false, configured: false, status: '', destination: '', connection: null, prompt: null,
  request: () => false, open: () => {}, dismiss: () => {},
});

export const useTeacher = () => useContext(TeacherContext);

export function useTeacherAccess(settings: TeacherSettingsLike | null, lang: Lang) {
  const { study } = useWorkspace();
  const report = useStore(study.doctor);
  const [prompt, setPrompt] = useState<TeachingTask | null>(null);
  const [toolConnection, setToolConnection] = useState<TeacherConnection | null>(null);
  const hasSettings = !!settings;
  // Discover only local applications via studyApi.teacherTools(), merging safely so
  // binary discovery never erases a known sign-in failure (#63).
  useEffect(() => {
    if (!hasSettings || report) return;
    let current = true;
    void studyApi.teacherTools().then(res => {
      if (!current) return;
      const merged = mergeLocalToolsReport(study.doctor.get(), res);
      study.doctor.set(merged);
      const activeToolConn = Object.values(res).find(t => t?.connection)?.connection ?? null;
      if (activeToolConn) setToolConnection(activeToolConn);
    }).catch(() => {});
    return () => { current = false; };
  }, [hasSettings, study, report]);

  const request = useCallback((role: TeachingTask = 'reasoning') => {
    const info = teacherStatus(settings, report, lang, role === 'indexing' ? 'index' : role);
    if (info.configured) return true;
    setPrompt(role);
    return false;
  }, [settings, report, lang]);

  return useMemo(() => {
    const teacher = teacherStatus(settings, report, lang, 'reasoning');
    const connection = deriveTeacherConnection(
      settings,
      report,
      'reasoning',
      settings?.connection ?? toolConnection,
    );
    return {
      ready: teacher.ready,
      configured: teacher.configured,
      destination: settings?.reasoning_destination || teacher.destination,
      connection,
      status: (lang === 'zh' ? 'AI 老师' : 'AI teacher') + ' · ' + teacher.status,
      prompt,
      request,
      open: () => setPrompt('reasoning'),
      dismiss: () => setPrompt(null),
    };
  }, [lang, settings, report, toolConnection, prompt, request]);
}
