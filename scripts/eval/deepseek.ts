/**
 * Minimal DeepSeek Messages API client for the M1 real-model eval stage.
 *
 * Protocol is verified against the read-only DSH reference checkout
 * `packages/llm/llm-deepseek/src/{messages-api,config,wire-types,sse,adapter}.ts`:
 *  - base URL `https://api.deepseek.com/anthropic`, Messages root appends `/v1` once
 *    -> `https://api.deepseek.com/anthropic/v1/messages`
 *  - headers `content-type: application/json`, `accept: text/event-stream`,
 *    `anthropic-version: 2023-06-01`, `x-api-key: <key>`
 *  - body `{ model, max_tokens, stream: true, system, messages, tools, thinking: { type: 'disabled' } }`
 *  - SSE events `message_start`, `content_block_start`, `content_block_delta`
 *    (`text_delta` / `input_json_delta`), `content_block_stop`, `message_delta`, `message_stop`.
 */
import type {
  EvalModelClient,
  ModelContext,
  ModelToolCall,
  ModelTurn,
  ModelUsage,
} from './harness';

export const DEEPSEEK_DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic';
export const DEEPSEEK_DEFAULT_MODEL = 'deepseek-flash';
export const DEEPSEEK_ANTHROPIC_VERSION = '2023-06-01';

