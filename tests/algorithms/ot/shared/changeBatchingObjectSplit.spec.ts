import { Delta } from '@dabble/delta';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  breakChanges,
  breakChangesIntoBatches,
  getJSONByteSize,
  onOversizedOp,
  type OversizedOpReport,
} from '../../../../src/algorithms/ot/shared/changeBatching';
import { applyPatch } from '../../../../src/json-patch/applyPatch';
import { isSoftOp } from '../../../../src/json-patch/utils/softWrites';
import type { Change } from '../../../../src/types';

/**
 * A whole-document `add ""` (duplicating a project, seeding a doc) whose value is mostly
 * structure rather than text used to have no seam: once its text was pulled out as `@txt` ops,
 * the remaining skeleton went out as one op however large it was. Its keys are seams — each
 * nested object can be added at its own path after the parent lands.
 */

const createChange = (ops: any[], rev = 1): Change => ({
  id: `change-${rev}`,
  rev,
  baseRev: 0,
  ops,
  createdAt: 0,
  committedAt: 0,
});

/** A map of many docs, each a small structure: every value is a non-empty object. */
function docsMap(docCount: number): Record<string, any> {
  const docs: Record<string, any> = {};
  for (let i = 0; i < docCount; i++) {
    const id = `doc${i}`;
    docs[id] = { id, type: 'scene', title: `Scene number ${i}`, meta: { status: 'draft', tags: ['a', 'b'] } };
  }
  return docs;
}

/** A project-shaped document: many docs, each a small structure, and no text at all. */
function structureOnlyProject(docCount: number) {
  const docs = docsMap(docCount);
  return {
    id: 'p1',
    type: 'novel',
    children: Object.keys(docs),
    docs: { ...docs, 'a/b~c': { id: 'a/b~c', title: 'escaped key' } },
  };
}

/** Apply pieces in order, the way the server commits them, starting from `initial`. */
function applyPieces(pieces: Change[], initial?: any): any {
  return pieces.reduce((state, piece) => applyPatch(state, piece.ops, { strict: true }), initial);
}

const structuralOps = (pieces: Change[]) => pieces.flatMap(p => p.ops).filter(op => op.op !== '@txt');

