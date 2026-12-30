import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  D_CASES, K_CASES, M1_CASES, M2_CASES, M2_CASE_IDS, M2_SMOKE_CASE_IDS, caseCounts, selectCases,
} from '../../scripts/eval/cases';
import { MockModelClient, formatReport, parseTranscript, rescoreTranscript, runEval } from '../../scripts/eval/harness';
import { M2_GATE_THRESHOLDS, computeGates, withGate, wilsonInterval } from '../../scripts/eval/metrics';
import { parseCliArgs, runCli } from '../../scripts/eval/cli';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'iui-m2-eval-'));
  tempDirs.push(dir);
  return dir;
}

describe('M2 evaluation case set', () => {
  it('has exactly 60 cases: A8 + B10 + C10 + D10 + K10 + E12, and keeps the M1 40 as a prefix', () => {
    expect(M2_CASES).toHaveLength(60);
    expect(caseCounts(M2_CASES)).toEqual({ A: 8, B: 10, C: 10, D: 10, K: 10, E: 12 });
    expect(new Set(M2_CASE_IDS).size).toBe(60);
    expect(M2_CASES.slice(0, 40).map(item => item.id)).toEqual(M1_CASES.map(item => item.id));
    expect(M1_CASES).toHaveLength(40);
    expect(D_CASES.map(item => item.id)).toEqual(['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9', 'D10']);
    expect(K_CASES.map(item => item.id)).toEqual(Array.from({ length: 10 }, (_, i) => `K${i + 1}`));
  });

  it('covers the D themes (chart type, column, delete, reorder, style, rollback, fork, batch, conflict, strict protection)', () => {
    const themes = D_CASES.map(item => item.theme);
    expect(themes).toEqual(['edit-chart', 'edit-column', 'delete-block', 'reorder-blocks', 'restyle', 'rollback', 'fork', 'two-cards', 'conflict', 'strict-protection']);
    const kinds = D_CASES.map(item => item.endpoints[0]!.hostAction ? `host:${item.endpoints[0]!.hostAction.action.kind}` : `edit:${item.endpoints[0]!.edit?.instruction}`);
    expect(kinds.filter(kind => kind.startsWith('host:'))).toEqual([
      'host:structure', 'host:structure', 'host:restore', 'host:fork',
    ]);
    expect(D_CASES.filter(item => item.endpoints[0]!.edit).every(item => item.endpoints[0]!.edit!.instruction.length > 0 && item.endpoints[0]!.edit!.mockBlock.length > 0)).toBe(true);
    const d9 = D_CASES.find(item => item.id === 'D9')!.endpoints[0]!.edit!;
    expect(d9.staleBaseRevision).toBe(1);
    expect(d9.advanceBeforeEdit).toBe(true);
  });

  it('covers the K lifecycle themes', () => {
    const themes = K_CASES.map(item => item.theme);
    expect(themes).toEqual([
      'pinned-ref', 'history-pinned', 'tail-fallback-missing-token', 'tail-fallback-wrong-token', 'partial-not-committed',
      'repair-once', 'invalid-dsl-not-committed', 'append-only', 'failed-batch-no-partial', 'crash-recovery',
    ]);
    expect(K_CASES.filter(item => item.endpoints[0]!.partialFirstAttempt)).toHaveLength(1);
    expect(K_CASES.filter(item => item.endpoints[0]!.firstAttemptInvalid)).toHaveLength(1);
    expect(K_CASES.filter(item => item.endpoints[0]!.invalidFollowUp)).toHaveLength(1);
  });

  it('selectCases(caseSet m2) and the M2 smoke subset resolve correctly', () => {
    expect(selectCases({ caseSet: 'm2' })).toHaveLength(60);
    expect(selectCases({ caseSet: 'm1' })).toHaveLength(40);
    const smoke = selectCases({ caseSet: 'm2', smoke: true });
    expect(smoke.map(item => item.id)).toEqual(M2_SMOKE_CASE_IDS);
    expect(smoke).toHaveLength(12);
    expect(smoke.some(item => item.category === 'D')).toBe(true);
    expect(smoke.some(item => item.category === 'K')).toBe(true);
  });
});

