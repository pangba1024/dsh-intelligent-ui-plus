/**
 * React renderer for the 14 native components.
 *
 * Pure text/element output: never uses `dangerouslySetInnerHTML`, never
 * evaluates model JavaScript or CSS, never renders raw HTML. Markdown parses
 * to an inert AST; charts become SVG elements; tables/tabs/accordion/forms run
 * locally and only emit state changes and explicit actions through the
 * RendererInteractions callbacks (which the Host confirmation layer owns).
 */
import * as React from 'react';
import type { ViewNode } from './view-model';
import type { ResolvedChoiceOption, ResolvedFormField } from './view-model';
import { parseMarkdown, type BlockNode, type InlineNode } from './markdown-lite';
import {
  computeChartGeometry, MAX_SERIES, type BarMark, type ChartKind, type PieSlice,
} from './chart-geometry';
import {
  accordionOpenList, filterTableRows, formatCellValue, formFieldValue, isChoiceSelected,
  isFieldEmpty, nextTabIndex, parseButtonAction, parseFormInput, sortTableRows, stateValueOf,
  toggleAccordion, toggleChoice, truncateLabel, type FormField, type SortDirection,
} from './interaction';

const h = React.createElement;

export interface RendererInteractions {
  readonly state: Readonly<Record<string, unknown>>;
  /** True while a native confirmation dialog is open (prevents double prompts). */
  readonly busy?: boolean;
  readonly onChange: (name: string, value: unknown) => void;
  readonly onPrompt: (text: string, label?: string) => void;
  readonly onOpenLink: (url: string) => void;
  readonly onAction?: (actionId: string, text?: string) => void;
}

export interface NativeRendererProps {
  readonly node: ViewNode;
  readonly widgetId: string;
  readonly interactions: RendererInteractions;
}

interface RenderCtx {
  readonly widgetId: string;
  readonly interactions: RendererInteractions;
}

interface ViewProps {
  readonly node: ViewNode;
  readonly ctx: RenderCtx;
}

function childrenOf(node: ViewNode, ctx: RenderCtx, prefix = 'c'): any[] {
  return node.children.map((child, index) =>
    h(NodeView, { key: `${prefix}:${child.id}:${index}`, node: child, ctx }));
}

function pick(value: unknown, allowed: readonly string[], fallback: string): string {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}

function safeIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'id';
}

/* ------------------------------------------------------------------ layout */

function StackView({ node, ctx }: ViewProps) {
  const direction = pick(node.props.direction, ['horizontal', 'vertical'], 'vertical');
  const gap = pick(node.props.gap, ['none', 'sm', 'md', 'lg'], 'md');
  const align = pick(node.props.align, ['stretch', 'start', 'center', 'end'], 'stretch');
  return h('div', { className: `iui-stack iui-stack--${direction} iui-gap-${gap} iui-align-${align}`, 'data-iui-component': 'Stack' },
    ...childrenOf(node, ctx));
}

function GridView({ node, ctx }: ViewProps) {
  const rawColumns = typeof node.props.columns === 'number' ? Math.trunc(node.props.columns) : 2;
  const columns = Math.min(6, Math.max(1, rawColumns));
  const gap = pick(node.props.gap, ['none', 'sm', 'md', 'lg'], 'md');
  return h('div', {
    className: `iui-grid iui-gap-${gap}`,
    style: { '--iui-cols': String(columns) },
    'data-iui-component': 'Grid',
    role: 'group',
  }, ...childrenOf(node, ctx));
}

