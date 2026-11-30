import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { patchThirdParty } from '../patches.mjs';
await build({
  entryPoints: [fileURLToPath(new URL('./ppt-package.browser.mjs', import.meta.url))],
  outfile: fileURLToPath(new URL('../.orca/tests/ppt-package.js', import.meta.url)),
  bundle: true, format: 'esm', platform: 'browser', target: 'chrome120',
  plugins: [patchThirdParty], define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' }
});
