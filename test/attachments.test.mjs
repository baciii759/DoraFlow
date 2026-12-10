import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FileStore } from '../server/store.mjs';
import { normalizeRevisionAttachments } from '../server/intake.mjs';
import { CodexRunner } from '../server/runner.mjs';
import { ApiKeyAdapter } from '../server/adapters.mjs';
import { fileURLToPath } from 'node:url';
import { createApplication } from '../server/index.mjs';
import { createIntakeController } from '../public/home.js';

// Valid 1x1 transparent PNG
const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAMPLE_PNG_BUFFER = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

const encodedFile = (name, value, mediaType = '') => ({ name, mediaType, dataBase64: Buffer.from(value).toString('base64') });

test('revision attachments validate images, documents, encoding and upload bounds', () => {
  const files = normalizeRevisionAttachments([
    encodedFile('修改说明.md', '# 修改意见\n修复按钮状态', 'text/markdown'),
    encodedFile('report.pdf', '%PDF-1.7\nfixture', 'application/pdf'),
    { name: 'screenshot.png', mediaType: 'image/png', dataBase64: SAMPLE_PNG_BASE64 },
  ]);
  assert.deepEqual(files.map(file => file.mediaType), ['text/markdown', 'application/pdf', 'image/png']);
  assert.equal(files[0].buffer.toString(), '# 修改意见\n修复按钮状态');
  assert.throws(() => normalizeRevisionAttachments([encodedFile('script.html', '<script>bad</script>', 'text/html')]), /格式不受支持/);
  assert.throws(() => normalizeRevisionAttachments([encodedFile('bad.png', 'invalid-image', 'image/png')]), /图片格式与文件内容/);
  assert.throws(() => normalizeRevisionAttachments([encodedFile('bad.pdf', 'invalid-pdf', 'application/pdf')]), /PDF 文件内容无效/);
  assert.throws(() => normalizeRevisionAttachments([{ name: 'bad.txt', dataBase64: 'A' }]), /数据无效/);
  assert.throws(() => normalizeRevisionAttachments([encodedFile('binary.txt', Buffer.from([0xff, 0xfe]))]), /UTF-8/);
  assert.throws(() => normalizeRevisionAttachments(Array.from({ length: 9 }, () => encodedFile('a.txt', 'a'))), /最多上传 8/);
  assert.throws(() => normalizeRevisionAttachments([encodedFile('large.txt', Buffer.alloc(8 * 1024 * 1024 + 1, 65))]), /8 MB/);
  const sevenMB = encodedFile('seven.txt', Buffer.alloc(7 * 1024 * 1024, 65));
  assert.throws(() => normalizeRevisionAttachments([sevenMB, sevenMB, sevenMB, sevenMB]), /24 MB/);
});

test('revision files persist safely and download rather than render inline', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-revision-files-'));
  const app = await createApplication({ dataDir: dir, runner: new FakeRunner() });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const run = await app.engine.create({ input: '修改意见附件' });
  const [file] = normalizeRevisionAttachments([encodedFile('../../意见.md', '检查失败时显示错误', 'text/markdown')]);
  const attachment = app.store.writeAttachment(run.id, { ...file, source: 'revision', stepId: 'develop' });
  assert.equal(attachment.name, '意见.md');
  assert.equal(attachment.kind, 'file');
  assert.equal(attachment.ext, 'md');
  assert.equal(fs.statSync(attachment.path).mode & 0o777, 0o600);
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/runs/${run.id}/attachments/${attachment.id}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /^attachment;/);
  assert.equal(response.headers.get('content-type'), 'text/markdown');
  assert.equal(await response.text(), '检查失败时显示错误');
  const token = (await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/session`)).json()).token;
  let received;
  app.engine.control = async (_id, body) => { received = body; return { ok: true }; };
  const largeUpload = encodedFile('log.txt', Buffer.alloc(600 * 1024, 65), 'text/plain');
  const controlResponse = await fetch(`http://127.0.0.1:${app.server.address().port}/api/runs/${run.id}/control`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-flow-token': token },
    body: JSON.stringify({ action: 'return_to_develop', attachments: [largeUpload] }),
  });
  assert.equal(controlResponse.status, 200);
  assert.equal(received.attachments[0].dataBase64, largeUpload.dataBase64);
});

