import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FileStore } from '../server/store.mjs';
import { createApplication } from '../server/index.mjs';
import { createIntakeController } from '../public/home.js';

// Valid 1x1 transparent PNG
const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAMPLE_PNG_BUFFER = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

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