function CardView({ node, ctx }: ViewProps) {
  const tone = pick(node.props.tone, ['default', 'accent', 'success', 'warning', 'danger'], 'default');
  const title = typeof node.props.title === 'string' && node.props.title.length > 0 ? node.props.title : null;
  const titleId = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-title`;
  return h('section', {
    className: `iui-card iui-card--${tone}`,
    'aria-labelledby': title ? titleId : undefined,
    'data-iui-component': 'Card',
  },
  title ? h('h3', { className: 'iui-card-title', id: titleId }, title) : null,
  h('div', { className: 'iui-card-body' }, ...childrenOf(node, ctx)));
}

/* -------------------------------------------------------------------- text */

function TextView({ node }: ViewProps) {
  const variant = pick(node.props.variant, ['body', 'title', 'subtitle', 'caption', 'label', 'code', 'muted'], 'body');
  const weight = pick(node.props.weight, ['normal', 'medium', 'semibold', 'bold'], 'normal');
  const tone = pick(node.props.tone, ['default', 'muted', 'accent', 'success', 'warning', 'danger'], 'default');
  const text = node.props.text === null || node.props.text === undefined ? '' : String(node.props.text);
  const className = `iui-text iui-text--${variant} iui-weight-${weight} iui-tone-${tone}`;
  if (variant === 'title') return h('h2', { className, 'data-iui-component': 'Text' }, text);
  if (variant === 'subtitle') return h('h3', { className, 'data-iui-component': 'Text' }, text);
  if (variant === 'code') return h('code', { className, 'data-iui-component': 'Text' }, text);
  if (variant === 'caption' || variant === 'label' || variant === 'muted') {
    return h('p', { className, 'data-iui-component': 'Text' }, text);
  }
  return h('p', { className, 'data-iui-component': 'Text' }, text);
}

function renderInlineNodes(nodes: readonly InlineNode[], ctx: RenderCtx, prefix: string): any[] {
  return nodes.map((item, index) => {
    const key = `${prefix}:${index}`;
    switch (item.kind) {
      case 'text':
        return item.text;
      case 'code':
        return h('code', { key, className: 'iui-inline-code' }, item.text);
      case 'strong':
        return h('strong', { key }, ...renderInlineNodes(item.children, ctx, `${key}s`));
      case 'em':
        return h('em', { key }, ...renderInlineNodes(item.children, ctx, `${key}e`));
      case 'link':
        return h('a', {
          key,
          className: 'iui-link',
          href: item.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          onClick: (event: any) => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            ctx.interactions.onOpenLink(item.href);
          },
        }, item.text);
      default:
        return null;
    }
  });
}

function renderBlock(block: BlockNode, ctx: RenderCtx, index: number): any {
  const key = `b:${index}`;
  switch (block.kind) {
    case 'heading': {
      const level = Math.min(6, Math.max(2, block.level + 1));
      return h(`h${level}`, { key }, ...renderInlineNodes(block.children, ctx, key));
    }
    case 'paragraph':
      return h('p', { key }, ...renderInlineNodes(block.children, ctx, key));
    case 'list': {
      const items = block.items.map((item, itemIndex) =>
        h('li', { key: `${key}:${itemIndex}` }, ...renderInlineNodes(item, ctx, `${key}i${itemIndex}`)));
      return h(block.ordered ? 'ol' : 'ul', { key }, ...items);
    }
    case 'code':
      return h('pre', { key, className: 'iui-code' },
        h('code', { className: block.language ? `language-${safeIdPart(block.language)}` : undefined }, block.text));
    case 'quote':
      return h('blockquote', { key }, ...renderInlineNodes(block.children, ctx, key));
    default:
      return null;
  }
}

function MarkdownView({ node, ctx }: ViewProps) {
  const tone = pick(node.props.tone, ['default', 'muted'], 'default');
  const blocks = parseMarkdown(node.props.content);
  return h('div', { className: `iui-markdown iui-markdown--${tone} iui-tone-${tone}`, 'data-iui-component': 'Markdown' },
    ...blocks.map((block, index) => renderBlock(block, ctx, index)));
}

/* -------------------------------------------------------------------- code */

function CodeView({ node }: ViewProps) {
  const code = node.props.code === null || node.props.code === undefined ? '' : String(node.props.code);
  const language = typeof node.props.language === 'string' ? node.props.language : '';
  const title = typeof node.props.title === 'string' ? node.props.title : '';
  const lineNumbers = node.props.lineNumbers === true;
  const lines = code.split('\n');
  const body = lineNumbers
    ? lines.map((line, index) => h('span', { className: 'iui-code-line', key: index },
      h('span', { className: 'iui-code-ln', 'aria-hidden': 'true' }, String(index + 1)),
      h('span', null, line.length > 0 ? line : ' ')))
    : code;
  return h('figure', { className: 'iui-code', 'data-iui-component': 'Code' },
    (title || language)
      ? h('figcaption', null,
        title ? h('span', null, title) : null,
        language ? h('span', null, language) : null)
      : null,
    h('pre', { tabIndex: 0, 'aria-label': title || (language ? `${language} code` : 'Code') },
      h('code', { className: language ? `language-${safeIdPart(language)}` : undefined }, body)));
}

/* ------------------------------------------------------------------- table */

function TableView({ node }: ViewProps) {
  const columns = Array.isArray(node.props.columns) ? node.props.columns.map(String) : [];
  const rows = Array.isArray(node.props.rows)
    ? node.props.rows.filter((row: unknown): row is Record<string, unknown> =>
      row !== null && typeof row === 'object' && !Array.isArray(row))
    : [];
  const caption = typeof node.props.caption === 'string' ? node.props.caption : '';
  const filterable = node.props.filterable !== false;
  const sortable = node.props.sortable !== false;
  const dataRef = typeof node.props.dataRef === 'string' && node.props.dataRef.length > 0 ? node.props.dataRef : null;
  const [query, setQuery] = React.useState('');
  const [sortColumn, setSortColumn] = React.useState<string | null>(null);
  const [sortDirection, setSortDirection] = React.useState<SortDirection>('asc');
  const visible = React.useMemo(() => {
    const filtered = filterTableRows(rows, columns, query);
    return sortTableRows(filtered, sortColumn, sortDirection);
  }, [rows, columns, query, sortColumn, sortDirection]);

  const toggleSort = (column: string) => {
    if (sortColumn === column) {
      if (sortDirection === 'asc') setSortDirection('desc');
      else {
        setSortColumn(null);
        setSortDirection('asc');
      }
    } else {
      setSortColumn(column);
      setSortDirection('asc');
    }
  };

  if (rows.length === 0) {
    return h('div', { className: 'iui-empty', role: 'status', 'data-iui-component': 'Table' },
      dataRef ? 'Table data is unavailable.' : 'No rows to display.');
  }
  const filterId = `${safeIdPart(node.id)}-filter`;
  return h('div', { className: 'iui-table-wrap', 'data-iui-component': 'Table' },
    filterable ? h('div', { className: 'iui-table-toolbar' },
      h('label', { htmlFor: filterId, className: 'iui-sr-only' }, 'Filter rows'),
      h('input', {
        id: filterId,
        className: 'iui-input',
        type: 'search',
        placeholder: 'Filter rows',
        value: query,
        onChange: (event: any) => setQuery(String(event?.target?.value ?? '')),
        style: { maxWidth: '260px' },
      })) : null,
    h('div', { className: 'iui-table-scroll' },
      h('table', { className: 'iui-table' },
        h('caption', { className: 'iui-sr-only' }, caption || 'Data table'),
        h('thead', null,
          h('tr', null, ...columns.map((column) => {
            const active = sortColumn === column;
            return h('th', {
              key: column,
              scope: 'col',
              'aria-sort': active ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none',
            }, sortable
              ? h('button', {
                type: 'button',
                className: 'iui-table-sort',
                onClick: () => toggleSort(column),
                'aria-label': `Sort by ${column}`,
              }, column, h('span', { 'aria-hidden': 'true' }, active ? (sortDirection === 'asc' ? '↑' : '↓') : '↕'))
              : column);
          }))),
        h('tbody', null,
          visible.length === 0
            ? h('tr', null, h('td', { colSpan: Math.max(1, columns.length) }, 'No matching rows.'))
            : visible.map((row, rowIndex) => h('tr', { key: rowIndex },
              ...columns.map((column) => {
                const value = row[column];
                const numeric = typeof value === 'number';
                return h('td', { key: column, className: numeric ? 'iui-table-num' : undefined }, formatCellValue(value));
              })))))));
}

/* ------------------------------------------------------------------- chart */

function seriesVar(index: number): string {
  return `var(--iui-series-${(index % MAX_SERIES) + 1})`;
}

function barPath(bar: BarMark): string {
  const r = Math.min(4, bar.width / 2, bar.height);
  const { x, y, width: w, height } = bar;
  if (r <= 0) return `M ${x} ${y} h ${w} v ${height} h ${-w} Z`;
  if (bar.value >= 0) {
    const bottom = y + height;
    return `M ${x} ${bottom} L ${x} ${y + r} Q ${x} ${y} ${x + r} ${y} L ${x + w - r} ${y} Q ${x + w} ${y} ${x + w} ${y + r} L ${x + w} ${bottom} Z`;
  }
  const bottom = y + height;
  return `M ${x} ${y} L ${x + w} ${y} L ${x + w} ${bottom - r} Q ${x + w} ${bottom} ${x + w - r} ${bottom} L ${x + r} ${bottom} Q ${x} ${bottom} ${x} ${bottom - r} Z`;
}

function pieSummary(slices: readonly PieSlice[]): string {
  return slices.map(slice => `${slice.label}: ${Math.round(slice.fraction * 100)}%`).join(', ');
}

function ChartView({ node }: ViewProps) {
  const rawKind = typeof node.props.kind === 'string' ? node.props.kind : 'bar';
  const kind: ChartKind = ['line', 'bar', 'area', 'pie'].includes(rawKind) ? rawKind as ChartKind : 'bar';
  const rows = Array.isArray(node.props.data)
    ? node.props.data.filter((row: unknown): row is Record<string, unknown> =>
      row !== null && typeof row === 'object' && !Array.isArray(row))
    : [];
  const series = Array.isArray(node.props.series) ? node.props.series.map(String) : [];
  const x = typeof node.props.x === 'string' ? node.props.x : undefined;
  const title = typeof node.props.title === 'string' ? node.props.title : '';
  const geometry = computeChartGeometry({ kind, rows, x, series });
  const [hover, setHover] = React.useState<string | null>(null);

  if (!geometry.hasData) {
    return h('div', { className: 'iui-empty', role: 'status', 'data-iui-component': 'Chart' },
      title ? `${title}: no chart data available.` : 'No chart data available.');
  }
  const plot = geometry.plot!;
  const colors = (index: number) => seriesVar(index);
  const ariaLabel = title
    ? `${title}: ${kind} chart`
    : `${kind} chart`;
  const svgChildren: any[] = [];
  svgChildren.push(h('title', { key: 'title' }, title || ariaLabel));

  if (kind === 'pie') {
    geometry.slices.forEach((slice) => {
      const label = `${slice.label}: ${formatCellValue(slice.value)} (${Math.round(slice.fraction * 100)}%)`;
      svgChildren.push(h('path', {
        key: `slice-${slice.index}`,
        d: slice.path,
        fill: colors(slice.colorIndex),
        stroke: 'var(--iui-surface)',
        strokeWidth: 2,
        tabIndex: 0,
        role: 'img',
        'aria-label': label,
        'data-iui-mark': 'slice',
        onMouseEnter: () => setHover(label),
        onMouseLeave: () => setHover(null),
        onFocus: () => setHover(label),
        onBlur: () => setHover(null),
      }, h('title', null, label)));
    });
  } else {
    // Recessive hairline grid and y ticks.
    geometry.ticks.forEach((tick, index) => {
      svgChildren.push(h('line', {
        key: `grid-${index}`,
        x1: plot.left, x2: plot.right, y1: tick.y, y2: tick.y,
        stroke: 'var(--iui-grid)', strokeWidth: 1,
      }));
      svgChildren.push(h('text', {
        key: `ytick-${index}`,
        x: plot.left - 6, y: tick.y + 4, textAnchor: 'end',
        fill: 'var(--iui-muted)', fontSize: 11,
        style: { fontVariantNumeric: 'tabular-nums' },
      }, tick.label));
    });
    const band = plot.width / Math.max(geometry.labels.length, 1);
    const every = Math.max(1, Math.ceil(geometry.labels.length / 8));
    geometry.labels.forEach((label, index) => {
      if (index % every !== 0) return;
      svgChildren.push(h('text', {
        key: `xtick-${index}`,
        x: plot.left + band * (index + 0.5),
        y: geometry.height - 10,
        textAnchor: 'middle',
        fill: 'var(--iui-muted)',
        fontSize: 11,
      }, truncateLabel(label, 12)));
    });
    // Baseline for negative values is the zero tick; ensure 0 grid is visible.
    const zeroTick = geometry.ticks.find(tick => Math.abs(tick.value) < 1e-9);
    if (zeroTick) {
      svgChildren.push(h('line', {
        key: 'baseline',
        x1: plot.left, x2: plot.right, y1: zeroTick.y, y2: zeroTick.y,
        stroke: 'var(--iui-muted)', strokeWidth: 1,
      }));
    }
    if (kind === 'area') {
      geometry.areas.forEach((d, index) => {
        svgChildren.push(h('path', {
          key: `area-${index}`,
          d,
          fill: colors(index),
          fillOpacity: 0.1,
          stroke: 'none',
        }));
      });
    }
    if (kind === 'bar') {
      geometry.bars.forEach((bar) => {
        const label = `${bar.series} · ${bar.label}: ${formatCellValue(bar.value)}`;
        svgChildren.push(h('path', {
          key: `bar-${bar.seriesIndex}-${bar.pointIndex}`,
          d: barPath(bar),
          fill: colors(bar.seriesIndex),
          tabIndex: 0,
          role: 'img',
          'aria-label': label,
          'data-iui-mark': 'bar',
          onMouseEnter: () => setHover(label),
          onMouseLeave: () => setHover(null),
          onFocus: () => setHover(label),
          onBlur: () => setHover(null),
        }, h('title', null, label)));
      });
    } else {
      geometry.lines.forEach((d, index) => {
        svgChildren.push(h('path', {
          key: `line-${index}`,
          d,
          fill: 'none',
          stroke: colors(index),
          strokeWidth: 2,
          strokeLinejoin: 'round',
          strokeLinecap: 'round',
        }));
      });
      geometry.points.forEach((point) => {
        const label = `${point.series} · ${point.label}: ${formatCellValue(point.value)}`;
        svgChildren.push(h('circle', {
          key: `point-${point.seriesIndex}-${point.pointIndex}`,
          cx: point.x,
          cy: point.y,
          r: 4,
          fill: colors(point.seriesIndex),
          stroke: 'var(--iui-surface)',
          strokeWidth: 2,
          tabIndex: 0,
          role: 'img',
          'aria-label': label,
          'data-iui-mark': 'point',
          onMouseEnter: () => setHover(label),
          onMouseLeave: () => setHover(null),
          onFocus: () => setHover(label),
          onBlur: () => setHover(null),
        }, h('title', null, label)));
      });
    }
  }

  const svg = h('svg', {
    viewBox: kind === 'pie' ? '0 0 240 240' : `0 0 ${geometry.width} ${geometry.height}`,
    role: 'img',
    'aria-label': kind === 'pie' ? `${ariaLabel}: ${pieSummary(geometry.slices)}` : ariaLabel,
    className: kind === 'pie' ? 'iui-chart-pie-svg' : undefined,
    preserveAspectRatio: 'xMidYMid meet',
  }, ...svgChildren);

  const legendItems = kind === 'pie'
    ? geometry.slices.map(slice => h('li', { key: slice.index },
      h('span', { className: 'iui-legend-swatch', style: { background: colors(slice.colorIndex) }, 'aria-hidden': 'true' }),
      h('span', null, `${slice.label} (${Math.round(slice.fraction * 100)}%)`)))
    : geometry.legend.length >= 2
      ? geometry.legend.map(entry => h('li', { key: entry.series },
        h('span', { className: 'iui-legend-swatch', style: { background: colors(entry.colorIndex) }, 'aria-hidden': 'true' }),
        h('span', null, entry.series)))
      : [];

  let dataTable: any = null;
  if (kind === 'pie') {
    dataTable = h('table', null,
      h('caption', { className: 'iui-sr-only' }, title || 'Chart data'),
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Label'), h('th', { scope: 'col' }, 'Value'))),
      h('tbody', null, ...geometry.slices.map(slice => h('tr', { key: slice.index },
        h('td', null, slice.label),
        h('td', { className: 'iui-table-num' }, formatCellValue(slice.value))))));
  } else {
    dataTable = h('table', null,
      h('caption', { className: 'iui-sr-only' }, title || 'Chart data'),
      h('thead', null,
        h('tr', null,
          h('th', { scope: 'col' }, x || 'Label'),
          ...geometry.series.map(name => h('th', { key: name, scope: 'col' }, name)))),
      h('tbody', null,
        ...rows.map((row, rowIndex) => h('tr', { key: rowIndex },
          h('td', null, geometry.labels[rowIndex] ?? String(rowIndex + 1)),
          ...geometry.series.map(name => h('td', { key: name, className: 'iui-table-num' },
            formatCellValue(row[name])))))));
  }

  return h('figure', { className: 'iui-chart', 'data-iui-component': 'Chart', style: { margin: 0 } },
    title ? h('figcaption', { className: 'iui-chart-title' }, title) : null,
    svg,
    legendItems.length > 0 ? h('ul', { className: 'iui-legend', 'aria-label': 'Legend' }, ...legendItems) : null,
    h('div', { className: 'iui-chart-readout', role: 'status', 'aria-live': 'polite' }, hover ?? ''),
    h('details', { className: 'iui-chart-table' },
      h('summary', null, 'Show data table'),
      dataTable));
}

/* -------------------------------------------------------------------- form */

function FormView({ node, ctx }: ViewProps) {
  const rawFields = Array.isArray(node.props.fields) ? node.props.fields as ResolvedFormField[] : [];
  const submitLabel = typeof node.props.submitLabel === 'string' && node.props.submitLabel.length > 0
    ? node.props.submitLabel
    : '';
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [status, setStatus] = React.useState('');
  const formId = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-form`;

  const submit = (event: any) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    const nextErrors: Record<string, string> = {};
    rawFields.forEach((field) => {
      const value = formFieldValue(field, ctx.interactions.state);
      if (isFieldEmpty(field, value)) nextErrors[field.name] = `${field.label || field.name} is required.`;
    });
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setStatus('Please fix the highlighted fields.');
      return;
    }
    setStatus('Values updated.');
  };

  return h('form', {
    className: 'iui-form',
    id: formId,
    role: 'form',
    noValidate: true,
    onSubmit: submit,
    'data-iui-component': 'Form',
  },
  ...rawFields.map((field, index) => {
    const fieldId = `${formId}-${safeIdPart(field.name || String(index))}-${index}`;
    const error = errors[field.name];
    const errorId = `${fieldId}-error`;
    const current = formFieldValue(field, ctx.interactions.state);
    const errNode = error ? h('p', { id: errorId, className: 'iui-field-error', role: 'alert' }, error) : null;
    const common = {
      id: fieldId,
      name: field.name,
      'aria-describedby': error ? errorId : undefined,
      'aria-invalid': error ? true : undefined,
      required: field.required === true,
    };
    if (field.type === 'checkbox') {
      return h('div', { className: 'iui-field', key: fieldId },
        h('label', { className: 'iui-field-check', htmlFor: fieldId },
          h('input', {
            ...common,
            type: 'checkbox',
            checked: current === true,
            onChange: (event: any) => {
              ctx.interactions.onChange(field.stateName, parseFormInput(field, Boolean(event?.target?.checked)));
              if (errors[field.name]) setErrors({ ...errors, [field.name]: '' });
            },
          }),
          h('span', null, field.label || field.name)),
        errNode);
    }
    let control: any;
    if (field.type === 'textarea') {
      control = h('textarea', {
        ...common,
        className: 'iui-textarea',
        placeholder: field.placeholder,
        value: current === null || current === undefined ? '' : String(current),
        onChange: (event: any) => ctx.interactions.onChange(field.stateName, parseFormInput(field, String(event?.target?.value ?? ''))),
      });
    } else if (field.type === 'select') {
      const options = field.options ?? [];
      const selected = typeof current === 'string' && options.includes(current) ? current : options[0] ?? '';
      control = h('select', {
        ...common,
        className: 'iui-select',
        value: selected,
        onChange: (event: any) => ctx.interactions.onChange(field.stateName, parseFormInput(field, String(event?.target?.value ?? ''))),
      }, ...options.map(option => h('option', { key: option, value: option }, option)));
    } else if (field.type === 'slider') {
      const numeric = typeof current === 'number' ? current : Number(current ?? field.min ?? 0);
      control = h('div', null,
        h('input', {
          ...common,
          className: 'iui-input',
          type: 'range',
          min: field.min,
          max: field.max,
          step: field.step,
          value: Number.isFinite(numeric) ? numeric : (field.min ?? 0),
          'aria-valuetext': String(numeric),
          onChange: (event: any) => ctx.interactions.onChange(field.stateName, parseFormInput(field, String(event?.target?.value ?? ''))),
        }),
        h('output', { className: 'iui-field-hint' }, String(numeric)));
    } else if (field.type === 'number') {
      control = h('input', {
        ...common,
        className: 'iui-input',
        type: 'number',
        inputMode: 'decimal',
        min: field.min,
        max: field.max,
        step: field.step,
        placeholder: field.placeholder,
        value: current === null || current === undefined ? '' : String(current),
        onChange: (event: any) => ctx.interactions.onChange(field.stateName, parseFormInput(field, String(event?.target?.value ?? ''))),
      });
    } else {
      control = h('input', {
        ...common,
        className: 'iui-input',
        type: field.type === 'date' ? 'date' : 'text',
        placeholder: field.placeholder,
        value: current === null || current === undefined ? '' : String(current),
        onChange: (event: any) => ctx.interactions.onChange(field.stateName, parseFormInput(field, String(event?.target?.value ?? ''))),
      });
    }
    return h('div', { className: 'iui-field', key: fieldId },
      h('label', { className: 'iui-field-label', htmlFor: fieldId },
        field.label || field.name,
        field.required ? h('span', { 'aria-hidden': 'true' }, ' *') : null),
      control,
      errNode);
  }),
  submitLabel
    ? h('div', { className: 'iui-form-actions' },
      h('button', { type: 'submit', className: 'iui-button iui-button--primary' }, submitLabel))
    : null,
  h('p', { className: 'iui-form-status', role: 'status', 'aria-live': 'polite' }, status));
}

