/**
 * Deterministic structural edits on the normalized catalog IR (design §11.3,
 * appendix G) plus business-state migration rules (design §5.7, appendix H.3).
 *
 * Pure: no React, DOM, storage or singletons. Each operation produces a new
 * immutable program; node ids are preserved for every node the operation does
 * not touch (inserted/duplicated nodes receive Host-generated ids). The caller
 * re-validates the returned program with the same validator as `ui_render`
 * before committing a revision; this module never commits anything itself.
 */
import type { CatalogNode, CatalogProgram, ComputedEntry } from '../shared/types';
import type { ErrorCode } from '../shared/errors';
import { LIMITS } from './limits';
import { canonicalJson } from './canonical';

export type StructureOpName = 'delete' | 'duplicate' | 'move' | 'reorder' | 'insert' | 'setProps';

/** One whitelisted structure operation (shared with `ui_edit(mode=patch)`). */
export type StructureOp =
  | { readonly op: 'delete'; readonly nodeId: string }
  | { readonly op: 'duplicate'; readonly nodeId: string; readonly toIndex?: number }
  | { readonly op: 'move'; readonly nodeId: string; readonly toParentId: string; readonly toIndex: number }
  | { readonly op: 'reorder'; readonly parentId: string; readonly order: readonly string[] }
  | { readonly op: 'insert'; readonly parentId: string; readonly index: number; readonly program: unknown }
  | { readonly op: 'setProps'; readonly nodeId: string; readonly props: Readonly<Record<string, unknown>> };

export interface StructureError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly path?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type StructureResult =
  | {
      readonly ok: true;
      readonly program: CatalogProgram;
      readonly editedNodeIds: readonly string[];
      readonly createdNodeIds: readonly string[];
      /** Parent container ids whose children list changed. */
      readonly changedParents: readonly string[];
    }
  | { readonly ok: false; readonly error: StructureError };

export interface StructureApplyOptions {
  /** Host-generated node id supplier for inserted/duplicated nodes. */
  readonly newNodeId: () => string;
  /**
   * Compile an inserted sub-program (DSL string or JSON tree) into a validated
   * catalog program. The Host supplies this (it delegates to the core compiler).
   */
  readonly compileInsert?: (program: unknown) =>
    | { readonly ok: true; readonly program: CatalogProgram }
    | { readonly ok: false; readonly error: StructureError };
}

export const STRUCTURE_OP_NAMES: readonly StructureOpName[] = Object.freeze([
  'delete', 'duplicate', 'move', 'reorder', 'insert', 'setProps',
]);