describe('M2 metrics and CLI', () => {
  it('uses the M2 thresholds (first-pass 95%, visibility 98%)', () => {
    expect(M2_GATE_THRESHOLDS.firstPassParamValidMin).toBe(0.95);
    expect(M2_GATE_THRESHOLDS.artifactVisibleMin).toBe(0.98);
    const firstPass = withGate(wilsonInterval(95, 100), M2_GATE_THRESHOLDS.firstPassParamValidMin);
    expect(firstPass.gate.pass).toBe(true);
    const visible = withGate(wilsonInterval(97, 100), M2_GATE_THRESHOLDS.artifactVisibleMin);
    expect(visible.gate.pass).toBe(false);
    expect(computeGates({ firstPassParamValid: firstPass, routingPair: firstPass, artifactVisible: firstPass }).ok).toBe(true);
  });

  it('parses --case-set / --m2 / --only and rejects bad values', () => {
    expect(parseCliArgs(['--case-set', 'm2']).caseSet).toBe('m2');
    expect(parseCliArgs(['--m2']).caseSet).toBe('m2');
    expect(parseCliArgs(['--case-set=m2', '--only', 'D1,D6']).only).toEqual(['D1', 'D6']);
    expect(parseCliArgs(['--only=K5']).only).toEqual(['K5']);
    expect(() => parseCliArgs(['--case-set', 'm3'])).toThrow(/m1 or m2/);
    expect(() => parseCliArgs(['--only', ''])).toThrow(/comma-separated/);
  });
});