describe('splitting a large object value with no text', () => {
  let reports: OversizedOpReport[];
  let unsubscribe: () => void;

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reports = [];
    unsubscribe = onOversizedOp(report => reports.push(report));
  });

  afterEach(() => {
    unsubscribe();
    vi.restoreAllMocks();
  });

  it('splits a root add by its keys so every piece fits, and replays to the same document', () => {
    const project = structureOnlyProject(400);
    const maxBytes = 5_000;
    expect(getJSONByteSize(project)).toBeGreaterThan(maxBytes * 4);

    const pieces = breakChanges([createChange([{ op: 'add', path: '', value: project }])], maxBytes, undefined, {
      maxUnsplittableBytes: maxBytes,
    });

    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(getJSONByteSize(piece)).toBeLessThanOrEqual(maxBytes);
    expect(reports).toEqual([]);
    expect(applyPieces(pieces)).toEqual(project);
    expect(pieces[0].id).toBe('change-1');
    expect(pieces.map(p => p.rev)).toEqual(pieces.map((_, i) => 1 + i));
  });

  it('splits the skeleton left after text is pulled out, keeping each @txt after the object it lands in', () => {
    const project: any = structureOnlyProject(400);
    project.docs.doc7.body = { content: new Delta().insert('Some prose.\n') };
    const maxBytes = 5_000;

    const pieces = breakChanges([createChange([{ op: 'add', path: '', value: project }])], maxBytes, undefined, {
      maxUnsplittableBytes: maxBytes,
    });

    for (const piece of pieces) expect(getJSONByteSize(piece)).toBeLessThanOrEqual(maxBytes);
    const result = applyPieces(pieces);
    // The @txt piece found the stubbed body to write into (it would throw under strict apply if it
    // ran before the doc that holds it existed).
    expect(result.docs.doc7.body.content.ops[0].insert).toMatch(/^Some prose\.\n/);
    delete result.docs.doc7.body;
    delete project.docs.doc7.body;
    expect(JSON.parse(JSON.stringify(result))).toEqual(project);
  });

  it('escapes a key holding text, so its @txt lands under that key and not a path it spells', () => {
    const project: any = structureOnlyProject(400);
    project.docs['a/b~c'].body = { content: new Delta().insert('Escaped prose.\n') };
    const maxBytes = 5_000;

    const pieces = breakChanges([createChange([{ op: 'add', path: '', value: project }])], maxBytes, undefined, {
      maxUnsplittableBytes: maxBytes,
    });

    const txtPaths = pieces.flatMap(p => p.ops.filter(op => op.op === '@txt').map(op => op.path));
    expect(txtPaths).toEqual(['/docs/a~1b~0c/body/content']);
    const result = applyPieces(pieces);
    expect(result.docs['a/b~c'].body.content.ops[0].insert).toMatch(/^Escaped prose\.\n/);
    expect(result.docs.a).toBeUndefined();
  });

  it('splits on the wire re-split too, where the 1MB payload cap applies', () => {
    const project = structureOnlyProject(9_000);
    expect(getJSONByteSize(project)).toBeGreaterThan(1_000_000);

    const batches = breakChangesIntoBatches([createChange([{ op: 'add', path: '', value: project }])], {
      maxPayloadBytes: 1_000_000,
    });

    expect(reports).toEqual([]);
    for (const batch of batches) expect(getJSONByteSize(batch)).toBeLessThanOrEqual(1_000_000);
    expect(applyPieces(batches.flat())).toEqual(project);
  });

  it('still reports an object whose bulk is one leaf value', () => {
    const value = { small: { a: 1 }, blob: 'x'.repeat(4_000) };
    const pieces = breakChanges([createChange([{ op: 'replace', path: '/data', value }])], 1_000);

    expect(reports).toEqual([expect.objectContaining({ reason: 'value-no-text', emitted: true })]);
    expect(applyPieces([{ ...pieces[0], ops: [{ op: 'add', path: '', value: {} }] }, ...pieces])).toEqual({
      data: value,
    });
  });

  it('replaces an existing object instead of merging into it, when every key is a nested object', () => {
    // Every value under /docs is an object, so without placeholders the skeleton would be `add /docs {}`,
    // a soft write: skipped because /docs exists, leaving `stale` behind.
    const docs = docsMap(400);
    const maxBytes = 5_000;

    const pieces = breakChanges([createChange([{ op: 'add', path: '/docs', value: docs }])], maxBytes);

    expect(pieces.length).toBeGreaterThan(1);
    expect(structuralOps(pieces).filter(isSoftOp)).toEqual([]);
    const result = applyPieces(pieces, { docs: { stale: { id: 'stale' } } });
    expect(result.docs.stale).toBeUndefined();
    expect(result).toEqual({ docs });
  });

  it('inserts a new array element instead of writing into the one at that index', () => {
    const value = docsMap(400);
    const maxBytes = 5_000;

    const pieces = breakChanges([createChange([{ op: 'add', path: '/list/1', value }])], maxBytes);

    expect(pieces.length).toBeGreaterThan(1);
    expect(applyPieces(pieces, { list: [{ id: 'first' }, { id: 'last' }] })).toEqual({
      list: [{ id: 'first' }, value, { id: 'last' }],
    });
  });

  it('keeps every key present while only some pieces have landed', () => {
    const project = structureOnlyProject(400);
    const pieces = breakChanges([createChange([{ op: 'add', path: '', value: project }])], 5_000);

    let state: any;
    for (const piece of pieces) {
      state = applyPatch(state, piece.ops, { strict: true });
      expect(Object.keys(state)).toEqual(Object.keys(project));
      expect(state.docs).toBeTypeOf('object');
    }
  });

  it('does not cut an append on its keys: nested paths under `-` would hit whatever is last', () => {
    const value = docsMap(400);
    const op = { op: 'add', path: '/list/-', value };

    const pieces = breakChanges([createChange([op])], 5_000);

    expect(pieces).toHaveLength(1);
    expect(pieces[0].ops).toEqual([op]);
    expect(reports).toEqual([expect.objectContaining({ path: '/list/-', reason: 'value-no-text' })]);
  });

  it('keeps an own `__proto__` key in the skeleton and in the text-stripped value', () => {
    const project: any = JSON.parse(JSON.stringify(structureOnlyProject(400)).replace('{', '{"__proto__":"leaf",'));
    project.docs.doc7.body = { content: new Delta().insert('Some prose.\n') };
    expect(Object.keys(project)).toContain('__proto__');

    const pieces = breakChanges([createChange([{ op: 'add', path: '', value: project }])], 5_000);

    const root = pieces[0].ops[0];
    expect(root.path).toBe('');
    expect(Object.keys(root.value)).toContain('__proto__');
    expect(JSON.stringify(root.value)).toContain('"__proto__":"leaf"');
  });

  it('measures each oversized object once, not again for every level it is cut on', () => {
    const project = structureOnlyProject(400);
    const maxBytes = 5_000;
    const sizes: number[] = [];
    const sizeCalculator = (data: unknown) => {
      const size = getJSONByteSize(data);
      sizes.push(size);
      return size;
    };

    const pieces = breakChanges([createChange([{ op: 'add', path: '', value: project }])], maxBytes, sizeCalculator);

    // One measurement of the whole change, one of the `/docs` op once it is on its own. Each piece
    // is then measured by `verifyPieces`, all of them under budget.
    expect(sizes.filter(size => size > maxBytes)).toHaveLength(2);
    expect(applyPieces(pieces)).toEqual(project);
  });
});
