import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FileStore } from '../server/store.mjs';
import { WorkflowEngine } from '../server/engine.mjs';
import { WORKFLOW_TEMPLATE, buildPrompt } from '../server/workflow.mjs';

const turn = (status = 'completed', overrides = {}) => ({
  status, summary: '真实测试执行结果', details: '已保留检查证据。', questions: [], artifacts: [], evidence: [],
  outputs: { workspacePath: '', branch: '', headSha: '', tapdUrl: '', mergeRequestUrl: '', ciUrl: '', releaseFlowId: '', moduleName: '', title: '', description: '', testUrl: '', prodUrl: '', requiredSteps: [] },
  confirmationRequired: false, ...overrides,
});

class StubRunner {
  calls = [];
  execute(input) {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const call = { ...input, resolve, canceled: false };
    this.calls.push(call);
    return { promise, cancel() { call.canceled = true; } };
  }
  finish(index, result = turn(), overrides = {}) { this.calls[index].resolve({ exitCode: 0, sessionId: 'session-1', result, ...overrides }); }
}

async function until(predicate, message = 'condition') {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function fixture(t, runner = new StubRunner()) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-engine-'));
  const workspacePath = path.join(directory, 'repo'); fs.mkdirSync(workspacePath);
  const store = new FileStore({ dataDir: path.join(directory, 'data') });
  const engine = new WorkflowEngine({ store, runner });
  await engine.init();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const create = extra => engine.create({ title: '需求列表支持团队筛选', description: '增加团队筛选并明确空状态。', workspacePath, options: { autoContinue: false, mergeBack: false }, ...extra });
  return { directory, workspacePath, store, engine, runner, create };
}

test('workflow includes separate test/prod verification writebacks and scoped prompts', () => {
  assert.equal(WORKFLOW_TEMPLATE.length, 16);
  for (const removed of ['selftest', 'test-verify', 'prod-verify']) {
    assert.equal(WORKFLOW_TEMPLATE.find(x => x.id === removed), undefined);
  }
  assert.deepEqual(WORKFLOW_TEMPLATE.filter(x => /writeback/.test(x.id)).map(x => x.id), ['test-writeback', 'prod-writeback']);
  const run = { id: 'run', title: 'T', description: 'D', workspacePath: '/repo', options: {} };
  const testPrompt = buildPrompt({ run, step: WORKFLOW_TEMPLATE.find(x => x.id === 'test-writeback') });
  assert.match(testPrompt, /updateMrTestVerify/);
  assert.match(testPrompt, /testVerifyStatus/);
  const prodPrompt = buildPrompt({ run, step: WORKFLOW_TEMPLATE.find(x => x.id === 'prod-writeback') });
  assert.match(prodPrompt, /updateMergeRequest/);
  assert.match(prodPrompt, /changeInfo/);
  assert.notEqual(testPrompt, prodPrompt);
  assert.match(buildPrompt({ run, step: WORKFLOW_TEMPLATE.find(x => x.id === 'create') }), /TAPD MCP/);
  const mrIndex = WORKFLOW_TEMPLATE.findIndex(x => x.id === 'mr');
  const remoteReviewIndex = WORKFLOW_TEMPLATE.findIndex(x => x.id === 'remote-review');
  const ciIndex = WORKFLOW_TEMPLATE.findIndex(x => x.id === 'ci');
  assert.equal(remoteReviewIndex, mrIndex + 1);
  assert.equal(ciIndex, remoteReviewIndex + 1);
  assert.equal(WORKFLOW_TEMPLATE[remoteReviewIndex].group, '发布准备');
  const localReview = WORKFLOW_TEMPLATE.find(x => x.id === 'local-review');
  assert.ok(localReview.skillPaths.some(p => p.endsWith('/agy-review/SKILL.md')));
  assert.match(buildPrompt({ run, step: localReview }), /agy-review/);
  assert.match(buildPrompt({ run, step: WORKFLOW_TEMPLATE.find(x => x.id === 'mr') }), /确认性步骤/);
});

