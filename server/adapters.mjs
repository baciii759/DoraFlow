import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CodexRunner, validateResult } from './runner.mjs';
import { environmentSecrets, redact, redactText } from './redact.mjs';

const execFileAsync = promisify(execFile);
const schemaPath = fileURLToPath(new URL('./result-schema.json', import.meta.url));
const resultSchema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

function extractJsonObject(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('模型返回内容为空');
  try { return JSON.parse(trimmed); } catch { /* Try fenced or embedded JSON below. */ }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return JSON.parse(fenced[1].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) return JSON.parse(trimmed.slice(first, last + 1));
  throw new Error('模型输出中未找到有效 JSON 结构');
}

function buildApiUserContent(prompt, run, store) {
  const attachments = Array.isArray(run?.attachments) ? run.attachments : [];
  if (!attachments.length || !store) return prompt;
  const parts = [{ type: 'text', text: prompt }];
  const latestIds = new Set(run.revisions?.at(-1)?.attachmentIds || []);
  let remainingText = 120_000;
  for (const att of attachments.filter(att => latestIds.has(att.id) && !att.mediaType?.startsWith('image/'))) {
    const loaded = store.readAttachment(run.id, att.id);
    if (/^(?:text\/|application\/json$)/.test(loaded.metadata.mediaType)) {
      const content = loaded.buffer.toString('utf8');
      const excerpt = content.slice(0, remainingText);
      remainingText = Math.max(0, remainingText - excerpt.length);
      parts.push({ type: 'text', text: `修改意见附件：${loaded.metadata.name}\n${excerpt}${excerpt.length < content.length ? '\n[附件内容过长，已截断；若完整内容影响实现，需请求补充。]' : ''}` });
    } else {
      parts.push({ type: 'text', text: `修改意见附件：${loaded.metadata.name}（${loaded.metadata.mediaType}）。当前 API 模式没有本地文件读取工具，附件正文未提供；若需要正文才能完成修改，必须返回 blocked，请求切换到可读取本地文件的 CLI 执行器。` });
    }
  }
  for (const att of attachments.filter(att => /^image\/(?:png|jpeg|webp|gif)$/.test(att?.mediaType || '')).slice(-8)) {
    try {
      const loaded = store.readAttachment(run.id, att.id);
      if (loaded?.buffer && loaded.buffer.length <= 8 * 1024 * 1024) {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${loaded.metadata.mediaType};base64,${loaded.buffer.toString('base64')}` },
        });
      }
    } catch { /* Attachment path remains available in text context. */ }
  }
  return parts.length > 1 ? parts : prompt;
}

export class ApiKeyAdapter {
  constructor({ baseUrl, model, apiKey, timeoutMs = 120_000, fetchImpl = globalThis.fetch, store = null }) {
    this.baseUrl = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = String(model || 'gpt-4o-mini');
    this.apiKey = String(apiKey || '');
    this.timeoutMs = Number(timeoutMs) || 120_000;
    this.fetchImpl = fetchImpl;
    this.store = store;
  }

  async inspect() {
    const warnings = [];
    let host = '';
    try { host = new URL(this.baseUrl).hostname; } catch { warnings.push('API Base URL 格式无效。'); }
    const authenticated = Boolean(this.apiKey && host && this.model);
    if (!this.apiKey) warnings.push('尚未配置 API Key，请在插件配置中填写后使用。');
    if (!this.model) warnings.push('尚未填写模型名称。');
    return {
      mode: 'api',
      provider: 'API Key',
      version: `${this.model}${host ? ` @ ${host}` : ''}`,
      authenticated,
      mcp: [],
      skills: [],
      warnings,
    };
  }

  execute({ run, step, attemptDir, prompt, sessionId = null, onEvent = () => {} }) {
    const controller = new AbortController();
    let wasCanceled = false;
    const secrets = [...environmentSecrets(), ...(this.apiKey ? [this.apiKey] : [])];
    const eventFile = path.join(attemptDir, 'events.jsonl');
    const resultFile = path.join(attemptDir, 'result.json');

    const emit = event => {
      const sanitized = redact({ level: 'info', ...event }, { secrets });
      try { fs.appendFileSync(eventFile, `${JSON.stringify(sanitized)}\n`, { mode: 0o600 }); } catch { /* Ignore log write error. */ }
      try { onEvent(sanitized); } catch { /* Subscriber failure must not abort run. */ }
    };

    const cancel = () => {
      if (wasCanceled) return false;
      wasCanceled = true;
      controller.abort();
      return true;
    };

    const promise = (async () => {
      try {
        fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
        if (!this.apiKey) throw new Error('尚未配置 API Key，请先在插件配置中保存 API Key。');
        const endpoint = /\/chat\/completions$/i.test(this.baseUrl)
          ? this.baseUrl
          : `${this.baseUrl}/chat/completions`;
        emit({ type: 'system', message: `调用 API 模型（${this.model}）处理步骤`, detail: { mode: 'api', model: this.model, stepId: step?.id } });

        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        timer.unref?.();
        let response;
        try {
          const systemInstruction = [
            'You are a workflow step execution agent for DoraFlow.',
            'Return ONLY a single valid JSON object matching this exact JSON Schema (no extra keys, no markdown prose outside JSON):',
            JSON.stringify(resultSchema),
          ].join('\n');
          response = await this.fetchImpl(endpoint, {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.apiKey}`,
            },
            body: JSON.stringify({
              model: this.model,
              temperature: 0.2,
              response_format: { type: 'json_object' },
              messages: [
                { role: 'system', content: systemInstruction },
                { role: 'user', content: buildApiUserContent(prompt, run, this.store) },
              ],
            }),
          });
        } finally {
          clearTimeout(timer);
        }

        const rawText = await response.text();
        let body;
        try { body = JSON.parse(rawText); } catch { body = null; }
        if (!response.ok) {
          const detail = body?.error?.message || body?.message || rawText.slice(0, 400) || `HTTP ${response.status}`;
          throw new Error(`API 请求失败（${response.status}）：${detail}`);
        }
        const content = body?.choices?.[0]?.message?.content;
        const textOutput = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n')
            : '';
        if (body?.usage) emit({ type: 'usage', message: '本轮 API 调用已完成', detail: body.usage });
        const parsed = extractJsonObject(textOutput);
        const validated = redact(validateResult(parsed), { secrets, maxLength: 256_000 });
        fs.writeFileSync(resultFile, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
        emit({ type: 'agent', message: validated.summary || '已完成本步骤处理。' });
        return {
          exitCode: 0,
          signal: null,
          sessionId: sessionId || `api:${this.model}`,
          result: validated,
          error: null,
          wasCanceled: false,
        };
      } catch (cause) {
        const message = wasCanceled
          ? '执行已停止'
          : redactText(cause?.name === 'AbortError' ? 'API 请求超时或已取消' : (cause?.message || 'API 执行失败'), { secrets });
        emit({ type: 'system', level: wasCanceled ? 'info' : 'error', message });
        return {
          exitCode: wasCanceled ? null : 1,
          signal: wasCanceled ? 'SIGTERM' : null,
          sessionId: sessionId || null,
          result: null,
          error: message,
          wasCanceled,
        };
      }
    })();

    return { promise, cancel };
  }
}

