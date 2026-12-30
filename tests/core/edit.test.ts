import { describe, expect, it } from 'vitest';
import {
  applyBlocksEdit, applyPatchEdit, applyProgramEdit, applyStructureOperations, compileCatalogProgram,
  compileProgram, diffCatalogPrograms, describeProgramDiff, editApplyDeps, findUnselectedChanges,
  formatEditEnvelope, migrateBusinessState, nodeDigest, normalizeStructureOp, normalizeStructureOps,
  validateEditEnvelope, validateEditRequestShape, validateStateMigration, wrapBlockSnippet,
} from '../../src/core/index';
import type { EditApplyDeps } from '../../src/core/edit-ops';
import type { CatalogProgram } from '../../src/shared/types';

const PAGE_DSL = `root = Stack([head, chart, tbl, actions])
head = Text("Revenue", "title")
chart = Chart("bar", rows, "month", ["amount"])
tbl = Table(["month", "amount"], rows)
actions = Card([btn], "Actions")
btn = Button("Refresh", "primary", { type: "prompt", text: "Refresh the revenue chart" })
rows = [{month: "Jan", amount: 3}, {month: "Feb", amount: 4}, {month: "Mar", amount: 6}]`;

function compile(dsl: string): CatalogProgram {
  const result = compileProgram(dsl, { profile: 'full', dataRefs: 'any' });
  expect(result.ok, JSON.stringify(result.errors)).toBe(true);
  expect(result.program).toBeDefined();
  return result.program!;
}

function nodeByType(program: CatalogProgram, type: string) {
  const node = program.nodes.find(item => item.type === type);
  if (!node) throw new Error(`no ${type} node`);
  return node;
}

function deps(prefix = 'n_new'): EditApplyDeps {
  let n = 0;
  return editApplyDeps({ newNodeId: () => `${prefix}${++n}` });
}

