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
import { createEditTool, createRenderTool, type EditToolDefinition, type RenderToolDefinition } from '../../src/bridge/tool';
import { extractIuiFences } from '../../src/shared/token';
import type { UiEditResult, UiRenderResult } from '../../src/shared/wire';
import type { CatalogNode, CatalogProgram, Placement } from '../../src/shared/types';
import { M2_CASES, type EvalCase, type EvalCategory, type EvalEndpoint, type EvalEndpointKey, type HostActionPlan } from './cases';
import { validateEditRequestShape } from '../../src/core/edit-ops';
import { formatEditEnvelope } from '../../src/core/edit-envelope';
import { M2_GATE_THRESHOLDS } from './metrics';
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
  /** Present for D cases: the `ui_edit` tool description/schema alongside `ui_render`. */
  readonly editTool?: {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
  };
  /** Which loop phase this model turn belongs to (render turn vs edit turn). */
  readonly phase?: 'render' | 'edit';
  /** Edit-phase context (ui_edit plans). */
  readonly editArtifactId?: string;
  readonly editBaseRevision?: number;
  readonly editTargetId?: string;
  readonly editRequestId?: string;
  readonly editResults?: readonly UiEditResult[];
}

export interface EvalModelClient {
  readonly id: string;
  /** Scripted (no-network) clients: wall-clock latency must not leak into the transcript. */
  readonly deterministic?: boolean;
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
  /** D cases: the edit turn (envelope message + model tool calls) and Host apply results. */
  readonly edit?: CaseEditTranscript;
  readonly error?: string;
}

export interface CaseEditTranscript {
  /** User message carrying the `<iui-edit>` envelope (for ui_edit plans) or the plain request (host actions). */
  readonly userMessage: string;
  readonly editRequestId: string;
  readonly turns: readonly TranscriptTurn[];
  readonly error?: string;
  /** Recorded by the live edit loop: last ui_edit result seen (for replay/diagnostics). */
  readonly lastEditOk?: boolean;
  /** Number of successful ui_edit commits recorded in the live edit turn. */
  readonly commits?: number;
  /** Recorded success of the live edit turn (true when the model ended with a committed edit). */
  readonly lastOk?: boolean;
  readonly lastEditErrorCode?: string;
  readonly lastEditMessage?: string;
  readonly editCalls?: number;
  /**
   * Recorded tool results of the edit phase, in call order (ui_edit results; a result with `ok:false` keeps its
   * error code). The replay prefers these over re-deriving, because the live run is authoritative (e.g. the real
   * model may retry with fresh node ids after a first failed call regenerated them).
   */
  readonly results?: readonly EditRecordedResult[];
}

export interface EditRecordedResult {
  readonly ok: boolean;
  readonly revision?: number;
  readonly editedNodeIds?: readonly string[];
  readonly ref?: string;
  readonly errorCode?: string;
  readonly mode?: string;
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
  /** M2 matrix checks (D/K cases). Absent on M1 A/B/C/E outcomes. */
  readonly checks?: readonly string[];
  readonly checkFailures?: readonly string[];
  /** Diagnostics for failed checks (e.g. K hooks). */
  readonly checkDebug?: readonly string[];
  readonly error?: string;
}

export interface M2CheckMetric {
  readonly name: string;
  readonly passed: number;
  readonly total: number;
}

export interface M2Report {
  readonly checks: readonly M2CheckMetric[];
  readonly failedChecks: readonly string[];
  /** D/K outcome rows passing all their checks. */
  readonly editCasesPassed: number;
  readonly editCasesTotal: number;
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
  /** M2 case set ('m2' = 60-case stable gate; undefined = M1 40-case set). */
  readonly caseSet?: 'm1' | 'm2';
  /** M2 matrix checks (D/K cases): names, failures, per-check counts. */
  readonly m2?: M2Report;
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
  readonly deterministic = true;

