/**
 * `ui_render` ToolDefinition (DSH tool contract, verified in the read-only
 * reference at `packages/core/tools/src/contracts.ts` and
 * `packages/core/tools/src/json-schema.ts`).
 *
 * Parameters use the enforced plain JSON Schema subset (no zod dependency, no
 * anyOf/minLength etc.); the output declares `{ schema, render }` as required
 * by DSH. `ui_widget` is intentionally NOT defined or registered in v0.1.
 * M2 adds `ui_edit` (see the bottom of this file).
 */
import { TOOL_NAMES } from '../shared/constants';
import type { UiEditResult, UiRenderResult } from '../shared/wire';
import type { IuiService, RenderExecution, RenderInput } from './service';

export interface RenderToolExecLike {
  readonly callId?: string | null;
  readonly agent?: { readonly id?: string | null } | null;
  readonly signal?: AbortSignal | null;
}

export interface RenderToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): { type: 'text'; text: string }[];
  };
  execute(args: unknown, exec: RenderToolExecLike): Promise<UiRenderResult>;
}

export const RENDER_TOOL_PARAMETERS: Record<string, unknown> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['program'],
  properties: {
    program: {
      description: 'Complete OpenUI program: a DSL source string or a JSON component tree. Partial previews are rejected and never persisted.',
      oneOf: [
        { type: 'string', description: 'OpenUI DSL source, e.g. root = Stack([...])' },
        { type: 'object', description: 'JSON component tree with type/props/children.' },
      ],
    },
    format: {
      type: 'string',
      enum: ['dsl', 'json', 'auto'],
      description: 'Program format; default auto detects JSON strings/trees vs DSL.',
    },
    profile: {
      type: 'string',
      enum: ['explain', 'data', 'form', 'code', 'full'],
      description: 'Catalog profile for validation; defaults to the current turn profile. Components outside it return NOT_IN_PROFILE with a suggested profile (retry once with that profile or "full").',
    },
    placement: {
      type: 'string',
      enum: ['inline', 'tail', 'document'],
      description: 'Where the artifact mounts: "inline" (default; write a closed ```iui fence containing the returned pinned ref), "tail" (end-of-turn card), or "document".',
    },
    displayMode: {
      type: 'string',
      enum: ['inline', 'fullscreen'],
      description: 'Initial display mode; default inline.',
    },
    title: {
      type: 'string',
      description: 'Short artifact title (max 120 chars); derived from the first title Text when omitted.',
    },
    requestId: {
      type: 'string',
      description: 'Optional idempotency key for safe retries of the same render request.',
    },
  },
});

export const RENDER_TOOL_OUTPUT_SCHEMA: Record<string, unknown> = Object.freeze({ type: 'object' });

const DESCRIPTION = [
  'Render a durable interactive native UI artifact in DSH Web (14 native components: Stack, Grid, Card, Text, Markdown, Code, Table, Chart, Form, Button, Choice, Timeline, Tabs, Accordion).',
  'Use for structured or interactive answers (tables, charts, forms, calculators, comparisons, timelines); keep ordinary conversation, prose explanations, Markdown-table requests, snippet/SQL/command requests (unless a code panel/copyable panel/line numbers is requested — then use Code), and HTML/3D/WebGL/image pages in plain Markdown — do not wrap page code in a Code artifact.',
  'Use only props declared in the catalog signatures (optional props in the trailing object); never invent props or extra positional args. Call this tool itself — never print the tool arguments/program as JSON or a Markdown block in your reply. Pass a complete program in `program` (OpenUI DSL or JSON tree) on the first call, with no empty placeholder Table/Chart/Form; retry only after ok:false. Never HTML, JavaScript or CSS; widgets are disabled. Root must be a container (Stack/Grid/Card/Tabs/Accordion). Chart data is an array of row objects, not Chart.js labels/datasets; ComponentRef props take component references (statement ids or inline calls).',
  'For placement "inline", after success you MUST include one closed fenced block labeled iui whose body is exactly the returned pinned ref (e.g. iui:art_xxx@r1); never invent tokens and never write an iui fence without a successful call. Missing/wrong tokens fall back to the turn tail.',
  'On ok:false read errors/fixes, fix the program and retry at most once; otherwise answer in plain Markdown without an iui fence.',
].join(' ');

export function createRenderTool(service: IuiService): RenderToolDefinition {
  return {
    name: TOOL_NAMES.render,
    description: DESCRIPTION,
    parameters: RENDER_TOOL_PARAMETERS,
    output: {
      schema: RENDER_TOOL_OUTPUT_SCHEMA,
      render(_args: unknown, value: unknown) {
        return [{ type: 'text', text: JSON.stringify(value ?? null) }];
      },
    },
    async execute(args: unknown, exec: RenderToolExecLike): Promise<UiRenderResult> {
      const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : '';
      if (!sessionId) {
        return {
          ok: false,
          error: { code: 'INVALID_INPUT', message: 'ui_render requires a session identity' },
          errors: [{ code: 'INVALID_INPUT', path: 'session', message: 'missing agent/session identity' }],
          warnings: [],
          fixes: [],
          repairHint: 'Call ui_render from an active session.',
        };
      }
      const execution: RenderExecution = {
        sessionId,
        toolCallId: typeof exec?.callId === 'string' ? exec.callId : null,
        turnId: service.getCurrentTurn(sessionId),
      };
      const input = (args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}) as RenderInput;
      return service.render(input, execution);
    },
  };
}

