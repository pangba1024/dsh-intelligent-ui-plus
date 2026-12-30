/**
 * Host half of dsh-intelligent-ui-plus (IUI+), M1 Preview.
 *
 * Registers with DSH Web:
 * - the `ui_render` and `ui_edit` tools (plain JSON Schema parameters; `ui_widget`
 *   is never registered or exposed while the widget channel is off);
 * - the system-prompt catalog section (≤ 8 signatures per profile, ≤ 8 KiB);
 * - owner-only `/api/iui-plus/*` routes for fences, turn tails, state and
 *   confirmed bridge intents;
 * - the optional `/ui [on|off]` command;
 * - session event tracking for turn numbers, profile selection and structured
 *   tool results as read-only DataRefs.
 */
import Schema from '@deepseek-ai/schemastery';
import { PLUGIN_NAME } from './shared/constants';
import { ROUTE_PREFIX } from './shared/wire';
import { IuiService, newMessageId, newPromptRequestId, type IuiServiceOptions } from './bridge/service';
import { createWebHandler } from './bridge/routes';
import { createEditTool, createRenderTool } from './bridge/tool';
import { DEFAULT_IUI_CONFIG } from './shared/config';

export const name = PLUGIN_NAME;

/** DSH services used by the Host plugin (verified against the read-only reference checkout). */
export const inject: string[] = ['tools', 'systemPrompt', 'webServer'];

export const Config = Schema.object({
  enabled: Schema.boolean()
    .default(DEFAULT_IUI_CONFIG.enabled)
    .description('Enable Intelligent UI+ for new sessions.'),
  inline: Schema.boolean()
    .default(DEFAULT_IUI_CONFIG.inline)
    .description('Allow inline artifacts (`iui` fences) in ordinary answers.'),
  enableWidget: Schema.boolean()
    .default(false)
    .description('Reserved Widget channel switch. v0.1 keeps widgets Off regardless and never registers ui_widget.'),
  dataRefTools: Schema.array(Schema.string())
    .default([])
    .description('Allowlist of tool names whose structured JSON results may become read-only DataRefs.'),
  storagePath: Schema.string()
    .default('')
    .description('Optional SQLite path override; defaults to <DSH_HOME>/iui-plus/iui-plus.sqlite.'),
  dataRefTtlMs: Schema.number()
    .default(DEFAULT_IUI_CONFIG.dataRefTtlMs)
    .description('DataRef lifetime in milliseconds.'),
  maxArtifactsPerTurn: Schema.number()
    .default(DEFAULT_IUI_CONFIG.maxArtifactsPerTurn)
    .description('Maximum primary artifacts rendered per turn.'),
  maxInlineArtifactsPerTurn: Schema.number()
    .default(DEFAULT_IUI_CONFIG.maxInlineArtifactsPerTurn)
    .description('Maximum inline artifacts rendered per turn.'),
  maxPromptChars: Schema.number()
    .default(DEFAULT_IUI_CONFIG.maxPromptChars)
    .description('Maximum characters accepted from a confirmed prompt.send intent.'),
  maxActionsPerWindow: Schema.number()
    .default(DEFAULT_IUI_CONFIG.maxActionsPerWindow)
    .description('Maximum confirmed bridge intents per widget per rate window.'),
  rateLimitWindowMs: Schema.number()
    .default(DEFAULT_IUI_CONFIG.rateLimitWindowMs)
    .description('Bridge intent rate-limit window in milliseconds.'),
});

/** Minimal structural shapes for the DSH Host APIs we call (checked in the reference checkout). */
interface HostContextLike {
  readonly tools?: {
    register?(definition: unknown): unknown;
  };
  readonly systemPrompt?: {
    section(definition: {
      name: string;
      order: number;
      text: string | ((context: { session?: { id?: unknown } }) => string);
      retirement?: string;
      interpolate?: boolean;
    }): unknown;
    getSectionOrder?: (name: string) => number;
  };
  readonly webServer?: {
    register(route: {
      kind: 'exact' | 'prefix';
      path: string;
      auth: 'required';
      handler: (req: unknown, res: unknown, peer?: unknown) => void | Promise<void>;
    }): unknown;
  };
  readonly agents?: {
    get?(sessionId: string): { followup?(message: unknown): void } | undefined;
    list?(): readonly unknown[];
  };
  /**
   * DSH Web session controller (`sessionController` service). Its `prompt`
   * resolves (and resumes when cold) the Session's Agent before admitting a
   * user prompt — the same path the Web composer uses. Structural shape only:
   * the reference package is not a dependency of this plugin.
   */
  readonly sessionController?: {
    prompt?(request: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly mode: 'queue' | 'steer';
      readonly content: readonly { readonly type: 'text'; readonly text: string }[];
    }, signal: AbortSignal): Promise<unknown>;
  };
  readonly get?: (name: string) => unknown;
  readonly effect?: (fn: () => unknown, label?: string) => unknown;
  readonly on?: (
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: { global?: boolean; prepend?: boolean },
  ) => unknown;
  readonly inject?: (deps: string[], callback: (ctx: HostContextLike) => void) => unknown;
}

