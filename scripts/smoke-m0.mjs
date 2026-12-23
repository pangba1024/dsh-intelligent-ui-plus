#!/usr/bin/env node
/**
 * Bundle and run `scripts/m0-smoke.ts` (Node has no built-in TypeScript
 * loader for extensionless src imports), then remove the temporary bundle.
 */
import { build } from 'esbuild';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'lib', '.smoke');
const outfile = resolve(outDir, `m0-smoke-${process.pid}.mjs`);

try {
  await mkdir(outDir, { recursive: true });
  await build({
    entryPoints: [resolve(root, 'scripts/m0-smoke.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'silent',
  });
  const mod = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  const result = await mod.runM0Smoke({ root });
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  console.error('M0 smoke failed to run:', error);
  process.exitCode = 1;
} finally {
  await rm(outfile, { force: true }).catch(() => {});
}
