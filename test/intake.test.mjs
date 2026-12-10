import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FileStore } from '../server/store.mjs';
import { WorkflowEngine } from '../server/engine.mjs';
import { classifyIntake, parseTapdStoryLink, validateDiscoveredRepository } from '../server/intake.mjs';
import { validateResult } from '../server/runner.mjs';

const tapdUrl = 'https://tapd.woa.com/tapd_fe/70109583/story/detail/1070109583136198014';
const result = (outputs = {}, status = 'completed') => ({
  status, summary: '已核实测试上下文', details: '只用于本地状态机测试。', questions: [], artifacts: [], evidence: [], confirmationRequired: false,
  outputs: { workspacePath: '', branch: '', headSha: '', tapdUrl: '', mergeRequestUrl: '', ciUrl: '', releaseFlowId: '', moduleName: '', title: '', description: '', testUrl: '', prodUrl: '', requiredSteps: [], ...outputs },
});
class Runner {
  calls = [];
  execute(input) {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    this.calls.push({ ...input, resolve });
    return { promise, cancel() { resolve({ exitCode: null, wasCanceled: true }); } };
  }
  finish(value = result()) { this.calls.at(-1).resolve({ exitCode: 0, result: value, sessionId: 'test-session' }); }
}
async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
async function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-intake-'));
  const previousRoot = process.env.FLOW_WORKSPACE_ROOT;
  process.env.FLOW_WORKSPACE_ROOT = directory;
  const store = new FileStore({ dataDir: path.join(directory, 'data') }), runner = new Runner();
  const engine = new WorkflowEngine({ store, runner }); await engine.init();
  t.after(async () => {
    await engine.shutdown();
    if (previousRoot === undefined) delete process.env.FLOW_WORKSPACE_ROOT; else process.env.FLOW_WORKSPACE_ROOT = previousRoot;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, store, runner, engine };
}
const makeRepository = directory => { fs.mkdirSync(directory, { recursive: true }); execFileSync('git', ['init', '-b', 'feature/discovery', directory], { stdio: 'ignore' }); return fs.realpathSync(directory); };

test('single TAPD story link is an existing requirement and does not enable creation', async t => {
  const { engine, store } = await setup(t);
  const run = await engine.create({ input: tapdUrl, options: { createRequirement: true } });
  assert.equal(run.inputMode, 'tapd'); assert.equal(run.input, tapdUrl);
  assert.equal(run.tapdUrl, tapdUrl); assert.equal(run.options.createRequirement, false);
  assert.equal(run.currentStepId, 'plan');
  assert.equal(run.steps.find(step => step.id === 'create').status, 'skipped');
  assert.equal(run.workspaceMode, 'bootstrap'); assert.equal(run.titlePending, true);
  assert.ok(run.workspacePath.startsWith(fs.realpathSync(store.runDir(run.id)) + path.sep));
  assert.ok(fs.statSync(run.workspacePath).isDirectory());
});

test('a description alone creates a private bootstrap and automatically starts with TAPD creation', async t => {
  const { engine } = await setup(t);
  const run = await engine.create({ input: '需求列表支持按团队筛选。切换团队时重置分页。', options: { createRequirement: false } });
  assert.equal(run.inputMode, 'description'); assert.equal(run.options.createRequirement, true);
  assert.equal(run.currentStepId, 'plan');
  assert.equal(run.steps.find(step => step.id === 'create').status, 'pending');
  assert.equal(run.title, '需求列表支持按团队筛选');
  assert.equal(run.workspaceMode, 'bootstrap'); assert.equal(run.automatic, true);
  assert.notEqual(run.workspacePath, path.resolve('.'));
});

test('link recognition rejects unrelated, malformed and ambiguous standalone URLs', () => {
  for (const input of ['https://tapd.woa.com/', 'https://tapd.woa.com/tapd_fe/70109583/story/detail/abc', 'https://example.com/story/123', 'https://user:secret@tapd.woa.com/tapd_fe/70109583/story/detail/1070109583136198014']) assert.throws(() => classifyIntake(input), /需求详情链接/);
  assert.throws(() => classifyIntake(`${tapdUrl}\n${tapdUrl.replace(/014$/, '015')}`), /一次提供一个/);
  assert.equal(parseTapdStoryLink('https://tapd.woa.com/70109583/prong/stories/view/1070109583136198014').storyId, '1070109583136198014');
  assert.equal(classifyIntake('参考页面 https://example.com，增加错误提示。').inputMode, 'description');
});

test('separate requests keep isolated bootstrap contexts and input survives restart', async t => {
  const { engine, store } = await setup(t);
  const a = await engine.create({ input: tapdUrl }), b = await engine.create({ input: '增加批量选择功能' });
  assert.notEqual(a.workspacePath, b.workspacePath);
  const reopened = new FileStore({ dataDir: store.dataDir });
  assert.equal(reopened.getRun(a.id).inputMode, 'tapd');
  assert.equal(reopened.getRun(b.id).input, '增加批量选择功能');
  assert.equal(reopened.getRun(b.id).options.createRequirement, true);
});

