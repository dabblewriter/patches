import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildVersionState } from '../../src/algorithms/ot/server/buildVersionState';
import { createChange } from '../../src/data/change';
import type { JSONPatchOp } from '../../src/json-patch/types';
import { OTServer } from '../../src/server/OTServer';
import type { Change, VersionMetadata } from '../../src/types';
import { OTFuzzBackend } from '../fuzz/otFuzzBackend';

/**
 * End-to-end versioning against a real store. The backend persists the state the exported
 * `buildVersionState` returns, like a production store does: the `listChanges` calls it makes
 * are exactly the reads that hit the database, and the state it stores is exactly what
 * chaining to the parent produced (rather than a from-scratch replay of the log, which would
 * be the true state no matter what the chain did).
 */
class VersionBuildingBackend extends OTFuzzBackend {
  protected buildState(docId: string, metadata: VersionMetadata, changes: Change[]): Promise<unknown> {
    return buildVersionState(this, docId, metadata, changes);
  }
}

const DOC = 'projects/p1/content';

describe('OTServer versioning', () => {
  let store: VersionBuildingBackend;
  let server: OTServer;

  beforeEach(() => {
    store = new VersionBuildingBackend();
    server = new OTServer(store);
  });

  const commit = (rev: number, ops: JSONPatchOp[]) => server.commitChanges(DOC, [createChange(rev - 1, rev, ops)]);

  const addWord = (rev: number, word: string) => commit(rev, [{ op: 'add', path: `/words/-`, value: word }]);

  /** The rev each `listChanges` call started reading after; `0` is a full-history replay. */
  const readsFrom = () =>
    vi.mocked(store.listChanges).mock.calls.map(([, options]) => options?.startAfter ?? 0) as number[];

  async function seedDoc() {
    await commit(1, [{ op: 'replace', path: '', value: { words: [] } }]);
    await addWord(2, 'one');
    await addWord(3, 'two');
  }

  it('chains a captured version to the latest main version, without replaying from rev 1', async () => {
    await seedDoc();
    const first = await server.captureCurrentVersion(DOC, { name: 'first' });
    await addWord(4, 'three');
    await addWord(5, 'four');

    vi.spyOn(store, 'listChanges');
    const second = await server.captureCurrentVersion(DOC, { name: 'second' });

    const version = (await store.loadVersion(DOC, second!))!;
    expect(version.parentId).toBe(first);
    expect(version.startRev).toBe(4);
    expect(version.endRev).toBe(5);

    // The base state comes from the parent's snapshot, so nothing re-reads the log from rev 1.
    expect(readsFrom()).not.toContain(0);

    // …and the version it built is still the true state at rev 5.
    expect(JSON.parse((await store.loadVersionState(DOC, second!))!)).toEqual({
      words: ['one', 'two', 'three', 'four'],
    });
  });

  it('captures the first version of a document with no parent', async () => {
    await seedDoc();

    const first = await server.captureCurrentVersion(DOC, { name: 'first' });

    const version = (await store.loadVersion(DOC, first!))!;
    expect(version.parentId).toBeUndefined();
    expect(version.startRev).toBe(1);
    expect(version.endRev).toBe(3);
    expect(JSON.parse((await store.loadVersionState(DOC, first!))!)).toEqual({ words: ['one', 'two'] });
  });

  it('captures nothing when no changes have landed since the last version', async () => {
    await seedDoc();
    await server.captureCurrentVersion(DOC);

    expect(await server.captureCurrentVersion(DOC)).toBeNull();
  });

  it('keeps the chain unbroken across successive captures', async () => {
    await seedDoc();
    const first = await server.captureCurrentVersion(DOC);
    await addWord(4, 'three');
    const second = await server.captureCurrentVersion(DOC);
    await addWord(5, 'four');
    const third = await server.captureCurrentVersion(DOC);

    expect((await store.loadVersion(DOC, second!))!.parentId).toBe(first);
    expect((await store.loadVersion(DOC, third!))!.parentId).toBe(second);
  });

  // DAB-1263 — one large change (a Version History restore) is split into several commit
  // requests that share a batchId. Each request used to seal its own version, so the middle
  // ones held a half-applied restore that reads as data loss in Version History.
  describe('a split upload (one batchId across several requests)', () => {
    const SESSION_MS = 30 * 60 * 1000;
    const batched = (baseRev: number, rev: number, ops: JSONPatchOp[]) =>
      ({ ...createChange(baseRev, rev, ops), batchId: 'restore-1' }) as Change;

    async function uploadInThreePieces() {
      await server.commitChanges(DOC, [batched(0, 1, [{ op: 'replace', path: '', value: { words: [] } }])]);
      await server.commitChanges(DOC, [
        batched(1, 2, [{ op: 'add', path: '/words/-', value: 'one' }]),
        batched(1, 3, [{ op: 'add', path: '/words/-', value: 'two' }]),
      ]);
      await server.commitChanges(DOC, [batched(3, 4, [{ op: 'add', path: '/words/-', value: 'three' }])]);
    }

    afterEach(() => vi.useRealTimers());

    it('versions nothing between the pieces while the upload is live', async () => {
      await uploadInThreePieces();

      expect(await store.listVersions(DOC, {})).toEqual([]);
    });

    it('versions the whole upload once, at the next session gap', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await uploadInThreePieces();

      vi.setSystemTime(Date.now() + SESSION_MS + 1000);
      await server.commitChanges(DOC, [createChange(4, 5, [{ op: 'add', path: '/words/-', value: 'four' }])]);

      const versions = await store.listVersions(DOC, {});
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ origin: 'main', startRev: 1, endRev: 4 });
      expect(JSON.parse((await store.loadVersionState(DOC, versions[0].id))!)).toEqual({
        words: ['one', 'two', 'three'],
      });
    });

    it('versions an offline-made split upload once, not between its pieces', async () => {
      // Every piece keeps the original change's createdAt, so a change made offline and uploaded
      // later looks old in every request — and like a session gap before each piece after the first.
      const madeAt = Date.now() - 2 * SESSION_MS;
      const offline = (baseRev: number, rev: number, ops: JSONPatchOp[]) =>
        ({ ...batched(baseRev, rev, ops), createdAt: madeAt }) as Change;
      await server.commitChanges(DOC, [offline(0, 1, [{ op: 'replace', path: '', value: { words: [] } }])]);
      await server.commitChanges(DOC, [
        offline(1, 2, [{ op: 'add', path: '/words/-', value: 'one' }]),
        offline(1, 3, [{ op: 'add', path: '/words/-', value: 'two' }]),
      ]);
      await server.commitChanges(DOC, [offline(3, 4, [{ op: 'add', path: '/words/-', value: 'three' }])]);

      expect(await store.listVersions(DOC, {})).toEqual([]);

      // The first commit after the upload sees the gap and versions the upload whole.
      await server.commitChanges(DOC, [createChange(4, 5, [{ op: 'add', path: '/words/-', value: 'four' }])]);

      const versions = await store.listVersions(DOC, {});
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ startRev: 1, endRev: 4 });
      expect(JSON.parse((await store.loadVersionState(DOC, versions[0].id))!)).toEqual({
        words: ['one', 'two', 'three'],
      });
    });

    it('does not cut the upload at a change-count boundary', async () => {
      server = new OTServer(store, { maxChangesPerVersion: 2 });
      await uploadInThreePieces();

      // Revs 1-4 cross the boundaries at 2 and 4, but every crossing lands inside the upload.
      expect(await store.listVersions(DOC, {})).toEqual([]);
    });
  });
});