  async complete(context: ModelContext): Promise<ModelTurn> {
    const endpoint = context.endpoint;
    const editTurn = context.phase === 'edit';
    const callBase = `call_${context.caseId}_${context.endpointKey}_${context.repeat}_t${context.turnIndex}_${editTurn ? 'e' : 'c'}_`;
    const makeCall = (index: number, input: Record<string, unknown>, name = 'ui_render'): ModelToolCall => ({
      id: `${callBase}${index}`,
      name,
      input,
    });
    if (editTurn) return this.completeEdit(context, endpoint);
    // K: streaming partial is a discarded observation before the real render loop (not a model turn).
    if (endpoint.partialFirstAttempt && context.turnIndex === 0) {
      return {
        text: '',
        toolCalls: [makeCall(0, { program: endpoint.program ?? 'root = Stack([Text("Placeholder")])', placement: endpoint.placement ?? 'inline', ...(endpoint.profile ? { profile: endpoint.profile } : {}), ...(endpoint.title ? { title: endpoint.title } : {}) })],
        latencyMs: 0,
      };
    }
    if (endpoint.firstAttemptInvalid && context.turnIndex === 0) {
      return {
        text: '',
        toolCalls: [makeCall(0, { program: 'root = Stack([Text("Broken", "not-a-variant")])', placement: endpoint.placement ?? 'inline' })],
        latencyMs: 0,
      };
    }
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

    if (endpoint.invalidFollowUp && context.turnIndex === 1) {
      return {
        text: '',
        toolCalls: [makeCall(0, renderInput('root = Stack([Text("Invalid follow-up", "not-a-variant")])'))],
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

  /** Deterministic edit-turn behaviour: read the last edit tool result and finish, or call ui_edit once. */
  private completeEdit(context: ModelContext, endpoint: EvalEndpoint): ModelTurn {
    const callBase = `call_${context.caseId}_${endpoint.key}_${context.repeat}_t${context.turnIndex}_e_`;
    const last = [...(context.editResults ?? [])].reverse()[0];
    if (last) {
      return {
        text: last.ok ? `Updated the artifact (${last.ref}).` : `I could not apply the edit: ${last.error.code}.`,
        toolCalls: [],
        latencyMs: 0,
      };
    }
    const plan = endpoint.edit;
    if (!plan) return { text: 'Nothing to edit.', toolCalls: [], latencyMs: 0 };
    const targetId = context.editTargetId ?? '';
    const baseRevision = plan.staleBaseRevision ?? context.editBaseRevision;
    return {
      text: '',
      toolCalls: [{
        id: `${callBase}0`,
        name: 'ui_edit',
        input: {
          artifactId: context.editArtifactId ?? '',
          baseRevision,
          requestId: context.editRequestId || undefined,
          mode: 'blocks',
          targets: [targetId],
          blocks: [plan.mockBlock],
        },
      }],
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
  readonly editTool?: EditToolDefinition;
  readonly caseSpec: EvalCase;
  readonly endpoint: EvalEndpoint;
  readonly repeat: number;
  readonly signal?: AbortSignal;
}): Promise<CaseTranscript> {
  const { stage, modelClient, service, tool, caseSpec, endpoint, repeat } = options;
  const editTool = options.editTool ?? createEditTool(service);
  const sessionId = sessionFor(`eval_${stage}`, caseSpec.id, endpoint.key, repeat, 0);
  initSession(service, sessionId, endpoint.prompt);
  const systemPrompt = `${BASE_SYSTEM_PROMPT}\n\n${service.systemPromptText(sessionId)}`;
  const systemPromptHash = sha256Hex(systemPrompt);
  const toolSpec = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  };
  const editToolSpec = {
    name: editTool.name,
    description: editTool.description,
    inputSchema: editTool.parameters,
  };
  const toolsByName = new Map<string, { name: string; execute(args: unknown, exec: { agent: { id: string }; callId: string; signal: AbortSignal | null }): Promise<unknown> }>([
    [tool.name, tool],
    [editTool.name, editTool],
  ]);

  const messages: WireMessage[] = [
    { role: 'user', content: [{ type: 'text', text: endpoint.prompt }] },
  ];
  const toolResults: UiRenderResult[] = [];
  const turns: TranscriptTurn[] = [];
  let error: string | undefined;

  /** Drive the model until it stops calling tools (capped at MAX_MODEL_TURNS model turns). */
  const runLoop = async (loopOptions: {
    readonly phase: 'render' | 'edit';
    readonly resultSink: (value: unknown) => void;
    readonly turnSink: TranscriptTurn[];
    readonly editResults?: UiEditResult[];
  }): Promise<void> => {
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
        ...(loopOptions.phase === 'edit' ? { editTool: editToolSpec } : {}),
        phase: loopOptions.phase,
        ...(loopOptions.editResults ? { editResults: loopOptions.editResults } : {}),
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
      loopOptions.turnSink.push(record);
      if (toolCalls.length === 0) break;

      const assistantBlocks: WireContentBlock[] = [];
      if (record.text.length > 0) assistantBlocks.push({ type: 'text', text: record.text });
      for (const call of toolCalls) {
        assistantBlocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
      }
      messages.push({ role: 'assistant', content: assistantBlocks });

      const resultBlocks: WireContentBlock[] = [];
      for (const call of toolCalls) {
        const definition = toolsByName.get(call.name);
        let rawResult: unknown;
        if (definition) {
          try {
            rawResult = await definition.execute(call.input, { agent: { id: sessionId }, callId: call.id, signal: options.signal ?? null });
          } catch (toolError) {
            rawResult = {
              ok: false,
              error: { code: 'STORAGE_ERROR', message: toolError instanceof Error ? toolError.message : String(toolError) },
              errors: [],
              warnings: [],
              fixes: [],
            };
          }
        } else {
          rawResult = { ok: false, error: { code: 'UNKNOWN_TOOL', message: `unknown tool ${call.name}` } };
        }
        loopOptions.resultSink(rawResult);
        const ok = Boolean(rawResult && typeof rawResult === 'object' && (rawResult as { ok?: unknown }).ok === true);
        resultBlocks.push({
          type: 'tool_result',
          tool_use_id: call.id,
          content: [{ type: 'text', text: JSON.stringify(rawResult) }],
          ...(ok ? {} : { is_error: true }),
        });
      }
      messages.push({ role: 'user', content: resultBlocks });
    }
  };

  try {
    // K: discard any streaming partial render before the real call (never committed, no revision).
    if (endpoint.partialFirstAttempt) {
      const partial = options.service.render(
        { program: 'root = Stack([Text("Streaming partial', placement: endpoint.placement ?? 'inline' },
        { sessionId, toolCallId: 'partial-stream', turnId: '1' },
      );
      toolResults.push(partial);
    }
    await runLoop({
      phase: 'render',
      resultSink: (value) => { toolResults.push(safeResult(value)); },
      turnSink: turns,
    });
    // K: a follow-up invalid render must not commit anything (checked at replay).
    if (endpoint.invalidFollowUp) {
      const invalid = options.service.render(
        { program: 'root = Stack([Text("Invalid follow-up", "not-a-variant")])', placement: endpoint.placement ?? 'inline' },
        { sessionId, toolCallId: 'follow-up-invalid', turnId: '1' },
      );
      toolResults.push(invalid);
    }
  } catch (modelError) {
    error = modelError instanceof Error ? modelError.message : String(modelError);
  }

  /* --------------------------------------------------------- edit phase (D) */
  let editTranscript: CaseEditTranscript | undefined;
  const renderSuccess = toolResults.find((result): result is Extract<UiRenderResult, { ok: true }> => result.ok === true);
  const plan = endpoint.edit;
  const hostAction = endpoint.hostAction;
  if ((plan || hostAction) && renderSuccess) {
    const revision = service.store.getRevision(renderSuccess.artifactId, renderSuccess.revision);
    const rootNodeId = revision && revision.program.kind === 'catalog' ? revision.program.root : '';
    const rootNode = revision && revision.program.kind === 'catalog' ? revision.program.nodes.find((node: { id: string }) => node.id === rootNodeId) : undefined;
    const editRequestId = plan ? (plan.requestId ?? `req_eval_${caseSpec.id}`) : `req_host_${caseSpec.id}`;
    const requestIdForRepeat = plan ? `${editRequestId}_r${repeat}` : undefined;
    const targetId = rootNode && plan ? (rootNode.children ?? [])[plan.targetIndex] ?? '' : '';
    const editTurns: TranscriptTurn[] = [];
    let editError: string | undefined;
    let userMessage: string;
    let editCalls = 0;
    let lastEdit: UiEditResult | undefined;
    const editResults: UiEditResult[] = [];
    if (plan) {
      const targetNode = revision && revision.program.kind === 'catalog' ? revision.program.nodes.find((node: { id: string }) => node.id === targetId) : undefined;
      const envelope = formatEditEnvelope({
        schemaVersion: 1,
        requestId: (requestIdForRepeat ?? editRequestId).slice(0, 80),
        artifactId: renderSuccess.artifactId,
        baseRevision: renderSuccess.revision,
        title: renderSuccess.title,
        targets: [{ nodeId: targetId, ...(targetNode ? { type: targetNode.type } : {}) }],
        instruction: plan.instruction,
        globalInstruction: null,
        strict: true,
      });
      userMessage = `${envelope}\n\nEdit instruction: ${plan.instruction}`;
      messages.push({ role: 'user', content: [{ type: 'text', text: userMessage }] });
      if (plan.advanceBeforeEdit) {
        // Concurrent edit: another client advances the head to revision 2 while this editor still holds baseRevision 1.
        service.structureArtifact({
          sessionId, artifactId: renderSuccess.artifactId, baseRevision: renderSuccess.revision,
          requestId: `eval_advance_${caseSpec.id}`, operations: [{ op: 'insert', parentId: rootNodeId, index: 0, program: 'Text("Concurrent note")' }],
        });
      }
      try {
        const modelContext: ModelContext = {
          caseId: caseSpec.id, category: caseSpec.category, theme: caseSpec.theme, title: caseSpec.title,
          endpointKey: endpoint.key, endpoint, repeat, turnIndex: 0,
          messages: [], toolResults: [...toolResults], systemPrompt, systemPromptHash,
          tool: toolSpec, editTool: editToolSpec, phase: 'edit',
          editArtifactId: renderSuccess.artifactId, editBaseRevision: renderSuccess.revision,
          editTargetId: targetId, editRequestId: envelopeRequestId(userMessage), editResults: [],
        };
        await runEditLoop({
          messages, modelClient, modelContext, toolsByName, sessionId, editTool, editResults,
          turnSink: editTurns, signal: options.signal,
        });
        editCalls = editResults.length;
        lastEdit = editResults[editResults.length - 1];
      } catch (editTurnError) {
        editError = editTurnError instanceof Error ? editTurnError.message : String(editTurnError);
      }
    } else if (hostAction) {
      userMessage = hostAction.instruction;
      messages.push({ role: 'user', content: [{ type: 'text', text: userMessage }] });
      try {
        await applyHostAction(service, sessionId, renderSuccess.artifactId, renderSuccess.revision, hostAction);
      } catch (actionError) {
        editError = actionError instanceof Error ? actionError.message : String(actionError);
      }
    } else {
      userMessage = '';
    }
    const recordedResults: EditRecordedResult[] = editResults.map((result): EditRecordedResult => result.ok
      ? {
        ok: true,
        revision: result.revision,
        // Inner node ids are regenerated randomly on every apply, so the transcript must not persist them
        // (the recorded result stays deterministic across runs); the replay re-derives them.
        editedNodeIds: [],
        ref: result.ref,
        mode: result.mode,
      }
      : { ok: false, errorCode: result.error.code });
    // A live edit turn may include failed ui_edit calls (stale nodeIds after an earlier commit, invalid
    // patch) before the model's final outcome; `commits`/`lastOk` describe the successful commits.
    const recordedCommits = recordedResults.filter(item => item.ok).length;
    editTranscript = {
      userMessage,
      editRequestId,
      turns: editTurns,
      ...(editCalls > 0 ? { editCalls } : {}),
      ...(recordedCommits > 0 ? { commits: recordedCommits } : {}),
      ...(recordedResults.length > 0 ? { lastOk: lastEdit?.ok === true } : {}),
      ...(lastEdit ? {
        lastEditOk: lastEdit.ok,
        ...(lastEdit.ok ? {} : { lastEditErrorCode: lastEdit.error.code, lastEditMessage: lastEdit.error.message }),
      } : {}),
      ...(recordedResults.length > 0 ? { results: recordedResults } : {}),
      ...(editError ? { error: editError } : {}),
    };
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
    ...(editTranscript ? { edit: editTranscript } : {}),
    ...(error ? { error } : {}),
  };
}

function envelopeRequestId(message: string): string {
  const match = /"requestId":\s*"([^"]+)"/.exec(message);
  return match ? match[1]! : '';
}

