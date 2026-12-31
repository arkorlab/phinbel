import { lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import ignore from 'ignore';

import { poll, snapshot } from './snapshot.js';

interface Options {
  debounceMS: number;
  errorCallback: (error: unknown) => void;
  excludedPaths: string[];
  excludedPatterns: string[];
  respectGitignore?: boolean;
  followFileSymlinks?: boolean;
  maxQueuedEvents?: number;
}

type Event = { action: number; directory: string; file: string };
let running = 0;

class DirectoryWatcher {
  #timer?: ReturnType<typeof setInterval>;
  #paused = false;
  #excluded;
  #ignored = ignore();
  static getAllocatedInstanceCount() {
    return running;
  }
  constructor(
    readonly root: string,
    readonly callback: (events: Event[]) => void,
    readonly options: Options,
  ) {
    this.#excluded = ignore().add(options.excludedPatterns ?? []);
    if (options.followFileSymlinks)
      throw new Error('Following file symlinks is unavailable in Workers');
  }
  #cancel() {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      running--;
    }
    this.#timer = undefined;
  }
  #start() {
    if (!statSync(this.root).isDirectory()) throw new Error('Expected directory: ' + this.root);
    const filter = (file: string) => {
      const rel = relative(this.root, file);
      const candidate = lstatSync(file).isDirectory() ? rel + '/' : rel;
      return (
        !!this.options.excludedPaths?.includes(file) ||
        this.#excluded.ignores(candidate) ||
        this.#ignored.ignores(candidate)
      );
    };
    const fail = (e: unknown) => {
      this.#cancel();
      this.options.errorCallback(e);
    };
    this.#timer = poll(
      () => snapshot(this.root, true, filter),
      this.options.debounceMS,
      (events) => {
        if (this.#paused) return;
        if (events.some((e) => e.path === this.root && e.type === 'delete')) {
          fail(new Error('Watched directory was removed'));
          return;
        }
        if (this.options.maxQueuedEvents && events.length > this.options.maxQueuedEvents) {
          fail(new Error('Event queue exceeded maxQueuedEvents, events were lost'));
          return;
        }
        this.callback(
          events.map((e) => ({
            action: e.type === 'create' ? 0 : e.type === 'delete' ? 1 : 2,
            directory: dirname(e.path),
            file: basename(e.path),
          })),
        );
      },
      fail,
    );
    running++;
  }
  async start() {
    if (this.#timer !== undefined) throw new Error('Watcher already running');
    this.#paused = false;
    this.#loadIgnores();
    this.#start();
  }
  async stop() {
    if (this.#timer === undefined) throw new Error('Watcher not running');
    this.#cancel();
  }
  async pause() {
    if (this.#timer === undefined) throw new Error('Watcher not running');
    this.#paused = true;
  }
  async resume() {
    if (this.#timer === undefined) throw new Error('Watcher not running');
    if (this.#paused) {
      this.#paused = false;
      this.#restart();
    }
  }
  #restart() {
    if (this.#timer !== undefined) {
      this.#cancel();
      this.#start();
    }
  }
  #loadIgnores() {
    const file = join(this.root, '.gitignore');
    this.#ignored = ignore();
    if (this.options.respectGitignore && lstatSync(file, { throwIfNoEntry: false })?.isFile())
      this.#ignored.add(readFileSync(file, 'utf8'));
  }
  async reloadGitignore() {
    this.#loadIgnores();
    this.#restart();
  }
  async getExcludedPaths() {
    return [...(this.options.excludedPaths ?? [])];
  }
  async getExcludedPatterns() {
    return [...(this.options.excludedPatterns ?? [])];
  }
  async updateExcludedPaths(paths: string[]) {
    this.options.excludedPaths = [...paths];
    this.#restart();
    return [...paths];
  }
  async updateExcludedPatterns(patterns: string[]) {
    this.options.excludedPatterns = [...patterns];
    this.#excluded = ignore().add(patterns);
    this.#restart();
    return [...patterns];
  }
}

export function loadDefaultBinding() {
  return DirectoryWatcher;
}
export async function resolveBinding(binding?: unknown) {
  if (binding == null) return DirectoryWatcher;
  if (typeof binding === 'function') return binding;
  throw new TypeError('NSFW native addon paths are unavailable inside Workers');
}
