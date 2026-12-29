import { isBuiltin } from 'node:module';

/** Both paths are relative to the installed package, with forward slashes. */
export interface CompatibilityRule {
  readonly name: string;
  readonly version: string;
  readonly entry: string;
  readonly replacement: string;
  readonly needsBuffer?: boolean;
  readonly reason: string;
}

/** A complete set of automatic decisions. Omitted sections are empty. */
export interface CompatibilityRegistry {
  readonly rules?: readonly CompatibilityRule[];
  readonly unsupported?: Readonly<Record<string, string>>;
}

function checkObject(value: unknown, fields?: string[]) {
  if (
    typeof value !== 'object' ||
    value === null ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new TypeError('Expected a plain object in the compatibility registry');
  }
  if (fields) {
    for (const key of Object.keys(value)) {
      if (!fields.includes(key)) throw new TypeError('Unknown registry field: ' + key);
    }
  }
}

// Registry paths also appear literally in Turbopack globs. Avoid interpreting
// glob syntax, resource queries, Windows drive names or device files.
function portable(segment: string) {
  return (
    /^[\w.@-]+$/u.test(segment) &&
    !segment.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
  );
}

function checkPackage(name: string) {
  if (
    typeof name !== 'string' ||
    name.length > 214 ||
    !/^(?:@[a-zA-Z0-9][\w.-]*\/)?[a-zA-Z0-9][\w.-]*$/u.test(name) ||
    !name.split('/').every(portable) ||
    /^(?:node_modules|favicon\.ico)$/i.test(name) ||
    isBuiltin(name)
  ) {
    throw new TypeError('Expected an exact package name in the compatibility registry');
  }
}

function exactVersion(version: string) {
  if (typeof version !== 'string') return false;
  const match = /^(\d+\.\d+\.\d+)(?:-([\da-z.-]+))?(?:\+([\da-z.-]+))?$/i.exec(version);
  if (!match) return false;
  const [, core, prerelease, build] = match;
  // SemVer only permits leading zeros on numeric identifiers in build metadata.
  const parts = prerelease ? core + '.' + prerelease : core;
  return (
    parts.split('.').every((id) => id && !/^0\d+$/.test(id)) && !build?.split('.').includes('')
  );
}

function checkReason(reason: string) {
  if (typeof reason !== 'string' || !reason.trim() || reason.includes('\0'))
    throw new TypeError('Expected a nonempty reason in the compatibility registry');
}

/** Validate and snapshot data so subsequent edits cannot change an active resolver. */
export function defineRegistry(registry: CompatibilityRegistry): Required<CompatibilityRegistry> {
  checkObject(registry, ['rules', 'unsupported']);
  const { rules = [], unsupported = {} } = registry;
  if (!Array.isArray(rules)) throw new TypeError('Registry rules must be an array');
  checkObject(unsupported);
  const reasons = Object.entries(unsupported);
  for (const [name, reason] of reasons) {
    checkPackage(name);
    checkReason(reason);
  }

  const entries = new Set<string>();
  const checked = Array.from(rules, (rule: CompatibilityRule) => {
    checkObject(rule, ['name', 'version', 'entry', 'replacement', 'needsBuffer', 'reason']);
    const { name, version, entry, replacement, needsBuffer = false, reason } = rule;
    checkPackage(name);
    if (!exactVersion(version))
      throw new TypeError('Expected an exact registry version for ' + name);
    if (typeof needsBuffer !== 'boolean')
      throw new TypeError('Registry needsBuffer must be a boolean');
    checkReason(reason);
    for (const path of [entry, replacement]) {
      if (typeof path !== 'string' || !path.split('/').every(portable))
        throw new TypeError('Expected a package-relative registry path for ' + name);
    }
    if (entry.toLowerCase() === replacement.toLowerCase())
      throw new TypeError('Registry replacement must differ from the entry for ' + name);
    if (Object.hasOwn(unsupported, name))
      throw new TypeError('Registry rule conflicts with unsupported package ' + name);
    const key = name + '@' + version + '/' + entry;
    if (entries.has(key)) throw new TypeError('Duplicate registry rule for ' + key);
    entries.add(key);
    return Object.freeze({ name, version, entry, replacement, needsBuffer, reason });
  });
  // Turbopack loads replacements as modules. Reject chains (including cycles)
  // so it cannot apply a second rule that a bare-import resolver would skip.
  for (const { name, version, replacement } of checked) {
    const target = name + '@' + version + '/' + replacement;
    if (entries.has(target))
      throw new TypeError('Registry replacement is also an entry: ' + target);
  }
  return Object.freeze({
    rules: Object.freeze(checked),
    unsupported: Object.freeze(Object.fromEntries(reasons)),
  });
}

export const defaultRegistry = defineRegistry({
  rules: [
    {
      name: 'fast-crc32c',
      version: '2.0.0',
      entry: 'loader.js',
      replacement: 'impls/js_crc32c.js',
      needsBuffer: true,
      reason: 'Select the JS implementation before the loader computes a dynamic require.',
    },
    {
      name: 'bufferutil',
      version: '4.3.0',
      entry: 'index.js',
      replacement: 'fallback.js',
      needsBuffer: false,
      reason: 'Use the JS mask and unmask functions without loading a native addon.',
    },
    {
      name: 'utf-8-validate',
      version: '6.2.0',
      entry: 'index.js',
      replacement: 'fallback.js',
      needsBuffer: false,
      reason: 'Select the bundled JS UTF-8 validator instead of loading a native addon.',
    },
  ],
  unsupported: {
    'better-sqlite3': 'This SQLite driver loads a native Node.js addon.',
    bcrypt: 'Native bcrypt needs a Node.js addon. Review an explicit JS adapter.',
    sharp: 'Native sharp requires libvips. Review a Workers-specific image adapter.',
  },
});

export const rules = defaultRegistry.rules;
export const unsupported = new Map(Object.entries(defaultRegistry.unsupported));
const emptyRegistry = defineRegistry({});

export function getRegistry(
  registry?: CompatibilityRegistry | false,
): Required<CompatibilityRegistry> {
  if (registry === undefined || registry === defaultRegistry) return defaultRegistry;
  return registry === false ? emptyRegistry : defineRegistry(registry);
}