test('history switching does not change running work and global scheduler serializes requirements', async t => {
  const { engine, runner, create } = await fixture(t);
  const first = await create(); const second = await create({ title: '第二个需求' });
  await engine.control(first.id, { action: 'start' });
  await engine.control(second.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  assert.equal(engine.get(second.id).status, 'queued');
  assert.equal(engine.get(first.id).status, 'running');
  assert.equal(engine.list({ query: '第二个' })[0].id, second.id);
  assert.equal(runner.calls[0].canceled, false);
  runner.calls[0].onEvent({ type: 'system', rawType: 'thread.started', detail: { sessionId: 'live-session' }, message: 'session' });
  assert.equal(engine.get(first.id).sessionId, 'live-session');
  runner.finish(0);
  await until(() => runner.calls.length === 2);
  assert.equal(engine.get(first.id).status, 'paused');
  assert.equal(engine.get(first.id).steps.find(x => x.id === 'clarify').status, 'succeeded');
  assert.equal(runner.calls[1].run.id, second.id);
  runner.finish(1);
  await until(() => !engine.active);
});

test('pause followed immediately by resume ignores stale completed result and resumes captured session', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create(); await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  await engine.control(run.id, { action: 'pause' });
  assert.equal(runner.calls[0].canceled, true);
  await engine.control(run.id, { action: 'resume' });
  runner.finish(0, turn(), { sessionId: 'paused-session' });
  await until(() => runner.calls.length === 2);
  const fresh = engine.get(run.id);
  assert.equal(fresh.currentStepId, 'clarify');
  assert.equal(fresh.steps.find(x => x.id === 'clarify').attempts[0].status, 'paused');
  assert.equal(runner.calls[1].sessionId, 'paused-session');
  assert.match(runner.calls[1].prompt, /禁止盲目重放/);
  runner.finish(1);
  await until(() => !engine.active);
});

test('nonzero CLI exit is failed even when a result claims completion; retry is another attempt', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create(); await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  runner.finish(0, turn(), { exitCode: 2, error: 'transport failed' });
  await until(() => engine.get(run.id).status === 'failed');
  assert.equal(engine.get(run.id).currentStepId, 'clarify');
  await engine.control(run.id, { action: 'retry' });
  await until(() => runner.calls.length === 2);
  assert.equal(runner.calls[1].step.attempts.length, 2);
  runner.finish(1);
  await until(() => !engine.active);
});

test('full preview digest rejects stale approval and confirmation continues the same step', async t => {
  const { engine, runner, create, store } = await fixture(t);
  const run = await create();
  const staged = engine.get(run.id);
  const changelogIndex = WORKFLOW_TEMPLATE.findIndex(x => x.id === 'changelog');
  for (const step of staged.steps) if (WORKFLOW_TEMPLATE.findIndex(x => x.id === step.id) < changelogIndex) step.status = 'succeeded';
  staged.currentStepId = 'changelog'; store.saveRun(staged);
  await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  runner.finish(0, turn('needs_input', { confirmationRequired: true, summary: '请确认完整预览', details: '完整 changeInfo 内容', artifacts: [{ name: 'preview.md', content: '完整预览附件', mediaType: 'text/markdown' }] }));
  await until(() => engine.get(run.id).status === 'awaiting_input');
  const checkpoint = engine.get(run.id).checkpoint;
  assert.equal(checkpoint.kind, 'approval');
  assert.match(checkpoint.preview, /完整预览附件/);
  await assert.rejects(engine.control(run.id, { action: 'approve', digest: 'stale' }), { statusCode: 409 });
  assert.equal(runner.calls.length, 1);
  await engine.control(run.id, { action: 'approve', digest: checkpoint.digest });
  await until(() => runner.calls.length === 2);
  assert.equal(runner.calls[1].step.id, 'changelog');
  assert.match(runner.calls[1].prompt, new RegExp(checkpoint.digest));
  assert.match(runner.calls[1].prompt, /完整 changeInfo 内容/);
  runner.finish(1);
  await until(() => engine.get(run.id).status === 'paused');
  assert.equal(engine.get(run.id).currentStepId, 'test-writeback');
  assert.equal(engine.get(run.id).artifacts.length, 1);
});

test('blocked step accepts necessary input without silently skipping it', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create(); await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  runner.finish(0, turn('blocked', { summary: '缺少测试账号', details: '请提供可用测试账号。', questions: ['使用哪个测试账号？'] }));
  await until(() => engine.get(run.id).status === 'awaiting_input');
  assert.equal(engine.get(run.id).checkpoint.kind, 'input');
  await engine.control(run.id, { action: 'answer', text: '使用已登录的本人账号。' });
  await until(() => runner.calls.length === 2);
  assert.match(runner.calls[1].prompt, /使用已登录的本人账号/);
  runner.finish(1);
  await until(() => !engine.active);
});

test('restart marks unfinished work interrupted and never automatically starts a model', async t => {
  const { store, runner, create } = await fixture(t);
  const run = await create();
  const unfinished = store.getRun(run.id); unfinished.status = 'running';
  const step = unfinished.steps.find(x => x.id === 'clarify'); step.status = 'running';
  step.attempts.push({ id: 'old-attempt', status: 'running', startedAt: new Date().toISOString() });
  store.saveRun(unfinished);
  const recovered = new WorkflowEngine({ store, runner }); await recovered.init();
  assert.equal(recovered.get(run.id).status, 'interrupted');
  assert.equal(recovered.get(run.id).steps.find(x => x.id === 'clarify').attempts[0].status, 'interrupted');
  assert.equal(runner.calls.length, 0);
});

