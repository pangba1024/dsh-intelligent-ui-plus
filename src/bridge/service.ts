/**
 * IUI+ Host runtime service (M1): the single integration point between DSH
 * Host APIs (tool, routes, system prompt, commands, session events) and the
 * pure core/storage modules.
 *
 * Responsibilities:
 * - `render()`: validate + compile (≤1 repair, profile fallback) + persist
 *   Artifact/Revision/RenderInstance atomically; invalid DSL is never committed;
 * - fence and turnTail resolution via the binding engine (session-wide for the
 *   real DSH fence slot, persisted snapshot for remount/recovery);
 * - business/view/transient StateBucket reads and optimistic patches;
 * - read-only DataRef registration from allowlisted tool results and resolution
 *   scoped by session + artifact;
 * - `/ui` per-session toggle and outbound prompt intents (Host enforces the
 *   native confirmation acknowledgement, length and rate limits).
 *
 * No parsing/validation logic lives here; it delegates to `src/core`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isStateClass, normalizeStateKey, type StateClass } from '../core/state';
import {
  compileProgram, compileWithRepair, programDigest,
  type CompileProgramOptions, type ProgramFormat, type RepairFn,
} from '../core/index';
import { catalogDoc } from '../core/registry';
import { isProfileName, selectProfile } from '../core/profile';
import { NATIVE_COMPONENTS } from '../components/definitions';
import type { ProfileName } from '../core/registry-types';
import type { Diagnostic } from '../shared/errors';
import type { CatalogProgram, DisplayMode, Placement, StateBucket } from '../shared/types';
import {
  PUBLIC_CLIENT_CONFIG, resolveIuiConfig, type ClientUiConfig, type IuiPluginConfig,
} from '../shared/config';
import { formatPinnedRef } from '../shared/token';
import {
  wireSuccessSummary, type FenceRequest, type FenceResponse, type IntentRequest, type IntentResponse,
  type StateGetRequest, type StatePatchRequest, type StateResponse, type TurnTailEntryWire,
  type TurnTailRequest, type TurnTailResponse, type UiRenderFailure, type UiRenderResult,
  type UiRenderSuccess, type WidgetPayload, type WireDataRef, type WireError, type WireRevision,
} from '../shared/wire';
import { RenderBindingEngine, type BindingSnapshot } from './binding';
import { DataRefRegistry, DEFAULT_DATAREF_TTL_MS, DATAREF_ID_PATTERN } from './dataref';
import { StateBucketStore } from './state-store';
import { ArtifactStore, StoreError, type CrashInjector } from './store';
import {
  diffArtifact, editArtifact, forkArtifact, listArtifactRevisions, restoreArtifact, structureArtifact,
  toUiEditResult, type IuiHost,
} from './versioning';
import type { DiffResponse, ExportResponse, RevisionsResponse, RevisionMutationResult, UiEditResult } from '../shared/wire';
import { exportArtifact } from './export';

const MAX_PROMPT_SECTION_BYTES = 8 * 1024;
const MAX_TITLE_CHARS = 120;
const MAX_FENCE_CONTENT_CHARS = 2048;
const MAX_BRIDGE_ACTIONS_WINDOW = 100;

export interface RenderExecution {
  readonly sessionId: string;
  readonly toolCallId?: string | null;
  readonly messageId?: string | null;
  readonly turnId?: string | null;
  readonly runId?: string | null;
  /** Optional single repair callback (at most one attempt, design §9.1). */
  readonly repair?: RepairFn;
}

export interface RenderInput {
  readonly program?: unknown;
  readonly format?: unknown;
  readonly profile?: unknown;
  readonly placement?: unknown;
  readonly displayMode?: unknown;
  readonly title?: unknown;
  readonly requestId?: unknown;
  /** Explicit partial previews are rejected and never persisted. */
  readonly partial?: unknown;
}

export interface IuiServiceOptions {
  readonly config?: Partial<IuiPluginConfig>;
  /** Reuse an existing store (tests can inject crash hooks / in-memory path). */
  readonly store?: ArtifactStore;
  readonly storagePath?: string;
  readonly now?: () => number;
  readonly generateArtifactId?: () => string;
  readonly repair?: RepairFn;
  readonly crash?: CrashInjector;
  /**
   * Delivers a confirmed outbound prompt to the Host agent. Returning false,
   * throwing, or omitting the callback reports TARGET_STALE. The Host may
   * resume a cold session asynchronously, so the callback may return a promise.
   */
  readonly dispatchPrompt?: (sessionId: string, text: string, meta: {
    readonly artifactId: string;
    readonly widgetId: string;
    readonly kind: 'prompt.send' | 'action.invoke';
  }) => boolean | Promise<boolean>;
}

export interface SessionEventLike {
  readonly type?: unknown;
  readonly data?: unknown;
  readonly message?: unknown;
}

export interface IuiServiceStats {
  readonly artifacts: number;
  readonly revisions: number;
  readonly instances: number;
  readonly dataRefs: number;
}

/** Default durable SQLite path under the DSH home (never inside the repo). */
export function defaultStoragePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(homedir(), '.dsh');
  return join(home, 'iui-plus', 'iui-plus.sqlite');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function wireErrorFromState(error: { code: WireError['code']; message: string; path?: string; currentStateVersion?: number; currentRevisionBase?: number }): WireError {
  return {
    code: error.code,
    message: error.message,
    ...(error.path !== undefined ? { path: error.path } : {}),
    ...(error.currentStateVersion !== undefined ? { currentStateVersion: error.currentStateVersion } : {}),
    ...(error.currentRevisionBase !== undefined ? { currentRevisionBase: error.currentRevisionBase } : {}),
  };
}

function failure(
  code: WireError['code'],
  message: string,
  extra: Partial<Omit<UiRenderFailure, 'ok' | 'error'>> & { path?: string; details?: Record<string, unknown> } = {},
): UiRenderFailure {
  const { path, details, ...rest } = extra;
  return {
    ok: false,
    error: { code, message, ...(path !== undefined ? { path } : {}), ...(details !== undefined ? { details } : {}) },
    errors: rest.errors ?? [],
    warnings: rest.warnings ?? [],
    fixes: rest.fixes ?? [],
    ...(rest.repairHint !== undefined ? { repairHint: rest.repairHint } : {}),
    ...(rest.attempts !== undefined ? { attempts: rest.attempts } : {}),
    ...(rest.fallback !== undefined ? { fallback: rest.fallback } : {}),
    ...(rest.outsideProfile !== undefined ? { outsideProfile: rest.outsideProfile } : {}),
    ...(rest.suggestedProfile !== undefined ? { suggestedProfile: rest.suggestedProfile } : {}),
  };
}

