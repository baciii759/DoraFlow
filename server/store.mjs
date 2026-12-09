import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const ALLOWED_IMAGE_TYPES = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
});

function error(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function safeId(value, label = '记录 ID') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) {
    throw error(`${label}无效。`);
  }
  return value;
}

export function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

function sanitizeFilename(value, ext) {
  const normalized = String(value || '').replace(/[\r\n\0]+/g, '').replace(/\\/g, '/');
  const base = path.basename(normalized).trim();
  const clean = base.replace(/^\.+/, '').slice(0, 200);
  return clean || `image.${ext}`;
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
    if (Buffer.isBuffer(content)) fs.writeFileSync(fd, content);
    else fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
  }
}

export class FileStore {
  constructor({ dataDir }) {
    if (!dataDir || !path.isAbsolute(dataDir)) throw error('数据目录必须为绝对路径。');
    this.dataDir = path.resolve(dataDir);
    this.runsDir = path.join(this.dataDir, 'runs');
    this.sequences = new Map();
    this.warnings = [];
    privateDirectory(this.runsDir);
  }

  runDir(id) { return path.join(this.runsDir, safeId(id)); }

  getRun(id) {
    const file = path.join(this.runDir(id), 'run.json');
    try {
      const run = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (run.id !== id || !Array.isArray(run.steps)) throw error('工作流记录格式无效。', 500);
      return run;
    } catch (cause) {
      if (cause.code === 'ENOENT') throw error('未找到这个工作流。', 404);
      if (cause instanceof SyntaxError) throw error('工作流记录损坏，请保留数据目录后排查。', 500);
      throw cause;
    }
  }

  saveRun(run) {
    if (!run || typeof run !== 'object' || !Array.isArray(run.steps)) throw error('工作流记录无效。');
    safeId(run.id);
    atomicWrite(path.join(this.runDir(run.id), 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
    return run;
  }

  listRuns({ query = '', includeArchived = false } = {}) {
    const needle = String(query).trim().toLocaleLowerCase();
    const runs = [];
    for (const entry of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(entry.name)) continue;
      let run;
      try { run = this.getRun(entry.name); }
      catch (cause) {
        if (cause.statusCode !== 404 && !this.warnings.some(x => x.id === entry.name)) {
          this.warnings.push({ id: entry.name, message: cause.message });
        }
        continue;
      }
      if (run.archived && !includeArchived) continue;
      const attachmentNames = Array.isArray(run.attachments) ? run.attachments.map(item => item?.name || '').join('\n') : '';
      const searchable = [run.title, run.description, run.tapdUrl, run.id, run.workspacePath, attachmentNames].join('\n').toLocaleLowerCase();
      if (needle && !searchable.includes(needle)) continue;
      runs.push(run);
    }
    return runs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || String(b.id).localeCompare(String(a.id)));
  }

