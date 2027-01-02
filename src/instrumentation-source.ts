const entries: [string, string, string[], string][] = [
  [
    'restify',
    '12.1.0',
    ['lib/plugins/cpuUsageThrottle.js'],
    'Keep the router and other middleware usable. The CPU throttle requires per-process CPU statistics and throws ENOTSUP when configured.',
  ],
  [
    'systeminformation',
    '6.6.2',
    ['dist/mem.js', 'dist/version.js'],
    'Bundle the package version. Reject unavailable host memory statistics instead of reporting zero. Other OS probes still need platform support.',
  ],
  [
    'node-os-utils',
    '3.1.0',
    ['dist/src/adapters/linux-adapter.js'],
    'Keep runtime information. Report unsupported host CPU and memory through the library’s monitor result.',
  ],
  [
    'os-utils',
    '0.0.14',
    ['lib/osutils.js'],
    'Keep platform and process uptime. Reject unavailable host statistics rather than returning zero or NaN.',
  ],
  [
    '@sentry/profiling-node',
    '11.30.0',
    ['build/esm/index.js', 'build/cjs/index.js'],
    'Create the Sentry integration with CPU sampling disabled. Enabling CPU profiling throws ENOTSUP because Workers have no V8 profiler binding.',
  ],
  [
    'prom-client',
    '15.1.3',
    ['lib/defaultMetrics.js'],
    'Keep application metrics and runtime version. Omit unavailable host samples, including CPU and process statistics.',
  ],
  [
    'hot-shots',
    '19.1.0',
    ['lib/transport.js'],
    'Support stream transports and close idle clients. UDP sends fail explicitly because workerd does not implement dgram.',
  ],
  [
    '@opentelemetry/instrumentation',
    '0.303.0',
    ['dist/platform/browser/instrumentation.mjs', 'dist/platform/browser/instrumentation.cjs'],
    'Run manual instrumentation lifecycles. Bundled imports cannot be intercepted by Node loader hooks.',
  ],
  [
    '@opentelemetry/instrumentation-host-metrics',
    '0.10.0',
    ['dist/stats/common.mjs', 'dist/stats/common.cjs'],
    'Defer host CPU access until the collector is used. Workerd has no host CPU statistics.',
  ],
];

export const instrumentationRules = entries.map(([name, version, entries, reason]) => ({
  name,
  versions: [version],
  entries,
  reason,
  needsNode: true,
}));

const condition = 'globalThis.navigator?.userAgent==="Cloudflare-Workers"';
const marker = '/* phinbel: Workers telemetry */';