/** Extract literal `@Data("tool:…")` ids and `dataRef` string props from a normalized program. */
export function collectProgramDataRefs(program: CatalogProgram): string[] {
  const ids = new Set<string>();
  const visit = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      if (key === 'dataRef' && DATAREF_ID_PATTERN.test(value)) ids.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    if (value.k === 'call' && value.name === 'Data' && Array.isArray(value.args) && value.args.length === 1) {
      const arg = value.args[0];
      if (isRecord(arg) && arg.k === 'lit' && typeof arg.v === 'string' && DATAREF_ID_PATTERN.test(arg.v)) {
        ids.add(arg.v);
      }
    }
    for (const [childKey, child] of Object.entries(value)) {
      if (childKey === '__proto__' || childKey === 'prototype' || childKey === 'constructor') continue;
      visit(child, childKey);
    }
  };
  visit(program);
  return [...ids].sort();
}

function titleFromProgram(program: CatalogProgram, explicit: unknown): string {
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return explicit.trim().slice(0, MAX_TITLE_CHARS);
  }
  const clamp = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
  for (const node of program.nodes) {
    if (node.type !== 'Text') continue;
    const props = node.props;
    const text = typeof props.text === 'string' ? props.text : null;
    if (text && text.trim().length > 0) {
      const variant = typeof props.variant === 'string' ? props.variant : '';
      if (variant === 'title' || variant === 'heading' || variant === 'h1' || variant === 'h2') return clamp(text);
    }
  }
  for (const node of program.nodes) {
    if (node.type !== 'Text') continue;
    const text = typeof node.props.text === 'string' ? node.props.text : null;
    if (text && text.trim().length > 0) return clamp(text);
  }
  return 'Untitled artifact';
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  return `${Buffer.from(text, 'utf8').subarray(0, maxBytes - 1).toString('utf8')}…`;
}

interface TurnCounters {
  total: number;
  inline: number;
}

export class IuiService {
  readonly config: IuiPluginConfig;
  readonly store: ArtifactStore;
  readonly stateStore: StateBucketStore;
  readonly dataRefs: DataRefRegistry;
  private engine: RenderBindingEngine;
  private readonly now: () => number;
  private readonly repair?: RepairFn;
  private readonly crash?: CrashInjector;
  private readonly dispatchPrompt?: IuiServiceOptions['dispatchPrompt'];
  private readonly sessionEnabled = new Map<string, boolean>();
  private readonly currentTurn = new Map<string, number>();
  private readonly lastUserText = new Map<string, string>();
  private readonly turnCounters = new Map<string, TurnCounters>();
  private readonly toolCalls = new Map<string, { readonly sessionId: string; readonly name: string }>();
  private readonly intentRate = new Map<string, number[]>();

  constructor(options: IuiServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.config = resolveIuiConfig({
      ...options.config,
      ...(options.storagePath ? { storagePath: options.storagePath } : {}),
    });
    this.repair = options.repair;
    this.crash = options.crash;
    this.dispatchPrompt = options.dispatchPrompt;
    const path = options.store ? null : (options.storagePath ?? this.config.storagePath ?? defaultStoragePath());
    if (options.store) {
      this.store = options.store;
    } else {
      const storagePath = path as string;
      if (storagePath !== ':memory:' && !storagePath.startsWith('file:')) {
        mkdirSync(dirname(storagePath), { recursive: true });
      }
      this.store = new ArtifactStore({
        path: storagePath,
        now: this.now,
        ...(options.generateArtifactId ? { generateArtifactId: options.generateArtifactId } : {}),
      });
    }
    this.stateStore = new StateBucketStore(this.store, { now: this.now });
    this.dataRefs = new DataRefRegistry({
      allowedTools: this.config.dataRefTools,
      ttlMs: this.config.dataRefTtlMs || DEFAULT_DATAREF_TTL_MS,
      now: this.now,
    });
    const snapshot = this.store.loadBindingSnapshot();
    this.engine = snapshot ? RenderBindingEngine.restore(snapshot) : new RenderBindingEngine();
  }

  close(): void {
    this.store.close();
  }

  /** The Widget channel stays off in v0.1 Preview regardless of config until the security gates pass. */
  get widgetChannelEnabled(): false {
    return false;
  }

  get bindingEngine(): RenderBindingEngine {
    return this.engine;
  }

  // ---------------------------------------------------------------------------
  // Session state, `/ui` toggle and turn tracking
  // ---------------------------------------------------------------------------

  isEnabledForSession(sessionId: string): boolean {
    if (!this.config.enabled) return false;
    return this.sessionEnabled.get(sessionId) ?? true;
  }

  setSessionEnabled(sessionId: string, enabled: boolean): void {
    if (!sessionId) throw new Error('sessionId is required');
    this.sessionEnabled.set(sessionId, enabled);
  }

  /** `/ui [on|off]` command handler. */
  handleUiCommand(sessionId: string, rawInput: string): { kind: 'success' | 'error'; text: string } {
    const arg = rawInput.trim().toLowerCase();
    if (arg.length === 0 || arg === 'status') {
      const on = this.isEnabledForSession(sessionId);
      const global = this.config.enabled ? 'enabled' : 'disabled by configuration';
      return {
        kind: 'success',
        text: `Intelligent UI+ is ${on ? 'on' : 'off'} for this session (global: ${global}; inline: ${this.config.inline ? 'on' : 'off'}; widgets: off).`,
      };
    }
    if (arg === 'on') {
      if (!this.config.enabled) {
        return { kind: 'error', text: 'Intelligent UI+ is disabled by configuration and cannot be enabled with /ui on.' };
      }
      this.sessionEnabled.set(sessionId, true);
      return { kind: 'success', text: 'Intelligent UI+ is on for this session. New answers may use ui_render again.' };
    }
    if (arg === 'off') {
      this.sessionEnabled.set(sessionId, false);
      return { kind: 'success', text: 'Intelligent UI+ is off for this session. Existing artifacts stay visible; new ui_render calls return a plain-text fallback.' };
    }
    return { kind: 'error', text: 'Usage: /ui [on|off]' };
  }

  /** Feed committed session events (`ctx.on('session/event', ...)`) into the service. */
  handleSessionEvent(sessionId: string, event: SessionEventLike): void {
    if (!sessionId || !isRecord(event)) return;
    const type = event.type;
    const data = isRecord(event.data) ? event.data : {};
    if (type === 'turn/start') {
      const turn = data.turn;
      if (typeof turn === 'number' && Number.isInteger(turn) && turn >= 0) {
        this.currentTurn.set(sessionId, turn);
        // Keep the turn-counter map bounded: drop counters for older turns of this session.
        const prefix = `${sessionId}|`;
        for (const key of this.turnCounters.keys()) {
          if (key.startsWith(prefix) && key !== `${sessionId}|${turn}`) this.turnCounters.delete(key);
        }
      }
      return;
    }
    if (type === 'user/message') {
      const text = this.extractUserText(data);
      if (text !== null) this.lastUserText.set(sessionId, text);
      return;
    }
    if (type === 'tool/call') {
      const callId = nonEmptyString(data.callId);
      const name = nonEmptyString(data.name);
      if (callId && name) {
        this.toolCalls.set(`${sessionId}|${callId}`, { sessionId, name });
        if (this.toolCalls.size > 500) {
          const first = this.toolCalls.keys().next().value;
          if (first !== undefined) this.toolCalls.delete(first);
        }
      }
      return;
    }
    if (type === 'tool/result') {
      this.registerDataRefFromEvent(sessionId, data);
    }
  }

