// 3.3.0 supports per-call lengths but its browser CJS build still reads process.env.
import nanoid = require('./web.js');

export = nanoid;