/* ---------------------------------------------------------------- button */

function ButtonView({ node, ctx }: ViewProps) {
  const label = node.props.label === null || node.props.label === undefined ? '' : String(node.props.label);
  const variant = pick(node.props.variant, ['primary', 'secondary', 'ghost', 'danger'], 'secondary');
  const action = parseButtonAction(node.props);
  const disabled = node.props.disabled === true || action.kind === 'none' || ctx.interactions.busy === true;
  const onClick = () => {
    if (disabled) return;
    if (action.kind === 'set') ctx.interactions.onChange(action.name, action.value);
    else if (action.kind === 'prompt') ctx.interactions.onPrompt(action.text, label || 'Send prompt');
    else if (action.kind === 'link') ctx.interactions.onOpenLink(action.url);
  };
  return h('button', {
    type: 'button',
    className: `iui-button iui-button--${variant}`,
    disabled,
    'aria-disabled': disabled ? 'true' : undefined,
    title: action.kind === 'none' ? 'This action is not available.' : undefined,
    onClick,
    'data-iui-component': 'Button',
  }, label || 'Button');
}

/* ---------------------------------------------------------------- choice */

function ChoiceView({ node, ctx }: ViewProps) {
  const options = Array.isArray(node.props.options) ? node.props.options as ResolvedChoiceOption[] : [];
  const multiple = node.props.multiple === true;
  const title = typeof node.props.title === 'string' && node.props.title.length > 0 ? node.props.title : '';
  const rawName = typeof node.props.name === 'string' && node.props.name.length > 0 ? node.props.name : `$${node.id}_choice`;
  const stateName = rawName.startsWith('$') ? rawName : `$${rawName}`;
  const current = stateValueOf(ctx.interactions.state, stateName);
  const groupId = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-choice`;
  const type = multiple ? 'checkbox' : 'radio';
  return h('fieldset', {
    className: 'iui-choice',
    role: multiple ? 'group' : 'radiogroup',
    'aria-labelledby': title ? `${groupId}-legend` : undefined,
    'data-iui-component': 'Choice',
  },
  title ? h('legend', { id: `${groupId}-legend` }, title) : null,
  h('div', { className: 'iui-choice-options' },
    ...options.map((option, index) => {
      const id = `${groupId}-${index}`;
      const checked = isChoiceSelected(current, option.value, multiple);
      return h('label', { className: 'iui-choice-option', key: id, htmlFor: id },
        h('input', {
          id,
          type,
          name: groupId,
          value: option.value,
          checked,
          onChange: () => ctx.interactions.onChange(stateName, toggleChoice(current, option.value, multiple)),
        }),
        h('span', { className: 'iui-choice-content' },
          h(NodeView, { node: option.content, ctx })));
    })));
}

/* -------------------------------------------------------------- timeline */

const TIMELINE_STATUS_LABEL: Record<string, string> = {
  done: 'Done',
  current: 'In progress',
  pending: 'Pending',
  error: 'Error',
};

function TimelineView({ node, ctx }: ViewProps) {
  const items = Array.isArray(node.props.items) ? node.props.items as Record<string, unknown>[] : [];
  return h('ol', { className: 'iui-timeline', 'data-iui-component': 'Timeline' },
    ...items.map((item, index) => {
      const status = pick(item.status, ['done', 'current', 'pending', 'error'], 'pending');
      const title = item.title === null || item.title === undefined ? '' : String(item.title);
      const description = typeof item.description === 'string' && item.description.length > 0 ? item.description : '';
      const time = typeof item.time === 'string' && item.time.length > 0 ? item.time : '';
      return h('li', { className: `iui-timeline-item iui-timeline-item--${status}`, key: index },
        h('div', { className: 'iui-timeline-head' },
          h('span', { className: 'iui-timeline-title' }, title),
          h('span', { className: `iui-badge iui-badge--${status}` }, TIMELINE_STATUS_LABEL[status] ?? status),
          time ? h('time', { className: 'iui-timeline-time' }, time) : null),
        description ? h('p', { className: 'iui-timeline-desc' }, description) : null);
    }));
}

/* ------------------------------------------------------------------ tabs */

function TabsView({ node, ctx }: ViewProps) {
  const tabs = Array.isArray(node.props.tabs) ? node.props.tabs as { label: string; content: ViewNode | null }[] : [];
  const rawDefault = typeof node.props.defaultIndex === 'number' ? Math.trunc(node.props.defaultIndex) : 0;
  const initial = tabs.length === 0 ? 0 : Math.min(tabs.length - 1, Math.max(0, rawDefault));
  const [index, setIndex] = React.useState(initial);
  const refs = React.useRef<Record<number, any>>({});
  if (tabs.length === 0) return h('div', { className: 'iui-empty', role: 'status' }, 'No tabs available.');
  const base = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-tabs`;
  const onKeyDown = (event: any) => {
    const key = String(event?.key ?? '');
    if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const next = nextTabIndex(index, key, tabs.length);
    setIndex(next);
    const target = refs.current[next];
    if (target && typeof target.focus === 'function') target.focus();
  };
  const current = Math.min(index, tabs.length - 1);
  return h('div', { className: 'iui-tabs', 'data-iui-component': 'Tabs' },
    h('div', { className: 'iui-tablist', role: 'tablist', 'aria-label': 'Tabs', onKeyDown },
      ...tabs.map((tab, tabIndex) => h('button', {
        key: `${tabIndex}`,
        ref: (el: any) => { refs.current[tabIndex] = el; },
        type: 'button',
        role: 'tab',
        id: `${base}-tab-${tabIndex}`,
        className: 'iui-tab',
        'aria-selected': tabIndex === current ? 'true' : 'false',
        'aria-controls': `${base}-panel-${tabIndex}`,
        tabIndex: tabIndex === current ? 0 : -1,
        onClick: () => setIndex(tabIndex),
      }, tab.label))),
    ...tabs.map((tab, tabIndex) => h('div', {
      key: `panel-${tabIndex}`,
      role: 'tabpanel',
      id: `${base}-panel-${tabIndex}`,
      'aria-labelledby': `${base}-tab-${tabIndex}`,
      className: 'iui-tabpanel',
      hidden: tabIndex !== current,
      tabIndex: 0,
    }, tab.content ? h(NodeView, { node: tab.content, ctx }) : null)));
}