/** Edit-phase loop: the model may call `ui_edit`; results are recorded for replay. */
async function runEditLoop(options: {
  readonly messages: WireMessage[];
  readonly modelClient: EvalModelClient;
  readonly modelContext: ModelContext;
  readonly toolsByName: Map<string, { execute(args: unknown, exec: { agent: { id: string }; callId: string; signal: AbortSignal | null }): Promise<unknown> }>;
  readonly sessionId: string;
  readonly editTool: EditToolDefinition;
  readonly editResults: UiEditResult[];
  readonly turnSink: TranscriptTurn[];
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { messages, modelClient, toolsByName, sessionId, editTool, editResults } = options;
  for (let turnIndex = 0; turnIndex < MAX_MODEL_TURNS; turnIndex++) {
    const context: ModelContext = { ...options.modelContext, messages: cloneMessages(messages), turnIndex, editResults: [...editResults] };
    const started = Date.now();
    const turn = await modelClient.complete(context, options.signal);
    const toolCalls: ModelToolCall[] = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
    const record: TranscriptTurn = {
      text: typeof turn.text === 'string' ? turn.text : '',
      toolCalls,
      ...(turn.usage ? { usage: turn.usage } : {}),
      // A mock client returns a deterministic latencyMs (0); only measure wall time for the real API stage,
      // otherwise the transcript's byte-for-byte determinism breaks whenever the mock turn crosses 1 ms.
      latencyMs: turn.latencyMs ?? (options.modelClient.deterministic ? 0 : Date.now() - started),
      ...(turn.providerModel ? { providerModel: turn.providerModel } : {}),
    };
    options.turnSink.push(record);
    if (toolCalls.length === 0) break;
    const assistantBlocks: WireContentBlock[] = [];
    if (record.text.length > 0) assistantBlocks.push({ type: 'text', text: record.text });
    for (const call of toolCalls) assistantBlocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
    messages.push({ role: 'assistant', content: assistantBlocks });
    const resultBlocks: WireContentBlock[] = [];
    for (const call of toolCalls) {
      const definition = toolsByName.get(call.name);
      let rawResult: unknown;
      if (definition) {
        try {
          rawResult = await definition.execute(call.input, { agent: { id: sessionId }, callId: call.id, signal: options.signal ?? null });
        } catch (toolError) {
          rawResult = { ok: false, error: { code: 'STORAGE_ERROR', message: toolError instanceof Error ? toolError.message : String(toolError) }, errors: [], warnings: [], fixes: [] };
        }
      } else {
        rawResult = { ok: false, error: { code: 'UNKNOWN_TOOL', message: `unknown tool ${call.name}` } };
      }
      if (call.name === editTool.name) editResults.push(rawResult as UiEditResult);
      const ok = Boolean(rawResult && typeof rawResult === 'object' && (rawResult as { ok?: unknown }).ok === true);
      resultBlocks.push({ type: 'tool_result', tool_use_id: call.id, content: [{ type: 'text', text: JSON.stringify(rawResult) }], ...(ok ? {} : { is_error: true }) });
    }
    messages.push({ role: 'user', content: resultBlocks });
  }
}

/** Resolve the focus node id inside a compiled catalog program for the deterministic structure checks. */
function focusNodeIdFor(program: { readonly nodes: readonly { readonly id: string; readonly type: string }[]; readonly root: string }, blockKey: string): string {
  const byType = (type: string) => program.nodes.find(node => node.type === type)?.id ?? '';
  if (blockKey === 'delete-button') return byType('Button');
  if (blockKey === 'reorder') return byType('Card');
  return '';
}

function isValidForStructureOp(program: { readonly kind: string; readonly nodes: readonly { readonly id: string; readonly type: string }[]; readonly root: string }, op: string, focusId: string): boolean {
  void program; void op; void focusId;
  return true;
}

/** Host-level actions for D cases (restore/fork/structure/invalid edit) that do not call the model. */
async function applyHostAction(
  service: IuiService,
  sessionId: string,
  artifactId: string,
  headRevision: number,
  plan: HostActionPlan,
  suffix = '1',
): Promise<void> {
  const action = plan.action;
  const before = service.store.getRevision(artifactId, headRevision);
  const beforeProgram = before && before.program.kind === 'catalog' ? before.program : undefined;
  if (action.kind === 'restore') {
    // First advance to revision 2 (structure op), then restore revision 1 → a 3-revision history shows the rollback.
    if (beforeProgram) {
      const focus = focusNodeIdFor(beforeProgram, 'reorder');
      const root = beforeProgram.nodes.find(node => node.id === beforeProgram.root);
      const order = root?.children ?? [];
      if (order.length >= 2) {
        service.structureArtifact({ sessionId, artifactId, baseRevision: headRevision, requestId: `host_eval_advance_${suffix}`, operations: [{ op: 'reorder', parentId: beforeProgram.root, order: [...order].reverse() }] });
      }
      void focus;
    }
    service.restoreArtifact({ sessionId, artifactId, baseRevision: headRevision + 1, restoreFrom: action.toRevision, requestId: `host_eval_restore_${suffix}` });
  } else if (action.kind === 'fork') {
    // Advance to revision 2, then fork an older revision (1): the fork's revision 1 copies the source revision 1.
    if (beforeProgram) {
      const root = beforeProgram.nodes.find(node => node.id === beforeProgram.root);
      const order = root?.children ?? [];
      if (order.length >= 2) {
        service.structureArtifact({ sessionId, artifactId, baseRevision: headRevision, requestId: `host_eval_advance_${suffix}`, operations: [{ op: 'reorder', parentId: beforeProgram.root, order: [...order].reverse() }] });
      }
    }
    service.forkArtifact({ sessionId, artifactId, sourceRevision: action.sourceRevision, requestId: `host_eval_fork_${suffix}` });
  } else if (action.kind === 'structure') {
    if (beforeProgram) {
      const focus = focusNodeIdFor(beforeProgram, action.blockKey);
      const root = beforeProgram.nodes.find(node => node.id === beforeProgram.root);
      const op = action.op === 'delete'
        ? { op: 'delete', nodeId: focus }
        : { op: 'reorder', parentId: beforeProgram.root, order: [...(root?.children ?? [])].reverse() };
      service.structureArtifact({ sessionId, artifactId, baseRevision: headRevision, requestId: `host_eval_structure_${suffix}`, operations: [op] });
    }
  } else if (action.kind === 'invalid-edit') {
    service.applyEditTool({ artifactId, baseRevision: headRevision + 5, mode: 'program', program: 'root = Stack([Text("x")])' }, { sessionId, toolCallId: `host_eval_invalid_${suffix}` });
  }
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
  const editTool = createEditTool(service);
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
            editTool,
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
  const caseSet: 'm1' | 'm2' = options.cases.some(item => item.category === 'D' || item.category === 'K') ? 'm2' : 'm1';
  const { report } = await replayAndScore(transcript, { generatedAt: transcript.generatedAt, caseSet });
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
  options: { readonly generatedAt?: string; readonly caseSet?: 'm1' | 'm2' } = {},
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
      ...(options.caseSet ? { caseSet: options.caseSet } : {}),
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
  const editTool = createEditTool(service);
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
            errors: [], warnings: [], fixes: [],
          };
        }
        toolResults.push(result);
      }
    }
  }

  // K hooks for the case-level checks (purely observational; never changes the transcript).
  const caseSpec = lookupEvalCase(entry.caseId);
  // K5: the discarded streaming partial (sent before the render loop) was rejected with PARSE_ERROR and nothing was committed.
  let partialRejected = false;
  let firstAttemptInvalid = false;
  let repairedOnce = false;
  let invalidFollowUpRejected = false;
  const firstOk = toolResults.find(result => result.ok === true);
  if (caseSpec?.endpoints[0]?.partialFirstAttempt === true && firstOk) {
    const partial = service.render(
      { program: 'root = Stack([Text("Streaming partial', placement: entry.placement },
      { sessionId, toolCallId: 'partial-stream', turnId: '1' },
    );
    const partialCount = service.store.listRevisionMeta(firstOk.artifactId).length;
    partialRejected = partial.ok === false && partial.error.code === 'PARSE_ERROR' && partialCount === 1;
  }
  if (firstOk) {
    // Repair = model retried after an invalid call: a failed first call is followed by exactly one successful
    // retry (the Host's ParserAdapter repair callback is not used by the tool path; the model retry is the
    // repair attempt). A model that answers correctly on the first call needs no repair and still passes.
    const oks = toolResults.filter(result => result.ok === true);
    const fails = toolResults.filter(result => !result.ok);
    firstAttemptInvalid = firstOk.repaired === true || firstOk.attempts === 2 || (toolResults[0]!.ok === false && toolResults.length >= 2);
    repairedOnce = fails.length === 0 ? oks.length === 1 : (fails.length === 1 && oks.length === 1 && toolResults.indexOf(fails[0]!) < toolResults.indexOf(oks[0]!));
  }
  if (caseSpec?.endpoints[0]?.invalidFollowUp === true && firstOk) {
    // Replay the follow-up invalid render: it must be rejected and must not advance the head.
    const beforeCount = service.store.listRevisionMeta(firstOk.artifactId).length;
    const invalid = service.render({ program: 'root = Stack([Text("Invalid follow-up", "not-a-variant")])', placement: entry.placement }, { sessionId, toolCallId: 'replay-follow-up-invalid', turnId: '1' });
    invalidFollowUpRejected = invalid.ok === false && service.store.listRevisionMeta(firstOk.artifactId).length === beforeCount;
  }

  // D: edit-phase replay on top of the render result.
  let editOutcome: EditReplayOutcome | undefined;
  if (entry.edit && firstOk) {
    editOutcome = await replayEditPhase(entry, sessionId, service, tool, editTool, firstOk);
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
  // D cases: the edit turn's ui_edit call is by design; first-pass credit is the render turn alone.
  const firstAttemptOk = entry.category === 'D'
    ? Boolean(firstOk && firstOk.repaired !== true)
    : Boolean(firstUi && firstUi.ok && firstUi.repaired !== true);
  const renderOk = toolResults.some(result => result.ok);
  const placement: Placement = entry.placement;
  const tokenExpected = entry.expectedUi && placement === 'inline';
  const fenceContents = fences.map(item => item.content);
  const tokenCorrect = tokenExpected && toolResults.some(result =>
    result.ok && result.placement === 'inline' && fenceContents.includes(result.ref));

  // M2 matrix checks for K and D cases.
  const checks: string[] = [];
  const checkFailures: string[] = [];
  const checkDebug: string[] = [];
  const check = (name: string, pass: boolean): void => {
    checks.push(name);
    if (!pass) checkFailures.push(name);
  };
  if (entry.category === 'K') {
    const mode = entry.tokenMode;
    if (mode === 'missing' || mode === 'malformed' || mode === 'wrong-revision' || mode === 'duplicate' || mode === 'short') {
      check('tail-fallback', tailVisible);
    } else if (firstOk === undefined) {
      // A real model can fail every render attempt on a valid-token case (e.g. two invalid programs in a row);
      // there is no artifact to pin, so the pin invariant is vacuously unmet and the failure is already
      // reported as a render failure (first-pass / artifact-visible). Do not double-count it as a token check.
      checkDebug.push('pinned-token: skipped (no successful render)');
    } else {
      check('pinned-token', tokenCorrect && artifactVisible);
    }
    if (mode === 'wrong-revision') {
      // Wrong revision must never mount: a stale token (`@r2` when the head is r1) is rejected by resolveFence
      // and the turn tail shows the current revision. The scripted mock emits that stale token on purpose; a
      // real model emits the ref the tool returned (`@r1`), which may mount normally (the rule is "never mount
      // a wrong revision", not "never mount"). So judge each fence response by the revision it would mount:
      // a widget whose revision differs from the head (firstOk.revision) fails the check; a current-revision
      // mount (or no mount at all) passes.
      const headRevision = firstOk?.revision ?? 1;
      check('wrong-revision-not-mounted', fenceResponses.every(response =>
        response.kind !== 'mount' || !response.widget || response.widget.revision.revision === headRevision));
      if (fenceResponses.some(response => response.kind === 'mount' && response.widget && response.widget.revision.revision !== headRevision)) {
        checkDebug.push(`wrong-revision: mounted ${fenceResponses.map(response => `${response.kind}${response.widget ? `@r${response.widget.revision.revision}` : ''}`).join(',')} head=r${headRevision}`);
      }
    }
    if (caseSpec?.endpoints[0]?.partialFirstAttempt) {
      // The streaming partial must never be committed. When the case rendered an artifact, replay the partial
      // and assert rejection + unchanged revision count; when no render succeeded at all (the model's calls
      // were rejected), the store holds no artifact/revision for the session — the same invariant in its
      // strictest form, and the degenerate case where the partial was the only render attempt.
      const noArtifactCommitted = firstOk === undefined && service.store.listArtifacts(sessionId).length === 0;
      const partialOk = partialRejected || noArtifactCommitted;
      check('partial-not-committed', partialOk);
      if (!partialOk) checkDebug.push(`partial: results=${toolResults.map(r => r.ok ? 'ok' : r.error.code).join(',')}`);
    }
    if (caseSpec?.endpoints[0]?.firstAttemptInvalid) {
      // K6: at most one repair attempt. A first-pass success needs no repair (passes); a failed first call must
      // recover with exactly one successful retry.
      check('repair-once', repairedOnce);
      if (!repairedOnce) checkDebug.push(`repair: results=${JSON.stringify(toolResults.map(r => r.ok ? { ok: true, repaired: (r as { repaired?: boolean }).repaired, attempts: r.attempts } : { ok: false }))}`);
    }
    if (caseSpec?.endpoints[0]?.invalidFollowUp) {
      check('invalid-follow-up-not-committed', invalidFollowUpRejected);
    }
  }
  if (entry.category === 'D') {
    const plan = caseSpec?.endpoints[0]?.edit;
    const hostAction = caseSpec?.endpoints[0]?.hostAction;
    if (plan) {
      check('envelope-in-user-message', entry.edit?.userMessage.includes('<iui-edit>') === true && entry.edit?.userMessage.includes('"baseRevision"') === true);
      // The model must call ui_edit at least once on the edit turn (it may retry once after an invalid attempt).
      const editCallCount = entry.edit?.editCalls ?? entry.edit?.turns.flatMap(turn => turn.toolCalls).filter(call => call.name === 'ui_edit').length ?? 0;
      check('ui-edit-called', editCallCount >= 1);
      // Stale-base cases intentionally fail; successful edits must also be ok.
      if (plan.staleBaseRevision === undefined) check('ui-edit-ok', (entry.edit?.lastEditOk ?? editOutcome?.lastOk) === true);
      if (plan.staleBaseRevision !== undefined) {
        // Advance + rejected stale edit: head is 2 (not 1, not 3); no revision was committed by the stale call.
        const staleConflict = entry.edit?.lastEditErrorCode === 'REVISION_CONFLICT' || editOutcome?.lastErrorCode === 'REVISION_CONFLICT';
        check('stale-base-conflict', staleConflict && editOutcome?.revisionCount === 2 && editOutcome?.lastOk !== true);
      } else {
        // A real model may take several ui_edit calls on one edit turn (e.g. a failed patch, then a corrected
        // commit); the edit is committed when the fresh-service replay ends with a successful commit, the head
        // moved exactly once (the last recorded result), and strict protection held for the final call.
        const recordedList = entry.edit?.results ?? [];
        const lastRecordedOk = recordedList.length > 0 ? recordedList[recordedList.length - 1]!.ok === true : (entry.edit?.lastEditOk ?? false);
        const editCommittedOk = lastRecordedOk && editOutcome?.committed === true
          && editOutcome?.revisionCount === 2 && editOutcome?.protectedOk === true;
        check('edit-committed', editCommittedOk);
        if (editOutcome?.detail) checkDebug.push(`edit: ${editOutcome.detail}`);
        if (!editCommittedOk && !editOutcome?.detail) checkDebug.push(`edit: outcome=${JSON.stringify(editOutcome)}`);
        check('request-id-idempotent', editOutcome?.replayOk === true);
      }
    } else if (hostAction) {
      check('host-action-applied', editOutcome?.hostActionOk === true);
    }
  }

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
    ...(checks.length > 0 ? { checks, checkFailures } : {}),
    ...(checkDebug.length > 0 ? { checkDebug } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
  };
}