export class GenericCliAdapter {
  constructor({ preset = 'custom', binary = 'claude', extraArgs = [] }) {
    this.preset = preset;
    this.binary = String(binary || 'claude');
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs : [];
    this.secrets = environmentSecrets();
  }

  async inspect() {
    const warnings = [];
    let versionText = '';
    try {
      const { stdout } = await execFileAsync(this.binary, ['--version'], { timeout: 10_000, env: { ...process.env, NO_COLOR: '1' } });
      versionText = stdout.trim();
    } catch {
      warnings.push(`无法启动 CLI（${this.binary}），请确认命令已安装并在 PATH 中。`);
    }
    return redact({
      mode: 'cli',
      provider: this.preset === 'claude' ? 'Claude CLI' : `自定义 CLI (${this.binary})`,
      version: versionText,
      authenticated: Boolean(versionText),
      mcp: [],
      skills: [],
      warnings,
    }, { secrets: this.secrets });
  }

  execute({ run, step, attemptDir, prompt, sessionId = null, env = null, onEvent = () => {} }) {
    let child = null, finished = false, wasCanceled = false;
    const extraEnv = env && typeof env === 'object' ? env : {};
    const childEnv = { ...process.env, NO_COLOR: '1', ...extraEnv };
    const secrets = [...new Set([...this.secrets, ...environmentSecrets(childEnv)])];
    const eventFile = path.join(attemptDir, 'events.jsonl');
    const resultFile = path.join(attemptDir, 'result.json');
    const emit = event => {
      const sanitized = redact({ level: 'info', ...event }, { secrets });
      try { fs.appendFileSync(eventFile, `${JSON.stringify(sanitized)}\n`, { mode: 0o600 }); } catch { /* Ignore */ }
      try { onEvent(sanitized); } catch { /* Ignore */ }
    };
    const cancel = () => {
      if (finished || wasCanceled) return false;
      wasCanceled = true;
      if (child?.pid) {
        try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM'); } catch { /* Ignore */ }
      }
      return true;
    };
    const promise = new Promise(resolve => {
      let stdout = '', stderr = '';
      const finish = (exitCode, signal) => {
        if (finished) return;
        finished = true;
        let result = null, error = '';
        if (wasCanceled) error = '执行已停止';
        else if (exitCode !== 0) error = `CLI 执行失败（退出码 ${exitCode ?? signal ?? '未知'}）${stderr ? `：${stderr.slice(0, 300)}` : ''}`;
        else {
          try {
            const raw = extractJsonObject(stdout);
            const candidate = raw && typeof raw.result === 'string' ? extractJsonObject(raw.result) : raw;
            result = redact(validateResult(candidate), { secrets, maxLength: 256_000 });
            fs.writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
          } catch (cause) {
            error = `CLI 结果结构无效：${cause.message}`;
          }
        }
        if (error) emit({ type: 'system', level: wasCanceled ? 'info' : 'error', message: error });
        resolve({ exitCode, signal: signal || null, sessionId: sessionId || null, result: error ? null : result, error: error ? redactText(error, { secrets }) : null, wasCanceled });
      };
      try {
        fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
        const schemaHint = `\n\n请仅输出严格符合以下 JSON Schema 的单个 JSON 对象，不要包含额外解释：\n${JSON.stringify(resultSchema)}\n`;
        const args = this.preset === 'claude'
          ? ['-p', '--output-format', 'json', ...this.extraArgs]
          : [...this.extraArgs];
        emit({ type: 'system', message: `启动 CLI（${this.binary}）处理步骤`, detail: { stepId: step?.id, binary: this.binary } });
        child = spawn(this.binary, args, {
          cwd: run.workspacePath,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
          env: childEnv,
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
          stderr += chunk;
          const clean = redactText(chunk.trim(), { secrets });
          if (clean) emit({ type: 'stderr', message: clean });
        });
        child.once('error', cause => { stderr = cause.message; finish(null, null); });
        child.once('close', finish);
        child.stdin.end(`${prompt}${schemaHint}`);
      } catch (cause) {
        stderr = cause.message;
        finish(null, null);
      }
    });
    return { promise, cancel };
  }
}

