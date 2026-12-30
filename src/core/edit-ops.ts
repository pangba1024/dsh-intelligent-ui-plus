/**
 * Model-driven edits (design §7.3, §11.4, §11.7; appendix B/D): `ui_edit`
 * request validation and host-side application of the three edit modes.
 *
 * - `blocks`: replace the selected target nodes with mini programs; unselected
 *   nodes are strictly protected (byte-identical props/children/order);
 * - `patch`: apply whitelisted structure operations (shared with
 *   `/artifact/structure`) restricted to declared targets;
 * - `program`: whole-page replacement; old node ids are invalidated and new
 *   ids are generated (no nodeId preservation is promised).
 *
 * Pure: no React, DOM, storage or singletons. The Host supplies compile and
 * validation callbacks so Host and Client share one rule set.
 */
import type { CatalogNode, CatalogProgram, StateMigration } from '../shared/types';
import type { Diagnostic, ErrorCode } from '../shared/errors';
import {
  applyStructureOperations, findUnselectedChanges, normalizeStructureOps, parentOfNode, subtreeIds,
  type StructureError, type StructureOp,
} from './edit';
import { canonicalJson, digestOf } from './canonical';
import {
  formatEditEnvelope, validateEditEnvelope,
  type EditEnvelope, type EditEnvelopeError, type EditEnvelopeResult, type EditEnvelopeTarget,
} from './edit-envelope';

export { formatEditEnvelope, validateEditEnvelope };
export type { EditEnvelope, EditEnvelopeError, EditEnvelopeResult, EditEnvelopeTarget };

export type EditMode = 'program' | 'patch' | 'blocks';

export const EDIT_MODES: readonly EditMode[] = Object.freeze(['program', 'patch', 'blocks']);

export interface EditRequest {
  readonly artifactId: string;
  readonly baseRevision: number;
  readonly requestId?: string;
  readonly mode: EditMode;
  readonly title?: string;
  readonly program?: unknown;
  readonly patch?: unknown;
  readonly blocks?: unknown;
  readonly targets?: unknown;
  readonly stateSchemaVersion?: number;
  readonly stateMigration?: unknown;
}

export interface EditRequestError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly path?: string;
}

/** Shape-check an edit request before any program work (the Host adds ownership/base checks). */
export function validateEditRequestShape(raw: unknown): { ok: true; request: EditRequest } | { ok: false; error: EditRequestError } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'edit request must be an object' } };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.artifactId !== 'string' || record.artifactId.length === 0) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'artifactId is required', path: 'artifactId' } };
  }
  if (typeof record.baseRevision !== 'number' || !Number.isInteger(record.baseRevision) || record.baseRevision < 1) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'baseRevision must be a positive integer', path: 'baseRevision' } };
  }
  const mode = record.mode;
  if (mode !== 'program' && mode !== 'patch' && mode !== 'blocks') {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'mode must be "program", "patch" or "blocks"', path: 'mode' } };
  }
  if (record.requestId !== undefined && (typeof record.requestId !== 'string' || record.requestId.length === 0 || record.requestId.length > 80)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'requestId must be a non-empty string (max 80 chars)', path: 'requestId' } };
  }
  if (record.stateSchemaVersion !== undefined && (typeof record.stateSchemaVersion !== 'number' || !Number.isInteger(record.stateSchemaVersion) || record.stateSchemaVersion < 1)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'stateSchemaVersion must be a positive integer', path: 'stateSchemaVersion' } };
  }
  if (record.title !== undefined && (typeof record.title !== 'string' || record.title.length > 120)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'title must be a string (max 120 chars)', path: 'title' } };
  }
  if (mode === 'program') {
    if (record.program === undefined || record.program === null) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'mode "program" requires program', path: 'program' } };
    }
  }
  if (mode === 'patch') {
    if (record.patch !== undefined && !Array.isArray(record.patch)) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'patch must be an array of operations', path: 'patch' } };
    }
    const normalized = normalizeStructureOps(record.patch ?? []);
    if (!normalized.ok) return { ok: false, error: { code: normalized.error.code, message: normalized.error.message, ...(normalized.error.path ? { path: `patch${normalized.error.path.replace(/^operations/, '')}` } : {}) } };
  }
  if (mode === 'blocks') {
    if (record.blocks === undefined || record.blocks === null) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'mode "blocks" requires blocks', path: 'blocks' } };
    }
    if (!Array.isArray(record.targets) || record.targets.length === 0) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'mode "blocks" requires a non-empty targets array', path: 'targets' } };
    }
  }
  return {
    ok: true,
    request: {
      artifactId: record.artifactId,
      baseRevision: record.baseRevision,
      ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
      mode,
      ...(typeof record.title === 'string' ? { title: record.title } : {}),
      ...(record.program !== undefined ? { program: record.program } : {}),
      ...(record.patch !== undefined ? { patch: record.patch } : {}),
      ...(record.blocks !== undefined ? { blocks: record.blocks } : {}),
      ...(record.targets !== undefined ? { targets: record.targets } : {}),
      ...(record.stateSchemaVersion !== undefined ? { stateSchemaVersion: record.stateSchemaVersion as number } : {}),
      ...(record.stateMigration !== undefined ? { stateMigration: record.stateMigration } : {}),
    },
  };
}