const OPS = new Set<string>(STRUCTURE_OP_NAMES);

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Accept lowercase names and uppercase (`DELETE`, `SET_PROPS`) spellings real models emit. */
export function normalizeStructureOp(raw: unknown): StructureOp | StructureError {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { code: 'INVALID_INPUT', message: 'operation must be an object', path: 'operations[]' };
  }
  const record = raw as Record<string, unknown>;
  const rawName = typeof record.op === 'string' ? record.op : typeof record.type === 'string' ? record.type : null;
  if (!rawName) return { code: 'INVALID_INPUT', message: 'operation.op is required', path: 'operations[].op' };
  const op = rawName.toLowerCase().replace(/[_\s-]+/g, '');
  const alias: Record<string, StructureOpName> = {
    delete: 'delete', remove: 'delete',
    duplicate: 'duplicate', copy: 'duplicate', clone: 'duplicate',
    move: 'move', moveNode: 'move',
    reorder: 'reorder', reorderChildren: 'reorder',
    insert: 'insert',
    setprops: 'setProps', updateprops: 'setProps', update: 'setProps',
  };
  const name = alias[op];
  if (!name || !OPS.has(name)) {
    return { code: 'INVALID_INPUT', message: `unsupported operation "${rawName}"`, path: 'operations[].op', details: { available: STRUCTURE_OP_NAMES } };
  }
  if (name === 'delete') {
    const nodeId = nonEmpty(record.nodeId);
    if (!nodeId) return { code: 'INVALID_INPUT', message: 'delete requires nodeId', path: 'operations[].nodeId' };
    return { op: 'delete', nodeId };
  }
  if (name === 'duplicate') {
    const nodeId = nonEmpty(record.nodeId);
    if (!nodeId) return { code: 'INVALID_INPUT', message: 'duplicate requires nodeId', path: 'operations[].nodeId' };
    const toIndex = record.toIndex === undefined ? undefined : record.toIndex;
    if (toIndex !== undefined && !isNonNegInt(toIndex)) {
      return { code: 'INVALID_INPUT', message: 'duplicate.toIndex must be a non-negative integer', path: 'operations[].toIndex' };
    }
    return { op: 'duplicate', nodeId, ...(toIndex !== undefined ? { toIndex: toIndex as number } : {}) };
  }
  if (name === 'move') {
    const nodeId = nonEmpty(record.nodeId);
    const toParentId = nonEmpty(record.toParentId) ?? nonEmpty(record.parentId);
    if (!nodeId || !toParentId) return { code: 'INVALID_INPUT', message: 'move requires nodeId and toParentId', path: 'operations[]' };
    if (!isNonNegInt(record.toIndex)) {
      return { code: 'INVALID_INPUT', message: 'move.toIndex must be a non-negative integer', path: 'operations[].toIndex' };
    }
    return { op: 'move', nodeId, toParentId, toIndex: record.toIndex };
  }
  if (name === 'reorder') {
    const parentId = nonEmpty(record.parentId);
    if (!parentId) return { code: 'INVALID_INPUT', message: 'reorder requires parentId', path: 'operations[].parentId' };
    if (!Array.isArray(record.order) || record.order.some(item => typeof item !== 'string' || item.length === 0)) {
      return { code: 'INVALID_INPUT', message: 'reorder.order must be an array of node ids', path: 'operations[].order' };
    }
    return { op: 'reorder', parentId, order: record.order as string[] };
  }
  if (name === 'insert') {
    const parentId = nonEmpty(record.parentId);
    if (!parentId) return { code: 'INVALID_INPUT', message: 'insert requires parentId', path: 'operations[].parentId' };
    if (!isNonNegInt(record.index)) {
      return { code: 'INVALID_INPUT', message: 'insert.index must be a non-negative integer', path: 'operations[].index' };
    }
    if (record.program === undefined || record.program === null) {
      return { code: 'INVALID_INPUT', message: 'insert requires a program', path: 'operations[].program' };
    }
    return { op: 'insert', parentId, index: record.index, program: record.program };
  }
  const nodeId = nonEmpty(record.nodeId);
  if (!nodeId) return { code: 'INVALID_INPUT', message: 'setProps requires nodeId', path: 'operations[].nodeId' };
  if (record.props === null || typeof record.props !== 'object' || Array.isArray(record.props)) {
    return { code: 'INVALID_INPUT', message: 'setProps.props must be an object', path: 'operations[].props' };
  }
  return { op: 'setProps', nodeId, props: record.props as Record<string, unknown> };
}

/** Normalize a list of raw operations; returns the first error as a failed result. */
export function normalizeStructureOps(raw: unknown): { ok: true; operations: StructureOp[] } | { ok: false; error: StructureError } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'operations must be an array', path: 'operations' } };
  }
  const operations: StructureOp[] = [];
  for (let index = 0; index < raw.length; index++) {
    const normalized = normalizeStructureOp(raw[index]);
    if ('code' in normalized) {
      return { ok: false, error: { ...normalized, path: normalized.path?.replace('[]', `[${index}]`) } };
    }
    operations.push(normalized);
  }
  return { ok: true, operations };
}

function cloneNode(node: CatalogNode): CatalogNode {
  return {
    id: node.id,
    type: node.type,
    ...(node.componentVersion !== undefined ? { componentVersion: node.componentVersion } : {}),
    props: JSON.parse(JSON.stringify(node.props)) as Record<string, unknown>,
    ...(node.children !== undefined ? { children: [...node.children] } : {}),
  };
}

function indexNodes(nodes: readonly CatalogNode[]): Map<string, CatalogNode> {
  const map = new Map<string, CatalogNode>();
  for (const node of nodes) map.set(node.id, node);
  return map;
}

/** The unique parent of a node, or null for the root (IR is a tree; validator enforces it). */
export function parentOfNode(nodes: readonly CatalogNode[], nodeId: string): string | null {
  for (const node of nodes) {
    if (node.children?.includes(nodeId)) return node.id;
  }
  return null;
}

