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

async function revisionFixture(t, status = 'awaiting_input') {
  const fixtureData = await fixture(t);
  const { engine, store, create, workspacePath } = fixtureData;
  execFileSync('git', ['init', '-b', 'feature/original-requirement', workspacePath], { stdio: 'ignore' });
  const created = await create();
  const run = engine.get(created.id);
  run.status = status;
  run.currentStepId = 'test-writeback';
  run.sessionId = 'original-session';
  run.outputs = {
    branch: 'feature/original-requirement', headSha: 'old-head', mergeRequestUrl: 'https://git.example/mr/1',
    ciUrl: 'https://ci.example/old', releaseFlowId: 'old-flow', moduleName: 'old-module',
    'test-writebackConfirmed': 'old-test-pass', 'prod-writebackConfirmed': 'old-prod-pass',
  };
  const currentIndex = run.steps.findIndex(step => step.id === run.currentStepId);
  for (const [index, step] of run.steps.entries()) {
    if (step.status === 'skipped') continue;
    if (status === 'completed' || index < currentIndex) {
      step.status = 'succeeded';
      step.result = turn('completed', { summary: `old-proof-${step.id}` });
      step.summary = step.result.summary;
      step.attempts.push({ id: `old-${step.id}`, number: 1, status: 'succeeded', result: step.result });
    }
  }
  run.checkpoint = { stepId: 'test-writeback', kind: 'verify', digest: 'old-confirmation' };
  run.approval = { stepId: 'changelog', digest: 'old-approval' };
  run.pendingInput = { stepId: 'test-writeback', text: 'old-input' };
  store.saveRun(run);
  return { ...fixtureData, run };
}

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
  const create = extra => {
    const { options, ...rest } = extra || {};
    return engine.create({
      title: '需求列表支持团队筛选',
      description: '增加团队筛选并明确空状态。',
      workspacePath,
      ...rest,
      options: { confirmSteps: false, autoContinue: false, mergeBack: false, ...(options || {}) },
    });
  };
  return { directory, workspacePath, store, engine, runner, create };
}

test('return to development preserves branch, session and history while invalidating downstream evidence', async t => {
  const { engine, store, runner, run } = await revisionFixture(t);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await engine.control(run.id, { action: 'return_to_develop', text: '筛选结果不正确，请按附件修复。', attachments: [
    { name: '复现步骤.txt', mediaType: 'text/plain', dataBase64: Buffer.from('选择团队后结果为空').toString('base64') },
    { name: '问题截图.png', mediaType: 'image/png', dataBase64: png },
  ] });
  await until(() => runner.calls.length === 1);
  const next = engine.get(run.id);
  assert.equal(next.currentStepId, 'develop');
  assert.equal(next.outputs.branch, run.outputs.branch);
  assert.equal(next.sessionId, 'original-session');
  assert.equal(next.steps.find(step => step.id === 'branch').status, 'succeeded');
  assert.equal(next.steps.find(step => step.id === 'test-config').status, 'skipped');
  assert.equal(next.steps.find(step => step.id === 'push').status, 'pending');
  assert.equal(next.steps.find(step => step.id === 'push').result, undefined);
  assert.equal(next.steps.find(step => step.id === 'push').attempts[0].result.summary, 'old-proof-push');
  assert.equal(next.steps.find(step => step.id === 'develop').attempts.length, 2);
  for (const key of ['headSha', 'mergeRequestUrl', 'ciUrl', 'releaseFlowId', 'moduleName', 'test-writebackConfirmed', 'prod-writebackConfirmed']) assert.equal(next.outputs[key], undefined);
  assert.equal(next.checkpoint, null);
  assert.equal(next.approval, null);
  assert.equal(next.revisions[0].previousOutputs.mergeRequestUrl, run.outputs.mergeRequestUrl);
  assert.equal(next.revisions[0].attachmentIds.length, 2);
  assert.equal(next.attachments[0].source, 'revision');
  assert.equal(store.readAttachment(run.id, next.attachments[0].id).buffer.toString(), '选择团队后结果为空');
  assert.equal(runner.calls[0].sessionId, 'original-session');
  assert.match(runner.calls[0].prompt, /筛选结果不正确/);
  assert.match(runner.calls[0].prompt, /复现步骤.txt/);
  assert.match(runner.calls[0].prompt, /原 MR 已合并或关闭/);
  assert.doesNotMatch(runner.calls[0].prompt, /old-proof-push/);
  await assert.rejects(engine.control(run.id, { action: 'answer', digest: 'old-confirmation', text: '通过' }), { statusCode: 409 });
  runner.finish(0);
  await until(() => engine.get(run.id).status === 'paused');
  assert.equal(engine.get(run.id).currentStepId, 'local-review');
  assert.equal(store.events(run.id).filter(event => event.type === 'development.returned').length, 1);
});

