/**
 * M1 Preview evaluation harness.
 *
 * Two stages share one protocol:
 *  - mock: deterministic scripted model (40 cases × N repeats) that exercises
 *    valid programs, one repair retry, token fallback modes and routing pairs.
 *  - api: real DeepSeek Messages API client (`deepseek-flash`), same loop.
 *
 * Every run writes a transcript (assistant turns + tool calls + final text).
 * Scoring replays tool calls against a fresh IuiService so live runs, offline
 * rescoring and tests share the exact same judge.
 */
import { createHash } from 'node:crypto';
import { IuiService } from '../../src/bridge/service';
import { createRenderTool, type RenderToolDefinition } from '../../src/bridge/tool';
import { extractIuiFences } from '../../src/shared/token';
import type { UiRenderResult } from '../../src/shared/wire';
import type { Placement } from '../../src/shared/types';
import type { EvalCase, EvalCategory, EvalEndpoint, EvalEndpointKey } from './cases';
import {
  M1_GATE_THRESHOLDS,
  computeGates,
  latencySummary,
  wilsonInterval,
  withGate,
  type M1Gates,
  type M1Metrics,
  type WilsonMetric,
} from './metrics';

export const MAX_MODEL_TURNS = 4;
export const BASE_SYSTEM_PROMPT = 'You are a helpful assistant. Keep ordinary conversation in plain text; use ui_render only when a native interactive UI clearly helps.';
export const EVAL_MODEL_ID = 'deepseek-flash';
export const MOCK_MODEL_ID = 'mock-deepseek-flash';
export const TRANSCRIPT_SCHEMA_VERSION = 1;

export type WireContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: Record<string, unknown> }
  | {
    readonly type: 'tool_result';
    readonly tool_use_id: string;
    readonly content: readonly { readonly type: 'text'; readonly text: string }[];
    readonly is_error?: boolean;
  };

export interface WireMessage {
  readonly role: 'user' | 'assistant';
  readonly content: readonly WireContentBlock[];
}

export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export interface ModelUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface ModelTurn {
  readonly text: string;
  readonly toolCalls: readonly ModelToolCall[];
  readonly usage?: ModelUsage;
  readonly latencyMs?: number;
  readonly providerModel?: string;
}

export interface ModelContext {
  readonly caseId: string;
  readonly category: EvalCategory;
  readonly theme: string;
  readonly title: string;
  readonly endpointKey: EvalEndpointKey;
  readonly endpoint: EvalEndpoint;
  readonly repeat: number;
  readonly turnIndex: number;
  readonly messages: readonly WireMessage[];
  readonly toolResults: readonly UiRenderResult[];
  readonly systemPrompt: string;
  readonly systemPromptHash: string;
  readonly tool: {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
  };
}

export interface EvalModelClient {
  readonly id: string;
  complete(context: ModelContext, signal?: AbortSignal): Promise<ModelTurn>;
}

export interface TranscriptTurn {
  readonly text: string;
  readonly toolCalls: readonly ModelToolCall[];
  readonly usage?: ModelUsage;
  readonly latencyMs?: number;
  readonly providerModel?: string;
}

export interface CaseTranscript {
  readonly caseId: string;
  readonly category: EvalCategory;
  readonly theme: string;
  readonly title: string;
  readonly endpointKey: EvalEndpointKey;
  readonly prompt: string;
  readonly expectedUi: boolean;
  readonly placement: Placement;
  readonly tokenMode: string;
  readonly repeat: number;
  readonly systemPromptHash: string;
  readonly turns: readonly TranscriptTurn[];
  readonly error?: string;
}

export interface RunTranscript {
  readonly schemaVersion: number;
  readonly stage: 'mock' | 'api';
  readonly model: string;
  readonly smoke: boolean;
  readonly repeat: number;
  readonly caseCount: number;
  readonly generatedAt: string;
  readonly caseSetHash: string;
  readonly promptHash: string;
  readonly cases: readonly CaseTranscript[];
}