/** All ids in the subtree rooted at `rootId` (including it). */
export function subtreeIds(nodes: readonly CatalogNode[], rootId: string): Set<string> {
  const byId = indexNodes(nodes);
  const out = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const child of byId.get(id)?.children ?? []) stack.push(child);
  }
  return out;
}

export function hasNode(program: CatalogProgram, nodeId: string): boolean {
  return program.nodes.some(node => node.id === nodeId);
}

/** Structural digest of one node (type + props + children order) for stale-target checks. */
export function nodeDigest(node: CatalogNode): string {
  return canonicalJson({ type: node.type, props: node.props, children: node.children ?? [] });
}

/** Statement-name refs that survive into IR props are `@ref:<name>`; remap them by statement name. */
function remapRefStrings(value: unknown, mapping: ReadonlyMap<string, string>): void {
  if (typeof value === 'string') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item === 'string' && item.startsWith('@ref:')) {
        const target = mapping.get(item.slice('@ref:'.length));
        if (target) value[i] = `@ref:${target}`;
      } else {
        remapRefStrings(item, mapping);
      }
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === 'string' && item.startsWith('@ref:')) {
        const target = mapping.get(item.slice('@ref:'.length));
        if (target) (value as Record<string, unknown>)[key] = `@ref:${target}`;
      } else {
        remapRefStrings(item, mapping);
      }
    }
  }
}

function setChildren(nodes: CatalogNode[], parentId: string, children: string[]): CatalogNode[] {
  return nodes.map(node => (node.id === parentId ? { ...node, children } : node));
}

function insertChild(nodes: CatalogNode[], parentId: string, childId: string, index: number): CatalogNode[] | null {
  let inserted = false;
  const out = nodes.map((node) => {
    if (node.id !== parentId) return node;
    const children = [...(node.children ?? [])];
    const at = Math.max(0, Math.min(index, children.length));
    children.splice(at, 0, childId);
    inserted = true;
    return { ...node, children };
  });
  return inserted ? out : null;
}

/**
 * Apply a batch of structure operations atomically. On any error the original
 * program is left untouched (all-or-nothing; no partial result is returned).
 */
