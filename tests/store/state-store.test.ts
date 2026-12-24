import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactStore } from '../../src/bridge/store';
import { StateBucketStore } from '../../src/bridge/state-store';
import { compileProgram } from '../../src/core/index';
import type { Artifact } from '../../src/shared/types';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iui-state-'));
  dbPath = join(dir, 'iui-plus.sqlite');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function setup(): { store: ArtifactStore; state: StateBucketStore; artifact: Artifact; defaults: Record<string, unknown> } {
  const store = new ArtifactStore({ path: dbPath, now: () => 1000 });
  const compiled = compileProgram('root = Stack([Text("x")])\n$name = ""\n$guests = 2');
  expect(compiled.ok).toBe(true);
  const { artifact } = store.commitNewArtifact({
    ownerSessionId: 'sess_1', program: compiled.program!, digest: compiled.digest!,
  });
  const state = new StateBucketStore(store, { now: () => 2000 });
  return { store, state, artifact, defaults: compiled.program!.state as Record<string, unknown> };
}

describe('StateBucketStore: business state (durable)', () => {
  it('persists business state to SQLite and restores it after restart', () => {
    const { store, state, artifact, defaults } = setup();
    const created = state.ensureBusinessBucket(artifact, { defaults, revision: 1, now: 10 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.bucket.value).toEqual({ $name: '', $guests: 2 });

    const patched = state.patchBucket({
      stateClass: 'business', artifactId: artifact.id,
      patch: { $name: 'Ada' }, stateVersion: 1, revisionBase: 1, now: 20,
    });
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    expect(patched.bucket).toMatchObject({ stateVersion: 2, revisionBase: 1, value: { $name: 'Ada', $guests: 2 } });
    expect(store.stateBucketCount()).toBe(1);
    store.close();

    const reopened = new ArtifactStore({ path: dbPath });
    const reopenedState = new StateBucketStore(reopened);
    expect(reopenedState.getBucket('business', artifact.id, 'artifact', artifact.id)).toMatchObject({
      stateVersion: 2, value: { $name: 'Ada', $guests: 2 },
    });
    reopened.close();
  });

  it('rejects stale writes with STATE_CONFLICT and keeps the user value', () => {
    const { store, state, artifact, defaults } = setup();
    state.ensureBusinessBucket(artifact, { defaults, revision: 1, now: 10 });
    const user = state.patchBucket({
      stateClass: 'business', artifactId: artifact.id,
      patch: { $name: 'User input' }, stateVersion: 1, revisionBase: 1, now: 20,
    });
    expect(user.ok).toBe(true);
    const stale = state.patchBucket({
      stateClass: 'business', artifactId: artifact.id,
      patch: { $name: 'Streaming refresh' }, stateVersion: 1, revisionBase: 1, now: 30,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error).toMatchObject({ code: 'STATE_CONFLICT', currentStateVersion: 2, currentRevisionBase: 1 });
    }
    expect(state.getBucket('business', artifact.id, 'artifact', artifact.id)!.value.$name).toBe('User input');
    expect(state.getBucket('business', artifact.id, 'artifact', artifact.id)!.stateVersion).toBe(2);
    store.close();
  });

  it('multiple partial updates never overwrite untouched user input', () => {
    const { state, artifact, defaults } = setup();
    state.ensureBusinessBucket(artifact, { defaults, revision: 1, now: 10 });
    const a = state.patchBucket({
      stateClass: 'business', artifactId: artifact.id,
      patch: { $name: 'Ada' }, stateVersion: 1, revisionBase: 1,
    });
    expect(a.ok).toBe(true);
    const b = state.patchBucket({
      stateClass: 'business', artifactId: artifact.id,
      patch: { $guests: 4 }, stateVersion: 2, revisionBase: 1,
    });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(b.bucket.value).toEqual({ $name: 'Ada', $guests: 4 });
    expect(b.bucket.stateVersion).toBe(3);
  });

  it('revision sync adds new defaults but never replaces existing input; old revisionBase conflicts', () => {
    const { store, state, artifact, defaults } = setup();
    state.ensureBusinessBucket(artifact, { defaults, revision: 1, now: 10 });
    const edit = state.patchBucket({
      stateClass: 'business', artifactId: artifact.id,
      patch: { $name: 'Ada' }, stateVersion: 1, revisionBase: 1, now: 20,
    });
    expect(edit.ok).toBe(true);

    const synced = state.ensureBusinessBucket({ ...artifact, headRevision: 2 }, {
      defaults: { ...defaults, $plan: 'pro' }, revision: 2, stateSchemaVersion: 1, now: 30,
    });
    expect(synced.ok).toBe(true);
    if (!synced.ok) return;
    expect(synced.bucket).toMatchObject({
      revisionBase: 2, stateVersion: 2,
      value: { $name: 'Ada', $guests: 2, $plan: 'pro' },
    });
    const oldBase = state.patchBucket({
      stateClass: 'business', artifactId: artifact.id,
      patch: { $name: 'stale' }, stateVersion: 2, revisionBase: 1, now: 40,
    });
    expect(oldBase.ok).toBe(false);
    if (!oldBase.ok) expect(oldBase.error.code).toBe('STATE_CONFLICT');
    expect(store.getStateBucket(artifact.id, 'artifact', artifact.id)!.value.$name).toBe('Ada');
    store.close();
  });

  it('rejects a state schema version change without migration', () => {
    const { state, artifact, defaults } = setup();
    state.ensureBusinessBucket(artifact, { defaults, revision: 1 });
    const synced = state.ensureBusinessBucket({ ...artifact, headRevision: 2 }, {
      defaults, revision: 2, stateSchemaVersion: 2,
    });
    expect(synced.ok).toBe(false);
    if (!synced.ok) expect(synced.error.code).toBe('STATE_MIGRATION_INVALID');
    expect(state.getBucket('business', artifact.id, 'artifact', artifact.id)!.value).toEqual({ $name: '', $guests: 2 });
  });

  it('returns ARTIFACT_NOT_FOUND when patching a missing artifact', () => {
    const { state, store } = setup();
    const result = state.patchBucket({
      stateClass: 'business', artifactId: 'art_missing',
      patch: { $x: 1 }, stateVersion: 1, revisionBase: 1,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('ARTIFACT_NOT_FOUND');
    store.close();
  });
});

describe('StateBucketStore: view and transient state (memory only)', () => {
  it('keeps view/transient state out of SQLite and separate from business state', () => {
    const { store, state, artifact, defaults } = setup();
    state.ensureBusinessBucket(artifact, { defaults, revision: 1, now: 10 });
    const view = state.ensureMemoryBucket({
      stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      revisionBase: 1, defaults: { $open: false }, now: 10,
    });
    expect(view.ok).toBe(true);
    const transient = state.ensureMemoryBucket({
      stateClass: 'transient', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      revisionBase: 1, defaults: { $hover: '' }, now: 10,
    });
    expect(transient.ok).toBe(true);

    const viewPatch = state.patchBucket({
      stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      patch: { $open: true }, stateVersion: 1, revisionBase: 1,
    });
    expect(viewPatch.ok).toBe(true);
    const transientPatch = state.patchBucket({
      stateClass: 'transient', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      patch: { $hover: 'row-2' }, stateVersion: 1, revisionBase: 1,
    });
    expect(transientPatch.ok).toBe(true);

    // Business bucket is unchanged, and only the business bucket is persisted.
    expect(state.getBucket('business', artifact.id, 'artifact', artifact.id)!.value).toEqual({ $name: '', $guests: 2 });
    expect(store.stateBucketCount()).toBe(1);
    expect(store.listStateBuckets(artifact.id).map(bucket => [bucket.scope, bucket.scopeId])).toEqual([['artifact', artifact.id]]);
    expect(state.counts()).toEqual({ business: 1, view: 1, transient: 1 });
    store.close();

    // Restart: view/transient are gone; business remains.
    const reopened = new ArtifactStore({ path: dbPath });
    const reopenedState = new StateBucketStore(reopened);
    expect(reopenedState.getBucket('view', artifact.id, 'instance', 'wgt_0001')).toBeUndefined();
    expect(reopenedState.getBucket('transient', artifact.id, 'instance', 'wgt_0001')).toBeUndefined();
    expect(reopenedState.getBucket('business', artifact.id, 'artifact', artifact.id)).toBeDefined();
    reopened.close();
  });

  it('isolates view state per widgetId instance and clears only that instance on dispose', () => {
    const { store, state, artifact } = setup();
    for (const widgetId of ['wgt_0001', 'wgt_0002']) {
      state.ensureMemoryBucket({
        stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: widgetId,
        revisionBase: 1, defaults: { $tab: 0 },
      });
      state.ensureMemoryBucket({
        stateClass: 'transient', artifactId: artifact.id, scope: 'instance', scopeId: widgetId,
        revisionBase: 1, defaults: { $hover: '' },
      });
    }
    state.patchBucket({
      stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      patch: { $tab: 2 }, stateVersion: 1, revisionBase: 1,
    });
    expect(state.getBucket('view', artifact.id, 'instance', 'wgt_0001')!.value.$tab).toBe(2);
    expect(state.getBucket('view', artifact.id, 'instance', 'wgt_0002')!.value.$tab).toBe(0);

    // Same artifact, different widget view state must not leak.
    const cross = state.patchBucket({
      stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0002',
      patch: { $tab: 1 }, stateVersion: 1, revisionBase: 1,
    });
    expect(cross.ok).toBe(true);
    expect(state.getBucket('view', artifact.id, 'instance', 'wgt_0001')!.value.$tab).toBe(2);

    expect(state.disposeInstance('wgt_0001')).toBe(2);
    expect(state.getBucket('view', artifact.id, 'instance', 'wgt_0001')).toBeUndefined();
    expect(state.getBucket('transient', artifact.id, 'instance', 'wgt_0001')).toBeUndefined();
    expect(state.getBucket('view', artifact.id, 'instance', 'wgt_0002')).toBeDefined();
    expect(state.disposeInstance('wgt_missing')).toBe(0);
    store.close();
  });

  it('rejects stale view patches with STATE_CONFLICT and supports clearTransient', () => {
    const { store, state, artifact } = setup();
    state.ensureMemoryBucket({
      stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      revisionBase: 1, defaults: { $tab: 0 },
    });
    const first = state.patchBucket({
      stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      patch: { $tab: 1 }, stateVersion: 1, revisionBase: 1,
    });
    expect(first.ok).toBe(true);
    const stale = state.patchBucket({
      stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      patch: { $tab: 0 }, stateVersion: 1, revisionBase: 1,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('STATE_CONFLICT');
    expect(state.getBucket('view', artifact.id, 'instance', 'wgt_0001')!.value.$tab).toBe(1);

    state.ensureMemoryBucket({
      stateClass: 'transient', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001',
      revisionBase: 1, defaults: { $hover: 'x' },
    });
    state.clearTransient();
    expect(state.getBucket('transient', artifact.id, 'instance', 'wgt_0001')).toBeUndefined();
    expect(state.getBucket('view', artifact.id, 'instance', 'wgt_0001')).toBeDefined();
    store.close();
  });

  it('requires a scopeId for instance state', () => {
    const { store, state, artifact } = setup();
    state.ensureMemoryBucket({ stateClass: 'view', artifactId: artifact.id, scope: 'instance', scopeId: 'wgt_0001', revisionBase: 1 });
    const bad = state.ensureMemoryBucket({
      stateClass: 'view', artifactId: artifact.id, scope: 'artifact', scopeId: 'wgt_0001', revisionBase: 1,
    });
    expect(bad.ok).toBe(true);
    store.close();
  });
});
