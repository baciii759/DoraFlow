import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

let failed = false;
for (const directory of ['server', 'public', 'scripts', 'test']) {
  for (const file of readdirSync(directory)) {
    if (!/\.(mjs|js)$/.test(file)) continue;
    const result = spawnSync(process.execPath, ['--check', resolve(directory, file)], { stdio: 'inherit' });
    failed ||= result.status !== 0;
  }
}
process.exitCode = failed ? 1 : 0;
