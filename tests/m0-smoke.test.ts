import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runM0Smoke } from '../scripts/m0-smoke';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

describe('M0 smoke runner', () => {
  it('passes all five fixture pages and at least ten temporary fixtures with full metrics', async () => {
    const result = await runM0Smoke({ root: ROOT, silent: true });
    expect(result.lines.join('\n')).toContain('Result: PASS');
    expect(result.ok).toBe(true);
    expect(result.pageCount).toBe(5);
    expect(result.pagePassed).toBe(5);
    expect(result.fixtureCount).toBeGreaterThanOrEqual(10);
    expect(result.fixturePassed).toBe(result.fixtureCount);
    expect(result.metrics.firstPassCompile.total).toBeGreaterThan(0);
    expect(result.metrics.firstPassCompile.passed).toBe(result.metrics.firstPassCompile.total);
    expect(result.metrics.tokenReiteration.total).toBeGreaterThan(0);
    expect(result.metrics.tokenReiteration.passed).toBe(result.metrics.tokenReiteration.total);
    expect(result.metrics.fallbackHit.total).toBeGreaterThanOrEqual(2);
    expect(result.metrics.fallbackHit.passed).toBe(result.metrics.fallbackHit.total);
    expect(result.metrics.partialRejected.total).toBeGreaterThanOrEqual(1);
    expect(result.metrics.partialRejected.passed).toBe(result.metrics.partialRejected.total);
    expect(result.metrics.profileBoundary).toMatchObject({ passed: 1, total: 1, rate: 1 });
    expect(result.metrics.repairCases).toMatchObject({ passed: 2, total: 2, rate: 1 });
    expect(result.metrics.widgetIsolation).toMatchObject({ passed: 1, total: 1, rate: 1 });
    const report = result.lines.join('\n');
    for (const id of ['A1', 'B1', 'C1', 'E1b', 'K1', 'K7']) expect(report).toContain(`[ok]   ${id}`);
    for (const id of ['explain-diagram', 'dashboard', 'itinerary', 'form', 'scene-3d']) {
      expect(report).toContain(`[ok]   ${id}`);
    }
  });

  it('runs through the npm smoke:m0 wrapper', () => {
    const output = execFileSync(process.execPath, ['scripts/smoke-m0.mjs'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(output).toContain('M0 smoke report');
    expect(output).toContain('first_pass_compile:');
    expect(output).toContain('token_reiteration:');
    expect(output).toContain('fallback_hit:');
    expect(output).toContain('Result: PASS');
  });
});
