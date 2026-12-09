// Enforces the bundle budget on the production build (Gap 2).
// Fails (exit 1) if the main entry chunk exceeds 500 kB or any single
// chunk exceeds 150 kB. Sizes are raw file bytes; the kB figures match
// Vite's own reporting (bytes / 1000), the same scale as its 500 kB warning.
//
// Usage: node scripts/check-bundle-budget.mjs  (run after `npm run build`)
// No dependencies — plain Node only.

import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN_ENTRY_LIMIT_BYTES = 500_000; // 500 kB, same as Vite's chunk-size warning
const CHUNK_LIMIT_BYTES = 150_000; // 150 kB per chunk

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = join(root, 'dist', 'assets');

if (!existsSync(assetsDir)) {
  console.error(`✖ dist/assets not found — run \`npm run build\` first.`);
  process.exit(1);
}

// The entry chunk is the one index.html loads; fall back to the index-*.js name.
let entryName = null;
const indexHtml = join(root, 'dist', 'index.html');
if (existsSync(indexHtml)) {
  const html = readFileSync(indexHtml, 'utf8');
  const match = html.match(/src="[^"]*\/assets\/(index-[^"/]+\.js)"/);
  if (match) entryName = match[1];
}
if (!entryName) {
  entryName = readdirSync(assetsDir).find((f) => /^index-[^.]+\.js$/.test(f)) ?? null;
}
if (!entryName) {
  console.error('✖ Could not identify the main entry chunk (index-*.js) in dist/assets.');
  process.exit(1);
}

const chunks = readdirSync(assetsDir)
  .filter((f) => f.endsWith('.js'))
  .map((f) => ({ name: f, bytes: statSync(join(assetsDir, f)).size }))
  .sort((a, b) => b.bytes - a.bytes);

const kb = (bytes) => (bytes / 1000).toFixed(2);
const failures = [];

for (const chunk of chunks) {
  const isEntry = chunk.name === entryName;
  const limit = isEntry ? MAIN_ENTRY_LIMIT_BYTES : CHUNK_LIMIT_BYTES;
  const status = chunk.bytes > limit ? 'FAIL' : 'ok';
  if (chunk.bytes > limit) {
    failures.push(
      `${chunk.name} is ${kb(chunk.bytes)} kB, over the ${kb(limit)} kB ` +
        `${isEntry ? 'main-entry' : 'per-chunk'} limit`,
    );
  }
  console.log(
    `${status === 'FAIL' ? '✖' : '✓'} ${chunk.name.padEnd(48)} ${kb(chunk.bytes).padStart(8)} kB` +
      (isEntry ? '  (entry)' : '') +
      (status === 'FAIL' ? `  — over ${kb(limit)} kB limit` : ''),
  );
}

const entry = chunks.find((c) => c.name === entryName);
console.log(
  `\nEntry chunk: ${entry.name} ${kb(entry.bytes)} kB (limit ${kb(MAIN_ENTRY_LIMIT_BYTES)} kB, ` +
    `headroom ${kb(MAIN_ENTRY_LIMIT_BYTES - entry.bytes)} kB`,
);
const largestNonEntry = chunks.find((c) => c.name !== entryName);
if (largestNonEntry) {
  console.log(
    `Largest other chunk: ${largestNonEntry.name} ${kb(largestNonEntry.bytes)} kB ` +
      `(limit ${kb(CHUNK_LIMIT_BYTES)} kB, headroom ${kb(CHUNK_LIMIT_BYTES - largestNonEntry.bytes)} kB)`,
  );
}

if (failures.length > 0) {
  console.error('\n✖ Bundle budget exceeded:');
  for (const f of failures) console.error(`  - ${f}`);
  console.error(
    'Split the over-limit chunk (React.lazy, as in src/features/settings/SettingsView.tsx) ' +
      'or raise the limit deliberately — do not work around the check.',
  );
  process.exit(1);
}

console.log('\n✓ Bundle budget passed.');
