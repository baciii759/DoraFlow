import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexRunner, validateResult } from '../server/runner.mjs';
import { redact, redactText } from '../server/redact.mjs';

const fixture = fileURLToPath(new URL('./fixtures-runner/fake-codex.mjs', import.meta.url));
fs.chmodSync(fixture, 0o700);

function execution(t, scenario = 'success', extra = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-runner-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const attemptDir = path.join(directory, 'attempt');
  const events = [];
  const runner = new CodexRunner({ binary: fixture });
  const handle = runner.execute({ run: { workspacePath: directory }, step: { id: 'clarify' }, attemptDir, prompt: JSON.stringify({ case: scenario }), onEvent: event => { events.push(event); extra.onEvent?.(event); }, sessionId: extra.sessionId });
  return { ...handle, attemptDir, events, runner };
}

test('redaction removes nested credentials, cookie text and configured environment secrets', () => {
  const output = redact({ authorization: 'Bearer private', nested: { access_token: 'token-value', title: '保留标题' }, text: 'Cookie: session=hello\napi_key="abc123"\nAuthorization: Bearer hidden-token' });
  const text = JSON.stringify(output);
  assert.doesNotMatch(text, /private|token-value|session=hello|abc123|hidden-token/);
  assert.match(text, /保留标题/);
  assert.equal(redactText('prefix configured-value suffix', { secrets: ['configured-value'] }), 'prefix [已隐藏] suffix');
});

test('strict result validation rejects unknown fields and invalid nested fields', () => {
  assert.throws(() => validateResult({ status: 'completed' }), /缺失/);
  const valid = {
    status: 'completed', summary: '', details: '', questions: [], artifacts: [], evidence: [], confirmationRequired: false,
    outputs: { workspacePath: '', branch: '', headSha: '', tapdUrl: '', mergeRequestUrl: '', ciUrl: '', releaseFlowId: '', moduleName: '', title: '', description: '', testUrl: '', prodUrl: '', requiredSteps: [] },
  };
  assert.equal(validateResult(valid), valid);
  assert.throws(() => validateResult({ ...valid, unknown: true }), /不在结果结构/);
  assert.throws(() => validateResult({ ...valid, outputs: { ...valid.outputs, headSha: 123 } }), /headSha/);
  assert.throws(() => validateResult({ ...valid, artifacts: [{ name: 'report.md', mediaType: 'text/markdown' }] }), /content 缺失/);
});

test('runner handles chunked events, captures session and returns only redacted validated results', async t => {
  const run = execution(t);
  const result = await run.promise;
  assert.equal(result.error, null);
  assert.equal(result.exitCode, 0);
  assert.equal(result.result.status, 'completed');
  assert.equal(result.sessionId, '12345678-1234-1234-1234-123456789abc');
  assert.ok(run.events.some(event => event.type === 'tool' && event.detail.tool === 'read'));
  assert.ok(run.events.some(event => event.type === 'command' && event.detail.exitCode === 0));
  const all = JSON.stringify(result) + JSON.stringify(run.events) + fs.readFileSync(path.join(run.attemptDir, 'result.json')) + fs.readFileSync(path.join(run.attemptDir, 'stderr.log'));
  assert.doesNotMatch(all, /top-secret-value|report-private-key|argument-secret|private-cookie|stderr-private-token/);
  assert.match(all, /已隐藏/);
  const argv = JSON.parse(fs.readFileSync(path.join(run.attemptDir, 'received-argv.json'), 'utf8'));
  assert.deepEqual(argv.slice(0, 6), ['-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"', '-s', 'workspace-write']);
  assert.ok(argv.includes('--json') && argv.includes('--output-schema'));
  assert.ok(!argv.some(value => value.includes('bypass')));
  assert.equal(argv.at(-1), '-');
});

