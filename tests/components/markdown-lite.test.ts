import { describe, expect, it } from 'vitest';
import { markdownToText, parseMarkdown, MAX_MARKDOWN_CHARS } from '../../src/components/markdown-lite';
import { parseAllowedHttpsUrl } from '../../src/shared/url';
import { computeChartGeometry, SERIES_COLORS_LIGHT, MAX_SERIES } from '../../src/components/chart-geometry';

describe('safe markdown-lite', () => {
  it('parses headings, paragraphs, lists, code, quotes and inline styles', () => {
    const blocks = parseMarkdown([
      '# Title',
      '',
      'Hello **bold** and *em* with `code`.',
      '',
      '- one',
      '- two',
      '',
      '1. first',
      '2. second',
      '',
      '> quoted',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n'));
    expect(blocks.map(b => b.kind)).toEqual(['heading', 'paragraph', 'list', 'list', 'quote', 'code']);
    expect(blocks[0]).toEqual({ kind: 'heading', level: 1, children: [{ kind: 'text', text: 'Title' }] });
    expect(blocks[2]).toMatchObject({ kind: 'list', ordered: false });
    expect(blocks[3]).toMatchObject({ kind: 'list', ordered: true });
    expect(blocks[5]).toEqual({ kind: 'code', language: 'ts', text: 'const x = 1;' });
  });

  it('accepts https links and drops unsafe targets to plain text', () => {
    const blocks = parseMarkdown('[Docs](https://example.com/a) [Bad](javascript:alert(1)) [Creds](https://u:p@example.com) [Http](http://example.com)');
    expect(blocks[0]).toEqual({
      kind: 'paragraph',
      children: [
        { kind: 'link', href: 'https://example.com/a', text: 'Docs' },
        { kind: 'text', text: ' ' },
        { kind: 'text', text: 'Bad' },
        { kind: 'text', text: ' ' },
        { kind: 'text', text: 'Creds' },
        { kind: 'text', text: ' ' },
        { kind: 'text', text: 'Http' },
      ],
    });
  });

  it('never emits raw HTML nodes and keeps tags as text', () => {
    const blocks = parseMarkdown('<script>alert(1)</script><img src=x onerror=alert(2)>');
    expect(blocks).toEqual([{ kind: 'paragraph', children: [{ kind: 'text', text: '<script>alert(1)</script><img src=x onerror=alert(2)>' }] }]);
  });

  it('handles snake_case, unclosed markers, escapes and control chars', () => {
    expect(markdownToText('snake_case_name')).toBe('snake_case_name');
    expect(parseMarkdown('**unclosed bold')).toEqual([{ kind: 'paragraph', children: [{ kind: 'text', text: '**unclosed bold' }] }]);
    expect(markdownToText('\\*not em\\*')).toBe('*not em*');
    expect(markdownToText('a\u0000b')).toBe('ab');
  });

  it('bounds input size and block count', () => {
    const big = '# h\n'.repeat(1000) + 'x'.repeat(MAX_MARKDOWN_CHARS + 100);
    const blocks = parseMarkdown(big);
    expect(blocks.length).toBeLessThanOrEqual(400);
    expect(parseMarkdown('a'.repeat(MAX_MARKDOWN_CHARS + 1000))[0]).toMatchObject({ kind: 'paragraph' });
    const text = markdownToText('x'.repeat(MAX_MARKDOWN_CHARS + 1000));
    expect(text.length).toBeLessThanOrEqual(MAX_MARKDOWN_CHARS);
  });

  it('round-trips null/undefined safely', () => {
    expect(parseMarkdown(null)).toEqual([]);
    expect(parseMarkdown(42)).toEqual([]);
  });
});

describe('shared https URL policy', () => {
  it('accepts absolute https without credentials', () => {
    expect(parseAllowedHttpsUrl('https://example.com/docs?q=1')).toEqual({ href: 'https://example.com/docs?q=1', host: 'example.com' });
  });

  it.each([
    'javascript:alert(1)', 'http://example.com', 'data:text/html,x', 'https://u:p@example.com',
    'ftp://example.com', 'https://', 'https://example.com/\npath', 'https://example.com/ x', '',
  ])('rejects %s', (url) => {
    expect(parseAllowedHttpsUrl(url)).toBeNull();
  });
});

describe('chart geometry', () => {
  const rows = [
    { month: 'Jan', revenue: 1200, cost: 500 },
    { month: 'Feb', revenue: 1800, cost: 700 },
    { month: 'Mar', revenue: 2400, cost: 1100 },
  ];

  it('computes bar geometry inside the plot with capped bar width and zero baseline', () => {
    const geo = computeChartGeometry({ kind: 'bar', rows, x: 'month', series: ['revenue'] });
    expect(geo.hasData).toBe(true);
    expect(geo.plot).not.toBeNull();
    expect(geo.bars).toHaveLength(3);
    expect(geo.bars.every(b => b.width <= 24 && b.height > 0)).toBe(true);
    expect(geo.points.map(p => p.value)).toEqual([1200, 1800, 2400]);
    expect(geo.labels).toEqual(['Jan', 'Feb', 'Mar']);
    expect(geo.ticks.length).toBe(5);
    expect(geo.ticks[0]!.value).toBe(0);
  });

  it('keeps adjacent bar groups separated by a 2px surface gap', () => {
    const geo = computeChartGeometry({ kind: 'bar', rows, x: 'month', series: ['revenue', 'cost'] });
    const jan = geo.bars.filter(b => b.pointIndex === 0);
    expect(jan).toHaveLength(2);
    expect(jan[1]!.x - (jan[0]!.x + jan[0]!.width)).toBeCloseTo(2);
  });

  it('computes line and area paths for multiple series', () => {
    const line = computeChartGeometry({ kind: 'line', rows, x: 'month', series: ['revenue', 'cost'] });
    expect(line.lines).toHaveLength(2);
    expect(line.lines[0]).toMatch(/^M /);
    expect(line.areas).toHaveLength(0);
    expect(line.legend).toHaveLength(2);
    const area = computeChartGeometry({ kind: 'area', rows, x: 'month', series: ['revenue'] });
    expect(area.areas[0]).toMatch(/ Z$/);
  });

  it('handles pie proportions and full-circle single slice', () => {
    const pie = computeChartGeometry({
      kind: 'pie',
      rows: [{ name: 'A', value: 1 }, { name: 'B', value: 3 }],
      x: 'name',
      series: ['value'],
    });
    expect(pie.slices).toHaveLength(2);
    expect(pie.slices[0]!.fraction).toBeCloseTo(0.25);
    expect(pie.slices[1]!.fraction).toBeCloseTo(0.75);
    expect(pie.slices.every(s => s.path.length > 0)).toBe(true);
    const full = computeChartGeometry({ kind: 'pie', rows: [{ name: 'Only', value: 5 }], x: 'name', series: ['value'] });
    expect(full.slices[0]!.fraction).toBe(1);
    expect(full.slices[0]!.path).toContain('A');
  });

  it('returns empty geometry for empty rows, no series or non-numeric data', () => {
    expect(computeChartGeometry({ kind: 'bar', rows: [], x: 'x', series: ['y'] }).hasData).toBe(false);
    expect(computeChartGeometry({ kind: 'line', rows, x: 'month', series: [] }).hasData).toBe(false);
    expect(computeChartGeometry({ kind: 'line', rows: [{ month: 'Jan', revenue: 'n/a' }], x: 'month', series: ['revenue'] }).hasData).toBe(false);
    expect(computeChartGeometry({ kind: 'pie', rows: [{ name: 'A', value: 0 }], x: 'name', series: ['value'] }).hasData).toBe(false);
  });

  it('supports negative values and caps the number of series at the palette size', () => {
    const geo = computeChartGeometry({
      kind: 'line',
      rows: [{ x: 'a', y1: -5, y2: 10 }],
      x: 'x',
      series: Array.from({ length: 12 }, (_, i) => (i === 0 ? 'y1' : 'y2')),
    });
    expect(geo.min).toBe(-5);
    expect(geo.max).toBeGreaterThanOrEqual(10);
    expect(geo.series.length).toBe(MAX_SERIES);
    expect(geo.legend.length).toBe(MAX_SERIES);
    expect(SERIES_COLORS_LIGHT).toHaveLength(MAX_SERIES);
  });
});
