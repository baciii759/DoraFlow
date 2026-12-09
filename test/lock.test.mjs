import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireDataLock } from '../server/lock.mjs';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('one server owns the data directory and releasing permits restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-lock-'));
  try {
    const release = acquireDataLock(dir);
    assert.throws(() => acquireDataLock(dir), /已有 Flow 服务/);
    release(); release();
    const next = acquireDataLock(dir); next();
    assert.equal(fs.existsSync(path.join(dir, 'server.lock')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an abandoned lease can be recovered without accepting a live owner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-stale-'));
  try {
    fs.writeFileSync(path.join(dir, 'server.lock'), JSON.stringify({ pid: 2147483647, nonce: 'stale' }));
    const release = acquireDataLock(dir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'server.lock'))).pid, process.pid);
    release();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('simultaneous starters cannot remove a new live lease while recovering an old one', { timeout: 5000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-lock-race-'));
  const children = [];
  try {
    fs.writeFileSync(path.join(dir, 'server.lock'), JSON.stringify({ pid: 2147483647, nonce: 'stale' }));
    const fixture = fileURLToPath(new URL('./fixtures-lock/lock-child.mjs', import.meta.url));
    const ready = [];
    for (let i = 0; i < 2; i++) {
      const child = fork(fixture, [dir], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      children.push(child);
      ready.push(new Promise(resolve => child.once('message', resolve)));
    }
    await Promise.all(ready);
    const results = children.map(child => new Promise(resolve => child.once('message', resolve)));
    children.forEach(child => child.send('go'));
    const outcomes = await Promise.all(results);
    const owners = outcomes.filter(outcome => outcome.owned);
    assert.equal(owners.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'server.lock'))).pid, owners[0].pid);
    await Promise.all(children.map(child => new Promise(resolve => { child.once('exit', resolve); child.send('stop'); })));
    assert.equal(fs.existsSync(path.join(dir, 'server.lock')), false);
  } finally { for (const child of children) if (child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});