/**
 * Context for compiling a snippet: which existing nodes become part of the
 * same page after the edit, and the external statement names (state/computed)
 * a snippet may reference.
 */
export interface EditSnippetContext {
  /** Existing node ids that will still exist (target subtrees are excluded). */
  readonly survivingNodeIds: ReadonlySet<string>;
  /** Statement names available for references outside the snippet. */
  readonly externalNames: ReadonlySet<string>;
}

/** Host-supplied callbacks used by block/patch/program application. */
export interface EditApplyDeps {
  readonly newNodeId: () => string;
  /**
   * Compile an inserted snippet (DSL string or JSON tree) into a validated
   * program. `role` tells callers whether the snippet is a block root (any
   * single component is allowed) or a standalone root (must be a container).
   */
  readonly compileSnippet: (source: unknown, role: 'block' | 'root', context?: EditSnippetContext) =>
    | { readonly ok: true; readonly program: CatalogProgram; readonly warnings?: readonly Diagnostic[] }
    | { readonly ok: false; readonly error: StructureError };
  /** Compile an `insert` snippet (same rules as a block snippet). */
  readonly compileInsert?: (source: unknown) =>
    | { readonly ok: true; readonly program: CatalogProgram; readonly warnings?: readonly Diagnostic[] }
    | { readonly ok: false; readonly error: StructureError };
  /** Re-validate a complete program (IDs, refs, props, limits). */
  readonly validateFinal: (program: CatalogProgram) =>
    | { readonly ok: true; readonly warnings?: readonly Diagnostic[] }
    | { readonly ok: false; readonly error: StructureError };
  /**
   * Names a block snippet may reference without defining them itself (the
   * program's declared `$state` names and computed IDs), so references such
   * as `rows` from the existing page keep resolving after a block edit.
   */
  readonly externalNames?: ReadonlySet<string>;
}

export interface BlocksInput {
  readonly targets: readonly string[];
  readonly blocks: unknown;
}

export interface EditApplyOutcome {
  readonly ok: true;
  readonly program: CatalogProgram;
  readonly editedNodeIds: readonly string[];
  readonly warnings: readonly Diagnostic[];
}
export type EditApplyResult = EditApplyOutcome | { readonly ok: false; readonly error: StructureError };

function staleNode(nodeId: string, message = `node ${nodeId} does not exist`): StructureError {
  return { code: 'TARGET_STALE', message, path: `targets.${nodeId}` };
}

/**
 * Apply `mode=blocks`: each block replaces one target node (in order). The
 * block's root inherits the target's nodeId; its inner code is regenerated.
 * Unselected nodes must remain byte-identical (strict protection).
 */
