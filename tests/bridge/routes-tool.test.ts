import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleRoute, createWebHandler } from '../../src/bridge/routes';
import { createRenderTool, registeredToolNames, type RenderToolDefinition } from '../../src/bridge/tool';
import { IuiService } from '../../src/bridge/service';
import { ROUTES, MAX_ROUTE_BODY_BYTES } from '../../src/shared/wire';
import * as host from '../../src/index';

const dirs: string[] = [];
const services: IuiService[] = [];

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iui-routes-'));
  dirs.push(dir);
  return join(dir, 'iui.sqlite');
}

function makeService(overrides: Partial<ConstructorParameters<typeof IuiService>[0]> = {}): IuiService {
  const service = new IuiService({ storagePath: tempPath(), ...overrides });
  services.push(service);
  return service;
}

const tableDsl = 'root = Stack([Table(["metric", "value"], [{metric: "Users", value: 3}])])';

afterEach(() => {
  for (const service of services.splice(0)) {
    try { service.close(); } catch { /* closed */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SUPPORTED_SCHEMA_KEYS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
]);

function walkSchema(node: unknown, path = '$'): string[] {
  const problems: string[] = [];
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return [`${path}: not a schema object`];
  for (const key of Object.keys(node)) {
    if (!SUPPORTED_SCHEMA_KEYS.has(key)) problems.push(`${path}: unsupported keyword ${key}`);
  }
  const record = node as Record<string, unknown>;
  if (Array.isArray(record.oneOf)) {
    record.oneOf.forEach((branch, index) => problems.push(...walkSchema(branch, `${path}.oneOf[${index}]`)));
  }
  if (record.properties && typeof record.properties === 'object') {
    for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
      problems.push(...walkSchema(value, `${path}.properties.${key}`));
    }
  }
  if (record.items) problems.push(...walkSchema(record.items, `${path}.items`));
  return problems;
}

describe('ui_render ToolDefinition', () => {
  it('uses the DSH JSON Schema subset (no zod, no anyOf) and declares output { schema, render }', () => {
    const service = makeService();
    const tool = createRenderTool(service);
    expect(tool.name).toBe('ui_render');
    expect(walkSchema(tool.parameters)).toEqual([]);
    const params = tool.parameters as Record<string, unknown>;
    expect(params.type).toBe('object');
    expect(params.required).toEqual(['program']);
    expect(params.additionalProperties).toBe(false);
    const properties = params.properties as Record<string, Record<string, unknown>>;
    expect(properties.program!.oneOf).toEqual([
      expect.objectContaining({ type: 'string' }),
      expect.objectContaining({ type: 'object' }),
    ]);
    expect(properties.profile!.enum).not.toContain('widget');
    expect(properties.displayMode!.enum).toEqual(['inline', 'fullscreen']);
    expect(walkSchema(tool.output.schema)).toEqual([]);
    const rendered = tool.output.render({}, { ok: true, ref: 'iui:art_x@r1' });
    expect(rendered).toEqual([{ type: 'text', text: JSON.stringify({ ok: true, ref: 'iui:art_x@r1' }) }]);
    expect(registeredToolNames()).toEqual(['ui_render', 'ui_edit']);
    expect(registeredToolNames()).not.toContain('ui_widget');
  });

  it('executes through the DSH tool context, tracks turns and is idempotent on callId', async () => {
    const service = makeService();
    service.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 2 } });
    const tool = createRenderTool(service);
    const missingAgent = await tool.execute({ program: tableDsl, profile: 'data' }, {});
    expect(missingAgent.ok).toBe(false);
    const first = await tool.execute({ program: tableDsl, profile: 'data', placement: 'tail' }, { agent: { id: 's1' }, callId: 'call_1' });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected success');
    expect(service.bindingEngine.getInstance(first.widgetId)?.turnId).toBe('2');
    const second = await tool.execute({ program: tableDsl, profile: 'data' }, { agent: { id: 's1' }, callId: 'call_1' });
    expect(second).toEqual(first);
    expect(service.store.stats().artifacts).toBe(1);
  });
});

