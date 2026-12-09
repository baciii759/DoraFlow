import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function section(start, end) {
  const begin = source.indexOf(start), finish = source.indexOf(end, begin);
  assert.ok(begin >= 0 && finish > begin, `Frontend source boundary: ${start}`);
  return source.slice(begin, finish);
}
const controlsSource = section('function controls() {', 'function renderHeader() {');
const selectSource = section('async function selectRun(', 'async function refreshSelected() {');
const controlSource = section('async function control(', 'function openDialog(');
const clickSource = section("root.addEventListener('click',async event=>{", "root.addEventListener('submit',async event=>{");
const checkpointSource = section("root.addEventListener('submit',async event=>{", "root.addEventListener('input',event=>{");
const locationSource = section('function runIdFromLocation(', 'function rememberSelection() {');
const connectSource = section('function connectEvents() {', 'async function control(');
const lifecycleSource = section("window.addEventListener('popstate'", '// One quiet, interruptible spring');
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function run(id, status = 'draft') { return { id, title: id, status, workspacePath: '/workspace/project', currentStepId: 'clarify', steps: [{ id: 'clarify', name: '需求澄清', group: '需求准备', status: 'pending' }] }; }

function harness(api) {
  const handlers = {}, notices = [], views = [], navigations = [], replacements = [];
  const elements = {};
  const state = { run: run('A'), selectedRunId: 'A', selectVersion: 0, selectedStepId: 'clarify', contentKey: '', openEvents: new Set(), visibleLogs: 200, expanded: new Set(), busy: new Set(), view: 'flow', followCurrent: true, selecting: false };
  const context = vm.createContext({
    state, handlers, notices, views, navigations,
    root: { addEventListener(type, fn) { handlers[type] = fn; } },
    $: selector => {
      if (!(selector in elements)) throw new Error(`Unexpected DOM access: ${selector}`);
      return elements[selector];
    },
    localStorage: { setItem() {} },
    sessionStorage: { setItem() {} },
    location: { assign: value => navigations.push(value), replace: value => replacements.push(value) },
    api, encodeURIComponent, Set, Map,
    currentStep: () => state.run?.steps.find(step => step.id === state.run.currentStepId),
    groupsFor: current => [{ name: '需求准备', steps: current.steps }],
    rememberSelection() {}, catchUpLogs() {}, refreshRunList: async () => {},
    renderHeader() {}, render: () => views.push(state.run?.id),
    toast: message => notices.push(message),
    escape: value => String(value), icon: () => '',
  });
  vm.runInContext(`${controlsSource}\n${selectSource}\n${controlSource}\n${clickSource}\n${checkpointSource}`, context);
  return { context, state, handlers, notices, views, navigations, replacements };
}

for (const [kind, action] of [['approval', 'approve'], ['input', 'answer']]) {
  test(`${kind} submission stays bound to its form requirement after history switch`, { timeout: 2000 }, async () => {
    const resultA = deferred(), requestA = deferred(), posts = [];
    const A = run('A', 'awaiting_input'), B = run('B');
    const h = harness(async (url, options = {}) => {
      if (url === '/api/runs/B') return B;
      if (url.endsWith('/control')) { posts.push({ url, body: JSON.parse(JSON.stringify(options.body)) }); requestA.resolve(); return resultA.promise; }
      throw new Error(`Unexpected API ${url}`);
    });
    h.state.run = A;
    const form = { id: 'checkpoint-form', dataset: { runId: 'A', kind, digest: 'exact-preview-A' }, elements: { answer: { value: 'Information for A' } } };
    const submitting = h.handlers.submit({ preventDefault() {}, target: form });
    await requestA.promise;
    await h.context.selectRun('B');
    resultA.resolve({ ...A, status: 'queued' });
    await submitting;
    assert.deepEqual(posts, [{ url: '/api/runs/A/control', body: { action, text: 'Information for A', digest: 'exact-preview-A' } }]);
    assert.equal(h.state.run.id, 'B');
    assert.equal(h.state.selectedRunId, 'B');
  });
}

test('stale visible control button uses its rendered run ID, not current global selection', async () => {
  const posts = [];
  const h = harness(async (url, options = {}) => { posts.push({ url, action: options.body.action }); return run('A', 'paused'); });
  h.state.run = run('A', 'running');
  const markup = h.context.controls();
  const runId = markup.match(/data-control="pause" data-run-id="([^"]+)"/)?.[1];
  assert.equal(runId, 'A');
  h.state.run = run('B'); h.state.selectedRunId = 'B';
  const button = { disabled: false, dataset: { control: 'pause', runId } };
  await h.handlers.click({ target: { closest: () => button } });
  assert.deepEqual(posts, [{ url: '/api/runs/A/control', action: 'pause' }]);
  assert.equal(h.state.run.id, 'B');
});

