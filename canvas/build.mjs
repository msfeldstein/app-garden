import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
const out = 'public-build';
fs.mkdirSync(out, { recursive: true });
await esbuild.build({
  entryPoints: ['src/main.jsx'], bundle: true, minify: true, sourcemap: false, format: 'esm', target: ['safari16'],
  outfile: path.join(out, 'canvas.js'), jsx: 'automatic', loader: { '.woff2': 'file', '.svg': 'file', '.png': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning',
});
// self-hosted tldraw fonts/icons/translations
fs.cpSync('node_modules/@tldraw/assets', path.join(out, 'tldraw-assets'), { recursive: true, filter: (s) => !/\.(d\.ts|js|md|json)$/.test(s) || s.includes('translations') });
console.log('built', fs.statSync(path.join(out, 'canvas.js')).size, 'bytes');