test('resume uses the exact original session without model override or fresh session', async t => {
  const sessionId = '12345678-1234-1234-1234-123456789abc';
  const run = execution(t, 'success', { sessionId });
  assert.equal((await run.promise).error, null);
  const argv = JSON.parse(fs.readFileSync(path.join(run.attemptDir, 'received-argv.json'), 'utf8'));
  assert.equal(argv[argv.indexOf('exec') + 1], 'resume');
  assert.equal(argv.at(-2), sessionId);
  assert.ok(!argv.includes('-m') && !argv.includes('--model'));
  assert.ok(argv.includes('approval_policy="on-request"') && argv.includes('approvals_reviewer="auto_review"'));
});

test('CI forces read-only execution even when resuming a workspace-write session', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-runner-ci-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runner = new CodexRunner({ binary: fixture, sandbox: 'workspace-write' });
  for (const sessionId of [undefined, '12345678-1234-1234-1234-123456789abc']) {
    const attemptDir = path.join(directory, sessionId ? 'resumed' : 'fresh');
    const result = await runner.execute({ run: { workspacePath: directory }, step: { id: 'ci' }, sessionId, attemptDir, prompt: JSON.stringify({ case: 'success' }) }).promise;
    assert.equal(result.error, null);
    const argv = JSON.parse(fs.readFileSync(path.join(attemptDir, 'received-argv.json'), 'utf8'));
    assert.equal(argv[argv.indexOf('-s') + 1], 'read-only');
  }
});

test('read-only execution keeps its sandbox while enabling automatic approval review', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-runner-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const attemptDir = path.join(directory, 'attempt');
  const runner = new CodexRunner({ binary: fixture, sandbox: 'read-only' });
  const result = await runner.execute({ run: { workspacePath: directory }, step: { id: 'clarify' }, attemptDir, prompt: JSON.stringify({ case: 'success' }) }).promise;
  assert.equal(result.error, null);
  const argv = JSON.parse(fs.readFileSync(path.join(attemptDir, 'received-argv.json'), 'utf8'));
  assert.equal(argv[argv.indexOf('-s') + 1], 'read-only');
  assert.ok(argv.includes('approvals_reviewer="auto_review"'));
  assert.ok(!argv.includes('--approve-for-me'));
  assert.ok(!argv.some(value => value.includes('approval_mode') || value.includes('bypass')));
});

for (const scenario of ['nonzero', 'invalid', 'missing', 'unfinished']) {
  test(`${scenario} execution is never accepted as success`, async t => {
    const run = execution(t, scenario);
    const result = await run.promise;
    assert.ok(result.error);
    assert.equal(result.result, null);
    assert.equal(result.wasCanceled, false);
    if (scenario === 'nonzero') assert.equal(result.exitCode, 7);
  });
}

test('cancel terminates the process group and escalates if parent ignores SIGTERM', { timeout: 8000 }, async t => {
  let ready;
  const whenReady = new Promise(resolve => { ready = resolve; });
  const run = execution(t, 'cancel', { onEvent: event => { if (event.type === 'agent' && event.message === 'ready-to-cancel') ready(); } });
  await whenReady;
  assert.equal(run.cancel(), true);
  assert.equal(run.cancel(), false);
  const result = await run.promise;
  assert.equal(result.wasCanceled, true);
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(result.result, null);
  assert.equal(fs.readFileSync(path.join(run.attemptDir, 'grandchild-stopped'), 'utf8'), 'stopped');
});

test('spawn failure resolves with a useful failure instead of an unhandled rejection', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-runner-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runner = new CodexRunner({ binary: path.join(directory, 'does-not-exist') });
  const result = await runner.execute({ run: { workspacePath: directory }, step: { id: 'clarify' }, attemptDir: path.join(directory, 'attempt'), prompt: 'read only' }).promise;
  assert.match(result.error, /无法启动 Codex/);
});

test('capability inspect never returns transport authentication or URL credentials', async () => {
  const capabilities = await new CodexRunner({ binary: fixture }).inspect();
  assert.equal(capabilities.authenticated, true);
  assert.equal(capabilities.version, 'codex-cli fixture');
  assert.deepEqual(capabilities.mcp, [{ name: 'fixture-mcp', enabled: true, transport: 'streamable_http', host: 'example.com' }]);
  assert.doesNotMatch(JSON.stringify(capabilities), /private-pass|private-token|secret-value/);
});