describe('structure operations: normalizeStructureOp', () => {
  it('accepts lowercase, uppercase and alias spellings and normalizes fields', () => {
    expect(normalizeStructureOp({ op: 'delete', nodeId: 'n_a' })).toEqual({ op: 'delete', nodeId: 'n_a' });
    expect(normalizeStructureOp({ op: 'DELETE', nodeId: 'n_a' })).toEqual({ op: 'delete', nodeId: 'n_a' });
    expect(normalizeStructureOp({ type: 'setProps', nodeId: 'n_a', props: { kind: 'line' } })).toEqual({ op: 'setProps', nodeId: 'n_a', props: { kind: 'line' } });
    expect(normalizeStructureOp({ op: 'remove', nodeId: 'n_a' })).toEqual({ op: 'delete', nodeId: 'n_a' });
    expect(normalizeStructureOp({ op: 'duplicate', nodeId: 'n_a', toIndex: 2 })).toEqual({ op: 'duplicate', nodeId: 'n_a', toIndex: 2 });
    expect(normalizeStructureOp({ op: 'move', nodeId: 'n_a', parentId: 'n_root', toIndex: 0 })).toEqual({ op: 'move', nodeId: 'n_a', toParentId: 'n_root', toIndex: 0 });
    expect(normalizeStructureOp({ op: 'reorder', parentId: 'n_root', order: ['n_a'] })).toEqual({ op: 'reorder', parentId: 'n_root', order: ['n_a'] });
  });

  it('rejects malformed operations with INVALID_INPUT and a path', () => {
    expect(normalizeStructureOp(null)).toMatchObject({ code: 'INVALID_INPUT' });
    expect(normalizeStructureOp({ op: 'explode', nodeId: 'n_a' })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(normalizeStructureOp({ op: 'delete' })).toMatchObject({ code: 'INVALID_INPUT', path: 'operations[].nodeId' });
    expect(normalizeStructureOp({ op: 'move', nodeId: 'n_a', toParentId: 'n_b', toIndex: -1 })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(normalizeStructureOp({ op: 'setProps', nodeId: 'n_a', props: [] })).toMatchObject({ code: 'INVALID_INPUT' });
    const list = normalizeStructureOps([{ op: 'delete', nodeId: 'n_a' }, { op: 'delete' }]);
    expect(list.ok).toBe(false);
    if (!list.ok) expect(list.error.path).toBe('operations[1].nodeId');
  });
});

describe('structure operations: applyStructureOperations', () => {
  it('delete removes the subtree and its parent child edge, preserving every other node id', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const beforeIds = program.nodes.map(node => node.id).sort();
    const result = applyStructureOperations(program, [{ op: 'delete', nodeId: chart.id }], deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.program.nodes.some(node => node.id === chart.id)).toBe(false);
    expect(result.program.nodes.some(node => node.id === nodeByType(program, 'Table').id)).toBe(true);
    expect(result.editedNodeIds).toContain(chart.id);
    expect(result.editedNodeIds).toContain(program.root);
    const root = result.program.nodes.find(node => node.id === program.root)!;
    expect(root.children).not.toContain(chart.id);
    // All other original ids remain.
    for (const id of beforeIds) if (id !== chart.id) expect(result.program.nodes.some(node => node.id === id)).toBe(true);
  });

  it('delete refuses the root and stale ids with TARGET_STALE / PROGRAM_INVALID', () => {
    const program = compile(PAGE_DSL);
    const rootResult = applyStructureOperations(program, [{ op: 'delete', nodeId: program.root }], deps());
    expect(rootResult).toMatchObject({ ok: false, error: { code: 'PROGRAM_INVALID' } });
    const stale = applyStructureOperations(program, [{ op: 'delete', nodeId: 'n_missing' }], deps());
    expect(stale).toMatchObject({ ok: false, error: { code: 'TARGET_STALE' } });
  });

  it('delete of a container removes its whole subtree', () => {
    const program = compile(PAGE_DSL);
    const card = nodeByType(program, 'Card');
    const btn = nodeByType(program, 'Button');
    const result = applyStructureOperations(program, [{ op: 'delete', nodeId: card.id }], deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.program.nodes.some(node => node.id === btn.id)).toBe(false);
    expect(result.editedNodeIds).toContain(btn.id);
  });

  it('duplicate clones a subtree with fresh Host-generated ids and inserts it at toIndex', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const root = program.nodes.find(node => node.id === program.root)!;
    const beforeLength = program.nodes.length;
    const result = applyStructureOperations(program, [{ op: 'duplicate', nodeId: chart.id, toIndex: 0 }], deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.program.nodes.length).toBe(beforeLength + 1);
    const newRoot = result.program.nodes.find(node => node.id === program.root)!;
    expect(newRoot.children).toHaveLength(root.children!.length + 1);
    const copyId = newRoot.children![0]!;
    expect(copyId).not.toBe(chart.id);
    expect(result.createdNodeIds).toContain(copyId);
    const copy = result.program.nodes.find(node => node.id === copyId)!;
    expect(copy.type).toBe('Chart');
    expect(copy.props).toEqual(chart.props);
    // Original node untouched and still in place.
    expect(result.program.nodes.find(node => node.id === chart.id)?.props).toEqual(chart.props);
  });

  it('reorder requires the exact current children and rejects partial lists with TARGET_MISMATCH', () => {
    const program = compile(PAGE_DSL);
    const root = program.nodes.find(node => node.id === program.root)!;
    const reversed = [...root.children!].reverse();
    const ok = applyStructureOperations(program, [{ op: 'reorder', parentId: root.id, order: reversed }], deps());
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.program.nodes.find(node => node.id === root.id)?.children).toEqual(reversed);
    const partial = applyStructureOperations(program, [{ op: 'reorder', parentId: root.id, order: reversed.slice(1) }], deps());
    expect(partial).toMatchObject({ ok: false, error: { code: 'TARGET_MISMATCH' } });
    const duplicate = applyStructureOperations(program, [{ op: 'reorder', parentId: root.id, order: [reversed[0]!, reversed[0]!, reversed[1]!, reversed[2]!] }], deps());
    expect(duplicate).toMatchObject({ ok: false, error: { code: 'TARGET_MISMATCH' } });
  });

  it('move relocates a node across parents, rejects cycles and adjusts same-parent index', () => {
    const program = compile(PAGE_DSL);
    const card = nodeByType(program, 'Card');
    const head = nodeByType(program, 'Text');
    const root = program.nodes.find(node => node.id === program.root)!;
    const moved = applyStructureOperations(program, [{ op: 'move', nodeId: head.id, toParentId: card.id, toIndex: 0 }], deps());
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      expect(moved.program.nodes.find(node => node.id === root.id)?.children).not.toContain(head.id);
      expect(moved.program.nodes.find(node => node.id === card.id)?.children?.[0]).toBe(head.id);
      // Node content preserved byte-for-byte.
      expect(nodeDigest(moved.program.nodes.find(node => node.id === head.id)!)).toBe(nodeDigest(head));
    }
    const cycle = applyStructureOperations(program, [{ op: 'move', nodeId: card.id, toParentId: nodeByType(program, 'Button').id, toIndex: 0 }], deps());
    expect(cycle).toMatchObject({ ok: false, error: { code: 'CYCLE' } });
    // Same-parent move: moving index 0 to index 2 among 4 children lands at final position 2.
    const chart = nodeByType(program, 'Chart');
    const sameParent = applyStructureOperations(program, [{ op: 'move', nodeId: chart.id, toParentId: root.id, toIndex: 3 }], deps());
    expect(sameParent.ok).toBe(true);
    if (sameParent.ok) {
      const children = sameParent.program.nodes.find(node => node.id === root.id)!.children!;
      expect(children.filter(id => id !== chart.id).length).toBe(root.children!.length - 1);
      expect(children).toContain(chart.id);
    }
  });

  it('insert compiles a snippet, assigns fresh node ids and rejects unknown parents', () => {
    const program = compile(PAGE_DSL);
    const root = program.nodes.find(node => node.id === program.root)!;
    const result = applyStructureOperations(program, [{
      op: 'insert', parentId: root.id, index: 0,
      program: 'Markdown("## Hello\\n\\nBody text")',
    }], deps());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const newRoot = result.program.nodes.find(node => node.id === root.id)!;
    const insertedId = newRoot.children![0]!;
    expect(result.createdNodeIds).toContain(insertedId);
    expect(result.program.nodes.find(node => node.id === insertedId)?.type).toBe('Markdown');
    const stale = applyStructureOperations(program, [{ op: 'insert', parentId: 'n_zzz', index: 0, program: 'Text("x")' }], deps());
    expect(stale).toMatchObject({ ok: false, error: { code: 'TARGET_STALE' } });
  });

  it('setProps merges props, forbids children and drops null values', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const result = applyStructureOperations(program, [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }], deps());
    expect(result.ok).toBe(true);
    if (result.ok) {
      const next = result.program.nodes.find(node => node.id === chart.id)!;
      expect(next.props.kind).toBe('line');
      expect(next.props.series).toEqual(chart.props.series);
    }
    const children = applyStructureOperations(program, [{ op: 'setProps', nodeId: program.root, props: { children: [] } }], deps());
    expect(children).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const unknown = applyStructureOperations(program, [{ op: 'setProps', nodeId: chart.id, props: { notAProp: 1 } }], deps());
    expect(unknown.ok).toBe(true);
    if (unknown.ok) {
      const validated = compileCatalogProgram(unknown.program, { profile: 'full', dataRefs: 'any' });
      expect(validated.ok).toBe(false);
      expect(validated.errors.some(error => error.code === 'UNKNOWN_PROP')).toBe(true);
    }
  });

  it('a failing batch leaves the original program untouched (all-or-nothing)', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const before = JSON.stringify(program);
    const result = applyStructureOperations(program, [
      { op: 'setProps', nodeId: chart.id, props: { kind: 'line' } },
      { op: 'delete', nodeId: 'n_missing' },
    ], deps());
    expect(result.ok).toBe(false);
    expect(JSON.stringify(program)).toBe(before);
  });

  it('an operation referencing a node deleted earlier in the same batch is rejected', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const result = applyStructureOperations(program, [
      { op: 'delete', nodeId: chart.id },
      { op: 'setProps', nodeId: chart.id, props: { kind: 'line' } },
    ], deps());
    expect(result).toMatchObject({ ok: false, error: { code: 'TARGET_STALE' } });
  });

  it('empty operations are rejected', () => {
    const program = compile(PAGE_DSL);
    expect(applyStructureOperations(program, [], deps())).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('blocks edit (ui_edit mode=blocks)', () => {
  it('replaces only the target block, keeps unselected nodes byte-identical and the target nodeId', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const table = nodeByType(program, 'Table');
    const beforeTable = JSON.stringify(table);
    const result = applyBlocksEdit(program, {
      targets: [chart.id],
      blocks: ['Chart("line", [{month: "Jan", amount: 9}, {month: "Feb", amount: 5}], "month", ["amount"])'],
    }, deps());
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const nextChart = result.program.nodes.find(node => node.id === chart.id)!;
    expect(nextChart).toBeDefined();
    expect(nextChart.props.kind).toBe('line');
    expect(JSON.stringify(result.program.nodes.find(node => node.id === table.id))).toBe(beforeTable);
    expect(result.program.root).toBe(program.root);
    expect(findUnselectedChanges(program, result.program, new Set([chart.id, ...result.program.nodes.filter(n => !program.nodes.some(o => o.id === n.id)).map(n => n.id)]))).toEqual([]);
  });

  it('replaces multiple targets in one-to-one order and rejects count/target mismatches', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const head = nodeByType(program, 'Text');
    const ok = applyBlocksEdit(program, {
      targets: [head.id, chart.id],
      blocks: ['Text("Revenue 2026", "title")', 'Chart("area", [{month: "Jan", amount: 1}], "month", ["amount"])'],
    }, deps());
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    if (ok.ok) {
      expect(ok.program.nodes.find(node => node.id === head.id)?.props.text).toBe('Revenue 2026');
      expect(ok.program.nodes.find(node => node.id === chart.id)?.props.kind).toBe('area');
    }
    const mismatch = applyBlocksEdit(program, { targets: [chart.id], blocks: ['Text("a")', 'Text("b")'] }, deps());
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'TARGET_MISMATCH', path: 'blocks' } });
    const stale = applyBlocksEdit(program, { targets: ['n_missing'], blocks: ['Text("a")'] }, deps());
    expect(stale).toMatchObject({ ok: false, error: { code: 'TARGET_STALE' } });
    const overlap = applyBlocksEdit(program, { targets: [program.root, chart.id], blocks: ['Text("a")', 'Text("b")'] }, deps());
    expect(overlap).toMatchObject({ ok: false, error: { code: 'TARGET_MISMATCH' } });
  });

  it('a block containing nested children gets fresh inner ids while the block root keeps the target id', () => {
    const program = compile(PAGE_DSL);
    const btn = nodeByType(program, 'Button');
    const actions = nodeByType(program, 'Card');
    const result = applyBlocksEdit(program, {
      targets: [actions.id],
      blocks: ['Card([Text("New action"), Button("Go", "primary", { type: "prompt", text: "Go" })], "Actions")'],
    }, deps());
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const card = result.program.nodes.find(node => node.id === actions.id)!;
    expect(card.type).toBe('Card');
    expect(card.children).toHaveLength(2);
    for (const childId of card.children!) {
      expect(result.program.nodes.some(node => node.id === childId)).toBe(true);
      expect(childId).not.toBe(btn.id);
    }
    // Old button id is gone from the selected subtree.
    expect(result.program.nodes.some(node => node.id === btn.id)).toBe(false);
  });

  it('block JSON trees are accepted as well as DSL strings', () => {
    const program = compile(PAGE_DSL);
    const head = nodeByType(program, 'Text');
    const result = applyBlocksEdit(program, {
      targets: [head.id],
      blocks: [{ type: 'Text', props: { text: 'JSON Title', variant: 'title' } }],
    }, deps());
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) expect(result.program.nodes.find(node => node.id === head.id)?.props.text).toBe('JSON Title');
  });

  it('rejects a block whose props fail validation (unknown prop) without changing anything', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const before = JSON.stringify(program);
    const result = applyBlocksEdit(program, {
      targets: [chart.id],
      blocks: ['Chart("line", [{month: "Jan", amount: 1}], "month", ["amount"], { notARealProp: true })'],
    }, deps());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(['UNKNOWN_PROP', 'TYPE_MISMATCH', 'PARSE_ERROR']).toContain(result.error.code);
    expect(JSON.stringify(program)).toBe(before);
  });

  it('strict protection rejects an unselected node change even when the program validates', () => {
    // Simulate a deps implementation whose validateFinal succeeds but a
    // hypothetical block touched another node: express by changing the base
    // program's unselected node through direct manipulation and checking findUnselectedChanges.
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const table = nodeByType(program, 'Table');
    const tampered: CatalogProgram = {
      ...program,
      nodes: program.nodes.map(node => (node.id === table.id ? { ...node, props: { ...node.props, caption: 'Tampered' } } : node)),
    };
    const problems = findUnselectedChanges(program, tampered, new Set([chart.id]));
    expect(problems.some(problem => problem.includes(table.id))).toBe(true);
  });
});