test('completed runs can return with an attachment only and revision feedback survives restart and retry', async t => {
  const { engine, store, runner, run } = await revisionFixture(t, 'completed');
  await engine.control(run.id, { action: 'return_to_develop', attachments: [{ name: '复现.md', mediaType: 'text/markdown', dataBase64: Buffer.from('请修复空状态').toString('base64') }] });
  await until(() => runner.calls.length === 1);
  runner.finish(0, null, { exitCode: 1, error: 'transport failed' });
  await until(() => engine.get(run.id).status === 'failed' && !engine.active);
  const recovered = new WorkflowEngine({ store, runner });
  await recovered.init();
  await recovered.control(run.id, { action: 'retry' });
  await until(() => runner.calls.length === 2);
  assert.match(runner.calls[1].prompt, /复现.md/);
  assert.match(runner.calls[1].prompt, /最新一轮修改意见及其附件/);
  assert.equal(recovered.get(run.id).revisions.length, 1);
  assert.equal(recovered.get(run.id).outputs.branch, run.outputs.branch);
  runner.finish(1);
  await until(() => !recovered.active);
});

test('invalid return requests never clear existing confirmations or queue work', async t => {
  const { engine, store, runner, run } = await revisionFixture(t);
  await assert.rejects(engine.control(run.id, { action: 'return_to_develop', text: '  ' }), { statusCode: 400 });
  await assert.rejects(engine.control(run.id, { action: 'return_to_develop', text: '修复', attachments: [{ name: 'bad.png', mediaType: 'image/png', dataBase64: Buffer.from('fake image').toString('base64') }] }), { statusCode: 400 });
  assert.equal(engine.get(run.id).checkpoint.digest, 'old-confirmation');
  for (const status of ['draft', 'running', 'queued', 'canceled']) {
    const changed = engine.get(run.id); changed.status = status; store.saveRun(changed);
    await assert.rejects(engine.control(run.id, { action: 'return_to_develop', text: '修复' }), { statusCode: 409 });
  }
  const archived = engine.get(run.id); archived.status = 'paused'; archived.archived = true; store.saveRun(archived);
  await assert.rejects(engine.control(run.id, { action: 'return_to_develop', text: '修复' }), { statusCode: 409 });
  archived.archived = false; archived.steps.find(step => step.id === 'develop').status = 'pending'; store.saveRun(archived);
  await assert.rejects(engine.control(run.id, { action: 'return_to_develop', text: '修复' }), { statusCode: 409 });
  assert.equal(runner.calls.length, 0);
  assert.equal(engine.get(run.id).revisions, undefined);
});

