import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FileStore } from '../server/store.mjs';
import { WorkflowEngine } from '../server/engine.mjs';
import { createApplication } from '../server/index.mjs';
import { parseMergeRequestUrl, getCurrentMergeRequestUrl, parseMrStatusResult } from '../server/mr-status.mjs';

const MR_URL = 'https://git.woa.com/example/repository/-/merge_requests/23';
const SECOND_MR_URL = 'https://git.woa.com/example/repository/-/merge_requests/24';
const SOURCE_SHA = 'a'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);
const result = overrides => ({
  status: 'completed', summary: '测试执行器的实际回读', details: '', questions: [], artifacts: [], evidence: [], confirmationRequired: false,
  outputs: { workspacePath: '', branch: '', headSha: '', tapdUrl: '', mergeRequestUrl: '', ciUrl: '', releaseFlowId: '', moduleName: '', title: '', description: '', testUrl: '', prodUrl: '', requiredSteps: [] },
  ...overrides,
});
const mrResult = (state = 'merged', overrides = {}) => result({
  artifacts: [{ name: 'mr-status.json', mediaType: 'application/json', content: JSON.stringify({
    url: MR_URL, state, sourceSha: SOURCE_SHA, targetBranch: 'release_20261210', mergeCommitSha: state === 'merged' ? MERGE_SHA : '', ciState: 'success', ...overrides,
  }) }],
  evidence: [{ label: '工蜂状态', value: `MR !23 state=${state}` }],
});

class StubRunner {
  calls = [];
  async inspect() { return { authenticated: true, mode: 'cli', mcp: [], skills: [], warnings: [] }; }
  execute(input) {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const call = { ...input, resolve, canceled: false };
    this.calls.push(call);
    return { promise, cancel() { call.canceled = true; resolve({ exitCode: null, result: null, wasCanceled: true }); } };
  }
  finish(index, value = mrResult(), extra = {}) { this.calls[index].resolve({ exitCode: 0, sessionId: 'isolated-probe-session', result: value, ...extra }); }
}

async function until(predicate, label = 'condition') {
  const deadline = Date.now() + 3500;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-mr-status-'));
  const workspacePath = path.join(directory, 'repository'); fs.mkdirSync(workspacePath);
  execFileSync('git', ['init', '-b', 'feature/original', workspacePath], { stdio: 'ignore' });
  const store = new FileStore({ dataDir: path.join(directory, 'data') });
  const runner = new StubRunner();
  const engine = new WorkflowEngine({ store, runner }); await engine.init();
  t.after(async () => { await engine.shutdown(); fs.rmSync(directory, { recursive: true, force: true }); });
  const create = async (withMr = true) => {
    const created = await engine.create({ title: '手动合并后的状态同步', description: '只读同步 MR 状态。', workspacePath, options: { confirmSteps: false, autoContinue: false, mergeBack: false } });
    if (!withMr) return created;
    const run = store.getRun(created.id);
    run.status = 'paused'; run.currentStepId = 'changelog'; run.sessionId = 'original-workflow-session';
    run.outputs = { branch: 'feature/original', headSha: SOURCE_SHA, mergeRequestUrl: MR_URL };
    const index = run.steps.findIndex(step => step.id === 'changelog');
    for (const step of run.steps.slice(0, index)) if (step.status !== 'skipped') step.status = 'succeeded';
    const ci = run.steps.find(step => step.id === 'ci');
    ci.result = result({ summary: 'CI 1/1 项通过；查询时 MR 尚未合并。' });
    ci.summary = ci.result.summary;
    ci.attempts.push({ id: 'original-ci-attempt', number: 1, status: 'succeeded', result: ci.result });
    store.saveRun(run);
    return run;
  };
  return { directory, workspacePath, store, runner, engine, create };
}

test('MR status parser binds validated state to the exact current Gongfeng MR', () => {
  assert.deepEqual(parseMergeRequestUrl(MR_URL), { url: MR_URL, projectId: 'example/repository', iid: 23 });
  assert.equal(parseMergeRequestUrl('https://git.woa.com/example/repository/merge_requests/23').iid, 23);
  for (const value of ['https://other.example/group/repo/merge_requests/23', 'https://user:password@git.woa.com/group/repo/merge_requests/23', 'javascript:alert(1)', 'https://git.woa.com/group/repo/merge_requests/0']) {
    assert.throws(() => parseMergeRequestUrl(value), { statusCode: 400 });
  }
  assert.equal(parseMrStatusResult(mrResult(), MR_URL).state, 'merged');
  for (const overrides of [{ url: SECOND_MR_URL }, { state: 'pretend-merged' }, { sourceSha: 'not-a-sha' }, { ciState: 'pretend-success' }]) {
    assert.throws(() => parseMrStatusResult(mrResult('merged', overrides), MR_URL), { statusCode: 400 });
  }
  assert.throws(() => parseMrStatusResult(result(), MR_URL), { statusCode: 400 });
  assert.equal(getCurrentMergeRequestUrl({ outputs: {}, steps: [{ id: 'mr', status: 'pending', result: { outputs: { mergeRequestUrl: MR_URL } } }] }), '');
});