test('cancel prevents late completion from advancing and archive preserves evidence', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create(); await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  await engine.control(run.id, { action: 'cancel' }); runner.finish(0);
  await until(() => !engine.active);
  assert.equal(engine.get(run.id).status, 'canceled');
  assert.equal(engine.get(run.id).currentStepId, 'clarify');
  await engine.control(run.id, { action: 'archive' });
  assert.equal(engine.list().length, 0);
  assert.equal(engine.list({ includeArchived: true }).length, 1);
  await engine.control(run.id, { action: 'unarchive' });
  assert.equal(engine.list().length, 1);
});

test('master preflight blocks development before invoking the agent', async t => {
  const { engine, runner, create, store, workspacePath } = await fixture(t);
  execFileSync('git', ['init', '-b', 'master', workspacePath], { stdio: 'ignore' });
  const run = await create(); const staged = store.getRun(run.id);
  for (const step of staged.steps.slice(0, 3)) step.status = 'succeeded';
  staged.currentStepId = 'develop'; store.saveRun(staged);
  await engine.control(run.id, { action: 'start' });
  await until(() => engine.get(run.id).status === 'awaiting_input');
  assert.match(engine.get(run.id).checkpoint.message, /master/);
  assert.equal(runner.calls.length, 0);
});

test('another requirement branch is never silently adopted by a code-edit step', async t => {
  const { engine, runner, create, store, workspacePath } = await fixture(t);
  execFileSync('git', ['init', '-b', 'feature/requirement-b', workspacePath], { stdio: 'ignore' });
  const run = await create(); const staged = store.getRun(run.id);
  for (const step of staged.steps.slice(0, 3)) step.status = 'succeeded';
  staged.currentStepId = 'develop'; staged.outputs.branch = 'feature/requirement-a'; store.saveRun(staged);
  await engine.control(run.id, { action: 'start' });
  await until(() => engine.get(run.id).status === 'awaiting_input');
  assert.match(engine.get(run.id).checkpoint.message, /本需求对应 feature\/requirement-a/);
  assert.equal(engine.get(run.id).outputs.branch, 'feature/requirement-a');
  assert.equal(runner.calls.length, 0);
});

test('shutdown cancels and reaps the active runner and saves recoverable progress', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create(); await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  const shutdown = engine.shutdown();
  assert.equal(runner.calls[0].canceled, true);
  runner.finish(0, null, { wasCanceled: true, exitCode: null });
  await shutdown;
  assert.equal(engine.get(run.id).status, 'interrupted');
  await assert.rejects(engine.control(run.id, { action: 'resume' }), { statusCode: 503 });
});

test('shutdown does not turn an already canceled requirement into resumable work', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create(); await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  await engine.control(run.id, { action: 'cancel' });
  const shutdown = engine.shutdown();
  runner.finish(0, null, { wasCanceled: true, exitCode: null });
  await shutdown;
  assert.equal(engine.get(run.id).status, 'canceled');
});

test('proposal revision is not approval and requests a fresh preview', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create(); await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  runner.finish(0, turn('needs_input', { confirmationRequired: true, details: '原预览', summary: '确认内容' }));
  await until(() => engine.get(run.id).status === 'awaiting_input');
  const checkpoint = engine.get(run.id).checkpoint;
  await engine.control(run.id, { action: 'answer', text: '请修改观测方法后重新展示。', digest: checkpoint.digest });
  await until(() => runner.calls.length === 2);
  assert.equal(engine.get(run.id).approval, null);
  assert.match(runner.calls[1].prompt, /请修改观测方法后重新展示/);
  assert.doesNotMatch(runner.calls[1].prompt, /本轮用户已确认以下确切预览/);
  runner.finish(1, turn('needs_input', { confirmationRequired: true, details: '修订后的预览' }));
  await until(() => engine.get(run.id).status === 'awaiting_input');
  assert.notEqual(engine.get(run.id).checkpoint.digest, checkpoint.digest);
});

test('pause triggered during startup never launches a stale queued attempt', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create();
  engine.on('event', event => {
    if (event.type === 'run.updated' && event.status === 'running') void engine.control(run.id, { action: 'pause' });
  });
  await engine.control(run.id, { action: 'start' });
  await until(() => engine.get(run.id).status === 'paused');
  assert.equal(runner.calls.length, 0);
  assert.equal(engine.get(run.id).steps.find(x => x.id === 'clarify').status, 'paused');
});

