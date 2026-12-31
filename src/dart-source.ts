import { parseExpressionAt } from 'acorn';

// All eight Function calls in this Dart SDK output have literal parameters
// and bodies. Emit ordinary functions at build time; never evaluate a Sass
// input at build time and never allow arbitrary strings on this path.
export function dartSass(code: string) {
  const url =
    '("undefined" !== typeof __webpack_require__ ? __non_webpack_require__ : require)("url")';
  if (!code.includes(url) || !code.includes('_cliPkgExports.load = function(')) return code;
  const starts = Array.from(code.matchAll(/new self\.Function\(/g));
  if (starts.length !== 8) return code;
  let result = code;
  for (const match of starts.reverse()) {
    try {
      const at = match.index;
      const args = parseExpressionAt(code, at + match[0].length, { ecmaVersion: 'latest' });
      if (
        args.type !== 'SequenceExpression' ||
        args.expressions.length !== 2 ||
        code[args.end] !== ')'
      )
        return code;
      const [arg, body] = args.expressions;
      if (
        arg.type !== 'Literal' ||
        typeof arg.value !== 'string' ||
        !['value', 'error', ''].includes(arg.value) ||
        body.type !== 'Literal' ||
        typeof body.value !== 'string'
      )
        return code;
      const text = 'function anonymous(' + arg.value + '){\n' + body.value + '\n}';
      const fn = parseExpressionAt(text, 0, { ecmaVersion: 'latest' });
      if (fn.type !== 'FunctionExpression' || fn.end !== text.length) return code;
      result = result.slice(0, at) + '(' + text + ')' + result.slice(args.end + 1);
    } catch {
      return code;
    }
  }
  return result.replace(url, 'require("node:url")');
}
