import type { Lang } from '@/lib/types';

export type BriefItem = {
  page_id: number | null;
  source: string;
  quote?: string;
  question: string;
  answer: string;
  reminder: string;
  pause_seconds: number;
  repeat: boolean;
};

export type Brief = {
  lang: Lang;
  intro: string;
  outro: string;
  items: BriefItem[];
  count: number;
  estimated_seconds: number;
  text: string;
  markdown: string;
};

type Step = { index: number; text: string; lang: Lang; delay?: never } | { index: number; delay: number; text?: never };
export type Playback = { index: number; phase: 'idle' | 'reading' | 'thinking' | 'paused' | 'failed' };

export function localVoice(synth: SpeechSynthesis | undefined, lang: Lang) {
  try {
    return synth?.getVoices().find(v => v.localService === true && v.lang.split(/[-_]/)[0].toLowerCase() === lang);
  } catch {
    // Browsers can disable voice discovery. Never fall back to their default.
    return undefined;
  }
}

// Instructions follow the UI language, while source passages keep their
// original language. English-only voices can silently omit Chinese answers.
// Keep isolated variables and units with their sentence, including decimals.
export function speechLines(text: string, fallback: Lang) {
  const lines: { text: string; lang: Lang }[] = [];
  const parts = text.split(/(?<=[。？！!?])|(?<=\.)\s+|(?<=，)(?=[A-Za-z]{2})|(?<=[a-z] )(?=\p{Script=Han})/u);
  for (const raw of parts) {
    const phrase = raw.trim();
    if (!phrase) continue;
    const lang = /\p{Script=Han}/u.test(phrase) ? 'zh'
      : /[a-z]{2,}[^.!?]*\s+[a-z]{2,}/i.test(phrase) ? 'en' : fallback;
    const last = lines.at(-1);
    if (last?.lang === lang) last.text += ' ' + phrase;
    else lines.push({ text: phrase, lang });
  }
  return lines;
}

function steps(brief: Brief): Step[] {
  const cues: Step[] = [];
  function speak(index: number, text: string) {
    for (const part of speechLines(text, brief.lang)) cues.push({ index, ...part });
  }
  speak(-1, brief.intro);
  brief.items.forEach((item, index) => {
    speak(index, item.question);
    cues.push({ index, delay: 1000 * item.pause_seconds });
    speak(index, item.answer);
    speak(index, item.reminder);
  });
  speak(brief.items.length, brief.outro);
  return cues;
}

export function missingVoice(synth: SpeechSynthesis | undefined, brief: Brief) {
  const needed = new Set(steps(brief).flatMap(cue => cue.delay === undefined ? [cue.lang] : []));
  for (const lang of needed) if (!localVoice(synth, lang)) return lang;
  return undefined;
}

// Only queue one sentence at a time. Removing a language pack must never
// switch the next line to a cloud voice or the browser's automatic default.
export function startBrief(brief: Brief, notify: (state: Playback) => void) {
  const synth = window.speechSynthesis;
  const cues = steps(brief);
  let at = 0;
  let timer: number | undefined;
  let scheduled = 0;
  let deadline = 0;
  let utterance: SpeechSynthesisUtterance | null = null;
  let paused = false;
  let finished = false;

  function clear() {
    scheduled++;
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
    if (utterance) {
      utterance.onend = utterance.onerror = null;
      utterance = null;
      try { synth.cancel(); } catch { /* no more lines after an engine error */ }
    }
  }

  function stop(failed = false) {
    if (finished) return;
    finished = true;
    clear();
    notify({ index: -1, phase: failed ? 'failed' : 'idle' });
  }

  function next() {
    if (finished || paused) return;
    const cue = cues[at];
    if (!cue) return stop();
    if (cue.delay !== undefined) {
      notify({ index: cue.index, phase: 'thinking' });
      deadline = performance.now() + cue.delay;
      const ticket = ++scheduled;
      timer = window.setTimeout(() => {
        if (ticket !== scheduled) return;
        timer = undefined;
        at++;
        next();
      }, cue.delay);
      return;
    }
    try {
      const voice = localVoice(synth, cue.lang);
      if (!voice) return stop(true);
      const line = new SpeechSynthesisUtterance(cue.text);
      line.voice = voice;
      line.lang = voice.lang;
      if (line.voice?.localService !== true) return stop(true);
      line.onend = () => {
        if (line !== utterance) return;
        utterance = null;
        at++;
        next();
      };
      line.onerror = () => { if (line === utterance) stop(true); };
      notify({ index: cue.index, phase: 'reading' });
      utterance = line;
      synth.speak(line);
    } catch { stop(true); }
  }

  if (missingVoice(synth, brief)) stop(true);
  else next();
  return {
    stop,
    pause() {
      if (finished || paused) return;
      paused = true;
      const cue = cues[at];
      if (cue.delay !== undefined) cue.delay = Math.max(0, deadline - performance.now());
      clear();
      notify({ index: cue.index, phase: 'paused' });
    },
    resume() {
      if (finished || !paused) return;
      paused = false;
      next();
    },
  };
}