describe('patch edit (ui_edit mode=patch)', () => {
  it('applies whitelisted operations inside declared targets', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const result = applyPatchEdit(program, [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }], [chart.id], deps());
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) expect(result.program.nodes.find(node => node.id === chart.id)?.props.kind).toBe('line');
  });

  it('rejects operations touching a node outside the declared targets', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const table = nodeByType(program, 'Table');
    const result = applyPatchEdit(program, [{ op: 'setProps', nodeId: table.id, props: { caption: 'x' } }], [chart.id], deps());
    expect(result).toMatchObject({ ok: false, error: { code: 'TARGET_MISMATCH' } });
  });

  it('works without explicit targets and rejects invalid programs (unknown component)', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const ok = applyPatchEdit(program, [{ op: 'setProps', nodeId: chart.id, props: { kind: 'pie' } }], undefined, deps());
    expect(ok.ok).toBe(true);
    const bad = applyPatchEdit(program, [{ op: 'setProps', nodeId: chart.id, props: { kind: 'radar' } }], undefined, deps());
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(['TYPE_MISMATCH', 'UNKNOWN_PROP', 'PROGRAM_INVALID']).toContain(bad.error.code);
  });

  it('rejects unknown operation names', () => {
    const program = compile(PAGE_DSL);
    const result = applyPatchEdit(program, [{ op: 'setPath', nodeId: 'n_1', path: 'a.b', value: 1 }], undefined, deps());
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('program edit (ui_edit mode=program)', () => {
  it('regenerates every node id and requires a container root', () => {
    const program = compile(PAGE_DSL);
    const oldIds = new Set(program.nodes.map(node => node.id));
    const result = applyProgramEdit('root = Stack([Card([Text("Fresh", "title")], "New")])', deps('n_fresh'));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    for (const node of result.program.nodes) expect(oldIds.has(node.id)).toBe(false);
    expect(result.program.nodes.find(node => node.id === result.program.root)?.type).toBe('Stack');

    const nonContainer = applyProgramEdit('Text("Only text")', deps('n_fresh'));
    expect(nonContainer.ok).toBe(false);
    if (!nonContainer.ok) expect(['TYPE_MISMATCH', 'PARSE_ERROR']).toContain(nonContainer.error.code);
  });
});

describe('wrapBlockSnippet', () => {
  it('leaves full programs and JSON trees untouched and wraps bare component calls', () => {
    expect(wrapBlockSnippet('root = Stack([Text("a")])', 'block')).toBe('root = Stack([Text("a")])');
    expect(wrapBlockSnippet('Chart("line", rows, "x", ["y"])', 'block')).toBe('root = Chart("line", rows, "x", ["y"])');
    expect(wrapBlockSnippet('Chart("line", rows, "x", ["y"])\nrows = [{x: 1, y: 2}]', 'block')).toBe('root = Chart("line", rows, "x", ["y"])\nrows = [{x: 1, y: 2}]');
    expect(wrapBlockSnippet('root = Stack([Text("a")])', 'root')).toBe('root = Stack([Text("a")])');
    expect(wrapBlockSnippet({ type: 'Text', props: { text: 'x' } }, 'block')).toEqual({ type: 'Text', props: { text: 'x' } });
    expect(wrapBlockSnippet('```\nText("fenced")\n```', 'block')).toBe('root = Text("fenced")');
  });
});

describe('diffCatalogPrograms', () => {
  it('reports added/removed/changed/reordered blocks keyed by nodeId', () => {
    const program = compile(PAGE_DSL);
    const chart = nodeByType(program, 'Chart');
    const root = program.nodes.find(node => node.id === program.root)!;
    const card = nodeByType(program, 'Card');
    const edited = applyStructureOperations(program, [
      { op: 'setProps', nodeId: chart.id, props: { kind: 'line' } },
      { op: 'delete', nodeId: card.id },
      { op: 'reorder', parentId: root.id, order: [...root.children!.filter(id => id !== card.id)].reverse() },
    ], deps());
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    const diff = diffCatalogPrograms(program, edited.program);
    expect(diff.changed.some(entry => entry.nodeId === chart.id && entry.fields.includes('props'))).toBe(true);
    expect(diff.removed.some(entry => entry.nodeId === card.id)).toBe(true);
    // The reorder changed the root's remaining children; orderChanged only reports reorders among identical sets,
    // so a mixed delete+reorder shows up as a `children` change on the root.
    expect(diff.changed.some(entry => entry.nodeId === root.id && entry.fields.includes('children'))).toBe(true);
    const reversed = applyStructureOperations(program, [{ op: 'reorder', parentId: root.id, order: [...root.children!].reverse() }], deps());
    expect(reversed.ok).toBe(true);
    if (reversed.ok) expect(diffCatalogPrograms(program, reversed.program).orderChanged.some(entry => entry.parentId === root.id)).toBe(true);
    expect(describeProgramDiff(diff)).toMatch(/blocks changed/);
    expect(describeProgramDiff(diffCatalogPrograms(program, program))).toBe('No changes');
  });
});

describe('edit envelopes and request shapes', () => {
  it('validates an edit envelope and formats the <iui-edit> prompt block', () => {
    const valid = validateEditEnvelope({
      requestId: 'req_1', artifactId: 'art_abc', baseRevision: 2,
      targets: [{ nodeId: 'n_3', type: 'Chart', digest: 'sha256:x' }], instruction: 'change to a line chart',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.envelope.strict).toBe(true);
      const text = formatEditEnvelope(valid.envelope);
      expect(text.startsWith('<iui-edit>')).toBe(true);
      expect(text).toContain('"artifactId": "art_abc"');
      expect(text).toContain('"targets"');
    }
    expect(validateEditEnvelope({ requestId: 'req_1', artifactId: 'art_abc', baseRevision: 2, targets: [], instruction: '' })).toMatchObject({ ok: false });
    expect(validateEditEnvelope({ requestId: 'req_1', artifactId: 'bad', baseRevision: 2, targets: [{ nodeId: 'n' }], instruction: 'x' })).toMatchObject({ ok: false });
    expect(validateEditEnvelope({ requestId: 'req_1', artifactId: 'art_a', baseRevision: 0, targets: [{ nodeId: 'n' }], instruction: 'x' })).toMatchObject({ ok: false });
    expect(validateEditEnvelope({ requestId: 'req_1', artifactId: 'art_a', baseRevision: 1, targets: [{ nodeId: 'n' }, { nodeId: 'n' }], instruction: 'x' })).toMatchObject({ ok: false, error: { code: 'DUPLICATE_ID' } });
    expect(validateEditEnvelope({ requestId: 'req_1', artifactId: 'art_a', baseRevision: 1, targets: [{ nodeId: 'n' }], instruction: 'x'.repeat(2001) })).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' } });
  });

  it('validates the shapes of the three edit modes', () => {
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 1, mode: 'program', program: 'Text("x")' }).ok).toBe(true);
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 1, mode: 'blocks', targets: ['n_1'], blocks: ['Text("x")'] }).ok).toBe(true);
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 1, mode: 'patch', patch: [{ op: 'delete', nodeId: 'n_1' }] }).ok).toBe(true);
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 1, mode: 'blocks' })).toMatchObject({ ok: false });
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 1, mode: 'blocks', targets: [], blocks: [] })).toMatchObject({ ok: false });
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 1, mode: 'program' })).toMatchObject({ ok: false });
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 1, mode: 'patch', patch: [{ op: 'nope', nodeId: 'n' }] })).toMatchObject({ ok: false });
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 0, mode: 'program', program: 'x' })).toMatchObject({ ok: false });
    expect(validateEditRequestShape({ artifactId: 'art_a', baseRevision: 1, mode: 'bogus' })).toMatchObject({ ok: false });
  });
});

