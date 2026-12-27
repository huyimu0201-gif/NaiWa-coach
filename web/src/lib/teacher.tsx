import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { apiPost } from './api';
import { teacherStatus } from './teacherSetup';
import { useStore, useWorkspace } from './workspaceStore';
import type { DoctorResult, Lang, SettingsConfig } from './types';

export type TeachingTask = 'reasoning' | 'indexing' | 'core' | 'vision' | 'light' | 'auxiliary';
interface Access {
  ready: boolean;
  configured: boolean;
  status: string;
  destination: string;
  prompt: TeachingTask | null;
  request: (role?: TeachingTask) => boolean;
  open: () => void;
  dismiss: () => void;
}

export const TeacherContext = createContext<Access>({
  ready: false, configured: false, status: '', destination: '', prompt: null,
  request: () => false, open: () => {}, dismiss: () => {},
});

export const useTeacher = () => useContext(TeacherContext);

export function useTeacherAccess(settings: SettingsConfig | null, lang: Lang) {
  const { study } = useWorkspace();
  const report = useStore(study.doctor);
  const [prompt, setPrompt] = useState<TeachingTask | null>(null);
  const hasSettings = !!settings;
  // Discover only local applications. Never start a client or send a test prompt at boot.
  useEffect(() => {
    if (!hasSettings || report) return;
    let current = true;
    void apiPost<DoctorResult>('local_tools').then(res => {
      if (current && !study.doctor.get()) study.doctor.set(res);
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
    return {
      ready: teacher.ready, configured: teacher.configured, destination: teacher.destination,
      status: (lang === 'zh' ? 'AI 老师' : 'AI teacher') + ' · ' + teacher.status,
      prompt, request, open: () => setPrompt('reasoning'), dismiss: () => setPrompt(null),
    };
  }, [lang, settings, report, prompt, request]);
}