export function applyBlocksEdit(
  base: CatalogProgram,
  input: BlocksInput,
  deps: EditApplyDeps,
): EditApplyResult {
  const targets = [...input.targets];
  if (targets.length === 0) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'blocks mode needs at least one target', path: 'targets' } };
  }
  const targetSet = new Set(targets);
  if (targetSet.size !== targets.length) {
    return { ok: false, error: { code: 'DUPLICATE_ID', message: 'targets must be unique', path: 'targets' } };
  }
  const byId = new Map(base.nodes.map(node => [node.id, node]));
  for (const target of targets) {
    if (!byId.has(target)) return { ok: false, error: staleNode(target) };
  }
  // Selected subtrees may overlap (a target inside another target): reject
  // overlapping targets because "selected" must be unambiguous.
  for (const target of targets) {
    const members = subtreeIds(base.nodes, target);
    for (const other of targets) {
      if (other !== target && members.has(other)) {
        return { ok: false, error: { code: 'TARGET_MISMATCH', message: `target ${other} is nested inside target ${target}`, path: 'targets' } };
      }
    }
  }
  const blocks = Array.isArray(input.blocks) ? input.blocks : [input.blocks];
  if (blocks.length !== targets.length) {
    return {
      ok: false,
      error: {
        code: 'TARGET_MISMATCH', path: 'blocks',
        message: `blocks count (${blocks.length}) must match targets count (${targets.length}) one-to-one`,
        details: { targets },
      },
    };
  }
  // Parse/compile every block first (all-or-nothing).
  const compiledBlocks: CatalogProgram[] = [];
  const warnings: Diagnostic[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const compiled = deps.compileSnippet(blocks[index], 'block');
    if (!compiled.ok) {
      return { ok: false, error: { ...compiled.error, path: `blocks[${index}]${compiled.error.path ? `.${compiled.error.path}` : ''}` } };
    }
    if (compiled.program.nodes.length === 0) {
      return { ok: false, error: { code: 'PROGRAM_INVALID', message: `blocks[${index}] has no components`, path: `blocks[${index}]` } };
    }
    compiledBlocks.push(compiled.program);
    if (compiled.warnings) warnings.push(...compiled.warnings);
  }
  // Every node of the base that is NOT in a selected subtree.
  const selected = new Set<string>();
  for (const target of targets) {
    for (const id of subtreeIds(base.nodes, target)) selected.add(id);
  }
  const rootOf = base.root;

  // Build replacement subtrees in place. All selected nodes are removed once
  // up front; each block's root re-uses its target's nodeId.
  let nodes = base.nodes.map(node => ({ ...node })).filter(node => !selected.has(node.id));
  for (let index = 0; index < targets.length; index++) {
    const targetId = targets[index]!;
    const block = compiledBlocks[index]!;
    const targetNode = nodes.find(node => node.id === targetId)!;
    const parentId = parentOfNode(nodes, targetId);
    const isTargetRoot = targetId === rootOf;
    const children = (block.nodes.find(node => node.id === block.root)?.children ?? []).slice();
    const innerNodes = block.nodes.filter(node => node.id !== block.root);
    // Inner nodes get fresh ids; the block root keeps the target's nodeId.
    const innerMapping = new Map<string, string>();
    for (const node of innerNodes) innerMapping.set(node.id, deps.newNodeId());
    const mapId = (id: string): string => (id === block.root ? targetId : innerMapping.get(id) ?? id);
    const rewrittenInner: CatalogNode[] = innerNodes.map((node) => {
      const props = JSON.parse(JSON.stringify(node.props)) as Record<string, unknown>;
      rewriteRefs(props, (id) => (innerMapping.has(id) ? innerMapping.get(id)! : id === block.root ? targetId : null));
      return {
        id: innerMapping.get(node.id)!,
        type: node.type,
        ...(node.componentVersion !== undefined ? { componentVersion: node.componentVersion } : {}),
        props,
        ...(node.children !== undefined ? { children: node.children.map(mapId) } : {}),
      };
    });
    const blockRootSpec = blockRootNode(block);
    const replacementRoot: CatalogNode | null = blockRootSpec === null ? null : (() => {
      const props = JSON.parse(JSON.stringify(blockRootSpec.props)) as Record<string, unknown>;
      rewriteRefs(props, (id) => (innerMapping.has(id) ? innerMapping.get(id)! : null));
      return {
        id: targetId,
        type: blockRootSpec.type,
        ...(blockRootSpec.componentVersion !== undefined ? { componentVersion: blockRootSpec.componentVersion } : {}),
        props,
        ...(blockRootSpec.children !== undefined ? { children: blockRootSpec.children.map(mapId) } : {}),
      };
    })();
    if (replacementRoot === null) {
      return { ok: false, error: { code: 'PROGRAM_INVALID', message: `blocks[${index}] has no root component`, path: `blocks[${index}]` } };
    }
    // A block root keeps the target's nodeId; inner helper nodes are new.
    // For a non-container target replaced by a container block (e.g. Text ->
    // Stack([...])), the target's own id is the block root, so nothing else
    // needs to change.
    void targetNode;
    void children;
    void isTargetRoot;
    nodes.push(replacementRoot, ...rewrittenInner);
  }
  const nextProgram: CatalogProgram = {
    kind: 'catalog',
    root: base.root,
    nodes,
    ...(base.computed && base.computed.length > 0 ? { computed: base.computed } : {}),
    ...(base.state !== undefined ? { state: base.state } : {}),
  };
  const final = deps.validateFinal(nextProgram);
  if (!final.ok) return { ok: false, error: final.error };
  // Strict protection: any change outside the selected subtrees rejects the batch.
  // Freshly generated ids inside a replaced block are allowed (the block's
  // root inherits the target nodeId; its children are new nodes).
  const allowed = new Set<string>(selected);
  for (const node of nextProgram.nodes) if (!base.nodes.some(old => old.id === node.id)) allowed.add(node.id);
  const protection = findUnselectedChanges(base, nextProgram, allowed);
  if (protection.length > 0) {
    return {
      ok: false,
      error: {
        code: 'TARGET_MISMATCH', path: 'blocks',
        message: `strict protection failed: ${protection[0]}`,
        details: { problems: protection },
      },
    };
  }
  const edited = new Set<string>(targets);
  for (const node of nextProgram.nodes) if (!base.nodes.some(old => old.id === node.id)) edited.add(node.id);
  return { ok: true, program: nextProgram, editedNodeIds: [...edited], warnings: [...warnings, ...(final.warnings ?? [])] };
}

