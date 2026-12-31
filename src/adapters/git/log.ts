import fs from 'node:fs';
import { resolve } from 'node:path';

import {
  currentBranch,
  listTags,
  log,
  resolveRef,
  type CommitObject,
  type ReadCommitResult,
} from 'isomorphic-git';

interface History {
  from?: string;
  to?: string;
  format?: string;
  maxCount?: number;
  since?: Date | string;
  until?: string;
  author?: string;
  committer?: string;
  ignore?: RegExp;
  merges?: boolean;
  reverse?: boolean;
  firstParent?: boolean;
  nameStatus?: boolean;
  path?: string | string[];
}

function relative(timestamp: number) {
  const seconds = Math.max(0, Math.round(Date.now() / 1000) - timestamp);
  for (const [size, name] of [
    [31536000, 'year'],
    [2592000, 'month'],
    [604800, 'week'],
    [86400, 'day'],
    [3600, 'hour'],
    [60, 'minute'],
    [1, 'second'],
  ] as const) {
    if (seconds >= size || size === 1) {
      const n = Math.round(seconds / size);
      return n + ' ' + name + (n === 1 ? '' : 's') + ' ago';
    }
  }
}
function signature(person: CommitObject['author'], field: string) {
  const { name, email, timestamp, timezoneOffset } = person;
  const date = new Date((timestamp - timezoneOffset * 60) * 1000);
  const offset = Math.abs(timezoneOffset);
  const zone =
    (timezoneOffset > 0 ? '-' : '+') +
    String(Math.floor(offset / 60)).padStart(2, '0') +
    ':' +
    String(offset % 60).padStart(2, '0');
  const iso = date.toISOString().slice(0, 19);
  switch (field) {
    case 'n':
    case 'N':
      return name;
    case 'e':
    case 'E':
      return email;
    case 't':
      return String(timestamp);
    case 'I':
      return iso + zone;
    case 'i':
      return iso.replace('T', ' ') + ' ' + zone.replace(':', '');
    case 'r':
      return relative(timestamp);
    case 'd': {
      const [day, d, m, y, time] = date.toUTCString().split(' ');
      return [day.slice(0, 3), m, +d, time, y, zone.replace(':', '')].join(' ');
    }
  }
}

function render({ oid, commit }: ReadCommitResult, format: string, refs: string[]) {
  const { message, tree, parent } = commit;
  const sections = message.trimEnd().split(/\n\s*\n/);
  const subject = sections.shift()!.replace(/\s*\n\s*/g, ' ');
  const group = refs.join(', ');
  const values: Record<string, string> = {
    '%': '%',
    n: '\n',
    H: oid,
    h: oid.slice(0, 7),
    T: tree,
    t: tree.slice(0, 7),
    P: parent.join(' '),
    p: parent.map((p) => p.slice(0, 7)).join(' '),
    s: subject,
    b: sections.length ? sections.join('\n\n') + '\n' : '',
    B: message,
    D: group,
    d: group ? ' (' + group + ')' : '',
  };
  return format.replace(/%(x[\da-fA-F]{2}|[ac][nNeEtdriI]|.)/g, (spec, key: string) => {
    if (Object.hasOwn(values, key)) return values[key];
    if (key.length === 3 && key[0] === 'x') return String.fromCharCode(parseInt(key.slice(1), 16));
    return signature(key[0] === 'a' ? commit.author : commit.committer, key.slice(1)) ?? spec;
  });
}
function dateLimit(input: string | Date) {
  const value = new Date(input).getTime();
  if (!Number.isFinite(value)) throw new Error('Expected an absolute Git log date');
  return value / 1000;
}
function personIncludes(person: CommitObject['author'], filter: string) {
  return (person.name + ' <' + person.email + '>').includes(filter);
}

