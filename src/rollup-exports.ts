import { AsyncLocalStorage } from 'node:async_hooks';
import { basename } from 'node:path';

import type { Plugin } from 'rollup';

interface Probe {
  prefix?: string;
  warnings: { message: string; forward: () => void }[];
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
        const message = log.originalMessage ?? log.message;
        if (probe?.prefix && message.startsWith(probe.prefix)) {
          probe.warnings.push({ message, forward: () => this.warn(log) });
          return false;
        }
      },
    },
  };

  async function resolve<T>(
    source: string,
    importer: string,
    entry: string | (() => string | undefined),
    files: Set<string>,
    host: () => Promise<T | null>,
  ) {
    const prefix = `Could not resolve import "${source}" in ${importer} using exports defined in `;
    const probe: Probe = { prefix, warnings: [] };
    let recovered: string | undefined;
    try {
      const selected = await pending.run(probe, host);
      if (selected) return selected;
      recovered = typeof entry === 'function' ? entry() : entry;
      return recovered;
    } finally {
      probe.prefix = undefined;
      // Core verified the importer's manifest and the real package directory.
      // node-resolve uses either spelling with preserveSymlinks.
      const invalidMap =
        ' Invalid "exports" field. All keys must either start with ./, or without one.';
      for (const { message, forward } of probe.warnings) {
        const expected =
          recovered &&
          [...files].some((file) => {
            if (basename(file) !== 'package.json') return false;
            const diagnostic = prefix + file + '.';
            return (
              message === diagnostic || (source === 'nanoid' && message === diagnostic + invalidMap)
            );
          });
        if (!expected) forward();
      }
    }
  }

  return { hooks, resolve };
}
