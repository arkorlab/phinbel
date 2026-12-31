// A command identifier understood by the portable process wrappers only.
// Never claim an OS path, pid or executable permission for the interpreter.
export const node = 'phinbel:/bin/node';

export function lookup(name: string) {
  if (name === 'node' || name === node) return node;
}

// Parse a single command with quoted literal arguments. Never expand
// variables, spawn a shell, or treat a second command as extra arguments.
export function words(text: string) {
  const args: string[] = [];
  let quote = '',
    word = '',
    present = false;
  const flush = () => {
    if (present) args.push(word);
    present = false;
    word = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\0' || (!quote && /[\n\r]/.test(c))) throw new Error('Expected one local command');
    if (c === '\\' && quote !== "'") {
      if (++i === text.length) throw new Error('Incomplete escape');
      if (quote === '"' && !/["`$\\]/.test(text[i])) word += '\\';
      word += text[i];
      present = true;
    } else if (quote && c === quote) quote = '';
    else if (!quote && (c === "'" || c === '"')) {
      quote = c;
      present = true;
    } else if (!quote && /\s/.test(c)) flush();
    else {
      if ((!quote && /[<>|;&(){}*?#~[\]]/.test(c)) || (quote !== "'" && (c === '$' || c === '`')))
        throw new Error('Shell expansion is unavailable in a Worker');
      present = true;
      word += c;
    }
  }
  if (quote) throw new Error('Unterminated quote');
  flush();
  if (!args.length) throw new Error('Missing local command');
  return args;
}
