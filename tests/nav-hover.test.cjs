const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../app/web/nav-hover.js'), 'utf8');
const listeners = [];
const document = { addEventListener: (...args) => listeners.push(args) };
const window = { addEventListener: (...args) => listeners.push(args) };
vm.runInNewContext(source, { document, window });

assert.deepEqual(listeners, [], 'navigation script must not install hover or click handlers');
console.log('PASS: navigation hover script leaves activation to native click behavior');
