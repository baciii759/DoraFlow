import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { FileStore } from './store.mjs';
import { WorkflowEngine } from './engine.mjs';
import { PluginStore } from './plugins.mjs';
import { PluggableRunner } from './adapters.mjs';
import { syncSkillHub } from './skill-hub.mjs';
import { WORKFLOW_TEMPLATE } from './workflow.mjs';
import { acquireDataLock } from './lock.mjs';

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(projectDir, 'public');
const BODY_LIMIT = 512 * 1024;
const UPLOAD_BODY_LIMIT = 36 * 1024 * 1024;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

function httpError(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
function json(response, statusCode, value) {
  response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}
function readJSON(request, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = []; let tooLarge = false;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { tooLarge = true; chunks.length = 0; }
      else if (!tooLarge) chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      if (tooLarge) return reject(httpError(413, '请求内容过大。'));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(httpError(400, '请求内容不是有效的 JSON。')); }
    });
  });
}
function hasValidToken(request, token) {
  const supplied = Buffer.from(String(request.headers['x-flow-token'] || ''));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function isLocalRequest(request, server) {
  const localPort = String(server.address()?.port || '');
  try {
    const host = new URL(`http://${request.headers.host || ''}`);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname) || host.port !== localPort) return false;
    if (request.headers.origin) {
      const origin = new URL(request.headers.origin);
      if (origin.protocol !== 'http:' || origin.host !== host.host) return false;
    }
    return true;
  } catch { return false; }
}
export async function createApplication(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.FLOW_DATA_DIR || path.join(homedir(), '.local', 'share', 'flow-studio'));
  const releaseLock = acquireDataLock(dataDir);
  let store, pluginStore, runner, engine;
  try {
    store = options.store || new FileStore({ dataDir });
    pluginStore = options.pluginStore || new PluginStore({ dataDir, defaultBinary: process.env.FLOW_CODEX_BIN || 'codex' });
    runner = options.runner || new PluggableRunner({ pluginStore, store });
    engine = options.engine || new WorkflowEngine({ store, runner, pluginStore });
    await engine.init();
  } catch (error) { releaseLock(); throw error; }
  const token = randomBytes(32).toString('hex');
  const streams = new Set();
  let inspection = null, inspectedAt = 0, inspecting = null, closing = false;

  async function capabilities(force = false) {
    if (!force && inspection && Date.now() - inspectedAt < 30_000) return inspection;
    if (inspecting) return inspecting;
    inspecting = Promise.resolve().then(() => runner.inspect()).then(value => {
      inspection = value; inspectedAt = Date.now(); return value;
    }).catch(error => ({ version: '', authenticated: false, mcp: [], skills: [], warnings: [`执行器检查失败：${error.message}`] })).finally(() => { inspecting = null; });
    return inspecting;
  }
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      if (!isLocalRequest(request, server)) throw httpError(403, '此应用仅接受本机同源请求。');
      const url = new URL(request.url, 'http://127.0.0.1');
      const method = request.method || 'GET';
      if (!['GET', 'POST', 'HEAD'].includes(method)) throw httpError(405, '不支持的请求方法。');
      if (method === 'POST') {
        if (!hasValidToken(request, token)) throw httpError(403, '页面会话已失效，请刷新后重试。');
        if (!String(request.headers['content-type'] || '').startsWith('application/json')) throw httpError(415, '请使用 JSON 提交请求。');
      }
      if (url.pathname === '/api/health' && method === 'GET') return json(response, 200, { ok: true, version: '0.1.0' });
      if (url.pathname === '/api/session' && method === 'GET') return json(response, 200, { token });
      if (url.pathname === '/api/bootstrap' && method === 'GET') {
        return json(response, 200, { token, capabilities: await capabilities(url.searchParams.get('refresh') === '1'), plugins: pluginStore.getPublicConfig(), runs: engine.list(), template: WORKFLOW_TEMPLATE, defaults: { workspacePath: '', autoContinue: true, dataDir } });
      }
      if (url.pathname === '/api/plugins' && method === 'GET') {
        return json(response, 200, { config: pluginStore.getPublicConfig(), capabilities: await capabilities(url.searchParams.get('refresh') === '1') });
      }
      if (url.pathname === '/api/plugins/agent' && method === 'POST') {
        if (closing) throw httpError(503, '服务正在停止，请稍后重试。');
        const config = pluginStore.updateAgent(await readJSON(request));
        inspection = null; inspectedAt = 0;
        return json(response, 200, { config, capabilities: await capabilities(true) });
      }
      if (url.pathname === '/api/plugins/mcps' && method === 'POST') {
        if (closing) throw httpError(503, '服务正在停止，请稍后重试。');
        const config = pluginStore.mutateMcp(await readJSON(request));
        inspection = null; inspectedAt = 0;
        return json(response, 200, { config, capabilities: await capabilities(true) });
      }
      if (url.pathname === '/api/plugins/skills' && method === 'POST') {
        if (closing) throw httpError(503, '服务正在停止，请稍后重试。');
        const config = pluginStore.mutateSkill(await readJSON(request));
        inspection = null; inspectedAt = 0;
        return json(response, 200, { config, capabilities: await capabilities(true) });
      }
      if (url.pathname === '/api/plugins/skill-hub/sync' && method === 'POST') {
        if (closing) throw httpError(503, '服务正在停止，请稍后重试。');
        const body = await readJSON(request);
        const result = await syncSkillHub({ dataDir, repoUrl: body?.repoUrl, branch: body?.branch });
        const applied = pluginStore.applySkillHubSync(result);
        inspection = null; inspectedAt = 0;
        return json(response, 200, { config: applied.config, sync: applied.sync, capabilities: await capabilities(true) });
      }
      if (url.pathname === '/api/runs' && method === 'GET') return json(response, 200, engine.list({ query: url.searchParams.get('query') || '', includeArchived: url.searchParams.get('archived') === '1' }));
      if (url.pathname === '/api/runs' && method === 'POST') {
        if (closing) throw httpError(503, '服务正在停止，请稍后重试。');
        return json(response, 201, await engine.create(await readJSON(request, UPLOAD_BODY_LIMIT)));
      }
      if (url.pathname === '/api/events' && method === 'GET') {
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        response.write(`event: ready\ndata: ${JSON.stringify({ connected: true })}\n\n`);
        streams.add(response);
        const heartbeat = setInterval(() => { if (!response.destroyed) response.write(': heartbeat\n\n'); }, 15_000);
        heartbeat.unref();
        response.on('close', () => { streams.delete(response); clearInterval(heartbeat); });
        return;
      }
      const match = url.pathname.match(/^\/api\/runs\/([^/]+)(?:\/(control|events|artifacts|attachments|mr-status)(?:\/([^/]+))?)?$/);
      if (match) {
        const id = decodeURIComponent(match[1]);
        const run = engine.get(id);
        if (!run) throw httpError(404, '未找到这个需求的工作流。');
        if (!match[2] && method === 'GET') return json(response, 200, run);
        if (match[2] === 'mr-status' && !match[3] && method === 'POST') {
          if (closing) throw httpError(503, '服务正在停止，请稍后重试。');
          const body = await readJSON(request);
          return json(response, 202, await engine.refreshMrStatus(id, { force: body.force === true }));
        }
        if (match[2] === 'control' && method === 'POST') {
          if (closing) throw httpError(503, '服务正在停止，请稍后重试。');
          return json(response, 200, await engine.control(id, await readJSON(request, UPLOAD_BODY_LIMIT)));
        }
        if (match[2] === 'events' && method === 'GET') {
          const after = Number(url.searchParams.get('after') || '0');
          const limit = Math.min(5000, Math.max(1, Number(url.searchParams.get('limit') || '1000')));
          if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit)) throw httpError(400, '日志游标无效。');
          return json(response, 200, store.events(id, { after, limit }));
        }
        if (match[2] === 'artifacts' && match[3] && method === 'GET') {
          const artifact = store.readArtifact(id, decodeURIComponent(match[3]));
          if (!artifact) throw httpError(404, '产出文件不存在。');
          if (url.searchParams.get('download') === '1') {
            const name = String(artifact.metadata?.name || 'artifact.txt').replace(/[\r\n"\\/]/g, '_');
            response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store' });
            return response.end(artifact.content);
          }
          return json(response, 200, artifact);
        }
        if (match[2] === 'attachments' && match[3] && (method === 'GET' || method === 'HEAD')) {
          const attachment = store.readAttachment(id, decodeURIComponent(match[3]));
          const name = String(attachment.metadata?.name || `image.${attachment.metadata?.ext || 'png'}`).replace(/[\r\n"\\/]/g, '_');
          const headers = {
            'Content-Type': attachment.metadata.mediaType,
            'Content-Length': String(attachment.buffer.length),
            'Cache-Control': 'private, max-age=3600',
            'Content-Disposition': url.searchParams.get('download') === '1' || !attachment.metadata.mediaType.startsWith('image/')
              ? `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
              : `inline; filename*=UTF-8''${encodeURIComponent(name)}`,
          };
          response.writeHead(200, headers);
          return response.end(method === 'HEAD' ? undefined : attachment.buffer);
        }
        throw httpError(404, '接口不存在。');
      }
      if (url.pathname.startsWith('/api/')) throw httpError(404, '接口不存在。');
      if (method !== 'GET' && method !== 'HEAD') throw httpError(405, '不支持的请求方法。');
      const legacyRun = url.pathname === '/' ? url.searchParams.get('run') : null;
      if (legacyRun && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(legacyRun)) {
        response.writeHead(302, { Location: `/requirements/${encodeURIComponent(legacyRun)}`, 'Cache-Control': 'no-store' });
        return response.end();
      }
      let pagePath = url.pathname;
      if (['/', '/index.html'].includes(pagePath)) pagePath = '/home.html';
      else if (/^\/plugins\/?$/.test(pagePath)) pagePath = '/plugins.html';
      else if (/^\/requirements\/?$/.test(pagePath)) pagePath = '/requirements.html';
      else if (/^\/requirements\/[^/]+\/?$/.test(pagePath)) pagePath = '/index.html';
      const pathname = decodeURIComponent(pagePath);
      const filename = path.resolve(publicDir, `.${pathname}`);
      if (!filename.startsWith(publicDir + path.sep)) throw httpError(404, '页面不存在。');
      let body;
      try { body = await readFile(filename); }
      catch { throw httpError(404, '页面不存在。'); }
      response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
      response.writeHead(200, { 'Content-Type': MIME[path.extname(filename)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      response.end(method === 'HEAD' ? undefined : body);
    } catch (error) {
      const statusCode = error.statusCode || (error.code === 'ENOENT' ? 404 : 500);
      if (!response.headersSent) json(response, statusCode, { error: statusCode >= 500 ? '操作未完成，请查看服务日志后重试。' : error.message });
      else response.end();
      if (statusCode >= 500) console.error('[flow-studio]', error.message);
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  const broadcast = event => {
    const message = `id: ${event.runId}:${event.seq}\nevent: workflow\ndata: ${JSON.stringify(event)}\n\n`;
    for (const stream of streams) {
      if (stream.destroyed || stream.writableLength > 1024 * 1024) { stream.end(); streams.delete(stream); }
      else stream.write(message);
    }
  };
  engine.on('event', broadcast);
  return {
    server, engine, store, pluginStore, runner,
    warm() { void capabilities().catch(() => {}); },
    async close() {
      closing = true;
      try {
        if (typeof engine.shutdown === 'function') await engine.shutdown();
        else for (const run of engine.list({ includeArchived: true })) if (run.status === 'running') await engine.control(run.id, { action: 'pause' });
        engine.off('event', broadcast);
        for (const stream of streams) stream.end();
        streams.clear();
        if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      } finally { releaseLock(); }
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const application = await createApplication();
  const port = Number(process.env.PORT || process.env.FLOW_PORT || '4179');
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('FLOW_PORT 必须为有效端口。');
  application.server.on('error', async error => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，请设置 FLOW_PORT。` : error.message);
    await application.close();
    process.exitCode = 1;
  });
  application.server.listen(port, '127.0.0.1', () => {
    console.log(`DoraFlow: http://127.0.0.1:${port}/`);
    console.log(`数据目录: ${application.store.dataDir}`);
    application.warm();
  });
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try { await application.close(); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
