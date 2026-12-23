import { describe, expect, it } from 'vitest';
import {
  extractIuiFences, formatPinnedRef, formatShortRef, parseIuiToken,
} from '../../src/shared/token';

describe('artifact reference tokens', () => {
  it('formats pinned and short refs and rejects invalid input', () => {
    expect(formatPinnedRef('art_abc123', 1)).toBe('iui:art_abc123@r1');
    expect(formatPinnedRef('art_abc123', 42)).toBe('iui:art_abc123@r42');
    expect(formatShortRef('art_abc123')).toBe('iui:art_abc123');
    expect(() => formatPinnedRef('bad-id', 1)).toThrow(/invalid artifactId/);
    expect(() => formatPinnedRef('art_ok', 0)).toThrow(/invalid revision/);
    expect(() => formatShortRef('art_')).toThrow(/invalid artifactId/);
  });

  it.each([
    ['iui:art_abc@r1', 'art_abc', 1, true, 'iui:art_abc@r1'],
    ['  iui:art_abc@r12  ', 'art_abc', 12, true, 'iui:art_abc@r12'],
    ['iui:art_abc', 'art_abc', null, false, 'iui:art_abc'],
    ['iui:art_A1z', 'art_A1z', null, false, 'iui:art_A1z'],
  ])('parses %s', (raw, artifactId, revision, pinned, canonical) => {
    expect(parseIuiToken(raw)).toEqual({ raw: raw.trim(), artifactId, revision, pinned, canonical });
  });

  it.each([
    '',
    '   ',
    'iui:',
    'iui:art_',
    'iui:art_a@r0',
    'iui:art_a@r01',
    'iui:art_a@r',
    'iui:art_a@R1',
    'iui:art_a@r1234567',
    'art_a@r1',
    'iui:art_a@r1 extra',
    'iui:art_a@r1\nsecond line',
    `iui:art_${'a'.repeat(65)}@r1`,
    'iui:art_has-dash@r1',
    'iui:art_abc@r1@r2',
  ])('rejects malformed token %j', raw => {
    expect(parseIuiToken(raw)).toBeNull();
  });
});

describe('extractIuiFences', () => {
  it('extracts multiple closed iui fences with line numbers', () => {
    const markdown = [
      'Intro',
      '',
      '```iui',
      'iui:art_one@r1',
      '```',
      '',
      'middle',
      '',
      '~~~iui',
      'iui:art_two',
      '~~~',
      '',
      'outro',
    ].join('\n');
    expect(extractIuiFences(markdown)).toEqual([
      { index: 0, content: 'iui:art_one@r1', startLine: 2, endLine: 4 },
      { index: 1, content: 'iui:art_two', startLine: 8, endLine: 10 },
    ]);
  });

  it('normalizes CRLF and allows longer closing markers', () => {
    const markdown = '```iui\r\niui:art_one@r1\r\n`````\r\n';
    expect(extractIuiFences(markdown)).toEqual([
      { index: 0, content: 'iui:art_one@r1', startLine: 0, endLine: 2 },
    ]);
  });

  it('ignores the unclosed streaming tail but keeps earlier closed fences', () => {
    const markdown = '```iui\niui:art_one@r1\n```\n\n```iui\niui:art_two@r1\n';
    expect(extractIuiFences(markdown).map(fence => fence.content)).toEqual(['iui:art_one@r1']);
  });

  it('ignores iui examples nested inside a non-iui outer fence', () => {
    const markdown = [
      '````markdown',
      '```iui',
      'iui:art_example@r1',
      '```',
      '````',
      '```iui',
      'iui:art_real@r1',
      '```',
    ].join('\n');
    expect(extractIuiFences(markdown).map(fence => fence.content)).toEqual(['iui:art_real@r1']);
  });

  it('ignores fences indented as code blocks and non-iui fences', () => {
    const markdown = [
      '    ```iui',
      '    iui:art_indented@r1',
      '    ```',
      '```ts',
      'iui:art_ts@r1',
      '```',
    ].join('\n');
    expect(extractIuiFences(markdown)).toEqual([]);
  });

  it('still checks the token even if the fence is accepted (invalid content stays invalid)', () => {
    const markdown = '```iui\nnot a token\n```';
    const fences = extractIuiFences(markdown);
    expect(fences).toHaveLength(1);
    expect(parseIuiToken(fences[0]!.content)).toBeNull();
  });
});
