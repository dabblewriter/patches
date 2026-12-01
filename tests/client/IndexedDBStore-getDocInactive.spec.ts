import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LWWIndexedDBStore } from '../../src/client/LWWIndexedDBStore';
import { OTIndexedDBStore } from '../../src/client/OTIndexedDBStore';
import { createChange } from '../../src/data/change';

/**
 * DABBLE-WRITER-3-1JY, -ZE, -15C (DAB-2190): a request can only be placed while its
 * transaction is active. When the continuation after a request's success doesn't run
 * inside that event's microtask checkpoint (a nested event loop such as Firefox's
 * slow-script prompt, or WebKit committing early), the transaction is no longer active
 * and the NEXT request throws TransactionInactiveError synchronously.
 *
 * This emulates that browser: once any request in a transaction has settled, placing
 * another read on it throws. `getDoc` must therefore place every read before any settles.
 */
let emulate = false;
const settled = new WeakSet<IDBTransaction>();
const methods = ['get', 'getAll'] as const;
const originals = methods.map(name => IDBObjectStore.prototype[name]);

function inactiveError(): DOMException {
  return new DOMException(
    'A request was placed against a transaction which is currently not active, or which is finished.',
    'TransactionInactiveError'
  );
}

beforeEach(() => {
  methods.forEach((name, i) => {
    const original = originals[i] as (...args: unknown[]) => IDBRequest;
    (IDBObjectStore.prototype as any)[name] = function (this: IDBObjectStore, ...args: unknown[]) {
      if (emulate && settled.has(this.transaction)) throw inactiveError();
      const request = original.apply(this, args);
      if (emulate) request.addEventListener('success', () => settled.add(this.transaction));
      return request;
    };
  });
});

afterEach(() => {
  emulate = false;
  methods.forEach((name, i) => ((IDBObjectStore.prototype as any)[name] = originals[i]));
});

let dbSeq = 0;

describe('getDoc when the transaction goes inactive between requests', () => {
  it('LWW getDoc places every read up front', async () => {
    const store = new LWWIndexedDBStore(`getdoc-inactive-lww-${dbSeq++}`);
    await store.saveDoc('doc1', { state: { title: 'a' }, rev: 1 });
    await store.savePendingOps('doc1', [{ op: 'replace', path: '/title', value: 'b', ts: 2 } as any]);

    emulate = true;
    const doc = await store.getDoc('doc1');
    expect(doc?.state).toEqual({ title: 'b' });
    await store.close();
  });

  it('OT getDoc places every read up front and still skips changes baked into the snapshot', async () => {
    const store = new OTIndexedDBStore(`getdoc-inactive-ot-${dbSeq++}`);
    await store.saveDoc('doc1', { state: { list: [] }, rev: 0 });
    const changes = [1, 2, 3].map(rev =>
      createChange(rev - 1, rev, [{ op: 'add', path: '/list/-', value: rev }], { committedAt: rev })
    );
    await store.applyServerChanges('doc1', changes, []);

    emulate = true;
    const doc = await store.getDoc('doc1');
    expect(doc?.state).toEqual({ list: [1, 2, 3] });
    expect(doc?.rev).toBe(3);
    await store.close();
  });
});
