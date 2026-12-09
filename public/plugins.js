const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

let token = '';
let state = { config: null, capabilities: null, mode: 'cli', skillQuery: '' };
let toastTimer;

function toast(message, error = false) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.dataset.error = String(error);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
}

async function ensureToken(force = false) {
  if (token && !force) return token;
  const response = await fetch('/api/session', { credentials: 'same-origin' });
  const data = await response.json();
  if (!response.ok || !data.token) throw new Error(data.error || '无法获取会话凭证。');
  token = data.token;
  return token;
}

async function api(url, { body, refresh = false } = {}) {
  const options = { credentials: 'same-origin' };
  if (body !== undefined) {
    const t = await ensureToken(refresh);
    Object.assign(options, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Flow-Token': t },
      body: JSON.stringify(body),
    });
  }
  const response = await fetch(url, options);
  if (response.status === 403 && body !== undefined && !refresh) return api(url, { body, refresh: true });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

function setMode(mode) {
  state.mode = mode === 'api' ? 'api' : 'cli';
  for (const btn of document.querySelectorAll('[data-agent-mode]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.agentMode === state.mode));
  }
  $('#agent-cli-fields').hidden = state.mode !== 'cli';
  $('#agent-api-fields').hidden = state.mode !== 'api';
}

function render() {
  const { config, capabilities } = state;
  if (!config) return;
  const agent = config.agent || {};
  setMode(agent.mode || 'cli');

  $('#cli-preset').value = agent.cli?.preset || 'codex';
  $('#cli-binary').value = agent.cli?.binary || 'codex';
  $('#cli-sandbox').value = agent.cli?.sandbox || 'workspace-write';
  $('#cli-extra').value = Array.isArray(agent.cli?.extraArgs) ? agent.cli.extraArgs.join(' ') : '';

  $('#api-base-url').value = agent.api?.baseUrl || 'https://api.openai.com/v1';
  $('#api-model').value = agent.api?.model || 'gpt-4o-mini';
  $('#api-key').value = '';
  $('#api-key-hint').textContent = agent.api?.hasApiKey ? `已保存（${agent.api.apiKeyMasked}）` : '未配置';

  const badge = $('#agent-status-badge');
  const ready = Boolean(capabilities?.authenticated);
  badge.dataset.ready = String(ready);
  badge.textContent = ready
    ? `${capabilities?.provider || (agent.mode === 'api' ? 'API Key' : 'Agent CLI')} 已就绪${capabilities?.version ? ` · ${capabilities.version}` : ''}`
    : `${capabilities?.provider || '执行引擎'} 待配置`;

  const warnings = capabilities?.warnings || [];
  const warnEl = $('#agent-warnings');
  warnEl.hidden = !warnings.length;
  warnEl.innerHTML = warnings.map(text => `<p>${escape(text)}</p>`).join('');

  // Platform MCPs
  const platformMcps = Array.isArray(config.mcps) ? config.mcps : [];
  const discoveredMcps = (capabilities?.mcp || []).filter(item => item.source === 'discovered');
  $('#mcp-count').textContent = String(platformMcps.length);
  $('#mcp-platform-list').innerHTML = platformMcps.length
    ? platformMcps.map(item => `
      <div class="pg-item">
        <div class="pg-item-main">
          <div class="pg-item-title">
            <strong>${escape(item.name)}</strong>
            <span class="pg-pill">${escape(item.transport.toUpperCase())}</span>
            <span class="pg-pill ${item.enabled ? '' : 'is-muted'}">${item.enabled ? '已启用' : '已停用'}</span>
          </div>
          <p class="pg-item-sub"><code>${escape(item.transport === 'http' ? item.url : [item.command, ...(item.args || [])].join(' '))}</code>${item.description ? ` · ${escape(item.description)}` : ''}</p>
        </div>
        <div class="pg-item-actions">
          <button type="button" class="pg-button pg-quiet" data-mcp-toggle="${escape(item.id)}" data-enabled="${item.enabled}">${item.enabled ? '停用' : '启用'}</button>
          <button type="button" class="pg-button pg-danger" data-mcp-delete="${escape(item.id)}">移除</button>
        </div>
      </div>`).join('')
    : '<p class="pg-empty">尚未添加独立 MCP 插件（可选，不影响平台核心使用）。</p>';

  $('#mcp-discovered-wrap').hidden = !discoveredMcps.length;
  $('#mcp-discovered-count').textContent = String(discoveredMcps.length);
  $('#mcp-discovered-list').innerHTML = discoveredMcps.map(item => `
    <div class="pg-item">
      <div class="pg-item-main">
        <div class="pg-item-title">
          <strong>${escape(item.name)}</strong>
          <span class="pg-pill is-muted">${escape(item.transport || 'cli')}</span>
          <span class="pg-pill ${item.enabled ? '' : 'is-muted'}">${item.enabled ? '已启用' : '未启用'}</span>
        </div>
        ${item.host ? `<p class="pg-item-sub"><code>${escape(item.host)}</code></p>` : ''}
      </div>
    </div>`).join('');

  // Skill Hub metadata
  const hub = config.skillHub || {};
  const hubInput = $('#skill-hub-url');
  if (hubInput && document.activeElement !== hubInput) {
    hubInput.value = hub.repoUrl || 'https://git.woa.com/baciiipan/skill-hub';
  }
  const hubMeta = $('#skill-hub-meta');
  if (hubMeta) {
    hubMeta.textContent = hub.syncedAt
      ? `已同步 ${hub.count || 0} 个 Skill${hub.branch ? ` · 分支 ${hub.branch}` : ''}${hub.commit ? ` · 提交 ${hub.commit}` : ''} · 更新于 ${new Date(hub.syncedAt).toLocaleString('zh-CN', { hour12: false })}`
      : '点击「拉取 Skill 列表」从远程仓库同步最新 Skill 目录并直接用于工作流。';
  }

  // Platform & Hub Skills
  const platformSkills = Array.isArray(config.skills) ? config.skills : [];
  const discoveredSkills = (capabilities?.skills || []).filter(item => item.source === 'discovered');
  const query = state.skillQuery.trim().toLowerCase();
  const filteredSkills = query
    ? platformSkills.filter(item => `${item.name} ${item.description || ''} ${item.hubGroup || ''} ${(item.steps || []).join(' ')}`.toLowerCase().includes(query))
    : platformSkills;
  $('#skill-count').textContent = String(platformSkills.length);
  const toolbar = $('#skill-toolbar');
  if (toolbar) toolbar.hidden = platformSkills.length <= 6;
  const filterMeta = $('#skill-filter-meta');
  if (filterMeta) filterMeta.textContent = query ? `匹配 ${filteredSkills.length} / ${platformSkills.length} 个` : `共 ${platformSkills.length} 个（已启用 ${platformSkills.filter(s => s.enabled !== false).length}）`;
  $('#skill-platform-list').innerHTML = filteredSkills.length
    ? filteredSkills.map(item => `
      <div class="pg-item">
        <div class="pg-item-main">
          <div class="pg-item-title">
            <strong>${escape(item.name)}</strong>
            ${item.source === 'skill-hub' ? `<span class="pg-pill is-hub">Skill Hub${item.hubGroup ? ` · ${escape(item.hubGroup)}` : ''}</span>` : ''}
            <span class="pg-pill">${item.steps?.length ? escape(item.steps.join(', ')) : '全局'}</span>
            <span class="pg-pill ${item.enabled ? '' : 'is-muted'}">${item.enabled ? '已启用' : '已停用'}</span>
          </div>
          <p class="pg-item-sub">${item.path ? `<code>${escape(item.path)}</code>` : ''}${item.path && (item.instructions || item.description) ? ' · ' : ''}${escape(item.instructions || item.description || '')}</p>
        </div>
        <div class="pg-item-actions">
          <button type="button" class="pg-button pg-quiet" data-skill-toggle="${escape(item.id)}" data-enabled="${item.enabled}">${item.enabled ? '停用' : '启用'}</button>
          <button type="button" class="pg-button pg-danger" data-skill-delete="${escape(item.id)}">移除</button>
        </div>
      </div>`).join('')
    : `<p class="pg-empty">${query ? '没有匹配的 Skill。' : '尚未添加独立 Skill 插件（可点击上方一键拉取 Skill Hub 列表，或手动添加）。'}</p>`;

  $('#skill-discovered-wrap').hidden = !discoveredSkills.length;
  $('#skill-discovered-count').textContent = String(discoveredSkills.length);
  $('#skill-discovered-list').innerHTML = discoveredSkills.map(item => `
    <div class="pg-item">
      <div class="pg-item-main">
        <div class="pg-item-title"><strong>${escape(item.name || item.id)}</strong></div>
        <p class="pg-item-sub">${item.description ? `${escape(item.description)} · ` : ''}<code>${escape(item.path)}</code></p>
      </div>
    </div>`).join('');
}

async function load(refresh = false) {
  try {
    const data = await api('/api/plugins' + (refresh ? '?refresh=1' : ''));
    state.config = data.config;
    state.capabilities = data.capabilities;
    render();
  } catch (error) {
    toast(error.message, true);
  }
}

for (const btn of document.querySelectorAll('[data-agent-mode]')) {
  btn.addEventListener('click', () => setMode(btn.dataset.agentMode));
}

$('#cli-preset')?.addEventListener('change', event => {
  const preset = event.target.value;
  if (preset === 'codex') $('#cli-binary').value = 'codex';
  else if (preset === 'claude') $('#cli-binary').value = 'claude';
});

$('#agent-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const saveBtn = $('#save-agent-btn');
  saveBtn.disabled = true;
  try {
    const payload = {
      mode: state.mode,
      cli: {
        preset: $('#cli-preset').value,
        binary: $('#cli-binary').value.trim(),
        sandbox: $('#cli-sandbox').value,
        extraArgs: $('#cli-extra').value.trim(),
      },
      api: {
        baseUrl: $('#api-base-url').value.trim(),
        model: $('#api-model').value.trim(),
        ...( $('#api-key').value.trim() ? { apiKey: $('#api-key').value.trim() } : {} ),
      },
    };
    const data = await api('/api/plugins/agent', { body: payload });
    state.config = data.config;
    state.capabilities = data.capabilities;
    render();
    toast('执行引擎配置已保存并生效。');
  } catch (error) {
    toast(error.message, true);
  } finally {
    saveBtn.disabled = false;
  }
});

