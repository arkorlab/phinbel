const entries: [string, string, string[], string][] = [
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
