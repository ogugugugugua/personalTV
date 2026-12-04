import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgDir = path.resolve(__dirname, '..');
const srcDir = path.join(pkgDir, 'src');
const distDir = path.join(pkgDir, 'dist');

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(srcDir, 'app.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome130',
  outfile: path.join(distDir, 'app.js'),
  sourcemap: true,
});

for (const asset of ['index.html', 'styles.css', 'manifest.webmanifest', 'icon.svg']) {
  fs.copyFileSync(path.join(srcDir, asset), path.join(distDir, asset));
}