test('an approval event from an old form cannot approve the currently viewed requirement', async () => {
  const posts = [];
  const h = harness(async (url, options = {}) => { posts.push({ url, body: JSON.parse(JSON.stringify(options.body)) }); return run('A', 'queued'); });
  h.state.run = run('B'); h.state.selectedRunId = 'B';
  const form = { id: 'checkpoint-form', dataset: { runId: 'A', kind: 'approval', digest: 'preview-A' }, elements: { answer: { value: '' } } };
  await h.handlers.submit({ preventDefault() {}, target: form });
  assert.deepEqual(posts, [{ url: '/api/runs/A/control', body: { action: 'approve', text: '', digest: 'preview-A' } }]);
  assert.equal(h.state.run.id, 'B');
});

test('revision submission uses the original checkpoint form even if selection already changed', async () => {
  const posts = [];
  const h = harness(async (url, options = {}) => { posts.push({ url, body: JSON.parse(JSON.stringify(options.body)) }); return run('A', 'queued'); });
  h.state.run = run('B'); h.state.selectedRunId = 'B';
  const form = { dataset: { runId: 'A', digest: 'preview-A' }, elements: { answer: { value: 'Revise A only' } } };
  const button = { disabled: false, dataset: { action: 'checkpoint-revise' }, closest: selector => selector === '#checkpoint-form' ? form : null };
  await h.handlers.click({ target: { closest: () => button } });
  assert.deepEqual(posts, [{ url: '/api/runs/A/control', body: { action: 'answer', text: 'Revise A only', digest: 'preview-A' } }]);
  assert.equal(h.state.run.id, 'B');
});

test('new and history actions navigate to independent pages without API writes or dialogs', async () => {
  const h = harness(async () => { throw new Error('Navigation must not write API data'); });
  for (const action of ['new', 'history']) {
    const button = { disabled: false, dataset: { action } };
    await h.handlers.click({ target: { closest: () => button } });
  }
  assert.deepEqual(h.navigations, ['/', '/requirements']);
});

test('workflow detail recognizes dedicated paths, step query params, and old query links', async () => {
  const context = vm.createContext({ URL, decodeURIComponent, location: { href: 'http://localhost:4179/requirements/current?step=mr' } });
  vm.runInContext(locationSource, context);
  assert.equal(context.runIdFromLocation(), 'current');
  assert.equal(context.stepIdFromLocation(), 'mr');
  assert.equal(context.runIdFromLocation('http://localhost:4179/requirements/path-id?run=old'), 'path-id');
  assert.equal(context.stepIdFromLocation('http://localhost:4179/requirements/path-id?run=old'), '');
  assert.equal(context.runIdFromLocation('http://localhost:4179/?run=legacy-id'), 'legacy-id');
  assert.equal(context.runIdFromLocation('http://localhost:4179/requirements'), '');

  const multiStepRun = {
    id: 'R1', title: 'R1', status: 'running', workspacePath: '/workspace/project', currentStepId: 'push',
    steps: [
      { id: 'create', name: '创建需求', group: '需求准备', status: 'succeeded' },
      { id: 'push', name: '提交与推送', group: '开发与评审', status: 'running' },
      { id: 'mr', name: '发布分支 MR', group: '发布准备', status: 'pending' },
    ],
  };
  const h = harness(async () => multiStepRun);
  await h.context.selectRun('R1', { stepId: 'create' });
  assert.equal(h.state.selectedStepId, 'create');
  assert.equal(h.state.followCurrent, false);
  await h.context.selectRun('R1', { stepId: 'push' });
  assert.equal(h.state.selectedStepId, 'push');
  assert.equal(h.state.followCurrent, true);
  await h.context.selectRun('R1', { stepId: 'nonexistent' });
  assert.equal(h.state.selectedStepId, 'push');
});

test('missing workflow performs a real management-page navigation', async () => {
  const h = harness(async () => { throw Object.assign(new Error('未找到这个需求。'), { status: 404 }); });
  await h.context.selectRun('missing');
  assert.deepEqual(h.replacements, ['/requirements']);
  assert.equal(h.state.run, null);
  assert.equal(h.state.selectedRunId, '');
  assert.equal(h.state.selecting, false);
});

test('BFCache return reconnects the workflow event stream after pagehide', () => {
  const handlers = {}, sources = [];
  class FakeSource {
    constructor(url) { this.url = url; this.closed = false; this.handlers = {}; sources.push(this); }
    addEventListener(type, callback) { this.handlers[type] = callback; }
    close() { this.closed = true; }
  }
  const state = { ready: true };
  const context = vm.createContext({ state, EventSource: FakeSource, window: { addEventListener: (type, fn) => { handlers[type] = fn; } } });
  vm.runInContext(`let source; ${connectSource}\n${lifecycleSource}`, context);
  context.connectEvents();
  assert.equal(sources.length, 1);
  handlers.pagehide({});
  assert.equal(sources[0].closed, true);
  handlers.pageshow({ persisted: false });
  assert.equal(sources.length, 1);
  handlers.pageshow({ persisted: true });
  assert.equal(sources.length, 2);
  assert.equal(sources[1].url, '/api/events');
  assert.equal(sources[1].closed, false);
  state.ready = false;
  handlers.pageshow({ persisted: true });
  assert.equal(sources.length, 2);
});
