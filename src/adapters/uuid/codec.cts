// uuid 1 and 2 parse up to sixteen hex pairs, zero-fill short inputs
// and allow byte sequences that modern uuid.parse/stringify reject.
type Output = Uint8Array | number[];

function parse(value: string, out?: Output, offset = 0) {
  const pairs = value.match(/[\da-f]{2}/gi) ?? [];
  const target = out ?? [];
  const start = out ? offset : 0;
  for (let i = 0; i < 16; i++) target[start + i] = parseInt(pairs[i] ?? '00', 16);
  return target;
}

function unparse(bytes: Output, offset = 0) {
  let text = '';
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) text += '-';
    text += bytes[offset + i].toString(16).padStart(2, '0');
  }
  return text;
}

export = { parse, unparse };