test('MR refresh records verified merged state without changing the paused workflow or historical CI report', async t => {
  const { engine, runner, create } = await setup(t);
  const run = await create();
  const before = engine.get(run.id);
  await engine.refreshMrStatus(run.id);
  await until(() => runner.calls.length === 1);
  const call = runner.calls[0];
  assert.equal(call.step.id, 'mr-status');
  assert.ok(!call.sessionId, 'status query must use a fresh session');
  assert.equal(call.run.attachments?.length || 0, 0);
  call.onEvent?.({ type: 'system', rawType: 'thread.started', message: 'probe session', detail: { sessionId: 'probe-only-session' } });
  runner.finish(0);
  await until(() => engine.get(run.id).mrStatus?.state === 'merged');
  const fresh = engine.get(run.id);
  assert.equal(fresh.mrStatus.url, MR_URL);
  assert.equal(fresh.mrStatus.mergeCommitSha, MERGE_SHA);
  assert.equal(fresh.mrStatus.refreshing, false);
  assert.ok(Number.isFinite(Date.parse(fresh.mrStatus.checkedAt)));
  assert.equal(fresh.status, 'paused');
  assert.equal(fresh.currentStepId, 'changelog');
  assert.equal(fresh.sessionId, before.sessionId);
  assert.deepEqual(fresh.steps, before.steps);
  assert.deepEqual(fresh.artifacts, before.artifacts);
});

test('MR refresh deduplicates in-flight calls, caches fresh results, and lets explicit refresh bypass the cache', async t => {
  const { engine, store, runner, create } = await setup(t);
  const run = await create();
  await engine.refreshMrStatus(run.id);
  await engine.refreshMrStatus(run.id, { force: true });
  await engine.refreshMrStatus(run.id);
  await until(() => runner.calls.length === 1);
  runner.finish(0, mrResult('opened'));
  await until(() => engine.get(run.id).mrStatus?.state === 'opened' && !engine.get(run.id).mrStatus?.refreshing);
  await engine.refreshMrStatus(run.id);
  assert.equal(runner.calls.length, 1);
  const expired = engine.get(run.id);
  expired.mrStatus.checkedAt = expired.mrStatus.lastAttemptAt = new Date(Date.now() - 61_000).toISOString();
  store.saveRun(expired);
  await engine.refreshMrStatus(run.id);
  await until(() => runner.calls.length === 2);
  runner.finish(1, mrResult('opened'));
  await until(() => !engine.get(run.id).mrStatus.refreshing);
  await engine.refreshMrStatus(run.id, { force: true });
  await until(() => runner.calls.length === 3);
  runner.finish(2);
  await until(() => engine.get(run.id).mrStatus?.state === 'merged');
  await engine.refreshMrStatus(run.id);
  assert.equal(runner.calls.length, 3, 'confirmed merged MR should not repeatedly spawn automatic queries');
});

test('a failed MR refresh preserves the last verified state and reports an error', async t => {
  const { engine, runner, create } = await setup(t);
  const run = await create();
  await engine.refreshMrStatus(run.id);
  await until(() => runner.calls.length === 1);
  runner.finish(0, mrResult('opened'));
  await until(() => engine.get(run.id).mrStatus?.state === 'opened');
  const checkedAt = engine.get(run.id).mrStatus.checkedAt;
  await engine.refreshMrStatus(run.id, { force: true });
  await until(() => runner.calls.length === 2);
  runner.finish(1, null, { exitCode: 1, error: 'read-only connection unavailable' });
  await until(() => Boolean(engine.get(run.id).mrStatus?.error));
  const fresh = engine.get(run.id);
  assert.equal(fresh.mrStatus.state, 'opened');
  assert.equal(fresh.mrStatus.checkedAt, checkedAt);
  assert.equal(fresh.mrStatus.refreshing, false);
  assert.match(fresh.mrStatus.error, /connection unavailable/);
  assert.equal(fresh.status, 'paused');
});

