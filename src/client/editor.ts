/**
 * Pure client-side editor rules (design §11.8): selection, structural
 * operation planning from the visible block list, keyboard reorder targets,
 * the `<iui-edit>` user message envelope for model edits, and export menu
 * plumbing. No React, DOM, storage or singletons — unit-testable in Node;
 * `components.ts` binds it to UI.
 */
import type { CatalogNode, CatalogProgram } from '../shared/types';
import type { EditEnvelope, EditEnvelopeTarget } from '../core/edit-envelope';
import { formatEditEnvelope } from '../core/edit-envelope';

export interface EditorBlock {
  readonly nodeId: string;
  readonly type: string;
  readonly index: number;
  /** Short readable label for the block list (first text/title/caption found). */
  readonly label: string;
}

const BLOCK_TYPES = new Set(['Text', 'Markdown', 'Code', 'Table', 'Chart', 'Form', 'Button', 'Choice', 'Timeline', 'Tabs', 'Accordion', 'Card', 'Stack', 'Grid']);

function parentOfNode(nodes: readonly CatalogNode[], nodeId: string): string | null {
  for (const node of nodes) if (node.children?.includes(nodeId)) return node.id;
  return null;
}

/** Root-child blocks (direct children of the root container) — the "blocks" unit of selection. */
export function listBlocks(program: CatalogProgram): EditorBlock[] {
  if (program.nodes.length === 0) return [];
  if (program.kind !== 'catalog') return [];
  const root = program.nodes.find(node => node.id === program.root);
  if (!root) return [];
  const byId = new Map(program.nodes.map(node => [node.id, node]));
  const children = root.children ?? [];
  const blocks: EditorBlock[] = [];
  children.forEach((id, index) => {
    const node = byId.get(id);
    if (!node || !BLOCK_TYPES.has(node.type)) return;
    blocks.push({ nodeId: node.id, type: node.type, index, label: blockLabel(node, byId) });
  });
  return blocks;
}

function blockLabel(node: CatalogNode, byId: Map<string, CatalogNode>, depth = 0): string {
  if (depth > 3) return node.type;
  const p = node.props as Record<string, unknown>;
  for (const key of ['label', 'title', 'caption', 'text']) {
    if (typeof p[key] === 'string' && (p[key] as string).trim().length > 0) {
      return String(p[key]).replace(/\s+/g, ' ').trim().slice(0, 48);
    }
  }
  if (typeof p.content === 'string') return p.content.replace(/\s+/g, ' ').trim().slice(0, 48);
  if (typeof p.code === 'string') return p.code.replace(/\s+/g, ' ').trim().slice(0, 48);
  if (Array.isArray(node.children) && node.children.length > 0) {
    const first = byId.get(node.children[0]!);
    if (first) {
      const inner = blockLabel(first, byId, depth + 1);
      if (inner !== first.type) return inner;
    }
  }
  return node.type;
}

/** Toggle selection of one block (single-select unless shift/multi). */
export function toggleSelection(current: readonly string[], nodeId: string, options: { readonly multiple?: boolean } = {}): string[] {
  if (options.multiple && current.length > 0) {
    if (current.includes(nodeId)) return current.filter(id => id !== nodeId);
    if (current.length >= 12) return [...current];
    return [...current, nodeId];
  }
  return current.includes(nodeId) && current.length === 1 ? [] : [nodeId];
}

/** Keyboard reorder within a parent's child list: ArrowUp/Down by one, Home/End by bounds; -1 when unchanged. */
export function keyboardTargetIndex(index: number, key: string, count: number): number {
  if (count <= 0 || index < 0 || index >= count) return -1;
  if (key === 'ArrowUp' && index > 0) return index - 1;
  if (key === 'ArrowDown' && index < count - 1) return index + 1;
  if (key === 'Home') return index === 0 ? -1 : 0;
  if (key === 'End') return index === count - 1 ? -1 : count - 1;
  return -1;
}

/** Build a reorder operation that moves one sibling index to another (same parent). */
export function planMoveSibling(program: CatalogProgram, nodeId: string, toIndex: number): { readonly op: 'move'; readonly nodeId: string; readonly toParentId: string; readonly toIndex: number } | null {
  const parentId = parentOfNode(program.nodes, nodeId);
  if (!parentId) return null;
  return { op: 'move', nodeId, toParentId: parentId, toIndex: Math.max(0, Math.trunc(toIndex)) };
}