test('Codex receives revision images as images while document content stays in file context', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-revision-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL('./fixtures-runner/fake-codex.mjs', import.meta.url));
  const runner = new CodexRunner({ binary: fixture });
  const imagePath = path.join(dir, 'screenshot.png');
  const docPath = path.join(dir, 'feedback.md');
  fs.writeFileSync(imagePath, SAMPLE_PNG_BUFFER);
  fs.writeFileSync(docPath, '修改意见');
  for (const sessionId of [null, '12345678-1234-1234-1234-123456789abc']) {
    const attemptDir = path.join(dir, sessionId ? 'resumed' : 'fresh');
    const result = await runner.execute({ run: { workspacePath: dir, attachments: [
      { mediaType: 'image/png', path: imagePath }, { mediaType: 'text/markdown', path: docPath },
    ] }, step: { id: 'develop' }, sessionId, attemptDir, prompt: JSON.stringify({ case: 'success' }) }).promise;
    assert.equal(result.error, null);
    const argv = JSON.parse(fs.readFileSync(path.join(attemptDir, 'received-argv.json'), 'utf8'));
    assert.equal(argv[argv.indexOf('--image') + 1], imagePath);
    assert.ok(!argv.includes(docPath));
    assert.equal(argv.at(-1), '-');
  }
});

test('API adapter embeds latest text feedback and sends only real image attachments as image content', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-revision-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileStore({ dataDir: dir });
  const textFile = store.writeAttachment('r1', { ...normalizeRevisionAttachments([encodedFile('feedback.md', '修复失败提示', 'text/markdown')])[0], source: 'revision' });
  const image = store.writeAttachment('r1', { name: 'error.png', mediaType: 'image/png', buffer: SAMPLE_PNG_BUFFER });
  let body;
  const adapter = new ApiKeyAdapter({ apiKey: 'fixture', store, fetchImpl: async (_url, options) => {
    body = JSON.parse(options.body);
    return { ok: false, status: 400, text: async () => '{"error":{"message":"fixture stop"}}' };
  } });
  await adapter.execute({ run: { id: 'r1', attachments: [textFile, image], revisions: [{ attachmentIds: [textFile.id] }] }, step: { id: 'develop' }, attemptDir: path.join(dir, 'attempt'), prompt: '修改需求' }).promise;
  const content = body.messages[1].content;
  assert.equal(content.filter(part => part.type === 'image_url').length, 1);
  assert.ok(content.some(part => part.type === 'text' && part.text.includes('修复失败提示')));
  assert.ok(content.find(part => part.type === 'image_url').image_url.url.startsWith('data:image/png;'));
});

class FakeRunner {
  async inspect() { return { mode: 'cli', provider: 'Fixture', version: '1.0', authenticated: true, mcp: [], skills: [], warnings: [] }; }
  execute() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, cancel() { resolve({ exitCode: null, signal: 'SIGTERM', result: null, error: 'stopped', wasCanceled: true }); } };
  }
}

test('FileStore writes, validates, searches, and reads traceable image attachments safely', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-att-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileStore({ dataDir: dir });

  const meta = store.writeAttachment('run-1', {
    name: '../../design-mockup.png',
    mediaType: 'image/png',
    buffer: SAMPLE_PNG_BUFFER,
    source: 'intake',
  });

  assert.equal(meta.name, 'design-mockup.png');
  assert.equal(meta.mediaType, 'image/png');
  assert.equal(meta.ext, 'png');
  assert.equal(meta.size, SAMPLE_PNG_BUFFER.length);
  assert.equal(meta.sha256, createHash('sha256').update(SAMPLE_PNG_BUFFER).digest('hex'));
  assert.equal(fs.existsSync(path.join(dir, 'design-mockup.png')), false);
  assert.equal(fs.statSync(meta.path).mode & 0o777, 0o600);

  const loaded = store.readAttachment('run-1', meta.id);
  assert.deepEqual(loaded.buffer, SAMPLE_PNG_BUFFER);
  assert.equal(loaded.metadata.sha256, meta.sha256);

  // Rejects spoofed non-image binary
  assert.throws(() => store.writeAttachment('run-1', {
    name: 'evil.png',
    mediaType: 'image/png',
    buffer: Buffer.from('not-a-real-png-at-all'),
  }), /仅支持 PNG/);

  // Rejects path traversal IDs
  assert.throws(() => store.readAttachment('run-1', '../outside'), /附件 ID/);
});