test('return waits for a paused process to settle and rejects duplicate submissions', async t => {
  const { engine, store, runner, run } = await revisionFixture(t);
  const staged = engine.get(run.id); staged.status = 'draft'; staged.currentStepId = 'remote-review'; staged.steps.find(step => step.id === 'remote-review').status = 'pending'; store.saveRun(staged);
  await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  await engine.control(run.id, { action: 'pause' });
  await assert.rejects(engine.control(run.id, { action: 'return_to_develop', text: '修复' }), /正在停止/);
  runner.finish(0);
  await until(() => !engine.active);
  await engine.control(run.id, { action: 'return_to_develop', text: '按评审意见修复' });
  await assert.rejects(engine.control(run.id, { action: 'return_to_develop', text: '重复提交' }), { statusCode: 409 });
  await until(() => runner.calls.length === 2);
  assert.equal(engine.get(run.id).revisions.length, 1);
  runner.finish(1);
  await until(() => !engine.active);
});

test('return during asynchronous startup never launches the obsolete downstream step', async t => {
  const { engine, store, runner, run } = await revisionFixture(t);
  const staged = engine.get(run.id);
  staged.status = 'draft'; staged.currentStepId = 'remote-review';
  staged.steps.find(step => step.id === 'remote-review').status = 'pending';
  store.saveRun(staged);
  await engine.control(run.id, { action: 'start' });
  assert.equal(engine.draining, true);
  assert.equal(engine.active, null);
  await engine.control(run.id, { action: 'pause' });
  await engine.control(run.id, { action: 'return_to_develop', text: '必须先修改再重新评审' });
  await until(() => runner.calls.length === 1);
  assert.equal(runner.calls[0].step.id, 'develop');
  assert.equal(engine.get(run.id).currentStepId, 'develop');
  runner.finish(0);
  await until(() => !engine.active);
});

test('the original source branch is retained even when later node outputs name a release branch', async t => {
  const { engine, store, runner, run } = await revisionFixture(t);
  await engine.control(run.id, { action: 'return_to_develop', text: '第一轮修改' });
  await until(() => runner.calls.length === 1);
  runner.finish(0);
  await until(() => engine.get(run.id).status === 'paused' && !engine.active);
  const developed = engine.get(run.id);
  assert.equal(developed.sourceContext.branch, 'feature/original-requirement');
  delete developed.developmentContext;
  developed.outputs.branch = 'release_20261210';
  store.saveRun(developed);
  await engine.control(run.id, { action: 'return_to_develop', text: '第二轮仍在原分支修复' });
  await until(() => runner.calls.length === 2);
  assert.equal(runner.calls[1].step.id, 'develop');
  assert.equal(engine.get(run.id).outputs.branch, 'feature/original-requirement');
  assert.equal(engine.get(run.id).revisions.length, 2);
  runner.finish(1);
  await until(() => !engine.active);
});

test('rework rejects another current branch, reported branch, and branch switches during development', async t => {
  const { engine, runner, run, workspacePath } = await revisionFixture(t);
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/other'], { cwd: workspacePath });
  await engine.control(run.id, { action: 'return_to_develop', text: '意见必须保留到切回原分支后' });
  await until(() => engine.get(run.id).status === 'awaiting_input');
  assert.equal(runner.calls.length, 0);
  assert.equal(engine.get(run.id).outputs.branch, run.outputs.branch);
  execFileSync('git', ['symbolic-ref', 'HEAD', `refs/heads/${run.outputs.branch}`], { cwd: workspacePath });
  await engine.control(run.id, { action: 'answer', text: '已切回原分支' });
  await until(() => runner.calls.length === 1);
  assert.match(runner.calls[0].prompt, /意见必须保留到切回原分支后/);
  runner.finish(0, turn('completed', { outputs: { branch: 'feature/other' } }));
  await until(() => engine.get(run.id).status === 'failed' && !engine.active);
  assert.equal(engine.get(run.id).outputs.branch, run.outputs.branch);
  await engine.control(run.id, { action: 'retry' });
  await until(() => runner.calls.length === 2);
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/other'], { cwd: workspacePath });
  runner.finish(1);
  await until(() => engine.get(run.id).status === 'failed' && !engine.active);
  assert.match(engine.get(run.id).steps.find(step => step.id === 'develop').attempts.at(-1).error, /分支与原需求分支不一致/);
});