/** Build a delete op for a block; refuses the root. */
export function planDelete(program: CatalogProgram, nodeId: string): { readonly op: 'delete'; readonly nodeId: string } | null {
  if (nodeId === program.root) return null;
  return { op: 'delete', nodeId };
}

/** Build a duplicate op for a block (inserted right after the source). */
export function planDuplicate(program: CatalogProgram, nodeId: string): { readonly op: 'duplicate'; readonly nodeId: string; readonly toIndex: number } | null {
  const parentId = parentOfNode(program.nodes, nodeId);
  if (!parentId) return null;
  const parent = program.nodes.find(node => node.id === parentId);
  const siblingIndex = (parent?.children ?? []).indexOf(nodeId);
  if (siblingIndex < 0) return null;
  return { op: 'duplicate', nodeId, toIndex: siblingIndex + 1 };
}

/** Build the `<iui-edit>` envelope (validation-ready) for a model content edit. */
export function planEditEnvelope(program: CatalogProgram, artifactId: string, baseRevision: number, selected: readonly string[], instruction: string, options: { readonly requestId: string; readonly title?: string; readonly globalInstruction?: string | null }): EditEnvelope {
  const byId = new Map(program.nodes.map(node => [node.id, node]));
  const targets: EditEnvelopeTarget[] = [];
  for (const id of selected) {
    const node = byId.get(id);
    if (!node) continue;
    targets.push({ nodeId: id, type: node.type });
  }
  const globalInstruction = typeof options.globalInstruction === 'string' && options.globalInstruction.trim().length > 0 ? options.globalInstruction.trim() : null;
  return {
    schemaVersion: 1,
    requestId: options.requestId,
    artifactId,
    baseRevision,
    ...(options.title ? { title: options.title } : {}),
    targets,
    instruction: instruction.trim().slice(0, 2000),
    globalInstruction: globalInstruction ? globalInstruction.slice(0, 4000) : null,
    strict: true,
  };
}

/** Serialize the editor request as the user message the model reads (envelope + plain words, never rewriting user text). */
export function composeEditUserMessage(envelope: EditEnvelope, instruction: string, globalInstruction: string | null): string {
  const parts: string[] = [];
  parts.push(formatEditEnvelope(envelope));
  if (instruction.trim().length > 0) parts.push(`\nEdit instruction: ${instruction.trim()}`);
  if (globalInstruction !== null && globalInstruction.trim().length > 0) parts.push(`\nWhole-page note: ${globalInstruction.trim()}`);
  return parts.join('\n');
}

/** A short stable client request id for one edit request. */
export function newEditRequestId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `req_${Date.now().toString(36)}_${rand}`;
}

export interface ExportFormatChoice {
  readonly format: 'html' | 'json' | 'markdown';
  readonly label: string;
  readonly mime: string;
  readonly extension: string;
}

export const EXPORT_FORMATS: readonly ExportFormatChoice[] = Object.freeze([
  { format: 'html', label: 'HTML (offline page)', mime: 'text/html; charset=utf-8', extension: 'html' },
  { format: 'json', label: 'JSON (re-importable)', mime: 'application/json; charset=utf-8', extension: 'json' },
  { format: 'markdown', label: 'Markdown (text)', mime: 'text/markdown; charset=utf-8', extension: 'md' },
]);

/** Summarize a revision list item for the history panel. */
export function revisionSummary(item: { readonly revision: number; readonly origin: string; readonly editedNodeIds?: readonly string[]; readonly isHead?: boolean }): string {
  const originLabel: Record<string, string> = {
    generate: 'Generated', 'model-edit': 'Model edit', 'user-structure': 'Structure edit', 'user-style': 'Style', restore: 'Restore', fork: 'Fork', import: 'Import',
  };
  const label = originLabel[item.origin] ?? item.origin;
  const edited = item.editedNodeIds && item.editedNodeIds.length > 0 ? ` · ${item.editedNodeIds.length} node${item.editedNodeIds.length === 1 ? '' : 's'}` : '';
  return `v${item.revision}${item.isHead ? ' (current)' : ''} · ${label}${edited}`;
}

/** Compute the new selection after a revision change: drop ids that no longer exist; program replacement clears all. */
export function reconcileSelection(selection: readonly string[], program: CatalogProgram): string[] {
  const ids = new Set(program.nodes.map(node => node.id));
  return selection.filter(id => ids.has(id));
}