/**
 * Look up a DSH service without depending on it in `inject`. Cordis throws when
 * a plugin reads an undeclared service as a property (`ctx.sessionController`),
 * so `ctx.get(name)` is the supported lookup; plain property access remains a
 * fallback for unit-test doubles that provide services directly.
 */
function lookupService(ctx: HostContextLike, name: string): unknown {
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get(name);
      if (service !== undefined) return service;
    } catch { /* service unavailable */ }
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

function createService(ctx: HostContextLike, config: Partial<import('./shared/config').IuiPluginConfig>): IuiService {
  const resolveAgents = () => lookupService(ctx, 'agents') as HostContextLike['agents'];
  const resolveSessionController = () => lookupService(ctx, 'sessionController') as HostContextLike['sessionController'];
  const options: IuiServiceOptions = {
    // Widget channel is fail-closed in v0.1 regardless of the config flag.
    config: { ...config, enableWidget: false },
    dispatchPrompt: async (sessionId, text) => {
      // Preferred path (real DSH Web): the session controller resolves the live
      // Agent or resumes a cold Session (reference `SessionController.prompt` →
      // `resolveAgent` → `commands.prompt`), then admits the prompt through the
      // same inbox path as the Web composer. A session that is not currently
      // open in the browser has no live Agent in `ctx.agents`, so this resume
      // step is required for bridge prompts from a reopened/background session.
      let controller: HostContextLike['sessionController'];
      try {
        controller = resolveSessionController();
      } catch {
        return false;
      }
      if (controller && typeof controller.prompt === 'function') {
        try {
          await controller.prompt({
            requestId: newPromptRequestId(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          }, new AbortController().signal);
          return true;
        } catch {
          return false;
        }
      }
      // Fallback for hosts without the session-controller service (and unit
      // test doubles): deliver to a live Agent directly.
      let agents: HostContextLike['agents'];
      try {
        agents = resolveAgents();
      } catch {
        return false;
      }
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
      if (!agent || typeof agent.followup !== 'function') return false;
      try {
        // DSH's Agent.followup takes a UserMessage; construct its plain durable shape
        // (id/role/content/source) without importing the LLM runtime package.
        agent.followup({
          id: newMessageId(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        });
        return true;
      } catch {
        return false;
      }
    },
  };
  return new IuiService(options);
}

/** Marker inside an `<iui-edit>` envelope user message (composed by the Web editor). */
const EDIT_ENVELOPE_MARKER = '<iui-edit>';


/** Minimal structural shape of a DSH Agent used for per-agent tool gating. */
interface AgentLike {
  readonly ctx?: {
    readonly tools?: {
      /**
       * Reference `@deepseek-ai/dsh-tools` `ToolsService.restrict(filter)` on the
       * agent-scoped context (`agent.ctx.tools.restrict` mirrors timeline
       * `guidance.ts:167`): it denies inherited tools for this agent's scope only and
       * returns the exact disposer that lifts the restriction.
       */
      restrict?(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void;
    };
  };
}

/**
 * The `ui_edit` tool is offered on edit turns only: on ordinary turns the model
 * sees `ui_render` alone (an extra tool schema competes with routing and
 * first-pass validity). A turn is an edit turn when the user message that
 * starts it carries an `<iui-edit>` envelope; `ui_edit` stays offered on every
 * follow-up step of that turn and is masked again on the next turn.
 *
 * Reference contract (read-only checkout `5cbf6b8d61`):
 * - `ReactLoopInbox.claim()` (`packages/core/agent-loop/src/inbox.ts:201-206`)
 *   emits `agent/inbox/claimed` synchronously, and `ReactLoopAgent.preStep()`
 *   (`agent.ts:286-296`) claims the step's messages before
 *   `ToolStep.capture(this.loopCtx.tools, this)` and `systemPrompt.assemble(...)`.
 *   Toggling the mask from that listener therefore applies to the step about to
 *   be captured (toggling in `agent/pre-step` would be one step late).
 * - Restrictions are per agent: `agent.ctx.tools.restrict({ deny })` adds a layer
 *   to that agent's scope (`packages/core/tools/src/index.ts:273-296`, `visible()`).
 *   A restriction on the plugin's own scope does not reach unrelated agents.
 * - `agent/created` / `agent/disposed` are the agent lifecycle edges; agents that
 *   were alive before this plugin loaded are masked via `agents.list()`.
 */
function installEditToolGating(host: HostContextLike, editToolName: string): void {
  if (typeof host.on !== 'function') return;
  interface GatingState { allowed: boolean; turn?: number; dispose?: () => void }
  const masks = new Map<object, GatingState>();
  const globalOptions = { global: true };
  const isEditEnvelope = (message: unknown): boolean => {
    if (!message || typeof message !== 'object') return false;
    const record = message as { role?: unknown; content?: unknown };
    if (record.role !== 'user' || !Array.isArray(record.content)) return false;
    return record.content.some((block) => block && typeof block === 'object'
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string'
      && (block as { text: string }).text.includes(EDIT_ENVELOPE_MARKER));
  };
  // Only user-authored messages decide the mask; injected runtime context, tool
  // notices and other host messages never toggle tool visibility.
  const isUserAuthored = (message: unknown): boolean => {
    if (!message || typeof message !== 'object') return false;
    const record = message as { role?: unknown; source?: unknown };
    if (record.role !== 'user') return false;
    const source = record.source;
    if (source === undefined || source === null || typeof source !== 'object') return true;
    const kind = (source as { kind?: unknown }).kind;
    return kind === undefined || kind === 'user';
  };
  const stateFor = (agent: object): GatingState => {
    let state = masks.get(agent);
    if (!state) {
      state = { allowed: false };
      masks.set(agent, state);
    }
    return state;
  };
  const release = (state: GatingState): void => {
    const dispose = state.dispose;
    state.dispose = undefined;
    if (!dispose) return;
    try { dispose(); } catch { /* mask already lifted or agent scope gone */ }
  };
  const mask = (agent: object, state: GatingState): void => {
    if (state.allowed || state.dispose !== undefined) return;
    try {
      const tools = (agent as AgentLike).ctx?.tools;
      if (!tools || typeof tools.restrict !== 'function') return;
      const dispose = tools.restrict({ deny: [editToolName] });
      // A reentrant listener may have flipped the state while restrict() ran.
      if (state.allowed || masks.get(agent) !== state) {
        try { if (typeof dispose === 'function') dispose(); } catch { /* ignore */ }
        return;
      }
      state.dispose = dispose;
    } catch {
      // Agent scope is disposed or the tools service is unavailable: leave tools visible.
    }
  };
  const settle = (agent: object, allowed: boolean): void => {
    const state = stateFor(agent);
    state.allowed = allowed;
    if (allowed) release(state);
    else mask(agent, state);
  };
  host.on('agent/created', (payload: unknown) => {
    const agent = (payload as { agent?: unknown } | undefined)?.agent;
    if (!agent || typeof agent !== 'object') return;
    const state = stateFor(agent);
    state.allowed = false;
    state.turn = undefined;
    release(state);
    mask(agent, state);
  }, globalOptions);
  host.on('agent/disposed', (payload: unknown) => {
    const agent = (payload as { agent?: unknown } | undefined)?.agent;
    if (!agent || typeof agent !== 'object') return;
    const state = masks.get(agent);
    masks.delete(agent);
    if (state) {
      state.allowed = false;
      release(state);
    }
  }, globalOptions);
  host.on('agent/inbox/claimed', (payload: unknown) => {
    const record = (payload ?? {}) as { agent?: unknown; message?: unknown; turn?: unknown };
    const agent = record.agent;
    if (!agent || typeof agent !== 'object') return;
    const state = stateFor(agent);
    // A new turn starts masked; only an envelope-bearing user message lifts the mask.
    if (typeof record.turn === 'number' && state.turn !== record.turn) {
      state.turn = record.turn;
      state.allowed = false;
      mask(agent, state);
    }
    if (!isUserAuthored(record.message)) return;
    settle(agent, isEditEnvelope(record.message));
  }, globalOptions);
  // Agents alive before this plugin loaded never emit `agent/created`.
  try {
    const agents = lookupService(host, 'agents') as { list?(): readonly unknown[] } | undefined;
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list()) {
        if (agent && typeof agent === 'object') settle(agent, false);
      }
    }
  } catch { /* agents service not composed */ }
  if (typeof host.effect === 'function') {
    host.effect(() => () => {
      for (const state of masks.values()) {
        state.allowed = false;
        release(state);
      }
      masks.clear();
    }, 'iui-plus: ui_edit gating');
  }
}

/**
 * Mount the Host plugin into a DSH Web context.
 * @param ctx DSH plugin context (tools, systemPrompt, webServer, agents).
 * @param config Resolved plugin configuration.
 */
export function apply(ctx: unknown, config: Partial<import('./shared/config').IuiPluginConfig> = {}): void {
  const host = ctx as HostContextLike;
  const service = createService(host, config ?? {});

  // 1. ui_render + ui_edit tools (never ui_widget while the widget channel is off).
  //    ui_edit is offered to the model only on turns whose user message carries an
  //    `<iui-edit>` envelope; ordinary turns expose ui_render alone.
  const editTool = createEditTool(service);
  const registerTool = host.tools?.register;
  if (host.tools && typeof registerTool === 'function') {
    registerTool.call(host.tools, createRenderTool(service));
    registerTool.call(host.tools, editTool);
    installEditToolGating(host, editTool.name);
  }

  // 2. System prompt catalog section (dynamic by session/profile; ≤8 signatures, ≤8 KiB).
  if (host.systemPrompt && typeof host.systemPrompt.section === 'function') {
    let order = 2950;
    try {
      const base = host.systemPrompt.getSectionOrder?.('TOOL_REPORT');
      if (typeof base === 'number' && Number.isFinite(base)) order = base + 50;
    } catch {
      // fall back to a fixed order near other tool sections
    }
    host.systemPrompt.section({
      name: 'tool:ui_render',
      order,
      interpolate: false,
      text: (context) => service.systemPromptText(typeof context?.session?.id === 'string' ? context.session.id : undefined),
      retirement: 'The ui_render tool is no longer available. Do not emit iui fences.',
    });
  }

  // 3. Owner-only HTTP routes.
  if (host.webServer && typeof host.webServer.register === 'function') {
    const handler = createWebHandler(service);
    const register = () => host.webServer!.register({
      kind: 'prefix',
      path: ROUTE_PREFIX.replace(/\/$/, ''),
      auth: 'required',
      handler: handler as unknown as (req: unknown, res: unknown, peer?: unknown) => Promise<void>,
    });
    if (typeof host.effect === 'function') host.effect(register, 'iui-plus: /api/iui-plus routes');
    else register();
  }

  // 4. Session events: turns, user messages (profile routing), tool calls/results (DataRefs).
  if (typeof host.on === 'function') {
    host.on('session/event', (session, event) => {
      try {
        const sessionId = session && typeof session === 'object' && typeof (session as { id?: unknown }).id === 'string'
          ? (session as { id: string }).id
          : '';
        if (sessionId) service.handleSessionEvent(sessionId, event as Record<string, unknown>);
      } catch {
        // Event tracking must never break the session stream.
      }
    });
  }

  // 5. `/ui [on|off]` command when a command registry is composed.
  if (typeof host.inject === 'function') {
    host.inject(['commands'], (commandCtx) => {
      const commands = (commandCtx as unknown as { commands?: { register(definition: unknown): unknown } }).commands;
      if (!commands || typeof commands.register !== 'function') return;
      commands.register({
        definitionId: PLUGIN_NAME,
        name: 'ui',
        description: 'Turn Intelligent UI+ rendering on or off for this session',
        input: { hint: '[on|off]', attachments: false },
        handler: (invocation: { agent?: { id?: unknown }; rawInput?: unknown }) => {
          const sessionId = typeof invocation?.agent?.id === 'string' ? invocation.agent.id : '';
          if (!sessionId) return { kind: 'error', text: 'No active session for /ui.' };
          return service.handleUiCommand(sessionId, typeof invocation.rawInput === 'string' ? invocation.rawInput : '');
        },
      });
    });
  }

  // 6. Close the SQLite handle when the plugin fiber disposes.
  if (typeof host.effect === 'function') {
    host.effect(() => () => service.close(), 'iui-plus: close storage');
  }
}
