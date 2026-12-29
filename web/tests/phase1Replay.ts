// Browser + packaged WebView2 transport replay. The fixture binds loopback only.
import { apiPost, attachJobStream, startModelJob } from '../src/lib/api';

const now = () => performance.now();
const paint = () => new Promise<number>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(now()))));
const output = document.querySelector('output')!;
const results: Record<string, number[]> = {};
const measure = (key: string, value: number) => (results[key] ??= []).push(value);

async function run(stage: string, i: number) {
  const start = now();
  output.textContent = stage + ' ' + i;
  const visible = paint();
  let release!: () => void;
  let fail!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
  const params = { course: 'A', session_id: i, fixture: stage };
  let text = '';
  const cb = {
    onDone() { release(); },
    onCancelled() { release(); },
    onError(error: Error) { fail(error); },
    onDelta(chunk: string, reset?: boolean) {
      if (!text) measure(stage + '.first', now() - start);
      text = reset ? chunk : text + chunk;
      output.textContent = text;
    },
  };
  const task = stage === 'repeat' ? 'index' : 'tutor_live';
  const handle = await startModelJob(task, params, cb);
  measure(stage + '.accept', now() - start);
  if (stage === 'repeat') {
    const second = await apiPost<{job:string}>('start', {task, ...params});
    if (second.job !== handle.jobId) throw Error('Duplicate publication');
  } else if (stage === 'switch') {
    handle.close();
    text = '';
    attachJobStream(handle.jobId, cb);
  } else if (stage === 'cancel' || stage === 'otherCourse' || stage === 'six') {
    let management: Promise<unknown> | undefined;
    const streams: EventSource[] = [];
    if (stage === 'otherCourse') management = apiPost('course_status', {course: 'B'});
    if (stage === 'six') {
      await Promise.all(Array.from({length:5}, () => new Promise<void>(resolve => {
        const s = new EventSource('/events/' + handle.jobId + '?format=sse');
        streams.push(s);
        s.addEventListener('status', () => resolve(), { once: true });
      })));
      // The fifth and sixth raw streams intentionally bypass the app limit.
      // Release one view to free a browser connection without cancelling work.
      setTimeout(() => streams.pop()!.close(), 80);
    }
    const stop = now();
    await handle.cancel();
    measure(stage + '.receipt', now() - stop);
    streams.forEach(s => s.close());
    await done;
    measure(stage + '.settled', now() - stop);
    await management;
  }
  await done;
  if (stage === 'long' && text !== '字'.repeat(1600)) throw Error('Stream mismatch');
  if (stage === 'drop' && text !== '首尾') throw Error('Poll resume mismatch');
  measure(stage + '.feedback', (await visible) - start);
}

async function replay() {
  const count = Number(location.hash.slice(1));
  for (const stage of ['short', 'long', 'slow', 'drop', 'switch', 'repeat', 'otherCourse', 'cancel', 'six']) {
    for (let i=0; i<count; i++) await run(stage, i);
  }
  return { results, browser: navigator.userAgent };
}

replay().catch(error => ({error: String(error), results})).then(data =>
  fetch('/results', {method:'POST', body:JSON.stringify(data)}));
