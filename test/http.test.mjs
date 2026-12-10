import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { createApplication } from '../server/index.mjs';

class FakeRunner {
  async inspect() { return { version: 'fixture', authenticated: true, mcp: [], skills: [], warnings: [] }; }
  execute({ onEvent }) {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    queueMicrotask(() => {
      onEvent({ type: 'agent', message: 'HTTP integration fixture' });
      resolve({ exitCode: 0, signal: null, sessionId: 'fixture-session', error: null, wasCanceled: false, result: {
        status: 'completed', summary: '已完成只读澄清', details: '验证 HTTP 与持久化状态的联通。', questions: [], artifacts: [], evidence: [], confirmationRequired: false,
        outputs: { workspacePath: '', branch: '', headSha: '', tapdUrl: '', mergeRequestUrl: '', ciUrl: '', releaseFlowId: '', moduleName: '' }
      } });
    });
    return { promise, cancel() { resolve({ exitCode: null, signal: 'SIGTERM', result: null, error: 'stopped', wasCanceled: true }); } };
  }
}
async function start(dataDir) {
  const app = await createApplication({ dataDir, runner: new FakeRunner() });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const bootstrap = await (await fetch(`${base}/api/bootstrap`)).json();
  return { app, base, bootstrap, post: (url, body, headers = {}) => fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-token': bootstrap.token, ...headers }, body: JSON.stringify(body) }) };
}
const createInput = (workspacePath, title) => ({ title, description: '只读接口联调', workspacePath, options: { autoContinue: false, createRequirement: false, testConfig: false, prodConfig: false, mergeBack: false } });

test('HTTP persists searchable independent requirement histories across restart', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'flow-http-'));
  let current;
  try {
    current = await start(path.join(folder, 'data'));
    const a = await (await current.post('/api/runs', createInput(folder, '需求甲'))).json();
    const b = await (await current.post('/api/runs', createInput(folder, '需求乙'))).json();
    assert.ok(a.id && b.id && a.id !== b.id);
    const found = await (await fetch(`${current.base}/api/runs?query=${encodeURIComponent('需求甲')}`)).json();
    assert.equal(found.length, 1);
    assert.equal(found[0].id, a.id);
    assert.equal((await (await fetch(`${current.base}/api/runs/${b.id}`)).json()).title, '需求乙');
    const archived = await current.post(`/api/runs/${a.id}/control`, { action: 'archive' });
    assert.equal(archived.status, 200);
    assert.equal((await (await fetch(`${current.base}/api/runs`)).json()).length, 1);
    assert.equal((await (await fetch(`${current.base}/api/runs?archived=1`)).json()).length, 2);
    await current.app.close(); current = await start(path.join(folder, 'data'));
    assert.equal((await (await fetch(`${current.base}/api/runs/${a.id}`)).json()).archived, true);
    assert.equal((await (await fetch(`${current.base}/api/runs/${b.id}`)).json()).title, '需求乙');
  } finally { if (current) await current.app.close(); await rm(folder, { recursive: true, force: true }); }
});

test('HTTP rejects foreign origins and missing token without starting a workflow', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'flow-origin-')); const current = await start(folder);
  try {
    assert.equal((await fetch(`${current.base}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await current.post('/api/runs', createInput(folder, 'blocked'), { origin: 'https://foreign.example' })).status, 403);
    const foreignHostStatus = await new Promise((resolve, reject) => {
      const call = request(`${current.base}/api/bootstrap`, { headers: { host: `foreign.example:${current.app.server.address().port}` } }, response => { response.resume(); resolve(response.statusCode); });
      call.on('error', reject); call.end();
    });
    assert.equal(foreignHostStatus, 403);
    assert.equal((await current.post('/api/runs', createInput('/missing-flow-folder', 'missing'))).status, 400);
    assert.deepEqual(await (await fetch(`${current.base}/api/runs`)).json(), []);
  } finally { await current.app.close(); await rm(folder, { recursive: true, force: true }); }
});

test('SSE publishes persisted run events and logs support sequence catch-up', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'flow-sse-')); const current = await start(folder);
  const abort = new AbortController(); let reader;
  try {
    const response = await fetch(`${current.base}/api/events`, { signal: abort.signal });
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    reader = response.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: ready/);
    const run = await (await current.post('/api/runs', createInput(folder, 'SSE 需求'))).json();
    const event = new TextDecoder().decode((await reader.read()).value);
    assert.match(event, /event: workflow/);
    assert.ok(event.includes(run.id));
    const logs = await (await fetch(`${current.base}/api/runs/${run.id}/events?after=0&limit=1000`)).json();
    assert.ok(logs.length > 0);
    assert.ok(logs.every((entry, index) => index === 0 || entry.seq > logs[index - 1].seq));
    const tail = await (await fetch(`${current.base}/api/runs/${run.id}/events?after=${logs.at(-1).seq}`)).json();
    assert.deepEqual(tail, []);
  } finally { abort.abort(); if (reader) await reader.cancel().catch(() => {}); await current.app.close(); await rm(folder, { recursive: true, force: true }); }
});

test('single input API selects existing TAPD or automatic requirement creation without a title or repository', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'flow-input-http-')); const current = await start(folder);
  try {
    const link = 'https://tapd.woa.com/tapd_fe/70109583/story/detail/1070109583136198014';
    const linkedResponse = await current.post('/api/runs', { input: link });
    assert.equal(linkedResponse.status, 201);
    const linked = await linkedResponse.json();
    assert.equal(linked.tapdUrl, link);
    assert.equal(linked.options.createRequirement, false);
    assert.equal(linked.steps.find(step => step.id === 'create').status, 'skipped');
    assert.ok(linked.title && path.isAbsolute(linked.workspacePath));
    const describedResponse = await current.post('/api/runs', { input: '支持批量关联当前团队的应用，保留空状态与错误反馈。' });
    assert.equal(describedResponse.status, 201);
    const described = await describedResponse.json();
    assert.equal(described.options.createRequirement, true);
    assert.equal(described.currentStepId, 'plan');
    assert.equal(described.steps.find(step => step.id === 'create').status, 'pending');
    assert.equal(described.status, 'draft');
    assert.notEqual(described.workspacePath, linked.workspacePath);
    assert.equal((await current.post('/api/runs', { input: 'https://tapd.woa.com/not-a-story' })).status, 400);
  } finally { await current.app.close(); await rm(folder, { recursive: true, force: true }); }
});

test('home, management and workflow are separate pages and old detail bookmarks redirect', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'flow-pages-')); const current = await start(folder);
  try {
    const home = await (await fetch(current.base + '/')).text();
    assert.match(home, /\/home\.js/);
    assert.equal((home.match(/<textarea\b/gi) || []).length, 1);
    assert.match(home, /href="\/requirements"/);
    const managementResponse = await fetch(current.base + '/requirements');
    assert.equal(managementResponse.status, 200);
    const management = await managementResponse.text();
    assert.match(management, /\/requirements\.js/);
    assert.doesNotMatch(management, /<dialog\b/i);
    const detail = await (await fetch(current.base + '/requirements/example-id')).text();
    assert.match(detail, /\/app\.js/);
    assert.doesNotMatch(detail, /id="(?:new|history)-dialog"/);
    const legacy = await fetch(current.base + '/?run=example-id', { redirect: 'manual' });
    assert.equal(legacy.status, 302);
    assert.equal(legacy.headers.get('location'), '/requirements/example-id');
    const session = await (await fetch(current.base + '/api/session')).json();
    assert.equal(session.token, current.bootstrap.token);
  } finally { await current.app.close(); await rm(folder, { recursive: true, force: true }); }
});
