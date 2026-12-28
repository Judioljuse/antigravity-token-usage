import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(rootDir, 'src');
const distDir = path.join(rootDir, 'dist');

async function build() {
  fs.mkdirSync(distDir, { recursive: true });

  // 1. Bundle browser UI script (IIFE, self-contained, minified)
  const uiResult = await esbuild.build({
    entryPoints: [path.join(srcDir, 'app.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    write: false,
  });
  const bundledJs = uiResult.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

  // 2. Inline CSS + JS into single CSP-safe HTML document
  const templateHtml = fs.readFileSync(path.join(srcDir, 'template.html'), 'utf8');
  const css = fs.readFileSync(path.join(srcDir, 'app.css'), 'utf8');
  const finalHtml = templateHtml
    .replace('/*__INLINE_CSS__*/', () => css)
    .replace('/*__INLINE_JS__*/', () => bundledJs);

  const htmlOutPath = path.join(distDir, 'app.html');
  fs.writeFileSync(htmlOutPath, finalHtml, 'utf8');

  // 3. Bundle MCP server + analytics + sync + SDK deps into a standalone ESM file (zero node_modules at runtime)
  const serverOutPath = path.join(distDir, 'server.mjs');
  await esbuild.build({
    entryPoints: [path.join(srcDir, 'server.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    minify: true,
    external: ['node:*'],
    banner: {
      js: "import { createRequire as __bundleCreateRequire } from 'node:module'; const require = __bundleCreateRequire(import.meta.url);",
    },
    outfile: serverOutPath,
  });

  const htmlBytes = Buffer.byteLength(finalHtml, 'utf8');
  const serverBytes = fs.statSync(serverOutPath).size;
  console.log(`[build] dist/app.html: ${(htmlBytes / 1024).toFixed(1)} KB`);
  console.log(`[build] dist/server.mjs (standalone): ${(serverBytes / 1024).toFixed(1)} KB`);
}

build().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