/* ------------------------------------------------------------- accordion */

function AccordionView({ node, ctx }: ViewProps) {
  const items = Array.isArray(node.props.items)
    ? node.props.items as { title: string; content: ViewNode | null; defaultOpen: boolean }[]
    : [];
  const multiple = node.props.multiple !== false;
  const initial = React.useMemo(
    () => accordionOpenList(items.map(item => item.defaultOpen === true), multiple),
    [node.id, items.length, items.map(item => item.defaultOpen === true).join(','), multiple],
  );
  const [open, setOpen] = React.useState<boolean[]>(initial);
  const base = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-acc`;
  if (items.length === 0) return h('div', { className: 'iui-empty', role: 'status' }, 'No sections available.');
  const currentOpen = open.length === items.length ? open : initial;
  return h('div', { className: 'iui-accordion', 'data-iui-component': 'Accordion' },
    ...items.map((item, index) => {
      const expanded = currentOpen[index] === true;
      return h('div', { className: 'iui-accordion-item', key: index },
        h('h4', { className: 'iui-accordion-heading' },
          h('button', {
            type: 'button',
            className: 'iui-accordion-button',
            id: `${base}-button-${index}`,
            'aria-expanded': expanded ? 'true' : 'false',
            'aria-controls': `${base}-panel-${index}`,
            onClick: () => setOpen(toggleAccordion(currentOpen, index, multiple)),
          },
          h('span', null, item.title),
          h('span', { className: 'iui-accordion-chevron', 'aria-hidden': 'true' }, '▶'))),
        h('div', {
          className: 'iui-accordion-panel',
          id: `${base}-panel-${index}`,
          role: 'region',
          'aria-labelledby': `${base}-button-${index}`,
          hidden: !expanded,
        }, item.content ? h(NodeView, { node: item.content, ctx }) : null));
    }));
}

/* ---------------------------------------------------------------- router */

function NodeView(props: ViewProps): any {
  const { node, ctx } = props;
  let content: any;
  switch (node.type) {
    case 'Stack': content = h(StackView, props); break;
    case 'Grid': content = h(GridView, props); break;
    case 'Card': content = h(CardView, props); break;
    case 'Text': content = h(TextView, props); break;
    case 'Markdown': content = h(MarkdownView, props); break;
    case 'Code': content = h(CodeView, props); break;
    case 'Table': content = h(TableView, props); break;
    case 'Chart': content = h(ChartView, props); break;
    case 'Form': content = h(FormView, props); break;
    case 'Button': content = h(ButtonView, props); break;
    case 'Choice': content = h(ChoiceView, props); break;
    case 'Timeline': content = h(TimelineView, props); break;
    case 'Tabs': content = h(TabsView, props); break;
    case 'Accordion': content = h(AccordionView, props); break;
    default:
      content = h('div', { className: 'iui-empty', role: 'note', 'data-iui-component': 'Unsupported' },
        'Unsupported content.');
      break;
  }
  if (!node.error) return content;
  return h('div', null,
    content,
    h('p', { className: 'iui-node-error', role: 'note' }, 'Part of this view could not be evaluated.'));
}

class RendererErrorBoundary extends React.Component<{ children?: any }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  render(): any {
    if (this.state.failed) {
      return h('div', { className: 'iui-empty', role: 'note' }, 'This view could not be displayed.');
    }
    return this.props.children;
  }
}

/** Root renderer for one resolved ViewNode tree. */
export function NativeRenderer(props: NativeRendererProps): any {
  const ctx: RenderCtx = { widgetId: props.widgetId, interactions: props.interactions };
  return h(RendererErrorBoundary, null,
    h('div', { className: 'iui-root', 'data-iui-widget': props.widgetId },
      h(NodeView, { node: props.node, ctx })));
}

/** Small skeleton shown while a widget payload is loading. */
export function WidgetSkeleton(): any {
  return h('div', { className: 'iui-root iui-skeleton', role: 'status', 'aria-label': 'Loading UI' },
    h('div', { className: 'iui-skeleton-bar', style: { width: '40%' } }),
    h('div', { className: 'iui-skeleton-bar', style: { width: '100%' } }),
    h('div', { className: 'iui-skeleton-bar', style: { width: '70%' } }));
}

export type { FormField };