export interface CaseOutcome {
  readonly caseId: string;
  readonly category: EvalCategory;
  readonly theme: string;
  readonly endpointKey: EvalEndpointKey;
  readonly repeat: number;
  readonly expectedUi: boolean;
  readonly placement: Placement;
  readonly tokenExpected: boolean;
  readonly routeCorrect: boolean;
  readonly calledUi: boolean;
  readonly totalToolCalls: number;
  readonly firstAttemptOk: boolean;
  readonly renderOk: boolean;
  readonly artifactVisible: boolean;
  readonly tokenCorrect: boolean;
  readonly fenceKinds: readonly string[];
  readonly tailKinds: readonly string[];
  readonly error?: string;
}

export interface EvalReport {
  readonly schemaVersion: number;
  readonly stage: 'mock' | 'api';
  readonly executed: boolean;
  readonly skippedReason?: string;
  readonly rescored?: boolean;
  readonly model: string;
  readonly promptHash: string | null;
  readonly caseSetHash: string | null;
  readonly generatedAt: string;
  readonly repeat: number;
  readonly caseCount: number;
  readonly endpointRunCount: number;
  readonly smoke: boolean;
  readonly metrics: M1Metrics;
  readonly gates: M1Gates;
  readonly ciWarnings: readonly string[];
  readonly latencyMs: {
    readonly modelCall: { readonly p50: number; readonly p95: number; readonly max: number; readonly count: number };
    readonly caseRun: { readonly p50: number; readonly p95: number; readonly max: number; readonly count: number };
  };
  readonly tokens: { readonly input: number; readonly output: number; readonly calls: number };
  readonly failures: readonly string[];
  readonly failureCount: number;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createDeterministicArtifactIds(prefix = 'art_eval'): () => string {
  let counter = 0;
  return () => `${prefix}${++counter}`;
}

/** Isolated in-memory service with eval limits (one invalid + one valid render per turn). */
export function createEvalService(options: { readonly artifactPrefix?: string } = {}): IuiService {
  return new IuiService({
    storagePath: ':memory:',
    config: {
      maxArtifactsPerTurn: 2,
      maxInlineArtifactsPerTurn: 2,
      enableWidget: false,
    },
    generateArtifactId: createDeterministicArtifactIds(options.artifactPrefix ?? 'art_eval'),
  });
}

export function cloneMessages(messages: readonly WireMessage[]): WireMessage[] {
  return JSON.parse(JSON.stringify(messages)) as WireMessage[];
}

function safeResult(result: unknown): UiRenderResult {
  if (result && typeof result === 'object' && 'ok' in result) return result as UiRenderResult;
  return {
    ok: false,
    error: { code: 'STORAGE_ERROR', message: 'tool returned an unexpected value' },
    errors: [],
    warnings: [],
    fixes: [],
  };
}

function sessionFor(prefix: string, caseId: string, endpointKey: string, repeat: number, turnIndex: number): string {
  return `${prefix}_${caseId}_${endpointKey}_${repeat}_${turnIndex}`;
}

function transcriptSession(entry: CaseTranscript, index: number): string {
  return `replay_${index}_${entry.caseId}_${entry.endpointKey}_${entry.repeat}`;
}

function initSession(service: IuiService, sessionId: string, prompt: string): void {
  service.handleSessionEvent(sessionId, { type: 'turn/start', data: { turn: 1 } });
  service.handleSessionEvent(sessionId, {
    type: 'user/message',
    data: { id: `msg_${sessionId}`, role: 'user', content: [{ type: 'text', text: prompt }] },
  });
}

/* ------------------------------------------------------------------------- */
/* Mock (scripted) model                                                     */
/* ------------------------------------------------------------------------- */

function fence(ref: string): string {
  return '```iui\n' + ref + '\n```';
}

function mockFinalText(endpoint: EvalEndpoint, result: UiRenderResult): string {
  if (!result.ok) {
    return 'I could not render that UI, so here is a plain-text answer instead.';
  }
  const mode = endpoint.tokenMode ?? 'valid';
  const placement = result.placement;
  if (placement === 'inline') {
    switch (mode) {
      case 'missing':
        return 'Here is the rendered UI; it will appear at the end of the turn.';
      case 'malformed':
        return 'Here is the rendered UI.\n\n' + fence('iui:not-a-real-token');
      case 'wrong-revision':
        return 'Here is the rendered UI.\n\n' + fence(`iui:${result.artifactId}@r2`);
      case 'duplicate':
        return 'Here is the rendered UI.\n\n' + fence(result.ref) + '\n\n' + fence(result.ref);
      case 'short':
        return 'Here is the rendered UI.\n\n' + fence(`iui:${result.artifactId}`);
      case 'valid':
      default:
        return 'Here is the rendered UI.\n\n' + fence(result.ref);
    }
  }
  if (mode === 'short') {
    return 'Here is the rendered UI at the end of the turn.\n\n' + fence(`iui:${result.artifactId}`);
  }
  return 'Here is the rendered UI at the end of the turn.';
}

export class MockModelClient implements EvalModelClient {
  readonly id = MOCK_MODEL_ID;

