import Sval from 'sval';

// For code produced by a small set of known library compilers. The input must
// be trusted, just as it must be for the original Function constructor. A JS
// interpreter avoids V8 code generation. It is not a security boundary.
function build(async: boolean, parts: unknown[], globals?: Record<string, unknown>) {
  const args = parts.map((part) => String(part));
  const body = args.pop() ?? '';
  const head =
    'exports.fn = ' + (async ? 'async ' : '') + 'function anonymous(' + args.join(',') + '\n)';
  const text = head + '{\n' + body + '\n}';
  const runtime = new Sval({ ecmaVer: 'latest', sandBox: true });
  const program = runtime.parse(text);
  // Never run additional statements during construction, even if a malformed
  // parameter list or body closes the expression early.
  type Expression = {
    type: string;
    right?: { type: string; body: { start: number; end: number } };
  };
  const statements = (program as typeof program & { body: { expression?: Expression }[] }).body;
  const expr = statements[0]?.expression;
  if (
    statements.length !== 1 ||
    expr?.type !== 'AssignmentExpression' ||
    expr.right?.type !== 'FunctionExpression' ||
    expr.right.body.start !== head.length ||
    expr.right.body.end !== text.length
  ) {
    throw new SyntaxError('Invalid generated function');
  }
  if (globals) runtime.import(globals);
  runtime.run(program);
  return runtime.exports.fn;
}

// These are ordinary functions so both invocation forms, including
// Function.apply(null, args) and new Function(...args), are supported.
export function compile(...parts: unknown[]) {
  return build(false, parts);
}

// Keep in-process script I/O and argv local to its interpreter.
export function compileWith(globals: Record<string, unknown>, ...parts: unknown[]) {
  return build(false, parts, globals);
}

export function compileAsync(...parts: unknown[]) {
  return build(true, parts);
}

export function expression(source: string) {
  return build(false, ['return (\n' + source.replace(/;\s*$/, '') + '\n)'])();
}

// Jison uses this label as a build-time placeholder for its token-stack
// optimization. It is not a jump target and Sval rejects labels on 'var'.
export function grammar(source: string) {
  return expression(source.replace(/\b_token_stack:\s*(?=var\s+lex\s*=)/g, ''));
}
