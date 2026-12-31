// Use tests/phase1_replay.run with phase1_classroom.Classroom and prepare, on a fresh Orbit demo.
localStorage.cc_course = 'Orbit';
localStorage.cc_lang = 'zh';
localStorage.setItem('naiwa.today.budget', '120');
const api = window.fetch.bind(window);
const actions = [];
let releaseTen, tenReturned = false, wrongScope = true;
window.fetch = async (url, init) => {
  if (url !== '/api' || !init?.body) return api(url, init);
  const { action, minutes } = JSON.parse(init.body);
  actions.push(action);
  const response = await api(url, init);
  if (action !== 'study_batch') return response;
  if (minutes === 10) {
    await new Promise(resolve => { releaseTen = resolve; });
    tenReturned = true;
  }
  if (minutes === 60 && wrongScope) {
    wrongScope = false;
    return Response.json({ ...await response.json(), scope_id: 'previous-library' });
  }
  return response;
};
const element = id => document.querySelector('[data-testid="' + id + '"]');
const primary = () => element('dashboard-primary-cta');
const planMatches = minutes => element('today-batch-stop')?.textContent.includes('/ ' + minutes + ' 分钟');
const count = name => actions.filter(action => action === name).length;
const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
function check(value, message) {
  if (!value) throw Error(message + ' (' + actions.join(', ') + ')');
}
async function until(predicate, message) {
  const start = performance.now();
  while (!predicate()) {
    check(performance.now() - start < 10000, message);
    await paint();
  }
}
async function exercise() {
  await until(() => planMatches(120) && !element('dashboard-refresh')?.disabled, 'initial plan');
  check(count('home_summary') === 0 && count('remediation_queue') === 1, 'extra initial queries');
  const before = actions.length;
  element('budget-10').click();
  await until(() => releaseTen, '10 minute request');
  check(primary()?.disabled && !element('today-batch-stop'), 'old batch still active');
  primary().click();
  check(!count('drill'), 'started previous batch');
  element('budget-30').click();
  await until(() => planMatches(30), '30 minute plan');
  releaseTen();
  await until(() => tenReturned, 'delayed reply');
  await paint();
  check(planMatches(30), 'stale reply changed the new plan');
  element('budget-60').click();
  await until(() => element('today-batch-retry'), 'cross-library plan accepted');
  check(!primary(), 'wrong scope remained actionable');
  element('today-batch-retry').click();
  await until(() => planMatches(60), 'retry failed');
  check(count('study_batch') === 5, 'wrong number of batch requests');
  const refreshed = ['home_summary', 'dashboard', 'outline', 'remediation_queue', 'settings', 'courses'];
  check(!actions.slice(before).some(name => refreshed.includes(name)), 'budget change reloaded course');
  const start = primary();
  start.click();
  start.click();
  await until(() => count('drill'), 'latest batch did not start');
  await paint();
  check(count('drill') === 1, 'duplicate drill');
  return { results: {}, browser: navigator.userAgent };
}
exercise().catch(error => ({ error: String(error), results: {} }))
  .then(report => api('/results', { method: 'POST', body: JSON.stringify(report) }));