function blockRootNode(block: CatalogProgram): CatalogNode | null {
  return block.nodes.find(node => node.id === block.root) ?? null;
}

function rewriteRefs(value: unknown, map: (id: string) => string | null): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item === 'string' && item.startsWith('@ref:')) {
        const mapped = map(item.slice('@ref:'.length));
        if (mapped) value[i] = `@ref:${mapped}`;
      } else {
        rewriteRefs(item, map);
      }
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === 'string' && item.startsWith('@ref:')) {
        const mapped = map(item.slice('@ref:'.length));
        if (mapped) (value as Record<string, unknown>)[key] = `@ref:${mapped}`;
      } else {
        rewriteRefs(item, map);
      }
    }
  }
}

/** Which node ids a patch batch touches, given the whitelist semantics. */
export function patchTouchedNodes(operations: readonly StructureOp[]): Set<string> {
  const touched = new Set<string>();
  for (const operation of operations) {
    if (operation.op === 'delete' || operation.op === 'duplicate' || operation.op === 'move' || operation.op === 'setProps') {
      touched.add(operation.nodeId);
    } else if (operation.op === 'reorder') {
      touched.add(operation.parentId);
      for (const id of operation.order) touched.add(id);
    } else if (operation.op === 'insert') {
      touched.add(operation.parentId);
    }
  }
  return touched;
}

/**
 * Apply `mode=patch`: whitelisted structure operations. When `targets` is
 * given, every directly touched node must be listed (and must exist).
 */
export function applyPatchEdit(
  base: CatalogProgram,
  rawPatch: unknown,
  targets: readonly string[] | undefined,
  deps: EditApplyDeps,
): EditApplyResult {
  const normalized = normalizeStructureOps(rawPatch);
  if (!normalized.ok) return { ok: false, error: normalized.error };
  const byId = new Map(base.nodes.map(node => [node.id, node]));
  if (targets !== undefined) {
    for (const target of targets) {
      if (!byId.has(target)) return { ok: false, error: staleNode(target) };
    }
    const allowed = new Set(targets);
    for (const op of normalized.operations) {
      for (const id of patchTouchedIds(op)) {
        if (!allowed.has(id) && byId.has(id)) {
          return {
            ok: false,
            error: { code: 'TARGET_MISMATCH', message: `patch operation touches ${id}, which is not in targets`, path: 'patch', details: { targets } },
          };
        }
      }
    }
  }
  const applied = applyStructureOperations(base, normalized.operations, {
    newNodeId: deps.newNodeId,
    compileInsert: deps.compileInsert ?? ((program) => {
      const compiled = deps.compileSnippet(program, 'block');
      if (!compiled.ok) return { ok: false, error: compiled.error };
      return { ok: true, program: compiled.program };
    }),
  });
  if (!applied.ok) return { ok: false, error: applied.error };
  const final = deps.validateFinal(applied.program);
  if (!final.ok) return { ok: false, error: final.error };
  // Strict protection for patch: nodes outside the targets (or, without
  // explicit targets, nodes not touched by the batch) stay byte-identical.
  const allowed = new Set<string>(targets !== undefined ? targets : [...patchTouchedNodes(normalized.operations)]);
  if (targets === undefined) {
    // Parents of inserted/moved/duplicated children change their children list.
    for (const op of normalized.operations) {
      if (op.op === 'move') { allowed.add(op.toParentId); }
      if (op.op === 'duplicate') {
        const parent = parentOfNode(base.nodes, op.nodeId);
        if (parent) allowed.add(parent);
      }
    }
  }
  // Without explicit targets every operation is authorized by itself, so the
  // protection check only applies when targets were declared.
  if (targets !== undefined) {
    const protectedProblems = findUnselectedChanges(base, applied.program, expandForPatch(base, applied.program, allowed));
    if (protectedProblems.length > 0) {
      return {
        ok: false,
        error: { code: 'TARGET_MISMATCH', message: `strict protection failed: ${protectedProblems[0]}`, details: { problems: protectedProblems } },
      };
    }
  }
  return { ok: true, program: applied.program, editedNodeIds: applied.editedNodeIds, warnings: final.warnings ?? [] };
}

