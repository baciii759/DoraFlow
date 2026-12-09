import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createIntakeController } from '../public/home.js';

class Element {
  constructor() { this.value = ''; this.dataset = {}; this.attributes = new Map(); this.listeners = new Map(); this.readOnly = false; this.focused = false; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() { this.focused = true; }
  emit(type, properties = {}) { const event = { key: '', preventDefault() { this.prevented = true; }, ...properties }; return this.listeners.get(type)?.(event); }
}
function response(value, status = 200) { return { ok: status >= 200 && status < 300, status, async json() { return value; } }; }
function deferred() { let resolve; return { promise: new Promise(done => { resolve = done; }), resolve: value => resolve(value) }; }
function setup(fetchImpl) {
  const field = new Element(), form = new Element(), status = new Element(), lifecycle = new Element(), locations = [];
  const controller = createIntakeController({ field, form, status, fetchImpl, navigate: value => locations.push(value), lifecycle });
  return { field, form, status, lifecycle, locations, controller };
}

test('home has one intake textarea, image upload input, and navigation links to requirements and plugins', () => {
  const html = fs.readFileSync(new URL('../public/home.html', import.meta.url), 'utf8');
  assert.equal((html.match(/<textarea\b/g) || []).length, 1);
  assert.equal((html.match(/<input\b[^>]*type="file"/g) || []).length, 1);
  assert.equal((html.match(/<a\b[^>]*href="\/requirements"/g) || []).length, 1);
  assert.equal((html.match(/<a\b[^>]*href="\/plugins"/g) || []).length, 1);
  assert.equal((html.match(/<select\b|\btabindex\s*=|\bcontenteditable\b/g) || []).length, 0);
});

test('one input creates and starts its exact new requirement before navigating', async () => {
  const calls = [];
  const h = setup(async (url, options = {}) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : undefined });
    if (url === '/api/session') return response({ token: 'session-token' });
    if (url === '/api/runs') return response({ id: 'created-A' }, 201);
    if (url === '/api/runs/created-A/control') return response({ id: 'created-A', status: 'queued' });
    throw new Error(`Unexpected request: ${url}`);
  });
  h.field.value = '  https://tapd.woa.com/tapd_fe/70109583/story/detail/1070109583136198014  ';
  await h.controller.submit();
  assert.deepEqual(calls, [
    { url: '/api/session', body: undefined },
    { url: '/api/runs', body: { input: h.field.value.trim() } },
    { url: '/api/runs/created-A/control', body: { action: 'start' } }
  ]);
  assert.deepEqual(h.locations, ['/requirements/created-A']);
  assert.equal(h.field.readOnly, true);
});

test('IME composition and Shift+Enter do not submit, ordinary Enter does', async () => {
  let count = 0;
  const h = setup(async url => {
    count++;
    return url === '/api/session' ? response({ token: 'token' }) : response({ id: 'A' });
  });
  h.field.value = '为需求添加批量关联能力';
  h.field.emit('compositionstart');
  await h.field.emit('keydown', { key: 'Enter' });
  h.field.emit('compositionend');
  await h.field.emit('keydown', { key: 'Enter', isComposing: true });
  await h.field.emit('keydown', { key: 'Enter', keyCode: 229 });
  await h.field.emit('keydown', { key: 'Enter', shiftKey: true });
  assert.equal(count, 0);
  await h.field.emit('keydown', { key: 'Enter' });
  assert.equal(count, 3);
  assert.deepEqual(h.locations, ['/requirements/A']);
});

test('repeated Enter while creating does not create a duplicate workflow', async () => {
  const created = deferred(), creationStarted = deferred(); let creations = 0;
  const h = setup(async url => {
    if (url === '/api/session') return response({ token: 'token' });
    if (url === '/api/runs') { creations++; creationStarted.resolve(); return created.promise; }
    return response({ id: 'A', status: 'queued' });
  });
  h.field.value = '根据描述创建需求';
  const first = h.controller.submit();
  await creationStarted.promise;
  await h.field.emit('keydown', { key: 'Enter' });
  created.resolve(response({ id: 'A' }, 201));
  await first;
  assert.equal(creations, 1);
  assert.deepEqual(h.locations, ['/requirements/A']);
});