async function mrRetryFixture(t, status = 'awaiting_input') {
  const data = await fixture(t);
  const run = await data.create();
  const staged = data.engine.get(run.id);
  staged.status = status; staged.currentStepId = 'mr'; staged.sessionId = 'mr-session';
  const index = staged.steps.findIndex(step => step.id === 'mr');
  for (const step of staged.steps.slice(0, index)) if (step.status !== 'skipped') step.status = 'succeeded';
  const mr = staged.steps[index];
  mr.status = status === 'awaiting_input' ? 'awaiting_input' : status;
  mr.summary = '旧推荐分支';
  mr.result = turn('needs_input', { summary: '推荐目标分支：release_20261209', confirmationRequired: true });
  mr.attempts.push({ id: 'old-mr-attempt', number: 1, status: 'awaiting_input', result: mr.result });
  staged.checkpoint = { kind: 'approval', stepId: 'mr', digest: 'old-mr-digest', preview: 'release_20261209' };
  staged.approval = { stepId: 'mr', digest: 'old-approved', targetBranch: 'release_20261209' };
  staged.pendingInput = { stepId: 'mr', action: 'approve', text: 'release_20261209' };
  data.store.saveRun(staged);
  return { ...data, run: staged };
}

test('MR retry refreshes discovery without reusing approval, then requires the new branch confirmation', async t => {
  const { engine, runner, run } = await mrRetryFixture(t);
  const before = engine.get(run.id);
  await engine.control(run.id, { action: 'retry', stepId: 'mr', digest: 'old-mr-digest' });
  await until(() => runner.calls.length === 1);
  const retried = engine.get(run.id);
  assert.equal(retried.currentStepId, 'mr');
  assert.equal(retried.checkpoint, null);
  assert.equal(retried.approval, null);
  assert.equal(retried.steps.find(step => step.id === 'mr').attempts.length, 2);
  assert.deepEqual(retried.steps.find(step => step.id === 'push'), before.steps.find(step => step.id === 'push'));
  assert.equal(runner.calls[0].sessionId, 'mr-session');
  assert.match(runner.calls[0].prompt, /重试尚未授权创建或更新 MR/);
  assert.doesNotMatch(runner.calls[0].prompt, /本轮用户已确认以下确切预览/);
  await assert.rejects(engine.control(run.id, { action: 'retry', stepId: 'mr' }), { statusCode: 409 });
  runner.finish(0, turn('needs_input', { summary: '推荐目标分支：release_20261210', confirmationRequired: true }));
  await until(() => engine.get(run.id).status === 'awaiting_input' && !engine.active);
  const fresh = engine.get(run.id).checkpoint;
  assert.notEqual(fresh.digest, 'old-mr-digest');
  await assert.rejects(engine.control(run.id, { action: 'approve', digest: 'old-mr-digest' }), { statusCode: 409 });
  await engine.control(run.id, { action: 'approve', digest: fresh.digest, text: 'release_20261210' });
  await until(() => runner.calls.length === 2);
  assert.match(runner.calls[1].prompt, /本轮用户已确认以下确切预览/);
  assert.match(runner.calls[1].prompt, /release_20261210/);
  runner.finish(1);
  await until(() => engine.get(run.id).status === 'paused' && !engine.active);
  assert.equal(engine.get(run.id).currentStepId, 'remote-review');
});

test('MR retries support paused, failed and interrupted states and preserve earlier attempt evidence', async t => {
  for (const status of ['paused', 'failed', 'interrupted']) {
    const { engine, runner, run } = await mrRetryFixture(t, status);
    await engine.control(run.id, { action: 'retry', stepId: 'mr' });
    await until(() => runner.calls.length === 1);
    assert.equal(engine.get(run.id).steps.find(step => step.id === 'mr').attempts[0].result.summary, '推荐目标分支：release_20261209');
    assert.equal(engine.get(run.id).approval, null);
    runner.finish(0, turn('needs_input', { summary: '重新确认目标分支', confirmationRequired: true }));
    await until(() => !engine.active);
  }
});