export function instrumentationSource(name: string, code: string) {
  if (code.includes(marker)) return code;
  let result = code;
  switch (name) {
    case 'restify':
      // The plugin index imports this module even if the server never enables
      // throttling. Fail before the first sample or timer, never allow traffic
      // on the basis of a fabricated CPU reading.
      if (
        !code.includes("var pidusage = require('pidusage');") ||
        !code.includes('function cpuUsageThrottlePlugin(opts) {') ||
        !code.trimEnd().endsWith('module.exports = cpuUsageThrottlePlugin;')
      )
        return code;
      result =
        'module.exports = function cpuUsageThrottlePlugin(opts) {' +
        'throw Object.assign(new Error("Restify CPU throttling requires per-process CPU statistics unavailable in Workers"),{code:"ENOTSUP"});' +
        '};';
      break;
    case 'systeminformation': {
      const mem = 'const mem = async () => {';
      const version =
        "JSON.parse((0, node_fs_1.readFileSync)((0, node_path_1.join)(__dirname, '..', 'package.json'), 'utf8')).version";
      result = code
        .replace(version, "require('../package.json').version")
        .replace(
          mem,
          mem +
            'if(' +
            condition +
            '&&!require("node:os").totalmem()) throw Object.assign(new Error("Workers do not report host memory"),{code:"ENOTSUP"});',
        );
      break;
    }
    case 'node-os-utils':
      if (!code.includes('const errors_1 = require("../types/errors");')) return code;
      result = code.replace(
        /async get(CPUInfo|CPUUsage|MemoryInfo)\(\) \{/g,
        (head, feature) =>
          head +
          'if(' +
          condition +
          '&&!os_1.default.' +
          (feature === 'MemoryInfo' ? 'totalmem()' : 'cpus().length') +
          ')throw errors_1.MonitorError.createPlatformNotSupported("Cloudflare Workers","' +
          feature +
          '");',
      );
      break;
    case 'os-utils':
      result = code.replace(/exports\.(\w+) = function\([^)]*\)\{/g, (head, method) => {
        if (method === 'platform' || method === 'processUptime') return head;
        const missing = /^(?:cpu|.*[Ll]oadavg)/.test(method)
          ? '&&!_os.cpus().length'
          : /mem/.test(method)
            ? '&&!_os.totalmem()'
            : '';
        return (
          head +
          'if(' +
          condition +
          missing +
          ')throw Object.assign(new Error("Workers do not expose ' +
          method +
          ' host statistics"),{code:"ENOTSUP"});'
        );
      });
      break;
    case '@sentry/profiling-node': {
      const binding =
        /import \{ CpuProfilerBindings, ProfileFormat \} from "@sentry\/node-cpu-profiler";|let _sentry_node_cpu_profiler = require\("@sentry\/node-cpu-profiler"\);/;
      if (!binding.test(code) || !code.includes('this._setupSpanChunkInstrumentation();'))
        return code;
      result = code
        .replace(
          binding,
          'function noWorkerProfiler(){throw Object.assign(new Error("Workers cannot sample V8 CPU profiles"),{code:"ENOTSUP"});}',
        )
        .replace(
          /(?:_sentry_node_cpu_profiler\.)?CpuProfilerBindings\.(?:prepare|startProfiling|stopProfiling)\([^)]*\)/g,
          'noWorkerProfiler()',
        )
        .replace(
          /this\._client = client;\s*const options = client\.getOptions\(\);/,
          'const options=client.getOptions(); if(options.profileSessionSampleRate>0)noWorkerProfiler(); this._client=client;',
        )
        // No sampling session means no profile ID to attach to spans.
        .replace('this._setupSpanChunkInstrumentation();', '');
      break;
    }
    case 'prom-client': {
      // The Stats API returns zero for several unimplemented host metrics.
      // Preserve the CPU counter families, but export no numeric samples
      // for them. A zero would incorrectly report a measured CPU time.
      const start = 'for (const metric of Object.values(metrics)) {';
      if (!code.includes('const metrics = {') || !code.includes('const processCpuTotal = '))
        return code;
      result = code.replace(
        start,
        'if(' +
          condition +
          '){' +
          'version(config.register,config);' +
          'const Counter=require("./counter");' +
          'for(const name of processCpuTotal.metricNames){' +
          'new Counter({name:(config.prefix||"")+name,' +
          'help:"Host CPU usage in seconds (unavailable in Cloudflare Workers).",' +
          'registers:config.register?[config.register]:undefined,' +
          'labelNames:Object.keys(config.labels||{}),' +
          'collect(){this.remove(config.labels||{});}});' +
          '}return;}\n' +
          start,
      );
      break;
    }
    case 'hot-shots': {
      // workerd's dgram.send and .close both silently drop their callbacks.
      // Only the UDP branch is affected. Never report a successful send.
      const start = 'const socket = dgram.createSocket(socketOptions);';
      result = code.replace(
        start,
        'if(' +
          condition +
          '){' +
          'const transport=new (require("node:events").EventEmitter)();' +
          'transport.send=function(_buf,callback){' +
          'const err=Object.assign(new Error("UDP is not available in Workers. Use a stream transport."),{code:"ERR_METHOD_NOT_IMPLEMENTED"});' +
          'if(callback)queueMicrotask(()=>callback(err));else throw err;};' +
          'transport.close=()=>queueMicrotask(()=>transport.emit("close"));' +
          'transport.unref=()=>transport;return transport;}\n' +
          start,
      );
      break;
    }
    case '@opentelemetry/instrumentation': {
      if (
        !code.includes('class extends ') ||
        !code.includes('if (this._config.enabled) this.enable();')
      )
        return code;
      const at = 'isEnabled() {';
      // Respect explicit enable()/disable() implementations in subclasses.
      // A plugin that needs a runtime require hook must stay disabled.
      result = code.replace(
        at,
        'enable(){' +
          'if(this._enabled)return;' +
          'if(typeof this.init==="function"&&this.getModuleDefinitions().length){' +
          'this._diag.warn("A Worker bundle has no dynamic module hooks. Use compile-time instrumentation.");return;' +
          '}this._enabled=true;}\n' +
          'disable(){this._enabled=false;}\n' +
          at,
      );
      break;
    }
    case '@opentelemetry/instrumentation-host-metrics': {
      const start = 'let prevProcData = {';
      const end = 'const currentUsage = process.cpuUsage();';
      if (!code.includes(start) || !code.includes(end)) return code;
      result = code
        .replace(start, 'let prevProcData = ' + condition + '?undefined:{')
        .replace(end, end + '\nprevProcData??={time:currentTime,usage:currentUsage};');
      break;
    }
  }
  return result === code ? code : result + '\n' + marker + '\n';
}