test('verified TAPD metadata replaces the provisional history title and enriches context', async t => {
  const { engine, runner, store } = await setup(t);
  const run = await engine.create({ input: tapdUrl, options: { confirmSteps: false, autoContinue: false } });
  await engine.control(run.id, { action: 'start' }); await until(() => runner.calls.length === 1);
  runner.finish(result({ title: 'MCP 已回读的需求标题', description: 'TAPD 真实正文', testUrl: 'https://test.example.com/', prodUrl: 'https://prod.example.com/' }));
  await until(() => !engine.active);
  const updated = engine.get(run.id);
  assert.equal(updated.status, 'paused'); assert.equal(updated.currentStepId, 'branch');
  assert.equal(updated.title, 'MCP 已回读的需求标题'); assert.equal(updated.titlePending, false);
  assert.equal(updated.description, 'TAPD 真实正文'); assert.equal(updated.testUrl, 'https://test.example.com/');
  assert.equal(store.listRuns({ query: '已回读' })[0].id, run.id);
});

test('description creation requires verified TAPD identity and enables needed optional nodes', async t => {
  const { engine, runner } = await setup(t);
  const run = await engine.create({ input: '给新功能接入测试和正式灰度配置', options: { confirmSteps: false, autoContinue: false } });
  await engine.control(run.id, { action: 'start' }); await until(() => runner.calls.length === 1);
  runner.finish(result({ title: '已回读的新需求', tapdUrl, requiredSteps: ['test-config', 'prod-config'] }));
  await until(() => !engine.active);
  const updated = engine.get(run.id);
  assert.equal(updated.status, 'paused'); assert.equal(updated.currentStepId, 'clarify');
  assert.equal(updated.tapdUrl, tapdUrl); assert.equal(updated.title, '已回读的新需求');
  assert.equal(updated.steps.find(step => step.id === 'create').status, 'succeeded');
  assert.equal(updated.steps.find(step => step.id === 'test-config').status, 'pending');
  assert.equal(updated.options.prodConfig, true);
});

test('automatic creation cannot claim completion without a read-back requirement link and title', async t => {
  const { engine, runner } = await setup(t);
  const run = await engine.create({ input: '增加审批记录', options: { confirmSteps: false, autoContinue: false } });
  await engine.control(run.id, { action: 'start' }); await until(() => runner.calls.length === 1);
  runner.finish(result()); await until(() => !engine.active);
  assert.equal(engine.get(run.id).status, 'failed');
  assert.equal(engine.get(run.id).steps.find(step => step.id === 'create').status, 'failed');
});

test('bootstrap can adopt a verified Git repository and resume in that repository', async t => {
  const { directory, engine, runner } = await setup(t);
  const repository = makeRepository(path.join(directory, 'business-repository'));
  const run = await engine.create({ input: tapdUrl, options: { confirmSteps: false, autoContinue: false } });
  await engine.control(run.id, { action: 'start' }); await until(() => runner.calls.length === 1);
  runner.finish(result({ title: '已读取的业务需求', workspacePath: repository })); await until(() => !engine.active);
  assert.equal(engine.get(run.id).workspaceMode, 'repository');
  assert.equal(engine.get(run.id).workspacePath, repository);
  await engine.control(run.id, { action: 'resume' }); await until(() => runner.calls.length === 2);
  assert.equal(runner.calls[1].run.workspacePath, repository); assert.equal(runner.calls[1].sessionId, 'test-session');
  runner.finish(result({ branch: 'feature/discovery' })); await until(() => !engine.active);
  assert.equal(engine.get(run.id).currentStepId, 'develop');
});

test('repository discovery rejects an unrelated location without replacing bootstrap', async t => {
  const { engine, runner } = await setup(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  makeRepository(outside);
  const run = await engine.create({ input: tapdUrl, options: { confirmSteps: false, autoContinue: false } });
  await engine.control(run.id, { action: 'start' }); await until(() => runner.calls.length === 1);
  runner.finish(result({ title: '已读取的业务需求', workspacePath: outside })); await until(() => !engine.active);
  assert.equal(engine.get(run.id).status, 'failed'); assert.equal(engine.get(run.id).workspacePath, run.workspacePath);
  assert.equal(engine.get(run.id).workspaceMode, 'bootstrap');
  assert.throws(() => validateDiscoveredRepository(path.resolve('.'), { discoveryRoots: [path.resolve('.')] }), /定位范围/);
});

test('legacy explicit options are not overwritten by automatic optional-step suggestions', async t => {
  const { directory, engine, runner } = await setup(t);
  const workspacePath = path.join(directory, 'legacy'); fs.mkdirSync(workspacePath);
  const run = await engine.create({ title: '旧 API 需求', description: '保留显式选项', workspacePath, options: { confirmSteps: false, autoContinue: false, testConfig: false, prodConfig: false } });
  await engine.control(run.id, { action: 'start' }); await until(() => runner.calls.length === 1);
  runner.finish(result({ requiredSteps: ['test-config', 'prod-config'] })); await until(() => !engine.active);
  assert.equal(engine.get(run.id).inputMode, 'legacy');
  assert.equal(engine.get(run.id).steps.find(step => step.id === 'test-config').status, 'skipped');
});

test('the CLI result schema requires typed metadata and bounded optional-step identifiers', () => {
  assert.equal(validateResult(result()).outputs.title, '');
  assert.throws(() => validateResult(result({ requiredSteps: ['deploy'] })), /取值无效/);
  assert.throws(() => validateResult(result({ title: 123 })), /title/);
});