test('MR retry rejects stale checkpoints, settled steps and other current steps without mutation', async t => {
  const { engine, store, runner, run } = await mrRetryFixture(t);
  await assert.rejects(engine.control(run.id, { action: 'retry', stepId: 'mr', digest: 'stale' }), { statusCode: 409 });
  for (const status of ['running', 'queued', 'completed', 'canceled', 'draft']) {
    const changed = engine.get(run.id); changed.status = status; store.saveRun(changed);
    await assert.rejects(engine.control(run.id, { action: 'retry', stepId: 'mr' }), { statusCode: 409 });
  }
  const changed = engine.get(run.id); changed.status = 'paused'; changed.archived = true; store.saveRun(changed);
  await assert.rejects(engine.control(run.id, { action: 'retry', stepId: 'mr' }), { statusCode: 409 });
  changed.archived = false; changed.steps.find(step => step.id === 'mr').status = 'succeeded'; store.saveRun(changed);
  await assert.rejects(engine.control(run.id, { action: 'retry', stepId: 'mr' }), { statusCode: 409 });
  changed.currentStepId = 'remote-review'; changed.status = 'failed'; store.saveRun(changed);
  await assert.rejects(engine.control(run.id, { action: 'retry', stepId: 'mr' }), { statusCode: 409 });
  assert.equal(runner.calls.length, 0);
  assert.equal(engine.get(run.id).checkpoint.digest, 'old-mr-digest');
});

test('CI reports each observed result and pauses before downstream writes even with automatic continuation', async t => {
  for (const conclusion of ['CI 通过', 'CI 失败', 'CI 进行中', 'CI 状态未知']) {
    const { engine, store, runner, create } = await fixture(t);
    const run = await create({ options: { autoContinue: true } });
    const staged = engine.get(run.id);
    const index = staged.steps.findIndex(step => step.id === 'ci');
    for (const step of staged.steps.slice(0, index)) if (step.status !== 'skipped') step.status = 'succeeded';
    staged.currentStepId = 'ci'; store.saveRun(staged);
    await engine.control(run.id, { action: 'start' });
    await until(() => runner.calls.length === 1);
    assert.equal(runner.calls[0].step.name, 'CI 检查结果');
    assert.ok(!runner.calls[0].step.skillPaths.some(skill => skill.includes('gongfeng-merge-mr')));
    assert.match(runner.calls[0].prompt, /禁止调用任何 MR 合并、自动合并、定时合并或批准接口/);
    assert.match(runner.calls[0].prompt, /旧会话、历史记录/);
    runner.finish(0, turn('completed', { summary: conclusion, details: '当前源提交 SHA：current-sha，检查链接：https://ci.example/current' }));
    await until(() => engine.get(run.id).status === 'paused' && !engine.active);
    const checked = engine.get(run.id);
    assert.equal(checked.currentStepId, 'changelog');
    assert.equal(checked.steps.find(step => step.id === 'ci').result.summary, conclusion);
    assert.equal(checked.steps.find(step => step.id === 'changelog').status, 'pending');
    assert.equal(runner.calls.length, 1);
    assert.match(store.events(run.id).at(-1).message, /CI 检查结果已保存/);
  }
});

test('existing CI steps migrate their names and remove the automatic merge skill on restart', async t => {
  const { engine, store, runner, create } = await fixture(t);
  const run = await create();
  const staged = engine.get(run.id);
  staged.status = 'paused'; staged.currentStepId = 'ci';
  const ci = staged.steps.find(step => step.id === 'ci');
  ci.name = 'CI 检查与合并'; ci.skillPaths.push('/old/gongfeng-merge-mr/SKILL.md');
  store.saveRun(staged);
  const recovered = new WorkflowEngine({ store, runner }); await recovered.init();
  const migrated = recovered.get(run.id).steps.find(step => step.id === 'ci');
  assert.equal(migrated.name, 'CI 检查结果');
  assert.ok(!migrated.skillPaths.some(skill => skill.includes('gongfeng-merge-mr')));
  assert.equal(recovered.get(run.id).status, 'paused');
  assert.equal(runner.calls.length, 0);
});

