/**
 * Local export pipelines (design §11.5, §12.4, appendix K):
 * - HTML: offline-openable single file; the resolved view tree is rendered
 *   into inert markup by `components/static-html` (the same components users
 *   saw, resolved with the selected business state + read-only DataRefs),
 *   plus the inline stylesheet and a JSON `application/json` copy of the
 *   program for re-import. No model scripts, no remote assets, no network.
 * - JSON: the validated program IR + revision metadata; re-importable as a
 *   `ui_render` JSON tree.
 * - Markdown: semantic export of the rendered content (headings, paragraphs,
 *   lists, tables, code, chart data tables).
 *
 * Privacy defaults: exports never include credentials, DataRef raw data or
 * `_meta`; business state is included only when `includeState: true` and even
 * then only the Artifact-scope business StateBucket value (never view or
 * transient state).
 *
 * Layer: bridge (glue around the components renderer). No parsing/validation.
 */
import { buildViewModel, defaultState, type ViewNode } from '../components/view-model';
import { renderViewToStaticHtmlWithState, staticExportId } from '../components/static-html';
import { parseMarkdown, type BlockNode, type InlineNode } from '../components/markdown-lite';
import { formatCellValue } from '../components/interaction';
import { computeChartGeometry, type ChartKind } from '../components/chart-geometry';
import { CLIENT_CSS } from '../client/styles';
import { NATIVE_COMPONENTS } from '../components/definitions';
import type { CatalogProgram, Revision, StateBucket } from '../shared/types';
import type { ExportRequestBody, ExportResponse, ExportResponseItem, WireDataRef, WireError } from '../shared/wire';
import type { IuiHost } from './versioning';

const MAX_EXPORT_BYTES = 2 * 1024 * 1024;

/** DataRef ids referenced by a program (`dataRef` props and `@Data("tool:…")` calls). */
function collectDataRefIds(program: CatalogProgram): string[] {
  const ids = new Set<string>();
  const pattern = /^tool:[A-Za-z0-9_.:-]{1,120}$/;
  const visit = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      if (key === 'dataRef' && pattern.test(value)) ids.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (record.k === 'call' && record.name === 'Data' && Array.isArray(record.args) && record.args.length === 1) {
      const arg = record.args[0] as Record<string, unknown> | undefined;
      if (arg && arg.k === 'lit' && typeof arg.v === 'string' && pattern.test(arg.v)) ids.add(arg.v);
    }
    for (const [childKey, child] of Object.entries(record)) {
      if (childKey === '__proto__' || childKey === 'prototype' || childKey === 'constructor') continue;
      visit(child, childKey);
    }
  };
  visit(program);
  return [...ids].sort();
}

/* ------------------------------------------------------------ export HTML */

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

export const EXPORT_HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export function buildExportHtml(input: {
  readonly title: string;
  readonly artifactId: string;
  readonly revision: number;
  readonly renderedHtml: string;
  readonly program: CatalogProgram;
  readonly state?: Record<string, unknown> | null;
}): string {
  const json = JSON.stringify({
    schemaVersion: 1, artifactId: input.artifactId, revision: input.revision, title: input.title,
    program: input.program, ...(input.state ? { state: input.state } : {}),
  })
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const css = `${CLIENT_CSS}\nbody { margin: 0; padding: 16px; }\n`.replace(/<\/style/gi, '<\\/style');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(EXPORT_HTML_CSP)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="generator" content="dsh-intelligent-ui-plus">',
    `<title>${escapeHtml(input.title)}</title>`,
    `<style>${css}</style>`,
    '</head>',
    '<body>',
    `<main class="iui-root" data-iui-export="${escapeAttr(input.artifactId)}" data-iui-revision="${input.revision}" data-iui-export-mode="static">`,
    input.renderedHtml,
    '</main>',
    `<script type="application/json" id="iui-export-program">${json}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/* -------------------------------------------------------- export Markdown */

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function inlineToMd(nodes: readonly InlineNode[]): string {
  return nodes.map((node): string => {
    switch (node.kind) {
      case 'text': return node.text;
      case 'code': return `\`${node.text.replace(/`/g, '\\`')}\``;
      case 'strong': return `**${inlineToMd(node.children)}**`;
      case 'em': return `*${inlineToMd(node.children)}*`;
      case 'link': return `[${node.text}](${node.href})`;
      default: return '';
    }
  }).join('');
}