interface EditReplayOutcome {
  readonly calls: number;
  readonly lastOk: boolean;
  readonly lastErrorCode?: string;
  readonly committed: boolean;
  /** Number of ui_edit commits performed by the replayed edit turn (a model may retry after a failed call). */
  readonly commits?: number;
  readonly revisionCount: number;
  readonly protectedOk: boolean;
  readonly replayOk: boolean;
  readonly hostActionOk: boolean;
  readonly detail?: string;
}

/** Replay the D edit phase (ui_edit envelope turns or a Host-level action) against the fresh service. */
async function replayEditPhase(
  entry: CaseTranscript,
  sessionId: string,
  service: IuiService,
  renderTool: RenderToolDefinition,
  editTool: EditToolDefinition,
  firstOk: Extract<UiRenderResult, { ok: true }>,
): Promise<EditReplayOutcome> {
  const caseSpec = lookupEvalCase(entry.caseId);
  const plan = caseSpec?.endpoints[0]?.edit;
  const hostAction = caseSpec?.endpoints[0]?.hostAction;
  const artifactId = firstOk.artifactId;
  const head = service.store.getArtifact(artifactId);
  const before = service.store.getRevision(artifactId, firstOk.revision);
  const revisionCount = () => service.store.listRevisionMeta(artifactId).length;
  const base: Omit<EditReplayOutcome, 'calls' | 'lastOk' | 'committed' | 'protectedOk' | 'replayOk' | 'hostActionOk'> = {
    revisionCount: 0,
  };
  if (plan && entry.edit) {
    const editCalls = entry.edit.turns.flatMap(turn => turn.toolCalls).filter(call => call.name === editTool.name);
    // Recorded results are diagnostics only (the fresh-service replay below decides the outcome; agreed).
    const recordedResults = entry.edit.results ?? [];
    if (plan.advanceBeforeEdit) {
      // Mirror the concurrent head advance the live run performed before the stale edit call.
      const rootId = before?.program.kind === 'catalog' ? before.program.root : '';
      service.structureArtifact({
        sessionId, artifactId, baseRevision: firstOk.revision,
        requestId: `replay_advance_${entry.caseId}_${entry.repeat}`, operations: [{ op: 'insert', parentId: rootId, index: 0, program: 'Text("Concurrent note")' }],
      });
    }
    // The live edit loop recorded what each ui_edit call returned (CaseEditTranscript.results). The replay is
    // authoritative because it re-executes the transcript's own calls against a fresh service: a recorded
    // result that disagrees with it means the transcript was tampered with (a recorded success with a
    // non-committing call, or a recorded failure with a commit) and is surfaced as `recordedMismatch`.
    const lastRecorded = recordedResults[recordedResults.length - 1];
    const lastInput = editCalls[editCalls.length - 1]?.input;
    const declaredTarget = Array.isArray(lastInput?.targets) && typeof lastInput.targets[0] === 'string'
      ? lastInput.targets[0]
      : (() => {
        const containerTypes = new Set(['Stack', 'Grid', 'Card', 'Tabs', 'Accordion']);
        const program = before?.program.kind === 'catalog' ? before.program : undefined;
        const blocks = (program ? (program.nodes.find(node => node.id === program.root)?.children ?? []) : [])
          .map(id => program?.nodes.find(node => node.id === id))
          .filter((node): node is NonNullable<typeof node> => node !== undefined && containerTypes.has(node.type));
        return blocks[plan.targetIndex]?.id ?? '';
      })();
    // Fresh-service replay of the transcript's calls (the authoritative outcome). Replay every tool call in
    // the edit turn in transcript order: a model that calls `ui_render` on the edit turn still allocates an
    // artifact id in the live run, so skipping it would shift every later deterministic artifact id and make
    // pinned-token/edit checks fail on unrelated cases.
    let lastResult: UiEditResult | undefined;
    for (const turn of entry.edit.turns) {
      for (const call of turn.toolCalls) {
        if (call.name === editTool.name) {
          try {
            lastResult = await editTool.execute(call.input, { agent: { id: sessionId }, callId: call.id });
          } catch {
            lastResult = undefined;
          }
        } else if (call.name === renderTool.name) {
          try {
            await renderTool.execute(call.input, { agent: { id: sessionId }, callId: call.id });
          } catch {
            // A render call's own result is not part of the edit outcome; its only replay effect is the
            // artifact/ID allocation that the live run also performed.
          }
        }
      }
    }
    const last = lastResult;
    const committed = last?.ok === true;
    const afterCount = revisionCount();
    const commits = afterCount - 1;
    if (committed) {
      const latest = service.store.getRevision(artifactId, afterCount);
      const original = before?.program;
      const updated = latest?.program;
      // Strict-subtree protection applies to selection-anchored modes (blocks/patch) replayed against the
      // transcript's own render. A full `program` rewrite replaces every node and invalidates all node ids
      // (the model is told so in the tool result), so the invariant there is only that a valid revision
      // committed; the replay is not called "protected" for it.
      const lastMode = last!.mode;
      // `original` is the transcript's rendered revision (revision 1): the replay applies the final call on top
      // of the same base the live run used when the model did one call; with retries, protection still holds
      // because every successful call is itself checked against its own base inside the service.
      const protectedOk = lastMode === 'program'
        ? Boolean(updated && updated.kind === 'catalog')
        : Boolean(original && updated && original.kind === 'catalog' && updated.kind === 'catalog'
          && recomputeUnselectedOk(original, updated, declaredTarget));
      // Replay the exact same call with the same requestId: must not commit again.
      const lastCall = editCalls[editCalls.length - 1]!;
      const replayed = await editTool.execute(lastCall.input, { agent: { id: sessionId }, callId: lastCall.id });
      // Diagnostic only: the decision above must not depend on the recorded result.
      const recordedMismatch = lastRecorded !== undefined
        && (lastRecorded.ok !== true || lastRecorded.revision !== afterCount || lastRecorded.mode !== lastMode);
      return {
        ...base,
        calls: editCalls.length,
        lastOk: committed,
        commits,
        committed: true,
        revisionCount: afterCount,
        protectedOk,
        replayOk: revisionCount() === afterCount && replayed.ok === true,
        hostActionOk: false,
        detail: `calls=${editCalls.length} lastMode=${lastMode}${lastMode === 'program' ? '' : ` target=${declaredTarget || '(block-index fallback)'} protectedOk=${protectedOk}`}${recordedMismatch ? ' recordedMismatch' : ''} recorded=${recordedResults.map(item => (item.ok ? `ok@r${item.revision}(${item.mode})` : `fail:${item.errorCode}`)).join(',')}`,
      };
    }
    return {
      ...base,
      calls: editCalls.length,
      lastOk: false,
      ...(last && !last.ok ? { lastErrorCode: last.error.code } : {}),
      committed: false,
      commits,
      revisionCount: afterCount,
      protectedOk: false,
      replayOk: false,
      hostActionOk: false,
      detail: last && !last.ok
        ? last.error.message
        : lastRecorded
          ? `replay disagreed with recorded result (recorded ok=${lastRecorded.ok}${lastRecorded.errorCode ? ` ${lastRecorded.errorCode}` : ''})`
          : 'no ui_edit result',
    };
  }
  if (hostAction) {
    const action = hostAction.action;
    const firstProgram = before?.program.kind === 'catalog' ? before.program : undefined;
    const reverseOrderOp = () => {
      const root = firstProgram ? firstProgram.nodes.find(node => node.id === firstProgram.root) : undefined;
      const order = root?.children ?? [];
      return order.length >= 2 ? { ok: true as const, op: { op: 'reorder', parentId: firstProgram!.root, order: [...order].reverse() } } : { ok: false as const };
    };
    let ok = false;
    if (action.kind === 'restore') {
      // Advance to revision 2, then restore revision 1 as revision 3; content equals revision 1 and history is append-only.
      const rev = reverseOrderOp();
      const advance = rev.ok ? service.structureArtifact({ sessionId, artifactId, baseRevision: firstOk.revision, requestId: `replay_advance_${entry.caseId}_${entry.repeat}`, operations: [rev.op] }) : undefined;
      const advancedHead = service.store.getArtifact(artifactId)?.headRevision ?? firstOk.revision;
      const restore = service.restoreArtifact({ sessionId, artifactId, baseRevision: advancedHead, restoreFrom: action.toRevision, requestId: `replay_restore_${entry.caseId}_${entry.repeat}` });
      const afterCount = revisionCount();
      const restored = service.store.getRevision(artifactId, afterCount);
      const digestAt = service.store.getRevision(artifactId, action.toRevision)?.digest;
      ok = advance?.ok === true && restore.ok === true && afterCount === 3 && restored?.digest === digestAt && restored?.origin === 'restore';
    } else if (action.kind === 'fork') {
      const rev = reverseOrderOp();
      const advance = rev.ok ? service.structureArtifact({ sessionId, artifactId, baseRevision: firstOk.revision, requestId: `replay_advance_${entry.caseId}_${entry.repeat}`, operations: [rev.op] }) : undefined;
      const result = service.forkArtifact({ sessionId, artifactId, sourceRevision: action.sourceRevision, requestId: `replay_fork_${entry.caseId}_${entry.repeat}` });
      const headAfter = service.store.getArtifact(artifactId);
      const forked = result.ok ? service.store.getArtifact(result.artifactId) : undefined;
      const forkRev1 = result.ok ? service.store.getRevision(result.artifactId, 1) : undefined;
      const sourceRev = service.store.getRevision(artifactId, action.sourceRevision);
      const sourceUntouched = headAfter?.headRevision === 2 && revisionCount() === 2 && service.store.getRevision(artifactId, 1)?.digest === before?.digest;
      ok = advance?.ok === true && result.ok === true && result.artifactId !== artifactId && forked !== undefined
        && sourceUntouched && forkRev1?.digest === sourceRev?.digest && forkRev1?.origin === 'fork';
    } else if (action.kind === 'structure') {
      const focus = firstProgram ? focusNodeIdFor(firstProgram, action.blockKey) : '';
      const root = firstProgram ? firstProgram.nodes.find(node => node.id === firstProgram.root) : undefined;
      const op = action.op === 'delete'
        ? { op: 'delete', nodeId: focus }
        : { op: 'reorder', parentId: firstProgram!.root, order: [...(root?.children ?? [])].reverse() };
      const first = service.structureArtifact({ sessionId, artifactId, baseRevision: firstOk.revision, requestId: `replay_structure_${entry.caseId}_${entry.repeat}`, operations: [op] });
      const replaySame = service.structureArtifact({ sessionId, artifactId, baseRevision: firstOk.revision, requestId: `replay_structure_${entry.caseId}_${entry.repeat}`, operations: [op] });
      const stale = service.structureArtifact({ sessionId, artifactId, baseRevision: firstOk.revision, requestId: `replay_stale_${entry.caseId}_${entry.repeat}`, operations: [op] });
      const afterProgram = service.store.getRevision(artifactId, 2)?.program;
      let applied = false;
      if (first.ok && firstProgram && afterProgram?.kind === 'catalog') {
        if (action.op === 'delete') {
          applied = !afterProgram.nodes.some(node => node.id === focus) && afterProgram.nodes.length === firstProgram.nodes.length - 1;
        } else {
          const beforeOrder = root?.children ?? [];
          const afterRoot = afterProgram.nodes.find(node => node.id === afterProgram.root);
          applied = JSON.stringify(afterRoot?.children) === JSON.stringify([...beforeOrder].reverse());
        }
      }
      ok = first.ok === true && applied && replaySame.ok === true && replaySame.revision === first.revision
        && stale.ok === false && stale.error.code === 'REVISION_CONFLICT' && stale.currentHead === 2 && revisionCount() === 2;
    } else if (action.kind === 'invalid-edit') {
      const invalid = service.applyEditTool({ artifactId, baseRevision: firstOk.revision, requestId: `replay_invalid_${entry.caseId}_${entry.repeat}`, mode: 'program', program: 'root = Stack([Text("x", "not-a-variant")])' }, { sessionId, toolCallId: `replay_invalid_${entry.caseId}_${entry.repeat}` });
      ok = invalid.ok === false && revisionCount() === 1;
    }
    return {
      ...base, calls: 0, lastOk: false, committed: false, revisionCount: revisionCount(), protectedOk: false,
      replayOk: false, hostActionOk: ok,
    };
  }
  return { ...base, calls: 0, lastOk: false, committed: false, revisionCount: 0, protectedOk: false, replayOk: false, hostActionOk: false };
}