export function applyStructureOperations(
  program: CatalogProgram,
  operations: readonly StructureOp[],
  options: StructureApplyOptions,
): StructureResult {
  if (operations.length === 0) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'operations must not be empty', path: 'operations' } };
  }
  let nodes: CatalogNode[] = program.nodes.map(cloneNode);
  const created: string[] = [];
  const edited = new Set<string>();
  const changedParents = new Set<string>();
  const usedIds = new Set(nodes.map(node => node.id));

  const genId = (): string => {
    for (let attempt = 0; attempt < 64; attempt++) {
      const id = options.newNodeId();
      if (typeof id === 'string' && id.length > 0 && !usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
    }
    throw new Error('could not allocate a unique node id');
  };

  for (let opIndex = 0; opIndex < operations.length; opIndex++) {
    const operation = operations[opIndex]!;
    const byId = indexNodes(nodes);
    const at = `operations[${opIndex}]`;

    if (operation.op === 'delete') {
      const target = byId.get(operation.nodeId);
      if (!target) {
        return { ok: false, error: { code: 'TARGET_STALE', message: `node ${operation.nodeId} does not exist`, path: `${at}.nodeId` } };
      }
      if (operation.nodeId === program.root) {
        return { ok: false, error: { code: 'PROGRAM_INVALID', message: 'the root node cannot be deleted', path: `${at}.nodeId` } };
      }
      const removed = subtreeIds(nodes, operation.nodeId);
      const parentId = parentOfNode(nodes, operation.nodeId);
      if (!parentId) {
        return { ok: false, error: { code: 'PROGRAM_INVALID', message: `node ${operation.nodeId} has no parent`, path: `${at}.nodeId` } };
      }
      for (const id of removed) edited.add(id);
      edited.add(parentId);
      changedParents.add(parentId);
      nodes = nodes
        .filter(node => !removed.has(node.id))
        .map(node => (node.id === parentId && node.children ? { ...node, children: node.children.filter(child => child !== operation.nodeId) } : node));
      continue;
    }

    if (operation.op === 'duplicate') {
      const source = byId.get(operation.nodeId);
      if (!source) {
        return { ok: false, error: { code: 'TARGET_STALE', message: `node ${operation.nodeId} does not exist`, path: `${at}.nodeId` } };
      }
      const parentId = parentOfNode(nodes, source.id);
      if (!parentId) {
        return { ok: false, error: { code: 'PROGRAM_INVALID', message: 'the root node cannot be duplicated', path: `${at}.nodeId` } };
      }
      const parent = byId.get(parentId)!;
      const members = subtreeIds(nodes, source.id);
      const order: string[] = [];
      const stack = [source.id];
      while (stack.length > 0) {
        const id = stack.pop()!;
        if (order.includes(id)) continue;
        order.push(id);
        const node = byId.get(id);
        for (const child of node?.children ?? []) stack.push(child);
      }
      const mapping = new Map<string, string>();
      const statementMapping = new Map<string, string>();
      for (const id of order) {
        const newId = genId();
        mapping.set(id, newId);
        statementMapping.set(id, newId);
      }
      const copies: CatalogNode[] = order.map((id) => {
        const node = byId.get(id)!;
        const props = JSON.parse(JSON.stringify(node.props)) as Record<string, unknown>;
        remapRefStrings(props, statementMapping);
        return {
          id: mapping.get(id)!,
          type: node.type,
          ...(node.componentVersion !== undefined ? { componentVersion: node.componentVersion } : {}),
          props,
          ...(node.children !== undefined ? { children: node.children.map(child => mapping.get(child) ?? child) } : {}),
        };
      });
      const copyRoot = mapping.get(source.id)!;
      const siblingIndex = (parent.children ?? []).indexOf(source.id);
      const insertAt = operation.toIndex !== undefined ? operation.toIndex : siblingIndex + 1;
      nodes.push(...copies);
      const next = insertChild(nodes, parentId, copyRoot, insertAt);
      if (!next) return { ok: false, error: { code: 'PROGRAM_INVALID', message: `parent ${parentId} is not a container`, path: `${at}.nodeId` } };
      nodes = next;
      for (const copy of copies) created.push(copy.id);
      edited.add(copyRoot);
      edited.add(parentId);
      changedParents.add(parentId);
      continue;
    }

    if (operation.op === 'move') {
      const node = byId.get(operation.nodeId);
      if (!node) {
        return { ok: false, error: { code: 'TARGET_STALE', message: `node ${operation.nodeId} does not exist`, path: `${at}.nodeId` } };
      }
      if (operation.nodeId === program.root) {
        return { ok: false, error: { code: 'PROGRAM_INVALID', message: 'the root node cannot be moved', path: `${at}.nodeId` } };
      }
      const toParent = byId.get(operation.toParentId);
      if (!toParent) {
        return { ok: false, error: { code: 'TARGET_STALE', message: `target parent ${operation.toParentId} does not exist`, path: `${at}.toParentId` } };
      }
      if (subtreeIds(nodes, operation.nodeId).has(operation.toParentId)) {
        return { ok: false, error: { code: 'CYCLE', message: 'cannot move a node into its own subtree', path: `${at}.toParentId` } };
      }
      const oldParent = parentOfNode(nodes, operation.nodeId);
      if (!oldParent) {
        return { ok: false, error: { code: 'PROGRAM_INVALID', message: `node ${operation.nodeId} has no parent`, path: `${at}.nodeId` } };
      }
      const oldChildren = [...(byId.get(oldParent)!.children ?? [])];
      const oldIndex = oldChildren.indexOf(operation.nodeId);
      oldChildren.splice(oldIndex, 1);
      let targetIndex = operation.toIndex;
      if (oldParent === operation.toParentId && oldIndex < targetIndex) targetIndex -= 1;
      let next = setChildren(nodes, oldParent, oldChildren);
      next = insertChild(next, operation.toParentId, operation.nodeId, targetIndex) ?? next;
      // insertChild on the same parent sees the already-removed list.
      if (!indexNodes(next).get(operation.toParentId)?.children?.includes(operation.nodeId)) {
        return { ok: false, error: { code: 'PROGRAM_INVALID', message: `parent ${operation.toParentId} is not a container`, path: `${at}.toParentId` } };
      }
      nodes = next;
      edited.add(operation.nodeId);
      edited.add(oldParent);
      edited.add(operation.toParentId);
      changedParents.add(oldParent);
      changedParents.add(operation.toParentId);
      continue;
    }

    if (operation.op === 'reorder') {
      const parent = byId.get(operation.parentId);
      if (!parent) {
        return { ok: false, error: { code: 'TARGET_STALE', message: `parent ${operation.parentId} does not exist`, path: `${at}.parentId` } };
      }
      const current = [...(parent.children ?? [])];
      const order = [...operation.order];
      const currentSet = new Set(current);
      const orderSet = new Set(order);
      if (orderSet.size !== order.length || order.length !== current.length || !order.every(id => currentSet.has(id))) {
        return {
          ok: false,
          error: {
            code: 'TARGET_MISMATCH', path: `${at}.order`,
            message: `reorder.order must list exactly the current children of ${operation.parentId}`,
            details: { children: current },
          },
        };
      }
      if (order.some((id, i) => id !== current[i])) {
        nodes = setChildren(nodes, operation.parentId, order);
        edited.add(operation.parentId);
        for (const id of order) edited.add(id);
        changedParents.add(operation.parentId);
      }
      continue;
    }

    if (operation.op === 'insert') {
      const parent = byId.get(operation.parentId);
      if (!parent) {
        return { ok: false, error: { code: 'TARGET_STALE', message: `parent ${operation.parentId} does not exist`, path: `${at}.parentId` } };
      }
      if (!parent.children && parent.id !== program.root) {
        return { ok: false, error: { code: 'PROGRAM_INVALID', message: `parent ${operation.parentId} is not a container`, path: `${at}.parentId` } };
      }
      if (!options.compileInsert) {
        return { ok: false, error: { code: 'INVALID_INPUT', message: 'insert is not available without a compiler', path: `${at}.program` } };
      }
      const compiled = options.compileInsert(operation.program);
      if (!compiled.ok) return { ok: false, error: compiled.error };
      const snippet = compiled.program;
      if (snippet.nodes.length === 0) {
        return { ok: false, error: { code: 'PROGRAM_INVALID', message: 'inserted program has no components', path: `${at}.program` } };
      }
      const mapping = new Map<string, string>();
      for (const node of snippet.nodes) mapping.set(node.id, genId());
      const fresh: CatalogNode[] = snippet.nodes.map((node) => {
        const props = JSON.parse(JSON.stringify(node.props)) as Record<string, unknown>;
        remapRefStrings(props, mapping);
        return {
          id: mapping.get(node.id)!,
          type: node.type,
          ...(node.componentVersion !== undefined ? { componentVersion: node.componentVersion } : {}),
          props,
          ...(node.children !== undefined ? { children: node.children.map(child => mapping.get(child) ?? child) } : {}),
        };
      });
      const rootCopy = mapping.get(snippet.root)!;
      // Only nodes reachable from the inserted snippet's root are attached.
      const reachable = subtreeIds(fresh, rootCopy);
      const attached = fresh.filter(node => reachable.has(node.id));
      let next = nodes;
      const nextIndex = indexNodes(next);
      for (const node of attached) {
        if (nextIndex.has(node.id)) {
          return { ok: false, error: { code: 'DUPLICATE_ID', message: `inserted node id ${node.id} collides`, path: `${at}.program` } };
        }
        next.push(node);
      }
      const inserted = insertChild(next, operation.parentId, rootCopy, operation.index);
      if (!inserted) return { ok: false, error: { code: 'PROGRAM_INVALID', message: `parent ${operation.parentId} is not a container`, path: `${at}.parentId` } };
      nodes = inserted;
      for (const node of attached) created.push(node.id);
      edited.add(rootCopy);
      edited.add(operation.parentId);
      changedParents.add(operation.parentId);
      continue;
    }

    // setProps
    const node = byId.get(operation.nodeId);
    if (!node) {
      return { ok: false, error: { code: 'TARGET_STALE', message: `node ${operation.nodeId} does not exist`, path: `${at}.nodeId` } };
    }
    if (Object.keys(operation.props).some(key => key === 'children')) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'setProps cannot change children; use move/reorder/insert/delete', path: `${at}.props.children` } };
    }
    const merged = JSON.parse(JSON.stringify(node.props)) as Record<string, unknown>;
    for (const [key, value] of Object.entries(operation.props)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
      if (value === undefined) continue;
      if (value === null) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
    nodes = nodes.map(n => (n.id === node.id ? { ...n, props: merged } : n));
    edited.add(node.id);
  }

  if (nodes.length > LIMITS.maxNodes) {
    return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `program would have ${nodes.length} nodes (max ${LIMITS.maxNodes})`, path: 'nodes' } };
  }
  const computed: readonly ComputedEntry[] | undefined = program.computed;
  const nextProgram: CatalogProgram = {
    kind: 'catalog',
    root: program.root,
    nodes,
    ...(computed && computed.length > 0 ? { computed } : {}),
    ...(program.state !== undefined ? { state: program.state } : {}),
  };
  const editedNodeIds = [...edited];
  void changedParents;
  return {
    ok: true,
    program: nextProgram,
    editedNodeIds,
    createdNodeIds: created,
    changedParents: [...changedParents],
  };
}

