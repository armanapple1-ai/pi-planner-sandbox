/* Rebuild app/web/rto-train.js from tools/rto-train/main.js using esbuild + three. */
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const candidates = [
  resolve(root, 'node_modules'),
  resolve(root, '..', 'pi-planner', 'login-ui', 'node_modules'),
];
const nodeModules = candidates.find(p => existsSync(resolve(p, 'esbuild')) && existsSync(resolve(p, 'three')));
if (!nodeModules) {
  console.error('Could not locate node_modules containing esbuild and three. Checked:', candidates);
  process.exit(1);
}
const require = createRequire(resolve(nodeModules, 'esbuild', 'package.json'));
const esbuild = require(resolve(nodeModules, 'esbuild'));

await esbuild.build({
  entryPoints: [resolve(here, 'main.js')],
  bundle: true,
  minify: true,
  outfile: resolve(root, 'app', 'web', 'rto-train.js'),
  format: 'iife',
  target: ['es2020'],
  legalComments: 'eof',
  nodePaths: [nodeModules],
});
console.log('Built app/web/rto-train.js');