  events(runId, { after = 0, limit = 1000 } = {}) {
    safeId(runId);
    const offset = Math.max(0, Number(after) || 0);
    const bound = Math.max(1, Math.min(5000, Number(limit) || 1000));
    let text;
    try { text = fs.readFileSync(path.join(this.runDir(runId), 'events.jsonl'), 'utf8'); }
    catch (cause) { if (cause.code === 'ENOENT') return []; throw cause; }
    const result = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.runId === runId && Number.isSafeInteger(event.seq) && event.seq > offset) result.push(event);
      } catch { /* An interrupted append may leave a partial final record. */ }
    }
    return result.sort((a, b) => a.seq - b.seq).slice(0, bound);
  }

  appendEvent(runId, event) {
    const directory = this.runDir(runId);
    privateDirectory(directory);
    const file = path.join(directory, 'events.jsonl');
    if (!this.sequences.has(runId)) {
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
      let maximum = 0;
      for (const line of text.split('\n')) {
        try {
          const value = JSON.parse(line);
          if (value.runId === runId && Number.isSafeInteger(value.seq)) maximum = Math.max(maximum, value.seq);
        } catch { /* See events(): preserve journal evidence, skip incomplete JSON. */ }
      }
      if (text && !text.endsWith('\n')) fs.appendFileSync(file, '\n', { mode: 0o600 });
      this.sequences.set(runId, maximum);
    }
    const seq = this.sequences.get(runId) + 1;
    const record = { ...event, id: `${runId}:${seq}`, runId, seq, time: new Date().toISOString() };
    const fd = fs.openSync(file, 'a', 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    this.sequences.set(runId, seq);
    return record;
  }

  writeArtifact(runId, { name, content, mediaType = 'text/plain', stepId = '', attempt = 0 }) {
    safeId(runId);
    if (typeof content !== 'string') throw error('产出文件内容必须为文本。');
    const size = Buffer.byteLength(content);
    if (size > MAX_ARTIFACT_BYTES) throw error('单个产出文件不能超过 10 MB。');
    const id = randomUUID();
    const metadata = {
      id, name: String(name || '未命名产出').slice(0, 240), mediaType: String(mediaType).slice(0, 100),
      stepId: String(stepId).slice(0, 128), attempt, size, createdAt: new Date().toISOString(),
    };
    const directory = path.join(this.runDir(runId), 'artifacts');
    atomicWrite(path.join(directory, `${id}.content`), content);
    atomicWrite(path.join(directory, `${id}.json`), `${JSON.stringify(metadata)}\n`);
    return metadata;
  }

  readArtifact(runId, artifactId) {
    safeId(runId);
    safeId(artifactId, '产出文件 ID');
    const directory = path.join(this.runDir(runId), 'artifacts');
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(directory, `${artifactId}.json`), 'utf8'));
      if (metadata.id !== artifactId) throw error('产出文件记录无效。', 500);
      const content = fs.readFileSync(path.join(directory, `${artifactId}.content`), 'utf8');
      return { metadata, content };
    } catch (cause) {
      if (cause.code === 'ENOENT') throw error('未找到这个产出文件。', 404);
      throw cause;
    }
  }

  writeAttachment(runId, { name, mediaType, buffer, source = 'intake', stepId = '' }) {
    safeId(runId);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw error('图片内容为空。');
    if (buffer.length > MAX_ATTACHMENT_BYTES) throw error('单张图片不能超过 5 MB。');
    const detected = detectImageType(buffer);
    if (!detected || !ALLOWED_IMAGE_TYPES[detected]) throw error('仅支持 PNG、JPG、WebP 或 GIF 图片附件。');
    if (mediaType && mediaType !== detected) throw error('图片格式与文件内容不一致。');
    const ext = ALLOWED_IMAGE_TYPES[detected];
    const id = randomUUID();
    const directory = path.join(this.runDir(runId), 'attachments');
    const filePath = path.join(directory, `${id}.${ext}`);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const metadata = {
      id,
      name: sanitizeFilename(name, ext),
      mediaType: detected,
      ext,
      size: buffer.length,
      sha256,
      source: String(source || 'intake').slice(0, 64),
      stepId: String(stepId || '').slice(0, 128),
      uploadedAt: new Date().toISOString(),
      path: filePath,
    };
    atomicWrite(filePath, buffer);
    atomicWrite(path.join(directory, `${id}.json`), `${JSON.stringify(metadata, null, 2)}\n`);
    return metadata;
  }

  readAttachment(runId, attachmentId) {
    safeId(runId);
    safeId(attachmentId, '附件 ID');
    const directory = path.join(this.runDir(runId), 'attachments');
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(directory, `${attachmentId}.json`), 'utf8'));
      const allowedExt = ALLOWED_IMAGE_TYPES[metadata.mediaType];
      if (metadata.id !== attachmentId || !allowedExt || metadata.ext !== allowedExt) {
        throw error('附件记录无效。', 500);
      }
      const buffer = fs.readFileSync(path.join(directory, `${attachmentId}.${allowedExt}`));
      return { metadata, buffer };
    } catch (cause) {
      if (cause.code === 'ENOENT') throw error('未找到这个需求附件。', 404);
      throw cause;
    }
  }
}