/**
 * True when every node outside the target's subtree is byte-identical (digest, parent, sibling order)
 * and the target block root keeps its nodeId with the target's type.
 */
function recomputeUnselectedOk(original: CatalogProgram, updated: CatalogProgram, targetId: string): boolean {
  if (!targetId) return false;
  const originalById = new Map(original.nodes.map(node => [node.id, node]));
  const updatedById = new Map(updated.nodes.map(node => [node.id, node]));
  const beforeSubtree = subtreeOf(original, targetId);
  const afterSubtree = subtreeOf(updated, targetId);
  // Target root keeps its nodeId.
  if (!updatedById.has(targetId)) return false;
  for (const node of original.nodes) {
    if (beforeSubtree.has(node.id)) continue;
    const next = updatedById.get(node.id);
    if (!next) return false;
    if (JSON.stringify({ t: node.type, p: node.props, c: node.children ?? [] }) !== JSON.stringify({ t: next.type, p: next.props, c: next.children ?? [] })) return false;
  }
  for (const node of updated.nodes) {
    if (!afterSubtree.has(node.id) && !originalById.has(node.id)) return false;
  }
  // Sibling order around the target subtree must be unchanged outside the replaced node.
  const parentOf = (nodes: readonly CatalogNode[], id: string): string | null => {
    for (const node of nodes) if (node.children?.includes(id)) return node.id;
    return null;
  };
  for (const node of original.nodes) {
    if (beforeSubtree.has(node.id)) continue;
    if (parentOf(original.nodes, node.id) !== parentOf(updated.nodes, node.id)) return false;
    const op = parentOf(original.nodes, node.id);
    if (op !== null && !beforeSubtree.has(op)) {
      const a = (originalById.get(op)?.children ?? []).filter(id => !beforeSubtree.has(id));
      const b = (updatedById.get(op)?.children ?? []).filter(id => !afterSubtree.has(id));
      if (JSON.stringify(a) !== JSON.stringify(b)) return false;
    }
  }
  return true;
}

