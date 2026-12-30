import Bytes = require('./buffer.cjs');

function btoa(input: string | Buffer) {
  const bytes = Bytes.isBuffer(input) ? input : Bytes.from(input.toString(), 'latin1');
  return bytes.toString('base64');
}

export = btoa;