$('#refresh-plugins-btn')?.addEventListener('click', async () => {
  await load(true);
  toast('已刷新插件与执行引擎状态。');
});

$('#mcp-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const transport = $('#mcp-transport').value;
  const target = $('#mcp-target').value.trim();
  const parts = transport === 'stdio' ? target.split(/\s+/).filter(Boolean) : [];
  try {
    const data = await api('/api/plugins/mcps', {
      body: {
        action: 'upsert',
        name: $('#mcp-name').value.trim(),
        transport,
        url: transport === 'http' ? target : '',
        command: transport === 'stdio' ? (parts[0] || '') : '',
        args: transport === 'stdio' ? parts.slice(1) : [],
        description: $('#mcp-desc').value.trim(),
      },
    });
    state.config = data.config;
    state.capabilities = data.capabilities;
    $('#mcp-form').reset();
    render();
    toast('已添加 MCP 插件。');
  } catch (error) {
    toast(error.message, true);
  }
});

$('#mcp-platform-list')?.addEventListener('click', async event => {
  const toggleBtn = event.target.closest('[data-mcp-toggle]');
  const deleteBtn = event.target.closest('[data-mcp-delete]');
  try {
    if (toggleBtn) {
      const data = await api('/api/plugins/mcps', {
        body: { action: 'toggle', id: toggleBtn.dataset.mcpToggle, enabled: toggleBtn.dataset.enabled !== 'true' },
      });
      state.config = data.config; state.capabilities = data.capabilities; render();
      toast('已更新 MCP 状态。');
    } else if (deleteBtn) {
      const data = await api('/api/plugins/mcps', { body: { action: 'delete', id: deleteBtn.dataset.mcpDelete } });
      state.config = data.config; state.capabilities = data.capabilities; render();
      toast('已移除 MCP 插件。');
    }
  } catch (error) {
    toast(error.message, true);
  }
});

