import fs = require('node:fs');
import path = require('node:path');

// Keep atomic mkdir and the public .lock directory. Directory timestamps in
// workerd stay at the epoch even after utimes. A file inside the directory
// can carry the timestamp and a distinct ownership ID for each acquisition.
function marker(dir: string) {
  return path.join(dir, '.phinbel-lock');
}
function mkdirSync(dir: string) {
  // In workerd mkdir(existingDirectory) can succeed. This check and
  // creation run synchronously without yielding to another task, and the
  // exclusive write below is the final arbiter of ownership.
  if (fs.existsSync(dir))
    throw Object.assign(new Error('Lock already exists'), { code: 'EEXIST', path: dir });
  fs.mkdirSync(dir);
  let created = false;
  try {
    fs.writeFileSync(marker(dir), crypto.randomUUID(), { flag: 'wx' });
    created = true;
    const now = new Date();
    fs.utimesSync(marker(dir), now, now);
  } catch (e) {
    if (created) fs.unlinkSync(marker(dir));
    try {
      fs.rmdirSync(dir);
    } catch {}
    throw e;
  }
}
function statSync(dir: string) {
  const stat = fs.statSync(dir);
  const file = fs.statSync(marker(dir), { throwIfNoEntry: false });
  if (file)
    Object.defineProperties(stat, {
      mtime: { value: file.mtime },
      mtimeMs: { value: file.mtimeMs },
    });
  return stat;
}
function utimesSync(dir: string, atime: Date, mtime: Date) {
  fs.utimesSync(marker(dir), atime, mtime);
}
function rmdirSync(dir: string) {
  if (fs.existsSync(marker(dir))) fs.unlinkSync(marker(dir));
  fs.rmdirSync(dir);
}

function asyncCall<A extends unknown[], R>(fn: (...args: A) => R) {
  return (...args: [...A, (err: unknown, result?: R) => void]) => {
    const cb = args.pop() as (err: unknown, result?: R) => void;
    queueMicrotask(() => {
      let value: R;
      try {
        value = fn(...(args as unknown as A));
      } catch (error) {
        cb(error);
        return;
      }
      cb(null, value);
    });
  };
}
export = {
  realpath: fs.realpath,
  realpathSync: fs.realpathSync,
  mkdirSync,
  rmdirSync,
  statSync,
  utimesSync,
  mkdir: asyncCall(mkdirSync),
  rmdir: asyncCall(rmdirSync),
  stat: asyncCall(statSync),
  utimes: asyncCall(utimesSync),
  lockId(dir: string) {
    try {
      return dir + ':' + fs.readFileSync(marker(dir), 'utf8');
    } catch {
      return dir;
    }
  },
};