/* ---------------------------------------------------------- state migration */

export interface StateMigrationInput {
  readonly from: number;
  readonly to: number;
  readonly inherit: boolean;
  readonly rename?: Readonly<Record<string, string>>;
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly drop?: readonly string[];
}

export type StateMigrationResult =
  | { readonly ok: true; readonly value: Record<string, unknown>; readonly inherited: boolean; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly error: StructureError };

const STATE_KEY = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_STATE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** True for a declared state variable key (`$name`) that is safe to persist. */
export function isValidStateKey(key: unknown): key is string {
  return typeof key === 'string' && key.length <= 64 && STATE_KEY.test(key) && !UNSAFE_STATE_KEYS.has(key.slice(1));
}

/**
 * Validate a `stateMigration` declaration against the schema versions it
 * bridges (design §5.7). Invalid declarations fail the whole revision commit
 * with STATE_MIGRATION_INVALID and leave the old StateBucket untouched.
 */
export function validateStateMigration(
  migration: unknown,
  context: { readonly fromSchema: number; readonly toSchema: number },
): StateMigrationResult {
  if (migration === null || typeof migration !== 'object' || Array.isArray(migration)) {
    return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: 'stateMigration must be an object', path: 'stateMigration' } };
  }
  const record = migration as Record<string, unknown>;
  const allowed = new Set(['from', 'to', 'inherit', 'rename', 'defaults', 'drop']);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: `stateMigration has unknown field "${key}"`, path: `stateMigration.${key}` } };
    }
  }
  if (!Number.isInteger(record.from) || record.from !== context.fromSchema) {
    return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: `stateMigration.from ${String(record.from)} does not match current stateSchemaVersion ${context.fromSchema}`, path: 'stateMigration.from', details: { currentStateSchemaVersion: context.fromSchema } } };
  }
  if (!Number.isInteger(record.to) || record.to !== context.toSchema) {
    return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: `stateMigration.to ${String(record.to)} does not match new stateSchemaVersion ${context.toSchema}`, path: 'stateMigration.to', details: { newStateSchemaVersion: context.toSchema } } };
  }
  if (typeof record.inherit !== 'boolean') {
    return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: 'stateMigration.inherit must be a boolean', path: 'stateMigration.inherit' } };
  }
  if (record.rename !== undefined) {
    if (record.rename === null || typeof record.rename !== 'object' || Array.isArray(record.rename)) {
      return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: 'stateMigration.rename must be an object', path: 'stateMigration.rename' } };
    }
    for (const [from, to] of Object.entries(record.rename as Record<string, unknown>)) {
      if (!isValidStateKey(from) || !isValidStateKey(to)) {
        return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: `invalid rename entry ${from}`, path: `stateMigration.rename.${from}` } };
      }
    }
  }
  if (record.defaults !== undefined) {
    if (record.defaults === null || typeof record.defaults !== 'object' || Array.isArray(record.defaults)) {
      return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: 'stateMigration.defaults must be an object', path: 'stateMigration.defaults' } };
    }
    const defaults = record.defaults as Record<string, unknown>;
    for (const [key, value] of Object.entries(defaults)) {
      if (!isValidStateKey(key)) {
        return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: `invalid defaults key "${key}"`, path: `stateMigration.defaults.${key}` } };
      }
      if (value === undefined || typeof value === 'function') {
        return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: `invalid default value for "${key}"`, path: `stateMigration.defaults.${key}` } };
      }
    }
  }
  if (record.drop !== undefined) {
    if (!Array.isArray(record.drop) || record.drop.some(key => !isValidStateKey(key))) {
      return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: 'stateMigration.drop must be an array of state keys', path: 'stateMigration.drop' } };
    }
  }
  return { ok: true, value: {}, inherited: record.inherit === true, warnings: [] };
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Migrate a business StateBucket value to the next revision's schema.
 * Explicit `migration` (already validated) wins; otherwise the default
 * deterministic strategy: same name + same JSON type inherits, new fields take
 * the new default, missing/type-changed fields reset with a warning.
 */
