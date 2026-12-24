import { describe, expect, it } from 'vitest';
import {
  DataRefRegistry, DATAREF_ID_PATTERN, MAX_DATAREF_COLUMNS, DEFAULT_DATAREF_TTL_MS,
} from '../../src/bridge/dataref';
import { LIMITS } from '../../src/core/limits';

const ROWS = [
  { metric: 'Users', value: 1200, _meta: { secret: 'nope' }, apiKey: 'sk-hidden', nested: { token: 'hidden', ok: true } },
  { metric: 'Revenue', value: 48200, _meta: { hidden: true }, nested: { ok: false } },
];

function setup(now: { value: number } = { value: 1000 }) {
  const registry = new DataRefRegistry({
    allowedTools: ['search', 'sql'],
    ttlMs: 1000,
    now: () => now.value,
  });
  return { registry, now };
}

describe('DataRefRegistry: allowlist and sanitization', () => {
  it('registers an allowlisted tool result as a read-only ref', () => {
    const { registry } = setup();
    const result = registry.register({
      sessionId: 'sess_1', toolCallId: 'call_1', toolName: 'search', output: ROWS,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ref).toMatchObject({
      id: 'tool:call_1', sessionId: 'sess_1', sourceToolCallId: 'call_1', sourceToolName: 'search',
      access: 'read-only', artifactId: null, bytes: expect.any(Number), maxBytes: LIMITS.maxDataRefBytes,
    });
    expect(result.ref.columns).toEqual(['metric', 'value', 'nested']);
    expect(result.ref.rows).toEqual([
      { metric: 'Users', value: 1200, nested: { ok: true } },
      { metric: 'Revenue', value: 48200, nested: { ok: false } },
    ]);
    expect(DATAREF_ID_PATTERN.test(result.ref.id)).toBe(true);
  });

  it('rejects tools outside the Host allowlist and denies everything with an empty allowlist', () => {
    const { registry } = setup();
    expect(registry.register({ sessionId: 's', toolCallId: 'c', toolName: 'shell', output: ROWS }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
    const closed = new DataRefRegistry();
    expect(closed.register({ sessionId: 's', toolCallId: 'c', toolName: 'search', output: ROWS }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
  });

  it('strips _meta and credential-like keys recursively and never exposes values', () => {
    const { registry } = setup();
    const result = registry.register({
      sessionId: 'sess_1',
      toolCallId: 'call_1',
      toolName: 'search',
      output: [{
        name: 'ok', _meta: { token: 'secret' }, authorization: 'Bearer x', password: 'p',
        cookie: 'c', privateKey: 'k', nested: { _meta: 'x', safe: 1 },
      }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const json = JSON.stringify(result.ref.rows);
    expect(json).not.toContain('_meta');
    expect(json).not.toContain('secret');
    expect(json).not.toContain('Bearer');
    expect(result.ref.rows[0]).toEqual({ name: 'ok', nested: { safe: 1 } });
    expect(result.ref.strippedKeys).toEqual(expect.arrayContaining(['_meta', 'authorization', 'password', 'cookie', 'privateKey']));
  });

  it('freezes registered rows and returns cloned data to clients', () => {
    const { registry } = setup();
    const result = registry.register({ sessionId: 'sess_1', toolCallId: 'c1', toolName: 'sql', output: ROWS });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.isFrozen(result.ref.rows)).toBe(true);
    expect(Object.isFrozen(result.ref.rows[0])).toBe(true);
    const data = registry.dataFor({ id: 'tool:c1', sessionId: 'sess_1', artifactId: 'art_a' });
    expect(data.ok).toBe(true);
    if (!data.ok) return;
    (data.ref.rows[0] as Record<string, unknown>).metric = 'MUTATED';
    const again = registry.dataFor({ id: 'tool:c1', sessionId: 'sess_1', artifactId: 'art_a' });
    expect(again.ok && again.ref.rows[0]!.metric).toBe('Users');
  });

  it('supports structured single object output and primitive rows', () => {
    const { registry } = setup();
    const single = registry.register({ sessionId: 's', toolCallId: 'single', toolName: 'search', output: { a: 1, b: 'x' } });
    expect(single.ok && single.ref.rows).toEqual([{ a: 1, b: 'x' }]);
    const primitives = registry.register({ sessionId: 's', toolCallId: 'prim', toolName: 'search', output: [1, 2, 3] });
    expect(primitives.ok && primitives.ref.rows).toEqual([{ value: 1 }, { value: 2 }, { value: 3 }]);
    expect(primitives.ok && primitives.ref.columns).toEqual(['value']);
  });

  it('rejects invalid input and conflicting duplicate registrations', () => {
    const { registry } = setup();
    expect(registry.register({ sessionId: '', toolCallId: 'c', toolName: 'search', output: [] }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(registry.register({ sessionId: 's', toolCallId: 'bad id!', toolName: 'search', output: [] }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(registry.register({ sessionId: 's', toolCallId: 'c', toolName: 'search', output: 42 }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const first = registry.register({ sessionId: 's', toolCallId: 'dup', toolName: 'search', output: [{ a: 1 }] });
    expect(first.ok).toBe(true);
    const same = registry.register({ sessionId: 's', toolCallId: 'dup', toolName: 'search', output: [{ a: 1 }] });
    expect(same.ok).toBe(true);
    expect(registry.register({ sessionId: 's', toolCallId: 'dup', toolName: 'search', output: [{ a: 2 }] }))
      .toMatchObject({ ok: false, error: { code: 'REQUEST_CONFLICT' } });
    expect(registry.register({ sessionId: 'other', toolCallId: 'dup', toolName: 'search', output: [{ a: 1 }] }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
  });

  it('enforces row, column and byte limits', () => {
    const { registry } = setup();
    const manyRows = Array.from({ length: LIMITS.maxDataRefRows + 1 }, (_, i) => ({ i }));
    expect(registry.register({ sessionId: 's', toolCallId: 'rows', toolName: 'search', output: manyRows }))
      .toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });

    const wide: Record<string, number> = {};
    for (let i = 0; i < MAX_DATAREF_COLUMNS + 1; i++) wide[`c${i}`] = i;
    expect(registry.register({ sessionId: 's', toolCallId: 'cols', toolName: 'search', output: [wide] }))
      .toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });

    const bytes = 'x'.repeat(LIMITS.maxDataRefBytes + 1);
    expect(registry.register({ sessionId: 's', toolCallId: 'bytes', toolName: 'search', output: [{ text: bytes }] }))
      .toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });
    expect(registry.size()).toBe(0);
  });
});

describe('DataRefRegistry: session/artifact isolation and TTL', () => {
  it('denies cross-session reads', () => {
    const { registry } = setup();
    registry.register({ sessionId: 'sess_a', toolCallId: 'call_1', toolName: 'search', output: ROWS });
    expect(registry.resolve('tool:call_1', { sessionId: 'sess_b', artifactId: 'art_b' }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
    expect(registry.idsForSession('sess_b').size).toBe(0);
    expect(registry.list('sess_b')).toEqual([]);
    expect(registry.dataFor({ id: 'tool:call_1', sessionId: 'sess_b', artifactId: 'art_b' }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
    expect(registry.idsForSession('sess_a').has('tool:call_1')).toBe(true);
  });

  it('binds on first artifact reference and rejects other artifacts afterwards', () => {
    const { registry } = setup();
    registry.register({ sessionId: 'sess_a', toolCallId: 'call_1', toolName: 'search', output: ROWS });
    const first = registry.resolve('tool:call_1', { sessionId: 'sess_a', artifactId: 'art_1' });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.ref.artifactId).toBe('art_1');
    expect(registry.resolve('tool:call_1', { sessionId: 'sess_a', artifactId: 'art_2' }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
    expect(registry.resolve('tool:call_1', { sessionId: 'sess_a', artifactId: 'art_1' }).ok).toBe(true);
  });

  it('rejects unknown refs and expired refs with TARGET_STALE', () => {
    const now = { value: 1000 };
    const { registry } = setup(now);
    registry.register({ sessionId: 's', toolCallId: 'c1', toolName: 'search', output: ROWS, now: 1000 });
    expect(registry.resolve('tool:missing', { sessionId: 's', artifactId: 'art_1' }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
    now.value = 1000 + 1000;
    expect(registry.resolve('tool:c1', { sessionId: 's', artifactId: 'art_1' }))
      .toMatchObject({ ok: false, error: { code: 'TARGET_STALE' } });
    expect(registry.size()).toBe(0);
    expect(registry.pruneExpired()).toBe(0);
  });

  it('disposes one session without touching another', () => {
    const { registry } = setup();
    registry.register({ sessionId: 's1', toolCallId: 'c1', toolName: 'search', output: ROWS });
    registry.register({ sessionId: 's2', toolCallId: 'c2', toolName: 'search', output: ROWS });
    expect(registry.disposeSession('s1')).toBe(1);
    expect(registry.idsForSession('s1').size).toBe(0);
    expect(registry.idsForSession('s2').has('tool:c2')).toBe(true);
    registry.clear();
    expect(registry.size()).toBe(0);
  });

  it('defaults TTL to 30 minutes', () => {
    expect(DEFAULT_DATAREF_TTL_MS).toBe(30 * 60 * 1000);
    const registry = new DataRefRegistry({ allowedTools: ['search'], now: () => 5000 });
    const result = registry.register({ sessionId: 's', toolCallId: 'c', toolName: 'search', output: [] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ref.expiresAt).toBe(5000 + DEFAULT_DATAREF_TTL_MS);
      expect(result.ref.rows).toEqual([]);
      expect(result.ref.columns).toEqual([]);
    }
  });
});
