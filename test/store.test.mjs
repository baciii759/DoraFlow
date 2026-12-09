import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileStore } from '../server/store.mjs';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, store: new FileStore({ dataDir: directory }) };
}

test('history persists, searches title/TAPD and keeps archives opt-in', t => {
  const { store, directory } = fixture(t);
  store.saveRun({ id: 'alpha', title: '团队应用筛选', tapdUrl: 'https://tapd.woa.com/story/123', steps: [], updatedAt: '2026-12-01', archived: false });
  store.saveRun({ id: 'beta', title: '批量关联', steps: [], updatedAt: '2026-12-02', archived: true });
  const reopened = new FileStore({ dataDir: directory });
  assert.deepEqual(reopened.listRuns().map(x => x.id), ['alpha']);
  assert.deepEqual(reopened.listRuns({ includeArchived: true }).map(x => x.id), ['beta', 'alpha']);
  assert.equal(reopened.listRuns({ query: '团队' })[0].id, 'alpha');
  assert.equal(reopened.listRuns({ query: '123' })[0].id, 'alpha');
  assert.equal(fs.statSync(path.join(directory, 'runs/alpha/run.json')).mode & 0o777, 0o600);
});

test('event sequence survives restart and a partial crash append', t => {
  const { store, directory } = fixture(t);
  store.appendEvent('alpha', { type: 'agent', message: 'first', seq: 500, runId: '../wrong' });
  store.appendEvent('alpha', { type: 'tool', message: 'second' });
  fs.appendFileSync(path.join(directory, 'runs/alpha/events.jsonl'), '{"seq":3,"partial"');
  const reopened = new FileStore({ dataDir: directory });
  const third = reopened.appendEvent('alpha', { type: 'system', message: 'recovered' });
  assert.equal(third.seq, 3);
  assert.equal(third.runId, 'alpha');
  assert.deepEqual(reopened.events('alpha').map(x => x.message), ['first', 'second', 'recovered']);
  assert.deepEqual(reopened.events('alpha', { after: 1, limit: 1 }).map(x => x.seq), [2]);
});

test('artifact IDs cannot traverse paths and a filename stays descriptive only', t => {
  const { store, directory } = fixture(t);
  const artifact = store.writeArtifact('alpha', { name: '../../outside.txt', content: 'report', mediaType: 'text/plain', stepId: 'selftest', attempt: 1 });
  assert.equal(store.readArtifact('alpha', artifact.id).content, 'report');
  assert.equal(store.readArtifact('alpha', artifact.id).metadata.stepId, 'selftest');
  assert.equal(fs.existsSync(path.join(directory, 'outside.txt')), false);
  assert.throws(() => store.getRun('../outside'), /ID/);
  assert.throws(() => store.readArtifact('alpha', '../../outside'), /ID/);
  assert.throws(() => store.writeArtifact('alpha', { content: 'x'.repeat(10 * 1024 * 1024 + 1) }), /10 MB/);
});
