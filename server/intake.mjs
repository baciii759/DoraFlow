import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_IMAGE_TYPES, MAX_ATTACHMENT_BYTES, MAX_REVISION_ATTACHMENT_BYTES, MAX_REVISION_TOTAL_BYTES, detectImageType, validateRevisionAttachment } from './store.mjs';

const applicationRoot = fs.realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const MAX_ATTACHMENTS = 8;
const inputError = message => Object.assign(new Error(message), { statusCode: 400 });

export function normalizeAttachments(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw inputError('附件格式无效。');
  if (value.length > MAX_ATTACHMENTS) throw inputError(`单次最多上传 ${MAX_ATTACHMENTS} 张图片。`);
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw inputError(`第 ${index + 1} 个附件格式无效。`);
    const rawData = typeof item.data === 'string' ? item.data.trim() : '';
    if (!rawData) throw inputError(`第 ${index + 1} 张图片内容为空。`);
    let declaredType = typeof item.mediaType === 'string' ? item.mediaType.trim().toLowerCase() : '';
    let base64 = rawData;
    const dataUrl = rawData.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (dataUrl) {
      if (!declaredType) declaredType = dataUrl[1].toLowerCase();
      base64 = dataUrl[2].replace(/\s+/g, '');
    } else if (/^data:/i.test(rawData)) {
      throw inputError('仅支持 Base64 编码的 PNG、JPG、WebP 或 GIF 图片。');
    } else {
      base64 = rawData.replace(/\s+/g, '');
    }
    if (declaredType === 'image/jpg') declaredType = 'image/jpeg';
    if (!base64 || base64.length > Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 16 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw inputError(`第 ${index + 1} 张图片数据无效或超过 5 MB 限制。`);
    }
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES) throw inputError(`第 ${index + 1} 张图片超过 5 MB 限制。`);
    const detected = detectImageType(buffer);
    if (!detected || !ALLOWED_IMAGE_TYPES[detected]) throw inputError(`第 ${index + 1} 个文件不是受支持的图片格式（仅支持 PNG/JPG/WebP/GIF）。`);
    if (declaredType && declaredType !== detected) throw inputError(`第 ${index + 1} 张图片类型与文件内容不一致。`);
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 200) : `image-${index + 1}.${ALLOWED_IMAGE_TYPES[detected]}`;
    return { name, mediaType: detected, buffer };
  });
}

export function normalizeRevisionAttachments(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw inputError('附件格式无效。');
  if (value.length > MAX_ATTACHMENTS) throw inputError(`单次最多上传 ${MAX_ATTACHMENTS} 个附件。`);
  let total = 0;
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw inputError(`第 ${index + 1} 个附件格式无效。`);
    const name = inputText(item.name, 200, '附件名称', true);
    const rawData = typeof item.dataBase64 === 'string' ? item.dataBase64.trim() : typeof item.data === 'string' ? item.data.trim() : '';
    let mediaType = typeof item.mediaType === 'string' ? item.mediaType.trim().toLowerCase() : '';
    let base64 = rawData;
    const dataUrl = rawData.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (dataUrl) {
      if (!mediaType) mediaType = dataUrl[1].toLowerCase();
      base64 = dataUrl[2];
    } else if (/^data:/i.test(rawData)) throw inputError('附件必须使用 Base64 编码。');
    base64 = base64.replace(/\s+/g, '');
    if (!base64 || base64.length > Math.ceil(MAX_REVISION_ATTACHMENT_BYTES * 4 / 3) + 16 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw inputError(`第 ${index + 1} 个附件数据无效或超过 8 MB 限制。`);
    }
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.toString('base64').replace(/=+$/, '') !== base64.replace(/=+$/, '')) throw inputError(`第 ${index + 1} 个附件数据无效。`);
    const detected = validateRevisionAttachment({ name, mediaType, buffer });
    total += buffer.length;
    if (total > MAX_REVISION_TOTAL_BYTES) throw inputError('单次附件总大小不能超过 24 MB。');
    return { name, mediaType: detected.mediaType, buffer };
  });
}

export function inputText(value, maximum, name, required = false) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw inputError(`${name}格式无效。`);
  const result = value.trim();
  if (required && !result) throw inputError(`请填写${name}。`);
  if (result.length > maximum) throw inputError(`${name}内容过长。`);
  return result;
}

export function inputUrl(value, name, tapdOnly = false) {
  const raw = inputText(value, 2048, name);
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { throw inputError(`${name}必须为完整链接。`); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw inputError(`${name}无效。`);
  if (tapdOnly && url.hostname !== 'tapd.woa.com') throw inputError(`${name}必须为 TAPD 需求链接。`);
  return url.href;
}

export function parseTapdStoryLink(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== 'tapd.woa.com' || url.username || url.password || url.port) return null;
  const match = url.pathname.match(/^\/tapd_fe\/(\d+)\/story\/detail\/(\d{9}|\d{19})\/?$/)
    || url.pathname.match(/^\/(\d+)\/prong\/stories\/view\/(\d{9}|\d{19})\/?$/);
  if (!match) return null;
  url.protocol = 'https:';
  return { url: url.href, workspaceId: match[1], storyId: match[2] };
}