export interface DeepSeekClientOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface SseEvent {
  readonly event?: string;
  readonly data: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Resolve the Messages endpoint the same way the DSH provider does. */
export function resolveMessagesUrl(baseUrl: string = DEEPSEEK_DEFAULT_BASE_URL): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`invalid DeepSeek base URL: ${baseUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('DeepSeek base URL must not contain credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('DeepSeek base URL must not contain query or fragment');
  }
  const localHttp = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1' || parsed.hostname === '[::1]');
  if (parsed.protocol !== 'https:' && !localHttp) {
    throw new Error('DeepSeek base URL must use https:// (http:// only for localhost)');
  }
  return /\/v1$/.test(trimmed) ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
}

/** Parse a complete SSE body into JSON events (comments and blank frames ignored). */
export function parseSseEvents(raw: string): SseEvent[] {
  const events: SseEvent[] = [];
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flush = (): void => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return;
    }
    const dataText = dataLines.join('\n').trim();
    dataLines = [];
    const name = eventName;
    eventName = undefined;
    if (dataText.length === 0 || dataText === '[DONE]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataText);
    } catch {
      throw new Error(`malformed SSE JSON: ${dataText.slice(0, 120)}`);
    }
    if (!isRecord(parsed)) throw new Error('SSE data must be a JSON object');
    events.push({ ...(name ? { event: name } : {}), data: parsed });
  };

  for (const line of lines) {
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice('event:'.length).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).trimStart());
    }
  }
  flush();
  return events;
}

interface StreamBlock {
  readonly type: 'text' | 'tool_use' | 'other';
  readonly index: number;
  text: string;
  id: string;
  name: string;
  input: Record<string, unknown>;
  partialJson: string;
  finalized: boolean;
}

function directJsonTurn(value: Record<string, unknown>, latencyMs: number): ModelTurn {
  const content = Array.isArray(value.content) ? value.content : [];
  let text = '';
  const toolCalls: ModelToolCall[] = [];
  let toolIndex = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      text += block.text;
    } else if (block.type === 'tool_use' && typeof block.name === 'string') {
      const id = typeof block.id === 'string' && block.id.length > 0 ? block.id : `toolu_${toolIndex}`;
      toolIndex += 1;
      toolCalls.push({
        id,
        name: block.name,
        input: isRecord(block.input) ? { ...block.input } : {},
      });
    }
  }
  const usageRecord = isRecord(value.usage) ? value.usage : null;
  const usage: ModelUsage | undefined = usageRecord
    ? {
      ...(typeof usageRecord.input_tokens === 'number' ? { inputTokens: usageRecord.input_tokens } : {}),
      ...(typeof usageRecord.output_tokens === 'number' ? { outputTokens: usageRecord.output_tokens } : {}),
    }
    : undefined;
  return {
    text,
    toolCalls,
    latencyMs,
    ...(usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined) ? { usage } : {}),
    ...(typeof value.model === 'string' ? { providerModel: value.model } : {}),
  };
}

function parseStreamResponse(raw: string, latencyMs: number): ModelTurn {
  const events = parseSseEvents(raw);
  if (events.length === 0) throw new Error('DeepSeek API returned no SSE events');

  const blocks = new Map<number, StreamBlock>();
  let providerModel: string | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let stopReason: string | undefined;

  const getBlock = (index: number, type: StreamBlock['type']): StreamBlock => {
    let block = blocks.get(index);
    if (!block) {
      block = { type, index, text: '', id: '', name: '', input: {}, partialJson: '', finalized: false };
      blocks.set(index, block);
    }
    return block;
  };

  const finalizeTool = (block: StreamBlock): void => {
    if (block.finalized) return;
    block.finalized = true;
    if (block.type !== 'tool_use') return;
    if (block.partialJson.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(block.partialJson);
      } catch {
        throw new Error(`malformed tool_use input JSON for ${block.name || 'unknown tool'}`);
      }
      if (!isRecord(parsed)) throw new Error(`tool_use input must be a JSON object for ${block.name || 'unknown tool'}`);
      block.input = parsed;
    }
  };

  for (const { event, data } of events) {
    const type = typeof data.type === 'string' ? data.type : event;
    if (type === 'error') {
      const errorRecord = isRecord(data.error) ? data.error : null;
      const message = errorRecord && typeof errorRecord.message === 'string'
        ? errorRecord.message
        : typeof data.message === 'string' ? data.message : 'DeepSeek API stream error';
      throw new Error(`DeepSeek API error: ${message}`);
    }
    if (type === 'message_start') {
      const message = isRecord(data.message) ? data.message : null;
      if (message && typeof message.model === 'string') providerModel = message.model;
      const usage = message && isRecord(message.usage) ? message.usage : null;
      if (usage && typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
      if (usage && typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
      continue;
    }
    if (type === 'content_block_start') {
      const index = typeof data.index === 'number' ? data.index : 0;
      const contentBlock = isRecord(data.content_block) ? data.content_block : {};
      const blockType = contentBlock.type;
      if (blockType === 'text') {
        const block = getBlock(index, 'text');
        if (typeof contentBlock.text === 'string') block.text += contentBlock.text;
      } else if (blockType === 'tool_use') {
        const block = getBlock(index, 'tool_use');
        block.id = typeof contentBlock.id === 'string' && contentBlock.id.length > 0 ? contentBlock.id : `toolu_${index}`;
        block.name = typeof contentBlock.name === 'string' ? contentBlock.name : '';
        block.input = isRecord(contentBlock.input) ? { ...contentBlock.input } : {};
      } else {
        getBlock(index, 'other');
      }
      continue;
    }
    if (type === 'content_block_delta') {
      const index = typeof data.index === 'number' ? data.index : 0;
      const delta = isRecord(data.delta) ? data.delta : {};
      const block = blocks.get(index);
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        const target = block ?? getBlock(index, 'text');
        target.text += delta.text;
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const target = block ?? getBlock(index, 'tool_use');
        target.partialJson += delta.partial_json;
      }
      continue;
    }
    if (type === 'content_block_stop') {
      const index = typeof data.index === 'number' ? data.index : 0;
      const block = blocks.get(index);
      if (block) finalizeTool(block);
      continue;
    }
    if (type === 'message_delta') {
      const delta = isRecord(data.delta) ? data.delta : {};
      if (typeof delta.stop_reason === 'string') stopReason = delta.stop_reason;
      const usage = isRecord(data.usage) ? data.usage : null;
      if (usage && typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
      if (usage && typeof usage.input_tokens === 'number') inputTokens = usage.input_tokens;
      continue;
    }
    if (type === 'message_stop') continue;
  }

  for (const block of blocks.values()) finalizeTool(block);
  const ordered = [...blocks.values()].sort((a, b) => a.index - b.index);
  let text = '';
  const toolCalls: ModelToolCall[] = [];
  for (const block of ordered) {
    if (block.type === 'text') {
      text += block.text;
    } else if (block.type === 'tool_use') {
      toolCalls.push({ id: block.id || `toolu_${block.index}`, name: block.name, input: block.input });
    }
  }
  if (stopReason === 'refusal') {
    throw new Error('DeepSeek API refused the request');
  }
  const usage: ModelUsage | undefined = inputTokens !== undefined || outputTokens !== undefined
    ? {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    }
    : undefined;
  return {
    text,
    toolCalls,
    latencyMs,
    ...(usage ? { usage } : {}),
    ...(providerModel ? { providerModel } : {}),
  };
}

export class DeepSeekModelClient implements EvalModelClient {
  readonly id: string;
  readonly model: string;
  private readonly apiKey: string;
  private readonly url: string;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DeepSeekClientOptions) {
    if (typeof options.apiKey !== 'string' || options.apiKey.trim().length === 0) {
      throw new Error('DEEPSEEK_API_KEY is required for the real-model stage');
    }
    this.apiKey = options.apiKey.trim();
    this.model = options.model ?? DEEPSEEK_DEFAULT_MODEL;
    this.id = this.model;
    this.url = resolveMessagesUrl(options.baseUrl ?? DEEPSEEK_DEFAULT_BASE_URL);
    this.maxTokens = options.maxTokens ?? 4096;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async complete(context: ModelContext, signal?: AbortSignal): Promise<ModelTurn> {
    const started = Date.now();
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      controller.abort(new Error(`DeepSeek request timed out after ${this.timeoutMs}ms`));
    }, this.timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }

    const body = {
      model: this.model,
      max_tokens: this.maxTokens,
      stream: true,
      system: context.systemPrompt,
      messages: context.messages,
      // Edit turns expose both ui_render and ui_edit so the model can choose ui_edit for an <iui-edit> envelope.
      tools: context.editTool
        ? [
          { name: context.tool.name, description: context.tool.description, input_schema: context.tool.inputSchema },
          { name: context.editTool.name, description: context.editTool.description, input_schema: context.editTool.inputSchema },
        ]
        : [{
          name: context.tool.name,
          description: context.tool.description,
          input_schema: context.tool.inputSchema,
        }],
      thinking: { type: 'disabled' },
    };

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'anthropic-version': DEEPSEEK_ANTHROPIC_VERSION,
          'x-api-key': this.apiKey,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });
      const raw = await response.text();
      if (!response.ok) {
        throw new Error(`DeepSeek API HTTP ${response.status}: ${raw.trim().slice(0, 500)}`);
      }
      const latencyMs = Date.now() - started;
      const contentType = response.headers?.get?.('content-type') ?? '';
      if (contentType.includes('application/json') || raw.trimStart().startsWith('{')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error('DeepSeek API returned malformed JSON');
        }
        if (!isRecord(parsed)) throw new Error('DeepSeek API returned a non-object JSON body');
        if (parsed.type === 'error' || isRecord(parsed.error)) {
          const errorRecord = isRecord(parsed.error) ? parsed.error : {};
          const message = typeof errorRecord.message === 'string' ? errorRecord.message : 'DeepSeek API error';
          throw new Error(`DeepSeek API error: ${message}`);
        }
        return directJsonTurn(parsed, latencyMs);
      }
      return parseStreamResponse(raw, latencyMs);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
