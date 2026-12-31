// Workerd's active span is local to the operation, including when tracing
// isn't sampled. It survives awaits and changes when a nested span is entered.
// Never fall back to an isolate-wide registry or patch host module methods.
const { tracing } = require('cloudflare:workers') as {
  tracing?: { getActiveSpan(): object | undefined };
};
function current() {
  return tracing?.getActiveSpan();
}
function scope() {
  const key = current();
  if (!key) throw new Error('Worker registrations require an active request span');
  return key;
}
export = { scope, current };
