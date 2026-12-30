import base64url = require('../base64url.cjs');
import generator = require('./generator.cjs');

export = generator((bytes) => base64url(bytes));