function patchTouchedIds(op: StructureOp): string[] {
  if (op.op === 'reorder') return [op.parentId, ...op.order];
  if (op.op === 'insert') return [op.parentId];
  if (op.op === 'move') return [op.nodeId, op.toParentId];
  return [op.nodeId];
}

/** For a patch with explicit targets, the nodes whose change the batch allows: targets plus parents whose child list legitimately changed. */
function expandForPatch(base: CatalogProgram, after: CatalogProgram, allowed: Set<string>): Set<string> {
  const out = new Set(allowed);
  const afterById = new Map(after.nodes.map(node => [node.id, node]));
  for (const node of base.nodes) {
    if (out.has(node.id)) continue;
    const next = afterById.get(node.id);
    // A parent whose children gained/lost an allowed node is allowed to differ in `children` only.
    if (next && (next.children ?? []).some(id => out.has(id)) || (node.children ?? []).some(id => out.has(id))) out.add(node.id);
  }
  return out;
}

/**
 * Apply `mode=program`: whole-page replacement. Every node gets a fresh
 * Host-generated nodeId (no preservation promise); old nodeId references are
 * invalid. Returns the warning telling clients to reset selections/drafts.
 */
export function applyProgramEdit(
  rawProgram: unknown,
  deps: EditApplyDeps,
): EditApplyResult {
  const compiled = deps.compileSnippet(rawProgram, 'root');
  if (!compiled.ok) return { ok: false, error: compiled.error };
  const program = compiled.program;
  const mapping = new Map<string, string>();
  for (const node of program.nodes) mapping.set(node.id, deps.newNodeId());
  const nodes: CatalogNode[] = program.nodes.map((node) => {
    const props = JSON.parse(JSON.stringify(node.props)) as Record<string, unknown>;
    rewriteRefs(props, id => mapping.get(id) ?? null);
    return {
      id: mapping.get(node.id)!,
      type: node.type,
      ...(node.componentVersion !== undefined ? { componentVersion: node.componentVersion } : {}),
      props,
      ...(node.children !== undefined ? { children: node.children.map(child => mapping.get(child) ?? child) } : {}),
    };
  });
  const root = mapping.get(program.root);
  if (!root) return { ok: false, error: { code: 'PROGRAM_INVALID', message: 'program has no root component' } };
  const next: CatalogProgram = {
    kind: 'catalog',
    root,
    nodes,
    ...(program.computed && program.computed.length > 0 ? { computed: program.computed } : {}),
    ...(program.state !== undefined ? { state: program.state } : {}),
  };
  const final = deps.validateFinal(next);
  if (!final.ok) return { ok: false, error: final.error };
  return { ok: true, program: next, editedNodeIds: nodes.map(node => node.id), warnings: final.warnings ?? [] };
}

/** Digest for an edit result (matches the validator's program digest). */
export function editDigest(program: CatalogProgram): string {
  return digestOf(program);
}

export function programCanonical(program: CatalogProgram): string {
  return canonicalJson(program);
}

export type { StateMigration };