  /** Register a structured, allowlisted tool result as a read-only DataRef. */
  registerToolResult(input: {
    readonly sessionId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly output: unknown;
  }): { ok: boolean; dataRefId?: string; code?: string; message?: string } {
    const result = this.dataRefs.register(input);
    if (!result.ok) return { ok: false, code: result.error.code, message: result.error.message };
    return { ok: true, dataRefId: result.ref.id };
  }

  private extractUserText(data: Record<string, unknown>): string | null {
    // Session event data is the UserMessage directly; tolerate `{message}` shape too.
    const message = isRecord(data.content) || Array.isArray(data.content) ? data : isRecord(data.message) ? data.message : null;
    if (!message || !Array.isArray(message.content)) return null;
    const texts: string[] = [];
    for (const block of message.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    }
    return texts.length > 0 ? texts.join('\n').slice(0, 4000) : '';
  }

  private registerDataRefFromEvent(sessionId: string, data: Record<string, unknown>): void {
    const message = isRecord(data.message) ? data.message : null;
    if (!message || message.isError === true) return;
    if (typeof message.toolCallId !== 'string' || message.toolCallId.length === 0) return;
    const call = this.toolCalls.get(`${sessionId}|${message.toolCallId}`);
    if (!call || !this.config.dataRefTools.includes(call.name)) return;
    if (!Array.isArray(message.content)) return;
    const texts: string[] = [];
    for (const block of message.content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    }
    if (texts.length === 0) return;
    let output: unknown;
    try {
      output = JSON.parse(texts.join(''));
    } catch {
      return; // only structured JSON tool outputs become DataRefs
    }
    this.dataRefs.register({ sessionId, toolCallId: message.toolCallId, toolName: call.name, output });
  }

  /** Latest tracked turn number for the session (0 when unknown). */
  getCurrentTurn(sessionId: string): string {
    return String(this.currentTurn.get(sessionId) ?? 0);
  }

  /** Selected profile for a session from its last user message (default explain). */
  profileForSession(sessionId?: string): ProfileName {
    const text = sessionId ? this.lastUserText.get(sessionId) ?? '' : '';
    return selectProfile(text, undefined, { enableWidget: false }).profile;
  }

  /** System-prompt catalog section for the current turn/profile (≤ 8 signatures, ≤ 8 KiB). */
  systemPromptText(sessionId?: string): string {
    if (!this.config.enabled) return '';
    if (sessionId && !this.isEnabledForSession(sessionId)) return '';
    const profile = this.profileForSession(sessionId);
    const doc = catalogDoc(profile, { enableWidget: false });
    const text = [
      'Intelligent UI+ (DSH Web) lets you render durable interactive artifacts with the `ui_render` tool instead of plain Markdown.',
      'Use it for structured/interactive answers (tables, charts, forms, calculators, comparisons, timelines). Ordinary conversation stays plain text.',
      `Current turn profile: ${profile}. Prefer the components below; if you need a component outside this profile, pass a different "profile" hint (explain, data, form, code) or "full" for any of the 14 native components. Chart/Table/Grid need "data"; Form/Choice need "form"; Code needs "code". If a program mixes components from multiple profiles (e.g. Table + Choice/Form), pass "full" on the first call; never pass a profile that omits a component your program uses.`,
      doc.text,
      'When NOT to call ui_render (answer in plain Markdown instead):',
      '- Pure explanations, definitions, prose answers, or requests that say "only in plain text" / "in prose" / "in words".',
      '- Requests to explain in a Markdown table (e.g. "Explain in a Markdown table ...") are plain text: write a GitHub-style pipe table in your reply, never call ui_render.',
      '- Code requests that just ask for a snippet, command, or query (e.g. "Write a Python one-liner", "Give me the SQL query", "Show the Python code"): answer with a Markdown code block, not a Code artifact. Exception: if the request asks for a code panel/card, a copyable panel/card, or line numbers, you MUST call ui_render with the Code component.',
      '- Browser page/image/3D content: HTML/CSS/JS pages, images or photos, 3D scenes, Three.js, WebGL, shader playgrounds. Native UI cannot run them, so explain in plain Markdown (a Markdown code block is fine if code was requested); never wrap them in ui_render (not even a Code panel showing the page code).',
      '- When asked to build a UI and no real data is supplied, use clearly labeled illustrative sample data instead of asking the user a clarifying question first.',
      'ui_render rules:',
      '- Call the `ui_render` tool itself to render; never print the tool arguments or program as JSON/Markdown in your reply.',
      '- Pass a complete program in `program` (OpenUI DSL string or JSON tree). Send the full program on the first call — no empty placeholder Table/Chart/Form waiting for a later call; retry only after `ok:false`. Never emit HTML, JavaScript or CSS in native artifacts.',
      '- Optional args: `placement` ("inline" default, "tail", "document"), `title`, `profile`, `requestId`.',
      '- The program root must be a container (Stack, Grid, Card, Tabs, Accordion); wrap a lone Table, Chart, Code or Text in `Stack([...])`.',
      '- DSL syntax: one statement per line (separate statements with a newline, never `;` — `a = ...; b = ...` parses as one broken statement). Positional args follow the catalog signature, optional props go in one trailing `{ key: value }` object (or `key=value`). Use single-line double-quoted strings with \\n escapes and escaped quotes written once as \\" (not \\\\"); no raw newlines or triple quotes inside strings. Object keys with spaces must be quoted.',
      '- ComponentRef props (`Choice.options`, `Tabs.tabs[].content`, `Accordion.items[].content`) take component references, not plain strings: define nodes like `optA = Text("Book hotel")` and pass `Choice([optA, optB])`, or pass inline calls like `content: Markdown("...")`.',
      '- Chart: `Chart(kind, data, x, series, { title })` where data is an array of row objects like `[{month: "Jan", revenue: 12}]` — not Chart.js `{labels, datasets}`. Omit `dataRef` unless the prompt gives an actual `tool:<callId>`; never pass a title/summary string in the `dataRef` slot. Table: `columns` is an array of column-key strings and `rows` is an array of objects keyed by those columns.',
      '- Use only props declared in the signatures; optional props go in the trailing `{ ... }` object. Do not invent props (e.g. `selectable`, `emptyText`, `placeholder` on Table) or extra positional args. `Choice(options, { multiple, title, name })` takes options only, then named props. A request for a filterable table/grid is just `Table(columns, rows, { caption })` — filtering/sorting are built in; no extra filter widget is required.',
      '- For placement "inline", after a successful call include exactly one closed fenced block labeled iui whose body is only the returned pinned ref, like:',
      '```iui',
      'iui:art_xxx@r1',
      '```',
      'This is mandatory: if ui_render returned ok:true, your final answer MUST include that exact ```iui fence with the returned ref; never invent an artifact id or token, and never write an iui fence when no ui_render call succeeded in this turn. A missing/wrong token falls back to the turn tail.',
      '- If `ui_render` returns ok:false, read `errors`/`fixes`, fix the program and call `ui_render` once more; if it still fails, answer in plain Markdown without an iui fence.',
      '- DataRefs: `@Data("tool:<callId>")` only resolves allowlisted structured tool results from this session. Do not invent DataRef ids.',
      '- Editing: on an <iui-edit> envelope (or a request to change an existing artifact), call `ui_edit` with its artifactId/baseRevision/targets. mode="blocks": one mini program per target, unselected blocks unchanged; "patch": nodeId ops (setProps/insert/move/reorder/delete/duplicate); "program": whole-page rewrite only. Never edit without a baseRevision from the envelope or last tool result.',
      '- Widgets are disabled in this version: never call ui_widget and never output raw HTML.',
    ].join('\n');
    return truncateUtf8(text, MAX_PROMPT_SECTION_BYTES);
  }