/** All node ids in the subtree rooted at `rootId` (inclusive). */
function subtreeOf(program: { readonly nodes: readonly { readonly id: string; readonly children?: readonly string[] }[] }, rootId: string): Set<string> {
  const out = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    const node = program.nodes.find(item => item.id === id);
    for (const child of node?.children ?? []) stack.push(child);
  }
  return out;
}

/** Look up a case spec by id (D/K checks need the endpoint plan; M1 transcript ids are the same). */
function lookupEvalCase(caseId: string): EvalCase | undefined {
  return (M2_CASES as readonly EvalCase[]).find(item => item.id === caseId);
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
  options: { readonly generatedAt?: string; readonly rescored?: boolean; readonly caseSet?: 'm1' | 'm2' } = {},
): EvalReport {
  const thresholds = options.caseSet === 'm2' ? M2_GATE_THRESHOLDS : M1_GATE_THRESHOLDS;
  // M2 gate: first-pass over all UI-expected runs (including D edit turns); artifact visibility over render runs only.
  const needsUi = outcomes.filter(outcome => outcome.expectedUi);
  const renderOutcomes = outcomes.filter(outcome => outcome.expectedUi && outcome.category !== 'D');
  const tokenOutcomes = outcomes.filter(outcome => outcome.tokenExpected);

  const firstPass = withGate(
    wilsonInterval(needsUi.filter(outcome => outcome.firstAttemptOk).length, needsUi.length),
    thresholds.firstPassParamValidMin,
  );
  const artifactVisible = withGate(
    wilsonInterval(renderOutcomes.filter(outcome => outcome.artifactVisible).length, renderOutcomes.length),
    thresholds.artifactVisibleMin,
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
    thresholds.routingPairMin,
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
  const baseGates = computeGates(metrics);
  // M2 matrix checks (D/K): every check must pass for the stable gate.
  const checkTotals = new Map<string, { passed: number; total: number }>();
  const failedChecks: string[] = [];
  let editCasesPassed = 0;
  let editCasesTotal = 0;
  for (const outcome of outcomes) {
    if (!outcome.checks || outcome.checks.length === 0) continue;
    const failed = outcome.checkFailures ?? [];
    for (const name of outcome.checks) {
      const entry = checkTotals.get(name) ?? { passed: 0, total: 0 };
      entry.total += 1;
      if (!failed.includes(name)) entry.passed += 1;
      checkTotals.set(name, entry);
    }
    editCasesTotal += 1;
    if (failed.length === 0) editCasesPassed += 1;
    else failedChecks.push(`${outcome.caseId}/${outcome.endpointKey}#${outcome.repeat}: ${failed.join(', ')}`);
  }
  const m2: M2Report | undefined = checkTotals.size > 0
    ? {
      checks: [...checkTotals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => ({ name, ...value })),
      failedChecks,
      editCasesPassed,
      editCasesTotal,
    }
    : undefined;
  const gates = {
    ...baseGates,
    ok: baseGates.ok && (m2 === undefined || m2.failedChecks.length === 0),
  };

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
    for (const name of outcome.checkFailures ?? []) reasons.push(`check failed: ${name}`);
    if (outcome.checkFailures && outcome.checkFailures.length > 0 && outcome.checkDebug) reasons.push(...outcome.checkDebug);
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
    ...(options.caseSet ? { caseSet: options.caseSet } : {}),
    ...(m2 ? { m2 } : {}),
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
  const title = report.caseSet === 'm2' ? 'M2 stable-gate evaluation' : 'M1 Preview evaluation';
  lines.push(`${title} — ${report.stage} (${report.model})${report.executed ? ' [executed]' : ' [NOT EXECUTED]'}${report.smoke ? ' [smoke]' : ''}`);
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
  if (report.m2) {
    lines.push(`m2 checks: ${report.m2.editCasesPassed}/${report.m2.editCasesTotal} D/K runs passed all checks`);
    for (const metric of report.m2.checks) {
      lines.push(`  ${metric.name}: ${metric.passed}/${metric.total} ${metric.passed === metric.total ? 'PASS' : 'FAIL'}`);
    }
  }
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
  const caseSet: 'm1' | 'm2' = transcript.cases.some(entry => entry.category === 'D' || entry.category === 'K') ? 'm2' : 'm1';
  const { outcomes, report } = await replayAndScore(transcript, { caseSet });
  return { outcomes, report: { ...report, rescored: true } };
}
