import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function acquireDataLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filename = path.join(dataDir, 'server.lock');
  const guard = path.join(dataDir, 'server.lock.reclaim');
  const nonce = randomUUID();
  // Every starter takes this short-lived exclusive guard, including normal starts.
  // A crash during guard ownership fails closed rather than deleting another lease.
  let guardDescriptor;
  try { guardDescriptor = fs.openSync(guard, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('另一 Flow 服务正在启动或回收锁；若进程已退出，请检查 server.lock.reclaim。');
    throw error;
  }
  try {
    fs.writeFileSync(guardDescriptor, JSON.stringify({ pid: process.pid, nonce }));
    fs.fsyncSync(guardDescriptor);
    fs.closeSync(guardDescriptor); guardDescriptor = undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const descriptor = fs.openSync(filename, 'wx', 0o600);
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, nonce, startedAt: new Date().toISOString() }));
      fs.fsyncSync(descriptor); fs.closeSync(descriptor);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const owner = JSON.parse(fs.readFileSync(filename, 'utf8'));
          if (owner.nonce === nonce) fs.unlinkSync(filename);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = JSON.parse(fs.readFileSync(filename, 'utf8')); }
      catch { throw new Error('数据目录的服务锁无法读取，请确认没有运行中的服务后检查 server.lock。'); }
      if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) throw new Error('数据目录的服务锁格式无效。');
      let alive = true;
      try { process.kill(owner.pid, 0); } catch (failure) { if (failure.code === 'ESRCH') alive = false; }
      if (alive) throw new Error(`此数据目录已有 Flow 服务运行（PID ${owner.pid}）。`);
      // The exclusive starter guard prevents replacement between this read and unlink.
      const current = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (current.nonce !== owner.nonce) throw new Error('另一服务正在启动，请稍后重试。');
      fs.unlinkSync(filename);
    }
  }
  throw new Error('无法获取数据目录的服务锁。');
  } finally {
    if (guardDescriptor !== undefined) fs.closeSync(guardDescriptor);
    fs.unlinkSync(guard);
  }
}
