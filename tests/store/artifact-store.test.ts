import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ArtifactStore, StoreError, type CrashPhase } from '../../src/bridge/store';
import { compileProgram } from '../../src/core/index';
import type { BindingSnapshot } from '../../src/bridge/binding';
import { createStateBucket, patchStateBucket } from '../../src/core/state';
import type { CatalogProgram } from '../../src/shared/types';

function compile(source: string): { program: CatalogProgram; digest: string } {
  const result = compileProgram(source);
  expect(result.ok, JSON.stringify(result.errors)).toBe(true);
  return { program: result.program!, digest: result.digest! };
}

const PROGRAM_A = compile('root = Stack([Text("A")])');
const PROGRAM_B = compile('root = Stack([Text("B")])');

const EMPTY_SNAPSHOT: BindingSnapshot = {
  version: 1, nextWidget: 1, nextTime: 1, nextOrdinal: {}, instances: [],
  toolCalls: {}, requests: {}, mounts: {}, hints: {}, invalidFences: [],
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iui-store-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function open(name = 'iui-plus.sqlite', extra: Partial<ConstructorParameters<typeof ArtifactStore>[0]> = {}): ArtifactStore {
  return new ArtifactStore({ path: join(dir, name), now: () => 1000, ...extra });
}

describe('ArtifactStore: transactional Artifact/Revision', () => {
  it('commits a new artifact with revision 1 atomically and survives restart', () => {
    const store = open();
    const { artifact, revision } = store.commitNewArtifact({
      ownerSessionId: 'sess_1',
      title: 'First',
      program: PROGRAM_A.program,
      digest: PROGRAM_A.digest,
      bindingSnapshot: EMPTY_SNAPSHOT,
    });
    expect(artifact).toMatchObject({
      schemaVersion: 1, ownerSessionId: 'sess_1', kind: 'catalog', title: 'First',
      headRevision: 1, status: 'ready', createdAt: 1000, updatedAt: 1000,
    });
    expect(artifact.id).toMatch(/^art_[A-Za-z0-9]+$/);
    expect(revision).toMatchObject({
      artifactId: artifact.id, revision: 1, baseRevision: null, programSchemaVersion: 1,
      digest: PROGRAM_A.digest, origin: 'generate', stateSchemaVersion: 1, createdAt: 1000,
    });
    expect(revision.program).toEqual(PROGRAM_A.program);
    store.close();

    const reopened = open();
    const loaded = reopened.getRevision(artifact.id, 1);
    expect(loaded?.program).toEqual(PROGRAM_A.program);
    expect(reopened.getArtifact(artifact.id)?.headRevision).toBe(1);
    expect(reopened.loadBindingSnapshot()).toEqual(EMPTY_SNAPSHOT);
    reopened.close();
  });

  it('appends revisions, keeps history, and rejects stale baseRevision without partial writes', () => {
    const store = open();
    const first = store.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest,
    });
    const second = store.appendRevision({
      artifactId: first.artifact.id,
      baseRevision: 1,
      program: PROGRAM_B.program,
      digest: PROGRAM_B.digest,
      origin: 'model-edit',
      requestId: 'req_2',
    });
    expect(second.artifact.headRevision).toBe(2);
    expect(second.revision).toMatchObject({ revision: 2, origin: 'model-edit', requestId: 'req_2' });
    expect(store.listRevisions(first.artifact.id).map(item => item.revision)).toEqual([1, 2]);
    expect(store.getRevision(first.artifact.id, 1)?.program).toEqual(PROGRAM_A.program);

    expect(() => store.appendRevision({
      artifactId: first.artifact.id, baseRevision: 1,
      program: PROGRAM_A.program, digest: PROGRAM_A.digest, origin: 'restore',
    })).toThrowError(StoreError);
    try {
      store.appendRevision({
        artifactId: first.artifact.id, baseRevision: 1,
        program: PROGRAM_A.program, digest: PROGRAM_A.digest, origin: 'restore',
      });
    } catch (error) {
      expect((error as StoreError).code).toBe('REVISION_CONFLICT');
    }
    expect(store.getArtifact(first.artifact.id)?.headRevision).toBe(2);
    expect(store.listRevisions(first.artifact.id)).toHaveLength(2);
    expect(store.stats()).toEqual({ artifacts: 1, revisions: 2, bytes: expect.any(Number) });
    store.close();
  });

  it('enforces append-only revisions at the database layer', () => {
    const dbPath = join(dir, 'iui-plus.sqlite');
    const store = open('iui-plus.sqlite');
    const { artifact } = store.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest,
    });
    store.close();
    const raw = new DatabaseSync(dbPath);
    try {
      expect(() => raw.exec(`UPDATE revisions SET origin = 'fork' WHERE artifact_id = '${artifact.id}'`)).toThrow(/append-only/);
      expect(() => raw.exec(`DELETE FROM revisions WHERE artifact_id = '${artifact.id}'`)).toThrow(/append-only/);
      expect(() => raw.exec(`UPDATE revision_programs SET program_json = '{}' WHERE artifact_id = '${artifact.id}'`)).toThrow(/append-only/);
      expect(() => raw.exec(`DELETE FROM revision_programs WHERE artifact_id = '${artifact.id}'`)).toThrow(/append-only/);
    } finally {
      raw.close();
    }
    const reopened = open('iui-plus.sqlite');
    expect(reopened.listRevisions(artifact.id)).toHaveLength(1);
    reopened.close();
  });

  it('is idempotent via stored receipts scoped by session', () => {
    const store = open();
    const receipt = { sessionId: 'sess_1', key: 'tool:call_1', result: { artifactId: 'art_x', revision: 1 } };
    store.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest, receipt,
    });
    expect(store.getReceipt('sess_1', 'tool:call_1')).toEqual({ artifactId: 'art_x', revision: 1 });
    expect(store.getReceipt('sess_2', 'tool:call_1')).toBeUndefined();
    store.close();
    const reopened = open();
    expect(reopened.getReceipt('sess_1', 'tool:call_1')).toEqual({ artifactId: 'art_x', revision: 1 });
    reopened.close();
  });

  it('persists and updates render binding snapshots', () => {
    const store = open();
    store.saveBindingSnapshot(EMPTY_SNAPSHOT);
    const next: BindingSnapshot = { ...EMPTY_SNAPSHOT, nextWidget: 5, mounts: { wgt_0001: { widgetId: 'wgt_0001', kind: 'fence', placement: 'inline', messageId: null, turnId: '1' } } };
    store.saveBindingSnapshot(next);
    store.close();
    const reopened = open();
    expect(reopened.loadBindingSnapshot()).toEqual(next);
    reopened.close();
  });
});

