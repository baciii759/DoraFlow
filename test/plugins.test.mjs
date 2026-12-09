import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PluginStore } from '../server/plugins.mjs';
import { ApiKeyAdapter, PluggableRunner } from '../server/adapters.mjs';
import { syncSkillHub } from '../server/skill-hub.mjs';
import { buildPrompt, WORKFLOW_TEMPLATE } from '../server/workflow.mjs';
import { createApplication } from '../server/index.mjs';

test('PluginStore decouples Agent CLI/API Key and independent MCP/Skill plugins with masked secrets', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-plugins-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new PluginStore({ dataDir: dir });

  // Switch to API Key mode (no CLI or MCP/Skill needed)
  const updated = store.updateAgent({
    mode: 'api',
    api: { baseUrl: 'https://api.example.com/v1/', model: 'gpt-4o', apiKey: 'sk-test-super-secret-9988' },
  });
  assert.equal(updated.agent.mode, 'api');
  assert.equal(updated.agent.api.baseUrl, 'https://api.example.com/v1');
  assert.equal(updated.agent.api.model, 'gpt-4o');
  assert.equal(updated.agent.api.hasApiKey, true);
  assert.equal(updated.agent.api.apiKeyMasked, 'sk-t••••9988');
  assert.equal(Object.hasOwn(updated.agent.api, 'apiKey'), false);
  assert.equal(fs.statSync(path.join(dir, 'plugins.json')).mode & 0o777, 0o600);

  // Updating model without re-sending apiKey preserves stored apiKey
  const kept = store.updateAgent({ mode: 'api', api: { model: 'deepseek-chat' } });
  assert.equal(kept.agent.api.model, 'deepseek-chat');
  assert.equal(kept.agent.api.hasApiKey, true);
  assert.equal(store.loadRaw().agent.api.apiKey, 'sk-test-super-secret-9988');

  // Independent MCP CRUD
  const withMcp = store.mutateMcp({ action: 'upsert', name: 'tapd', transport: 'http', url: 'https://mcp.example.com/tapd', description: 'TAPD MCP' });
  assert.equal(withMcp.mcps.length, 1);
  const mcpId = withMcp.mcps[0].id;
  const toggledMcp = store.mutateMcp({ action: 'toggle', id: mcpId, enabled: false });
  assert.equal(toggledMcp.mcps[0].enabled, false);
  const removedMcp = store.mutateMcp({ action: 'delete', id: mcpId });
  assert.equal(removedMcp.mcps.length, 0);

  // Independent Skill CRUD
  const withSkill = store.mutateSkill({ action: 'upsert', name: 'code-style', path: '/tmp/SKILL.md', steps: 'develop,local-review', instructions: '遵循项目规范' });
  assert.equal(withSkill.skills.length, 1);
  assert.deepEqual(withSkill.skills[0].steps, ['develop', 'local-review']);
  const skillId = withSkill.skills[0].id;
  assert.equal(store.mutateSkill({ action: 'toggle', id: skillId, enabled: false }).skills[0].enabled, false);
  assert.equal(store.mutateSkill({ action: 'delete', id: skillId }).skills.length, 0);
});

test('ApiKeyAdapter executes workflow steps with only an API Key and zero MCPs/Skills', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-api-adapter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const adapter = new ApiKeyAdapter({
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-secret-key-123456',
    fetchImpl: async (url, options) => {
      calls.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  status: 'completed',
                  summary: 'API 模式完成需求澄清',
                  details: '仅通过 API Key 完成本步骤。',
                  questions: [],
                  artifacts: [],
                  evidence: [],
                  confirmationRequired: false,
                  outputs: { workspacePath: '', branch: '', headSha: '', tapdUrl: '', mergeRequestUrl: '', ciUrl: '', releaseFlowId: '', moduleName: '', title: 'API 澄清标题', description: '', testUrl: '', prodUrl: '', requiredSteps: [] },
                }),
              },
            }],
            usage: { total_tokens: 120 },
          });
        },
      };
    },
  });

  const info = await adapter.inspect();
  assert.equal(info.mode, 'api');
  assert.equal(info.authenticated, true);
  assert.deepEqual(info.mcp, []);
  assert.deepEqual(info.skills, []);

  const events = [];
  const handle = adapter.execute({
    run: { id: 'r1', workspacePath: dir, attachments: [] },
    step: WORKFLOW_TEMPLATE[1],
    attemptDir: path.join(dir, 'attempt-1'),
    prompt: '请澄清需求',
    onEvent: ev => events.push(ev),
  });
  const outcome = await handle.promise;
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.error, null);
  assert.equal(outcome.result.summary, 'API 模式完成需求澄清');
  assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(calls[0].headers.Authorization, 'Bearer sk-test-secret-key-123456');
  assert.ok(events.some(e => e.type === 'agent'));
});