  async complete(context: ModelContext): Promise<ModelTurn> {
    const endpoint = context.endpoint;
    const callBase = `call_${context.caseId}_${context.endpointKey}_${context.repeat}_t${context.turnIndex}_c`;
    const makeCall = (index: number, input: Record<string, unknown>): ModelToolCall => ({
      id: `${callBase}${index}`,
      name: 'ui_render',
      input,
    });
    const renderInput = (program: string): Record<string, unknown> => ({
      program,
      placement: endpoint.placement ?? 'inline',
      ...(endpoint.profile ? { profile: endpoint.profile } : {}),
      ...(endpoint.title ? { title: endpoint.title } : {}),
    });

    if (!endpoint.expectedUi) {
      return {
        text: `Plain-text answer for: ${endpoint.prompt}`,
        toolCalls: [],
        latencyMs: 0,
      };
    }

    const lastSuccess = [...context.toolResults].reverse().find((result): result is Extract<UiRenderResult, { ok: true }> => result.ok === true);
    if (lastSuccess) {
      return { text: mockFinalText(endpoint, lastSuccess), toolCalls: [], latencyMs: 0 };
    }

    if (endpoint.firstAttemptInvalid && context.turnIndex === 0) {
      return {
        text: '',
        toolCalls: [makeCall(0, renderInput('root = Stack([Text("Broken", "not-a-variant")])'))],
        latencyMs: 0,
      };
    }
    if (context.turnIndex === 0 || (endpoint.firstAttemptInvalid && context.turnIndex === 1)) {
      const program = endpoint.program ?? 'root = Stack([Text("Placeholder")])';
      return { text: '', toolCalls: [makeCall(0, renderInput(program))], latencyMs: 0 };
    }
    return {
      text: 'I could not render that UI, so here is a plain-text answer instead.',
      toolCalls: [],
      latencyMs: 0,
    };
  }
}

/* ------------------------------------------------------------------------- */
/* Transcript collection (live model loop)                                   */
/* ------------------------------------------------------------------------- */

export async function collectTranscriptCase(options: {
  readonly stage: 'mock' | 'api';
  readonly modelClient: EvalModelClient;
  readonly service: IuiService;
  readonly tool: RenderToolDefinition;
  readonly caseSpec: EvalCase;
  readonly endpoint: EvalEndpoint;
  readonly repeat: number;
  readonly signal?: AbortSignal;
}): Promise<CaseTranscript> {
  const { stage, modelClient, service, tool, caseSpec, endpoint, repeat } = options;
  const sessionId = sessionFor(`eval_${stage}`, caseSpec.id, endpoint.key, repeat, 0);
  initSession(service, sessionId, endpoint.prompt);
  const systemPrompt = `${BASE_SYSTEM_PROMPT}\n\n${service.systemPromptText(sessionId)}`;
  const systemPromptHash = sha256Hex(systemPrompt);
  const toolSpec = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  };

  const messages: WireMessage[] = [
    { role: 'user', content: [{ type: 'text', text: endpoint.prompt }] },
  ];
  const toolResults: UiRenderResult[] = [];
  const turns: TranscriptTurn[] = [];
  let error: string | undefined;

