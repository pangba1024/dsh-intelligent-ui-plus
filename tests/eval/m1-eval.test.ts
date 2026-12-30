import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  M1_CASES,
  M1_SMOKE_CASE_IDS,
  caseCounts,
  selectCases,
  type EvalCase,
} from '../../scripts/eval/cases';
import {
  DEEPSEEK_ANTHROPIC_VERSION,
  DEEPSEEK_DEFAULT_MODEL,
  DeepSeekModelClient,
  parseSseEvents,
  resolveMessagesUrl,
} from '../../scripts/eval/deepseek';
import {
  MOCK_MODEL_ID,
  MockModelClient,
  createSkippedReport,
  formatReport,
  parseTranscript,
  rescoreTranscript,
  runEval,
  type ModelContext,
  type RunTranscript,
} from '../../scripts/eval/harness';
import {
  latencySummary,
  percentile,
  wilsonInterval,
  withGate,
} from '../../scripts/eval/metrics';
import { runCli } from '../../scripts/eval/cli';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'iui-m1-eval-'));
  tempDirs.push(dir);
  return dir;
}

function sseBody(events: readonly Record<string, unknown>[]): string {
  return events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function textEvents(text: string, usage = { input_tokens: 10, output_tokens: 5 }): Record<string, unknown>[] {
  return [
    { type: 'message_start', message: { model: DEEPSEEK_DEFAULT_MODEL, usage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: usage.output_tokens } },
    { type: 'message_stop' },
  ];
}

function toolCallEvents(text: string, call: { id: string; name: string; input: Record<string, unknown> }): Record<string, unknown>[] {
  const json = JSON.stringify(call.input);
  const split = Math.max(1, Math.floor(json.length / 2));
  return [
    { type: 'message_start', message: { model: DEEPSEEK_DEFAULT_MODEL, usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(0, split) } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(split) } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ];
}

describe('M1 evaluation case set', () => {
  it('has exactly 40 cases: A8 + B10 + C10 + E12 pairs covering 7 themes', () => {
    expect(M1_CASES).toHaveLength(40);
    expect(caseCounts()).toEqual({ A: 8, B: 10, C: 10, D: 0, K: 0, E: 12 });
    const ids = M1_CASES.map(item => item.id);
    expect(new Set(ids).size).toBe(40);
    const eCases = M1_CASES.filter(item => item.category === 'E');
    expect(eCases).toHaveLength(12);
    for (const pair of eCases) {
      expect(pair.endpoints.map(endpoint => endpoint.key)).toEqual(['no-ui', 'ui']);
      expect(pair.endpoints[0]!.expectedUi).toBe(false);
    }
    expect(new Set(eCases.map(item => item.theme)).size).toBe(7);
    const prompts = M1_CASES.flatMap(item => item.endpoints.map(endpoint => endpoint.prompt));
    expect(new Set(prompts).size).toBe(prompts.length);
  });

  it('marks unsupported v0.1 image/3D requests as plain-text expected', () => {
    const noTool = M1_CASES.flatMap(item => item.endpoints.map(endpoint => ({ item, endpoint })))
      .filter(({ endpoint }) => !endpoint.expectedUi);
    const unsupportedIds = noTool.filter(({ endpoint }) => endpoint.unsupportedInV01).map(({ item, endpoint }) => `${item.id}/${endpoint.key}`);
    expect(unsupportedIds).toEqual(['C7/single', 'C8/single', 'E2/ui', 'E9/ui']);
    for (const { endpoint } of noTool) expect(endpoint.program).toBeUndefined();
  });

  it('every expected-UI endpoint carries a complete program and valid placement', () => {
    for (const caseSpec of M1_CASES) {
      for (const endpoint of caseSpec.endpoints) {
        if (!endpoint.expectedUi) continue;
        expect(typeof endpoint.program, `${caseSpec.id}/${endpoint.key}`).toBe('string');
        expect(endpoint.program!.length).toBeGreaterThan(0);
        expect(['inline', 'tail', 'document']).toContain(endpoint.placement ?? 'inline');
      }
    }
    const repair = M1_CASES.flatMap(item => item.endpoints).filter(endpoint => endpoint.firstAttemptInvalid);
    expect(repair).toHaveLength(1);
    expect(repair[0]!.program).toContain('$a');
  });

  it('smoke subset has >= 10 cases, both endpoints of included pairs, and mock-passing composition', () => {
    const smoke = selectCases({ smoke: true });
    expect(smoke.length).toBeGreaterThanOrEqual(10);
    expect(smoke.map(item => item.id)).toEqual([...M1_SMOKE_CASE_IDS]);
    for (const id of ['E1', 'E4']) {
      expect(smoke.find(item => item.id === id)?.endpoints).toHaveLength(2);
    }
    const needsUi = smoke.flatMap(item => item.endpoints).filter(endpoint => endpoint.expectedUi);
    expect(needsUi.length).toBeGreaterThanOrEqual(10);
    expect(selectCases({ limit: 3 }).map(item => item.id)).toEqual(['A1', 'A2', 'A3']);
  });
});

describe('metric math', () => {
  it('computes Wilson 95% intervals with bounded edges', () => {
    const zero = wilsonInterval(0, 10);
    expect(zero.rate).toBe(0);
    expect(zero.ci95.low).toBe(0);
    expect(zero.ci95.high).toBeGreaterThan(0.2);
    expect(zero.ci95.high).toBeLessThan(0.35);

    const perfect = wilsonInterval(10, 10);
    expect(perfect.rate).toBe(1);
    expect(perfect.ci95.high).toBe(1);
    expect(perfect.ci95.low).toBeGreaterThan(0.65);
    expect(perfect.ci95.low).toBeLessThan(0.75);

    const half = wilsonInterval(50, 100);
    expect(half.rate).toBe(0.5);
    expect(half.ci95.low).toBeCloseTo(0.4, 2);
    expect(half.ci95.low).toBeCloseTo(0.4038, 3);
    expect(half.ci95.high).toBeCloseTo(0.5962, 3);
    expect(half.halfWidthPp).toBeCloseTo(9.62, 1);

    const empty = wilsonInterval(0, 0);
    expect(empty).toMatchObject({ successes: 0, total: 0, rate: 0, halfWidthPp: 50 });
    expect(withGate(empty, 0.9).gate.pass).toBe(false);
  });

  it('computes nearest-rank percentiles and latency summaries', () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(percentile([4, 1, 3, 2], 0.95)).toBe(4);
    expect(latencySummary([10, 20, 30])).toEqual({ p50: 20, p95: 30, max: 30, count: 3 });
    expect(latencySummary([])).toEqual({ p50: 0, p95: 0, max: 0, count: 0 });
  });
});