test('HTTP persists uploaded images as traceable requirement attachments with journal events and download', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-att-http-'));
  const app = await createApplication({ dataDir: dir, runner: new FakeRunner() });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const { token } = await (await fetch(`${base}/api/session`)).json();

  // Image-only submission creates requirement with traceable attachment
  const createdRes = await fetch(`${base}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-flow-token': token },
    body: JSON.stringify({
      input: '',
      attachments: [{ name: '需求原型截图.png', mediaType: 'image/png', data: SAMPLE_PNG_DATA_URL }],
    }),
  });
  assert.equal(createdRes.status, 201);
  const run = await createdRes.json();
  assert.match(run.title, /图片需求 · 需求原型截图/);
  assert.equal(run.attachments.length, 1);
  const att = run.attachments[0];
  assert.equal(att.name, '需求原型截图.png');
  assert.equal(att.source, 'intake');
  assert.equal(att.sha256, createHash('sha256').update(SAMPLE_PNG_BUFFER).digest('hex'));

  // Searchable by attachment filename in /api/runs
  const found = await (await fetch(`${base}/api/runs?query=${encodeURIComponent('需求原型截图')}`)).json();
  assert.equal(found.length, 1);
  assert.equal(found[0].id, run.id);

  // Traceable journal event recorded in events.jsonl
  const events = await (await fetch(`${base}/api/runs/${run.id}/events`)).json();
  const attEvent = events.find(e => e.type === 'attachment.added');
  assert.ok(attEvent);
  assert.equal(attEvent.detail.sha256, att.sha256);
  assert.equal(attEvent.detail.attachmentId, att.id);

  // Serves raw image inline and as download
  const inlineRes = await fetch(`${base}/api/runs/${run.id}/attachments/${att.id}`);
  assert.equal(inlineRes.status, 200);
  assert.equal(inlineRes.headers.get('content-type'), 'image/png');
  assert.match(inlineRes.headers.get('content-disposition'), /^inline;/);
  const downloadedBytes = Buffer.from(await inlineRes.arrayBuffer());
  assert.deepEqual(downloadedBytes, SAMPLE_PNG_BUFFER);

  const downloadRes = await fetch(`${base}/api/runs/${run.id}/attachments/${att.id}?download=1`);
  assert.equal(downloadRes.status, 200);
  assert.match(downloadRes.headers.get('content-disposition'), /^attachment;/);

  // Rejects invalid image payloads with HTTP 400
  const badRes = await fetch(`${base}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-flow-token': token },
    body: JSON.stringify({
      input: '带非法附件',
      attachments: [{ name: 'bad.png', mediaType: 'image/png', data: 'data:image/png;base64,aGVsbG8gd29ybGQgMTIzNDU2' }],
    }),
  });
  assert.equal(badRes.status, 400);
});

test('home intake controller uploads image attachments and allows image-only submission', async () => {
  class El {
    constructor() { this.value = ''; this.dataset = {}; this.attributes = new Map(); this.listeners = new Map(); this.readOnly = false; this.disabled = false; this.hidden = true; this.innerHTML = ''; }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    setAttribute(k, v) { this.attributes.set(k, v); }
    removeAttribute(k) { this.attributes.delete(k); }
    focus() {}
  }
  const field = new El(), form = new El(), status = new El(), attachmentsEl = new El(), uploadCount = new El();
  const calls = [], nav = [];
  const controller = createIntakeController({
    field, form, status, attachmentsEl, uploadCount,
    readFile: async () => SAMPLE_PNG_DATA_URL,
    navigate: url => nav.push(url),
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, body: options.body ? JSON.parse(options.body) : undefined });
      if (url === '/api/session') return { ok: true, status: 200, async json() { return { token: 'tok' }; } };
      if (url === '/api/runs') return { ok: true, status: 201, async json() { return { id: 'img-run' }; } };
      return { ok: true, status: 200, async json() { return { id: 'img-run', status: 'queued' }; } };
    },
  });

  await controller.addFiles([{ name: 'ui.png', type: 'image/png', size: 68 }]);
  assert.equal(controller.getAttachments().length, 1);
  assert.equal(uploadCount.textContent, '1');
  assert.equal(attachmentsEl.hidden, false);

  await controller.submit();
  assert.equal(calls[1].url, '/api/runs');
  assert.equal(calls[1].body.input, '');
  assert.equal(calls[1].body.attachments.length, 1);
  assert.equal(calls[1].body.attachments[0].name, 'ui.png');
  assert.deepEqual(nav, ['/requirements/img-run']);
});