async function history(dir: string, options: History) {
  const {
    from,
    to = 'HEAD',
    reverse,
    merges,
    firstParent,
    nameStatus,
    path,
    author,
    committer,
    ignore,
    maxCount,
  } = options;
  const format = options.format ?? '%B';
  if (maxCount !== undefined && (!Number.isSafeInteger(maxCount) || maxCount < 0))
    throw new RangeError('Invalid Git log length');
  const repo = { fs, dir: resolve(dir), cache: {} };
  const since = options.since ? dateLimit(options.since) : -Infinity;
  const until = options.until ? dateLimit(options.until) : Infinity;
  const paths = Array.isArray(path) ? path : path ? [path] : [];
  const rows = await log({ ...repo, ref: to, includeChanges: nameStatus || paths.length > 0 });
  const excluded = new Set(from ? (await log({ ...repo, ref: from })).map((c) => c.oid) : []);
  const refs = new Map<string, string[]>();
  function decorate(oid: string, name: string) {
    const names = refs.get(oid) ?? [];
    names.push(name);
    refs.set(oid, names);
  }
  if (/%[Dd]/.test(format)) {
    const branch = await currentBranch(repo);
    decorate(await resolveRef({ ...repo, ref: 'HEAD' }), branch ? 'HEAD -> ' + branch : 'HEAD');
    for (const tag of await listTags(repo)) {
      const ref = 'refs/tags/' + tag;
      decorate(await resolveRef({ ...repo, ref }), 'tag: ' + tag);
    }
  }
  let next: string | undefined = rows[0]?.oid;
  const values: string[] = [];
  for (const row of rows) {
    if (values.length === maxCount) break;
    if (firstParent && row.oid !== next) continue;
    const commit = row.commit;
    next = commit.parent[0];
    if (
      excluded.has(row.oid) ||
      commit.committer.timestamp < since ||
      commit.committer.timestamp > until
    )
      continue;
    if (merges !== undefined && commit.parent.length > 1 !== merges) continue;
    if (
      (author && !personIncludes(commit.author, author)) ||
      (committer && !personIncludes(commit.committer, committer))
    )
      continue;
    const changes = (commit.changes ?? []).filter(
      ([, , file]) =>
        !paths.length ||
        paths.some((p) => file === p || file?.startsWith(p.replace(/\/$/, '') + '/')),
    );
    if (paths.length && !changes.length) continue;
    let result = render(row, format, refs.get(row.oid) ?? []);
    if (ignore && new RegExp(ignore.source, ignore.flags).test(result)) continue;
    if (nameStatus) {
      result +=
        '\n' +
        changes
          .map(
            ([after, before, file]) =>
              (after === null ? 'D' : before === null ? 'A' : 'M') + '\t' + file,
          )
          .join('\n');
    }
    values.push(result);
  }
  return reverse ? values.reverse() : values;
}

// Preserve git-raw-commits' public iterator and Readable stream, with a
// repository client that uses only the request's filesystem.
export class GitClient {
  constructor(
    private dir: string,
    private debug?: (args: string[]) => void,
  ) {}
  async *getRawCommits(options: History) {
    if (this.debug)
      this.debug(['log', '--format=' + (options.format ?? '%B'), options.to ?? 'HEAD']);
    for (const message of await history(this.dir, options)) yield message + '\n';
  }
}

export async function gitLog(dir: string, args: string[]) {
  const options: History = { format: '%h %s' };
  let trailing = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = arg.slice(arg.indexOf('=') + 1);
    if (/^--(?:pretty|format)=/.test(arg)) {
      trailing = !value.startsWith('format:');
      options.format = value.replace(/^format:/, '');
    } else if (/^--(?:since|after)=/.test(arg)) options.since = value;
    else if (/^--(?:until|before)=/.test(arg)) options.until = value;
    else if (arg.startsWith('--author=')) options.author = value;
    else if (arg.startsWith('--committer=')) options.committer = value;
    else if (arg.startsWith('--max-count=')) options.maxCount = Number(value);
    else if (/^-[0-9]+$/.test(arg)) options.maxCount = Number(arg.slice(1));
    else if (arg.startsWith('-n')) options.maxCount = Number(arg.slice(2).trim() || args[++i]);
    else if (arg === '--name-status') options.nameStatus = true;
    else if (arg === '--reverse') options.reverse = true;
    else if (arg === '--first-parent') options.firstParent = true;
    else if (arg === '--merges' || arg === '--no-merges') options.merges = arg === '--merges';
    else if (arg === '--oneline') {
      options.format = '%h %s';
    } else if (arg === '--') {
      options.path = args.slice(i + 1);
      break;
    } else if (['-l0', '--no-color'].includes(arg)) continue;
    else if (!arg.startsWith('-') && !arg.includes('...') && !options.to) {
      const [start, end] = arg.split('..');
      if (end !== undefined) {
        options.from = start;
        options.to = end || 'HEAD';
      } else options.to = start;
    } else throw new Error('Unsupported Git log argument: ' + arg);
  }
  const output = await history(dir, options);
  return output.join('\n') + (output.length && trailing ? '\n' : '');
}

export async function execFilePromise(command: string, args: string[], { cwd }: { cwd: string }) {
  if (command !== 'git' || args[0] !== 'log') throw new Error('Expected git log');
  return { stdout: await gitLog(cwd, args.slice(1)), stderr: '' };
}
