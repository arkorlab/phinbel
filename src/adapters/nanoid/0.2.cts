import generate = require('./generate.cjs');

export = (size?: number) => generate(size || 22, '~');