export class PluggableRunner {
  constructor({ pluginStore, store = null, fetchImpl = globalThis.fetch }) {
    this.pluginStore = pluginStore;
    this.store = store;
    this.fetchImpl = fetchImpl;
  }

  _adapterFor(config) {
    const agent = config.agent;
    if (agent.mode === 'api') {
      return new ApiKeyAdapter({ ...agent.api, fetchImpl: this.fetchImpl, store: this.store });
    }
    if (agent.cli.preset === 'codex') {
      return new CodexRunner({ binary: agent.cli.binary, sandbox: agent.cli.sandbox });
    }
    return new GenericCliAdapter({ preset: agent.cli.preset, binary: agent.cli.binary, extraArgs: agent.cli.extraArgs });
  }

  async inspect() {
    const raw = this.pluginStore.loadRaw();
    const adapter = this._adapterFor(raw);
    const inspected = await adapter.inspect();
    const platformMcps = raw.mcps.map(item => ({
      id: item.id,
      name: item.name,
      enabled: item.enabled !== false,
      transport: item.transport,
      host: item.url ? (() => { try { return new URL(item.url).hostname; } catch { return null; } })() : null,
      source: 'platform',
      description: item.description || '',
    }));
    const discoveredMcps = (inspected.mcp || []).map(item => ({ ...item, source: 'discovered' }));
    const platformSkills = raw.skills.map(item => ({
      id: item.id,
      name: item.name,
      path: item.path || '',
      description: item.description || item.instructions?.slice(0, 120) || '',
      steps: item.steps || [],
      enabled: item.enabled !== false,
      source: 'platform',
    }));
    const discoveredSkills = (inspected.skills || []).map(item => ({ ...item, enabled: true, source: 'discovered' }));
    // Keep platform usable with ONLY Agent CLI or API Key — filter out hardcoded tool warnings if optional
    const warnings = (inspected.warnings || []).filter(msg => !/Rainbow MCP/i.test(msg));
    return {
      mode: raw.agent.mode,
      provider: inspected.provider || (raw.agent.mode === 'api' ? 'API Key' : raw.agent.cli.preset === 'codex' ? 'Codex CLI' : raw.agent.cli.binary),
      version: inspected.version || '',
      authenticated: Boolean(inspected.authenticated),
      mcp: [...platformMcps, ...discoveredMcps],
      skills: [...platformSkills, ...discoveredSkills],
      warnings,
    };
  }

  execute(params) {
    const raw = this.pluginStore.loadRaw();
    const adapter = this._adapterFor(raw);
    return adapter.execute(params);
  }
}