test('creation error preserves the entered text and restores the single input', async () => {
  const h = setup(async url => url === '/api/session' ? response({ token: 'token' }) : response({ error: '请提供 TAPD 需求详情链接。' }, 400));
  h.field.value = 'https://tapd.woa.com/not-a-story';
  await h.controller.submit();
  assert.equal(h.field.value, 'https://tapd.woa.com/not-a-story');
  assert.equal(h.field.readOnly, false);
  assert.equal(h.field.focused, true);
  assert.equal(h.status.textContent, '请提供 TAPD 需求详情链接。');
  assert.equal(h.field.attributes.get('aria-invalid'), 'true');
  assert.deepEqual(h.locations, []);
});

test('start failure still opens the saved requirement rather than creating another one', async () => {
  let creations = 0;
  const h = setup(async url => {
    if (url === '/api/session') return response({ token: 'token' });
    if (url === '/api/runs') { creations++; return response({ id: 'A' }, 201); }
    return response({ error: '当前执行器不可用。' }, 503);
  });
  h.field.value = '支持按团队筛选应用';
  await h.controller.submit();
  assert.equal(creations, 1);
  assert.deepEqual(h.locations, ['/requirements/A']);
});

test('expired page token is refreshed before one safe retry', async () => {
  let sessions = 0, creations = 0; const controlHeaders = [];
  const h = setup(async (url, options) => {
    if (url === '/api/session') return response({ token: `token-${++sessions}` });
    if (url === '/api/runs') return ++creations === 1 ? response({ error: 'refresh' }, 403) : response({ id: 'A' }, 201);
    controlHeaders.push(options.headers['X-Flow-Token']); return response({ id: 'A' });
  });
  h.field.value = '一段需求描述';
  await h.controller.submit();
  assert.equal(sessions, 2);
  assert.equal(creations, 2);
  assert.deepEqual(controlHeaders, ['token-2']);
  assert.deepEqual(h.locations, ['/requirements/A']);
});

test('BFCache return restores the sole input and allows a new submission', async () => {
  let creations = 0;
  const h = setup(async url => {
    if (url === '/api/session') return response({ token: 'token' });
    if (url === '/api/runs') return response({ id: `run-${++creations}` }, 201);
    return response({ status: 'queued' });
  });
  h.field.value = '第一个需求';
  await h.controller.submit();
  assert.equal(h.field.readOnly, true);
  h.lifecycle.emit('pageshow', { persisted: true });
  assert.equal(h.field.readOnly, false);
  assert.equal(h.form.attributes.has('aria-busy'), false);
  assert.equal(h.status.textContent, '');
  assert.equal(h.field.value, '第一个需求');
  h.field.value = '第二个需求';
  await h.controller.submit();
  assert.equal(creations, 2);
  assert.deepEqual(h.locations, ['/requirements/run-1', '/requirements/run-2']);
});

test('restoration and reset cannot unlock an outstanding creation request', async () => {
  let creations = 0;
  const pending = deferred(), started = deferred();
  const h = setup(async url => {
    if (url === '/api/session') return response({ token: 'token' });
    if (url === '/api/runs') { creations++; started.resolve(); return pending.promise; }
    return response({ status: 'queued' });
  });
  h.field.value = '只创建一次';
  const submitting = h.controller.submit();
  await started.promise;
  h.lifecycle.emit('pageshow', { persisted: true });
  assert.equal(h.controller.reset(), false);
  assert.equal(h.field.readOnly, true);
  await h.field.emit('keydown', { key: 'Enter' });
  assert.equal(creations, 1);
  pending.resolve(response({ id: 'one' }, 201));
  await submitting;
  assert.equal(h.controller.reset(), true);
  assert.equal(h.field.readOnly, false);
});