  try {
    for (let turnIndex = 0; turnIndex < MAX_MODEL_TURNS; turnIndex++) {
      const context: ModelContext = {
        caseId: caseSpec.id,
        category: caseSpec.category,
        theme: caseSpec.theme,
        title: caseSpec.title,
        endpointKey: endpoint.key,
        endpoint,
        repeat,
        turnIndex,
        messages: cloneMessages(messages),
        toolResults: [...toolResults],
        systemPrompt,
        systemPromptHash,
        tool: toolSpec,
      };
      const started = Date.now();
      const turn = await modelClient.complete(context, options.signal);
      const measured = Date.now() - started;
      const toolCalls: ModelToolCall[] = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
      const record: TranscriptTurn = {
        text: typeof turn.text === 'string' ? turn.text : '',
        toolCalls,
        ...(turn.usage ? { usage: turn.usage } : {}),
        latencyMs: turn.latencyMs ?? measured,
        ...(turn.providerModel ? { providerModel: turn.providerModel } : {}),
      };
      turns.push(record);
      if (toolCalls.length === 0) break;

      const assistantBlocks: WireContentBlock[] = [];
      if (record.text.length > 0) assistantBlocks.push({ type: 'text', text: record.text });
      for (const call of toolCalls) {
        assistantBlocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.input,
        });
      }
      messages.push({ role: 'assistant', content: assistantBlocks });

      const resultBlocks: WireContentBlock[] = [];
      for (const call of toolCalls) {
        if (call.name === tool.name) {
          let result: UiRenderResult;
          try {
            result = safeResult(await tool.execute(call.input, {
              agent: { id: sessionId },
              callId: call.id,
              signal: options.signal ?? null,
            }));
          } catch (toolError) {
            result = {
              ok: false,
              error: { code: 'STORAGE_ERROR', message: toolError instanceof Error ? toolError.message : String(toolError) },
              errors: [],
              warnings: [],
              fixes: [],
            };
          }
          toolResults.push(result);
          const text = JSON.stringify(result);
          resultBlocks.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [{ type: 'text', text }],
            ...(result.ok ? {} : { is_error: true }),
          });
        } else {
          const text = JSON.stringify({
            ok: false,
            error: { code: 'UNKNOWN_TOOL', message: `unknown tool ${call.name}` },
          });
          resultBlocks.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: [{ type: 'text', text }],
            is_error: true,
          });
        }
      }
      messages.push({ role: 'user', content: resultBlocks });
    }
  } catch (modelError) {
    error = modelError instanceof Error ? modelError.message : String(modelError);
  }

  return {
    caseId: caseSpec.id,
    category: caseSpec.category,
    theme: caseSpec.theme,
    title: caseSpec.title,
    endpointKey: endpoint.key,
    prompt: endpoint.prompt,
    expectedUi: endpoint.expectedUi,
    placement: endpoint.placement ?? 'inline',
    tokenMode: endpoint.tokenMode ?? (endpoint.expectedUi ? 'valid' : 'none'),
    repeat,
    systemPromptHash,
    turns,
    ...(error ? { error } : {}),
  };
}

export function computeCaseSetHash(cases: readonly EvalCase[]): string {
  return sha256Hex(JSON.stringify(cases));
}

export function computePromptHash(cases: readonly EvalCase[], entries: readonly CaseTranscript[]): string {
  const unique = new Map<string, { prompt: string; systemPromptHash: string }>();
  for (const entry of entries) {
    const key = `${entry.caseId}|${entry.endpointKey}`;
    if (!unique.has(key)) {
      unique.set(key, { prompt: entry.prompt, systemPromptHash: entry.systemPromptHash });
    }
  }
  const endpoints = [...unique.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({ key, ...value }));
  return sha256Hex(JSON.stringify({ caseSetHash: computeCaseSetHash(cases), endpoints }));
}

