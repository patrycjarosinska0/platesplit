import esbuild from 'esbuild';
import fs from 'node:fs';

fs.mkdirSync('dist', { recursive: true });

await esbuild.build({
  entryPoints: ['src/firebase-sync.js'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2020'],
  minify: true,
  outfile: 'dist/firebase-sync.js'
});

console.log('Built dist/firebase-sync.js');
