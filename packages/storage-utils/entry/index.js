// Copied to the root of dist/packages/storage-utils by the build target.
// `nx serve backend-api` maps this package to that directory, and for an ES
// module importer Nx's loader only looks for index.js there, not for the
// package.json "main" (src/index.js). Anything else resolves "main" as usual.
module.exports = require('./src/index.js');
