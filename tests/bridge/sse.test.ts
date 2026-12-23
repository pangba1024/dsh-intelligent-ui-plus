import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SseDecodeError, decodeFakeModelSse, parseSse } from '../../src/bridge/sse';
import { extractIuiFences } from '../../src/shared/token';

function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/m0/${name}`, import.meta.url), 'utf8');
}

function stream(...events: string[]): string {
  return events.join('\n\n') + '\n\n';
}

function ev(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}`;
}

describe('parseSse', () => {
  it('parses events, ids, comments, multi-line data and CRLF', () => {
    const text = [
      ': heartbeat',
      'id: 7',
      'event: turn/start',
      'data: {"sessionId":"s",',
      'data: "turnId":"t"}',
      'retry: 1000',
      '',
      'data: plain',
      '',
    ].join('\r\n');
    expect(parseSse(text)).toEqual([
      { event: 'turn/start', data: '{"sessionId":"s",\n"turnId":"t"}', id: '7' },
      { event: 'message', data: 'plain' },
    ]);
  });

  it('ignores comments, keeps colons after the first, and flushes a final frame without a blank line', () => {
    expect(parseSse(': ping\nevent: note\ndata: a:b:c\ndata\ndata:  two spaces')).toEqual([
      { event: 'note', data: 'a:b:c\n\n two spaces' },
    ]);
  });

  it('ignores event-only frames and supports empty data lines', () => {
    expect(parseSse('event: orphan\n\ndata:\n\n')).toEqual([{ event: 'message', data: '' }]);
  });
});

describe('decodeFakeModelSse fixtures', () => {
  it('decodes the inline fixture with tool call, result, text and fence', () => {
    const streamResult = decodeFakeModelSse(fixture('fake-model-inline.sse'));
    expect(streamResult.done).toBe(true);
    expect(streamResult.turns).toHaveLength(1);
    const turn = streamResult.turns[0]!;
    expect(turn.sessionId).toBe('sess_demo');
    expect(turn.turnId).toBe('turn_1');
    expect(turn.messageId).toBe('msg_1');
    expect(turn.finishReason).toBe('stop');
    expect(turn.toolCalls).toEqual([{
      toolCallId: 'call_inline_1',
      name: 'ui_render',
      args: {
        program: 'root = Stack([Text("Hello from fake model", "title"), Markdown("rendered inline")])',
        placement: 'inline',
      },
    }]);
    expect(turn.toolResults).toEqual([
      { toolCallId: 'call_inline_1', ok: true, result: { artifactId: 'art_inline1', revision: 1 } },
    ]);
    expect(extractIuiFences(turn.assistantText).map(fence => fence.content)).toEqual(['iui:art_inline1@r1']);
  });

  it.each([
    ['fake-model-duplicate.sse', 'turn_2', 1, ['iui:art_dup1@r1', 'iui:art_dup1@r1'], 'inline'],
    ['fake-model-missing-token.sse', 'turn_3', 1, [], 'inline'],
    ['fake-model-stale-token.sse', 'turn_4', 1, ['iui:art_stale1@r2'], 'inline'],
    ['fake-model-tail.sse', 'turn_5', 1, ['iui:art_tail1@r1'], 'tail'],
  ])('decodes %s', (name, turnId, callCount, fenceTokens, placement) => {
    const decoded = decodeFakeModelSse(fixture(name));
    expect(decoded.done).toBe(true);
    expect(decoded.turns).toHaveLength(1);
    const turn = decoded.turns[0]!;
    expect(turn.turnId).toBe(turnId);
    expect(turn.toolCalls).toHaveLength(callCount);
    expect(turn.toolCalls[0]!.args.placement).toBe(placement);
    expect(turn.toolResults).toHaveLength(callCount);
    expect(extractIuiFences(turn.assistantText).map(fence => fence.content)).toEqual(fenceTokens);
  });
});

describe('decodeFakeModelSse behaviour', () => {
  it('accumulates text deltas and multiple tool calls across turns', () => {
    const decoded = decodeFakeModelSse(stream(
      ev('turn/start', { sessionId: 's1', turnId: 't1' }),
      ev('step/start', { index: 0 }),
      ev('tool/call', { toolCallId: 'c1', name: 'ui_render', args: { placement: 'inline' } }),
      ev('tool/call', { toolCallId: 'c2', name: 'ui_render' }),
      ev('tool/result', { toolCallId: 'c1', result: { artifactId: 'art_a', revision: 1 } }),
      ev('text-delta', { delta: 'Hello ' }),
      ev('text-delta', { delta: 'world' }),
      ev('assistant/message', { messageId: 'm1' }),
      ev('step/end', {}),
      ev('turn/end', { finishReason: 'stop' }),
      'data: [DONE]',
    ));
    expect(decoded.done).toBe(true);
    expect(decoded.turns).toEqual([{
      sessionId: 's1',
      turnId: 't1',
      messageId: 'm1',
      toolCalls: [
        { toolCallId: 'c1', name: 'ui_render', args: { placement: 'inline' } },
        { toolCallId: 'c2', name: 'ui_render', args: {} },
      ],
      toolResults: [{ toolCallId: 'c1', ok: true, result: { artifactId: 'art_a', revision: 1 } }],
      assistantText: 'Hello world',
      finishReason: 'stop',
    }]);
  });

  it('lets assistant/message replace accumulated deltas and set messageId', () => {
    const decoded = decodeFakeModelSse(stream(
      ev('turn/start', { sessionId: 's1', turnId: 't1' }),
      ev('text-delta', { delta: 'partial' }),
      ev('assistant/message', { content: 'final' }),
      ev('turn/end', {}),
    ));
    const turn = decoded.turns[0]!;
    expect(turn.messageId).toBeNull();
    expect(turn.assistantText).toBe('final');
    expect(turn.finishReason).toBeNull();
    expect(decoded.done).toBe(false);
  });

  it('supports two turns in one stream', () => {
    const decoded = decodeFakeModelSse(stream(
      ev('turn/start', { sessionId: 's1', turnId: 't1', messageId: 'm1' }),
      ev('turn/end', { finishReason: 'stop' }),
      ev('turn/start', { sessionId: 's1', turnId: 't2', messageId: 'm2' }),
      ev('turn/end', { finishReason: 'length' }),
      'data: [DONE]',
    ));
    expect(decoded.turns.map(turn => [turn.turnId, turn.messageId, turn.finishReason])).toEqual([
      ['t1', 'm1', 'stop'],
      ['t2', 'm2', 'length'],
    ]);
  });
});

