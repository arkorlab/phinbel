import { AsyncLocalStorage } from 'node:async_hooks';
import { basename } from 'node:path';

import type { Plugin } from 'rollup';

interface Probe {
  expected: Set<string>;
  forward: (() => void)[];
}

// node-resolve warns synchronously before returning null. Buffer only the
// exact diagnostic from this probe, even if Rollup resolves several copies
// at once. A later resolver or an exception must still reach the user's logger.
export function rollupExports() {
  const pending = new AsyncLocalStorage<Probe>();
  const hooks: Pick<Plugin, 'onLog'> = {
    onLog: {
      order: 'pre',
      handler(level, log) {
        if (level !== 'warn' || log.code !== 'PLUGIN_WARNING' || log.plugin !== 'node-resolve')
          return;
        const probe = pending.getStore();
        if (probe?.expected.has(log.originalMessage ?? log.message)) {
          probe.forward.push(() => this.warn(log));
          return false;
        }
      },
    },
  };

  async function resolve<T>(
    source: string,
    importer: string,
    entry: string,
    files: Set<string>,
    host: () => Promise<T | null>,
  ) {
    // Core verified both the importer's manifest and the real package
    // directory. node-resolve uses either spelling with preserveSymlinks.
    const probe: Probe = { expected: new Set(), forward: [] };
    for (const file of files) {
      if (basename(file) === 'package.json')
        probe.expected.add(
          `Could not resolve import "${source}" in ${importer} using exports defined in ${file}.`,
        );
    }
    let recovered = false;
    try {
      const selected = await pending.run(probe, host);
      if (selected) return selected;
      recovered = true;
      return entry;
    } finally {
      probe.expected.clear();
      if (!recovered) for (const forward of probe.forward) forward();
    }
  }

  return { hooks, resolve };
}
