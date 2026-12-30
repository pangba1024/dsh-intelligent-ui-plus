/**
 * Static HTML renderer for a resolved native view tree (M2 export).
 *
 * Produces inert, escaped markup from a `ViewNode` tree — the same structure
 * the React renderer renders — without React or a DOM. Used by the offline
 * HTML export (design §11.5 / §12.4): every model-provided value is escaped
 * text, links are https-only and inert, controls are disabled, charts become
 * SVG + a data table, and nothing executable is ever emitted.
 *
 * Pure: no React, DOM, storage or singletons.
 */
import type { ViewNode } from './view-model';
import { parseMarkdown, type BlockNode, type InlineNode } from './markdown-lite';
import {
  accordionOpenList, formFieldValue, formatCellValue, isChoiceSelected, stateValueOf, truncateLabel,
  type FormField, type SortDirection,
} from './interaction';
import { computeChartGeometry, type BarMark, type ChartKind, type PieSlice } from './chart-geometry';

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escAttr(text: string): string {
  return esc(text).replace(/"/g, '&quot;');
}

function safeIdPart(value: unknown): string {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'id';
}

function pick(value: unknown, allowed: readonly string[], fallback: string): string {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}

export interface StaticRenderOptions {
  /** Widget/export prefix for ids so multiple exports never collide. */
  readonly idPrefix?: string;
}

interface Ctx {
  readonly widgetId: string;
  readonly state: Readonly<Record<string, unknown>>;
}

function childrenOf(node: ViewNode, ctx: Ctx, depth: number): string {
  return node.children.map(child => renderNode(child, ctx, depth + 1)).join('');
}

/* ------------------------------------------------------------------ inline */

function renderInline(nodes: readonly InlineNode[]): string {
  return nodes.map((item): string => {
    switch (item.kind) {
      case 'text': return esc(item.text);
      case 'code': return `<code class="iui-inline-code">${esc(item.text)}</code>`;
      case 'strong': return `<strong>${renderInline(item.children)}</strong>`;
      case 'em': return `<em>${renderInline(item.children)}</em>`;
      case 'link': return `<a class="iui-link" title="${escAttr(item.href)}">${esc(item.text)}</a>`;
      default: return '';
    }
  }).join('');
}

function renderBlock(block: BlockNode): string {
  switch (block.kind) {
    case 'heading': {
      const level = Math.min(6, Math.max(2, block.level + 1));
      return `<h${level}>${renderInline(block.children)}</h${level}>`;
    }
    case 'paragraph': return `<p>${renderInline(block.children)}</p>`;
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul';
      return `<${tag}>${block.items.map(item => `<li>${renderInline(item)}</li>`).join('')}</${tag}>`;
    }
    case 'code': {
      const language = block.language ? ` class="language-${safeIdPart(block.language)}"` : '';
      return `<pre class="iui-code"><code${language}>${esc(block.text)}</code></pre>`;
    }
    case 'quote': return `<blockquote>${renderInline(block.children)}</blockquote>`;
    default: return '';
  }
}

/* ---------------------------------------------------------------- layout */

function renderStack(node: ViewNode, ctx: Ctx, depth: number): string {
  const direction = pick(node.props.direction, ['horizontal', 'vertical'], 'vertical');
  const gap = pick(node.props.gap, ['none', 'sm', 'md', 'lg'], 'md');
  const align = pick(node.props.align, ['stretch', 'start', 'center', 'end'], 'stretch');
  return `<div class="iui-stack iui-stack--${direction} iui-gap-${gap} iui-align-${align}" data-iui-component="Stack">${childrenOf(node, ctx, depth)}</div>`;
}

function renderGrid(node: ViewNode, ctx: Ctx, depth: number): string {
  const columns = Math.min(6, Math.max(1, typeof node.props.columns === 'number' ? Math.trunc(node.props.columns) : 2));
  const gap = pick(node.props.gap, ['none', 'sm', 'md', 'lg'], 'md');
  return `<div class="iui-grid iui-gap-${gap}" style="--iui-cols:${columns}" data-iui-component="Grid" role="group">${childrenOf(node, ctx, depth)}</div>`;
}

