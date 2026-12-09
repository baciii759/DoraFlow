const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 8;

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`无法读取图片：${file.name || '未命名图片'}`));
    reader.readAsDataURL(file);
  });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function createIntakeController({
  field,
  form,
  status,
  fileInput = null,
  uploadButton = null,
  uploadCount = null,
  submitButton = null,
  attachmentsEl = null,
  surface = null,
  readFile = readFileAsDataUrl,
  fetchImpl = globalThis.fetch,
  navigate = url => location.assign(url),
  lifecycle = globalThis.window,
}) {
  let busy = false, composing = false, token = '', navigationStarted = false, nextAttachmentId = 1;
  const attachments = [];

  function notice(message, error = false) {
    status.textContent = message;
    status.dataset.error = String(error);
    if (error) field.setAttribute('aria-invalid', 'true');
    else field.removeAttribute('aria-invalid');
  }

  function syncControls() {
    if (uploadButton) uploadButton.disabled = busy;
    if (submitButton) submitButton.disabled = busy;
    if (uploadCount) {
      uploadCount.textContent = String(attachments.length);
      uploadCount.hidden = attachments.length === 0;
    }
    if (attachmentsEl) {
      attachmentsEl.hidden = attachments.length === 0;
      attachmentsEl.innerHTML = attachments.map(item => (
        `<div class="home-att-chip" role="listitem" title="${escapeHtml(item.name)}">`
        + `<img class="home-att-thumb" src="${escapeHtml(item.data)}" alt="${escapeHtml(item.name)}">`
        + `<button type="button" class="home-att-remove" data-remove-att="${item.id}" aria-label="移除图片：${escapeHtml(item.name)}" ${busy ? 'disabled' : ''}>`
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m6 6 12 12M6 18 18 6"/></svg>'
        + '</button></div>'
      )).join('');
    }
  }

  async function addFiles(fileList) {
    if (busy || !fileList) return;
    const incoming = Array.from(fileList);
    if (!incoming.length) return;
    const errors = [];
    for (const file of incoming) {
      if (attachments.length >= MAX_IMAGES) {
        errors.push(`最多上传 ${MAX_IMAGES} 张图片。`);
        break;
      }
      const mediaType = String(file.type || '').toLowerCase() === 'image/jpg' ? 'image/jpeg' : String(file.type || '').toLowerCase();
      if (!ALLOWED_TYPES.has(mediaType)) {
        errors.push(`不支持的文件格式：${file.name || '未知文件'}（仅支持 PNG/JPG/WebP/GIF）。`);
        continue;
      }
      if (typeof file.size === 'number' && file.size > MAX_IMAGE_BYTES) {
        errors.push(`图片超过 5 MB：${file.name || '未命名图片'}。`);
        continue;
      }
      try {
        const data = await readFile(file);
        if (!data) continue;
        const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[mediaType] || 'png';
        const name = (file.name && file.name.trim()) ? file.name.trim() : `image-${nextAttachmentId}.${ext}`;
        attachments.push({ id: nextAttachmentId++, name, mediaType, size: file.size || 0, data });
      } catch (error) {
        errors.push(error.message || '图片读取失败。');
      }
    }
    syncControls();
    if (errors.length) notice(errors[0], true);
    else notice('');
  }

  function removeAttachment(id) {
    if (busy) return;
    const index = attachments.findIndex(item => item.id === Number(id));
    if (index >= 0) {
      attachments.splice(index, 1);
      syncControls();
      if (!busy) notice('');
    }
  }

  async function request(url, { body, refresh = false } = {}) {
    if (body !== undefined && (!token || refresh)) {
      let response;
      try { response = await fetchImpl('/api/session', { credentials: 'same-origin' }); }
      catch { throw new Error('暂时无法连接工作流，输入已保留，请稍后重试。'); }
      let session;
      try { session = await response.json(); } catch { throw new Error('暂时无法连接工作流，输入已保留，请稍后重试。'); }
      if (!response.ok || typeof session.token !== 'string' || !session.token) throw new Error(session.error || '暂时无法连接工作流，输入已保留，请稍后重试。');
      token = session.token;
    }
    const options = { credentials: 'same-origin' };
    if (body !== undefined) Object.assign(options, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Flow-Token': token }, body: JSON.stringify(body) });
    let response;
    try { response = await fetchImpl(url, options); }
    catch { throw new Error('暂时无法连接工作流，输入已保留，请稍后重试。'); }
    if (response.status === 403 && body !== undefined && !refresh) return request(url, { body, refresh: true });
    let result;
    try { result = await response.json(); } catch { throw new Error('工作流返回了无法读取的响应，输入已保留。'); }
    if (!response.ok) throw new Error(result.error || '需求未能提交，输入已保留，请稍后重试。');
    return result;
  }

  async function submit() {
    if (busy) return;
    const input = field.value.trim();
    if (!input && !attachments.length) {
      notice('粘贴 TAPD 链接、描述你想实现的功能，或上传需求图片。', true);
      field.focus();
      return;
    }
    busy = true; navigationStarted = false; field.readOnly = true; form.setAttribute('aria-busy', 'true');
    syncControls();
    notice(attachments.length ? '正在上传图片并创建工作流…' : '正在创建工作流…');
    const payload = { input };
    if (attachments.length) {
      payload.attachments = attachments.map(({ name, mediaType, data }) => ({ name, mediaType, data }));
    }
    let run;
    try {
      run = await request('/api/runs', { body: payload });
      if (!run || typeof run.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(run.id)) throw new Error('工作流未返回有效记录，输入已保留。');
    } catch (error) {
      busy = false; field.readOnly = false; form.removeAttribute('aria-busy'); syncControls(); notice(error.message, true); field.focus(); return;
    }
    notice('需求已保存，正在开始…');
    try { await request(`/api/runs/${encodeURIComponent(run.id)}/control`, { body: { action: 'start' } }); }
    catch { notice('需求已保存，即将进入工作流继续处理。'); }
    navigationStarted = true;
    navigate(`/requirements/${encodeURIComponent(run.id)}`);
  }

  function reset() {
    // A cached page may return after successful navigation. An outstanding POST
    // remains protected so a restoration cannot create a duplicate requirement.
    if (busy && !navigationStarted) return false;
    busy = false; composing = false; navigationStarted = false; token = '';
    field.readOnly = false; form.removeAttribute('aria-busy'); syncControls(); notice('');
    return true;
  }

  field.addEventListener('compositionstart', () => { composing = true; });
  field.addEventListener('compositionend', () => { composing = false; });
  field.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault(); return submit();
  });
  field.addEventListener('input', () => { if (!busy) notice(''); });
  field.addEventListener('paste', event => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === 'file' && /^image\//i.test(item.type)) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length) {
      event.preventDefault();
      void addFiles(files);
    }
  });
  form.addEventListener('submit', event => { event.preventDefault(); return submit(); });

  uploadButton?.addEventListener('click', () => { if (!busy) fileInput?.click(); });
  fileInput?.addEventListener('change', () => {
    if (fileInput.files?.length) void addFiles(fileInput.files);
    fileInput.value = '';
  });
  attachmentsEl?.addEventListener('click', event => {
    const button = event.target?.closest?.('[data-remove-att]');
    if (button) removeAttachment(button.dataset.removeAtt);
  });
  if (surface) {
    let dragDepth = 0;
    surface.addEventListener('dragenter', event => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      event.preventDefault();
      dragDepth++;
      surface.dataset.dragging = 'true';
    });
    surface.addEventListener('dragover', event => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      event.preventDefault();
    });
    surface.addEventListener('dragleave', event => {
      if (!event.dataTransfer?.types?.includes('Files')) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) delete surface.dataset.dragging;
    });
    surface.addEventListener('drop', event => {
      event.preventDefault();
      dragDepth = 0;
      delete surface.dataset.dragging;
      if (event.dataTransfer?.files?.length) void addFiles(event.dataTransfer.files);
    });
  }

  lifecycle?.addEventListener('pageshow', event => { if (event.persisted) reset(); });
  syncControls();
  return { submit, reset, addFiles, removeAttachment, getAttachments: () => attachments.slice() };
}

if (typeof document !== 'undefined') {
  const field = document.querySelector('#intake-input');
  const form = document.querySelector('#intake-form');
  const status = document.querySelector('#intake-status');
  if (field && form && status) {
    try { const draft = sessionStorage.getItem('flow.intakeDraft'); if (draft) { field.value = draft; sessionStorage.removeItem('flow.intakeDraft'); } } catch { /* Optional local draft. */ }
    createIntakeController({
      field,
      form,
      status,
      fileInput: document.querySelector('#intake-files'),
      uploadButton: document.querySelector('#intake-upload-btn'),
      uploadCount: document.querySelector('#intake-upload-count'),
      submitButton: document.querySelector('#intake-submit-btn'),
      attachmentsEl: document.querySelector('#intake-attachments'),
      surface: document.querySelector('#intake-surface'),
    });
  }
}
