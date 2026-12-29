import api = require('./progressive.cjs');

// This release tests the feature flag directly, without calling it.
export = { ...api, isHardwareCrcSupported: false };