export function migrateBusinessState(
  previous: Readonly<Record<string, unknown>>,
  nextDefaults: Readonly<Record<string, unknown>> | undefined,
  migration?: StateMigrationInput | null,
): StateMigrationResult {
  const warnings: string[] = [];
  const defaults = nextDefaults ?? {};
  if (migration && migration.inherit === false) {
    return { ok: true, value: JSON.parse(JSON.stringify(defaults)) as Record<string, unknown>, inherited: false, warnings };
  }
  if (migration) {
    const drop = new Set(migration.drop ?? []);
    const rename = migration.rename ?? {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(previous)) {
      if (drop.has(key)) continue;
      const target = rename[key] ?? key;
      if (target === '__proto__' || target === 'prototype' || target === 'constructor') continue;
      out[target] = JSON.parse(JSON.stringify(value));
    }
    for (const [key, value] of Object.entries(migration.defaults ?? {})) {
      if (!(key in out)) out[key] = JSON.parse(JSON.stringify(value));
    }
    for (const [key, value] of Object.entries(defaults)) {
      if (!(key in out)) out[key] = JSON.parse(JSON.stringify(value));
    }
    return { ok: true, value: out, inherited: true, warnings };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(previous)) {
    if (!(key in defaults)) {
      warnings.push(`state field ${key} is not declared by the new revision and was dropped`);
      continue;
    }
    if (jsonTypeOf(value) === jsonTypeOf(defaults[key])) {
      out[key] = JSON.parse(JSON.stringify(value));
    } else {
      warnings.push(`state field ${key} changed type (${jsonTypeOf(value)} -> ${jsonTypeOf(defaults[key])}); reset to the new default`);
      out[key] = JSON.parse(JSON.stringify(defaults[key]));
    }
  }
  for (const [key, value] of Object.entries(defaults)) {
    if (!(key in out)) out[key] = JSON.parse(JSON.stringify(value));
  }
  return { ok: true, value: out, inherited: true, warnings };
}