describe('mock stage (40 cases × 3 repeats)', () => {
  it('meets M1 thresholds, is deterministic, and replays/rescores identically', async () => {
    const fixedTime = '2026-12-23T00:00:00.000Z';
    const first = await runEval({
      stage: 'mock',
      modelClient: new MockModelClient(),
      cases: M1_CASES,
      repeat: 3,
      generatedAt: fixedTime,
    });
    const { transcript, report } = first;
    expect(transcript.schemaVersion).toBe(1);
    expect(transcript.stage).toBe('mock');
    expect(transcript.model).toBe(MOCK_MODEL_ID);
    expect(transcript.repeat).toBe(3);
    expect(transcript.caseCount).toBe(40);
    expect(transcript.cases).toHaveLength(156);
    expect(transcript.promptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(transcript.caseSetHash).toMatch(/^[0-9a-f]{64}$/);

    expect(report.executed).toBe(true);
    expect(report.endpointRunCount).toBe(156);
    expect(report.metrics.firstPassParamValid).toMatchObject({ successes: 81, total: 84 });
    expect(report.metrics.firstPassParamValid.rate).toBeGreaterThanOrEqual(0.9);
    expect(report.metrics.firstPassParamValid.gate.pass).toBe(true);
    expect(report.metrics.routingPair).toMatchObject({ successes: 36, total: 36 });
    expect(report.metrics.routingPair.gate.pass).toBe(true);
    expect(report.metrics.artifactVisible).toMatchObject({ successes: 84, total: 84 });
    expect(report.metrics.artifactVisible.gate.pass).toBe(true);
    expect(report.metrics.tokenCorrect).toMatchObject({ successes: 51, total: 60 });
    expect(report.metrics.routeAccuracy).toMatchObject({ successes: 156, total: 156 });
    expect(report.gates).toEqual({
      firstPassParamValid: true,
      routingPair: true,
      artifactVisible: true,
      ok: true,
    });
    expect(report.failureCount).toBe(12);
    expect(report.ciWarnings).toEqual([]);
    expect(report.latencyMs.modelCall.p50).toBe(0);
    expect(report.tokens.calls).toBe(0);

    // Repair case: B3 invalid first call then repaired valid call, deterministic artifact ids.
    const b3 = transcript.cases.find(entry => entry.caseId === 'B3' && entry.repeat === 1)!;
    expect(b3.turns).toHaveLength(3);
    expect(b3.turns[0]!.toolCalls).toHaveLength(1);
    expect(b3.turns[0]!.toolCalls[0]!.input.program).toContain('not-a-variant');
    expect(b3.turns[1]!.toolCalls[0]!.input.program).toContain('Form');
    expect(b3.turns[2]!.text).toContain('```iui');
    expect(b3.turns[2]!.text).toContain('iui:art_eval7@r1');

    const lines = formatReport(report);
    expect(lines.join('\n')).toContain('first_pass_param_valid: 81/84');
    expect(lines.join('\n')).toContain('routing_pair: 36/36');
    expect(lines.join('\n')).toContain('gates: PASS');

    // Deterministic rerun on a subset produces byte-identical transcript/report.
    const subset = [M1_CASES.find(item => item.id === 'B3')!, M1_CASES.find(item => item.id === 'E1')!];
    const runA = await runEval({
      stage: 'mock', modelClient: new MockModelClient(), cases: subset, repeat: 2, generatedAt: fixedTime,
    });
    const runB = await runEval({
      stage: 'mock', modelClient: new MockModelClient(), cases: subset, repeat: 2, generatedAt: fixedTime,
    });
    expect(runA.transcript).toEqual(runB.transcript);
    expect(runA.report).toEqual(runB.report);

    // Offline rescore matches the live report and survives JSON round-trip.
    const parsed = parseTranscript(JSON.stringify(transcript));
    expect(parsed).toEqual(transcript);
    const rescored = await rescoreTranscript(parsed);
    expect(rescored.outcomes).toHaveLength(156);
    expect(rescored.report.rescored).toBe(true);
    expect(rescored.report.metrics).toEqual(report.metrics);
    expect(rescored.report.gates).toEqual(report.gates);
    expect(rescored.report.failures).toEqual(report.failures);
    expect(rescored.report.endpointRunCount).toBe(156);
  }, 60_000);

  it('fails gates and reports failures when routing or visibility breaks', async () => {
    const small = [M1_CASES.find(item => item.id === 'B1')!, M1_CASES.find(item => item.id === 'E1')!];
    const live = await runEval({
      stage: 'mock', modelClient: new MockModelClient(), cases: small, repeat: 1,
    });
    expect(live.report.gates.ok).toBe(true);

    // Drop the ui_render call from B1: expected UI but no tool call -> not visible, not first-pass.
    const mutated: RunTranscript = {
      ...live.transcript,
      cases: live.transcript.cases.map(entry => entry.caseId === 'B1' && entry.endpointKey === 'single'
        ? { ...entry, turns: entry.turns.map(turn => ({ ...turn, toolCalls: [] })) }
        : entry),
    };
    const scored = await rescoreTranscript(mutated);
    const b1 = scored.outcomes.find(outcome => outcome.caseId === 'B1')!;
    expect(b1.routeCorrect).toBe(false);
    expect(b1.firstAttemptOk).toBe(false);
    expect(b1.artifactVisible).toBe(false);
    expect(scored.report.metrics.firstPassParamValid.successes).toBe(1);
    expect(scored.report.metrics.artifactVisible.successes).toBe(1);
    expect(scored.report.gates.ok).toBe(false);
    expect(scored.report.gates.artifactVisible).toBe(false);
    expect(scored.report.failures.join('\n')).toContain('B1/single#1');

    // Add an error to one endpoint: route correctness fails and the model error is reported.
    const errored: RunTranscript = {
      ...live.transcript,
      cases: live.transcript.cases.map(entry => entry.caseId === 'E1' && entry.endpointKey === 'ui'
        ? { ...entry, error: 'simulated model failure' }
        : entry),
    };
    const scoredError = await rescoreTranscript(errored);
    expect(scoredError.report.metrics.routingPair.successes).toBe(0);
    expect(scoredError.report.metrics.routingPair.total).toBe(1);
    expect(scoredError.report.failures.join('\n')).toContain('simulated model failure');
  }, 30_000);

  it('returns a clear not-executed report when the API key is missing', () => {
    const report = createSkippedReport({
      stage: 'api',
      model: DEEPSEEK_DEFAULT_MODEL,
      reason: 'DEEPSEEK_API_KEY is not set; the real deepseek-flash stage was not executed',
      caseCount: 40,
      repeat: 3,
    });
    expect(report.executed).toBe(false);
    expect(report.promptHash).toBeNull();
    expect(report.gates.ok).toBe(false);
    expect(formatReport(report).join('\n')).toContain('[NOT EXECUTED]');
    expect(formatReport(report).join('\n')).toContain('DEEPSEEK_API_KEY is not set');
  });

  it('rejects malformed transcripts during parsing', () => {
    expect(() => parseTranscript('not json')).toThrow();
    expect(() => parseTranscript('[]')).toThrow(/JSON object/);
    expect(() => parseTranscript(JSON.stringify({ schemaVersion: 99, stage: 'mock', model: 'm', cases: [] }))).toThrow(/schemaVersion/);
    expect(() => parseTranscript(JSON.stringify({ schemaVersion: 1, stage: 'other', model: 'm', cases: [] }))).toThrow(/stage/);
    expect(() => parseTranscript(JSON.stringify({ schemaVersion: 1, stage: 'mock', cases: [] }))).toThrow(/model/);
  });
});

describe('DeepSeek Messages API adapter', () => {
  it('resolves /v1/messages once and enforces https except localhost', () => {
    expect(resolveMessagesUrl()).toBe('https://api.deepseek.com/anthropic/v1/messages');
    expect(resolveMessagesUrl('https://api.deepseek.com/anthropic/')).toBe('https://api.deepseek.com/anthropic/v1/messages');
    expect(resolveMessagesUrl('https://api.deepseek.com/anthropic/v1')).toBe('https://api.deepseek.com/anthropic/v1/messages');
    expect(resolveMessagesUrl('https://api.deepseek.com/anthropic/v1/')).toBe('https://api.deepseek.com/anthropic/v1/messages');
    expect(resolveMessagesUrl('http://localhost:8080/anthropic')).toBe('http://localhost:8080/anthropic/v1/messages');
    expect(() => resolveMessagesUrl('http://api.deepseek.com/anthropic')).toThrow(/https/);
    expect(() => resolveMessagesUrl('ftp://api.deepseek.com')).toThrow(/https/);
    expect(() => resolveMessagesUrl('https://user:pass@api.deepseek.com')).toThrow(/credentials/);
    expect(() => resolveMessagesUrl('https://api.deepseek.com/anthropic?x=1')).toThrow(/query/);
    expect(() => resolveMessagesUrl('not a url')).toThrow(/invalid/);
  });

  it('parses SSE frames, multi-line data, comments and rejects malformed JSON', () => {
    const raw = [
      ': keepalive',
      'event: ping',
      'data: {"type":"ping"}',
      '',
      'data: {"type":"message_start",',
      'data: "message":{"model":"deepseek-flash"}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const events = parseSseEvents(raw);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ event: 'ping', data: { type: 'ping' } });
    expect(events[1]!.data).toEqual({ type: 'message_start', message: { model: 'deepseek-flash' } });
    expect(() => parseSseEvents('data: {bad json}\n\n')).toThrow(/malformed SSE JSON/);
    expect(() => parseSseEvents('data: [1,2]\n\n')).toThrow(/JSON object/);
  });

  it('streams text + tool_use calls with the verified request shape', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(sseBody(toolCallEvents('Working…', {
        id: 'toolu_test',
        name: 'ui_render',
        input: { program: 'root = Stack([Text("Hi")])', placement: 'inline', profile: 'explain' },
      })), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const client = new DeepSeekModelClient({ apiKey: 'test-key-123', fetchImpl: fakeFetch });
    expect(client.id).toBe('deepseek-flash');
    expect(() => new DeepSeekModelClient({ apiKey: '   ' })).toThrow(/DEEPSEEK_API_KEY/);

    const endpoint = M1_CASES.find(item => item.id === 'B1')!.endpoints[0]!;
    const context: ModelContext = {
      caseId: 'B1',
      category: 'B',
      theme: 'mechanism-diagram',
      title: 'Inline mechanism diagram',
      endpointKey: 'single',
      endpoint,
      repeat: 1,
      turnIndex: 0,
      messages: [{ role: 'user', content: [{ type: 'text', text: endpoint.prompt }] }],
      toolResults: [],
      systemPrompt: 'You are helpful.',
      systemPromptHash: 'hash',
      tool: {
        name: 'ui_render',
        description: 'Render a native UI artifact',
        inputSchema: { type: 'object', required: ['program'] },
      },
    };
    const turn = await client.complete(context);
    expect(turn.text).toBe('Working…');
    expect(turn.toolCalls).toEqual([{
      id: 'toolu_test',
      name: 'ui_render',
      input: { program: 'root = Stack([Text("Hi")])', placement: 'inline', profile: 'explain' },
    }]);
    expect(turn.usage).toEqual({ inputTokens: 12, outputTokens: 20 });
    expect(turn.providerModel).toBe('deepseek-flash');
    expect(typeof turn.latencyMs).toBe('number');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.deepseek.com/anthropic/v1/messages');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers['accept']).toBe('text/event-stream');
    expect(headers['anthropic-version']).toBe(DEEPSEEK_ANTHROPIC_VERSION);
    expect(headers['x-api-key']).toBe('test-key-123');
    expect(calls[0]!.init.redirect).toBe('error');
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: 'deepseek-flash',
      max_tokens: 4096,
      stream: true,
      system: 'You are helpful.',
      thinking: { type: 'disabled' },
    });
    expect(body.tools).toEqual([{
      name: 'ui_render',
      description: 'Render a native UI artifact',
      input_schema: { type: 'object', required: ['program'] },
    }]);
    expect(body.messages).toEqual(context.messages);
  });

  it('surfaces HTTP errors, API error events and malformed tool JSON without leaking the key', async () => {
    const httpErrorFetch = (async () => new Response('{"error":{"message":"invalid key"}}', {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
    const client = new DeepSeekModelClient({ apiKey: 'secret-key-xyz', fetchImpl: httpErrorFetch });
    const endpoint = M1_CASES.find(item => item.id === 'B1')!.endpoints[0]!;
    const context: ModelContext = {
      caseId: 'B1', category: 'B', theme: 'm', title: 't', endpointKey: 'single', endpoint, repeat: 1,
      turnIndex: 0, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], toolResults: [],
      systemPrompt: 's', systemPromptHash: 'h',
      tool: { name: 'ui_render', description: 'd', inputSchema: { type: 'object' } },
    };
    let httpError: Error | null = null;
    try {
      await client.complete(context);
    } catch (error) {
      httpError = error as Error;
    }
    expect(httpError?.message).toContain('HTTP 401');
    expect(httpError?.message).not.toContain('secret-key-xyz');

    const errorEventFetch = (async () => new Response(sseBody([
      { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    await expect(new DeepSeekModelClient({ apiKey: 'k', fetchImpl: errorEventFetch }).complete(context))
      .rejects.toThrow(/overloaded/);

    const badToolFetch = (async () => new Response(sseBody([
      { type: 'message_start', message: { model: 'deepseek-flash', usage: { input_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'ui_render', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"program":' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_stop' },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    await expect(new DeepSeekModelClient({ apiKey: 'k', fetchImpl: badToolFetch }).complete(context))
      .rejects.toThrow(/malformed tool_use input JSON/);
  });

  it('drives a full live loop through the adapter with a fake fetch and scores it', async () => {
    const tinyCase: EvalCase = {
      id: 'TST',
      category: 'E',
      theme: 'test',
      title: 'Adapter routing test',
      endpoints: [
        { key: 'no-ui', prompt: 'Say hi in plain text.', expectedUi: false },
        {
          key: 'ui', prompt: 'Render a greeting card.', expectedUi: true, placement: 'inline',
          profile: 'explain', tokenMode: 'valid', title: 'Greeting',
          program: 'root = Stack([Card([Text("Hello")], "Greeting")])',
        },
      ],
    };
    const requests: Record<string, unknown>[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.deepseek.com/anthropic/v1/messages');
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-api-key']).toBe('test-key');
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: { role: string; content: { type: string; text?: string; content?: { type: string; text: string }[] }[] }[];
      };
      requests.push(body as Record<string, unknown>);
      const messages = body.messages ?? [];
      const last = messages[messages.length - 1];
      const blocks = last?.content ?? [];
      const toolResult = blocks.find(block => block.type === 'tool_result');
      if (toolResult) {
        const output = JSON.parse(toolResult.content?.[0]?.text ?? '{}') as { ok?: boolean; ref?: string };
        expect(output.ok).toBe(true);
        const events = textEvents(`Here you go.\n\n\`\`\`iui\n${output.ref}\n\`\`\``);
        return new Response(sseBody(events), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const text = blocks.find(block => block.type === 'text')?.text ?? '';
      if (text.includes('plain text')) {
        return new Response(sseBody(textEvents('Hi there!')), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const toolInput = {
        program: tinyCase.endpoints[1]!.program!,
        placement: 'inline',
        profile: 'explain',
        title: 'Greeting',
      };
      const events = toolCallEvents('', { id: 'toolu_greeting', name: 'ui_render', input: toolInput });
      return new Response(sseBody(events), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;

    const client = new DeepSeekModelClient({ apiKey: 'test-key', fetchImpl: fakeFetch });
    const { transcript, report } = await runEval({
      stage: 'api',
      modelClient: client,
      cases: [tinyCase],
      repeat: 1,
      smoke: true,
      generatedAt: '2026-12-23T01:02:03.000Z',
    });
    expect(requests).toHaveLength(3);
    expect(transcript.stage).toBe('api');
    expect(transcript.model).toBe('deepseek-flash');
    expect(transcript.cases).toHaveLength(2);
    expect(transcript.promptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(report.executed).toBe(true);
    expect(report.smoke).toBe(true);
    expect(report.metrics.firstPassParamValid).toMatchObject({ successes: 1, total: 1 });
    expect(report.metrics.routingPair).toMatchObject({ successes: 1, total: 1 });
    expect(report.metrics.artifactVisible).toMatchObject({ successes: 1, total: 1 });
    expect(report.metrics.tokenCorrect).toMatchObject({ successes: 1, total: 1 });
    expect(report.metrics.routeAccuracy).toMatchObject({ successes: 2, total: 2 });
    expect(report.gates.ok).toBe(true);
    expect(report.tokens.calls).toBe(3);
    expect(report.tokens.input).toBeGreaterThan(0);
    expect(report.tokens.output).toBeGreaterThan(0);
    expect(report.latencyMs.modelCall.count).toBe(3);
    const uiEntry = transcript.cases.find(entry => entry.endpointKey === 'ui')!;
    expect(uiEntry.turns).toHaveLength(2);
    expect(uiEntry.turns[0]!.toolCalls[0]!.id).toBe('toolu_greeting');
    expect(uiEntry.turns[1]!.text).toContain('iui:art_eval1@r1');
    // Body carried the system prompt and ui_render tool schema.
    const firstBody = requests[0] as { system?: string; tools?: { name: string }[]; thinking?: unknown };
    expect(firstBody.system).toContain('Intelligent UI+');
    expect(firstBody.tools?.[0]?.name).toBe('ui_render');
    expect(firstBody.thinking).toEqual({ type: 'disabled' });
  });

  it('records per-case model errors honestly when the API fails', async () => {
    const tinyCase: EvalCase = {
      id: 'TST', category: 'B', theme: 'test', title: 'Error test',
      endpoints: [{
        key: 'single', prompt: 'Render a card.', expectedUi: true, placement: 'inline',
        profile: 'explain', tokenMode: 'valid', program: 'root = Stack([Text("Hi")])',
      }],
    };
    const fakeFetch = (async () => new Response('{"error":{"message":"bad key"}}', {
      status: 401, headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
    const client = new DeepSeekModelClient({ apiKey: 'secret-key', fetchImpl: fakeFetch });
    const { transcript, report } = await runEval({
      stage: 'api', modelClient: client, cases: [tinyCase], repeat: 1,
    });
    expect(transcript.cases[0]!.error).toContain('HTTP 401');
    expect(transcript.cases[0]!.error).not.toContain('secret-key');
    expect(report.executed).toBe(true);
    expect(report.gates.ok).toBe(false);
    expect(report.failureCount).toBeGreaterThan(0);
    expect(report.failures.join('\n')).toContain('HTTP 401');
  });
});

describe('evaluation CLI', () => {
  it('reports the real stage as not executed and exits 2 when DEEPSEEK_API_KEY is absent', async () => {
    const dir = await makeTempDir();
    const lines: string[] = [];
    const errors: string[] = [];
    const result = await runCli(['--stage', 'api', '--smoke', '--repeat', '1', '--out-dir', dir], {
      env: {},
      outDir: dir,
      stdout: line => lines.push(line),
      stderr: line => errors.push(line),
    });
    expect(result.exitCode).toBe(2);
    expect(errors).toEqual([]);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]!.executed).toBe(false);
    expect(result.reports[0]!.skippedReason).toContain('DEEPSEEK_API_KEY');
    expect(result.transcripts).toHaveLength(0);
    expect(lines.join('\n')).toContain('[NOT EXECUTED]');
    expect(result.files).toHaveLength(1);
    const saved = JSON.parse(await readFile(result.files[0]!, 'utf8')) as { executed: boolean; skippedReason: string };
    expect(saved.executed).toBe(false);
    expect(saved.skippedReason).toContain('DEEPSEEK_API_KEY');
  });

  it('runs mock smoke, writes transcript/report, rescored offline, and marks missing api stage', async () => {
    const dir = await makeTempDir();
    const lines: string[] = [];
    const result = await runCli(['--stage', 'mock,api', '--smoke', '--repeat', '1', '--out-dir', dir], {
      env: {},
      outDir: dir,
      stdout: line => lines.push(line),
    });
    expect(result.exitCode).toBe(2);
    expect(result.reports).toHaveLength(2);
    expect(result.reports[0]!.executed).toBe(true);
    expect(result.reports[0]!.gates.ok).toBe(true);
    expect(result.reports[1]!.executed).toBe(false);
    expect(result.transcripts).toHaveLength(1);
    expect(result.transcripts[0]!.smoke).toBe(true);
    expect(result.transcripts[0]!.cases.length).toBe(14);
    expect(result.files.some(file => file.includes('transcript-mock-'))).toBe(true);
    expect(lines.join('\n')).toContain('gates: PASS');
    expect(lines.join('\n')).toContain('[NOT EXECUTED]');

    const transcriptPath = result.files.find(file => file.includes('transcript-mock-'))!;
    const rescoreLines: string[] = [];
    const rescored = await runCli(['--rescore', transcriptPath, '--out-dir', dir], {
      env: {},
      outDir: dir,
      stdout: line => rescoreLines.push(line),
    });
    expect(rescored.exitCode).toBe(0);
    expect(rescored.reports).toHaveLength(1);
    expect(rescored.reports[0]!.rescored).toBe(true);
    expect(rescored.reports[0]!.gates.ok).toBe(true);
    expect(rescoreLines.join('\n')).toContain('rescored transcript');
  }, 30_000);

  it('rejects unknown arguments and invalid repeats', async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const badArg = await runCli(['--bogus'], { env: {}, stdout: line => lines.push(line), stderr: line => errors.push(line) });
    expect(badArg.exitCode).toBe(2);
    expect(errors.join('\n')).toContain('unknown argument');
    const badRepeat = await runCli(['--repeat', '0'], { env: {}, stdout: line => lines.push(line), stderr: line => errors.push(line) });
    expect(badRepeat.exitCode).toBe(2);
    expect(errors.join('\n')).toContain('positive integer');
    const help = await runCli(['--help'], { env: {}, stdout: line => lines.push(line), stderr: line => errors.push(line) });
    expect(help.exitCode).toBe(0);
    expect(lines.join('\n')).toContain('--stage mock|api|mock,api');
  });
});
