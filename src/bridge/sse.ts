/**
 * Minimal Server-Sent Events parser plus the fake-model fixture decoder used
 * by the M0 binding matrix and smoke scripts.
 *
 * `parseSse` is transport-only (no JSON assumption). `decodeFakeModelSse`
 * turns a recorded fake-model stream (turn lifecycle, tool calls/results,
 * text deltas, `[DONE]`) into concrete turns the bridge can replay against
 * `RenderBindingEngine`. Pure: no Node or DOM APIs.
 */

export interface SseFrame {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
}

function parseSseField(line: string): { field: string; value: string } | null {
  const colon = line.indexOf(':');
  if (colon === -1) return { field: line, value: '' };
  const field = line.slice(0, colon);
  let value = line.slice(colon + 1);
  if (value.startsWith(' ')) value = value.slice(1);
  return { field, value };
}

/** Parse an SSE text body into frames (comments ignored; multi-line data joined by `\n`). */
export function parseSse(text: string): SseFrame[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const frames: SseFrame[] = [];
  let event = '';
  let dataLines: string[] = [];
  let id: string | undefined;

  const flush = (): void => {
    if (dataLines.length === 0) {
      event = '';
      id = undefined;
      return;
    }
    frames.push({
      event: event || 'message',
      data: dataLines.join('\n'),
      ...(id !== undefined ? { id } : {}),
    });
    event = '';
    dataLines = [];
    id = undefined;
  };

  for (const line of lines) {
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue; // comment / heartbeat
    const parsed = parseSseField(line);
    if (!parsed) continue;
    switch (parsed.field) {
      case 'event':
        event = parsed.value;
        break;
      case 'data':
        dataLines.push(parsed.value);
        break;
      case 'id':
        if (!parsed.value.includes('\0')) id = parsed.value;
        break;
      default:
        break; // retry and unknown fields are ignored
    }
  }
  flush(); // forgiving about a missing final blank line
  return frames;
}

export interface FakeModelToolCall {
  readonly toolCallId: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface FakeModelToolResult {
  readonly toolCallId: string;
  readonly ok: boolean;
  readonly result?: unknown;
}

export interface FakeModelTurn {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string | null;
  readonly toolCalls: readonly FakeModelToolCall[];
  readonly toolResults: readonly FakeModelToolResult[];
  /** Assistant markdown assembled from `text-delta` chunks or the final `assistant/message`. */
  readonly assistantText: string;
  readonly finishReason: string | null;
}

export interface FakeModelStream {
  readonly turns: readonly FakeModelTurn[];
  readonly done: boolean;
  readonly frameCount: number;
}

export class SseDecodeError extends Error {
  readonly frameIndex: number;
  readonly event: string | null;

  constructor(message: string, frameIndex: number, event: string | null = null) {
    super(`SSE frame ${frameIndex}${event ? ` (${event})` : ''}: ${message}`);
    this.name = 'SseDecodeError';
    this.frameIndex = frameIndex;
    this.event = event;
  }
}

interface MutableTurn {
  sessionId: string;
  turnId: string;
  messageId: string | null;
  toolCalls: FakeModelToolCall[];
  toolResults: FakeModelToolResult[];
  assistantText: string;
  finishReason: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, key: string, frameIndex: number, event: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new SseDecodeError(`expected non-empty string "${key}"`, frameIndex, event);
  }
  return value;
}

function optionalString(value: unknown, key: string, frameIndex: number, event: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    throw new SseDecodeError(`expected string "${key}"`, frameIndex, event);
  }
  return value;
}

/**
 * Decode a fake-model SSE fixture. Supported events:
 * - `turn/start`  `{ sessionId, turnId, messageId? }`
 * - `step/start`, `step/end` (lifecycle markers, ignored)
 * - `tool/call`   `{ toolCallId, name, args? }`
 * - `tool/result` `{ toolCallId, ok?, result? }`
 * - `text-delta`  `{ delta }`
 * - `assistant/message` `{ messageId?, content? }`
 * - `turn/end`    `{ finishReason? }`
 * - `data: [DONE]` ends the stream.
 */
export function decodeFakeModelSse(text: string): FakeModelStream {
  const frames = parseSse(text);
  const turns: FakeModelTurn[] = [];
  let active: MutableTurn | null = null;
  let done = false;

  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index]!;
    if (done) {
      throw new SseDecodeError('frame after [DONE]', index, frame.event);
    }
    if (frame.data.trim() === '[DONE]') {
      if (active) throw new SseDecodeError('stream ended inside an open turn', index, frame.event);
      done = true;
      continue;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(frame.data);
    } catch {
      throw new SseDecodeError('data is not valid JSON', index, frame.event);
    }
    if (!isRecord(payload)) {
      throw new SseDecodeError('data must be a JSON object', index, frame.event);
    }
    const event = frame.event;
    switch (event) {
      case 'turn/start': {
        if (active) throw new SseDecodeError(`turn "${active.turnId}" is still open`, index, event);
        active = {
          sessionId: requireString(payload, 'sessionId', index, event),
          turnId: requireString(payload, 'turnId', index, event),
          messageId: optionalString(payload.messageId, 'messageId', index, event),
          toolCalls: [],
          toolResults: [],
          assistantText: '',
          finishReason: null,
        };
        break;
      }
      case 'step/start':
      case 'step/end': {
        if (!active) throw new SseDecodeError('step event outside a turn', index, event);
        break;
      }
      case 'tool/call': {
        if (!active) throw new SseDecodeError('tool/call outside a turn', index, event);
        const toolCallId = requireString(payload, 'toolCallId', index, event);
        const name = requireString(payload, 'name', index, event);
        const args = payload.args ?? {};
        if (!isRecord(args)) throw new SseDecodeError('"args" must be an object', index, event);
        active.toolCalls.push({ toolCallId, name, args });
        break;
      }
      case 'tool/result': {
        if (!active) throw new SseDecodeError('tool/result outside a turn', index, event);
        const toolCallId = requireString(payload, 'toolCallId', index, event);
        const ok = payload.ok ?? true;
        if (typeof ok !== 'boolean') throw new SseDecodeError('"ok" must be a boolean', index, event);
        active.toolResults.push({ toolCallId, ok, ...(payload.result !== undefined ? { result: payload.result } : {}) });
        break;
      }
      case 'text-delta': {
        if (!active) throw new SseDecodeError('text-delta outside a turn', index, event);
        if (typeof payload.delta !== 'string') throw new SseDecodeError('"delta" must be a string', index, event);
        active.assistantText += payload.delta;
        break;
      }
      case 'assistant/message': {
        if (!active) throw new SseDecodeError('assistant/message outside a turn', index, event);
        if (payload.messageId !== undefined) {
          active.messageId = optionalString(payload.messageId, 'messageId', index, event);
        }
        if (payload.content !== undefined) {
          if (typeof payload.content !== 'string') {
            throw new SseDecodeError('"content" must be a string', index, event);
          }
          active.assistantText = payload.content;
        }
        break;
      }
      case 'turn/end': {
        if (!active) throw new SseDecodeError('turn/end outside a turn', index, event);
        active.finishReason = optionalString(payload.finishReason, 'finishReason', index, event);
        turns.push({ ...active });
        active = null;
        break;
      }
      default:
        throw new SseDecodeError(`unknown event "${event}"`, index, event);
    }
  }
  if (active) throw new SseDecodeError(`turn "${active.turnId}" was not closed by turn/end`, frames.length);
  return { turns, done, frameCount: frames.length };
}