describe('decodeFakeModelSse errors', () => {
  const TABLE: ReadonlyArray<readonly [string, string, RegExp]> = [
    ['invalid JSON data', stream('event: turn/start\ndata: {not json'), /frame 0 \(turn\/start\): data is not valid JSON/],
    ['non-object data', stream(ev('turn/start', '[1,2]')), /data must be a JSON object/],
    ['missing sessionId', stream(ev('turn/start', { turnId: 't1' })), /expected non-empty string "sessionId"/],
    ['empty turnId', stream(ev('turn/start', { sessionId: 's1', turnId: '' })), /expected non-empty string "turnId"/],
    ['bad messageId type', stream(ev('turn/start', { sessionId: 's1', turnId: 't1', messageId: 5 })), /expected string "messageId"/],
    [
      'nested turn/start',
      stream(
        ev('turn/start', { sessionId: 's1', turnId: 't1' }),
        ev('turn/start', { sessionId: 's1', turnId: 't2' }),
      ),
      /frame 1 \(turn\/start\): turn "t1" is still open/,
    ],
    ['step event outside turn', stream(ev('step/start', {})), /step event outside a turn/],
    ['tool/call outside turn', stream(ev('tool/call', { toolCallId: 'c1', name: 'ui_render' })), /tool\/call outside a turn/],
    [
      'tool/call missing name',
      stream(ev('turn/start', { sessionId: 's1', turnId: 't1' }), ev('tool/call', { toolCallId: 'c1' })),
      /expected non-empty string "name"/,
    ],
    [
      'tool/call non-object args',
      stream(ev('turn/start', { sessionId: 's1', turnId: 't1' }), ev('tool/call', { toolCallId: 'c1', name: 'ui_render', args: [] })),
      /"args" must be an object/,
    ],
    ['tool/result outside turn', stream(ev('tool/result', { toolCallId: 'c1' })), /tool\/result outside a turn/],
    [
      'tool/result non-boolean ok',
      stream(ev('turn/start', { sessionId: 's1', turnId: 't1' }), ev('tool/result', { toolCallId: 'c1', ok: 'yes' })),
      /"ok" must be a boolean/,
    ],
    ['text-delta outside turn', stream(ev('text-delta', { delta: 'x' })), /text-delta outside a turn/],
    [
      'text-delta non-string delta',
      stream(ev('turn/start', { sessionId: 's1', turnId: 't1' }), ev('text-delta', { delta: 1 })),
      /"delta" must be a string/,
    ],
    [
      'assistant/message non-string content',
      stream(ev('turn/start', { sessionId: 's1', turnId: 't1' }), ev('assistant/message', { content: 1 })),
      /"content" must be a string/,
    ],
    ['turn/end outside turn', stream(ev('turn/end', {})), /turn\/end outside a turn/],
    [
      'unknown event',
      stream(ev('turn/start', { sessionId: 's1', turnId: 't1' }), ev('mystery', {})),
      /frame 1 \(mystery\): unknown event "mystery"/,
    ],
    ['unclosed turn', stream(ev('turn/start', { sessionId: 's1', turnId: 't1' })), /was not closed by turn\/end/],
    [
      'open turn at [DONE]',
      stream(ev('turn/start', { sessionId: 's1', turnId: 't1' }), 'data: [DONE]'),
      /stream ended inside an open turn/,
    ],
    [
      'frame after [DONE]',
      stream(
        ev('turn/start', { sessionId: 's1', turnId: 't1' }),
        ev('turn/end', {}),
        'data: [DONE]',
        ev('turn/start', { sessionId: 's1', turnId: 't2' }),
      ),
      /frame after \[DONE\]/,
    ],
  ];

  it.each(TABLE)('rejects %s', (_name, text, pattern) => {
    let caught: unknown;
    try {
      decodeFakeModelSse(text);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SseDecodeError);
    expect((caught as Error).message).toMatch(pattern);
  });
});
