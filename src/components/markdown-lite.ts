/**
 * Small, safe Markdown-to-AST parser for the native `Markdown` component.
 *
 * Deliberately tiny and inert: it never produces HTML strings, never passes
 * raw HTML through, and only accepts `https://` links without credentials
 * (anything else stays plain text). The React renderer turns this AST into
 * text/element nodes, so model-provided markup is always text to React.
 */
import { parseAllowedHttpsUrl } from '../shared/url';

export type InlineNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'strong'; readonly children: readonly InlineNode[] }
  | { readonly kind: 'em'; readonly children: readonly InlineNode[] }
  | { readonly kind: 'link'; readonly href: string; readonly text: string };

export type BlockNode =
  | { readonly kind: 'paragraph'; readonly children: readonly InlineNode[] }
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly children: readonly InlineNode[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly (readonly InlineNode[])[] }
  | { readonly kind: 'code'; readonly language: string; readonly text: string }
  | { readonly kind: 'quote'; readonly children: readonly InlineNode[] };

export const MAX_MARKDOWN_CHARS = 20_000;
const MAX_BLOCKS = 400;
const MAX_INLINE_DEPTH = 4;

const CODE_RE = /^`([^`\n]{1,2000})`/;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}


/** Parse `[label](target)` with balanced parentheses in the target; null if malformed. */
function readLink(rest: string): { label: string; target: string; length: number } | null {
  const closeLabel = rest.indexOf(']', 1);
  if (closeLabel < 2 || closeLabel > 201) return null;
  const label = rest.slice(1, closeLabel);
  if (/[\n]/.test(label)) return null;
  if (rest[closeLabel + 1] !== '(') return null;
  let depth = 0;
  let end = -1;
  for (let i = closeLabel + 2; i < rest.length && i - closeLabel - 2 <= 2048; i += 1) {
    const c = rest[i]!;
    if (c === '\n' || c === ' ' || c === '\t') return null;
    if (c === '(') depth += 1;
    else if (c === ')') {
      if (depth === 0) {
        end = i;
        break;
      }
      depth -= 1;
    }
  }
  if (end === -1) return null;
  const target = rest.slice(closeLabel + 2, end);
  if (target.length === 0) return null;
  return { label, target, length: end + 1 };
}

function parseInline(source: string, depth = 0): InlineNode[] {
  const out: InlineNode[] = [];
  let text = '';
  let i = 0;
  const flush = () => {
    if (text.length > 0) {
      out.push({ kind: 'text', text });
      text = '';
    }
  };
  while (i < source.length) {
    const rest = source.slice(i);
    const ch = source[i]!;

    if (ch === '\\' && i + 1 < source.length && /[\\`*_[\]()#>!-]/.test(source[i + 1]!)) {
      text += source[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '`') {
      const m = CODE_RE.exec(rest);
      if (m) {
        flush();
        out.push({ kind: 'code', text: m[1]! });
        i += m[0].length;
        continue;
      }
    }
    if (ch === '[' && depth < MAX_INLINE_DEPTH) {
      const link = readLink(rest);
      if (link) {
        const parsed = parseAllowedHttpsUrl(link.target);
        flush();
        if (parsed) {
          out.push({ kind: 'link', href: parsed.href, text: link.label });
        } else {
          // Unsafe or malformed target: keep the label as plain text, drop the URL.
          out.push({ kind: 'text', text: link.label });
        }
        i += link.length;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && depth < MAX_INLINE_DEPTH) {
      const double = source[i + 1] === ch;
      const marker = double ? ch + ch : ch;
      // Avoid turning snake_case inside words into emphasis.
      const prev = i > 0 ? source[i - 1] : undefined;
      const wordBoundaryOk = ch === '*' || !isWordChar(prev);
      if (wordBoundaryOk) {
        const close = findClosing(source, i + marker.length, marker, ch);
        if (close > i + marker.length) {
          flush();
          const inner = parseInline(source.slice(i + marker.length, close), depth + 1);
          out.push(double ? { kind: 'strong', children: inner } : { kind: 'em', children: inner });
          i = close + marker.length;
          continue;
        }
      }
    }
    // Ignore stray control characters; keep normal text.
    if (ch === '\u0000') {
      i += 1;
      continue;
    }
    text += ch;
    i += 1;
  }
  flush();
  return out;
}

