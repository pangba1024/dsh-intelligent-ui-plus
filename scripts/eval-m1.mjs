#!/usr/bin/env node
/**
 * Bundle and run `scripts/eval/cli.ts` (Node has no built-in TypeScript loader
 * for extensionless src imports), then remove the temporary bundle.
 */
import { build } from 'esbuild';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'lib', '.eval');
const outfile = resolve(outDir, `eval-m1-${process.pid}.mjs`);

try {
  await mkdir(outDir, { recursive: true });
  await build({
    entryPoints: [resolve(root, 'scripts/eval/cli.ts')],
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
  const result = await mod.runCli(process.argv.slice(2), {
    env: process.env,
  });
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
} catch (error) {
  console.error('M1 evaluation failed to run:', error);
  process.exitCode = 1;
} finally {
  await rm(outfile, { force: true }).catch(() => {});
}