/* ------------------------------------------------------------------ ui_edit */

export const EDIT_TOOL_PARAMETERS: Record<string, unknown> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['artifactId', 'baseRevision', 'mode'],
  properties: {
    artifactId: {
      type: 'string',
      description: 'Artifact to edit (art_...), as given in the edit envelope or a previous ui_render/ui_edit result.',
    },
    baseRevision: {
      type: 'integer',
      description: 'Revision the edit is based on (from the edit envelope or the latest tool result). A stale value is rejected with REVISION_CONFLICT and the current head.',
    },
    requestId: {
      type: 'string',
      description: 'Idempotency key: replaying the same requestId with the same body returns the original result.',
    },
    mode: {
      type: 'string',
      enum: ['blocks', 'patch', 'program'],
      description: '"blocks" replaces only the selected target nodes (strict protection: unselected nodes must stay byte-identical). "patch" applies whitelisted structure operations (delete/duplicate/move/reorder/insert/setProps). "program" replaces the whole page (old nodeIds become invalid).',
    },
    targets: {
      description: 'Node ids being edited, in order. Required for mode="blocks" (one target per block, same count). Optional for mode="patch" (restricts which nodes operations may touch).',
      oneOf: [
        { type: 'array', items: { type: 'string' } },
      ],
    },
    blocks: {
      description: 'mode="blocks": an array of replacement mini programs (OpenUI DSL strings or JSON component trees), one per target in order. Each block root inherits the target nodeId.',
      oneOf: [
        { type: 'array', items: {} },
        { type: 'string' },
        { type: 'object' },
      ],
    },
    patch: {
      description: 'mode="patch": array of structure operations: {op:"delete",nodeId}, {op:"duplicate",nodeId,toIndex?}, {op:"move",nodeId,toParentId,toIndex}, {op:"reorder",parentId,order}, {op:"insert",parentId,index,program}, {op:"setProps",nodeId,props}.',
      type: 'array',
      items: { type: 'object' },
    },
    program: {
      description: 'mode="program": the complete replacement program (OpenUI DSL string or JSON component tree). Old nodeIds are invalid after this edit.',
      oneOf: [
        { type: 'string' },
        { type: 'object' },
      ],
    },
    title: {
      type: 'string',
      description: 'Optional new artifact title (max 120 chars).',
    },
  },
});

export const EDIT_TOOL_OUTPUT_SCHEMA: Record<string, unknown> = Object.freeze({ type: 'object' });

const EDIT_DESCRIPTION = [
  'Edit an existing Intelligent UI+ artifact in place (14 native components; never HTML/JavaScript/CSS).',
  'Use it ONLY when a user message contains an <iui-edit> envelope (the user selected blocks and wrote an edit instruction) or when the user explicitly asks to change, restyle, or rewrite an existing artifact you rendered.',
  'Read the envelope: it has artifactId, baseRevision, targets [{nodeId, type, digest}], instruction and optional globalInstruction. Pass the same artifactId, baseRevision and targets to this tool.',
  'mode="blocks" (preferred for selected blocks): return one mini program per target in the same order. Return ONLY the changed block content, wrapped or unwrapped; the block root takes over the target nodeId. Never rewrite unselected blocks — they must stay unchanged.',
  'mode="patch": use for small property/structure changes addressed by nodeId (e.g. setProps on a Chart kind, insert a column, move a block). Only whitelisted operations are accepted.',
  'mode="program": whole-page replacement for "redo the whole page" requests. Old nodeIds become invalid.',
  'Always pass the baseRevision from the envelope/result; a stale base returns REVISION_CONFLICT with currentHead (stop and tell the user a newer version exists; do not retry blindly). Call this tool itself — never print tool arguments as JSON. On ok:false, read errors/fixes and retry at most once.',
].join(' ');

export interface EditToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): { type: 'text'; text: string }[];
  };
  execute(args: unknown, exec: RenderToolExecLike): Promise<UiEditResult>;
}

export function createEditTool(service: IuiService): EditToolDefinition {
  return {
    name: TOOL_NAMES.edit,
    description: EDIT_DESCRIPTION,
    parameters: EDIT_TOOL_PARAMETERS,
    output: {
      schema: EDIT_TOOL_OUTPUT_SCHEMA,
      render(_args: unknown, value: unknown) {
        return [{ type: 'text', text: JSON.stringify(value ?? null) }];
      },
    },
    async execute(args: unknown, exec: RenderToolExecLike): Promise<UiEditResult> {
      const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : '';
      return service.applyEditTool(args, {
        sessionId,
        toolCallId: typeof exec?.callId === 'string' ? exec.callId : null,
      });
    },
  };
}

/** Tool names this build registers (`ui_widget` stays absent while the widget channel is off). */
export function registeredToolNames(): readonly string[] {
  return [TOOL_NAMES.render, TOOL_NAMES.edit];
}
