import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgDir = path.resolve(__dirname, '..');
const distDir = path.join(pkgDir, 'dist');
const rendererOutDir = path.join(distDir, 'renderer');

const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc', {
  paths: [pkgDir, path.resolve(pkgDir, '../..')],
});

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(rendererOutDir, { recursive: true });

// 1. Compile Electron main process TypeScript -> dist/main/
execFileSync(process.execPath, [tscBin, '-p', path.join(pkgDir, 'tsconfig.json')], {
  cwd: pkgDir,
  stdio: 'inherit',
});

// 2. Bundle sandboxed preload as CommonJS (Electron sandbox: true requires CJS preload)
await esbuild.build({
  entryPoints: [path.join(pkgDir, 'src/preload/preload.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  outfile: path.join(distDir, 'preload.cjs'),
  sourcemap: true,
});

// 3. Bundle pure browser renderer -> dist/renderer/renderer.js
await esbuild.build({
  entryPoints: [path.join(pkgDir, 'src/renderer/app.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome130',
  outfile: path.join(rendererOutDir, 'renderer.js'),
  sourcemap: true,
});

// 4. Copy static HTML and CSS assets
fs.copyFileSync(
  path.join(pkgDir, 'src/renderer/index.html'),
  path.join(rendererOutDir, 'index.html'),
);
fs.copyFileSync(
  path.join(pkgDir, 'src/renderer/styles.css'),
  path.join(rendererOutDir, 'styles.css'),
);