function blockToMd(block: BlockNode): string {
  switch (block.kind) {
    case 'heading': return `${'#'.repeat(Math.min(6, Math.max(1, block.level + 1)))} ${inlineToMd(block.children)}`;
    case 'paragraph': return inlineToMd(block.children);
    case 'list': return block.items.map((item, index) => `${block.ordered ? `${index + 1}.` : '-'} ${inlineToMd(item)}`).join('\n');
    case 'code': return `\`\`\`${block.language}\n${block.text}\n\`\`\``;
    case 'quote': return `> ${inlineToMd(block.children)}`;
    default: return '';
  }
}

function tableToMd(columns: readonly string[], rows: readonly Record<string, unknown>[]): string {
  if (columns.length === 0) return '';
  const header = `| ${columns.map(column => escapeCell(column)).join(' | ')} |`;
  const divider = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map(row => `| ${columns.map(column => escapeCell(formatCellValue(row[column]))).join(' | ')} |`);
  return [header, divider, ...body].join('\n');
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Semantic Markdown export from the resolved view tree. */
export function renderNodeToMarkdown(node: ViewNode, depth = 0): string {
  if (depth > 80) return '';
  const props = node.props ?? {};
  const join = (items: string[]): string => items.filter(text => text.length > 0).join('\n\n');
  switch (node.type) {
    case 'Stack':
    case 'Grid':
      return join(node.children.map(child => renderNodeToMarkdown(child, depth + 1)));
    case 'Card': {
      const title = typeof props.title === 'string' && props.title.length > 0 ? `### ${oneLine(props.title)}\n\n` : '';
      return title + join(node.children.map(child => renderNodeToMarkdown(child, depth + 1)));
    }
    case 'Text': {
      const text = props.text === null || props.text === undefined ? '' : String(props.text);
      const variant = typeof props.variant === 'string' ? props.variant : 'body';
      if (variant === 'title') return `## ${text}`;
      if (variant === 'subtitle') return `### ${text}`;
      if (variant === 'caption' || variant === 'label' || variant === 'muted') return `_${text}_`;
      if (variant === 'code') return `\`${text}\``;
      return text;
    }
    case 'Markdown':
      return typeof props.content === 'string' ? parseMarkdown(props.content).map(blockToMd).join('\n\n') : '';
    case 'Code': {
      const language = typeof props.language === 'string' ? props.language : '';
      const title = typeof props.title === 'string' && props.title.length > 0 ? `**${oneLine(props.title)}**\n\n` : '';
      return `${title}\`\`\`${language}\n${props.code === null || props.code === undefined ? '' : String(props.code)}\n\`\`\``;
    }
    case 'Table': {
      const columns = Array.isArray(props.columns) ? props.columns.map(String) : [];
      const rows = Array.isArray(props.rows) ? props.rows as Record<string, unknown>[] : [];
      const caption = typeof props.caption === 'string' && props.caption.length > 0 ? `**${oneLine(props.caption)}**\n\n` : '';
      return caption + tableToMd(columns, rows);
    }
    case 'Chart': {
      const kind = (typeof props.kind === 'string' ? props.kind : 'bar') as ChartKind;
      const rows = Array.isArray(props.data) ? props.data as Record<string, unknown>[] : [];
      const series = Array.isArray(props.series) ? props.series.map(String) : [];
      const x = typeof props.x === 'string' ? props.x : undefined;
      const title = typeof props.title === 'string' && props.title.length > 0 ? `### ${oneLine(props.title)}\n\n` : '';
      if (rows.length === 0) return title;
      const geometry = computeChartGeometry({ kind, rows, x, series });
      if (!geometry.hasData) return title;
      if (kind === 'pie' && geometry.slices && geometry.slices.length > 0) {
        const table = tableToMd(['Label', 'Value'], geometry.slices.map(slice => ({ Label: slice.label, Value: slice.value })));
        return title + `_${kind} chart_\n\n` + table;
      }
      const names = geometry.series && geometry.series.length > 0 ? [...geometry.series] : series;
      const labels = geometry.labels ?? [];
      const columns = [x || 'Label', ...names];
      const dataRows = rows.map((row, index) => {
        const out: Record<string, unknown> = {};
        out[columns[0]!] = labels[index] ?? String(index + 1);
        for (const name of names) out[name] = row[name];
        return out;
      });
      return title + `_${kind} chart_\n\n` + tableToMd(columns, dataRows);
    }
    case 'Form': {
      const fields = Array.isArray(props.fields) ? props.fields as Record<string, unknown>[] : [];
      const lines = fields.map((field) => {
        const label = typeof field.label === 'string' && field.label.length > 0 ? field.label : String(field.name ?? 'Field');
        const type = typeof field.type === 'string' ? field.type : 'text';
        const options = Array.isArray(field.options) && field.options.length > 0 ? `: ${field.options.map(String).join(', ')}` : '';
        const value = field.value === undefined || field.value === null || field.value === '' ? '' : ` = ${oneLine(formatCellValue(field.value))}`;
        return `- [ ] **${label}** _(${type}${options})_${value}`;
      });
      return lines.length > 0 ? lines.join('\n') : '';
    }
    case 'Button': {
      const label = typeof props.label === 'string' ? props.label : 'Button';
      return `[${label}]`;
    }
    case 'Choice': {
      const title = typeof props.title === 'string' && props.title.length > 0 ? `**${oneLine(props.title)}**\n\n` : '';
      const options: { label?: string; content?: ViewNode }[] = Array.isArray(props.options)
        ? props.options as { label?: string; content?: ViewNode }[]
        : node.children.map(child => ({ content: child }));
      const lines = options.map((option) => {
        const content = option.content ? renderNodeToMarkdown(option.content, depth + 1) : (option.label ?? '');
        return `- ${oneLine(content)}`;
      });
      return title + lines.join('\n');
    }
    case 'Timeline': {
      const items = Array.isArray(props.items) ? props.items as Record<string, unknown>[] : [];
      return items.map((item) => {
        const title = oneLine(formatCellValue(item.title ?? ''));
        const status = typeof item.status === 'string' ? ` _(${item.status})_` : '';
        const description = typeof item.description === 'string' && item.description.length > 0 ? `\n  ${oneLine(item.description)}` : '';
        return `- **${title}**${status}${description}`;
      }).join('\n');
    }
    case 'Tabs': {
      const tabs = Array.isArray(props.tabs) ? props.tabs as { label?: string; content?: ViewNode | null }[] : [];
      return tabs.map((tab) => {
        const label = typeof tab.label === 'string' ? tab.label : 'Tab';
        const content = tab.content ? renderNodeToMarkdown(tab.content, depth + 1) : '';
        return `### ${label}\n\n${content}`;
      }).join('\n\n');
    }
    case 'Accordion': {
      const items = Array.isArray(props.items) ? props.items as { title?: string; content?: ViewNode | null }[] : [];
      return items.map((item) => {
        const title = typeof item.title === 'string' ? item.title : 'Section';
        const content = item.content ? renderNodeToMarkdown(item.content, depth + 1) : '';
        return `#### ${title}\n\n${content}`;
      }).join('\n\n');
    }
    default:
      return '';
  }
}

/* --------------------------------------------------------------- service */

function buildView(program: CatalogProgram, state: Record<string, unknown>, dataRefs: Readonly<Record<string, WireDataRef>>): ViewNode | null {
  const view = buildViewModel(program, { state: { ...defaultState(program), ...state }, dataRefs });
  return view.root;
}

/** Named JSON tree (`root` + `nodes` map) that `ui_render`/`compileProgram` accepts for re-import. */
function reimportTree(program: CatalogProgram): Record<string, unknown> {
  const nodes: Record<string, unknown> = {};
  for (const node of program.nodes) {
    nodes[node.id] = {
      type: node.type,
      props: node.props,
      ...(node.children !== undefined ? { children: node.children } : {}),
    };
  }
  return {
    root: program.root,
    nodes,
    ...(program.state ? { state: program.state } : {}),
  };
}

function safeFilename(title: string, artifactId: string, revision: number, extension: string): string {
  const slug = title.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${slug || artifactId}-r${revision}.${extension}`;
}

export function exportArtifact(host: IuiHost, raw: unknown): ExportResponse | { readonly ok: false; readonly error: WireError } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'request body must be an object' } };
  }
  const body = raw as Partial<ExportRequestBody>;
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  const artifactId = typeof body.artifactId === 'string' ? body.artifactId : '';
  const owned = host.requireOwnedArtifact(sessionId, artifactId);
  if (!owned.ok) return { ok: false, error: owned.error };
  const artifact = owned.artifact;
  const revisionNumber = body.revision === undefined ? artifact.headRevision : body.revision;
  if (!Number.isInteger(revisionNumber) || revisionNumber < 1) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'revision must be a positive integer', path: 'revision' } };
  }
  const revision: Revision | undefined = host.store.getRevision(artifact.id, revisionNumber);
  if (!revision || revision.program.kind !== 'catalog') {
    return { ok: false, error: { code: 'ARTIFACT_NOT_FOUND', message: `revision ${revisionNumber} of ${artifact.id} is unavailable` } };
  }
  const format = body.format ?? 'html';
  if (format !== 'html' && format !== 'json' && format !== 'markdown') {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'format must be html, json or markdown', path: 'format' } };
  }
  if (body.includeState !== undefined && typeof body.includeState !== 'boolean') {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'includeState must be a boolean', path: 'includeState' } };
  }
  const includeState = body.includeState === true;
  const program = revision.program;
  const title = revision.title ?? artifact.title;
  const warnings: string[] = [];
  const dataRefIds = collectDataRefIds(program);
  const dataRefs: Record<string, WireDataRef> = {};
  for (const id of dataRefIds) {
    const resolved = host.resolveDataRefForExport(id, sessionId, artifact.id);
    if (resolved) dataRefs[id] = resolved;
  }
  const bucket: StateBucket | undefined = host.store.getStateBucket(artifact.id, 'artifact', artifact.id);
  const stateValues: Record<string, unknown> = bucket ? { ...bucket.value } : {};
  const exportedState = includeState ? { ...stateValues } : null;
  if (includeState) warnings.push('business state included as requested; the file contains user values');
  if (!includeState && bucket && Object.keys(bucket.value).length > 0) warnings.push('business state is omitted; state-driven parts show defaults');
  if (dataRefIds.length > 0) warnings.push('read-only DataRef rows are rendered inline; raw data sources and _meta are not included');

  let root: ViewNode | null = null;
  try {
    root = buildView(program, stateValues, dataRefs);
  } catch {
    warnings.push('the program could not be resolved for rendering; the export contains the program only');
  }
  const items: ExportResponseItem[] = [];
  if (format === 'html') {
    let rendered: string;
    try {
      rendered = root ? renderViewToStaticHtmlWithState(root, stateValues, { idPrefix: staticExportId(artifact.id, revision.revision) }) : '';
    } catch {
      rendered = '';
    }
    if (!rendered) rendered = '<p class="iui-empty" role="status">This artifact could not be rendered statically.</p>';
    const html = buildExportHtml({
      title, artifactId: artifact.id, revision: revision.revision, renderedHtml: rendered, program, state: exportedState,
    });
    items.push(finalizeItem('html', safeFilename(title, artifact.id, revision.revision, 'html'), 'text/html; charset=utf-8', html, includeState, warnings, [
      'offline HTML: static snapshot with inert controls and inline styles; no scripts and no network',
    ]));
  } else if (format === 'json') {
    // `program` is the IR; `tree` is the same program in the named JSON tree
    // form that `ui_render` accepts as an object (`root` + `nodes` map), so
    // the file can be re-imported without any conversion.
    const payload = JSON.stringify({
      schemaVersion: 1,
      kind: 'dsh-intelligent-ui-plus/export',
      artifactId: artifact.id,
      revision: revision.revision,
      title,
      origin: revision.origin,
      digest: revision.digest,
      program,
      tree: reimportTree(program),
      ...(exportedState ? { state: exportedState } : {}),
    }, null, 2) + '\n';
    items.push(finalizeItem('json', safeFilename(title, artifact.id, revision.revision, 'json'), 'application/json; charset=utf-8', payload, includeState, [], [
      'JSON contains the program IR plus `tree` (named JSON tree); pass `tree` as ui_render `program` to re-import',
    ]));
  } else {
    const body = root ? renderNodeToMarkdown(root) : '';
    const markdown = `# ${oneLine(title)}\n\n${body.trim()}\n`;
    items.push(finalizeItem('markdown', safeFilename(title, artifact.id, revision.revision, 'md'), 'text/markdown; charset=utf-8', markdown, includeState, [], [
      'Markdown is a semantic snapshot of the rendered content',
    ]));
  }
  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  if (totalBytes > MAX_EXPORT_BYTES) {
    return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `export is ${totalBytes} bytes (max ${MAX_EXPORT_BYTES})`, path: 'export' } };
  }
  return { ok: true, artifactId: artifact.id, revision: revision.revision, title, exports: items };
}

function finalizeItem(
  format: 'html' | 'json' | 'markdown', filename: string, mimeType: string, content: string,
  includesState: boolean, warnings: readonly string[], notes: readonly string[],
): ExportResponseItem {
  return {
    format, filename, mimeType, content,
    bytes: new TextEncoder().encode(content).length,
    includesState,
    warnings: [...new Set([...warnings, ...notes])],
  };
}

/** Component catalog used by tests to confirm exports cover the 14 native components. */
export const EXPORT_NATIVE_COMPONENT_COUNT = NATIVE_COMPONENTS.length;
