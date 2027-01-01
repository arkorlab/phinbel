import type { Finding } from './core.js';

export function warnFinding({ action, source, version, importer, reason }: Finding) {
  console.warn(
    '[phinbel] ' + action + ' ' + source + '@' + version + ' from ' + importer + ': ' + reason,
  );
}