test('late MR results cannot replace state for another MR or restore the MR invalidated by rework', async t => {
  const { engine, store, runner, create, workspacePath } = await setup(t);
  const run = await create();
  await engine.refreshMrStatus(run.id);
  await until(() => runner.calls.length === 1);
  const changed = engine.get(run.id); changed.outputs.mergeRequestUrl = SECOND_MR_URL; store.saveRun(changed);
  runner.finish(0);
  await until(() => !engine.statusActive);
  assert.ok(engine.get(run.id).mrStatus?.url !== MR_URL || engine.get(run.id).mrStatus?.state !== 'merged');

  execFileSync('git', ['init', '-b', 'feature/original', workspacePath], { stdio: 'ignore' });
  const restored = engine.get(run.id); restored.outputs.mergeRequestUrl = MR_URL; store.saveRun(restored);
  await engine.refreshMrStatus(run.id, { force: true });
  await until(() => runner.calls.length === 2);
  await engine.control(run.id, { action: 'return_to_develop', text: '根据验证意见修复。' });
  runner.finish(1);
  await until(() => runner.calls.length === 3);
  assert.equal(runner.calls[2].step.id, 'develop');
  const reworking = engine.get(run.id);
  assert.equal(reworking.outputs.mergeRequestUrl, undefined);
  assert.ok(!reworking.mrStatus || reworking.mrStatus.state !== 'merged');
  runner.finish(2, result());
  await until(() => !engine.active);
});

test('status queries and business work share one runner, with queued business work taking priority', async t => {
  const { engine, runner, create } = await setup(t);
  const first = await create(false), second = await create(false), watched = await create();
  await engine.control(first.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  await engine.refreshMrStatus(watched.id);
  await engine.control(second.id, { action: 'start' });
  assert.equal(runner.calls.length, 1);
  runner.finish(0, result());
  await until(() => runner.calls.length === 2);
  assert.equal(runner.calls[1].run.id, second.id);
  assert.equal(runner.calls[1].step.id, 'clarify');
  runner.finish(1, result());
  await until(() => runner.calls.length === 3);
  assert.equal(runner.calls[2].step.id, 'mr-status');
  await engine.control(first.id, { action: 'resume' });
  assert.equal(runner.calls.length, 3);
  runner.finish(2);
  await until(() => runner.calls.length === 4);
  assert.equal(runner.calls[3].run.id, first.id);
  runner.finish(3, result());
  await until(() => !engine.active && !engine.statusActive);
});

test('shutdown cancels a status probe without interrupting the paused business step', async t => {
  const { engine, runner, create } = await setup(t);
  const run = await create();
  const before = engine.get(run.id);
  await engine.refreshMrStatus(run.id);
  await until(() => runner.calls.length === 1);
  await engine.shutdown();
  const fresh = engine.get(run.id);
  assert.equal(runner.calls[0].canceled, true);
  assert.equal(fresh.status, 'paused');
  assert.equal(fresh.currentStepId, before.currentStepId);
  assert.equal(fresh.sessionId, before.sessionId);
  assert.deepEqual(fresh.steps, before.steps);
  assert.equal(fresh.mrStatus?.refreshing, false);
});

test('restarting clears an abandoned status refresh without changing the workflow pause point', async t => {
  const { engine, store, runner, create } = await setup(t);
  const run = await create();
  const staged = engine.get(run.id);
  staged.mrStatus = { url: MR_URL, state: 'opened', refreshing: true, checkedAt: '2026-12-10T01:00:00.000Z' };
  store.saveRun(staged);
  const recovered = new WorkflowEngine({ store, runner });
  await recovered.init();
  const fresh = recovered.get(run.id);
  assert.equal(fresh.mrStatus.refreshing, false);
  assert.equal(fresh.mrStatus.state, 'opened');
  assert.ok(fresh.mrStatus.error);
  assert.equal(fresh.status, 'paused');
  assert.equal(fresh.currentStepId, 'changelog');
  assert.equal(runner.calls.length, 0);
});

test('HTTP MR refresh uses same-origin token protection and returns before the probe finishes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-mr-status-http-'));
  const runner = new StubRunner();
  const app = await createApplication({ dataDir: directory, runner });
  t.after(async () => { await app.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const created = await app.engine.create({ title: 'MR 状态接口', description: '接口查询', workspacePath: directory, options: { confirmSteps: false, autoContinue: false } });
  const run = app.engine.get(created.id); run.status = 'paused'; run.outputs.mergeRequestUrl = MR_URL; app.store.saveRun(run);
  const endpoint = `${base}/api/runs/${run.id}/mr-status`;
  const { token } = await (await fetch(`${base}/api/session`)).json();
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-token': token, origin: 'https://foreign.example' }, body: '{}' })).status, 403);
  const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-token': token }, body: JSON.stringify({ force: true }) });
  assert.equal(response.status, 202);
  const syncing = await response.json();
  assert.equal(syncing.id, run.id);
  assert.equal(syncing.status, 'paused');
  assert.equal(syncing.mrStatus.refreshing, true);
  await until(() => runner.calls.length === 1);
  runner.finish(0);
  await until(() => app.engine.get(run.id).mrStatus?.state === 'merged');
});