test('auto-continue reaches every workflow node and stops for real content confirmation', async t => {
  class AutoRunner extends StubRunner {
    execute(input) {
      const handle = super.execute(input);
      const index = this.calls.length - 1;
      const firstPreview = ['mr', 'changelog'].includes(input.step.id) && input.step.attempts.length === 1;
      queueMicrotask(() => this.finish(index, firstPreview ? turn('needs_input', { confirmationRequired: true, details: input.step.id === 'mr' ? '源分支 feature/workflow-test -> 目标分支 release_20261209' : '完整变更预览', summary: '等待确认' }) : turn()));
      return handle;
    }
  }
  const { engine, runner, create, workspacePath } = await fixture(t, new AutoRunner());
  execFileSync('git', ['init', '-b', 'feature/workflow-test', workspacePath], { stdio: 'ignore' });
  const run = await create({ options: { createRequirement: true, testConfig: true, prodConfig: true, mergeBack: true, autoContinue: true } });
  await engine.control(run.id, { action: 'start' });
  await until(() => engine.get(run.id).status === 'awaiting_input');
  assert.equal(engine.get(run.id).currentStepId, 'mr');
  assert.equal(engine.get(run.id).checkpoint.kind, 'approval');
  assert.equal(runner.calls.length, 8);
  await engine.control(run.id, { action: 'approve', digest: engine.get(run.id).checkpoint.digest });
  await until(() => engine.get(run.id).status === 'awaiting_input' && engine.get(run.id).currentStepId === 'changelog');
  assert.equal(runner.calls.length, 12);
  await engine.control(run.id, { action: 'approve', digest: engine.get(run.id).checkpoint.digest });
  await until(() => engine.get(run.id).status === 'awaiting_input' && engine.get(run.id).currentStepId === 'test-writeback');
  assert.equal(engine.get(run.id).checkpoint.kind, 'verify');
  assert.equal(runner.calls.length, 13);
  await engine.control(run.id, { action: 'answer', choice: 'pass', digest: engine.get(run.id).checkpoint.digest });
  await until(() => engine.get(run.id).status === 'awaiting_input' && engine.get(run.id).currentStepId === 'prod-writeback');
  assert.equal(engine.get(run.id).checkpoint.kind, 'verify');
  assert.match(runner.calls[13].prompt, /测试环境验证通过/);
  assert.equal(runner.calls.length, 15);
  await engine.control(run.id, { action: 'answer', choice: 'pass', digest: engine.get(run.id).checkpoint.digest });
  await until(() => engine.get(run.id).status === 'completed');
  assert.match(runner.calls[15].prompt, /正式环境验证通过/);
  assert.equal(runner.calls.length, 18);
  assert.ok(engine.get(run.id).steps.every(x => x.status === 'succeeded'));
});

test('clarify step is named 需求澄清 and supports human-in-the-loop question list', async t => {
  const { engine, runner, create } = await fixture(t);
  const run = await create();
  const clarify = run.steps.find(step => step.id === 'clarify');
  assert.equal(clarify.name, '需求澄清');
  await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  assert.match(runner.calls[0].prompt, /Human-in-the-Loop/);
  assert.match(runner.calls[0].prompt, /questions/);
  runner.finish(0, turn('needs_input', {
    summary: '需求存在两处待确认细节',
    questions: ['弹窗是否需要支持富文本图片？', '移动端是否同步展示？'],
  }));
  await until(() => engine.get(run.id).status === 'awaiting_input');
  assert.deepEqual(engine.get(run.id).checkpoint.questions, ['弹窗是否需要支持富文本图片？', '移动端是否同步展示？']);
  await engine.control(run.id, { action: 'answer', text: 'Q1: 支持图片\nQ2: 仅桌面端', digest: engine.get(run.id).checkpoint.digest });
  await until(() => runner.calls.length === 2);
  assert.match(runner.calls[1].prompt, /支持图片/);
});

test('manual skip interrupts a running or awaiting step, advances workflow, and supports skipping future pending steps', async t => {
  const { engine, runner, create, store } = await fixture(t);
  const run = await create({ options: { createRequirement: false, autoContinue: true } });

  // Skip a future pending step before reaching it
  await engine.control(run.id, { action: 'skip', stepId: 'branch', reason: '分支已手工就绪' });
  assert.equal(engine.get(run.id).steps.find(s => s.id === 'branch').status, 'skipped');
  assert.equal(engine.get(run.id).currentStepId, 'clarify');

  // Start clarify and manually skip it while running
  await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  const skipping = engine.control(run.id, { action: 'skip', stepId: 'clarify' });
  assert.equal(runner.calls[0].canceled, true);
  runner.finish(0, null, { wasCanceled: true, exitCode: null });
  const afterSkip = await skipping;
  assert.equal(afterSkip.steps.find(s => s.id === 'clarify').status, 'skipped');
  // Since branch was already skipped, workflow should advance directly to develop and run its preflight
  assert.equal(afterSkip.currentStepId, 'develop');
  await until(() => engine.get(run.id).status === 'awaiting_input');
  const events = store.events(run.id);
  assert.ok(events.some(e => e.type === 'step.skipped' && e.stepId === 'clarify'));
});
