import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { redact } from './redact.mjs';
import { DEFAULT_SKILL_HUB_URL } from './skill-hub.mjs';

const VALID_MODES = new Set(['cli', 'api']);
const VALID_CLI_PRESETS = new Set(['codex', 'claude', 'custom']);
const VALID_SANDBOXES = new Set(['workspace-write', 'read-only']);
const VALID_TRANSPORTS = new Set(['http', 'stdio']);

function apiError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

function atomicWrite(file, content) {
  privateDirectory(path.dirname(file));
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
  }
}

export function maskSecret(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.length <= 8) return '••••';
  return `${raw.slice(0, 4)}••••${raw.slice(-4)}`;
}

function cleanText(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanUrl(value, label, required = false) {
  const raw = cleanText(value, 2048);
  if (!raw) {
    if (required) throw apiError(`请填写${label}。`);
    return '';
  }
  let parsed;
  try { parsed = new URL(raw); } catch { throw apiError(`${label}必须为有效的 HTTP(S) 地址。`); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw apiError(`${label}格式无效。`);
  }
  return parsed.href.replace(/\/+$/, '');
}

function cleanStringList(value, maxItems = 32, maxLength = 256) {
  if (value === undefined || value === null || value === '') return [];
  const items = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,，]+/).filter(Boolean)
      : null;
  if (!items) throw apiError('列表参数格式无效。');
  return items.slice(0, maxItems).map(item => cleanText(String(item), maxLength)).filter(Boolean);
}

export function defaultPluginConfig(defaultBinary = process.env.FLOW_CODEX_BIN || 'codex') {
  return {
    version: 1,
    agent: {
      mode: 'cli',
      cli: {
        preset: 'codex',
        binary: String(defaultBinary || 'codex'),
        sandbox: 'workspace-write',
        extraArgs: [],
      },
      api: {
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: '',
        timeoutMs: 120_000,
      },
    },
    mcps: [],
    skills: [],
    skillHub: {
      repoUrl: DEFAULT_SKILL_HUB_URL,
      branch: '',
      localDir: '',
      commit: '',
      syncedAt: '',
      count: 0,
    },
    updatedAt: new Date().toISOString(),
  };
}