function renderCard(node: ViewNode, ctx: Ctx, depth: number): string {
  const tone = pick(node.props.tone, ['default', 'accent', 'success', 'warning', 'danger'], 'default');
  const title = typeof node.props.title === 'string' && node.props.title.length > 0 ? node.props.title : null;
  const titleId = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-title`;
  const heading = title ? `<h3 class="iui-card-title" id="${titleId}">${esc(title)}</h3>` : '';
  const label = title ? ` aria-labelledby="${titleId}"` : '';
  return `<section class="iui-card iui-card--${tone}"${label} data-iui-component="Card">${heading}<div class="iui-card-body">${childrenOf(node, ctx, depth)}</div></section>`;
}

/* ------------------------------------------------------------------ text */

function renderText(node: ViewNode): string {
  const variant = pick(node.props.variant, ['body', 'title', 'subtitle', 'caption', 'label', 'code', 'muted'], 'body');
  const weight = pick(node.props.weight, ['normal', 'medium', 'semibold', 'bold'], 'normal');
  const tone = pick(node.props.tone, ['default', 'muted', 'accent', 'success', 'warning', 'danger'], 'default');
  const text = node.props.text === null || node.props.text === undefined ? '' : String(node.props.text);
  const className = `iui-text iui-text--${variant} iui-weight-${weight} iui-tone-${tone}`;
  if (variant === 'code') return `<code class="${className}" data-iui-component="Text">${esc(text)}</code>`;
  const tag = variant === 'title' ? 'h2' : variant === 'subtitle' ? 'h3' : 'p';
  return `<${tag} class="${className}" data-iui-component="Text">${esc(text)}</${tag}>`;
}

function renderMarkdown(node: ViewNode): string {
  const tone = pick(node.props.tone, ['default', 'muted'], 'default');
  const blocks = parseMarkdown(node.props.content);
  return `<div class="iui-markdown iui-markdown--${tone} iui-tone-${tone}" data-iui-component="Markdown">${blocks.map(renderBlock).join('')}</div>`;
}

function renderCode(node: ViewNode): string {
  const code = node.props.code === null || node.props.code === undefined ? '' : String(node.props.code);
  const language = typeof node.props.language === 'string' ? node.props.language : '';
  const title = typeof node.props.title === 'string' ? node.props.title : '';
  const lineNumbers = node.props.lineNumbers === true;
  const body = lineNumbers
    ? code.split('\n').map((line, index) => `<span class="iui-code-line"><span class="iui-code-ln" aria-hidden="true">${index + 1}</span><span>${esc(line.length > 0 ? line : ' ')}</span></span>`).join('')
    : esc(code);
  const caption = title || language
    ? `<figcaption>${title ? `<span>${esc(title)}</span>` : ''}${language ? `<span>${esc(language)}</span>` : ''}</figcaption>`
    : '';
  const className = language ? ` class="language-${safeIdPart(language)}"` : '';
  const label = title || (language ? `${language} code` : 'Code');
  return `<figure class="iui-code" data-iui-component="Code">${caption}<pre tabindex="0" aria-label="${escAttr(label)}"><code${className}>${body}</code></pre></figure>`;
}

/* ----------------------------------------------------------------- table */

function renderTable(node: ViewNode): string {
  const columns = Array.isArray(node.props.columns) ? node.props.columns.map(String) : [];
  const rows = Array.isArray(node.props.rows)
    ? node.props.rows.filter((row: unknown): row is Record<string, unknown> => row !== null && typeof row === 'object' && !Array.isArray(row))
    : [];
  const caption = typeof node.props.caption === 'string' ? node.props.caption : '';
  if (rows.length === 0) {
    const dataRef = typeof node.props.dataRef === 'string' && node.props.dataRef.length > 0;
    return `<div class="iui-empty" role="status" data-iui-component="Table">${dataRef ? 'Table data is unavailable.' : 'No rows to display.'}</div>`;
  }
  const head = `<thead><tr>${columns.map(column => `<th scope="col">${esc(column)}</th>`).join('')}</tr></thead>`;
  const body = rows.map(row => `<tr>${columns.map(column => {
    const value = row[column];
    const numeric = typeof value === 'number';
    return `<td${numeric ? ' class="iui-table-num"' : ''}>${esc(formatCellValue(value))}</td>`;
  }).join('')}</tr>`).join('');
  return `<div class="iui-table-wrap" data-iui-component="Table"><div class="iui-table-scroll"><table class="iui-table"><caption class="iui-sr-only">${esc(caption || 'Data table')}</caption>${head}<tbody>${body}</tbody></table></div></div>`;
}

/* ----------------------------------------------------------------- chart */

function seriesVar(index: number): string {
  return `var(--iui-series-${(index % 8) + 1})`;
}

function barPath(bar: BarMark): string {
  const r = Math.min(4, bar.width / 2, bar.height);
  const { x, y, width: w, height } = bar;
  if (r <= 0) return `M ${x} ${y} h ${w} v ${height} h ${-w} Z`;
  const bottom = y + height;
  if (bar.value >= 0) {
    return `M ${x} ${bottom} L ${x} ${y + r} Q ${x} ${y} ${x + r} ${y} L ${x + w - r} ${y} Q ${x + w} ${y} ${x + w} ${y + r} L ${x + w} ${bottom} Z`;
  }
  return `M ${x} ${y} L ${x + w} ${y} L ${x + w} ${bottom - r} Q ${x + w} ${bottom} ${x + w - r} ${bottom} L ${x + r} ${bottom} Q ${x} ${bottom} ${x} ${bottom - r} Z`;
}

function pieSummary(slices: readonly PieSlice[]): string {
  return slices.map(slice => `${slice.label}: ${Math.round(slice.fraction * 100)}%`).join(', ');
}

function renderChart(node: ViewNode): string {
  const kind = pick(node.props.kind, ['line', 'bar', 'area', 'pie'], 'bar') as ChartKind;
  const rows = Array.isArray(node.props.data)
    ? node.props.data.filter((row: unknown): row is Record<string, unknown> => row !== null && typeof row === 'object' && !Array.isArray(row))
    : [];
  const series = Array.isArray(node.props.series) ? node.props.series.map(String) : [];
  const x = typeof node.props.x === 'string' ? node.props.x : undefined;
  const title = typeof node.props.title === 'string' ? node.props.title : '';
  const geometry = computeChartGeometry({ kind, rows, x, series });
  if (!geometry.hasData) {
    return `<div class="iui-empty" role="status" data-iui-component="Chart">${esc(title ? `${title}: no chart data available.` : 'No chart data available.')}</div>`;
  }
  const plot = geometry.plot!;
  const colors = (index: number) => seriesVar(index);
  const ariaLabel = title ? `${title}: ${kind} chart` : `${kind} chart`;
  const svg: string[] = [];
  svg.push(`<title>${esc(title || ariaLabel)}</title>`);
  if (kind === 'pie') {
    geometry.slices.forEach((slice) => {
      const label = `${slice.label}: ${formatCellValue(slice.value)} (${Math.round(slice.fraction * 100)}%)`;
      svg.push(`<path d="${escAttr(slice.path)}" fill="${colors(slice.colorIndex)}" stroke="var(--iui-surface)" stroke-width="2" role="img" aria-label="${escAttr(label)}" data-iui-mark="slice"><title>${esc(label)}</title></path>`);
    });
  } else {
    geometry.ticks.forEach((tick) => {
      svg.push(`<line x1="${plot.left}" x2="${plot.right}" y1="${tick.y}" y2="${tick.y}" stroke="var(--iui-grid)" stroke-width="1"></line>`);
      svg.push(`<text x="${plot.left - 6}" y="${tick.y + 4}" text-anchor="end" fill="var(--iui-muted)" font-size="11">${esc(tick.label)}</text>`);
    });
    const band = plot.width / Math.max(geometry.labels.length, 1);
    const every = Math.max(1, Math.ceil(geometry.labels.length / 8));
    geometry.labels.forEach((label, index) => {
      if (index % every !== 0) return;
      svg.push(`<text x="${plot.left + band * (index + 0.5)}" y="${geometry.height - 10}" text-anchor="middle" fill="var(--iui-muted)" font-size="11">${esc(truncateLabel(label, 12))}</text>`);
    });
    const zeroTick = geometry.ticks.find(tick => Math.abs(tick.value) < 1e-9);
    if (zeroTick) {
      svg.push(`<line x1="${plot.left}" x2="${plot.right}" y1="${zeroTick.y}" y2="${zeroTick.y}" stroke="var(--iui-muted)" stroke-width="1"></line>`);
    }
    if (kind === 'area') {
      geometry.areas.forEach((d, index) => {
        svg.push(`<path d="${escAttr(d)}" fill="${colors(index)}" fill-opacity="0.1" stroke="none"></path>`);
      });
    }
    if (kind === 'bar') {
      geometry.bars.forEach((bar) => {
        const label = `${bar.series} · ${bar.label}: ${formatCellValue(bar.value)}`;
        svg.push(`<path d="${escAttr(barPath(bar))}" fill="${colors(bar.seriesIndex)}" role="img" aria-label="${escAttr(label)}" data-iui-mark="bar"><title>${esc(label)}</title></path>`);
      });
    } else {
      geometry.lines.forEach((d, index) => {
        svg.push(`<path d="${escAttr(d)}" fill="none" stroke="${colors(index)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>`);
      });
      geometry.points.forEach((point) => {
        const label = `${point.series} · ${point.label}: ${formatCellValue(point.value)}`;
        svg.push(`<circle cx="${point.x}" cy="${point.y}" r="4" fill="${colors(point.seriesIndex)}" stroke="var(--iui-surface)" stroke-width="2" role="img" aria-label="${escAttr(label)}" data-iui-mark="point"><title>${esc(label)}</title></circle>`);
      });
    }
  }
  const viewBox = kind === 'pie' ? '0 0 240 240' : `0 0 ${geometry.width} ${geometry.height}`;
  const svgText = `<svg viewBox="${viewBox}" role="img" aria-label="${escAttr(kind === 'pie' ? `${ariaLabel}: ${pieSummary(geometry.slices)}` : ariaLabel)}"${kind === 'pie' ? ' class="iui-chart-pie-svg"' : ''} preserveAspectRatio="xMidYMid meet">${svg.join('')}</svg>`;
  const legend = kind === 'pie'
    ? geometry.slices.map(slice => `<li><span class="iui-legend-swatch" style="background:${colors(slice.colorIndex)}" aria-hidden="true"></span><span>${esc(`${slice.label} (${Math.round(slice.fraction * 100)}%)`)}</span></li>`).join('')
    : geometry.legend.length >= 2
      ? geometry.legend.map(entry => `<li><span class="iui-legend-swatch" style="background:${colors(entry.colorIndex)}" aria-hidden="true"></span><span>${esc(entry.series)}</span></li>`).join('')
      : '';
  const dataTable = kind === 'pie'
    ? `<table><caption class="iui-sr-only">${esc(title || 'Chart data')}</caption><thead><tr><th scope="col">Label</th><th scope="col">Value</th></tr></thead><tbody>${geometry.slices.map(slice => `<tr><td>${esc(slice.label)}</td><td class="iui-table-num">${esc(formatCellValue(slice.value))}</td></tr>`).join('')}</tbody></table>`
    : `<table><caption class="iui-sr-only">${esc(title || 'Chart data')}</caption><thead><tr><th scope="col">${esc(x || 'Label')}</th>${geometry.series.map(name => `<th scope="col">${esc(name)}</th>`).join('')}</tr></thead><tbody>${rows.map((row, rowIndex) => `<tr><td>${esc(geometry.labels[rowIndex] ?? String(rowIndex + 1))}</td>${geometry.series.map(name => `<td class="iui-table-num">${esc(formatCellValue(row[name]))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  return `<figure class="iui-chart" data-iui-component="Chart" style="margin:0">${title ? `<figcaption class="iui-chart-title">${esc(title)}</figcaption>` : ''}${svgText}${legend ? `<ul class="iui-legend" aria-label="Legend">${legend}</ul>` : ''}<details class="iui-chart-table"><summary>Show data table</summary>${dataTable}</details></figure>`;
}

/* ------------------------------------------------------------------ form */

function renderForm(node: ViewNode, ctx: Ctx): string {
  const fields = Array.isArray(node.props.fields) ? node.props.fields as FormField[] : [];
  const submitLabel = typeof node.props.submitLabel === 'string' && node.props.submitLabel.length > 0 ? node.props.submitLabel : '';
  const formId = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-form`;
  const rows = fields.map((field, index) => {
    const fieldId = `${formId}-${safeIdPart(field.name || String(index))}-${index}`;
    const current = formFieldValue(field, ctx.state);
    if (field.type === 'checkbox') {
      const checked = current === true ? ' checked' : '';
      return `<div class="iui-field"><label class="iui-field-check" for="${fieldId}"><input id="${fieldId}" name="${escAttr(field.name)}" type="checkbox"${checked} disabled><span>${esc(field.label || field.name)}</span></label></div>`;
    }
    const common = `id="${fieldId}" name="${escAttr(field.name)}" disabled`;
    let control: string;
    if (field.type === 'textarea') {
      control = `<textarea ${common} class="iui-textarea">${esc(current === null || current === undefined ? '' : String(current))}</textarea>`;
    } else if (field.type === 'select') {
      const options = field.options ?? [];
      const selected = typeof current === 'string' && options.includes(current) ? current : options[0] ?? '';
      control = `<select ${common} class="iui-select">${options.map(option => `<option value="${escAttr(option)}"${option === selected ? ' selected' : ''}>${esc(option)}</option>`).join('')}</select>`;
    } else if (field.type === 'slider') {
      const min = typeof field.min === 'number' ? field.min : 0;
      const max = typeof field.max === 'number' ? field.max : 100;
      const step = typeof field.step === 'number' ? field.step : 1;
      const numeric = typeof current === 'number' ? current : Number(current ?? min);
      control = `<input ${common} class="iui-input" type="range" min="${escAttr(String(min))}" max="${escAttr(String(max))}" step="${escAttr(String(step))}" value="${escAttr(String(Number.isFinite(numeric) ? numeric : min))}" aria-valuetext="${escAttr(String(numeric))}"><output class="iui-field-hint">${esc(String(numeric))}</output>`;
    } else {
      const type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text';
      const placeholder = field.placeholder ? ` placeholder="${escAttr(field.placeholder)}"` : '';
      const value = current === null || current === undefined ? '' : String(current);
      control = `<input ${common} class="iui-input" type="${type}"${placeholder} value="${escAttr(value)}">`;
    }
    return `<div class="iui-field"><label class="iui-field-label" for="${fieldId}">${esc(field.label || field.name)}${field.required ? '<span aria-hidden="true"> *</span>' : ''}</label>${control}</div>`;
  }).join('');
  const actions = submitLabel ? `<div class="iui-form-actions"><button type="button" class="iui-button iui-button--primary" disabled>${esc(submitLabel)}</button></div>` : '';
  return `<form class="iui-form" id="${formId}" role="form" data-iui-component="Form">${rows}${actions}</form>`;
}

/* ---------------------------------------------------------------- others */

function renderButton(node: ViewNode): string {
  const label = node.props.label === null || node.props.label === undefined ? '' : String(node.props.label);
  const variant = pick(node.props.variant, ['primary', 'secondary', 'ghost', 'danger'], 'secondary');
  return `<button type="button" class="iui-button iui-button--${variant}" disabled data-iui-component="Button">${esc(label || 'Button')}</button>`;
}

function renderChoice(node: ViewNode, ctx: Ctx): string {
  const options = Array.isArray(node.props.options)
    ? node.props.options as { value?: string; label?: string; content?: ViewNode }[]
    : node.children.map((child): { value?: string; label?: string; content?: ViewNode } => ({ content: child }));
  const multiple = node.props.multiple === true;
  const title = typeof node.props.title === 'string' && node.props.title.length > 0 ? node.props.title : '';
  const rawName = typeof node.props.name === 'string' && node.props.name.length > 0 ? node.props.name : `$${node.id}_choice`;
  const stateName = rawName.startsWith('$') ? rawName : `$${rawName}`;
  const current = stateValueOf(ctx.state, stateName);
  const groupId = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-choice`;
  const legend = title ? `<legend id="${groupId}-legend">${esc(title)}</legend>` : '';
  const inputs = options.map((option, index) => {
    const id = `${groupId}-${index}`;
    const value = typeof option.value === 'string' ? option.value : `opt_${index}`;
    const checked = isChoiceSelected(current, value, multiple);
    const label = option.content ? renderNode(option.content, ctx, 1) : esc(option.label ?? value);
    return `<label class="iui-choice-option" for="${id}"><input id="${id}" type="${multiple ? 'checkbox' : 'radio'}" name="${groupId}" value="${escAttr(value)}"${checked ? ' checked' : ''} disabled><span class="iui-choice-content">${label}</span></label>`;
  }).join('');
  return `<fieldset class="iui-choice" role="${multiple ? 'group' : 'radiogroup'}" aria-labelledby="${title ? `${groupId}-legend` : undefined}" data-iui-component="Choice">${legend}<div class="iui-choice-options">${inputs}</div></fieldset>`;
}

const TIMELINE_STATUS_LABEL: Record<string, string> = {
  done: 'Done', current: 'In progress', pending: 'Pending', error: 'Error',
};

function renderTimeline(node: ViewNode): string {
  const items = Array.isArray(node.props.items) ? node.props.items as Record<string, unknown>[] : [];
  const list = items.map((item) => {
    const status = pick(item.status, ['done', 'current', 'pending', 'error'], 'pending');
    const title = item.title === null || item.title === undefined ? '' : String(item.title);
    const description = typeof item.description === 'string' && item.description.length > 0 ? item.description : '';
    const time = typeof item.time === 'string' && item.time.length > 0 ? item.time : '';
    return `<li class="iui-timeline-item iui-timeline-item--${status}"><div class="iui-timeline-head"><span class="iui-timeline-title">${esc(title)}</span><span class="iui-badge iui-badge--${status}">${esc(TIMELINE_STATUS_LABEL[status] ?? status)}</span>${time ? `<time class="iui-timeline-time">${esc(time)}</time>` : ''}</div>${description ? `<p class="iui-timeline-desc">${esc(description)}</p>` : ''}</li>`;
  }).join('');
  return `<ol class="iui-timeline" data-iui-component="Timeline">${list}</ol>`;
}

function renderTabs(node: ViewNode, ctx: Ctx, depth: number): string {
  const tabs = Array.isArray(node.props.tabs) ? node.props.tabs as { label?: string; content?: ViewNode | null }[] : [];
  if (tabs.length === 0) return '<div class="iui-empty" role="status">No tabs available.</div>';
  const rawDefault = typeof node.props.defaultIndex === 'number' ? Math.trunc(node.props.defaultIndex) : 0;
  const current = Math.min(tabs.length - 1, Math.max(0, rawDefault));
  const base = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-tabs`;
  const tablist = tabs.map((tab, tabIndex) => `<button type="button" role="tab" id="${base}-tab-${tabIndex}" class="iui-tab" aria-selected="${tabIndex === current ? 'true' : 'false'}" aria-controls="${base}-panel-${tabIndex}" tabindex="${tabIndex === current ? 0 : -1}" disabled>${esc(String(tab.label ?? ''))}</button>`).join('');
  // Static export: show every panel so exported content is complete.
  const panels = tabs.map((tab, tabIndex) => `<div role="tabpanel" id="${base}-panel-${tabIndex}" aria-labelledby="${base}-tab-${tabIndex}" class="iui-tabpanel" tabindex="0"${tabIndex !== current ? ' hidden' : ''}>${tab.content ? renderNode(tab.content, ctx, depth + 1) : ''}</div>`).join('');
  return `<div class="iui-tabs" data-iui-component="Tabs"><div class="iui-tablist" role="tablist" aria-label="Tabs">${tablist}</div>${panels}</div>`;
}

function renderAccordion(node: ViewNode, ctx: Ctx, depth: number): string {
  const items = Array.isArray(node.props.items) ? node.props.items as { title?: string; content?: ViewNode | null; defaultOpen?: boolean }[] : [];
  const multiple = node.props.multiple !== false;
  const open = accordionOpenList(items.map(item => item.defaultOpen === true), multiple);
  const base = `${safeIdPart(ctx.widgetId)}-${safeIdPart(node.id)}-acc`;
  if (items.length === 0) return '<div class="iui-empty" role="status">No sections available.</div>';
  return `<div class="iui-accordion" data-iui-component="Accordion">${items.map((item, index) => `<div class="iui-accordion-item"><h4 class="iui-accordion-heading"><button type="button" class="iui-accordion-button" id="${base}-button-${index}" aria-expanded="${open[index] === true ? 'true' : 'false'}" aria-controls="${base}-panel-${index}" disabled><span>${esc(String(item.title ?? ''))}</span><span class="iui-accordion-chevron" aria-hidden="true">▶</span></button></h4><div class="iui-accordion-panel" id="${base}-panel-${index}" role="region" aria-labelledby="${base}-button-${index}"${open[index] === true ? '' : ' hidden'}>${item.content ? renderNode(item.content, ctx, depth + 1) : ''}</div></div>`).join('')}</div>`;
}

function renderNode(node: ViewNode, ctx: Ctx, depth: number): string {
  if (depth > 80) return '';
  const content = (() => {
    switch (node.type) {
      case 'Stack': return renderStack(node, ctx, depth);
      case 'Grid': return renderGrid(node, ctx, depth);
      case 'Card': return renderCard(node, ctx, depth);
      case 'Text': return renderText(node);
      case 'Markdown': return renderMarkdown(node);
      case 'Code': return renderCode(node);
      case 'Table': return renderTable(node);
      case 'Chart': return renderChart(node);
      case 'Form': return renderForm(node, ctx);
      case 'Button': return renderButton(node);
      case 'Choice': return renderChoice(node, ctx);
      case 'Timeline': return renderTimeline(node);
      case 'Tabs': return renderTabs(node, ctx, depth);
      case 'Accordion': return renderAccordion(node, ctx, depth);
      default: return '<div class="iui-empty" role="note" data-iui-component="Unsupported">Unsupported content.</div>';
    }
  })();
  if (!node.error) return content;
  return `${content}<p class="iui-node-error" role="note">Part of this view could not be evaluated.</p>`;
}

/** Render one resolved view tree into inert static HTML. */
export function renderViewToStaticHtml(root: ViewNode, options: StaticRenderOptions = {}): string {
  const ctx: Ctx = { widgetId: options.idPrefix ?? 'export', state: {} };
  return `<div class="iui-root" data-iui-widget="${escAttr(ctx.widgetId)}" data-iui-export-mode="static">${renderNode(root, ctx, 0)}</div>`;
}

/** Render one resolved view tree into inert static HTML with explicit business state (exported values). */
export function renderViewToStaticHtmlWithState(
  root: ViewNode,
  state: Readonly<Record<string, unknown>>,
  options: StaticRenderOptions = {},
): string {
  const ctx: Ctx = { widgetId: options.idPrefix ?? 'export', state };
  return `<div class="iui-root" data-iui-widget="${escAttr(ctx.widgetId)}" data-iui-export-mode="static">${renderNode(root, ctx, 0)}</div>`;
}

/** Small stable DOM id for a static export (never model-controlled). */
export function staticExportId(artifactId: string, revision: number): string {
  return `${safeIdPart(artifactId)}-r${revision}`;
}

export type { SortDirection };
