import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { environmentSecrets, redact, redactText } from './redact.mjs';

const execFileAsync = promisify(execFile);
const schemaPath = fileURLToPath(new URL('./result-schema.json', import.meta.url));
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
const MAX_LINE = 4 * 1024 * 1024;
const MAX_RESULT = 16 * 1024 * 1024;
const VALID_SESSION = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/;

function validateAgainst(value, definition, location = 'result') {
  if (definition.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${location} 必须为对象`);
    for (const key of definition.required || []) {
      if (!Object.hasOwn(value, key)) throw new Error(`${location}.${key} 缺失`);
    }
    for (const [key, item] of Object.entries(value)) {
      const child = definition.properties?.[key];
      if (!child && definition.additionalProperties === false) throw new Error(`${location}.${key} 不在结果结构中`);
      if (child) validateAgainst(item, child, `${location}.${key}`);
    }
  } else if (definition.type === 'array') {
    if (!Array.isArray(value)) throw new Error(`${location} 必须为数组`);
    value.forEach((item, index) => validateAgainst(item, definition.items, `${location}[${index}]`));
  } else if (typeof value !== definition.type) {
    throw new Error(`${location} 必须为 ${definition.type}`);
  }
  if (definition.enum && !definition.enum.includes(value)) throw new Error(`${location} 取值无效`);
}

export function validateResult(value) {
  validateAgainst(value, schema);
  return value;
}

function short(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return fallback;
  try { return JSON.stringify(value); } catch { return fallback; }
}

function errorMessage(error) {
  return typeof error === 'string' ? error : error?.message || short(error, '未知错误');
}

function normalizeEvent(event) {
  const rawType = String(event.type || 'unknown');
  if (rawType === 'thread.started') return { type: 'system', message: '已连接 Codex 会话', detail: { sessionId: event.thread_id }, rawType };
  if (rawType === 'turn.started') return { type: 'system', message: '开始处理当前步骤', rawType };
  if (rawType === 'turn.completed') return { type: 'usage', message: '本轮处理已结束', detail: event.usage || {}, rawType };
  if (rawType === 'turn.failed' || rawType === 'error') return { type: 'system', level: 'error', message: errorMessage(event.error || event.message), rawType };
  const item = event.item;
  if (item && (rawType.startsWith('item.') || rawType.startsWith('item/'))) {
    const itemType = String(item.type || 'item');
    const completed = /completed|finished/.test(rawType);
    const detail = { itemId: item.id, status: item.status };
    if (itemType === 'agent_message') return { type: 'agent', message: short(item.text || item.content), rawType };
    if (itemType === 'command_execution') return {
      type: 'command',
      level: completed && Number.isInteger(item.exit_code) && item.exit_code !== 0 ? 'error' : 'info',
      message: `${completed ? '命令结束' : '执行命令'}：${short(item.command)}`,
      detail: { ...detail, command: item.command, output: item.aggregated_output, exitCode: item.exit_code },
      rawType,
    };
    if (itemType === 'mcp_tool_call') return {
      type: 'tool',
      level: item.error ? 'error' : 'info',
      message: `${completed ? '工具返回' : '调用工具'}：${short(item.server)} / ${short(item.tool)}`,
      detail: { ...detail, server: item.server, tool: item.tool, arguments: item.arguments, result: item.result, error: item.error },
      rawType,
    };
    if (itemType === 'file_change') return { type: 'tool', message: '更新了工作区文件', detail: { ...detail, changes: item.changes }, rawType };
    if (itemType === 'web_search') return { type: 'tool', message: `检索资料：${short(item.query)}`, detail, rawType };
    if (itemType === 'todo_list') return { type: 'system', message: '更新步骤计划', detail: { ...detail, items: item.items }, rawType };
    if (itemType === 'reasoning') return null;
    return { type: 'tool', message: `${completed ? '完成' : '处理'}：${itemType}`, detail: { ...detail, ...item }, rawType };
  }
  if (/mcp|tool/i.test(rawType)) return { type: 'tool', message: short(event.message || event.tool || rawType), detail: event, rawType };
  return { type: 'system', message: short(event.message || rawType), detail: event, rawType };
}

function feedLines(stream, consume, onOversized) {
  let buffer = '', discarding = false;
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    for (const part of chunk.split(/(?<=\n)/)) {
      if (!discarding) buffer += part;
      if (buffer.length > MAX_LINE) { buffer = ''; discarding = true; onOversized(); }
      if (part.endsWith('\n')) {
        if (!discarding) consume(buffer.replace(/\r?\n$/, ''));
        buffer = ''; discarding = false;
      }
    }
  });
  return () => { if (buffer && !discarding) consume(buffer); buffer = ''; };
}

function atomicPrivate(file, content) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, content, { mode: 0o600 });
  fs.renameSync(temp, file);
}

async function readSkills() {
  const roots = [
    [path.join(os.homedir(), '.codex', 'skills'), 5],
    [path.join(os.homedir(), '.agents', 'skills'), 5],
    [path.join(os.homedir(), '.cursor', 'skills'), 4],
    [path.join(os.homedir(), '.claude', 'skills'), 4],
    [path.join(os.homedir(), '.codex', 'plugins', 'cache'), 7],
  ];
  const visited = new Set(), skills = [];
  let directories = 0;
  async function walk(directory, remaining) {
    if (remaining < 0 || directories++ > 15_000 || skills.length >= 800) return;
    let real;
    try { real = await fsp.realpath(directory); } catch { return; }
    if (visited.has(real)) return;
    visited.add(real);
    let entries;
    try { entries = await fsp.readdir(real, { withFileTypes: true }); } catch { return; }
    if (entries.some(entry => entry.name === 'SKILL.md' && entry.isFile())) {
      try {
        const filename = path.join(real, 'SKILL.md');
        const text = (await fsp.readFile(filename, 'utf8')).slice(0, 20_000);
        const front = text.match(/^---\s*\n([\s\S]*?)\n---/u)?.[1] || '';
        const name = front.match(/^name:\s*(.+)$/mu)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || path.basename(real);
        const description = front.match(/^description:\s*(.+)$/mu)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || '';
        skills.push({ id: filename, name, path: filename, description: description.slice(0, 800) });
      } catch { /* A skill can disappear during a plugin update. */ }
      return;
    }
    for (const entry of entries) {
      if (['node_modules', '.git', 'assets', 'references', 'scripts', 'tests', 'test', 'data', 'runtime'].includes(entry.name)) continue;
      if (entry.isDirectory() || entry.isSymbolicLink()) await walk(path.join(real, entry.name), remaining - 1);
    }
  }
  await Promise.all(roots.map(([root, depth]) => walk(root, depth)));
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export class CodexRunner {
  constructor({ binary = process.env.FLOW_CODEX_BIN || 'codex', sandbox = 'workspace-write' } = {}) {
    if (!['read-only', 'workspace-write'].includes(sandbox)) throw new Error('仅支持 read-only 或 workspace-write 执行模式');
    this.binary = binary;
    this.sandbox = sandbox;
    this.secrets = environmentSecrets();
  }

  async inspect() {
    const warnings = [];
    const command = async args => {
      try { return await execFileAsync(this.binary, args, { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } }); }
      catch (error) { return { error, stdout: error.stdout || '', stderr: error.stderr || '' }; }
    };
    const [version, login, configuration, skills] = await Promise.all([
      command(['--version']), command(['login', 'status']), command(['mcp', 'list', '--json']), readSkills(),
    ]);
    let mcp = [];
    if (configuration.error) warnings.push('未能读取 Codex MCP 配置，请检查 CLI 配置。');
    else {
      try {
        const parsed = JSON.parse(configuration.stdout);
        const entries = Array.isArray(parsed) ? parsed : parsed.servers || [];
        mcp = entries.map(server => {
          const transport = server.transport || {};
          let host = null;
          try { host = transport.url ? new URL(transport.url).hostname : null; } catch { /* Invalid URL is reported by Codex. */ }
          return { name: String(server.name || ''), enabled: server.enabled !== false, transport: String(transport.type || (transport.command ? 'stdio' : 'http')), host };
        });
      } catch { warnings.push('Codex MCP 配置返回了无法识别的格式。'); }
    }
    if (version.error) warnings.push('无法启动 Codex CLI。');
    const authenticated = !login.error && /logged in|已登录/i.test(`${login.stdout}\n${login.stderr}`);
    if (!authenticated) warnings.push('Codex 尚未登录，请在终端运行 codex login。');
    if (!mcp.some(server => server.enabled && /rainbow/i.test(server.name))) warnings.push('当前 Codex 配置未发现 Rainbow MCP；配置节点执行时需核对可用入口。');
    return redact({ version: version.error ? '' : version.stdout.trim(), authenticated, mcp, skills, warnings }, { secrets: this.secrets });
  }

  execute({ run, step, attemptDir, prompt, sessionId = null, env = null, onEvent = () => {} }) {
    let child = null, finished = false, wasCanceled = false, killTimer = null;
    let capturedSession = sessionId, turnCompleted = false, turnFailure = '', spawnFailure = '';
    const resultFile = path.join(attemptDir, 'result.json');
    const eventFile = path.join(attemptDir, 'events.jsonl');
    const stderrFile = path.join(attemptDir, 'stderr.log');
    const extraEnv = env && typeof env === 'object' ? env : {};
    const childEnv = { ...process.env, NO_COLOR: '1', ...extraEnv };
    const secrets = [...new Set([...this.secrets, ...environmentSecrets(childEnv)])];
    const emit = event => {
      const sanitized = redact({ level: 'info', ...event }, { secrets });
      try { fs.appendFileSync(eventFile, `${JSON.stringify(sanitized)}\n`, { mode: 0o600 }); } catch { /* Completion will surface inaccessible output. */ }
      try { onEvent(sanitized); } catch { /* A UI subscriber must not stop the child. */ }
    };
    const cancel = () => {
      if (finished || wasCanceled) return false;
      wasCanceled = true;
      if (child?.pid) {
        const signal = value => {
          try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, value); }
          catch (error) { if (error.code !== 'ESRCH') emit({ type: 'system', level: 'error', message: '终止执行进程失败', detail: error.message }); }
        };
        signal('SIGTERM');
        killTimer = setTimeout(() => { if (!finished) signal('SIGKILL'); }, 1500);
        killTimer.unref();
      }
      return true;
    };
    const promise = new Promise(resolve => {
      let flushStdout = () => {}, flushStderr = () => {};
      const finish = (exitCode, signal) => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        flushStdout(); flushStderr();
        let result = null, error = '';
        try {
          if (fs.existsSync(resultFile)) {
            const size = fs.statSync(resultFile).size;
            if (size > MAX_RESULT) throw new Error('Codex 返回的结果过大');
            const text = fs.readFileSync(resultFile, 'utf8');
            if (text.trim()) {
              const candidate = validateResult(JSON.parse(text));
              result = redact(candidate, { secrets, maxLength: 256_000 });
              atomicPrivate(resultFile, `${JSON.stringify(result, null, 2)}\n`);
            }
          }
        } catch (failure) {
          error = `Codex 结果结构无效：${errorMessage(failure)}`;
          // The CLI writes this file; replace invalid output before it can be read later.
          try { atomicPrivate(resultFile, `${JSON.stringify({ error: redactText(error, { secrets }) })}\n`); } catch { /* The engine also records the failure. */ }
        }
        if (wasCanceled) error = '执行已停止';
        else if (spawnFailure) error = `无法启动 Codex：${spawnFailure}`;
        else if (exitCode !== 0) error = `Codex 执行失败（退出码 ${exitCode ?? signal ?? '未知'}）${turnFailure ? `：${turnFailure}` : ''}`;
        else if (turnFailure) error = `Codex 本轮执行失败：${turnFailure}`;
        else if (!turnCompleted) error = 'Codex 未确认本轮执行完成，结果需核实';
        else if (!result && !error) error = 'Codex 未返回符合结构的步骤结果';
        if (error) emit({ type: 'system', level: wasCanceled ? 'info' : 'error', message: error });
        resolve({ exitCode, signal: signal || null, sessionId: capturedSession || null, result: error ? null : result, error: error ? redactText(error, { secrets }) : null, wasCanceled });
      };
      try {
        if (!run?.workspacePath || !path.isAbsolute(run.workspacePath) || !fs.statSync(run.workspacePath).isDirectory()) throw new Error('工作目录必须是存在的绝对路径');
        if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('缺少当前步骤指令');
        if (sessionId && !VALID_SESSION.test(sessionId)) throw new Error('Codex 会话标识无效');
        if (!path.isAbsolute(attemptDir)) throw new Error('执行记录目录必须是绝对路径');
        fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
        fs.chmodSync(attemptDir, 0o700);
        fs.writeFileSync(resultFile, '', { flag: 'wx', mode: 0o600 });
        fs.writeFileSync(eventFile, '', { flag: 'wx', mode: 0o600 });
        fs.writeFileSync(stderrFile, '', { flag: 'wx', mode: 0o600 });
        // Keep filesystem sandboxing while routing MCP/command approval requests
        // through Codex's supported automatic reviewer. Explicit session config
        // also updates a resumed thread previously saved with policy "never".
        const sandbox = ['ci', 'mr-status'].includes(step?.id) ? 'read-only' : this.sandbox;
        const args = ['-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"', '-s', sandbox, '-C', run.workspacePath, 'exec'];
        if (sessionId) args.push('resume');
        const imageAttachments = (Array.isArray(run.attachments) ? run.attachments : [])
          .filter(attachment => /^image\/(?:png|jpeg|webp|gif)$/.test(attachment?.mediaType || '')
            && typeof attachment.path === 'string' && path.isAbsolute(attachment.path))
          .slice(-8);
        for (const attachment of imageAttachments) args.push('--image', attachment.path);
        args.push('--json', '--skip-git-repo-check', '--output-schema', schemaPath, '--output-last-message', resultFile);
        if (sessionId) args.push(sessionId);
        args.push('-');
        emit({ type: 'system', message: sessionId ? '继续已有 Codex 会话' : '启动 Codex 处理步骤', detail: { stepId: step?.id, workspacePath: run.workspacePath, sandbox, approvalPolicy: 'on-request', approvalReviewer: 'auto_review' } });
        child = spawn(this.binary, args, {
          cwd: run.workspacePath,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
          env: childEnv,
        });
        flushStdout = feedLines(child.stdout, line => {
          if (!line.trim()) return;
          let event;
          try { event = JSON.parse(line); }
          catch { emit({ type: 'system', message: line }); return; }
          if (typeof event.thread_id === 'string' && VALID_SESSION.test(event.thread_id)) capturedSession = event.thread_id;
          if (event.type === 'turn.started') { turnCompleted = false; turnFailure = ''; }
          if (event.type === 'turn.completed') turnCompleted = true;
          if (event.type === 'turn.failed') turnFailure = errorMessage(event.error || event.message);
          const normalized = normalizeEvent(event);
          if (normalized) emit(normalized);
        }, () => emit({ type: 'system', message: '一条执行输出过长，已省略其正文' }));
        flushStderr = feedLines(child.stderr, line => {
          if (!line.trim()) return;
          const text = redactText(line, { secrets });
          fs.appendFileSync(stderrFile, `${text}\n`, { mode: 0o600 });
          emit({ type: 'stderr', message: text });
        }, () => emit({ type: 'system', message: '一条诊断输出过长，已省略其正文' }));
        child.once('error', failure => { spawnFailure = errorMessage(failure); finish(null, null); });
        child.once('close', finish);
        child.stdin.on('error', failure => { if (failure.code !== 'EPIPE') emit({ type: 'system', level: 'error', message: `发送步骤指令失败：${failure.message}` }); });
        child.stdin.end(prompt);
        if (wasCanceled) cancel();
      } catch (failure) {
        spawnFailure = errorMessage(failure);
        finish(null, null);
      }
    });
    return { promise, cancel };
  }
}