describe('ArtifactStore: crash injection recovery', () => {
  const PHASES: readonly CrashPhase[] = ['write-program', 'write-meta', 'update-head'];

  it.each(PHASES)('rolls back a new artifact when crashing at %s', (phase) => {
    const dbPath = join(dir, 'iui-plus.sqlite');
    const crashing = open('iui-plus.sqlite', {
      crash: (current) => {
        if (current === phase) throw new Error(`simulated crash at ${current}`);
      },
    });
    expect(() => crashing.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest,
    })).toThrow(/simulated crash/);
    expect(crashing.listArtifacts()).toEqual([]);
    expect(crashing.stats()).toEqual({ artifacts: 0, revisions: 0, bytes: 0 });
    crashing.close();

    // Reopen after the simulated crash: store is readable and has no partial artifact.
    const reopened = new ArtifactStore({ path: dbPath });
    expect(reopened.listArtifacts()).toEqual([]);
    expect(reopened.stats()).toEqual({ artifacts: 0, revisions: 0, bytes: 0 });
    const committed = reopened.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest,
    });
    expect(committed.artifact.headRevision).toBe(1);
    reopened.close();
  });

  it.each(PHASES)('keeps the previous head intact when appending a revision crashes at %s', (phase) => {
    const dbPath = join(dir, 'iui-plus.sqlite');
    const setup = new ArtifactStore({ path: dbPath });
    const first = setup.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest,
    });
    setup.close();

    const crashing = new ArtifactStore({
      path: dbPath,
      crash: (current) => {
        if (current === phase) throw new Error(`simulated crash at ${current}`);
      },
    });
    expect(() => crashing.appendRevision({
      artifactId: first.artifact.id,
      baseRevision: 1,
      program: PROGRAM_B.program,
      digest: PROGRAM_B.digest,
      origin: 'model-edit',
    })).toThrow(/simulated crash/);
    expect(crashing.getArtifact(first.artifact.id)?.headRevision).toBe(1);
    expect(crashing.listRevisions(first.artifact.id)).toHaveLength(1);
    expect(crashing.stats()).toEqual({ artifacts: 1, revisions: 1, bytes: Buffer.byteLength(JSON.stringify(PROGRAM_A.program)) });
    crashing.close();

    const reopened = new ArtifactStore({ path: dbPath });
    expect(reopened.getArtifact(first.artifact.id)?.headRevision).toBe(1);
    expect(reopened.getRevision(first.artifact.id)?.program).toEqual(PROGRAM_A.program);
    expect(reopened.listRevisions(first.artifact.id)).toHaveLength(1);
    reopened.close();
  });

  it('records the crash phase sequence in order before rollback', () => {
    const phases: CrashPhase[] = [];
    const store = open('iui-plus.sqlite', {
      crash: (phase) => {
        phases.push(phase);
        if (phase === 'update-head') throw new Error('boom');
      },
    });
    expect(() => store.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest,
    })).toThrow('boom');
    expect(phases).toEqual(['write-program', 'write-meta', 'update-head']);
    store.close();
  });
});