export function classifyIntake(value) {
  const raw = inputText(value, 40000, 'TAPD 链接或需求描述', true);
  const urls = (raw.match(/https?:\/\/[^\s<>"'\])]+/gi) || []).map(value => value.replace(/[。，,；;）】》〉]+$/, ''));
  const stories = urls.map(parseTapdStoryLink).filter(Boolean);
  const unique = [...new Map(stories.map(story => [story.url, story])).values()];
  if (unique.length > 1) throw inputError('请一次提供一个 TAPD 需求链接。');
  if (unique.length === 1) return { input: raw, inputMode: 'tapd', tapdUrl: unique[0].url, storyId: unique[0].storyId, description: raw === urls[0] ? '' : raw };
  if (/^https?:\/\/\S+$/i.test(raw)) throw inputError('请提供 TAPD 需求详情链接，或直接描述想实现的功能。');
  return { input: raw, inputMode: 'description', tapdUrl: '', storyId: '', description: raw };
}

function workspace(value) {
  let candidate = inputText(value, 4096, '开发目录');
  if (!candidate) return '';
  if (candidate.startsWith('~/')) candidate = path.join(os.homedir(), candidate.slice(2));
  if (!path.isAbsolute(candidate)) throw inputError('开发目录必须为绝对路径。');
  try { candidate = fs.realpathSync(candidate); if (!fs.statSync(candidate).isDirectory()) throw new Error(); }
  catch { throw inputError('开发目录不存在或不是目录。'); }
  if ([path.parse(candidate).root, os.homedir()].includes(candidate)) throw inputError('请选择具体项目目录。');
  return candidate;
}

function realDirectory(value) {
  try { const real = fs.realpathSync(value); return fs.statSync(real).isDirectory() ? real : ''; } catch { return ''; }
}

export function normalizeIntake(input, { bootstrapPath, recentWorkspaces = [] } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw inputError('工作流输入无效。');
  const pendingAttachments = normalizeAttachments(input.attachments);
  const automatic = Object.hasOwn(input, 'input') || (!input.title && !input.workspacePath);
  const rawAutomaticInput = Object.hasOwn(input, 'input') ? input.input : input.tapdUrl || input.description;
  const trimmedAutomatic = typeof rawAutomaticInput === 'string' ? rawAutomaticInput.trim() : '';
  const classified = automatic
    ? (!trimmedAutomatic && pendingAttachments.length > 0
      ? { input: '', inputMode: 'description', tapdUrl: '', storyId: '', description: '' }
      : classifyIntake(rawAutomaticInput))
    : { input: inputText(input.tapdUrl || input.description, 40000, '需求内容'), inputMode: 'legacy', tapdUrl: inputUrl(input.tapdUrl, 'TAPD 链接', true), description: inputText(input.description, 40000, '需求描述') };
  if (!classified.description && !classified.tapdUrl && !pendingAttachments.length) throw inputError('请填写需求描述、TAPD 链接或上传需求图片。');
  const imageTitle = pendingAttachments.length === 1
    ? `图片需求 · ${Array.from(pendingAttachments[0].name.replace(/\.[^.]+$/, '').trim()).slice(0, 44).join('') || '附件'}`
    : `图片需求（${pendingAttachments.length} 张附件）`;
  const provisional = classified.inputMode === 'tapd'
    ? `TAPD 需求 ${classified.storyId.slice(-9)}`
    : Array.from(classified.description.split(/[\r\n。！？]/u)[0].trim()).slice(0, 56).join('') || (pendingAttachments.length ? imageTitle : '新需求');
  const title = automatic ? provisional : inputText(input.title, 160, '需求标题', true);
  const explicitWorkspace = workspace(input.workspacePath);
  const discoveryRoot = realDirectory(process.env.FLOW_WORKSPACE_ROOT || path.join(os.homedir(), 'Documents', 'Tencent'));
  const knownWorkspaces = [...new Set(recentWorkspaces.map(realDirectory).filter(candidate => candidate && candidate !== applicationRoot && fs.existsSync(path.join(candidate, '.git'))))].slice(0, 12);
  const discoveryRoots = [...new Set([discoveryRoot, ...knownWorkspaces].filter(candidate => candidate && ![os.homedir(), path.parse(candidate).root].includes(candidate)))];
  if (!explicitWorkspace) {
    if (!bootstrapPath || !path.isAbsolute(bootstrapPath)) throw inputError('无法准备需求处理目录。');
    fs.mkdirSync(bootstrapPath, { recursive: true, mode: 0o700 });
    fs.chmodSync(bootstrapPath, 0o700);
  }
  const options = input.options && typeof input.options === 'object' ? input.options : {};
  return {
    title, titlePending: automatic, automatic, ...classified, pendingAttachments,
    workspacePath: explicitWorkspace || fs.realpathSync(bootstrapPath),
    workspaceMode: explicitWorkspace ? 'repository' : 'bootstrap',
    bootstrapPath: explicitWorkspace ? '' : fs.realpathSync(bootstrapPath), discoveryRoots, knownWorkspaces,
    parentTapdUrl: inputUrl(input.parentTapdUrl, '父需求链接', true),
    testUrl: inputUrl(input.testUrl, '测试环境地址'), prodUrl: inputUrl(input.prodUrl, '正式环境地址'),
    options: {
      confirmSteps: options.confirmSteps !== false,
      createRequirement: automatic ? classified.inputMode === 'description' : options.createRequirement === true,
      testConfig: options.testConfig === true, prodConfig: options.prodConfig === true,
      mergeBack: automatic ? options.mergeBack === true : options.mergeBack !== false, autoContinue: options.autoContinue !== false,
    },
  };
}

export function validateDiscoveredRepository(candidate, run) {
  const proposed = workspace(candidate);
  const allowed = (run.discoveryRoots || []).some(root => proposed === root || proposed.startsWith(root + path.sep));
  const managed = proposed.startsWith(path.join(os.homedir(), '.codex', 'worktrees') + path.sep);
  if (!proposed || proposed === applicationRoot || (!allowed && !managed)) throw inputError('发现的代码目录不在本次定位范围内。');
  return proposed;
}
