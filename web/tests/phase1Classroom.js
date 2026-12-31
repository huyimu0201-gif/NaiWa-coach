// Test-only, same-origin exercise of production React components and real lesson persistence.
localStorage.cc_course = "Orbit";
localStorage.cc_lang = "zh";
const sample = {};
const now = () => performance.now();
function record(key, duration) { (sample[key] ??= []).push(duration); }
const node = id => document.querySelector('[data-testid="' + id + '"]');
async function waitFor(id, condition = element => !element.disabled) {
  const start = now();
  while (now() - start < 12000) {
    const element = node(id);
    if (element && condition(element)) return element;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error(id + ' timed out. Visible controls ' + [...document.querySelectorAll('[data-testid]')]
    .map(x => x.dataset.testid).slice(-24).join(' '));
}
const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
function committedAnswers() {
  return document.querySelectorAll('[data-testid="live-transcript"] article.nw-turn[data-role="teacher"][data-turn-id]');
}

function readable(element) {
  if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const range = document.createRange();
  range.selectNodeContents(element);
  const rect = range.getClientRects()[0];
  const top = document.querySelector('.nw-bar')?.getBoundingClientRect().bottom ?? 0;
  const bottom = node('live-prism-composer')?.getBoundingClientRect().top ?? innerHeight;
  return rect && rect.top >= top && rect.bottom <= Math.min(innerHeight, bottom) &&
    element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
}

async function exercise() {
  (await waitFor('nav-tutor')).click();
  await waitFor('live-start');
  await document.fonts.ready;
  const count = Number(location.hash.slice(1));
  const firstPaint = [];
  for (let i = 0; i < count; i++) {
    const action = await waitFor(i ? 'live-example' : 'live-start');
    // Use a known scroll position. Centering a sticky action can leave the
    // transcript offscreen and conflate auto-follow with reading history.
    if (window.stress) {
      // Reproduce an accessibility client requesting the full rendered text.
      if (i && !node('live-transcript').innerText.includes('看清边界')) throw Error('Missing prior turn');
    } else {
      window.scrollTo({top: window.readHistory ? 0 : document.documentElement.scrollHeight, behavior: 'instant'});
      await paint();
    }
    const before = committedAnswers().length;
    const start = now();
    let visible, first, frame;
    const inspect = () => {
      const link = node('stream-jump-latest');
      if (window.readHistory ? link?.textContent.includes('查看新讲解') && readable(link)
        : readable(node('live-stream')?.querySelector('.cc-md p'))) {
        firstPaint.push(performance.timeOrigin + now());
      } else frame = requestAnimationFrame(inspect);
    };
    await new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        // The sticky composer shows progress before the first reply fragment.
        // Measure its painted status separately from the streamed text below.
        const status = node('live-thinking-status');
        const stream = node('live-stream');
        if (!visible && status?.textContent.trim() &&
            status.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          record('classroom.busyDOM', now() - start);
          visible = paint().then(() => record('classroom.feedback', now() - start));
        }
        if (stream && !first && stream.textContent.includes('光帆')) {
          first = true;
          record('classroom.first', now() - start);
          if (!window.stress) frame = requestAnimationFrame(inspect);
        }
        if (!visible || status || stream) return;
        const answers = committedAnswers();
        const current = answers[answers.length - 1];
        if (answers.length < (i ? before + 1 : 1) || !current?.textContent.includes('看清边界')) return;
        observer.disconnect();
        cancelAnimationFrame(frame);
        clearTimeout(timer);
        record('classroom.completed', now() - start);
        if (!first) record('classroom.missedStreamTurn', i);
        resolve();
      });
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(Error('Turn ' + i + ' did not finish. Prior answers ' + before + ', current ' +
          committedAnswers().length + ', started ' + !!visible + ', fragment ' + !!first));
      }, 12000);
      observer.observe(node('live-class'), {subtree:true, childList:true, characterData:true});
      action.click();
      record('classroom.click', now() - start);
    });
    await visible;
    if (!window.stress && firstPaint.length !== i + 1) throw Error('Offscreen answer or link on turn ' + i);
    if (window.readHistory) {
      await paint();
      if (scrollY > 2 || !node('stream-jump-latest')) throw Error('Lost reading position or link on turn ' + i);
      node('stream-jump-latest').click();
      await paint();
      if (!readable([...committedAnswers()].at(-1)?.querySelector('.nw-turn-body .cc-md p'))) {
        throw Error('Jump missed the first line on turn ' + i);
      }
    }
  }
  if (committedAnswers().length < count) throw Error('Incomplete classroom history');
  if (!window.stress) {
    const { answers } = await fetch('/fixture-clock').then(res => res.json());
    if (answers.length !== firstPaint.length) throw Error('Missing answer timestamps');
    firstPaint.forEach((time, index) => record(window.readHistory ? 'classroom.jump' : 'classroom.readable',
      time - answers[index]));
  }
  return { results: sample, browser: navigator.userAgent };
}
exercise().catch(error => ({error: String(error), results: sample})).then(report =>
  fetch('/results', {method:'POST', body: JSON.stringify(report)}));