describe('ArtifactStore: state bucket persistence', () => {
  it('persists business state and enforces optimistic concurrency', () => {
    const store = open();
    const { artifact } = store.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest,
    });
    const bucket = createStateBucket({
      artifactId: artifact.id, scope: 'artifact', scopeId: artifact.id,
      revisionBase: 1, defaults: { $name: '' }, now: 10,
    });
    store.saveStateBucket(bucket, null);
    const patched = patchStateBucket(bucket, { $name: 'Ada' }, { stateVersion: 1, revisionBase: 1, now: 20 });
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    store.saveStateBucket(patched.bucket, 1);

    const stale = patchStateBucket(patched.bucket, { $name: 'Grace' }, { stateVersion: 1, revisionBase: 1, now: 30 });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('STATE_CONFLICT');

    expect(() => store.saveStateBucket(patched.bucket, 1)).toThrowError(StoreError);
    try {
      store.saveStateBucket(patched.bucket, 1);
    } catch (error) {
      expect((error as StoreError).code).toBe('STATE_CONFLICT');
    }
    store.close();

    const reopened = open();
    expect(reopened.getStateBucket(artifact.id, 'artifact', artifact.id)).toMatchObject({
      stateVersion: 2, revisionBase: 1, value: { $name: 'Ada' },
    });
    reopened.close();
  });

  it('rejects duplicate bucket creation and invalid artifact ids', () => {
    const store = open();
    const { artifact } = store.commitNewArtifact({
      ownerSessionId: 'sess_1', program: PROGRAM_A.program, digest: PROGRAM_A.digest,
    });
    const bucket = createStateBucket({
      artifactId: artifact.id, scope: 'artifact', scopeId: artifact.id, revisionBase: 1,
    });
    store.saveStateBucket(bucket, null);
    expect(() => store.saveStateBucket(bucket, null)).toThrowError(StoreError);
    expect(store.getRevision('art_missing', 1)).toBeUndefined();
    store.close();
  });
});
