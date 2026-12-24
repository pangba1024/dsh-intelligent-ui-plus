import { describe, expect, it } from 'vitest';
import {
  STATE_CLASSES, createStateBucket, mergeMissingDefaults, normalizeDefaults, normalizeStateKey,
  patchStateBucket, syncStateBucket, validateStateValue, isStateClass,
} from '../../src/core/state';
import { LIMITS } from '../../src/core/limits';

describe('state key normalization and validation', () => {
  it('normalizes state keys with a single $ prefix', () => {
    expect(normalizeStateKey('name')).toBe('$name');
    expect(normalizeStateKey('$name')).toBe('$name');
    expect(normalizeStateKey('_x1')).toBe('$_x1');
    expect(normalizeStateKey('__proto__')).toBeNull();
    expect(normalizeStateKey('$__proto__')).toBeNull();
    expect(normalizeStateKey('a-b')).toBeNull();
    expect(normalizeStateKey('')).toBeNull();
    expect(normalizeStateKey(42 as never)).toBeNull();
  });

  it('validates objects, depth, arrays, bytes and unsafe keys', () => {
    expect(validateStateValue({ a: 1, b: [true, null, 'x'] })).toEqual({ ok: true, value: { a: 1, b: [true, null, 'x'] } });
    expect(validateStateValue(null).ok).toBe(false);
    expect(validateStateValue([]).ok).toBe(false);
    expect(validateStateValue({ a: Number.NaN }).ok).toBe(false);
    expect(validateStateValue({ a: () => 1 }).ok).toBe(false);
    const unsafe = validateStateValue(JSON.parse('{"__proto__": {"polluted": true}}'));
    expect(unsafe.ok).toBe(false);
    if (!unsafe.ok) expect(unsafe.error.code).toBe('INVALID_INPUT');

    let deep: unknown = 1;
    for (let i = 0; i <= LIMITS.maxStateDepth; i++) deep = { n: deep };
    const tooDeep = validateStateValue({ deep });
    expect(tooDeep.ok).toBe(false);
    if (!tooDeep.ok) expect(tooDeep.error.code).toBe('LIMIT_EXCEEDED');

    const tooLong = validateStateValue({ arr: new Array(LIMITS.maxStateArray + 1).fill(0) });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.code).toBe('LIMIT_EXCEEDED');

    const big = validateStateValue({ text: 'x'.repeat(LIMITS.maxStateBytes + 1) });
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('normalizes literal defaults and ignores invalid keys', () => {
    expect(normalizeDefaults({ name: 'Ada', $guests: 2, 'bad-key': 1, $obj: { a: 1 } })).toEqual({
      $name: 'Ada', $guests: 2, $obj: { a: 1 },
    });
    expect(mergeMissingDefaults({ $name: 'Grace' }, { name: 'Ada', $guests: 2 })).toEqual({
      $name: 'Grace', $guests: 2,
    });
  });
});

describe('StateBucket three classes', () => {
  it('declares exactly business, view and transient classes', () => {
    expect(STATE_CLASSES).toEqual(['business', 'view', 'transient']);
    expect(isStateClass('business')).toBe(true);
    expect(isStateClass('other')).toBe(false);
  });

  it('creates an artifact-scoped bucket from declared defaults', () => {
    const bucket = createStateBucket({
      artifactId: 'art_a', scope: 'artifact', scopeId: 'art_a',
      stateSchemaVersion: 1, revisionBase: 1, defaults: { $name: '', $guests: 2 }, now: 100,
    });
    expect(bucket).toEqual({
      schemaVersion: 1, artifactId: 'art_a', scope: 'artifact', scopeId: 'art_a',
      stateSchemaVersion: 1, revisionBase: 1, stateVersion: 1, updatedAt: 100,
      value: { $name: '', $guests: 2 },
    });
  });
});

describe('optimistic concurrency and partial updates', () => {
  const base = createStateBucket({
    artifactId: 'art_a', scope: 'artifact', scopeId: 'art_a',
    revisionBase: 1, defaults: { $name: '', $guests: 2 }, now: 1,
  });

  it('merges partial patches and increments stateVersion', () => {
    const first = patchStateBucket(base, { $name: 'Ada' }, { stateVersion: 1, revisionBase: 1, now: 2 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.bucket.value).toEqual({ $name: 'Ada', $guests: 2 });
    expect(first.bucket.stateVersion).toBe(2);
    const second = patchStateBucket(first.bucket, { guests: 4 }, { stateVersion: 2, revisionBase: 1, now: 3 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.bucket.value).toEqual({ $name: 'Ada', $guests: 4 });
    expect(second.bucket.stateVersion).toBe(3);
  });

  it('rejects stale stateVersion with STATE_CONFLICT and leaves the bucket untouched', () => {
    const user = patchStateBucket(base, { $name: 'Ada' }, { stateVersion: 1, revisionBase: 1, now: 2 });
    expect(user.ok).toBe(true);
    if (!user.ok) return;
    const stale = patchStateBucket(user.bucket, { $name: 'Bot' }, { stateVersion: 1, revisionBase: 1, now: 3 });
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error).toMatchObject({
      code: 'STATE_CONFLICT', currentStateVersion: 2, currentRevisionBase: 1,
    });
    expect(user.bucket.value.$name).toBe('Ada');
  });

  it('rejects a stale revisionBase with STATE_CONFLICT (no last-write-wins)', () => {
    const synced = syncStateBucket(base, { revision: 2, defaults: { $name: '', $guests: 2 }, now: 2 });
    expect(synced.ok).toBe(true);
    if (!synced.ok) return;
    const stale = patchStateBucket(synced.bucket, { $name: 'Lost' }, { stateVersion: 1, revisionBase: 1 });
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error.code).toBe('STATE_CONFLICT');
    expect(synced.bucket.value.$name).toBe('');
  });

  it('rejects invalid patches without consuming a version', () => {
    const bad = patchStateBucket(base, { 'bad-key': 1 }, { stateVersion: 1, revisionBase: 1 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('INVALID_INPUT');
    const big = patchStateBucket(base, { $text: 'x'.repeat(LIMITS.maxStateBytes + 1) }, { stateVersion: 1, revisionBase: 1 });
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.error.code).toBe('LIMIT_EXCEEDED');
  });
});

describe('streaming/revision refresh never overwrites user input', () => {
  it('keeps user values across repeated revision syncs and adds only new defaults', () => {
    let bucket = createStateBucket({
      artifactId: 'art_a', scope: 'artifact', scopeId: 'art_a',
      revisionBase: 1, defaults: { $name: '', $range: 'Q1' }, now: 1,
    });
    const edited = patchStateBucket(bucket, { $name: 'Ada' }, { stateVersion: 1, revisionBase: 1, now: 2 });
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    bucket = edited.bucket;
    for (const revision of [2, 3, 4]) {
      const synced = syncStateBucket(bucket, {
        revision,
        defaults: { $name: 'Default', $range: 'Q2', $new: 7 },
        now: 10 + revision,
      });
      expect(synced.ok).toBe(true);
      if (!synced.ok) return;
      bucket = synced.bucket;
      expect(bucket.value.$name).toBe('Ada');
      expect(bucket.value.$range).toBe('Q1');
      expect(bucket.value.$new).toBe(7);
      expect(bucket.revisionBase).toBe(revision);
      expect(bucket.stateVersion).toBe(2);
    }
  });

  it('rejects a state schema version change without a migration', () => {
    const bucket = createStateBucket({
      artifactId: 'art_a', scope: 'artifact', scopeId: 'art_a',
      revisionBase: 1, stateSchemaVersion: 1, defaults: { $x: 1 },
    });
    const synced = syncStateBucket(bucket, { revision: 2, stateSchemaVersion: 2, defaults: { $x: 1 } });
    expect(synced.ok).toBe(false);
    if (!synced.ok) expect(synced.error.code).toBe('STATE_MIGRATION_INVALID');
    expect(bucket.value).toEqual({ $x: 1 });
  });

  it('isolates instance-scope view buckets by scopeId', () => {
    const a = createStateBucket({
      artifactId: 'art_a', scope: 'instance', scopeId: 'wgt_0001', revisionBase: 1, defaults: { $open: false },
    });
    const b = createStateBucket({
      artifactId: 'art_a', scope: 'instance', scopeId: 'wgt_0002', revisionBase: 1, defaults: { $open: false },
    });
    const patchedA = patchStateBucket(a, { $open: true }, { stateVersion: 1, revisionBase: 1 });
    expect(patchedA.ok).toBe(true);
    expect(b.value.$open).toBe(false);
    if (patchedA.ok) expect(patchedA.bucket.scopeId).toBe('wgt_0001');
  });
});
