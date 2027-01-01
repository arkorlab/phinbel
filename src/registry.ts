import { isBuiltin } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

import { rules as shipped, sourceRules, runtimeRules } from './rules.js';

/** Custom rule paths are relative to the installed package, with forward slashes. */
export interface CompatibilityRule {
  readonly name: string;
  readonly version: string;
  readonly entry: string;
  readonly replacement: string;
  readonly needsBuffer?: boolean;
  /** Reserved for the shipped rules. Custom registries can retain these unchanged. */
  readonly strategy?: (typeof shipped)[number]['strategy'];
  readonly needsStream?: boolean;
  /** Shipped server entries keep the original browser API on a plain Worker. */
  readonly preferNode?: boolean;
  /** Shipped native integrations must still diagnose unverified releases. */
  readonly unverifiedReason?: string;
  readonly variant?: (typeof shipped)[number]['variant'];
  readonly reason: string;
}

/** A complete set of automatic decisions. Omitted sections are empty. */
export interface CompatibilityRegistry {
  readonly rules?: readonly CompatibilityRule[];
  readonly unsupported?: Readonly<Record<string, string>>;
  /** Additional built-in integrations, selected by name. */
  readonly builtins?: readonly string[];
}

type Registry = Required<Pick<CompatibilityRegistry, 'rules' | 'unsupported'>> &
  Pick<CompatibilityRegistry, 'builtins'>;

const builtinNames = new Set([...sourceRules, ...runtimeRules].map((rule) => rule.name));
const keyOf = ({ name, version, entry }: CompatibilityRule) => name + '@' + version + '/' + entry;
// The registry round-trip test validates the shipped table. Only a custom
// registry restoring built-in strategies needs the verification index.
let shippedRules: Map<string, (typeof shipped)[number]> | undefined;

export function getSourceRules(registry: Registry): typeof sourceRules {
  return sourceRules.filter((rule) => registry.builtins?.includes(rule.name));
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
export function defineRegistry(registry: CompatibilityRegistry): Registry {
  checkObject(registry, ['rules', 'unsupported', 'builtins']);
  const { rules = [], unsupported = {}, builtins = [] } = registry;
  if (
    !Array.isArray(builtins) ||
    builtins.some((name) => !builtinNames.has(name)) ||
    new Set(builtins).size !== builtins.length
  )
    throw new TypeError('Expected unique built-in integration names in the compatibility registry');
  if (!Array.isArray(rules)) throw new TypeError('Registry rules must be an array');
  checkObject(unsupported);
  const reasons = Object.entries(unsupported);
  for (const [name, reason] of reasons) {
    checkPackage(name);
    checkReason(reason);
    if (builtins.includes(name))
      throw new TypeError('Built-in conflicts with unsupported package ' + name);
  }

  const entries = new Set<string>();
  const checked = Array.from(rules, (rule: CompatibilityRule) => {
    checkObject(rule);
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
    const key = keyOf(rule);
    if (entries.has(key)) throw new TypeError('Duplicate registry rule for ' + key);
    entries.add(key);
    // JSON can round-trip shipped adapters, but cannot redirect to arbitrary
    // files under Phinbel or select another installed dependency.
    if (rule.strategy !== undefined) {
      shippedRules ??= new Map(shipped.map((item) => [keyOf(item), item]));
      const known = shippedRules.get(key);
      if (!known || !isDeepStrictEqual(rule, known))
        throw new TypeError('Expected a verified built-in rule for ' + key);
      return known;
    }
    checkObject(rule, ['name', 'version', 'entry', 'replacement', 'needsBuffer', 'reason']);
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
    ...(builtins.length ? { builtins: Object.freeze([...builtins]) } : {}),
    rules: Object.freeze(checked),
    unsupported: Object.freeze(Object.fromEntries(reasons)),
  });
}

for (const rule of shipped) {
  if (rule.variant) {
    Object.freeze(rule.variant.versions);
    Object.freeze(rule.variant);
  }
  Object.freeze(rule);
}

export const defaultRegistry: Registry = Object.freeze({
  rules: Object.freeze(shipped),
  builtins: Object.freeze([...builtinNames]),
  unsupported: Object.freeze({
    pidusage: 'Workers have no host process table, /proc or per-PID CPU and memory statistics.',
  }),
});

export const rules = defaultRegistry.rules;
export const unsupported = new Map(Object.entries(defaultRegistry.unsupported));
const emptyRegistry = defineRegistry({});

export function getRegistry(registry?: CompatibilityRegistry | false): Registry {
  if (registry === undefined || registry === defaultRegistry) return defaultRegistry;
  return registry === false ? emptyRegistry : defineRegistry(registry);
}
