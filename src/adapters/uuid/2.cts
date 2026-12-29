import codec = require('./codec.cjs');
import create = require('./generate.cjs');

export = Object.assign(create(), codec);
