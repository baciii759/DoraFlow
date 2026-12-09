import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_SKILL_HUB_URL = 'https://git.woa.com/baciiipan/skill-hub';

export const DEFAULT_STEP_BINDINGS = {
  'tapd-clarify-split-child': ['create'],
  'tapd-gongfeng-feature-branch': ['branch', 'develop'],
  'rainbow-feature-whitelist': ['test-config', 'prod-config'],
  'agy-review': ['local-review'],
  'gongfeng-story-commit-push': ['push'],
  'gongfeng-release-mr': ['mr'],
  'gongfeng-merge-mr': ['remote-review', 'ci', 'mergeback'],
  '03-skill': ['ci'],
  'smurfs-change-log': ['changelog', 'test-writeback', 'prod-writeback'],
  'tapd-story-status-transition': ['tapd'],
};

function apiError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export function validateRepoUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return DEFAULT_SKILL_HUB_URL;
  if (raw.length > 2048 || raw.startsWith('-') || /[;&|`$<>\r\n]/.test(raw)) {
    throw apiError('Skill Hub 仓库地址格式无效。');
  }
  if (/^git@[a-zA-Z0-9._-]+:[a-zA-Z0-9._/-]+(?:\.git)?$/.test(raw)) return raw;
  if (path.isAbsolute(raw)) return raw;
  let parsed;
  try { parsed = new URL(raw); } catch { throw apiError('Skill Hub 仓库地址必须为有效的 Git HTTP(S) 或 SSH 地址。'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw apiError('Skill Hub 仓库地址不支持内嵌凭据或非常规协议。');
  }
  return parsed.href.replace(/\/+$/, '');
}

function sshFallbackForHttps(repoUrl) {
  try {
    const parsed = new URL(repoUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    const repoPath = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!repoPath || !repoPath.includes('/')) return '';
    return `git@${parsed.hostname}:${repoPath.endsWith('.git') ? repoPath : `${repoPath}.git`}`;
  } catch {
    return '';
  }
}

export function parseSkillFrontmatter(content, fallbackName = '') {
  const text = String(content || '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = '';
  let description = '';
  if (match) {
    const lines = match[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const nameMatch = line.match(/^name:\s*(.+)$/);
      if (nameMatch) {
        name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
        continue;
      }
      const descMatch = line.match(/^description:\s*(.*)$/);
      if (descMatch) {
        let value = descMatch[1].trim();
        if (value === '|' || value === '>' || value === '') {
          const folded = [];
          while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
            folded.push(lines[++i].trim());
          }
          value = folded.join(' ');
        }
        description = value.replace(/^['"]|['"]$/g, '').trim();
      }
    }
  }
  return {
    name: (name || fallbackName || 'skill').slice(0, 120),
    description: description.slice(0, 500),
  };
}

function sourcePriority(relEntry) {
  const normalized = String(relEntry || '').replace(/\\/g, '/');
  if (normalized.startsWith('codex/.system/')) return { rank: 4, group: 'system' };
  if (normalized.startsWith('codex/')) return { rank: 0, group: 'codex' };
  if (normalized.startsWith('agents/')) return { rank: 1, group: 'agents' };
  if (normalized.startsWith('cursor/')) return { rank: 2, group: 'cursor' };
  if (normalized.startsWith('claude/')) return { rank: 3, group: 'claude' };
  if (normalized.startsWith('plugins/')) return { rank: 5, group: 'plugins' };
  return { rank: 2, group: 'hub' };
}

function collectSkillFiles(rootDir, maxDepth = 6) {
  const found = [];
  const manifestPath = path.join(rootDir, 'manifest.json');
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (Array.isArray(manifest?.skills) && manifest.skills.length) {
      for (const entry of manifest.skills) {
        if (typeof entry !== 'string' || entry.includes('..')) continue;
        const skillFile = path.join(rootDir, 'skills', entry, 'SKILL.md');
        if (fs.existsSync(skillFile)) found.push({ rel: entry, file: skillFile });
      }
      if (found.length) return found;
    }
  } catch { /* Fallback to directory traversal below. */ }

  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === 'SKILL.md') {
        const rel = path.relative(path.join(rootDir, 'skills'), path.dirname(full));
        const normalizedRel = rel.startsWith('..') ? path.relative(rootDir, path.dirname(full)) : rel;
        found.push({ rel: normalizedRel.replace(/\\/g, '/'), file: full });
      } else if (entry.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  };
  walk(rootDir, 0);
  return found;
}

export function scanSkillHubDirectory(localDir) {
  const candidates = collectSkillFiles(localDir);
  const byName = new Map();
  for (const { rel, file } of candidates) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const fallbackName = path.basename(path.dirname(file));
    const { name, description } = parseSkillFrontmatter(raw, fallbackName);
    const key = name.toLowerCase();
    const { rank, group } = sourcePriority(rel);
    const prev = byName.get(key);
    if (prev && prev._rank <= rank) continue;
    const slug = key.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || fallbackName;
    const defaultSteps = DEFAULT_STEP_BINDINGS[name] || DEFAULT_STEP_BINDINGS[key] || [];
    byName.set(key, {
      _rank: rank,
      id: `hub:${slug}`,
      name,
      path: file,
      description,
      instructions: '',
      steps: defaultSteps,
      enabled: true,
      source: 'skill-hub',
      hubGroup: group,
      hubEntry: rel,
    });
  }
  return Array.from(byName.values())
    .sort((a, b) => (a._rank - b._rank) || a.name.localeCompare(b.name))
    .map(({ _rank, ...item }) => item);
}

async function runGit(args, options = {}) {
  return execFileAsync('git', args, {
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    ...options,
  });
}

async function syncGitRepo({ localDir, repoUrl, branch }) {
  const hasGit = fs.existsSync(path.join(localDir, '.git'));
  const targetRef = branch ? [branch] : [];
  if (hasGit) {
    let currentRemote = '';
    try {
      const res = await runGit(['-C', localDir, 'remote', 'get-url', 'origin']);
      currentRemote = res.stdout.trim();
    } catch { /* Re-clone if remote cannot be read. */ }
    const sameRemote = currentRemote === repoUrl || currentRemote === sshFallbackForHttps(repoUrl);
    if (sameRemote) {
      await runGit(['-C', localDir, 'fetch', '--depth', '1', 'origin', ...targetRef]);
      await runGit(['-C', localDir, 'reset', '--hard', 'FETCH_HEAD']);
      return;
    }
    fs.rmSync(localDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(localDir), { recursive: true, mode: 0o700 });
  const cloneArgs = ['clone', '--depth', '1', ...(branch ? ['--branch', branch] : []), repoUrl, localDir];
  try {
    await runGit(cloneArgs);
  } catch (cause) {
    const sshUrl = sshFallbackForHttps(repoUrl);
    if (!sshUrl) throw cause;
    fs.rmSync(localDir, { recursive: true, force: true });
    await runGit(['clone', '--depth', '1', ...(branch ? ['--branch', branch] : []), sshUrl, localDir]);
  }
}

export async function syncSkillHub({ dataDir, repoUrl = DEFAULT_SKILL_HUB_URL, branch = '' }) {
  if (!dataDir || !path.isAbsolute(dataDir)) throw apiError('数据目录必须为绝对路径。');
  const validatedUrl = validateRepoUrl(repoUrl);
  const cleanBranch = typeof branch === 'string' ? branch.trim().slice(0, 128) : '';
  if (cleanBranch && (cleanBranch.startsWith('-') || /[;&|`$<>\s]/.test(cleanBranch))) {
    throw apiError('分支名称格式无效。');
  }
  const localDir = path.join(path.resolve(dataDir), 'skill-hub');
  try {
    await syncGitRepo({ localDir, repoUrl: validatedUrl, branch: cleanBranch });
  } catch (cause) {
    throw apiError(`拉取 Skill Hub 失败：${cause.stderr?.trim() || cause.message}`, 502);
  }
  let commit = '';
  let resolvedBranch = cleanBranch;
  try {
    commit = (await runGit(['-C', localDir, 'rev-parse', '--short', 'HEAD'])).stdout.trim();
  } catch { /* Optional metadata. */ }
  if (!resolvedBranch) {
    try {
      resolvedBranch = (await runGit(['-C', localDir, 'rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    } catch { /* Optional metadata. */ }
  }
  const skills = scanSkillHubDirectory(localDir);
  return {
    repoUrl: validatedUrl,
    branch: resolvedBranch === 'HEAD' ? '' : resolvedBranch,
    localDir,
    commit,
    syncedAt: new Date().toISOString(),
    skills,
  };
}