describe('HTTP routes (handleRoute + node adapter)', () => {
  it('enforces owner-only access, methods, JSON bodies and error status mapping', async () => {
    const service = makeService();
    const nonOwner = await handleRoute(service, { method: 'GET', path: ROUTES.status, query: {}, body: undefined, peerOwner: false });
    expect(nonOwner.status).toBe(403);
    expect(nonOwner.body).toMatchObject({ ok: false, error: { code: 'DENIED' } });

    const status = await handleRoute(service, { method: 'GET', path: ROUTES.status, query: { sessionId: 's1' }, body: undefined, peerOwner: true });
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      ok: true, enabled: true, inline: true, enableWidget: false,
      tool: 'ui_render', widgetToolRegistered: false,
    });
    expect((status.headers as Record<string, string>)['cache-control']).toBe('no-store');

    const method = await handleRoute(service, { method: 'GET', path: ROUTES.fence, query: {}, body: undefined, peerOwner: true });
    expect(method.status).toBe(405);
    const badBody = await handleRoute(service, { method: 'POST', path: ROUTES.fence, query: {}, body: [], peerOwner: true });
    expect(badBody.status).toBe(400);
    const missingSession = await handleRoute(service, { method: 'POST', path: ROUTES.fence, query: {}, body: { content: 'x' }, peerOwner: true });
    expect(missingSession.status).toBe(400);
    const unknown = await handleRoute(service, { method: 'GET', path: '/api/iui-plus/nope', query: {}, body: undefined, peerOwner: true });
    expect(unknown.status).toBe(404);

    const tool = createRenderTool(service);
    return tool.execute({ program: tableDsl, profile: 'data' }, { agent: { id: 's1' }, callId: 'c1' }).then(async (rendered) => {
      if (!rendered.ok) throw new Error('expected render');
      const fence = await handleRoute(service, {
        method: 'POST', path: ROUTES.fence, query: {},
        body: { sessionId: 's1', content: rendered.ref }, peerOwner: true,
      });
      expect(fence.status).toBe(200);
      expect(fence.body).toMatchObject({ kind: 'mount', widgetId: rendered.widgetId });

      const widget = await handleRoute(service, {
        method: 'GET', path: ROUTES.widget, query: { sessionId: 's1', widgetId: rendered.widgetId }, body: undefined, peerOwner: true,
      });
      expect(widget.status).toBe(200);
      expect(widget.body).toMatchObject({ ok: true, widget: { widgetId: rendered.widgetId } });
      const crossWidget = await handleRoute(service, {
        method: 'GET', path: ROUTES.widget, query: { sessionId: 's2', widgetId: rendered.widgetId }, body: undefined, peerOwner: true,
      });
      expect(crossWidget.status).toBe(403);

      const stateGet = await handleRoute(service, {
        method: 'POST', path: ROUTES.stateGet, query: {}, body: { sessionId: 's1', artifactId: rendered.artifactId }, peerOwner: true,
      });
      expect(stateGet.status).toBe(200);
      expect(stateGet.body).toMatchObject({ ok: true, bucket: { stateVersion: 1 } });

      const patchOk = await handleRoute(service, {
        method: 'POST', path: ROUTES.statePatch, query: {},
        body: { sessionId: 's1', artifactId: rendered.artifactId, patch: { $x: 1 }, stateVersion: 1, revisionBase: 1 },
        peerOwner: true,
      });
      expect(patchOk.status).toBe(200);
      expect(patchOk.body).toMatchObject({ ok: true, bucket: { stateVersion: 2, value: { $x: 1 } } });

      const conflict = await handleRoute(service, {
        method: 'POST', path: ROUTES.statePatch, query: {},
        body: { sessionId: 's1', artifactId: rendered.artifactId, patch: { $x: 2 }, stateVersion: 1, revisionBase: 1 },
        peerOwner: true,
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({
        ok: false, error: { code: 'STATE_CONFLICT', currentStateVersion: 2, currentRevisionBase: 1 },
      });

      const intentUnconfirmed = await handleRoute(service, {
        method: 'POST', path: ROUTES.intent, query: {},
        body: { sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send', text: 'Hi' },
        peerOwner: true,
      });
      expect(intentUnconfirmed.status).toBe(403);
      expect(intentUnconfirmed.body).toMatchObject({ ok: false, error: { code: 'DENIED' } });

      const tail = await handleRoute(service, {
        method: 'POST', path: ROUTES.turnTail, query: {}, body: { sessionId: 's1', turnId: 0 }, peerOwner: true,
      });
      expect(tail.status).toBe(200);
      expect(tail.body).toMatchObject({ entries: [{ kind: 'already-mounted', widgetId: rendered.widgetId, mount: 'fence' }] });
    });
  });

  it('binds the node adapter to owner peers, bounded bodies and no-store responses', async () => {
    const service = makeService();
    const handler = createWebHandler(service);

    async function invoke(options: { method: string; url: string; body?: string; peer?: { principal?: { kind?: string } } }) {
      const chunks = options.body === undefined ? [] : [Buffer.from(options.body, 'utf8')];
      const req = {
        method: options.method,
        url: options.url,
        async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
      };
      const headers: Record<string, string> = {};
      let status = 0;
      let ended = '';
      const res = {
        get statusCode() { return status; },
        set statusCode(value: number) { status = value; },
        setHeader(name: string, value: string) { headers[name] = value; },
        end(body?: string) { ended = body ?? ''; },
      };
      await handler(req as never, res as never, options.peer as never);
      return { status, headers, json: ended ? JSON.parse(ended) as unknown : undefined };
    }

    const denied = await invoke({ method: 'GET', url: ROUTES.status, peer: { principal: { kind: 'guest' } } });
    expect(denied.status).toBe(403);
    expect(denied.headers['cache-control']).toBe('no-store');
    const anonymous = await invoke({ method: 'GET', url: ROUTES.status });
    expect(anonymous.status).toBe(403);

    const ok = await invoke({ method: 'GET', url: `${ROUTES.status}?sessionId=s1`, peer: { principal: { kind: 'owner' } } });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ ok: true, enableWidget: false });
    expect(ok.headers['content-type']).toContain('application/json');

    const malformed = await invoke({ method: 'POST', url: ROUTES.fence, body: '{not json', peer: { principal: { kind: 'owner' } } });
    expect(malformed.status).toBe(400);

    const oversized = 'x'.repeat(MAX_ROUTE_BODY_BYTES + 100);
    const tooBig = await invoke({ method: 'POST', url: ROUTES.fence, body: oversized, peer: { principal: { kind: 'owner' } } });
    expect(tooBig.status).toBe(413);
    expect(tooBig.json).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });

    const badShape = await invoke({ method: 'POST', url: ROUTES.fence, body: '[]', peer: { principal: { kind: 'owner' } } });
    expect(badShape.status).toBe(400);
  });

  it('awaits asynchronous Host dispatch through the node adapter (cold-session resume)', async () => {
    let resolveDispatch!: (value: boolean) => void;
    const service = makeService({
      dispatchPrompt: () => new Promise<boolean>((resolve) => { resolveDispatch = resolve; }),
    });
    const handler = createWebHandler(service);
    const tool = createRenderTool(service);
    const rendered = await tool.execute({ program: tableDsl, profile: 'data' }, { agent: { id: 's1' }, callId: 'c1' });
    if (!rendered.ok) throw new Error('expected render');

    const body = JSON.stringify({
      sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId,
      kind: 'prompt.send', text: 'Resume', confirmed: true,
    });
    const invoke = async () => {
      const chunks = [Buffer.from(body, 'utf8')];
      const req = {
        method: 'POST',
        url: ROUTES.intent,
        async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
      };
      let status = 0;
      let ended = '';
      const res = {
        get statusCode() { return status; },
        set statusCode(value: number) { status = value; },
        setHeader() {},
        end(payload?: string) { ended = payload ?? ''; },
      };
      await handler(req as never, res as never, { principal: { kind: 'owner' } } as never);
      return { status, json: ended ? JSON.parse(ended) as unknown : undefined };
    };

    const pending = invoke();
    for (let i = 0; i < 50 && typeof resolveDispatch !== 'function'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    resolveDispatch(true);
    const ok = await pending;
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ ok: true, status: 'dispatched' });
  });
});