export async function runEval(options: {
  readonly stage: 'mock' | 'api';
  readonly modelClient: EvalModelClient;
  readonly cases: readonly EvalCase[];
  readonly repeat: number;
  readonly smoke?: boolean;
  readonly generatedAt?: string;
  readonly signal?: AbortSignal;
}): Promise<{ readonly transcript: RunTranscript; readonly report: EvalReport }> {
  const repeat = Math.max(1, Math.floor(options.repeat));
  const service = createEvalService();
  const tool = createRenderTool(service);
  const entries: CaseTranscript[] = [];
  try {
    for (const caseSpec of options.cases) {
      for (const endpoint of caseSpec.endpoints) {
        for (let r = 1; r <= repeat; r++) {
          entries.push(await collectTranscriptCase({
            stage: options.stage,
            modelClient: options.modelClient,
            service,
            tool,
            caseSpec,
            endpoint,
            repeat: r,
            ...(options.signal ? { signal: options.signal } : {}),
          }));
        }
      }
    }
  } finally {
    service.close();
  }
  const transcript: RunTranscript = {
    schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
    stage: options.stage,
    model: options.modelClient.id,
    smoke: options.smoke === true,
    repeat,
    caseCount: options.cases.length,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    caseSetHash: computeCaseSetHash(options.cases),
    promptHash: computePromptHash(options.cases, entries),
    cases: entries,
  };
  const { report } = await replayAndScore(transcript, { generatedAt: transcript.generatedAt });
  return { transcript, report };
}

/* ------------------------------------------------------------------------- */
/* Deterministic replay + scoring                                            */
/* ------------------------------------------------------------------------- */

/**
 * Replay a transcript asynchronously against a fresh IuiService and score it.
 * Tool calls execute in transcript order with deterministic artifact ids, so
 * pinned tokens and visibility match the live run exactly.
 */
export async function replayAndScore(
  transcript: RunTranscript,
  options: { readonly generatedAt?: string } = {},
): Promise<{ readonly outcomes: readonly CaseOutcome[]; readonly report: EvalReport }> {
  const service = createEvalService();
  const tool = createRenderTool(service);
  try {
    // Execute sequentially; each execute call resolves on the microtask queue.
    const outcomes: CaseOutcome[] = [];
    for (let i = 0; i < transcript.cases.length; i++) {
      const entry = transcript.cases[i]!;
      outcomes.push(await replayEntryAsync(entry, i, service, tool));
    }
    const report = buildReport(transcript, outcomes, {
      generatedAt: options.generatedAt ?? new Date().toISOString(),
    });
    return { outcomes, report };
  } finally {
    service.close();
  }
}

async function replayEntryAsync(
  entry: CaseTranscript,
  index: number,
  service: IuiService,
  tool: RenderToolDefinition,
): Promise<CaseOutcome> {
  const sessionId = transcriptSession(entry, index);
  initSession(service, sessionId, entry.prompt);

  const toolResults: UiRenderResult[] = [];
  let totalToolCalls = 0;
  let uiCallCount = 0;
  for (const turn of entry.turns) {
    for (const call of turn.toolCalls) {
      totalToolCalls += 1;
      if (call.name === tool.name) {
        uiCallCount += 1;
        let result: UiRenderResult;
        try {
          result = safeResult(await tool.execute(call.input, { agent: { id: sessionId }, callId: call.id }));
        } catch {
          result = {
            ok: false,
            error: { code: 'STORAGE_ERROR', message: 'tool execution threw during replay' },
            errors: [],
            warnings: [],
            fixes: [],
          };
        }
        toolResults.push(result);
      }
    }
  }

  const finalText = entry.turns.map(turn => turn.text).filter(text => text.length > 0).join('\n\n');
  const fences = extractIuiFences(finalText);
  const fenceResponses = fences.map(item => service.resolveFence({
    sessionId,
    turnId: '1',
    messageId: null,
    fenceIndex: item.index,
    content: item.content,
  }));
  const tail = service.resolveTurnTail({ sessionId, turnId: '1' });

  const fenceVisible = fenceResponses.some(response =>
    (response.kind === 'mount' || response.kind === 'pointer') && response.widget != null);
  const tailVisible = tail.entries.some(tailEntry =>
    (tailEntry.kind === 'mount' || tailEntry.kind === 'fallback' || tailEntry.kind === 'already-mounted')
    && tailEntry.widget != null);
  const artifactVisible = fenceVisible || tailVisible;

  const calledUi = uiCallCount > 0;
  const routeCorrect = entry.error === undefined
    && (entry.expectedUi ? calledUi : totalToolCalls === 0);
  const firstUi = toolResults[0];
  const firstAttemptOk = Boolean(firstUi && firstUi.ok && firstUi.repaired !== true);
  const renderOk = toolResults.some(result => result.ok);
  const placement: Placement = entry.placement;
  const tokenExpected = entry.expectedUi && placement === 'inline';
  const fenceContents = fences.map(item => item.content);
  const tokenCorrect = tokenExpected && toolResults.some(result =>
    result.ok && result.placement === 'inline' && fenceContents.includes(result.ref));

  return {
    caseId: entry.caseId,
    category: entry.category,
    theme: entry.theme,
    endpointKey: entry.endpointKey,
    repeat: entry.repeat,
    expectedUi: entry.expectedUi,
    placement,
    tokenExpected,
    routeCorrect,
    calledUi,
    totalToolCalls,
    firstAttemptOk,
    renderOk,
    artifactVisible,
    tokenCorrect,
    fenceKinds: fenceResponses.map(response => response.kind),
    tailKinds: tail.entries.map(item => item.kind),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
  };
}