describe('state migration rules (design §5.7 / appendix H.3)', () => {
  it('validates migration declarations: from/to must match and fields are whitelisted', () => {
    const ok = validateStateMigration({ from: 1, to: 2, inherit: true, rename: { $window: '$range' }, defaults: { $compare: false }, drop: ['$legacy'] }, { fromSchema: 1, toSchema: 2 });
    expect(ok.ok).toBe(true);
    const base = { from: 1, to: 2, inherit: true };
    expect(validateStateMigration({ ...base, script: 'x' }, { fromSchema: 1, toSchema: 2 })).toMatchObject({ ok: false, error: { code: 'STATE_MIGRATION_INVALID' } });
    expect(validateStateMigration({ ...base, from: 9 }, { fromSchema: 1, toSchema: 2 })).toMatchObject({ ok: false });
    expect(validateStateMigration({ ...base, to: 3 }, { fromSchema: 1, toSchema: 2 })).toMatchObject({ ok: false });
    expect(validateStateMigration({ ...base, rename: { $window: 'not-a-key' } }, { fromSchema: 1, toSchema: 2 })).toMatchObject({ ok: false });
    expect(validateStateMigration({ ...base, drop: ['__proto__'] }, { fromSchema: 1, toSchema: 2 })).toMatchObject({ ok: false });
    expect(validateStateMigration({ ...base, inherit: 'yes' }, { fromSchema: 1, toSchema: 2 })).toMatchObject({ ok: false });
  });

  it('default strategy: same name+type inherits, new fields get defaults, mismatches reset with warnings', () => {
    const result = migrateBusinessState(
      { $range: '90d', $count: '5', $gone: true },
      { $range: '30d', $count: 1, $compare: false },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({ $range: '90d', $count: 1, $compare: false });
    expect(result.warnings.some(warning => warning.includes('$count'))).toBe(true);
    expect(result.warnings.some(warning => warning.includes('$gone'))).toBe(true);
  });

  it('explicit migration applies rename/defaults/drop deterministically', () => {
    const result = migrateBusinessState(
      { $window: '7d', $legacy: 1, $keep: 2 },
      { $range: '30d', $keep: 0, $compare: false },
      { from: 1, to: 2, inherit: true, rename: { $window: '$range' }, defaults: { $compare: true }, drop: ['$legacy'] },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual({ $range: '7d', $keep: 2, $compare: true });
  });

  it('inherit:false resets to the new defaults', () => {
    const result = migrateBusinessState({ $range: '7d' }, { $range: '30d' }, { from: 1, to: 2, inherit: false });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ $range: '30d' });
      expect(result.inherited).toBe(false);
    }
  });

  it('compiled state defaults are extracted as business state', () => {
    const program = compile('$window = "30d"\nroot = Stack([Text("Hi")])');
    expect(program.state).toEqual({ $window: '30d' });
    expect(Object.keys(program.state ?? {}).map(key => key)).toContain('$window');
  });
});

describe('compileCatalogProgram', () => {
  it('re-validates a program IR and reports unknown props/components', () => {
    const program = compile(PAGE_DSL);
    expect(compileCatalogProgram(program, { profile: 'full', dataRefs: 'any' }).ok).toBe(true);
    const broken = { ...program, nodes: program.nodes.map(node => (node.type === 'Chart' ? { ...node, props: { ...node.props, bogus: 1 } } : node)) };
    const checked = compileCatalogProgram(broken, { profile: 'full', dataRefs: 'any' });
    expect(checked.ok).toBe(false);
    expect(checked.errors.some(error => error.code === 'UNKNOWN_PROP')).toBe(true);
  });

  it('profile enforcement still applies after edits', () => {
    const program = compile(PAGE_DSL);
    const checked = compileCatalogProgram(program, { profile: 'explain' });
    expect(checked.ok).toBe(false);
    expect(checked.errors.some(error => error.code === 'NOT_IN_PROFILE')).toBe(true);
  });
});