interface MockContext {
  tools: Map<string, RenderToolDefinition>;
  sections: { name: string; order: number; text: unknown; retirement?: string }[];
  routes: { kind: string; path: string; auth: string; handler: (req: unknown, res: unknown, peer?: unknown) => unknown }[];
  commands: { name: string; handler: (invocation: { agent?: { id?: string }; rawInput?: string }) => { kind: string; text: string } }[];
  listeners: ((session: unknown, event: unknown) => void)[];
  events: { event: string; fn: (...args: unknown[]) => unknown; options?: unknown }[];
  followups: unknown[];
  disposers: (() => void)[];
}

function mockContext(sessionId = 's1'): { ctx: Record<string, unknown>; captured: MockContext } {
  const captured: MockContext = {
    tools: new Map(), sections: [], routes: [], commands: [], listeners: [], events: [], followups: [], disposers: [],
  };
  const ctx: Record<string, unknown> = {
    tools: {
      register(definition: RenderToolDefinition) {
        captured.tools.set(definition.name, definition);
        return () => {};
      },
    },
    systemPrompt: {
      getSectionOrder: () => 2900,
      section(definition: MockContext['sections'][number]) {
        captured.sections.push(definition);
        return () => {};
      },
    },
    webServer: {
      register(route: MockContext['routes'][number]) {
        captured.routes.push(route);
        return () => {};
      },
    },
    agents: {
      get(id: string) {
        if (id !== sessionId) return undefined;
        return {
          followup(message: unknown) {
            captured.followups.push(message);
          },
        };
      },
    },
    on(event: string, listener: (...args: unknown[]) => void, options?: unknown) {
      captured.events.push({ event, fn: listener as (...args: unknown[]) => unknown, options });
      if (event === 'session/event') captured.listeners.push(listener as never);
      return () => {};
    },
    inject(deps: string[], callback: (scope: Record<string, unknown>) => void) {
      if (deps.includes('commands')) {
        callback({
          commands: {
            register(definition: MockContext['commands'][number]) {
              captured.commands.push(definition);
              return () => {};
            },
          },
        });
      }
      return () => {};
    },
    effect(fn: () => unknown, label?: string) {
      const result = fn();
      if (typeof result === 'function') captured.disposers.push(result as () => void);
      return () => {};
    },
  };
  return { ctx, captured };
}