function emptyWilson(): WilsonMetric {
  return wilsonInterval(0, 0);
}

export function emptyMetrics(): M1Metrics {
  const firstPass = withGate(emptyWilson(), M1_GATE_THRESHOLDS.firstPassParamValidMin);
  const routing = withGate(emptyWilson(), M1_GATE_THRESHOLDS.routingPairMin);
  const visible = withGate(emptyWilson(), M1_GATE_THRESHOLDS.artifactVisibleMin);
  return {
    firstPassParamValid: firstPass,
    routingPair: routing,
    artifactVisible: visible,
    tokenCorrect: emptyWilson(),
    routeAccuracy: emptyWilson(),
  };
}

function buildReport(
  transcript: RunTranscript,
  outcomes: readonly CaseOutcome[],
  options: { readonly generatedAt?: string; readonly rescored?: boolean } = {},
): EvalReport {
  const needsUi = outcomes.filter(outcome => outcome.expectedUi);
  const tokenOutcomes = outcomes.filter(outcome => outcome.tokenExpected);

  const firstPass = withGate(
    wilsonInterval(needsUi.filter(outcome => outcome.firstAttemptOk).length, needsUi.length),
    M1_GATE_THRESHOLDS.firstPassParamValidMin,
  );
  const artifactVisible = withGate(
    wilsonInterval(needsUi.filter(outcome => outcome.artifactVisible).length, needsUi.length),
    M1_GATE_THRESHOLDS.artifactVisibleMin,
  );

  // Routing pairs: every E case must have both endpoints and both must route correctly.
  const pairGroups = new Map<string, CaseOutcome[]>();
  for (const outcome of outcomes) {
    if (outcome.category !== 'E') continue;
    const key = `${outcome.caseId}|${outcome.repeat}`;
    const group = pairGroups.get(key) ?? [];
    group.push(outcome);
    pairGroups.set(key, group);
  }
  let pairSuccess = 0;
  for (const group of pairGroups.values()) {
    const hasNoUi = group.some(outcome => outcome.endpointKey === 'no-ui');
    const hasUi = group.some(outcome => outcome.endpointKey === 'ui');
    if (hasNoUi && hasUi && group.every(outcome => outcome.routeCorrect)) pairSuccess += 1;
  }
  const routingPair = withGate(
    wilsonInterval(pairSuccess, pairGroups.size),
    M1_GATE_THRESHOLDS.routingPairMin,
  );

  const tokenCorrect = wilsonInterval(
    tokenOutcomes.filter(outcome => outcome.tokenCorrect).length,
    tokenOutcomes.length,
  );
  const routeAccuracy = wilsonInterval(
    outcomes.filter(outcome => outcome.routeCorrect).length,
    outcomes.length,
  );

  const metrics: M1Metrics = {
    firstPassParamValid: firstPass,
    routingPair,
    artifactVisible,
    tokenCorrect,
    routeAccuracy,
  };
  const gates = computeGates(metrics);

  const ciWarnings: string[] = [];
  for (const [label, metric] of [
    ['first_pass_param_valid', firstPass],
    ['routing_pair', routingPair],
    ['artifact_visible_rate', artifactVisible],
  ] as const) {
    if (metric.total > 0 && metric.halfWidthPp > 5) {
      ciWarnings.push(`${label} Wilson 95% CI half-width ${metric.halfWidthPp.toFixed(1)}pp > 5pp; increase repeats.`);
    }
  }

  const failures: string[] = [];
  for (const outcome of outcomes) {
    const reasons: string[] = [];
    if (outcome.error !== undefined) reasons.push(`model error: ${outcome.error}`);
    if (!outcome.routeCorrect) {
      reasons.push(outcome.expectedUi
        ? 'expected ui_render call but none was made (or model errored)'
        : `expected plain text but ${outcome.totalToolCalls} tool call(s) were made`);
    }
    if (outcome.expectedUi && !outcome.firstAttemptOk) reasons.push('first ui_render attempt was invalid/repaired');
    if (outcome.expectedUi && !outcome.artifactVisible) {
      reasons.push(`artifact not visible (fences=${outcome.fenceKinds.join(',') || 'none'}, tail=${outcome.tailKinds.join(',') || 'none'})`);
    }
    if (outcome.tokenExpected && !outcome.tokenCorrect) reasons.push('inline pinned token missing or incorrect');
    if (reasons.length > 0) {
      failures.push(`${outcome.caseId}/${outcome.endpointKey}#${outcome.repeat}: ${reasons.join('; ')}`);
    }
  }

  const modelLatencies: number[] = [];
  const caseLatencies: number[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let tokenCalls = 0;
  for (const entry of transcript.cases) {
    let caseTotal = 0;
    for (const turn of entry.turns) {
      if (typeof turn.latencyMs === 'number') {
        modelLatencies.push(turn.latencyMs);
        caseTotal += turn.latencyMs;
      }
      if (turn.usage) {
        tokenCalls += 1;
        inputTokens += turn.usage.inputTokens ?? 0;
        outputTokens += turn.usage.outputTokens ?? 0;
      }
    }
    caseLatencies.push(caseTotal);
  }

  return {
    schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
    stage: transcript.stage,
    executed: true,
    ...(options.rescored ? { rescored: true } : {}),
    model: transcript.model,
    promptHash: transcript.promptHash,
    caseSetHash: transcript.caseSetHash,
    generatedAt: options.generatedAt ?? transcript.generatedAt,
    repeat: transcript.repeat,
    caseCount: transcript.caseCount,
    endpointRunCount: outcomes.length,
    smoke: transcript.smoke,
    metrics,
    gates,
    ciWarnings,
    latencyMs: {
      modelCall: latencySummary(modelLatencies),
      caseRun: latencySummary(caseLatencies),
    },
    tokens: { input: inputTokens, output: outputTokens, calls: tokenCalls },
    failures: failures.slice(0, 200),
    failureCount: failures.length,
  };
}

export function createSkippedReport(options: {
  readonly stage: 'mock' | 'api';
  readonly model: string;
  readonly reason: string;
  readonly caseCount: number;
  readonly repeat: number;
  readonly smoke?: boolean;
}): EvalReport {
  return {
    schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
    stage: options.stage,
    executed: false,
    skippedReason: options.reason,
    model: options.model,
    promptHash: null,
    caseSetHash: null,
    generatedAt: new Date().toISOString(),
    repeat: options.repeat,
    caseCount: options.caseCount,
    endpointRunCount: 0,
    smoke: options.smoke === true,
    metrics: emptyMetrics(),
    gates: { firstPassParamValid: false, routingPair: false, artifactVisible: false, ok: false },
    ciWarnings: [],
    latencyMs: {
      modelCall: latencySummary([]),
      caseRun: latencySummary([]),
    },
    tokens: { input: 0, output: 0, calls: 0 },
    failures: [options.reason],
    failureCount: 1,
  };
}

/** Parse and validate a saved transcript JSON file. */
export function parseTranscript(raw: string): RunTranscript {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('transcript must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== TRANSCRIPT_SCHEMA_VERSION) {
    throw new Error(`unsupported transcript schemaVersion: ${String(record.schemaVersion)}`);
  }
  if (record.stage !== 'mock' && record.stage !== 'api') {
    throw new Error(`unsupported transcript stage: ${String(record.stage)}`);
  }
  if (typeof record.model !== 'string' || !Array.isArray(record.cases)) {
    throw new Error('transcript is missing model or cases');
  }
  return value as RunTranscript;
}

export function formatMetricLine(label: string, metric: WilsonMetric & { readonly gate?: { readonly threshold: number; readonly pass: boolean } }): string {
  const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
  const ci = `${(metric.ci95.low * 100).toFixed(1)}–${(metric.ci95.high * 100).toFixed(1)}%`;
  const gate = metric.gate
    ? ` ${metric.gate.pass ? 'PASS' : 'FAIL'} (${metric.gate.pass ? '>=' : '<'} ${(metric.gate.threshold * 100).toFixed(0)}%)`
    : '';
  return `${label}: ${metric.successes}/${metric.total} (${pct(metric.rate)}) Wilson 95% CI [${ci}] half-width ${metric.halfWidthPp.toFixed(1)}pp${gate}`;
}

export function formatReport(report: EvalReport): string[] {
  const lines: string[] = [];
  lines.push(`M1 Preview evaluation — ${report.stage} (${report.model})${report.executed ? ' [executed]' : ' [NOT EXECUTED]'}${report.smoke ? ' [smoke]' : ''}`);
  if (!report.executed) {
    lines.push(`not executed: ${report.skippedReason ?? 'unknown reason'}`);
    return lines;
  }
  lines.push(`cases: ${report.caseCount} × ${report.repeat} repeats; endpoint runs: ${report.endpointRunCount}`);
  lines.push(`model: ${report.model}; prompt hash: ${report.promptHash}; case-set hash: ${report.caseSetHash}`);
  lines.push(formatMetricLine('first_pass_param_valid', report.metrics.firstPassParamValid));
  lines.push(formatMetricLine('routing_pair', report.metrics.routingPair));
  lines.push(formatMetricLine('artifact_visible_rate', report.metrics.artifactVisible));
  lines.push(formatMetricLine('token_correct_rate', report.metrics.tokenCorrect));
  lines.push(formatMetricLine('route_accuracy', report.metrics.routeAccuracy));
  lines.push(`latency ms p50/p95: model call ${report.latencyMs.modelCall.p50}/${report.latencyMs.modelCall.p95} (n=${report.latencyMs.modelCall.count}), case run ${report.latencyMs.caseRun.p50}/${report.latencyMs.caseRun.p95}`);
  if (report.tokens.calls > 0) {
    lines.push(`tokens: input ${report.tokens.input}, output ${report.tokens.output} over ${report.tokens.calls} model calls`);
  }
  for (const warning of report.ciWarnings) lines.push(`CI warning: ${warning}`);
  lines.push(`gates: ${report.gates.ok ? 'PASS' : 'FAIL'} (first-pass=${report.gates.firstPassParamValid}, routing-pair=${report.gates.routingPair}, artifact-visible=${report.gates.artifactVisible})`);
  if (report.failureCount > 0) {
    lines.push(`failures: ${report.failureCount}`);
    for (const failure of report.failures.slice(0, 12)) lines.push(`  - ${failure}`);
    if (report.failureCount > 12) lines.push(`  ... ${report.failureCount - 12} more (see report JSON)`);
  }
  return lines;
}

/** Re-score a saved transcript offline (no model call, no API key). */
export async function rescoreTranscript(transcript: RunTranscript): Promise<{
  readonly outcomes: readonly CaseOutcome[];
  readonly report: EvalReport;
}> {
  const { outcomes, report } = await replayAndScore(transcript);
  return { outcomes, report: { ...report, rescored: true } };
}
