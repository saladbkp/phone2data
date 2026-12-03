// Shim: face-api requires '@tensorflow/tfjs-node' by name.
// On arm64 Docker the native binary is x86-only and fails to load.
// This shim routes the import to pure-JS @tensorflow/tfjs + cpu backend,
// which runs on any architecture with no native code.
const tf = require('@tensorflow/tfjs');
require('@tensorflow/tfjs-backend-cpu');
module.exports = tf;