function findClosing(source: string, from: number, marker: string, ch: string): number {
  let i = from;
  while (i < source.length) {
    if (source[i] === '`') {
      const m = CODE_RE.exec(source.slice(i));
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source.slice(i, i + marker.length) === marker) {
      const next = source[i + marker.length];
      if (ch === '*' || !isWordChar(next)) {
        if (i > from) return i;
      }
    }
    i += 1;
  }
  return -1;
}

function isBlockStart(line: string): boolean {
  return /^(#{1,6})\s+/.test(line)
    || /^\s*([-*+])\s+/.test(line)
    || /^\s*\d{1,6}[.)]\s+/.test(line)
    || /^```/.test(line)
    || /^>\s?/.test(line);
}

/** Parse Markdown into a bounded, safe block list. */
export function parseMarkdown(input: unknown): BlockNode[] {
  const source = typeof input === 'string' ? input.slice(0, MAX_MARKDOWN_CHARS) : '';
  if (source.trim().length === 0) return [];
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: BlockNode[] = [];
  let i = 0;

  const push = (block: BlockNode) => {
    if (blocks.length < MAX_BLOCKS) blocks.push(block);
  };

  while (i < lines.length && blocks.length < MAX_BLOCKS) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }
    const fence = /^```([A-Za-z0-9_+-]{0,32})\s*$/.exec(line.trim());
    if (fence) {
      const lang = fence[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      push({ kind: 'code', language: lang, text: codeLines.join('\n') });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      push({
        kind: 'heading',
        level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        children: parseInline(heading[2]!.trim()),
      });
      i += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ''));
        i += 1;
      }
      push({ kind: 'quote', children: parseInline(quoteLines.join(' ').trim()) });
      continue;
    }
    const bullet = /^\s*([-*+])\s+(.*)$/.exec(line);
    const ordered = /^\s*\d{1,6}[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      const isOrdered = Boolean(ordered);
      const items: InlineNode[][] = [];
      while (i < lines.length && items.length < MAX_BLOCKS) {
        const next = lines[i]!;
        const match = isOrdered ? /^\s*\d{1,6}[.)]\s+(.*)$/.exec(next) : /^\s*[-*+]\s+(.*)$/.exec(next);
        if (!match) break;
        items.push(parseInline(match[1]!.trim()));
        i += 1;
      }
      push({ kind: 'list', ordered: isOrdered, items });
      continue;
    }
    const paragraph: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i]!.trim().length > 0 && !isBlockStart(lines[i]!)) {
      paragraph.push(lines[i]!.trim());
      i += 1;
    }
    push({ kind: 'paragraph', children: parseInline(paragraph.join(' ')) });
  }
  return blocks;
}

/** Plain-text projection (for labels/tests and accessible names). */
export function markdownToText(input: unknown): string {
  const inlineText = (nodes: readonly InlineNode[]): string => nodes.map((n) => {
    switch (n.kind) {
      case 'text':
      case 'code':
        return n.text;
      case 'strong':
      case 'em':
        return inlineText(n.children);
      case 'link':
        return n.text;
      default:
        return '';
    }
  }).join('');
  const parts: string[] = [];
  for (const block of parseMarkdown(input)) {
    switch (block.kind) {
      case 'heading':
      case 'paragraph':
      case 'quote':
        parts.push(inlineText(block.children));
        break;
      case 'list':
        parts.push(block.items.map(item => `- ${inlineText(item)}`).join('\n'));
        break;
      case 'code':
        parts.push(block.text);
        break;
      default:
        break;
    }
  }
  return parts.join('\n');
}