/* -------------------------------------------------------------------- diff */

export type NodeDiffChange = 'added' | 'removed' | 'changed';

export interface NodeDiffEntry {
  readonly nodeId: string;
  readonly type: string;
  readonly change: NodeDiffChange;
  readonly fields: readonly ('props' | 'children' | 'type')[];
}

export interface ProgramDiff {
  readonly added: readonly NodeDiffEntry[];
  readonly removed: readonly NodeDiffEntry[];
  readonly changed: readonly NodeDiffEntry[];
  readonly orderChanged: readonly { readonly parentId: string; readonly before: readonly string[]; readonly after: readonly string[] }[];
  readonly summary: { readonly added: number; readonly removed: number; readonly changed: number; readonly reordered: number; readonly totalBlocks: number };
}

/** Structural diff keyed by stable nodeId (design §11.5). */
export function diffCatalogPrograms(before: CatalogProgram, after: CatalogProgram): ProgramDiff {
  const beforeById = indexNodes(before.nodes);
  const afterById = indexNodes(after.nodes);
  const added: NodeDiffEntry[] = [];
  const removed: NodeDiffEntry[] = [];
  const changed: NodeDiffEntry[] = [];
  const orderChanged: { parentId: string; before: string[]; after: string[] }[] = [];
  const onlyChildEdges = new Set<string>();

  for (const node of after.nodes) {
    const prev = beforeById.get(node.id);
    if (!prev) {
      added.push({ nodeId: node.id, type: node.type, change: 'added', fields: [] });
      continue;
    }
    const fields: ('props' | 'children' | 'type')[] = [];
    if (prev.type !== node.type) fields.push('type');
    if (canonicalJson(prev.props) !== canonicalJson(node.props)) fields.push('props');
    const prevChildren = prev.children ?? [];
    const nextChildren = node.children ?? [];
    if (canonicalJson(prevChildren) !== canonicalJson(nextChildren)) fields.push('children');
    if (fields.length > 0) changed.push({ nodeId: node.id, type: node.type, change: 'changed', fields });
  }
  for (const node of before.nodes) {
    if (!afterById.has(node.id)) removed.push({ nodeId: node.id, type: node.type, change: 'removed', fields: [] });
  }
  for (const node of after.nodes) {
    const prev = beforeById.get(node.id);
    if (!prev) continue;
    const prevChildren = prev.children ?? [];
    const nextChildren = node.children ?? [];
    if (prevChildren.length === nextChildren.length && prevChildren.every((id, i) => id === nextChildren[i])) continue;
    const sameSet = prevChildren.length === nextChildren.length && prevChildren.every(id => nextChildren.includes(id));
    if (sameSet) orderChanged.push({ parentId: node.id, before: [...prevChildren], after: [...nextChildren] });
  }
  void onlyChildEdges;
  return {
    added,
    removed,
    changed,
    orderChanged,
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      reordered: orderChanged.length,
      totalBlocks: added.length + removed.length + changed.length + orderChanged.length,
    },
  };
}

