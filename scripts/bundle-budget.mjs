#!/usr/bin/env node
/**
 * Client bundle size gate (M1 performance baseline): `lib/client.js` must stay
 * within 250 KB gzip. Run via `npm run check:bundle` after `npm run build`.
 */
import { readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLIENT_GZIP_BUDGET_BYTES = 250 * 1024;

export function measureClientBundleSource(source) {
  const buffer = Buffer.isBuffer(source) ? source : Buffer.from(String(source), 'utf8');
  return { raw: buffer.length, gzip: gzipSync(buffer, { level: 9 }).length };
}

export function checkClientBundleBudget(size, budget = CLIENT_GZIP_BUDGET_BYTES) {
  return {
    ok: size.gzip <= budget,
    raw: size.raw,
    gzip: size.gzip,
    budget,
    margin: budget - size.gzip,
  };
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const file = resolve(root, 'lib/client.js');
  let stat;
  try {
    stat = statSync(file);
  } catch {
    console.error('lib/client.js is missing; run `npm run build` first.');
    process.exit(1);
  }
  const size = measureClientBundleSource(readFileSync(file));
  const result = checkClientBundleBudget(size);
  const rawKb = (result.raw / 1024).toFixed(1);
  const gzipKb = (result.gzip / 1024).toFixed(1);
  const budgetKb = (result.budget / 1024).toFixed(0);
  console.log(
    `client bundle ${file} (${stat.size} bytes): raw ${rawKb} kB, gzip ${gzipKb} kB / budget ${budgetKb} kB — ${result.ok ? 'PASS' : 'FAIL'}`,
  );
  if (!result.ok) {
    console.error(`client bundle exceeds the gzip budget by ${(-result.margin / 1024).toFixed(1)} kB`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