test('workflow includes separate test/prod verification writebacks and scoped prompts', () => {
  assert.equal(WORKFLOW_TEMPLATE.length, 17);
  assert.equal(WORKFLOW_TEMPLATE[0].id, 'plan');
  assert.equal(WORKFLOW_TEMPLATE[1].id, 'create');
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
  const run = await create({ options: { confirmSteps: true, createRequirement: true, testConfig: true, prodConfig: true, mergeBack: true, autoContinue: true } });
  await engine.control(run.id, { action: 'start' });
  await until(() => engine.get(run.id).status === 'awaiting_input');
  assert.equal(engine.get(run.id).currentStepId, 'plan');
  assert.equal(engine.get(run.id).checkpoint.kind, 'plan');
  assert.equal(runner.calls.length, 0);
  await engine.control(run.id, {
    action: 'confirm_plan',
    steps: WORKFLOW_TEMPLATE.filter(s => s.id !== 'plan').map(s => s.id),
    digest: engine.get(run.id).checkpoint.digest,
  });
  await until(() => engine.get(run.id).status === 'awaiting_input' && engine.get(run.id).currentStepId === 'mr');
  assert.equal(engine.get(run.id).checkpoint.kind, 'approval');
  assert.equal(runner.calls.length, 8);
  await engine.control(run.id, { action: 'approve', digest: engine.get(run.id).checkpoint.digest });
  await until(() => engine.get(run.id).status === 'paused' && engine.get(run.id).currentStepId === 'changelog');
  assert.equal(runner.calls.length, 11);
  assert.equal(engine.get(run.id).steps.find(step => step.id === 'ci').status, 'succeeded');
  await engine.control(run.id, { action: 'resume' });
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

test('plan step confirms workflow steps before creation and remembers user habits across runs', async t => {
  const { engine, runner, store } = await fixture(t);
  const first = await engine.create({ input: '优化列表筛选交互' });
  assert.equal(first.currentStepId, 'plan');
  await engine.control(first.id, { action: 'start' });
  await until(() => engine.get(first.id).status === 'awaiting_input');
  const firstCp = engine.get(first.id).checkpoint;
  assert.equal(firstCp.kind, 'plan');
  assert.equal(firstCp.habitApplied, false);
  assert.equal(runner.calls.length, 0);
  assert.ok(firstCp.selectedSteps.includes('create'));
  assert.ok(firstCp.selectedSteps.includes('local-review'));

  // User skips local-review and enables test-config, remembering habit
  const chosen = ['create', 'clarify', 'branch', 'develop', 'test-config', 'push', 'mr', 'remote-review', 'ci', 'changelog', 'test-writeback', 'prod-writeback', 'tapd'];
  await engine.control(first.id, { action: 'confirm_plan', steps: chosen, rememberHabit: true, digest: firstCp.digest });
  await until(() => runner.calls.length === 1);
  const updatedFirst = engine.get(first.id);
  assert.equal(updatedFirst.steps.find(s => s.id === 'plan').status, 'succeeded');
  assert.equal(updatedFirst.steps.find(s => s.id === 'local-review').status, 'skipped');
  assert.equal(updatedFirst.steps.find(s => s.id === 'test-config').status, 'pending');
  assert.equal(runner.calls[0].step.id, 'create');
  const prefs = store.getStepPreferences();
  assert.equal(prefs.usageCount, 1);
  assert.deepEqual(prefs.lastSelected, chosen);
  await engine.control(first.id, { action: 'pause' });
  runner.finish(0);
  await until(() => !engine.active);

  // Second run automatically pre-selects according to saved habits
  const second = await engine.create({ input: '支持导出报表' });
  await engine.control(second.id, { action: 'start' });
  await until(() => engine.get(second.id).status === 'awaiting_input');
  const secondCp = engine.get(second.id).checkpoint;
  assert.equal(secondCp.kind, 'plan');
  assert.equal(secondCp.habitApplied, true);
  assert.equal(secondCp.habitUsageCount, 1);
  assert.ok(secondCp.selectedSteps.includes('test-config'));
  assert.ok(!secondCp.selectedSteps.includes('local-review'));

  // Third run with TAPD link defaults create unchecked while preserving other habits
  const third = await engine.create({ input: 'https://tapd.woa.com/tapd_fe/70109583/story/detail/1070109583136198014' });
  await engine.control(third.id, { action: 'start' });
  await until(() => engine.get(third.id).status === 'awaiting_input');
  const thirdCp = engine.get(third.id).checkpoint;
  assert.equal(thirdCp.habitApplied, true);
  assert.ok(!thirdCp.selectedSteps.includes('create'));
  assert.ok(thirdCp.selectedSteps.includes('test-config'));
  assert.ok(!thirdCp.selectedSteps.includes('local-review'));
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

test('set_smurfs_cookie keeps cookie strictly in memory, passes SMURFS_COOKIE only to Smurfs steps, and never persists it', async t => {
  const { engine, runner, create, store } = await fixture(t);
  const run = await create();
  const staged = engine.get(run.id);
  const changelogIndex = WORKFLOW_TEMPLATE.findIndex(x => x.id === 'changelog');
  for (const step of staged.steps) if (WORKFLOW_TEMPLATE.findIndex(x => x.id === step.id) < changelogIndex) step.status = 'succeeded';
  staged.currentStepId = 'changelog';
  store.saveRun(staged);

  assert.equal(engine.get(run.id).smurfsAuthReady, false);
  const updated = await engine.control(run.id, { action: 'set_smurfs_cookie', cookie: 'Cookie: session_id=secret-smurfs-cookie-9988; user=baciiipan' });
  assert.equal(updated.smurfsAuthReady, true);

  // Verify raw disk files never contain the cookie secret
  const runJsonText = fs.readFileSync(path.join(store.runDir(run.id), 'run.json'), 'utf8');
  const eventsText = fs.readFileSync(path.join(store.runDir(run.id), 'events.jsonl'), 'utf8');
  assert.ok(!runJsonText.includes('secret-smurfs-cookie-9988'));
  assert.ok(!eventsText.includes('secret-smurfs-cookie-9988'));

  // Starting changelog forwards stripped SMURFS_COOKIE via env without embedding it in prompt
  await engine.control(run.id, { action: 'start' });
  await until(() => runner.calls.length === 1);
  assert.equal(runner.calls[0].env?.SMURFS_COOKIE, 'session_id=secret-smurfs-cookie-9988; user=baciiipan');
  assert.ok(!runner.calls[0].prompt.includes('secret-smurfs-cookie-9988'));
  assert.match(runner.calls[0].prompt, /"smurfsAuthReady": true/);
  runner.finish(0, turn('needs_input', { confirmationRequired: false, summary: 'Cookie 已失效' }));
  await until(() => engine.get(run.id).status === 'awaiting_input');

  // Updating cookie with resume=true immediately resumes awaiting changelog step
  await engine.control(run.id, { action: 'set_smurfs_cookie', cookie: 'session_id=fresh-cookie-2026', resume: true });
  await until(() => runner.calls.length === 2);
  assert.equal(runner.calls[1].env?.SMURFS_COOKIE, 'session_id=fresh-cookie-2026');
  await engine.control(run.id, { action: 'pause' });
  runner.finish(1);
  await until(() => !engine.active);

  // Clearing removes it from memory
  const cleared = await engine.control(run.id, { action: 'set_smurfs_cookie', clear: true });
  assert.equal(cleared.smurfsAuthReady, false);
});