async function invokeRoute(route: MockContext['routes'][number], options: { method: string; url: string; body?: unknown; peer?: { principal?: { kind?: string } } }) {
  const chunks = options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body), 'utf8')];
  const req = {
    method: options.method,
    url: options.url,
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
  };
  const headers: Record<string, string> = {};
  let status = 0;
  let ended = '';
  const res = {
    get statusCode() { return status; },
    set statusCode(value: number) { status = value; },
    setHeader(name: string, value: string) { headers[name] = value; },
    end(body?: string) { ended = body ?? ''; },
  };
  await route.handler(req, res, options.peer ?? { principal: { kind: 'owner' } });
  return { status, headers, json: ended ? JSON.parse(ended) as unknown : undefined };
}

describe('Host plugin apply() wiring', () => {
  it('registers ui_render, catalog prompt, owner routes, /ui command and never ui_widget (even with enableWidget: true)', async () => {
    const storagePath = tempPath();
    const { ctx, captured } = mockContext('s1');
    host.apply(ctx, { storagePath, enableWidget: true, dataRefTools: ['lookup'] });

    expect([...captured.tools.keys()]).toEqual(['ui_render', 'ui_edit']);
    expect(captured.tools.has('ui_widget')).toBe(false);
    expect(captured.routes).toHaveLength(1);
    expect(captured.routes[0]).toMatchObject({ kind: 'prefix', path: '/api/iui-plus', auth: 'required' });
    expect(captured.commands.map(c => c.name)).toEqual(['ui']);
    expect(captured.sections).toHaveLength(1);
    expect(captured.sections[0]!.name).toBe('tool:ui_render');
    expect(captured.listeners).toHaveLength(1);
    expect(captured.disposers.length).toBeGreaterThanOrEqual(2);

    // Config schema resolves safe defaults.
    const parsed = host.Config({} as never) as Record<string, unknown>;
    expect(parsed.enableWidget).toBe(false);
    expect(parsed.enabled).toBe(true);
    expect(parsed.inline).toBe(true);
    expect(parsed.dataRefTools).toEqual([]);
    expect(host.inject).toEqual(expect.arrayContaining(['tools', 'systemPrompt', 'webServer']));

    // Session events drive turn tracking and prompt catalog selection.
    captured.listeners[0]!({ id: 's1' }, { type: 'user/message', data: { content: [{ type: 'text', text: 'Show a dashboard chart of sales' }] } });
    captured.listeners[0]!({ id: 's1' }, { type: 'turn/start', data: { turn: 1 } });
    const sectionText = captured.sections[0]!.text as (context: { session?: { id?: string } }) => string;
    expect(sectionText({ session: { id: 's1' } })).toContain('Catalog: iui-plus/data/v1');

    // Execute the captured tool definition like the DSH tool registry would.
    const tool = captured.tools.get('ui_render')!;
    const rendered = await tool.execute({ program: tableDsl, profile: 'data' }, { agent: { id: 's1' }, callId: 'call_1' });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) throw new Error('expected render');
    expect(rendered.ref).toMatch(/^iui:art_[A-Za-z0-9]+@r1$/);

    // Resolve the fence through the registered route handler.
    const route = captured.routes[0]!;
    const fence = await invokeRoute(route, {
      method: 'POST', url: ROUTES.fence, body: { sessionId: 's1', content: rendered.ref },
    });
    expect(fence.status).toBe(200);
    expect(fence.json).toMatchObject({ kind: 'mount', widgetId: rendered.widgetId });

    // Status route reports widgets off despite config.enableWidget: true.
    const status = await invokeRoute(route, { method: 'GET', url: `${ROUTES.status}?sessionId=s1` });
    expect(status.json).toMatchObject({ ok: true, enableWidget: false, widgetToolRegistered: false });

    // /ui off disables rendering; /ui on re-enables.
    expect(captured.commands[0]!.handler({ agent: { id: 's1' }, rawInput: 'off' })).toMatchObject({ kind: 'success' });
    const denied = await tool.execute({ program: tableDsl, profile: 'data' }, { agent: { id: 's1' }, callId: 'call_2' });
    expect(denied.ok).toBe(false);
    expect(captured.commands[0]!.handler({ agent: { id: 's1' }, rawInput: 'on' })).toMatchObject({ kind: 'success' });

    // Confirmed prompt.send reaches Agent.followup as a user message.
    const intent = await invokeRoute(route, {
      method: 'POST', url: ROUTES.intent,
      body: { sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send', text: 'Follow up', confirmed: true },
    });
    expect(intent.status).toBe(200);
    expect(intent.json).toEqual({ ok: true, status: 'dispatched' });
    expect(captured.followups).toHaveLength(1);
    expect(captured.followups[0]).toMatchObject({
      role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Follow up' }],
    });

    // Disposal closes the database cleanly.
    for (const dispose of captured.disposers) dispose();
  });

  it('prefers sessionController.prompt (resumes cold sessions) over direct Agent.followup', async () => {
    const storagePath = tempPath();
    const { ctx, captured } = mockContext('s1');
    const prompted: Record<string, unknown>[] = [];
    (ctx as Record<string, unknown>).sessionController = {
      async prompt(request: Record<string, unknown>) { prompted.push(request); },
    };
    host.apply(ctx, { storagePath });
    const route = captured.routes[0]!;
    const tool = captured.tools.get('ui_render')!;
    const rendered = await tool.execute({ program: tableDsl, profile: 'data' }, { agent: { id: 's1' }, callId: 'c1' });
    if (!rendered.ok) throw new Error('expected render');

    const intent = await invokeRoute(route, {
      method: 'POST', url: ROUTES.intent,
      body: { sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send', text: '  Resume and send  ', confirmed: true },
    });
    expect(intent.status).toBe(200);
    expect(intent.json).toEqual({ ok: true, status: 'dispatched' });
    expect(captured.followups).toHaveLength(0);
    expect(prompted).toHaveLength(1);
    expect(prompted[0]).toMatchObject({
      sessionId: 's1', mode: 'queue', content: [{ type: 'text', text: 'Resume and send' }],
    });
    expect(prompted[0]!.requestId).toMatch(/^iui-bridge-/);

    for (const dispose of captured.disposers) dispose();
  });

  it('returns TARGET_STALE when sessionController.prompt rejects (writer held / not found)', async () => {
    const storagePath = tempPath();
    const { ctx, captured } = mockContext('s1');
    (ctx as Record<string, unknown>).sessionController = {
      async prompt() { throw new Error('session/writer-held'); },
    };
    host.apply(ctx, { storagePath });
    const route = captured.routes[0]!;
    const tool = captured.tools.get('ui_render')!;
    const rendered = await tool.execute({ program: tableDsl, profile: 'data' }, { agent: { id: 's1' }, callId: 'c1' });
    if (!rendered.ok) throw new Error('expected render');

    const intent = await invokeRoute(route, {
      method: 'POST', url: ROUTES.intent,
      body: { sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send', text: 'Hi', confirmed: true },
    });
    expect(intent.status).toBe(409);
    expect(intent.json).toMatchObject({ ok: false, error: { code: 'TARGET_STALE' } });

    for (const dispose of captured.disposers) dispose();
  });

  it('offers ui_edit only on `<iui-edit>` turns: masks ordinary turns, lifts on envelope turns, re-masks on the next turn', () => {
    const storagePath = tempPath();
    const { ctx, captured } = mockContext('s1');
    host.apply(ctx, { storagePath });

    const listenersOf = (name: string) => captured.events.filter(entry => entry.event === name);
    const created = listenersOf('agent/created');
    const disposed = listenersOf('agent/disposed');
    const claimed = listenersOf('agent/inbox/claimed');
    expect(created).toHaveLength(1);
    expect(disposed).toHaveLength(1);
    expect(claimed).toHaveLength(1);
    // Agent-subject events are listened to globally so every agent is gated.
    for (const entry of [...created, ...disposed, ...claimed]) expect(entry.options).toEqual({ global: true });
    expect(listenersOf('agent/pre-step')).toHaveLength(0);

    // Each agent is a DSH Agent-like object with its own agent-scoped tools service.
    // `restrict({ deny })` returns the exact disposer that lifts that mask.
    const makeAgent = (id: string, options: { fail?: boolean } = {}) => {
      const filters: unknown[] = [];
      const agent = {
        id,
        filters,
        ctx: {
          tools: {
            restrict(filter: unknown): () => void {
              if (options.fail) throw new Error('unscoped');
              let alive = true;
              const dispose = (): void => {
                if (!alive) return;
                alive = false;
                const index = filters.indexOf(filter);
                if (index >= 0) filters.splice(index, 1);
              };
              filters.push(filter);
              return dispose;
            },
          },
        },
      };
      return agent;
    };
    const userText = (text: string, source: unknown = { kind: 'user' }) => ({
      role: 'user', content: [{ type: 'text', text }], source,
    });
    const envelope = '<iui-edit>{"artifactId":"art_a","baseRevision":1}</iui-edit>\n\nEdit instruction: rename';

    const agent1 = makeAgent('agent-1');
    created[0]!.fn({ agent: agent1 });
    // A freshly created agent starts with ui_edit masked out of its tool list.
    expect(agent1.filters).toEqual([{ deny: ['ui_edit'] }]);

    // Ordinary turn: a user message without the envelope keeps ui_edit masked.
    claimed[0]!.fn({ agent: agent1, message: userText('Show a revenue dashboard'), turn: 1 });
    expect(agent1.filters).toEqual([{ deny: ['ui_edit'] }]);
    // Non-user messages mentioning the marker (runtime context, tool notices) never lift the mask.
    claimed[0]!.fn({ agent: agent1, message: userText('<iui-edit>{}</iui-edit>', { kind: 'runtime-context' }), turn: 1 });
    claimed[0]!.fn({ agent: agent1, message: userText('<iui-edit>{}</iui-edit>', { kind: 'tool-jobs' }), turn: 1 });
    claimed[0]!.fn({ agent: agent1, message: { role: 'assistant', content: [{ type: 'text', text: '<iui-edit>{}</iui-edit>' }] }, turn: 1 });
    expect(agent1.filters).toEqual([{ deny: ['ui_edit'] }]);

    // Edit turn: the claimed user envelope lifts the mask before ToolStep.capture (ui_edit is offered).
    claimed[0]!.fn({ agent: agent1, message: userText(envelope), turn: 2 });
    expect(agent1.filters).toEqual([]);
    // Follow-up steps in the same turn claim no user message (tool-result context / empty inbox): stays offered.
    claimed[0]!.fn({ agent: agent1, message: userText('tool context', { kind: 'runtime-context' }), turn: 2 });
    expect(agent1.filters).toEqual([]);

    // The next turn starts masked again — even when it is woken by a non-user message.
    claimed[0]!.fn({ agent: agent1, message: userText('Job finished', { kind: 'tool-jobs' }), turn: 3 });
    expect(agent1.filters).toEqual([{ deny: ['ui_edit'] }]);
    // An ordinary user turn stays masked.
    claimed[0]!.fn({ agent: agent1, message: userText('Now add a chart'), turn: 4 });
    expect(agent1.filters).toEqual([{ deny: ['ui_edit'] }]);

    // Masks are per agent: another agent's edit turn does not lift agent1's mask.
    const agent2 = makeAgent('agent-2');
    created[0]!.fn({ agent: agent2 });
    expect(agent2.filters).toEqual([{ deny: ['ui_edit'] }]);
    claimed[0]!.fn({ agent: agent2, message: userText(envelope), turn: 1 });
    expect(agent2.filters).toEqual([]);
    expect(agent1.filters).toEqual([{ deny: ['ui_edit'] }]);

    // Disposal of an agent lifts its mask; the other agent is untouched.
    disposed[0]!.fn({ agent: agent2 });
    expect(agent2.filters).toEqual([]);
    expect(agent1.filters).toEqual([{ deny: ['ui_edit'] }]);
    // Disposing an agent that was never announced is harmless.
    expect(() => disposed[0]!.fn({ agent: { id: 'ghost' } })).not.toThrow();
    // Malformed/empty payloads are ignored defensively.
    expect(() => created[0]!.fn({})).not.toThrow();
    expect(() => claimed[0]!.fn({})).not.toThrow();
    expect(() => claimed[0]!.fn({ agent: {}, message: null })).not.toThrow();

    // Plugin disposal releases every remaining mask.
    for (const dispose of captured.disposers) dispose();
    expect(agent1.filters).toEqual([]);
  });

  it('masks agents that were already live when the plugin loaded', () => {
    const storagePath = tempPath();
    const { ctx, captured } = mockContext('s1');
    const filters: unknown[] = [];
    const existing = {
      id: 'existing',
      ctx: {
        tools: {
          restrict(filter: unknown): () => void {
            filters.push(filter);
            return () => { const index = filters.indexOf(filter); if (index >= 0) filters.splice(index, 1); };
          },
        },
      },
    };
    (ctx.agents as Record<string, unknown>).list = () => [existing, null];
    host.apply(ctx, { storagePath });
    expect(filters).toEqual([{ deny: ['ui_edit'] }]);
    for (const dispose of captured.disposers) dispose();
    expect(filters).toEqual([]);
  });

  it('keeps every tool visible when the agent-scoped tools service cannot restrict (restrict throws)', () => {
    const storagePath = tempPath();
    const { ctx, captured } = mockContext('s1');
    host.apply(ctx, { storagePath });
    const created = captured.events.find(entry => entry.event === 'agent/created')!.fn;
    const claimed = captured.events.find(entry => entry.event === 'agent/inbox/claimed')!.fn;
    const agent = {
      id: 'agent-x',
      ctx: { tools: { restrict(): () => void { throw new Error('unscoped'); } } },
    };
    expect(() => created({ agent })).not.toThrow();
    expect(() => claimed({ agent, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }, turn: 1 })).not.toThrow();
    expect(() => claimed({ agent, message: { role: 'user', content: [{ type: 'text', text: '<iui-edit>{}</iui-edit>' }] }, turn: 2 })).not.toThrow();
    // An agent object without a tools service is also tolerated.
    const bare = { id: 'bare' };
    expect(() => created({ agent: bare })).not.toThrow();
    expect(() => claimed({ agent: bare, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] }, turn: 1 })).not.toThrow();
    for (const dispose of captured.disposers) dispose();
  });
});
