import kuromojin = require('kuromojin');

type Token = Awaited<ReturnType<typeof kuromojin.tokenize>>[number];
type Callback = (err: unknown, tokenizer?: object) => void;

// This release's compact dictionary was converted from the same IPADIC
// files, in their original order, including token IDs and costs. A caller
// can still specify their own dictionary directory in the Worker FS.
function build(directory: string, callback: Callback) {
  const bundled = /^(?:\.\/)?(?:(?:\/bundle\/)?node_modules\/kuromoji\/)?dict\/?$/.test(directory);
  const options = bundled
    ? { dicPath: 'phinbel:kuromojin.dict', dictionaryVersion: '2007-08-01' as const }
    : { dicPath: directory };
  kuromojin.getTokenizer({ ...options, noCacheTokenize: true }).then(
    (tokenizer) => {
      callback(null, {
        tokenize: (text: string) => tokenizer.tokenize(text),
        tokenizeForSentence(text: string, tokens: Token[] = []) {
          const offset = tokens.at(-1)?.word_position ?? 0;
          for (const token of tokenizer.tokenizeForSentence(text))
            tokens.push({ ...token, word_position: token.word_position + offset });
          return tokens;
        },
        getLattice() {
          throw new Error('The compact dictionary does not expose raw lattice nodes');
        },
      });
    },
    (error) => callback(error),
  );
}

export = build;
