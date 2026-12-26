import { afterEach, expect, it } from 'bun:test';
import { localVoice, missingVoice, speechLines, startBrief, type Brief, type Playback } from '../briefPlayer';

const brief: Brief = {
  lang: 'zh', intro: '开始', outro: '结束', count: 1, estimated_seconds: 20,
  text: 'transcript', markdown: 'source index',
  items: [{
    question: '问题', answer: '答案', reminder: '提醒', pause_seconds: 8,
    repeat: false, source: 'handout.pdf p.3', page_id: 9,
  }],
};

const prior = new Map<string, PropertyDescriptor | undefined>();
afterEach(() => {
  for (const [name, descriptor] of prior) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  prior.clear();
});

function voices() {
  const output: SpeechSynthesisUtterance[] = [];
  const events: Playback[] = [];
  const timers = new Map<number, () => void>();
  let cancelled = 0;
  const voices = [
    { lang: 'zh-CN', localService: false },
    { lang: 'zh-CN' },
    { lang: 'en-US', localService: true },
    { lang: 'zh_CN', localService: true },
  ];
  const speechSynthesis = {
    getVoices: () => voices,
    speak: (line: SpeechSynthesisUtterance) => output.push(line),
    cancel: () => { cancelled++; },
  } as unknown as SpeechSynthesis;
  const window = {
    speechSynthesis,
    setTimeout(fn: () => void, ms: number) { timers.set(ms, fn); return ms; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  const SpeechSynthesisUtterance = class { constructor(readonly text: string) {} };
  for (const [name, value] of Object.entries({ window, SpeechSynthesisUtterance })) {
    prior.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  return {
    output, timers, speechSynthesis, voices, events, cancelled: () => cancelled,
    end: () => output.at(-1)!.onend!(),
    play: () => startBrief(brief, value => events.push(value)),
  };
}

it('admits only explicitly local voices for the selected language', () => {
  const env = voices();
  expect(localVoice(undefined, 'zh')).toBeUndefined();
  expect(localVoice({ getVoices() { throw Error('denied'); } } as SpeechSynthesis, 'zh')).toBeUndefined();
  expect(localVoice(env.speechSynthesis, 'en')).toBe(env.voices[2]);
  expect(localVoice(env.speechSynthesis, 'zh')).toBe(env.voices[3]);
  env.voices.pop();
  env.play();
  expect(env.output).toEqual([]);
  expect(env.events.at(-1)?.phase).toBe('failed');
});

it('does not advance a resumed silence twice after a late timer callback', () => {
  const env = voices();
  const control = env.play();
  env.end();
  env.end();
  const stale = env.timers.get(8000)!;
  control.pause();
  control.resume();
  stale();
  expect(env.output.length).toBe(2);
  [...env.timers.values()][0]();
  expect(env.output.map(line => line.text)).toEqual(['开始', '问题', '答案']);
});

it('refuses to speak when a browser silently ignores the explicit voice', () => {
  const env = voices();
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', {
    configurable: true,
    value: class { set voice(_value: unknown) {} get voice() { return null; } },
  });
  env.play();
  expect(env.output).toEqual([]);
  expect(env.events.at(-1)?.phase).toBe('failed');
});

it('waits after the question and never reads the source index or timing labels', () => {
  const env = voices();
  env.play();
  env.end();
  env.end();
  expect(env.events.at(-1)).toEqual({ phase: 'thinking', index: 0 });
  expect(env.output.map(line => line.text)).toEqual(['开始', '问题']);
  expect([...env.timers.keys()]).toEqual([8000]);
  env.timers.get(8000)!();
  env.end();
  env.end();
  env.end();
  expect(env.output.map(line => line.text)).toEqual(['开始', '问题', '答案', '提醒', '结束']);
  expect(env.output.every(line => line.voice?.localService)).toBe(true);
  expect(env.events.at(-1)?.phase).toBe('idle');
});

it('cancels pending audio on stop, including a timer already queued for delivery', () => {
  const env = voices();
  const playback = env.play();
  env.end();
  env.end();
  const stale = env.timers.get(8000)!;
  playback.stop();
  expect(env.timers.size).toBe(0);
  stale();
  expect(env.output.length).toBe(2);
  expect(env.events.at(-1)?.phase).toBe('idle');
});

it('rejects a removed voice pack between lines and ignores stale callbacks after pause', () => {
  const env = voices();
  const playback = env.play();
  const late = env.output[0].onend!;
  playback.pause();
  expect(env.cancelled()).toBe(1);
  playback.resume();
  late();
  expect(env.output.map(line => line.text)).toEqual(['开始', '开始']);
  env.voices.pop();
  env.end();
  expect(env.events.at(-1)?.phase).toBe('failed');
  expect(env.output.length).toBe(2);
});

it('keeps local voices aligned with source language and pauses after the full question', () => {
  const env = voices();
  const bilingual: Brief = {
    ...brief, lang: 'en', intro: 'Test recall.', outro: 'Good job.',
    items: [{ ...brief.items[0], question: '先算总和。 What is 3.14 times two?',
      answer: 'The answer is 6.28. 不要漏写单位。', reminder: 'Check your work.' }],
  };
  const player = startBrief(bilingual, state => env.events.push(state));
  env.end();
  expect(env.output.at(-1)?.lang).toBe('zh_CN');
  env.end();
  expect(env.output.at(-1)?.text).toBe('What is 3.14 times two?');
  expect(env.output.at(-1)?.lang).toBe('en-US');
  expect(env.timers.size).toBe(0);
  env.end();
  env.timers.get(8000)!();
  expect(env.output.at(-1)?.text).toBe('The answer is 6.28.');
  env.end();
  expect(env.output.at(-1)?.lang).toBe('zh_CN');
  player.stop();
  env.voices.pop();
  expect(missingVoice(env.speechSynthesis, bilingual)).toBe('zh');
  expect(speechLines('V 等于 3.5 V。电压保持不变。', 'zh').map(s => s.lang)).toEqual(['zh']);
  expect(speechLines('The answer is 数出每排格数。', 'en').map(s => s.lang)).toEqual(['en', 'zh']);
  const sent = env.output.length;
  startBrief(bilingual, state => env.events.push(state));
  expect(env.events.at(-1)?.phase).toBe('failed');
  expect(env.output.length).toBe(sent);
});