describe('M2 mock stage (60 cases)', () => {
  it('passes all gates and M2 checks deterministically, and rescoring reproduces the report', async () => {
    const cases = selectCases({ caseSet: 'm2' });
    const first = await runEval({ stage: 'mock', modelClient: new MockModelClient(), cases, repeat: 1, generatedAt: '2026-01-01T00:00:00.000Z' });
    const second = await runEval({ stage: 'mock', modelClient: new MockModelClient(), cases, repeat: 1, generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(JSON.stringify(first.transcript)).toBe(JSON.stringify(second.transcript));
    expect(JSON.stringify(first.report)).toBe(JSON.stringify(second.report));

    const report = first.report;
    expect(report.caseSet).toBe('m2');
    expect(report.caseCount).toBe(60);
    expect(report.executed).toBe(true);
    expect(report.gates).toMatchObject({ firstPassParamValid: true, routingPair: true, artifactVisible: true, ok: true });
    // 60×1: 48 UI-expected runs (A/C no-UI + E no-ui endpoints are excluded); first-pass 46/48 = 95.8% >= 95%.
    expect(report.metrics.firstPassParamValid.total).toBe(48);
    expect(report.metrics.firstPassParamValid.rate).toBeGreaterThanOrEqual(0.95);
    expect(report.metrics.artifactVisible.total).toBe(38);
    expect(report.metrics.artifactVisible.rate).toBe(1);

    const checks = new Map(report.m2!.checks.map(metric => [metric.name, metric]));
    for (const name of ['edit-committed', 'envelope-in-user-message', 'host-action-applied', 'invalid-follow-up-not-committed',
      'partial-not-committed', 'pinned-token', 'repair-once', 'request-id-idempotent', 'stale-base-conflict',
      'tail-fallback', 'ui-edit-called', 'ui-edit-ok', 'wrong-revision-not-mounted']) {
      expect(checks.get(name)?.passed, name).toBe(checks.get(name)?.total);
    }
    expect(checks.get('edit-committed')?.total).toBe(5);
    expect(checks.get('host-action-applied')?.total).toBe(4);
    expect(report.m2!.failedChecks).toEqual([]);
    expect(report.m2!.editCasesPassed).toBe(report.m2!.editCasesTotal);
    expect(report.m2!.editCasesTotal).toBe(20);

    // The only expected failures are the deliberate K/B edge cases (token fallback, repair, duplicate token).
    const failureLines = report.failures.join('\n');
    expect(failureLines).toContain('K3/single#1');
    expect(failureLines).toContain('K10/single#1');
    expect(failureLines).not.toContain('D1/');
    expect(failureLines).not.toContain('K5/');

    // The D edit turn carries the <iui-edit> envelope and the ui_edit call.
    const d1 = first.transcript.cases.find(entry => entry.caseId === 'D1')!;
    expect(d1.edit?.userMessage).toContain('<iui-edit>');
    expect(d1.edit?.turns[0]!.toolCalls[0]!.name).toBe('ui_edit');
    expect(d1.edit?.turns[0]!.toolCalls[0]!.input.mode).toBe('blocks');
    expect(d1.edit?.lastEditOk).toBe(true);

    const rescored = await rescoreTranscript(parseTranscript(JSON.stringify(first.transcript)));
    expect(rescored.report.rescored).toBe(true);
    expect(rescored.report.gates.ok).toBe(true);
    expect(rescored.report.m2?.checks).toEqual(report.m2?.checks);

    const text = formatReport(report).join('\n');
    expect(text).toContain('M2 stable-gate evaluation');
    expect(text).toContain('edit-committed: 5/5 PASS');
  }, 30_000);

  it('fails the gate when a D edit is dropped from the transcript', async () => {
    // Include one E pair so the routing-pair gate is non-empty (an empty gate always fails).
    const cases = M2_CASES.filter(item => ['D1', 'D9', 'E1'].includes(item.id));
    const first = await runEval({ stage: 'mock', modelClient: new MockModelClient(), cases, repeat: 1, generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(first.report.gates.ok).toBe(true);
    // Tamper: remove the ui_edit call → the edit does not commit → gate must fail.
    const tampered = JSON.parse(JSON.stringify(first.transcript));
    const d1Index = tampered.cases.findIndex((entry: { caseId: string }) => entry.caseId === 'D1');
    tampered.cases[d1Index].edit.turns = tampered.cases[d1Index].edit.turns.map((turn: { toolCalls: { name: string }[] }) => ({
      ...turn,
      toolCalls: turn.toolCalls.filter(call => call.name !== 'ui_edit'),
    }));
    const rescored = await rescoreTranscript(parseTranscript(JSON.stringify(tampered)));
    expect(rescored.report.gates.ok).toBe(false);
    expect(rescored.report.m2?.failedChecks.join('\n')).toContain('D1');
  });

  it('replay records the live edit results without persisting random inner node ids', async () => {
    const cases = M2_CASES.filter(item => ['D1', 'D9', 'E1'].includes(item.id));
    const first = await runEval({ stage: 'mock', modelClient: new MockModelClient(), cases, repeat: 1, generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(first.report.gates.ok).toBe(true);
    const d1 = first.transcript.cases.find(entry => entry.caseId === 'D1')!;
    expect(d1.edit?.results).toEqual([expect.objectContaining({ ok: true, revision: 2, mode: 'blocks' })]);
    // Inner node ids are random per apply and are not persisted in the recorded result.
    expect(d1.edit!.results![0]!.editedNodeIds).toEqual([]);
    const d9 = first.transcript.cases.find(entry => entry.caseId === 'D9')!;
    expect(d9.edit?.results).toEqual([{ ok: false, errorCode: 'REVISION_CONFLICT' }]);

    // The fresh-service replay stays authoritative: a call that no longer commits cannot be masked by a
    // recorded success (tampered transcript) — the edit check fails.
    const broken = JSON.parse(JSON.stringify(first.transcript));
    const d1Index = broken.cases.findIndex((entry: { caseId: string }) => entry.caseId === 'D1');
    broken.cases[d1Index].edit.turns[0].toolCalls[0].input.blocks = ['Card([Chart("nope"'];
    const brokenReport = (await rescoreTranscript(parseTranscript(JSON.stringify(broken)))).report;
    expect(brokenReport.gates.ok).toBe(false);
    expect(brokenReport.m2?.failedChecks.join('\n')).toContain('D1');
    // A recorded failure whose call still commits is a transcript/result mismatch: the replay committed but
    // the transcript says the edit turn ended without a commit, so the edit check fails and the debug detail
    // flags the mismatch.
    const flipped = JSON.parse(JSON.stringify(first.transcript));
    flipped.cases[d1Index].edit.results = [{ ok: false, errorCode: 'PARSE_ERROR' }];
    const flippedReport = (await rescoreTranscript(parseTranscript(JSON.stringify(flipped)))).report;
    expect(flippedReport.failures.join('\n')).toContain('D1/edit#1: check failed: edit-committed');
    expect(flippedReport.failures.join('\n')).toContain('recordedMismatch');
  });

  it('replays non-ui_edit tool calls in the edit turn so later artifact ids stay aligned', async () => {
    const cases = M2_CASES.filter(item => ['D9', 'D10', 'K1'].includes(item.id));
    const first = await runEval({ stage: 'mock', modelClient: new MockModelClient(), cases, repeat: 1, generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(first.report.failures.join('\n')).not.toContain('D10/');
    const transcript = JSON.parse(JSON.stringify(first.transcript));
    const d9Index = transcript.cases.findIndex((entry: { caseId: string }) => entry.caseId === 'D9');
    const d9 = transcript.cases[d9Index];
    const renderInput = d9.turns[0].toolCalls.find((call: { name: string }) => call.name === 'ui_render').input;
    // Simulate a real model that calls ui_render instead of ui_edit on D9's edit turn. The live run would
    // allocate one artifact id for that call, so every later transcript artifact id shifts by one.
    d9.edit.turns = [{ text: '', toolCalls: [{ id: 'call_deviant_render', name: 'ui_render', input: renderInput }] }];
    delete d9.edit.editCalls;
    delete d9.edit.results;
    delete d9.edit.lastOk;
    delete d9.edit.lastEditOk;
    delete d9.edit.lastEditErrorCode;
    delete d9.edit.lastEditMessage;
    const shift = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replace(/art_eval(\d+)/g, (_match, n: string) => `art_eval${Number(n) + 1}`));
    for (let i = d9Index + 1; i < transcript.cases.length; i++) transcript.cases[i] = shift(transcript.cases[i]);

    const rescored = await rescoreTranscript(parseTranscript(JSON.stringify(transcript)));
    const lines = rescored.report.failures.join('\n');
    expect(lines).toContain('D9/edit#1: check failed: ui-edit-called; check failed: stale-base-conflict');
    expect(lines).not.toContain('D10/');
    expect(lines).not.toContain('K1/');
    const checks = new Map(rescored.report.m2!.checks.map(metric => [metric.name, metric]));
    expect(checks.get('edit-committed')).toMatchObject({ passed: 1, total: 1 });
    expect(checks.get('pinned-token')).toMatchObject({ passed: 1, total: 1 });
  });

  it('accepts a multi-step edit turn (failed call, then a corrected commit) as committed', async () => {
    const cases = M2_CASES.filter(item => ['D1', 'E1'].includes(item.id));
    const first = await runEval({ stage: 'mock', modelClient: new MockModelClient(), cases, repeat: 1, generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(first.report.gates.ok).toBe(true);
    const multi = JSON.parse(JSON.stringify(first.transcript));
    const d1Index = multi.cases.findIndex((entry: { caseId: string }) => entry.caseId === 'D1');
    const d1 = multi.cases[d1Index];
    const artifactId = d1.edit.userMessage.match(/"artifactId": "([^"]+)"/)![1];
    const okCall = JSON.parse(JSON.stringify(d1.edit.turns[0].toolCalls[0]));
    // Turn 1: a failed call (invalid mode payload), Turn 2: the corrected blocks call that commits.
    d1.edit.turns = [
      { text: '', latencyMs: 0, toolCalls: [{ ...okCall, id: 'call_D1_bad', input: { ...okCall.input, requestId: 'req_eval_D1_r1_bad', mode: 'patch', patch: [{ op: 'setProps', nodeId: 'n_missing', props: { title: 'x' } }] } }] },
      { text: '', latencyMs: 0, toolCalls: [okCall] },
    ];
    d1.edit.editCalls = 2;
    d1.edit.results = [
      { ok: false, errorCode: 'TARGET_STALE' },
      { ok: true, revision: 2, editedNodeIds: [], ref: `iui:${artifactId}@r2`, mode: 'blocks' },
    ];
    d1.edit.lastEditOk = true;
    const rescored = await rescoreTranscript(parseTranscript(JSON.stringify(multi)));
    const d1Outcome = rescored.outcomes.find(item => item.caseId === 'D1')!;
    expect(d1Outcome.checkFailures ?? []).toEqual([]);
    expect(d1Outcome.checkDebug?.some(line => line.includes('calls=2'))).toBe(true);
  });

  it('treats a full-program edit rewrite as committed but not as strictly subtree-protected', async () => {
    const cases = M2_CASES.filter(item => ['D1', 'E1'].includes(item.id));
    const first = await runEval({ stage: 'mock', modelClient: new MockModelClient(), cases, repeat: 1, generatedAt: '2026-01-01T00:00:00.000Z' });
    expect(first.report.gates.ok).toBe(true);
    // Replace the transcript's D1 blocks call with a full `program` rewrite (like a real model that falls back
    // to rewriting the page after a failed patch): the edit commits, but strict protection does not apply.
    const rewritten = JSON.parse(JSON.stringify(first.transcript));
    const d1Index = rewritten.cases.findIndex((entry: { caseId: string }) => entry.caseId === 'D1');
    const d1 = rewritten.cases[d1Index];
    d1.edit.turns[0].toolCalls = [{
      id: 'call_D1_edit_program',
      name: 'ui_edit',
      input: {
        artifactId: d1.edit.userMessage.match(/"artifactId": "([^"]+)"/)![1],
        baseRevision: 1,
        requestId: d1.edit.editRequestId + '_r1',
        mode: 'program',
        program: 'root = Stack([Card([Chart("line", [{ month: "Jan", revenue: 1200 }, { month: "Feb", revenue: 1800 }], "month", ["revenue"])], "Revenue")], {gap: "md"})',
      },
    }];
    d1.edit.turns = d1.edit.turns.slice(0, 1);
    d1.edit.editCalls = 1;
    d1.edit.results = [{ ok: true, revision: 2, editedNodeIds: [], ref: `iui:${d1.edit.userMessage.match(/"artifactId": "([^"]+)"/)![1]}@r2`, mode: 'program' }];
    const rescored = await rescoreTranscript(parseTranscript(JSON.stringify(rewritten)));
    const d1Outcome = rescored.outcomes.find(item => item.caseId === 'D1')!;
    expect(d1Outcome.checkFailures ?? []).toEqual([]);
    expect(d1Outcome.checkDebug?.some(line => line.includes('lastMode=program'))).toBe(true);
  });

  it('K10 mounts a current-revision token but rejects a stale one; K5 passes when no artifact was committed', async () => {
    const cases = M2_CASES.filter(item => ['K5', 'K10', 'E1'].includes(item.id));
    const first = await runEval({ stage: 'mock', modelClient: new MockModelClient(), cases, repeat: 1, generatedAt: '2026-01-01T00:00:00.000Z' });
    // Transcripts are JSON round-tripped by rescoreTranscript; mutate a JSON copy with a loose shape.
    type MutableCase = { caseId: string; turns: { text: string; latencyMs: number; toolCalls: unknown[] }[] };
    const mutate = (edit: (transcript: { cases: MutableCase[] }) => void): string => {
      const copy = JSON.parse(JSON.stringify(first.transcript)) as { cases: MutableCase[] };
      edit(copy);
      return JSON.stringify(copy);
    };
    const k10Entry = (transcript: { cases: MutableCase[] }) => transcript.cases.find(entry => entry.caseId === 'K10')!;

    // Baseline (mock): K10 emits a stale @r2 token → rejected; the checks pass.
    expect(first.report.m2!.failedChecks).toEqual([]);
    const mockK10 = (await rescoreTranscript(parseTranscript(JSON.stringify(first.transcript)))).outcomes.find(item => item.caseId === 'K10')!;
    expect(mockK10.checkFailures ?? []).toEqual([]);

    // Real-model shape: the model echoes the ref the tool returned (`@r1`, the current head) on the
    // wrong-revision case. That token is current, so it mounts normally, and the check still passes.
    let artifactId = '';
    const currentRef = mutate(transcript => {
      const entry = k10Entry(transcript);
      artifactId = /iui:([a-z0-9_]+)@r\d+/.exec(entry.turns.map(turn => turn.text).join('\n'))![1]!;
      // Keep the render turn and change only the assistant's answer (replay renders from the tool-call turns).
      entry.turns = [
        ...entry.turns.filter(turn => turn.toolCalls.length > 0),
        { text: `See the chart:\n\n\`\`\`iui\niui:${artifactId}@r1\n\`\`\``, latencyMs: 0, toolCalls: [] },
      ];
    });
    const k10Live = (await rescoreTranscript(parseTranscript(currentRef))).outcomes.find(item => item.caseId === 'K10')!;
    expect(k10Live.artifactVisible).toBe(true);
    expect(k10Live.fenceKinds).toContain('mount');
    expect(k10Live.checkFailures ?? []).toEqual([]);

    // A stale token on the same case is still caught: with only a stale fence (@r2 when the head is r1)
    // it must not mount. (The mock transcript carries that stale fence already; the check passed above.)
    const staleRef = mutate(transcript => {
      const entry = k10Entry(transcript);
      entry.turns = [
        ...entry.turns.filter(turn => turn.toolCalls.length > 0),
        { text: `See the chart:\n\n\`\`\`iui\niui:${artifactId}@r2\n\`\`\``, latencyMs: 0, toolCalls: [] },
      ];
    });
    const k10Stale = (await rescoreTranscript(parseTranscript(staleRef))).outcomes.find(item => item.caseId === 'K10')!;
    expect(k10Stale.fenceKinds).not.toContain('mount');
    expect(k10Stale.checkFailures ?? []).not.toContain('wrong-revision-not-mounted');

    // K5 with a model that never got a valid render: every call rejected, nothing stored.
    // `partial-not-committed` holds (nothing was committed) and `pinned-token` is skipped, not failed.
    const badProgram = mutate(transcript => {
      const entry = transcript.cases.find(item => item.caseId === 'K5')!;
      entry.turns = [{ text: '', latencyMs: 0, toolCalls: [{ id: 'call_K5_bad_1', name: 'ui_render', input: { program: 'root = Text("bad", "not-a-variant")' } }] }];
    });
    const k5Outcome = (await rescoreTranscript(parseTranscript(badProgram))).outcomes.find(item => item.caseId === 'K5')!;
    expect(k5Outcome.checkFailures ?? []).toEqual([]);
    expect(k5Outcome.checkDebug?.some(line => line.includes('pinned-token: skipped'))).toBe(true);
    expect(k5Outcome.firstAttemptOk).toBe(false);
    expect(k5Outcome.artifactVisible).toBe(false);
  });

  it('CLI runs --case-set m2 --only D6,D7,K5 and prints the M2 report', async () => {
    const dir = await makeTempDir();
    const lines: string[] = [];
    const result = await runCli(['--stage', 'mock', '--case-set', 'm2', '--only', 'D6,D7,K5,E1', '--repeat', '1', '--out-dir', dir], {
      env: {}, outDir: dir, stdout: line => lines.push(line), stderr: line => lines.push(line),
    });
    expect(result.exitCode).toBe(0);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]!.caseCount).toBe(4);
    expect(result.reports[0]!.m2?.checks.length).toBeGreaterThan(0);
    expect(result.reports[0]!.gates.ok).toBe(true);
    const text = lines.join('\n');
    expect(text).toContain('M2 stable-gate evaluation');
    expect(text).toContain('host-action-applied: 2/2 PASS');
    const saved = JSON.parse(await readFile(result.files.find(file => file.includes('report-mock-'))!, 'utf8'));
    expect(saved.caseSet).toBe('m2');
  }, 30_000);
});