export class PluginStore {
  constructor({ dataDir, defaultBinary = process.env.FLOW_CODEX_BIN || 'codex' }) {
    if (!dataDir || !path.isAbsolute(dataDir)) throw apiError('数据目录必须为绝对路径。');
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, 'plugins.json');
    this.defaultBinary = String(defaultBinary || 'codex');
    privateDirectory(this.dataDir);
  }

  loadRaw() {
    const defaults = defaultPluginConfig(this.defaultBinary);
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return {
        version: 1,
        agent: {
          mode: VALID_MODES.has(parsed?.agent?.mode) ? parsed.agent.mode : defaults.agent.mode,
          cli: {
            preset: VALID_CLI_PRESETS.has(parsed?.agent?.cli?.preset) ? parsed.agent.cli.preset : defaults.agent.cli.preset,
            binary: cleanText(parsed?.agent?.cli?.binary, 512) || defaults.agent.cli.binary,
            sandbox: VALID_SANDBOXES.has(parsed?.agent?.cli?.sandbox) ? parsed.agent.cli.sandbox : defaults.agent.cli.sandbox,
            extraArgs: Array.isArray(parsed?.agent?.cli?.extraArgs) ? parsed.agent.cli.extraArgs.map(x => cleanText(String(x), 256)).filter(Boolean) : [],
          },
          api: {
            baseUrl: cleanText(parsed?.agent?.api?.baseUrl, 2048) || defaults.agent.api.baseUrl,
            model: cleanText(parsed?.agent?.api?.model, 200) || defaults.agent.api.model,
            apiKey: typeof parsed?.agent?.api?.apiKey === 'string' ? parsed.agent.api.apiKey.trim() : '',
            timeoutMs: Number.isFinite(Number(parsed?.agent?.api?.timeoutMs))
              ? Math.max(10_000, Math.min(600_000, Number(parsed.agent.api.timeoutMs)))
              : defaults.agent.api.timeoutMs,
          },
        },
        mcps: Array.isArray(parsed?.mcps) ? parsed.mcps : [],
        skills: Array.isArray(parsed?.skills) ? parsed.skills : [],
        skillHub: {
          repoUrl: cleanText(parsed?.skillHub?.repoUrl, 2048) || defaults.skillHub.repoUrl,
          branch: cleanText(parsed?.skillHub?.branch, 128),
          localDir: cleanText(parsed?.skillHub?.localDir, 1024),
          commit: cleanText(parsed?.skillHub?.commit, 64),
          syncedAt: cleanText(parsed?.skillHub?.syncedAt, 64),
          count: Number(parsed?.skillHub?.count) || 0,
        },
        updatedAt: parsed?.updatedAt || defaults.updatedAt,
      };
    } catch (cause) {
      if (cause.code === 'ENOENT') return defaults;
      throw cause;
    }
  }

  saveRaw(config) {
    const next = { ...config, version: 1, updatedAt: new Date().toISOString() };
    atomicWrite(this.filePath, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  getPublicConfig() {
    const raw = this.loadRaw();
    const apiKey = raw.agent.api.apiKey || '';
    const secrets = apiKey ? [apiKey] : [];
    const safe = {
      version: raw.version,
      updatedAt: raw.updatedAt,
      agent: {
        mode: raw.agent.mode,
        cli: redact({ ...raw.agent.cli }, { secrets }),
        api: {
          baseUrl: redact(raw.agent.api.baseUrl, { secrets }),
          model: redact(raw.agent.api.model, { secrets }),
          timeoutMs: raw.agent.api.timeoutMs,
          hasApiKey: Boolean(apiKey),
          apiKeyMasked: maskSecret(apiKey),
        },
      },
      mcps: redact(raw.mcps.map(item => ({
        id: item.id,
        name: item.name,
        transport: item.transport,
        url: item.url || '',
        command: item.command || '',
        args: Array.isArray(item.args) ? item.args : [],
        description: item.description || '',
        enabled: item.enabled !== false,
        source: 'platform',
        createdAt: item.createdAt || '',
      })), { secrets }),
      skills: redact(raw.skills.map(item => ({
        id: item.id,
        name: item.name,
        path: item.path || '',
        instructions: item.instructions || '',
        steps: Array.isArray(item.steps) ? item.steps : [],
        description: item.description || '',
        enabled: item.enabled !== false,
        source: item.source === 'skill-hub' ? 'skill-hub' : 'platform',
        hubGroup: item.hubGroup || '',
        hubEntry: item.hubEntry || '',
        createdAt: item.createdAt || '',
      })), { secrets }),
      skillHub: redact({ ...raw.skillHub }, { secrets }),
    };
    return safe;
  }

  updateAgent(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw apiError('Agent 配置无效。');
    const current = this.loadRaw();
    const mode = input.mode ?? current.agent.mode;
    if (!VALID_MODES.has(mode)) throw apiError('Agent 执行模式仅支持 cli 或 api。');

    const cliInput = input.cli && typeof input.cli === 'object' ? input.cli : {};
    const preset = cliInput.preset ?? current.agent.cli.preset;
    if (!VALID_CLI_PRESETS.has(preset)) throw apiError('不支持的 CLI 类型。');
    const presetBinary = { codex: 'codex', claude: 'claude', custom: current.agent.cli.binary }[preset];
    const binary = cleanText(cliInput.binary, 512) || (cliInput.preset && cliInput.preset !== current.agent.cli.preset ? presetBinary : current.agent.cli.binary);
    if (mode === 'cli' && !binary) throw apiError('请填写 Agent CLI 命令或路径。');
    if (/[;&|`$<>]/.test(binary)) throw apiError('CLI 命令不能包含 Shell 控制字符。');
    const sandbox = cliInput.sandbox ?? current.agent.cli.sandbox;
    if (!VALID_SANDBOXES.has(sandbox)) throw apiError('执行沙箱仅支持 workspace-write 或 read-only。');
    const extraArgs = Object.hasOwn(cliInput, 'extraArgs')
      ? cleanStringList(cliInput.extraArgs, 20, 256)
      : current.agent.cli.extraArgs;

    const apiInput = input.api && typeof input.api === 'object' ? input.api : {};
    const baseUrl = Object.hasOwn(apiInput, 'baseUrl')
      ? cleanUrl(apiInput.baseUrl, 'API Base URL', mode === 'api')
      : current.agent.api.baseUrl;
    const model = Object.hasOwn(apiInput, 'model')
      ? cleanText(apiInput.model, 200)
      : current.agent.api.model;
    if (mode === 'api' && !model) throw apiError('使用 API Key 模式时请填写模型名称。');
    let apiKey = current.agent.api.apiKey;
    if (apiInput.clearApiKey === true) apiKey = '';
    else if (typeof apiInput.apiKey === 'string' && apiInput.apiKey.trim()) apiKey = apiInput.apiKey.trim().slice(0, 512);
    if (mode === 'api' && !apiKey) throw apiError('使用 API Key 模式时请填写有效的 API Key。');

    const timeoutMs = Object.hasOwn(apiInput, 'timeoutMs')
      ? Math.max(10_000, Math.min(600_000, Number(apiInput.timeoutMs) || 120_000))
      : current.agent.api.timeoutMs;

    current.agent = {
      mode,
      cli: { preset, binary, sandbox, extraArgs },
      api: { baseUrl: baseUrl || 'https://api.openai.com/v1', model: model || 'gpt-4o-mini', apiKey, timeoutMs },
    };
    this.saveRaw(current);
    return this.getPublicConfig();
  }

  mutateMcp(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw apiError('MCP 配置无效。');
    const action = input.action || 'upsert';
    const current = this.loadRaw();
    if (action === 'delete') {
      const id = cleanText(input.id, 128);
      if (!id) throw apiError('缺少 MCP 插件 ID。');
      current.mcps = current.mcps.filter(item => item.id !== id);
      this.saveRaw(current);
      return this.getPublicConfig();
    }
    if (action === 'toggle') {
      const id = cleanText(input.id, 128);
      const target = current.mcps.find(item => item.id === id);
      if (!target) throw apiError('未找到该 MCP 插件。', 404);
      target.enabled = typeof input.enabled === 'boolean' ? input.enabled : !target.enabled;
      this.saveRaw(current);
      return this.getPublicConfig();
    }
    if (action !== 'upsert') throw apiError('不支持的 MCP 操作。');
    const name = cleanText(input.name, 120);
    if (!name) throw apiError('请填写 MCP 名称。');
    const transport = input.transport || 'http';
    if (!VALID_TRANSPORTS.has(transport)) throw apiError('MCP 传输方式仅支持 http 或 stdio。');
    const url = transport === 'http' ? cleanUrl(input.url, 'MCP 服务地址', true) : '';
    const command = transport === 'stdio' ? cleanText(input.command, 512) : '';
    if (transport === 'stdio' && !command) throw apiError('Stdio 类型的 MCP 请填写启动命令。');
    if (command && /[;&|`$<>]/.test(command)) throw apiError('MCP 命令不能包含 Shell 控制字符。');
    const args = transport === 'stdio' ? cleanStringList(input.args, 32, 256) : [];
    const description = cleanText(input.description, 500);
    const enabled = input.enabled !== false;
    const existing = input.id ? current.mcps.find(item => item.id === input.id) : null;
    if (existing) {
      Object.assign(existing, { name, transport, url, command, args, description, enabled });
    } else {
      if (current.mcps.length >= 64) throw apiError('最多配置 64 个独立 MCP 插件。');
      current.mcps.push({ id: randomUUID(), name, transport, url, command, args, description, enabled, createdAt: new Date().toISOString() });
    }
    this.saveRaw(current);
    return this.getPublicConfig();
  }

  mutateSkill(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw apiError('Skill 配置无效。');
    const action = input.action || 'upsert';
    const current = this.loadRaw();
    if (action === 'delete') {
      const id = cleanText(input.id, 128);
      if (!id) throw apiError('缺少 Skill 插件 ID。');
      current.skills = current.skills.filter(item => item.id !== id);
      this.saveRaw(current);
      return this.getPublicConfig();
    }
    if (action === 'toggle') {
      const id = cleanText(input.id, 128);
      const target = current.skills.find(item => item.id === id);
      if (!target) throw apiError('未找到该 Skill 插件。', 404);
      target.enabled = typeof input.enabled === 'boolean' ? input.enabled : !target.enabled;
      this.saveRaw(current);
      return this.getPublicConfig();
    }
    if (action !== 'upsert') throw apiError('不支持的 Skill 操作。');
    const name = cleanText(input.name, 120);
    if (!name) throw apiError('请填写 Skill 名称。');
    const skillPath = cleanText(input.path, 1024);
    const instructions = cleanText(input.instructions, 8000);
    if (!skillPath && !instructions) throw apiError('请填写 Skill 文件路径或提示词说明。');
    const description = cleanText(input.description, 500);
    const steps = cleanStringList(input.steps, 20, 64);
    const enabled = input.enabled !== false;
    const existing = input.id ? current.skills.find(item => item.id === input.id) : null;
    if (existing) {
      Object.assign(existing, { name, path: skillPath, instructions, steps, description, enabled });
    } else {
      if (current.skills.filter(item => item.source !== 'skill-hub').length >= 128) throw apiError('最多配置 128 个手动 Skill 插件。');
      current.skills.push({ id: randomUUID(), name, path: skillPath, instructions, steps, description, enabled, source: 'platform', createdAt: new Date().toISOString() });
    }
    this.saveRaw(current);
    return this.getPublicConfig();
  }

  applySkillHubSync(syncResult = {}) {
    const current = this.loadRaw();
    const manualSkills = current.skills.filter(item => item.source !== 'skill-hub');
    const prevHubById = new Map(current.skills.filter(item => item.source === 'skill-hub').map(item => [item.id, item]));
    const incoming = Array.isArray(syncResult.skills) ? syncResult.skills : [];
    const now = syncResult.syncedAt || new Date().toISOString();
    let added = 0;
    let updated = 0;
    const mergedHub = incoming.map(item => {
      const prev = prevHubById.get(item.id);
      if (prev) updated++; else added++;
      return {
        id: item.id,
        name: cleanText(item.name, 120),
        path: cleanText(item.path, 1024),
        instructions: prev?.instructions || '',
        steps: prev && Array.isArray(prev.steps) && prev.steps.length ? prev.steps : (Array.isArray(item.steps) ? item.steps : []),
        description: cleanText(item.description, 500),
        enabled: prev ? prev.enabled !== false : item.enabled !== false,
        source: 'skill-hub',
        hubGroup: cleanText(item.hubGroup, 64),
        hubEntry: cleanText(item.hubEntry, 512),
        createdAt: prev?.createdAt || now,
      };
    });
    current.skills = [...manualSkills, ...mergedHub];
    current.skillHub = {
      repoUrl: cleanText(syncResult.repoUrl, 2048) || current.skillHub.repoUrl,
      branch: cleanText(syncResult.branch, 128),
      localDir: cleanText(syncResult.localDir, 1024),
      commit: cleanText(syncResult.commit, 64),
      syncedAt: now,
      count: mergedHub.length,
    };
    this.saveRaw(current);
    return {
      config: this.getPublicConfig(),
      sync: {
        repoUrl: current.skillHub.repoUrl,
        branch: current.skillHub.branch,
        commit: current.skillHub.commit,
        syncedAt: current.skillHub.syncedAt,
        total: mergedHub.length,
        added,
        updated,
      },
    };
  }
}
