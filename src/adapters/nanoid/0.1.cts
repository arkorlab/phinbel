import generate = require('./generate.cjs');

// The first two releases always generated a 22-character ID.
export = () => generate(22, '~');
