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

async function exercise() {
  (await waitFor('dashboard-primary-cta')).click();
  await waitFor('live-start');
  await document.fonts.ready;
  const count = Number(location.hash.slice(1));
  for (let i = 0; i < count; i++) {
    const action = await waitFor(i ? 'live-example' : 'live-start');
    // A real user must see the button to click it. Let the previous frame
    // settle before the next sample. Nothing is removed from the transcript.
    if (window.stress) {
      // Reproduce an accessibility client requesting the full rendered text.
      if (i && !node('live-transcript').innerText.includes('看清边界')) throw Error('Missing prior turn');
    } else {
      action.scrollIntoView({block: 'center', behavior: 'instant'});
      await paint();
    }
    const before = committedAnswers().length;
    const start = now();
    let visible, first;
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
        }
        if (!visible || status || stream) return;
        const answers = committedAnswers();
        const current = answers[answers.length - 1];
        if (answers.length < (i ? before + 1 : 1) || !current?.textContent.includes('看清边界')) return;
        observer.disconnect();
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
  }
  if (committedAnswers().length < count) throw Error('Incomplete classroom history');
  return { results: sample, browser: navigator.userAgent };
}
exercise().catch(error => ({error: String(error), results: sample})).then(report =>
  fetch('/results', {method:'POST', body: JSON.stringify(report)}));