$('#skill-hub-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('#sync-skill-hub-btn');
  btn.disabled = true;
  const originalText = btn.textContent;
  btn.textContent = '拉取中…';
  try {
    const data = await api('/api/plugins/skill-hub/sync', {
      body: { repoUrl: $('#skill-hub-url').value.trim() },
    });
    state.config = data.config;
    state.capabilities = data.capabilities;
    render();
    toast(`已同步 ${data.sync?.total ?? 0} 个 Skill（新增 ${data.sync?.added ?? 0}，更新 ${data.sync?.updated ?? 0}）。`);
  } catch (error) {
    toast(error.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
});

$('#skill-search')?.addEventListener('input', event => {
  state.skillQuery = event.target.value || '';
  render();
});

$('#skill-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const data = await api('/api/plugins/skills', {
      body: {
        action: 'upsert',
        name: $('#skill-name').value.trim(),
        path: $('#skill-path').value.trim(),
        steps: $('#skill-steps').value.trim(),
        instructions: $('#skill-desc').value.trim(),
      },
    });
    state.config = data.config;
    state.capabilities = data.capabilities;
    $('#skill-form').reset();
    render();
    toast('已添加 Skill 插件。');
  } catch (error) {
    toast(error.message, true);
  }
});

$('#skill-platform-list')?.addEventListener('click', async event => {
  const toggleBtn = event.target.closest('[data-skill-toggle]');
  const deleteBtn = event.target.closest('[data-skill-delete]');
  try {
    if (toggleBtn) {
      const data = await api('/api/plugins/skills', {
        body: { action: 'toggle', id: toggleBtn.dataset.skillToggle, enabled: toggleBtn.dataset.enabled !== 'true' },
      });
      state.config = data.config; state.capabilities = data.capabilities; render();
      toast('已更新 Skill 状态。');
    } else if (deleteBtn) {
      const data = await api('/api/plugins/skills', { body: { action: 'delete', id: deleteBtn.dataset.skillDelete } });
      state.config = data.config; state.capabilities = data.capabilities; render();
      toast('已移除 Skill 插件。');
    }
  } catch (error) {
    toast(error.message, true);
  }
});

void load();