  clientUiConfig(sessionId?: string): ClientUiConfig {
    return {
      ...PUBLIC_CLIENT_CONFIG,
      enabled: sessionId ? this.isEnabledForSession(sessionId) : this.config.enabled,
      inline: this.config.inline,
      enableWidget: false,
    };
  }

  // ---------------------------------------------------------------------------
  // ui_render
  // ---------------------------------------------------------------------------

  render(input: RenderInput, exec: RenderExecution): UiRenderResult {
    const sessionId = nonEmptyString(exec.sessionId);
    if (!sessionId) {
      return failure('INVALID_INPUT', 'sessionId is required', { path: 'sessionId', repairHint: 'Call ui_render from a session.' });
    }
    if (!this.isEnabledForSession(sessionId)) {
      return failure('DENIED', 'Intelligent UI+ is turned off for this session; answer in plain text instead.', {
        repairHint: 'Do not call ui_render again in this turn; answer in plain Markdown.',
      });
    }
    if (!isRecord(input)) {
      return failure('INVALID_INPUT', 'ui_render arguments must be an object', { path: 'arguments' });
    }
    if (input.partial === true) {
      return failure('PROGRAM_INVALID', 'partial previews are never persisted; call ui_render with the complete program', {
        path: 'partial', repairHint: 'Finish the program and call ui_render once with the complete source.',
      });
    }

    const toolCallId = nonEmptyString(exec.toolCallId);
    const requestId = nonEmptyString(input.requestId);
    if (input.requestId !== undefined && requestId === null) {
      return failure('INVALID_INPUT', 'requestId must be a non-empty string', { path: 'requestId' });
    }
    const receiptKey = toolCallId ? `tool:${toolCallId}` : requestId ? `request:${requestId}` : null;

    // Idempotent retry: a stored receipt returns the original success without recompiling or committing.
    if (receiptKey) {
      const stored = this.store.getReceipt(sessionId, receiptKey);
      if (isRecord(stored) && stored.ok === true) return stored as unknown as UiRenderSuccess;
    }
    if (requestId) {
      // A requestId already used by an edit/restore/fork cannot be reused for a new render (REQUEST_CONFLICT).
      const used = this.store.getRevisionReceipt(sessionId, `request:${requestId}`)
        ?? this.store.getRevisionReceipt(sessionId, `op:${requestId}`);
      if (used !== undefined) {
        return failure('REQUEST_CONFLICT', `requestId "${requestId}" was already used by a different operation`, {
          path: 'requestId', repairHint: 'Use a fresh requestId for a new render.',
        });
      }
    }

    if (input.program === undefined || input.program === null) {
      return failure('INVALID_INPUT', 'program is required', {
        path: 'program', repairHint: 'Pass a complete DSL string or JSON tree as `program`.',
      });
    }

    const placementRaw = input.placement === undefined ? (this.config.inline ? 'inline' : 'tail') : input.placement;
    if (placementRaw !== 'inline' && placementRaw !== 'tail' && placementRaw !== 'document') {
      return failure('INVALID_INPUT', `invalid placement "${String(placementRaw)}"`, {
        path: 'placement', repairHint: 'Use placement "inline", "tail" or "document".',
      });
    }
    const placement: Placement = placementRaw;
    if (placement === 'inline' && !this.config.inline) {
      return failure('INVALID_INPUT', 'inline placement is disabled by configuration', {
        path: 'placement', repairHint: 'Call ui_render with placement "tail" or "document".',
      });
    }

    const displayModeRaw = input.displayMode === undefined ? 'inline' : input.displayMode;
    if (displayModeRaw !== 'inline' && displayModeRaw !== 'fullscreen') {
      return failure('INVALID_INPUT', `displayMode "${String(displayModeRaw)}" is not available in v0.1`, {
        path: 'displayMode', repairHint: 'Use displayMode "inline" or "fullscreen" (omit for inline).',
      });
    }
    const displayMode: DisplayMode = displayModeRaw;

    const formatRaw = input.format === undefined ? 'auto' : input.format;
    if (formatRaw !== 'dsl' && formatRaw !== 'json' && formatRaw !== 'auto') {
      return failure('INVALID_INPUT', `invalid format "${String(formatRaw)}"`, {
        path: 'format', repairHint: 'Use format "dsl", "json" or "auto" (default).',
      });
    }
    const format: ProgramFormat = formatRaw;

    let explicitProfile: ProfileName | null = null;
    if (input.profile !== undefined) {
      if (!isProfileName(input.profile)) {
        return failure('INVALID_INPUT', `unknown profile "${String(input.profile)}"`, {
          path: 'profile', repairHint: 'Use profile "explain", "data", "form", "code" or "full".',
        });
      }
      if (input.profile === 'widget') {
        return failure('INVALID_INPUT', 'profile "widget" is unavailable while enableWidget is false', {
          path: 'profile', repairHint: 'Use a native profile (explain, data, form, code, full); widgets are off in v0.1.',
        });
      }
      explicitProfile = input.profile;
    }

    const turnId = nonEmptyString(exec.turnId) ?? this.getCurrentTurn(sessionId);
    const turnKey = `${sessionId}|${turnId}`;
    const counters = this.turnCounters.get(turnKey) ?? { total: 0, inline: 0 };
    if (counters.total >= this.config.maxArtifactsPerTurn) {
      return failure('LIMIT_EXCEEDED', `at most ${this.config.maxArtifactsPerTurn} artifacts may be rendered per turn`, {
        repairHint: 'Stop calling ui_render in this turn and summarize in Markdown.',
      });
    }
    if (placement === 'inline' && counters.inline >= this.config.maxInlineArtifactsPerTurn) {
      return failure('LIMIT_EXCEEDED', `at most ${this.config.maxInlineArtifactsPerTurn} inline artifacts may be rendered per turn`, {
        repairHint: 'Use placement "tail" for the remaining artifact or summarize in Markdown.',
      });
    }

    const selectedProfile = explicitProfile ?? this.profileForSession(sessionId);
    const compileOptions: CompileProgramOptions = {
      format,
      profile: selectedProfile,
      enableWidget: false,
      dataRefs: this.dataRefs.idsForSession(sessionId),
      components: NATIVE_COMPONENTS,
    };

    let compiled = compileWithRepair(input.program, compileOptions, exec.repair ?? this.repair);
    let attempts = compiled.attempts;
    let repaired = compiled.repaired === true;
    let profile = compiled.profile;
    // Automatic single profile escalation only when the caller did not choose a profile,
    // and only if the repair callback did not already consume the one-attempt budget.
    if (!compiled.ok && explicitProfile === null && compiled.outsideProfile && compiled.outsideProfile.length > 0
      && compileOptions.profile !== 'full' && attempts === 0) {
      const escalated = compileProgram(input.program, { ...compileOptions, profile: 'full' });
      attempts = 1;
      repaired = escalated.ok;
      profile = 'full';
      compiled = escalated.ok
        ? { ...escalated, attempts, repaired, fallback: undefined }
        : { ...escalated, attempts, repaired, fallback: compiled.fallback };
    }

    if (!compiled.ok || !compiled.program) {
      const errors = compiled.errors ?? [];
      const first = errors[0];
      const code = first?.code ?? 'PROGRAM_INVALID';
      const outsideProfile = compiled.outsideProfile;
      const suggestedProfile = first?.suggestedProfile
        ?? (outsideProfile && outsideProfile.length > 0 ? 'full' : undefined);
      const fixes = [...(compiled.fixes ?? [])];
      const repairHint = outsideProfile && outsideProfile.length > 0
        ? `Component(s) ${outsideProfile.join(', ')} are outside the current profile. Retry once with profile "${suggestedProfile ?? 'full'}" or rewrite using the available components.`
        : 'Fix the reported errors and call ui_render once more with the same artifact intent; if it still fails, answer in plain Markdown without an iui fence.';
      return failure(code, first ? `${first.path ? `${first.path}: ` : ''}${first.message}` : 'program validation failed', {
        errors,
        warnings: compiled.warnings ?? [],
        fixes,
        repairHint,
        attempts,
        fallback: compiled.fallback ?? null,
        ...(outsideProfile && outsideProfile.length > 0 ? { outsideProfile } : {}),
        ...(suggestedProfile ? { suggestedProfile } : {}),
      });
    }

    const program = compiled.program;
    if (compiled.guard?.incomplete) {
      // ParseGuard may auto-close a proven-safe prefix for streaming previews;
      // a final tool render must never persist a truncated/unclosed program.
      const raw = input.program;
      const fallback = compiled.fallback ?? {
        kind: (typeof raw === 'string' && !raw.trimStart().startsWith('{') && !raw.trimStart().startsWith('[') ? 'code-block' : 'json') as 'code-block' | 'json',
        source: typeof raw === 'string' ? raw : JSON.stringify(raw ?? null),
      };
      return failure('PARSE_ERROR', 'program is incomplete or truncated; partial previews are never persisted', {
        path: 'program',
        errors: [{
          code: 'PARSE_ERROR', path: 'program',
          message: 'program appears truncated or has unclosed brackets/strings',
          fix: 'finish the program and call ui_render once with the complete source',
        }],
        warnings: compiled.warnings ?? [],
        fixes: [...(compiled.fixes ?? []), 'complete all statements, brackets and strings before calling ui_render'],
        repairHint: 'The program was truncated or unclosed. Complete it and call ui_render once more; nothing was saved.',
        attempts,
        fallback,
      });
    }
    if (program.kind !== 'catalog') {
      return failure('PROGRAM_INVALID', 'only native catalog programs can be rendered in v0.1', {
        repairHint: 'Use the 14 native components; widgets are disabled in v0.1.',
      });
    }
    const digest = compiled.digest ?? programDigest(program);
    const title = titleFromProgram(program, input.title);
    const artifactId = this.generateArtifactId();
    const revisionReceiptKey = requestId ? `request:${requestId}` : null;
    const beforeSnapshot = this.engine.snapshot();

    let registered: ReturnType<RenderBindingEngine['registerRender']>;
    try {
      registered = this.engine.registerRender({
        sessionId,
        runId: nonEmptyString(exec.runId) ?? `${sessionId}:${turnId}`,
        turnId,
        messageId: exec.messageId ?? null,
        toolCallId,
        artifactId,
        revision: 1,
        placement,
        displayMode,
        ...(requestId ? { requestId } : {}),
      });
    } catch (error) {
      this.engine = RenderBindingEngine.restore(beforeSnapshot);
      return failure('STORAGE_ERROR', `could not register render instance: ${error instanceof Error ? error.message : String(error)}`, {
        repairHint: 'Retry ui_render once.',
      });
    }

    if (!registered.created) {
      // Idempotent engine hit without a persisted receipt (e.g. retry with a new receipt key).
      const instance = registered.instance;
      const success: UiRenderSuccess = {
        ok: true, artifactId: instance.artifactId, revision: instance.revision, widgetId: instance.widgetId,
        placement: instance.placement, displayMode: instance.displayMode, ref: registered.ref, title,
        profile, summary: wireSuccessSummary(registered.ref, instance.placement), digest,
        warnings: compiled.warnings ?? [], attempts,
        ...(repaired ? { repaired: true } : {}),
      };
      return success;
    }

    const instance = registered.instance;
    const ref = registered.ref;
    const success: UiRenderSuccess = {
      ok: true,
      artifactId,
      revision: 1,
      widgetId: instance.widgetId,
      placement,
      displayMode,
      ref,
      title,
      profile,
      summary: wireSuccessSummary(ref, placement),
      digest,
      warnings: compiled.warnings ?? [],
      attempts,
      ...(repaired ? { repaired: true } : {}),
    };

    try {
      const committed = this.store.commitNewArtifact({
        artifactId,
        ownerSessionId: sessionId,
        kind: 'catalog',
        title,
        program,
        digest,
        origin: 'generate',
        ...(requestId ? { requestId } : {}),
        stateSchemaVersion: 1,
        bindingSnapshot: this.engine.snapshot(),
        ...(receiptKey ? { receipt: { sessionId, key: receiptKey, result: success } } : {}),
        ...(revisionReceiptKey ? { revisionReceipt: { sessionId, key: revisionReceiptKey, result: success } } : {}),
        ...(this.crash ? { crash: this.crash } : {}),
      });
      counters.total += 1;
      if (placement === 'inline') counters.inline += 1;
      this.turnCounters.set(turnKey, counters);
      // Initialize the durable business StateBucket with declared defaults; user
      // input is never overwritten because ensure only fills missing keys.
      try {
        this.stateStore.ensureBusinessBucket(committed.artifact, {
          revision: committed.artifact.headRevision,
          defaults: program.state,
          now: this.now(),
        });
      } catch {
        // The artifact itself is committed; the client GET will retry bucket creation.
      }
    } catch (error) {
      this.engine = RenderBindingEngine.restore(beforeSnapshot);
      const code = error instanceof StoreError ? error.code : 'STORAGE_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      return failure(code, `artifact commit failed: ${message}`, {
        repairHint: 'Nothing was persisted. Retry ui_render once.',
        attempts,
      });
    }

    return success;
  }

  private generateArtifactId(): string {
    return this.store.newArtifactId();
  }

  // ---------------------------------------------------------------------------
  // Fence / turnTail / widget payloads
  // ---------------------------------------------------------------------------

  persistBinding(): void {
    this.store.saveBindingSnapshot(this.engine.snapshot());
  }

  resolveFence(request: FenceRequest): FenceResponse {
    const ui = this.clientUiConfig(request.sessionId);
    if (!this.isEnabledForSession(request.sessionId)) return { kind: 'disabled', ui };
    const content = typeof request.content === 'string' ? request.content.slice(0, MAX_FENCE_CONTENT_CHARS) : '';
    const turnId = nonEmptyString(request.turnId) ?? this.getCurrentTurn(request.sessionId);
    const binding = this.engine.handleFence({
      sessionId: request.sessionId,
      turnId,
      messageId: request.messageId ?? null,
      ...(request.instanceKey ? { instanceKey: request.instanceKey } : {}),
      ...(typeof request.fenceIndex === 'number' ? { fenceIndex: request.fenceIndex } : {}),
      sessionWide: true,
    }, content);
    this.persistBinding();
    if (binding.kind === 'mount' || binding.kind === 'pointer') {
      const widget = this.buildWidgetPayload(binding.widgetId, request.sessionId);
      if (!widget) {
        return {
          kind: 'unavailable', widgetId: binding.widgetId,
          reason: 'artifact or revision is unavailable', ui,
        };
      }
      return {
        kind: binding.kind,
        widgetId: binding.widgetId,
        widget,
        placement: binding.instance.placement,
        mount: binding.mount.kind,
        ...(binding.kind === 'pointer' ? { reason: binding.reason } : {}),
        ui,
      };
    }
    if (binding.kind === 'hint') {
      return {
        kind: 'hint', widgetId: binding.widgetId, placement: binding.placement, ui,
      };
    }
    return { kind: 'invalid-token', reason: binding.reason, ui };
  }

  resolveTurnTail(request: TurnTailRequest): TurnTailResponse {
    const ui = this.clientUiConfig(request.sessionId);
    if (!this.isEnabledForSession(request.sessionId)) return { entries: [], ui };
    const turnId = nonEmptyString(request.turnId);
    if (!turnId) return { entries: [], ui };
    const result = this.engine.handleTurnTail({ sessionId: request.sessionId, turnId });
    this.persistBinding();
    const entries: TurnTailEntryWire[] = [];
    for (const entry of result.entries) {
      const widget = this.buildWidgetPayload(entry.widgetId, request.sessionId);
      entries.push({
        kind: entry.kind,
        widgetId: entry.widgetId,
        ...(widget ? { widget } : {}),
        mount: entry.mount.kind,
        ...(entry.kind === 'fallback' ? { reason: entry.reason } : {}),
      });
    }
    return { entries, ui };
  }

  /** Session-scoped widget fetch (remount after reload/collapse reopen). */
  getWidget(widgetId: string, sessionId: string): { ok: true; widget: WidgetPayload } | { ok: false; error: WireError } {
    if (!widgetId || !sessionId) return { ok: false, error: { code: 'INVALID_INPUT', message: 'widgetId and sessionId are required' } };
    const instance = this.engine.getInstance(widgetId);
    if (!instance) return { ok: false, error: { code: 'TARGET_STALE', message: 'widget instance is not mounted' } };
    if (instance.sessionId !== sessionId) {
      return { ok: false, error: { code: 'DENIED', message: 'widget belongs to another session' } };
    }
    if (!this.isEnabledForSession(sessionId)) {
      return { ok: false, error: { code: 'DENIED', message: 'Intelligent UI+ is turned off for this session' } };
    }
    const widget = this.buildWidgetPayload(widgetId, sessionId);
    if (!widget) return { ok: false, error: { code: 'TARGET_STALE', message: 'artifact or revision is unavailable' } };
    return { ok: true, widget };
  }

  buildWidgetPayload(widgetId: string, sessionId: string): WidgetPayload | null {
    const instance = this.engine.getInstance(widgetId);
    if (!instance || instance.sessionId !== sessionId) return null;
    const artifact = this.store.getArtifact(instance.artifactId);
    if (!artifact || artifact.ownerSessionId !== sessionId) return null;
    const revision = this.store.getRevision(artifact.id, instance.revision);
    if (!revision) return null;
    const program = revision.program;
    if (program.kind !== 'catalog') return null;
    const head = this.store.getRevision(artifact.id, artifact.headRevision);
    const headProgram = head && head.program.kind === 'catalog' ? head.program : program;
    let state: StateBucket | null = null;
    try {
      const ensured = this.stateStore.ensureBusinessBucket(artifact, {
        revision: artifact.headRevision,
        stateSchemaVersion: head ? head.stateSchemaVersion : revision.stateSchemaVersion,
        defaults: headProgram.state,
        now: this.now(),
      });
      state = ensured.ok ? ensured.bucket : null;
    } catch {
      state = null;
    }
    const dataRefs: Record<string, WireDataRef> = {};
    for (const id of collectProgramDataRefs(program)) {
      const resolved = this.dataRefs.dataFor({ id, sessionId, artifactId: artifact.id, now: this.now() });
      if (!resolved.ok) continue;
      dataRefs[id] = { id, columns: resolved.ref.columns, rows: resolved.ref.rows, readOnly: true };
    }
    const { program: _program, ...revisionMeta } = revision;
    const wireRevision = revisionMeta as WireRevision;
    return {
      widgetId: instance.widgetId,
      ref: formatPinnedRef(instance.artifactId, instance.revision),
      instance,
      artifact,
      revision: wireRevision,
      program,
      state,
      dataRefs,
      ui: this.clientUiConfig(sessionId),
    };
  }

  // ---------------------------------------------------------------------------
  // StateBucket routes
  // ---------------------------------------------------------------------------

  requireOwnedArtifact(sessionId: string, artifactId: string):
    { ok: true; artifact: NonNullable<ReturnType<ArtifactStore['getArtifact']>> } | { ok: false; error: WireError } {
    if (!nonEmptyString(sessionId)) return { ok: false, error: { code: 'INVALID_INPUT', message: 'sessionId is required' } };
    if (!nonEmptyString(artifactId)) return { ok: false, error: { code: 'INVALID_INPUT', message: 'artifactId is required', path: 'artifactId' } };
    const artifact = this.store.getArtifact(artifactId);
    if (!artifact) return { ok: false, error: { code: 'ARTIFACT_NOT_FOUND', message: `artifact ${artifactId} not found` } };
    if (artifact.ownerSessionId !== sessionId) {
      return { ok: false, error: { code: 'DENIED', message: 'artifact belongs to another session' } };
    }
    return { ok: true, artifact };
  }

  private requireOwnedWidget(sessionId: string, artifactId: string, widgetId: unknown):
    { ok: true; revisionBase: number } | { ok: false; error: WireError } {
    if (typeof widgetId !== 'string' || widgetId.length === 0) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'widgetId is required for instance-scoped state', path: 'widgetId' } };
    }
    const instance = this.engine.getInstance(widgetId);
    if (!instance) return { ok: false, error: { code: 'TARGET_STALE', message: 'widget instance is not mounted' } };
    if (instance.sessionId !== sessionId) {
      return { ok: false, error: { code: 'DENIED', message: 'widget belongs to another session' } };
    }
    if (instance.artifactId !== artifactId) {
      return { ok: false, error: { code: 'TARGET_MISMATCH', message: 'widget does not belong to this artifact' } };
    }
    return { ok: true, revisionBase: instance.revision };
  }

  private defaultsForArtifact(artifact: { id: string; headRevision: number }): Readonly<Record<string, unknown>> | undefined {
    const revision = this.store.getRevision(artifact.id, artifact.headRevision);
    return revision && revision.program.kind === 'catalog' ? revision.program.state : undefined;
  }

  /** State schema version declared by the artifact's head revision (business state follows the head). */
  private stateSchemaVersionForArtifact(artifact: { id: string; headRevision: number }): number {
    const revision = this.store.getRevision(artifact.id, artifact.headRevision);
    return revision ? revision.stateSchemaVersion : 1;
  }

  getState(request: StateGetRequest): StateResponse {
    const owned = this.requireOwnedArtifact(request.sessionId, request.artifactId);
    if (!owned.ok) return { ok: false, error: owned.error };
    const stateClass: StateClass = request.stateClass ?? 'business';
    if (!isStateClass(stateClass)) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: `unknown stateClass "${String(stateClass)}"`, path: 'stateClass' } };
    }
    const now = this.now();
    if (stateClass === 'business') {
      const result = this.stateStore.ensureBusinessBucket(owned.artifact, {
        revision: owned.artifact.headRevision,
        stateSchemaVersion: this.stateSchemaVersionForArtifact(owned.artifact),
        defaults: this.defaultsForArtifact(owned.artifact),
        now,
      });
      return result.ok ? { ok: true, bucket: result.bucket } : { ok: false, error: wireErrorFromState(result.error) };
    }
    const widget = this.requireOwnedWidget(request.sessionId, request.artifactId, request.widgetId);
    if (!widget.ok) return { ok: false, error: widget.error };
    const result = this.stateStore.ensureMemoryBucket({
      stateClass,
      artifactId: owned.artifact.id,
      scope: 'instance',
      scopeId: request.widgetId as string,
      revisionBase: widget.revisionBase,
      defaults: this.defaultsForArtifact(owned.artifact),
      now,
    });
    return result.ok ? { ok: true, bucket: result.bucket } : { ok: false, error: wireErrorFromState(result.error) };
  }

  patchState(request: StatePatchRequest): StateResponse {
    const owned = this.requireOwnedArtifact(request.sessionId, request.artifactId);
    if (!owned.ok) return { ok: false, error: owned.error };
    const stateClass: StateClass = request.stateClass ?? 'business';
    if (!isStateClass(stateClass)) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: `unknown stateClass "${String(stateClass)}"`, path: 'stateClass' } };
    }
    if (!isRecord(request.patch)) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'state patch must be an object', path: 'patch' } };
    }
    if (!Number.isInteger(request.stateVersion) || request.stateVersion < 0) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'stateVersion must be a non-negative integer', path: 'stateVersion' } };
    }
    if (!Number.isInteger(request.revisionBase) || request.revisionBase < 1) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'revisionBase must be a positive integer', path: 'revisionBase' } };
    }
    // Normalize keys early so diagnostics are stable; core validates values again.
    for (const key of Object.keys(request.patch)) {
      if (!normalizeStateKey(key)) {
        return { ok: false, error: { code: 'INVALID_INPUT', message: `invalid state key "${key}"`, path: `patch.${key}` } };
      }
    }
    const now = this.now();
    const defaults = this.defaultsForArtifact(owned.artifact);

    if (stateClass === 'business') {
      const ensured = this.stateStore.ensureBusinessBucket(owned.artifact, {
        revision: owned.artifact.headRevision,
        stateSchemaVersion: this.stateSchemaVersionForArtifact(owned.artifact),
        defaults,
        now,
      });
      if (!ensured.ok) return { ok: false, error: wireErrorFromState(ensured.error) };
      const patched = this.stateStore.patchBucket({
        stateClass: 'business',
        artifactId: owned.artifact.id,
        scope: 'artifact',
        scopeId: owned.artifact.id,
        patch: request.patch,
        stateVersion: request.stateVersion,
        revisionBase: request.revisionBase,
        defaults,
        now,
      });
      return patched.ok ? { ok: true, bucket: patched.bucket } : { ok: false, error: wireErrorFromState(patched.error) };
    }

    const widget = this.requireOwnedWidget(request.sessionId, request.artifactId, request.widgetId);
    if (!widget.ok) return { ok: false, error: widget.error };
    const ensured = this.stateStore.ensureMemoryBucket({
      stateClass,
      artifactId: owned.artifact.id,
      scope: 'instance',
      scopeId: request.widgetId as string,
      revisionBase: widget.revisionBase,
      defaults,
      now,
    });
    if (!ensured.ok) return { ok: false, error: wireErrorFromState(ensured.error) };
    const patched = this.stateStore.patchBucket({
      stateClass,
      artifactId: owned.artifact.id,
      scope: 'instance',
      scopeId: request.widgetId as string,
      patch: request.patch,
      stateVersion: request.stateVersion,
      revisionBase: request.revisionBase,
      defaults,
      now,
    });
    return patched.ok ? { ok: true, bucket: patched.bucket } : { ok: false, error: wireErrorFromState(patched.error) };
  }

  // ---------------------------------------------------------------------------
  // Outbound bridge intents (native confirmation enforced)
  // ---------------------------------------------------------------------------

  async submitIntent(request: IntentRequest): Promise<IntentResponse> {
    if (!isRecord(request)) return { ok: false, error: { code: 'INVALID_INPUT', message: 'intent body must be an object' } };
    if (request.kind !== 'prompt.send' && request.kind !== 'action.invoke') {
      return { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: `intent "${String(request.kind)}" is handled locally by the native bridge` } };
    }
    const owned = this.requireOwnedArtifact(request.sessionId, request.artifactId);
    if (!owned.ok) return { ok: false, error: owned.error };
    const widget = this.requireOwnedWidget(request.sessionId, request.artifactId, request.widgetId);
    if (!widget.ok) return { ok: false, error: widget.error };
    if (!this.isEnabledForSession(request.sessionId)) {
      return { ok: false, error: { code: 'DENIED', message: 'Intelligent UI+ is turned off for this session' } };
    }
    if (request.confirmed !== true) {
      return { ok: false, error: { code: 'DENIED', message: 'native confirmation is required before sending an intent' } };
    }
    let text = typeof request.text === 'string' ? request.text.trim() : '';
    if (request.kind === 'prompt.send') {
      if (text.length === 0) return { ok: false, error: { code: 'INVALID_INPUT', message: 'prompt text is required', path: 'text' } };
    } else {
      const actionId = typeof request.actionId === 'string' ? request.actionId : '';
      if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(actionId)) {
        return { ok: false, error: { code: 'ACTION_UNKNOWN', message: 'actionId is missing or invalid', path: 'actionId' } };
      }
      if (text.length === 0) text = `Run action "${actionId}"`;
    }
    if (text.length > this.config.maxPromptChars) {
      return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `prompt is ${text.length} chars (max ${this.config.maxPromptChars})`, path: 'text' } };
    }
    const now = this.now();
    const windowStart = now - this.config.rateLimitWindowMs;
    const key = `${request.sessionId}|${request.widgetId}`;
    const recent = (this.intentRate.get(key) ?? []).filter(time => time > windowStart);
    if (recent.length >= this.config.maxActionsPerWindow) {
      return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: 'too many bridge actions; wait before trying again' } };
    }
    let delivered = false;
    try {
      delivered = (await this.dispatchPrompt?.(request.sessionId, text, {
        artifactId: request.artifactId, widgetId: request.widgetId, kind: request.kind,
      })) === true;
    } catch {
      delivered = false;
    }
    if (!delivered) {
      return { ok: false, error: { code: 'TARGET_STALE', message: 'no live agent is available to receive this prompt' } };
    }
    recent.push(now);
    this.intentRate.set(key, recent);
    if (this.intentRate.size > MAX_BRIDGE_ACTIONS_WINDOW) {
      const first = this.intentRate.keys().next().value;
      if (first !== undefined) this.intentRate.delete(first);
    }
    return { ok: true, status: 'dispatched' };
  }

  // ---------------------------------------------------------------------------
  // M2: editing and version management (delegates to ./versioning)
  // ---------------------------------------------------------------------------

  private host(): IuiHost {
    return {
      store: this.store,
      stateStore: this.stateStore,
      bindingEngine: this.engine,
      now: this.now,
      crash: this.crash,
      isEnabledForSession: (sessionId) => this.isEnabledForSession(sessionId),
      clientUiConfig: (sessionId) => this.clientUiConfig(sessionId),
      requireOwnedArtifact: (sessionId, artifactId) => this.requireOwnedArtifact(sessionId, artifactId),
      buildWidgetPayload: (widgetId, sessionId) => this.buildWidgetPayload(widgetId, sessionId),
      persistBinding: () => this.persistBinding(),
      dataRefIdsForSession: (sessionId) => this.dataRefs.idsForSession(sessionId),
      resolveDataRefForExport: (id, sessionId, artifactId) => {
        const resolved = this.dataRefs.dataFor({ id, sessionId, artifactId, now: this.now() });
        return resolved.ok ? { id, columns: resolved.ref.columns, rows: resolved.ref.rows, readOnly: true } : null;
      },
    };
  }

  /** `POST /api/iui-plus/export`: local HTML/JSON/Markdown export (no remote calls). */
  exportArtifact(raw: unknown): ExportResponse | { readonly ok: false; readonly error: WireError } {
    return exportArtifact(this.host(), raw);
  }

  /** `POST /api/iui-plus/artifact/structure`: zero-model deterministic structure edit. */
  structureArtifact(raw: unknown): RevisionMutationResult {
    return structureArtifact(this.host(), raw);
  }

  /** `POST /api/iui-plus/artifact/edit` (Host editor path; same rules as `ui_edit`). */
  editArtifact(raw: unknown): RevisionMutationResult {
    return editArtifact(this.host(), raw);
  }

  /** `ui_edit` model tool: same rules as `editArtifact`, sessionId comes from the tool execution context. */
  applyEditTool(input: unknown, exec: { readonly sessionId: string; readonly toolCallId?: string | null }): UiEditResult {
    const sessionId = nonEmptyString(exec.sessionId);
    if (!sessionId) {
      const missing: UiEditResult = {
        ok: false,
        error: { code: 'INVALID_INPUT', message: 'ui_edit requires a session identity' },
        errors: [{ code: 'INVALID_INPUT', path: 'session', message: 'missing agent/session identity' }],
        warnings: [], fixes: [], repairHint: 'Call ui_edit from an active session.',
      };
      return missing;
    }
    if (!this.isEnabledForSession(sessionId)) {
      return {
        ok: false,
        error: { code: 'DENIED', message: 'Intelligent UI+ is turned off for this session' },
        errors: [], warnings: [], fixes: [], repairHint: 'Answer in plain Markdown without editing artifacts.',
      };
    }
    const raw = isRecord(input) ? input : {};
    const mode = raw.mode === 'program' || raw.mode === 'patch' || raw.mode === 'blocks' ? raw.mode : 'blocks';
    // The tool call id makes retries of the same call idempotent even without requestId.
    const requestId = nonEmptyString(raw.requestId) ?? (nonEmptyString(exec.toolCallId) ? `tool:${exec.toolCallId}` : undefined);
    const result = this.editArtifact({ ...raw, ...(requestId ? { requestId } : {}), sessionId });
    return toUiEditResult(result, mode, requestId);
  }

  /** `POST /api/iui-plus/artifact/restore`: append a new revision copying an old one. */
  restoreArtifact(raw: unknown): RevisionMutationResult {
    return restoreArtifact(this.host(), raw);
  }

  /** `POST /api/iui-plus/artifact/fork`: create a NEW artifact from a source revision; source untouched. */
  forkArtifact(raw: unknown): RevisionMutationResult {
    return forkArtifact(this.host(), raw);
  }

  /** `GET /api/iui-plus/artifact/revisions`: revision history metadata (newest first). */
  listArtifactRevisions(sessionId: string, artifactId: string): RevisionsResponse | RevisionMutationResult {
    return listArtifactRevisions(this.host(), sessionId, artifactId);
  }

  /** `GET /api/iui-plus/artifact/diff`: structural diff keyed by nodeId. */
  diffArtifact(query: { sessionId: string; artifactId: string; from: number; to: number }): DiffResponse | RevisionMutationResult {
    return diffArtifact(this.host(), query);
  }

  stats(): IuiServiceStats {
    const storeStats = this.store.stats();
    return {
      artifacts: storeStats.artifacts,
      revisions: storeStats.revisions,
      instances: this.engine.listInstances().length,
      dataRefs: this.dataRefs.size(),
    };
  }
}

/** Create a fresh unique prompt message id without importing the DSH LLM runtime package. */
export function newMessageId(): string {
  return randomUUID();
}

/** Create a fresh unique prompt request id for the DSH session-controller dispatch path. */
export function newPromptRequestId(): string {
  return `iui-bridge-${randomUUID()}`;
}

/** Random default artifact id suffix helper (Host tool tests / isolated runs). */
export function defaultArtifactIdGenerator(): () => string {
  return () => `art_${randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`;
}

export type { Diagnostic };