/** Human-readable one-line diff summary ("3 blocks changed"). */
export function describeProgramDiff(diff: ProgramDiff): string {
  const parts: string[] = [];
  if (diff.summary.added) parts.push(`${diff.summary.added} added`);
  if (diff.summary.removed) parts.push(`${diff.summary.removed} removed`);
  if (diff.summary.changed) parts.push(`${diff.summary.changed} changed`);
  if (diff.summary.reordered) parts.push(`${diff.summary.reordered} reordered`);
  return parts.length > 0 ? `${diff.summary.totalBlocks} blocks changed (${parts.join(', ')})` : 'No changes';
}

/**
 * Verify strict protection (design §11.7): every node not in `allowed` (targets
 * and their subtrees) must be byte-identical (props/children/type) and keep
 * the same parent/position as in `before`.
 */
export function findUnselectedChanges(
  before: CatalogProgram,
  after: CatalogProgram,
  allowed: ReadonlySet<string>,
): string[] {
  const beforeById = indexNodes(before.nodes);
  const afterById = indexNodes(after.nodes);
  const problems: string[] = [];
  for (const node of before.nodes) {
    if (allowed.has(node.id)) continue;
    const next = afterById.get(node.id);
    if (!next) {
      problems.push(`unselected node ${node.id} was removed`);
      continue;
    }
    if (nodeDigest(node) !== nodeDigest(next)) {
      problems.push(`unselected node ${node.id} changed`);
      continue;
    }
    const oldParent = parentOfNode(before.nodes, node.id);
    const newParent = parentOfNode(after.nodes, node.id);
    if (oldParent !== newParent) {
      problems.push(`unselected node ${node.id} moved`);
      continue;
    }
    if (oldParent !== null) {
      const prevSiblings = (beforeById.get(oldParent)?.children ?? []).filter(id => !allowed.has(id) && afterById.has(id));
      const nextSiblings = (afterById.get(oldParent)?.children ?? []).filter(id => !allowed.has(id) && beforeById.has(id));
      if (prevSiblings.join('\u0000') !== nextSiblings.join('\u0000')) {
        problems.push(`unselected node ${node.id} changed order among its siblings`);
      }
    }
  }
  for (const node of after.nodes) {
    if (!allowed.has(node.id) && !beforeById.has(node.id)) {
      problems.push(`unexpected new node ${node.id} outside the selected targets`);
    }
  }
  return problems;
}