test('PluggableRunner and HTTP /api/plugins manage decoupled Agent, MCP, and Skill plugins live', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-plugin-http-'));
  const pluginStore = new PluginStore({ dataDir: dir });
  const runner = new PluggableRunner({ pluginStore });
  const app = await createApplication({ dataDir: dir, pluginStore, runner });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const { token } = await (await fetch(`${base}/api/session`)).json();

  // Plugin config page is served cleanly
  const pageRes = await fetch(`${base}/plugins`);
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /\/plugins\.js/);

  // Configure API Key mode via HTTP
  const agentRes = await fetch(`${base}/api/plugins/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-flow-token': token },
    body: JSON.stringify({ mode: 'api', api: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-deepseek-key-778899' } }),
  });
  assert.equal(agentRes.status, 200);
  const agentData = await agentRes.json();
  assert.equal(agentData.config.agent.mode, 'api');
  assert.equal(agentData.config.agent.api.hasApiKey, true);
  assert.equal(agentData.capabilities.authenticated, true);
  assert.equal(agentData.capabilities.mode, 'api');

  // Add independent MCP and Skill via HTTP
  const mcpRes = await fetch(`${base}/api/plugins/mcps`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-flow-token': token },
    body: JSON.stringify({ action: 'upsert', name: 'github-mcp', transport: 'http', url: 'https://mcp.github.example/sse' }),
  });
  assert.equal(mcpRes.status, 200);
  const skillRes = await fetch(`${base}/api/plugins/skills`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-flow-token': token },
    body: JSON.stringify({ action: 'upsert', name: 'my-review-skill', instructions: '关注边界条件与并发安全', steps: ['local-review'] }),
  });
  assert.equal(skillRes.status, 200);
  const finalPlugins = (await (await fetch(`${base}/api/plugins`)).json()).config;
  assert.equal(finalPlugins.mcps.length, 1);
  assert.equal(finalPlugins.skills.length, 1);

  // Prompt dynamically includes enabled platform MCP & matching Skill
  const prompt = buildPrompt({
    run: { id: 'r1', title: '测试', description: '说明', workspacePath: dir, options: {} },
    step: WORKFLOW_TEMPLATE.find(s => s.id === 'local-review'),
    plugins: finalPlugins,
  });
  assert.match(prompt, /github-mcp/);
  assert.match(prompt, /my-review-skill/);
  assert.match(prompt, /关注边界条件与并发安全/);
});

test('Skill Hub sync clones a git skill repo, deduplicates by priority, binds default steps, and preserves manual skills', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'doraflow-hub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourceRepo = path.join(dir, 'remote-skill-hub');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(path.join(sourceRepo, 'skills', 'codex', 'agy-review'), { recursive: true });
  fs.mkdirSync(path.join(sourceRepo, 'skills', 'cursor', 'agy-review'), { recursive: true });
  fs.mkdirSync(path.join(sourceRepo, 'skills', 'agents', 'wecom-unified'), { recursive: true });
  fs.writeFileSync(path.join(sourceRepo, 'manifest.json'), JSON.stringify({
    skills: ['codex/agy-review', 'cursor/agy-review', 'agents/wecom-unified'],
  }));
  fs.writeFileSync(path.join(sourceRepo, 'skills', 'codex', 'agy-review', 'SKILL.md'), '---\nname: agy-review\ndescription: Codex agy review skill\n---\n# Review\n');
  fs.writeFileSync(path.join(sourceRepo, 'skills', 'cursor', 'agy-review', 'SKILL.md'), '---\nname: agy-review\ndescription: Cursor duplicate\n---\n');
  fs.writeFileSync(path.join(sourceRepo, 'skills', 'agents', 'wecom-unified', 'SKILL.md'), '---\nname: wecom-unified\ndescription: WeCom office CLI\n---\n');
  execFileSync('git', ['init', '-b', 'sync/local-skills', sourceRepo], { stdio: 'ignore' });
  execFileSync('git', ['-C', sourceRepo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', sourceRepo, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', sourceRepo, 'add', '.']);
  execFileSync('git', ['-C', sourceRepo, 'commit', '-m', 'init skills'], { stdio: 'ignore' });

  const store = new PluginStore({ dataDir });
  store.mutateSkill({ action: 'upsert', name: 'manual-custom', instructions: '保留手动 Skill' });
  const synced = await syncSkillHub({ dataDir, repoUrl: sourceRepo });
  const applied = store.applySkillHubSync(synced);

  assert.equal(applied.sync.total, 2);
  assert.equal(applied.sync.added, 2);
  assert.equal(applied.config.skills.length, 3);
  const agy = applied.config.skills.find(s => s.name === 'agy-review');
  assert.equal(agy.hubGroup, 'codex');
  assert.deepEqual(agy.steps, ['local-review']);
  assert.equal(agy.description, 'Codex agy review skill');
  assert.ok(applied.config.skills.some(s => s.name === 'manual-custom' && s.source === 'platform'));

  // Toggling a hub skill is preserved across re-sync
  store.mutateSkill({ action: 'toggle', id: agy.id, enabled: false });
  const resynced = store.applySkillHubSync(await syncSkillHub({ dataDir, repoUrl: sourceRepo }));
  assert.equal(resynced.sync.updated, 2);
  assert.equal(resynced.config.skills.find(s => s.name === 'agy-review').enabled, false);
});
