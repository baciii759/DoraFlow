import { acquireDataLock } from '../../server/lock.mjs';
let release;
process.on('message', message => {
  if (message === 'go') {
    try { release = acquireDataLock(process.argv[2]); process.send({ owned: true, pid: process.pid }); }
    catch { process.send({ owned: false, pid: process.pid }); }
  }
  if (message === 'stop') { release?.(); process.exit(0); }
});
process.send({ ready: true });
