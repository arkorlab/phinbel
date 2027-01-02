import oxc = require('oxc-parser');
import scope = require('@typescript-eslint/scope-manager');

// With astType: 'ts' and range: true, Oxc supplies the ESTree nodes and
// ranges used by scope-manager. Its input type also requires loc, tokens
// and comments, which it doesn't read. Keep that boundary in one place.
function analyzeScopes(program: oxc.Program, globalReturn = false) {
  return scope.analyze(program as unknown as Parameters<typeof scope.analyze>[0], {
    sourceType: program.sourceType === 'module' ? 'module' : 'script',
    childVisitorKeys: oxc.visitorKeys,
    globalReturn,
    lib: [],
  });
}

export = analyzeScopes;
