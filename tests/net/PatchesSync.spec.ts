import { signal } from 'easy-signal';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Patches } from '../../src/client/Patches';
import type { AlgorithmName, TrackedDoc } from '../../src/client/PatchesStore';
import { MissingChangesError } from '../../src/algorithms/ot/client/applyCommittedChanges';
import { ApplyChangesError } from '../../src/algorithms/ot/shared/applyChanges';
import { PatchesSync } from '../../src/net/PatchesSync';
import { NetworkError, StatusError } from '../../src/net/error';
import { PatchesWebSocket } from '../../src/net/websocket/PatchesWebSocket';
import { onlineState } from '../../src/net/websocket/onlineState';
import type { Change } from '../../src/types';

// Mock all external dependencies
vi.mock('../../src/client/Patches');
vi.mock('../../src/net/websocket/PatchesWebSocket');
vi.mock('../../src/net/websocket/onlineState');
vi.mock('@dabble/delta', () => ({
  isEqual: vi.fn((a, b) => JSON.stringify(a) === JSON.stringify(b)),
}));
vi.mock('../../src/algorithms/ot/client/applyCommittedChanges', async importActual => {
  const actual = await importActual<typeof import('../../src/algorithms/ot/client/applyCommittedChanges')>();
  return {
    applyCommittedChanges: vi.fn(() => ({
      state: { content: 'updated' },
      rev: 6,
      changes: [],
    })),
    // Re-export the real typed error so `instanceof MissingChangesError` resolves in PatchesSync.
    MissingChangesError: actual.MissingChangesError,
  };
});
vi.mock('../../src/algorithms/ot/shared/changeBatching', () => ({
  breakChangesIntoBatches: vi.fn(changes => [changes]),
}));

describe('PatchesSync', () => {
  let mockPatches: any;
  let mockStore: any;
  let mockAlgorithm: any;
  let mockWebSocket: any;
  let sync: PatchesSync;

  beforeEach(() => {
    // Mock PatchesStore
    mockStore = {
      listDocs: vi.fn().mockResolvedValue([]),
      getPendingChanges: vi.fn().mockResolvedValue([]),
      getCommittedRev: vi.fn().mockResolvedValue(0),
      saveDoc: vi.fn().mockResolvedValue(undefined),
      applyServerChanges: vi.fn().mockResolvedValue(undefined),
      confirmDeleteDoc: vi.fn().mockResolvedValue(undefined),
      getDoc: vi.fn().mockResolvedValue({
        state: { content: 'test' },
        rev: 5,
        changes: [],
      }),
      getLastAttemptedSubmissionRev: vi.fn().mockResolvedValue(undefined),
      setLastAttemptedSubmissionRev: vi.fn().mockResolvedValue(undefined),
    };

    // Mock algorithm
    mockAlgorithm = {
      name: 'ot',
      store: mockStore,
      hasPending: vi.fn().mockResolvedValue(false),
      getPendingToSend: vi.fn().mockResolvedValue(null),
      collectUnsyncedForDiscard: vi.fn().mockResolvedValue([]),
      applyServerChanges: vi.fn().mockResolvedValue([]),
      confirmSent: vi.fn().mockResolvedValue(undefined),
      dropResolvedPending: vi.fn().mockResolvedValue(0),
      reconcilePending: vi.fn().mockResolvedValue(undefined),
      getCommittedRev: vi.fn().mockResolvedValue(0),
      deleteDoc: vi.fn().mockResolvedValue(undefined),
      confirmDeleteDoc: vi.fn().mockResolvedValue(undefined),
      loadDoc: vi.fn().mockResolvedValue(undefined),
      trackDocs: vi.fn().mockResolvedValue(undefined),
      untrackDocs: vi.fn().mockResolvedValue(undefined),
      listDocs: vi.fn().mockResolvedValue([]),
    };

    // Mock Patches
    mockPatches = {
      algorithms: { ot: mockAlgorithm },
      defaultAlgorithm: 'ot',
      trackedDocs: ['doc1', 'doc2'],
      docOptions: { maxPayloadBytes: 1000 },
      getOpenDoc: vi.fn().mockReturnValue(null),
      applySnapshot: vi.fn(),
      getDocAlgorithm: vi.fn().mockReturnValue(mockAlgorithm),
      closeDoc: vi.fn().mockResolvedValue(undefined),
      untrackDocs: vi.fn().mockResolvedValue(undefined),
      onTrackDocs: vi.fn(),
      onUntrackDocs: vi.fn(),
      onDeleteDoc: vi.fn(),
      onChange: vi.fn(),
      onServerCommit: signal<(docId: string, changes: Change[]) => void>(),
    };

    // Mock PatchesWebSocket
    mockWebSocket = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      subscribe: vi.fn().mockResolvedValue(['doc1', 'doc2']),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
      getDoc: vi.fn().mockResolvedValue({
        state: { content: 'server' },
        rev: 10,
      }),
      getChangesSince: vi.fn().mockResolvedValue([]),
      commitChanges: vi.fn().mockResolvedValue({ changes: [] }),
      deleteDoc: vi.fn().mockResolvedValue(undefined),
      rpc: { call: vi.fn(), notify: vi.fn(), on: vi.fn() },
      onStateChange: vi.fn(),
      onChangesCommitted: vi.fn(),
      onDocDeleted: vi.fn(),
      resumedStream: false,
      // This mock emulates the WebSocket transport: sends ride the stream, so
      // `connected` gates them (see PatchesConnection.sendRequiresStream).
      sendRequiresStream: true,
    };

    // Mock constructors - use function expressions for Vitest 4 compatibility
    vi.mocked(Patches).mockImplementation(function () {
      return mockPatches;
    });
    vi.mocked(PatchesWebSocket).mockImplementation(function () {
      return mockWebSocket;
    });

    // Mock onlineState
    Object.defineProperty(vi.mocked(onlineState), 'isOnline', {
      get: vi.fn().mockReturnValue(true),
      configurable: true,
    });
    Object.defineProperty(vi.mocked(onlineState), 'isOffline', {
      get: vi.fn().mockReturnValue(false),
      configurable: true,
    });
    vi.mocked(onlineState).onOnlineChange = vi.fn() as any;

    sync = new PatchesSync(mockPatches, 'ws://localhost:8080');
  });

  afterEach(() => {
    // Cancel any retry timer a test left scheduled so it can't fire into a later test.
    (sync as any)?._clearAllSyncRetries?.();
    (sync as any)?._clearSubscribeRetry?.();
    vi.clearAllMocks();
  });

  function setOffline(offline: boolean) {
    Object.defineProperty(vi.mocked(onlineState), 'isOffline', {
      get: vi.fn().mockReturnValue(offline),
      configurable: true,
    });
    Object.defineProperty(vi.mocked(onlineState), 'isOnline', {
      get: vi.fn().mockReturnValue(!offline),
      configurable: true,
    });
  }

  describe('constructor', () => {
    it('should initialize with patches and websocket', () => {
      expect(sync).toBeInstanceOf(PatchesSync);
      expect(PatchesWebSocket).toHaveBeenCalledWith('ws://localhost:8080', undefined);
    });

    it('should initialize with websocket options', () => {
      const wsOptions = { authToken: 'token123' } as any;
      new PatchesSync(mockPatches, 'ws://localhost:8080', { websocket: wsOptions });

      expect(PatchesWebSocket).toHaveBeenCalledWith('ws://localhost:8080', wsOptions);
    });

    it('should set up event listeners', () => {
      expect(onlineState.onOnlineChange).toHaveBeenCalled();
      expect(mockWebSocket.onStateChange).toHaveBeenCalled();
      expect(mockWebSocket.onChangesCommitted).toHaveBeenCalled();
      expect(mockPatches.onTrackDocs).toHaveBeenCalled();
      expect(mockPatches.onUntrackDocs).toHaveBeenCalled();
      expect(mockPatches.onDeleteDoc).toHaveBeenCalled();
    });

    it('should initialize state with online status', () => {
      expect(sync.state.online).toBe(true);
      expect(sync.state.connected).toBe(false);
      expect(sync.state.syncStatus).toBe('unsynced');
    });

    it('should track existing docs from patches', () => {
      expect(sync['trackedDocs'].has('doc1')).toBe(true);
      expect(sync['trackedDocs'].has('doc2')).toBe(true);
    });

    it('should throw when branchStore is provided without branchApi', () => {
      expect(
        () =>
          new PatchesSync(mockPatches, 'ws://localhost:8080', {
            branchStore: {} as any,
          })
      ).toThrow('branchApi is required when branchStore is provided');
    });
  });

  describe('state management', () => {
    it('should return current state', () => {
      const state = sync.state;
      expect(state).toEqual({
        online: true,
        connected: false,
        syncStatus: 'unsynced',
        syncError: undefined,
      });
    });

    it('should emit state change when state updates', () => {
      const stateHandler = vi.fn();
      sync.subscribe(stateHandler, false);

      sync['updateState']({ connected: true });

      expect(stateHandler).toHaveBeenCalledWith({
        online: true,
        connected: true,
        syncStatus: 'unsynced',
        syncError: undefined,
      });
    });

    it('should not emit if state has not changed', () => {
      const stateHandler = vi.fn();
      sync.subscribe(stateHandler, false);

      sync['updateState']({ online: true }); // Same as current state

      expect(stateHandler).not.toHaveBeenCalled();
    });

    it('should handle online state changes', () => {
      const onlineHandler = vi.mocked(onlineState.onOnlineChange).mock.calls[0][0];
      const stateHandler = vi.fn();
      sync.subscribe(stateHandler, false);

      onlineHandler(false);

      expect(stateHandler).toHaveBeenCalledWith({
        online: false,
        connected: false,
        syncStatus: 'unsynced',
        syncError: undefined,
      });
    });
  });

  describe('connect method', () => {
    it('should connect via websocket', async () => {
      await sync.connect();

      expect(mockWebSocket.connect).toHaveBeenCalled();
    });

    it('forwards a resume cursor and runs resume mode when the transport opened a resumed stream', async () => {
      const syncAllSpy = vi.spyOn(sync as any, 'syncAllKnownDocs').mockResolvedValue(undefined);

      // The transport reports it actually opened a resumed stream (server is replaying).
      mockWebSocket.resumedStream = true;
      await sync.connect('42');
      expect(mockWebSocket.connect).toHaveBeenCalledWith('42');

      sync['_handleConnectionChange']('connected');
      expect(syncAllSpy).toHaveBeenCalledWith({ resume: true });

      // A follow-up connected once the transport no longer marks the stream as resumed
      // (the server's resync re-anchor clears it, as does a plain cold reconnect) runs a
      // full cold sync.
      syncAllSpy.mockClear();
      mockWebSocket.resumedStream = false;
      sync['_handleConnectionChange']('disconnected');
      sync['_handleConnectionChange']('connected');
      expect(syncAllSpy).toHaveBeenCalledWith({ resume: false });
    });

    it('a resumed connected keeps the per-doc retry ladders; a cold one drops them (DAB-941)', async () => {
      vi.spyOn(sync as any, 'syncAllKnownDocs').mockResolvedValue(undefined);
      const clearSpy = vi.spyOn(sync as any, '_clearAllSyncRetries');

      // A resume pass won't re-attempt a clean doc, so a doc mid-ladder must keep its timer.
      mockWebSocket.resumedStream = true;
      await sync.connect('42');
      sync['_handleConnectionChange']('connected');
      expect(clearSpy).not.toHaveBeenCalled();

      // A cold pass re-attempts every doc, so the ladders start over.
      mockWebSocket.resumedStream = false;
      sync['_handleConnectionChange']('disconnected');
      clearSpy.mockClear();
      sync['_handleConnectionChange']('connected');
      expect(clearSpy).toHaveBeenCalledTimes(1);
    });

    it('a cold connect runs the next connected pass in full mode', async () => {
      const syncAllSpy = vi.spyOn(sync as any, 'syncAllKnownDocs').mockResolvedValue(undefined);

      await sync.connect();
      sync['_handleConnectionChange']('connected');

      expect(syncAllSpy).toHaveBeenCalledWith({ resume: false });
    });

    it('a cursor the transport did not resume (offline defer) does not leak resume into a later cold connected', async () => {
      const syncAllSpy = vi.spyOn(sync as any, 'syncAllKnownDocs').mockResolvedValue(undefined);

      // The app passes a cursor, but the transport deferred (e.g. offline) and never
      // opened a resumed stream, so it reports resumedStream=false. The eventual cold
      // reconnect's connected must run a full sync — not a resume pass over a stream the
      // server never replayed.
      mockWebSocket.resumedStream = false;
      await sync.connect('42');
      expect(mockWebSocket.connect).toHaveBeenCalledWith('42');

      sync['_handleConnectionChange']('connected');
      expect(syncAllSpy).toHaveBeenCalledWith({ resume: false });
    });

    it('should handle connection errors', async () => {
      const error = new Error('Connection failed');
      mockWebSocket.connect.mockRejectedValue(error);

      await expect(sync.connect()).rejects.toThrow('Connection failed');

      expect(sync.state.connected).toBe(false);
      expect(sync.state.syncStatus).toBe('error');
    });

    it('should handle non-Error connection failures', async () => {
      mockWebSocket.connect.mockRejectedValue('string error');

      await expect(sync.connect()).rejects.toBe('string error');

      expect(sync.state.syncStatus).toBe('error');
    });
  });

  describe('disconnect method', () => {
    it('should disconnect and reset state', () => {
      sync['updateState']({ connected: true, syncStatus: 'syncing' });

      sync.disconnect();

      expect(mockWebSocket.disconnect).toHaveBeenCalled();
      expect(sync.state.connected).toBe(false);
      expect(sync.state.syncStatus).toBe('unsynced');
    });
  });

  describe('syncAllKnownDocs method', () => {
    beforeEach(() => {
      sync['updateState']({ connected: true });
    });

    it('should sync all active documents', async () => {
      const activeDocs: TrackedDoc[] = [
        { docId: 'doc1', committedRev: 0 },
        { docId: 'doc2', committedRev: 0 },
      ];

      // Sync now calls algorithm.listDocs, not store.listDocs
      mockAlgorithm.listDocs.mockResolvedValue(activeDocs);

      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync['syncAllKnownDocs']();

      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['doc1', 'doc2']);
      expect(syncDocSpy).toHaveBeenCalledWith('doc1');
      expect(syncDocSpy).toHaveBeenCalledWith('doc2');
      expect(sync.state.syncStatus).toBe('synced');
    });

    it('should handle deleted documents', async () => {
      const docs: TrackedDoc[] = [
        { docId: 'doc1', committedRev: 0 },
        { docId: 'doc2', deleted: true, committedRev: 0 },
      ];

      // Sync now calls algorithm.listDocs, not store.listDocs
      mockAlgorithm.listDocs.mockResolvedValue(docs);

      await sync['syncAllKnownDocs']();

      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['doc1']);
      expect(mockWebSocket.deleteDoc).toHaveBeenCalledWith('doc2');
      // Sync now calls algorithm.confirmDeleteDoc, not store.confirmDeleteDoc
      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('doc2');
    });

    it('should not sync if not connected', async () => {
      sync['updateState']({ connected: false });

      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc');

      await sync['syncAllKnownDocs']();

      expect(syncDocSpy).not.toHaveBeenCalled();
    });

    it('resume: skips re-subscribe and per-doc pull for clean docs, never flashing syncing', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'doc2', committedRev: 5 },
      ] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      // This instance subscribed both docs (a prior cold connect); the resume replay
      // and the server-restored subscription set cover them.
      (sync as any)._subscribedIds = new Set(['doc1', 'doc2']);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      sync['updateState']({ syncStatus: 'synced' });
      const seen: string[] = [];
      sync.subscribe(s => seen.push(s.syncStatus), false);

      await sync['syncAllKnownDocs']({ resume: true });

      expect(mockWebSocket.subscribe).not.toHaveBeenCalled();
      expect(syncDocSpy).not.toHaveBeenCalled();
      expect(sync.state.syncStatus).toBe('synced');
      expect(seen).not.toContain('syncing');
    });

    it('resume: downloads a doc this device never loaded, which the replay cannot cover (DAB-2382)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 0 },
        { docId: 'doc2', committedRev: 5 },
        { docId: 'doc3', committedRev: 0 },
      ] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      // doc3 is empty on the server: rev 0, but this session already loaded it.
      sync.docStates.state = {
        doc3: { committedRev: 0, hasPending: false, syncStatus: 'synced', isLoaded: true },
      };
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync['syncAllKnownDocs']({ resume: true });

      expect(syncDocSpy.mock.calls).toEqual([['doc1']]);
    });

    it('resume: a clean doc showing an error keeps it and is re-attempted, not reset to synced (DAB-941)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'doc2', committedRev: 5 },
      ] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      (sync as any)._subscribedIds = new Set(['doc1', 'doc2']);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      const syncError = new Error('pull failed');
      sync.docStates.state = {
        doc1: { committedRev: 5, hasPending: false, syncStatus: 'error', syncError, isLoaded: true },
        doc2: { committedRev: 5, hasPending: false, syncStatus: 'synced', isLoaded: true },
      };

      await sync['syncAllKnownDocs']({ resume: true });
      // The entry keeps the error until the re-attempt paints an outcome (syncDoc is mocked here).
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      expect(sync.docStates.state['doc1'].syncError).toBe(syncError);
      // An exhausted ladder with nothing pending arms no re-probe, so the resume pass is
      // the errored doc's only re-attempt; the clean doc rides the replay.
      expect(syncDocSpy).toHaveBeenCalledWith('doc1');
      expect(syncDocSpy).not.toHaveBeenCalledWith('doc2');

      // A cold pass re-attempts the doc, so the rebuilt entry starts clean.
      await sync['syncAllKnownDocs']({ resume: false });
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(sync.docStates.state['doc1'].syncError).toBeUndefined();
    });

    it('resume: a doc holding BOTH pending and an error keeps the error too', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'doc1', committedRev: 5 }] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(true);
      (sync as any)._subscribedIds = new Set(['doc1']);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      const syncError = new Error('flush rejected');
      sync.docStates.state = {
        doc1: { committedRev: 5, hasPending: true, syncStatus: 'error', syncError, isLoaded: true },
      };

      await sync['syncAllKnownDocs']({ resume: true });

      // Pending or not, the rebuilt entry must not read synced while the doc is not — the
      // flush below is what repaints it (syncDoc is mocked here).
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      expect(sync.docStates.state['doc1'].syncError).toBe(syncError);
      expect(syncDocSpy).toHaveBeenCalledWith('doc1');
    });

    it('resume: drains delete tombstones — a deferred offline delete must not wait for a cold pass (DAB-941)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'dead1', committedRev: 5, deleted: true },
      ] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      (sync as any)._subscribedIds = new Set(['doc1']);
      vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync['syncAllKnownDocs']({ resume: true });

      expect(mockWebSocket.deleteDoc).toHaveBeenCalledWith('dead1');
      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('dead1');
    });

    it('a doc parked for recovery survives disconnect() into the next resume pass (DAB-941)', async () => {
      vi.useFakeTimers();
      try {
        mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'doc1', committedRev: 5 }] as TrackedDoc[]);
        mockAlgorithm.hasPending.mockResolvedValue(false);
        const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        // Park doc1 (live retry ladder), then an intentional disconnect kills its timer.
        // Real transports emit 'disconnected' synchronously from inside disconnect(),
        // and the stream-bound drop branch clears the timer maps — the harvest must
        // already have run by then.
        const stateHandler = mockWebSocket.onStateChange.mock.calls[0][0];
        mockWebSocket.disconnect.mockImplementation(() => stateHandler('disconnected'));
        sync['updateState']({ connected: true });
        expect((sync as any)._scheduleSyncRetry('doc1')).toBe(true);
        sync.disconnect();
        expect((sync as any)._syncRetryTimers.size).toBe(0);

        // The reconnect resumes; the parked doc must ride the carryover into this pass.
        (sync as any)._started = true;
        sync['updateState']({ connected: true });
        (sync as any)._subscribedIds = new Set(['doc1']);
        await sync['syncAllKnownDocs']({ resume: true });
        expect(syncDocSpy).toHaveBeenCalledWith('doc1');

        // Consumed: the next resume leaves the now-healthy doc alone.
        syncDocSpy.mockClear();
        await sync['syncAllKnownDocs']({ resume: true });
        expect(syncDocSpy).not.toHaveBeenCalledWith('doc1');
      } finally {
        vi.useRealTimers();
      }
    });

    it('a retry timer firing mid-offline hands its doc to the next resume pass (DAB-941)', async () => {
      vi.useFakeTimers();
      try {
        mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'doc1', committedRev: 5 }] as TrackedDoc[]);
        mockAlgorithm.hasPending.mockResolvedValue(false);
        const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        // Arm the ladder while connected, then drop offline before it fires: the
        // callback self-bails, leaving no timer and a clean-looking doc.
        sync['updateState']({ connected: true });
        expect((sync as any)._scheduleSyncRetry('doc1')).toBe(true);
        setOffline(true);
        sync['updateState']({ connected: false });
        await vi.runAllTimersAsync();
        expect(syncDocSpy).not.toHaveBeenCalled();
        expect((sync as any)._syncRetryTimers.size).toBe(0);

        // The transport auto-reconnects with its held cursor — disconnect() never ran,
        // so its timer harvest can't be what saves the doc here.
        setOffline(false);
        (sync as any)._started = true;
        sync['updateState']({ connected: true });
        (sync as any)._subscribedIds = new Set(['doc1']);
        await sync['syncAllKnownDocs']({ resume: true });
        expect(syncDocSpy).toHaveBeenCalledWith('doc1');
      } finally {
        vi.useRealTimers();
      }
    });

    it('parking a doc while the send path is down feeds the carryover directly (DAB-941)', () => {
      // A syncDoc failure landing after disconnect()'s harvest (in-flight fetch, timer
      // already fired): both schedulers decline, so the defer itself must hand off.
      sync['updateState']({ connected: false });
      (sync as any)._deferDocToConnectionRecovery('doc1', undefined, null, new NetworkError('net down'));
      expect((sync as any)._recoveryCarryover.has('doc1')).toBe(true);
    });

    it('a tombstone the server answers "already deleted" clears as success', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'dead1', committedRev: 5, deleted: true }] as TrackedDoc[]);
      mockWebSocket.deleteDoc.mockRejectedValue(new StatusError(410, 'Doc deleted'));
      const errorSpy = vi.fn();
      sync.onError(errorSpy);

      await sync['syncAllKnownDocs']({ resume: true });

      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('dead1');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('a failing tombstone delete retries every pass but surfaces once', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'dead1', committedRev: 5, deleted: true }] as TrackedDoc[]);
      mockWebSocket.deleteDoc.mockRejectedValue(new StatusError(500, 'Server error'));
      const errorSpy = vi.fn();
      sync.onError(errorSpy);

      await sync['syncAllKnownDocs']({ resume: true });
      await sync['syncAllKnownDocs']({ resume: true });

      expect(mockWebSocket.deleteDoc).toHaveBeenCalledTimes(2);
      expect(mockAlgorithm.confirmDeleteDoc).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('a terminally rejected tombstone delete is not re-issued within the session', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'dead1', committedRev: 5, deleted: true }] as TrackedDoc[]);
      mockWebSocket.deleteDoc.mockRejectedValue(new StatusError(403, 'Forbidden'));
      const errorSpy = vi.fn();
      sync.onError(errorSpy);

      // e.g. a doc in a workspace the user lost access to, on a flapping stream: the
      // drain runs on every reconnect, but the verdict won't change by retrying.
      await sync['syncAllKnownDocs']({ resume: true });
      await sync['syncAllKnownDocs']({ resume: true });

      expect(mockWebSocket.deleteDoc).toHaveBeenCalledTimes(1);
      expect(mockAlgorithm.confirmDeleteDoc).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // Driven through the real connection-change path, not _clearAllSyncRetries
      // directly: on this spec's stream-bound mock EVERY drop reaches
      // _clearAllSyncRetries, so the latch must survive a drop + resumed reconnect —
      // clearing it there would re-issue the rejected delete on every WS cycle.
      sync['_handleConnectionChange']('disconnected');
      mockWebSocket.resumedStream = true;
      sync['_handleConnectionChange']('connected');
      await vi.waitFor(() => expect(sync.state.syncStatus).toBe('synced'));
      expect(mockWebSocket.deleteDoc).toHaveBeenCalledTimes(1);

      // A true cold connect clears the latch so a server-side policy change can heal
      // it — and lets the still-failing delete surface once more.
      sync['_handleConnectionChange']('disconnected');
      mockWebSocket.resumedStream = false;
      sync['_handleConnectionChange']('connected');
      await vi.waitFor(() => expect(mockWebSocket.deleteDoc).toHaveBeenCalledTimes(2));
      expect(errorSpy).toHaveBeenCalledTimes(2);
    });

    it('a 404 for a tombstone the server has committed keeps the tombstone and retries', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'dead1', committedRev: 5, deleted: true }] as TrackedDoc[]);
      mockWebSocket.deleteDoc.mockRejectedValue(new StatusError(404, 'Not found'));
      const errorSpy = vi.fn();
      sync.onError(errorSpy);

      await sync['syncAllKnownDocs']({ resume: true });
      await sync['syncAllKnownDocs']({ resume: true });

      // A committed doc answering 404 is routing/gateway/deploy noise, not "never
      // existed" — clearing the tombstone would abandon the delete while the doc
      // lives on the server and every other device.
      expect(mockAlgorithm.confirmDeleteDoc).not.toHaveBeenCalled();
      expect(mockWebSocket.deleteDoc).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('delete outcomes rehydrated across a worker boundary (plain Error + numeric code) classify the same', async () => {
      // A 410 arriving as a plain Error carrying `code` — the shape a SharedWorker
      // boundary rehydrates — must still count as already-gone.
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'dead1', committedRev: 5, deleted: true }] as TrackedDoc[]);
      mockWebSocket.deleteDoc.mockRejectedValue(Object.assign(new Error('Doc deleted'), { code: 410 }));
      const errorSpy = vi.fn();
      sync.onError(errorSpy);

      await sync['syncAllKnownDocs']({ resume: true });
      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('dead1');

      // Same for a rehydrated 404 on a doc that never reached the server.
      vi.mocked(mockAlgorithm.confirmDeleteDoc).mockClear();
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'dead2', committedRev: 0, deleted: true }] as TrackedDoc[]);
      mockWebSocket.deleteDoc.mockRejectedValue(Object.assign(new Error('Not found'), { code: 404 }));

      await sync['syncAllKnownDocs']({ resume: true });
      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('dead2');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("a tombstoned doc whose algorithm isn't registered fails alone, not the pass", async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'dead1', committedRev: 5, deleted: true, algorithm: 'lww' as AlgorithmName },
      ] as TrackedDoc[]);
      // Force the registry fallback in _getAlgorithm — the open-doc shortcut would
      // mask the unregistered-algorithm throw.
      mockPatches.getDocAlgorithm.mockReturnValue(undefined);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      const errorSpy = vi.fn();
      sync.onError(errorSpy);

      await sync['syncAllKnownDocs']({ resume: true });

      // Contained per-doc: the pass completes, the healthy doc reads synced, and the
      // bad doc's tombstone survives for a later pass (nothing confirmed it).
      expect(sync.state.syncStatus).toBe('synced');
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(mockAlgorithm.confirmDeleteDoc).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('a tombstone the server answers "not found" clears as success (created + deleted offline)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'dead1', committedRev: 0, deleted: true }] as TrackedDoc[]);
      mockWebSocket.deleteDoc.mockRejectedValue(new StatusError(404, 'Not found'));
      const errorSpy = vi.fn();
      sync.onError(errorSpy);

      await sync['syncAllKnownDocs']({ resume: true });

      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('dead1');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('a failing local tombstone cleanup keeps the tombstone without failing the pass', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'dead1', committedRev: 5, deleted: true },
      ] as TrackedDoc[]);
      const idbAbort = new Error('idb abort');
      mockAlgorithm.confirmDeleteDoc.mockRejectedValue(idbAbort);
      vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      const errorSpy = vi.fn();
      sync.onError(errorSpy);

      await sync['syncAllKnownDocs']({ resume: true });

      expect(sync.state.syncStatus).toBe('synced');
      // The server delete succeeded; the LOCAL confirm is what failed — the tombstone
      // survives and the replay-drop gate must not arm for a doc whose rows survived.
      expect(mockWebSocket.deleteDoc).toHaveBeenCalledWith('dead1');
      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('dead1');
      expect((sync as any)._confirmedDeletedDocs.has('dead1')).toBe(false);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toBe(idbAbort);

      // The kept tombstone is retried on the next pass; the latch keeps it to one emit.
      await sync['syncAllKnownDocs']({ resume: true });
      expect(mockWebSocket.deleteDoc).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('a replayed batch for a drained tombstone is dropped, not resurrected (DAB-941)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'dead1', committedRev: 5, deleted: true }] as TrackedDoc[]);
      (sync as any).trackedDocs = new Set(['dead1']);

      // The resume pass drains the tombstone; the server's replay of the committed gap
      // can still be streaming pre-delete changes for the same doc — including after
      // the pass has ended.
      await sync['syncAllKnownDocs']({ resume: true });
      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('dead1');

      await (sync as any)._receiveCommittedChanges('dead1', [{ id: 'c1', rev: 6, baseRev: 5, ops: [] }]);
      expect(mockAlgorithm.applyServerChanges).not.toHaveBeenCalled();
    });

    it('a replayed batch racing ahead of the pass is applied, not dropped', async () => {
      // On a resumed connect the replay starts before syncAllKnownDocs repopulates
      // trackedDocs — a batch for a doc this instance simply doesn't know yet must
      // still reach the store, or its committedRev freezes with no recovery (a resume
      // pass only flushes docs with pending, an error, or carryover).
      (sync as any).trackedDocs = new Set();

      await (sync as any)._receiveCommittedChanges('doc1', [{ id: 'c1', rev: 6, baseRev: 5, ops: [] }]);

      expect(mockAlgorithm.applyServerChanges).toHaveBeenCalledWith(
        'doc1',
        [expect.objectContaining({ id: 'c1' })],
        null
      );
    });

    it('re-tracking a confirmed-deleted doc lifts the replay drop gate (restore within the session)', async () => {
      (sync as any)._confirmedDeletedDocs.add('docX');
      vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await (sync as any)._receiveCommittedChanges('docX', [{ id: 'c1', rev: 6, baseRev: 5, ops: [] }]);
      expect(mockAlgorithm.applyServerChanges).not.toHaveBeenCalled();

      const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];
      await trackHandler(['docX'], 'ot');

      await (sync as any)._receiveCommittedChanges('docX', [{ id: 'c2', rev: 7, baseRev: 6, ops: [] }]);
      expect(mockAlgorithm.applyServerChanges).toHaveBeenCalledTimes(1);
    });

    it('a pass that dies mid-flight hands the consumed carryover back (DAB-941)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'doc1', committedRev: 5 }] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      (sync as any)._subscribedIds = new Set(['doc1']);
      (sync as any)._recoveryCarryover.add('doc1');
      vi.spyOn(sync as any, 'syncDoc').mockRejectedValue(new Error('boom'));

      await sync['syncAllKnownDocs']({ resume: true });

      expect(sync.state.syncStatus).toBe('error');
      // doc1 was consumed from the carryover, then the pass failed before completing
      // its re-attempt — it must ride into the next pass instead of stranding
      // clean-looking behind the resume cursor.
      expect((sync as any)._recoveryCarryover.has('doc1')).toBe(true);
    });

    it('repeated disconnects union their parked docs into one pass (DAB-941)', async () => {
      vi.useFakeTimers();
      try {
        mockAlgorithm.listDocs.mockResolvedValue([
          { docId: 'doc1', committedRev: 5 },
          { docId: 'doc2', committedRev: 5 },
        ] as TrackedDoc[]);
        mockAlgorithm.hasPending.mockResolvedValue(false);
        const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        sync['updateState']({ connected: true });
        expect((sync as any)._scheduleSyncRetry('doc1')).toBe(true);
        sync.disconnect();
        sync['updateState']({ connected: true });
        expect((sync as any)._scheduleSyncRetry('doc2')).toBe(true);
        sync.disconnect();

        (sync as any)._started = true;
        sync['updateState']({ connected: true });
        (sync as any)._subscribedIds = new Set(['doc1', 'doc2']);
        await sync['syncAllKnownDocs']({ resume: true });
        expect(syncDocSpy).toHaveBeenCalledWith('doc1');
        expect(syncDocSpy).toHaveBeenCalledWith('doc2');
      } finally {
        vi.useRealTimers();
      }
    });

    it('a transport-initiated drop hands docs mid-ladder to the next resume pass (DAB-941)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'doc1', committedRev: 5 }] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      // A pull fails transiently while the stream is up: _canSend() is true, so
      // _parkForRecovery would no-op and the ladder arms a timer instead.
      sync['updateState']({ connected: true });
      expect((sync as any)._scheduleSyncRetry('doc1')).toBe(true);

      // The transport drops the connection on its own — the everyday path every real
      // reconnect takes; disconnect() never runs, so its harvest can't be what saves
      // the doc. The stream-bound drop branch wipes the timer maps, and must hand the
      // parked ids over first.
      sync['_handleConnectionChange']('disconnected');
      expect((sync as any)._syncRetryTimers.size).toBe(0);

      // The transport reconnects with its held cursor — a resume, the default now.
      // The doc looks clean (no pending, stable status), so only the carryover can
      // make the resume pass re-attempt its missed pull.
      mockWebSocket.resumedStream = true;
      sync['_handleConnectionChange']('connected');
      await vi.waitFor(() => expect(syncDocSpy).toHaveBeenCalledWith('doc1'));
    });

    it('a cold pass consumes the carryover so a stale id cannot re-flush later (DAB-941)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'doc1', committedRev: 5 }] as TrackedDoc[]);
      vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      (sync as any)._recoveryCarryover.add('doc1');

      await sync['syncAllKnownDocs']();

      expect((sync as any)._recoveryCarryover.size).toBe(0);
    });

    it('resume: flushes only docs with local pending', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'doc2', committedRev: 5 },
      ] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockImplementation(async (id: string) => id === 'doc1');
      // This instance subscribed both docs on a prior cold connect.
      (sync as any)._subscribedIds = new Set(['doc1', 'doc2']);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync['syncAllKnownDocs']({ resume: true });

      // Only the pending doc is (re)subscribed — clean docs ride the server-restored subs.
      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['doc1']);
      expect(syncDocSpy).toHaveBeenCalledWith('doc1');
      expect(syncDocSpy).not.toHaveBeenCalledWith('doc2');
      expect(sync.state.syncStatus).toBe('synced');
    });

    it('records only the granted subset of a partial subscribe response (DAB-865)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'doc2', committedRev: 5 },
      ] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      // subscribe() resolves with the ids actually registered — doc2 is denied or
      // left unaccounted, silently (the contract never throws for partial grants).
      mockWebSocket.subscribe.mockResolvedValue(['doc1']);
      vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      sync['updateState']({ connected: true });

      await sync['syncAllKnownDocs']();

      expect((sync as any)._subscribedIds.has('doc1')).toBe(true);
      expect((sync as any)._subscribedIds.has('doc2')).toBe(false);

      // The next resume pass re-attempts the ungranted doc instead of skipping it.
      vi.mocked(mockWebSocket.subscribe).mockClear();
      mockWebSocket.subscribe.mockResolvedValue(['doc2']);
      await sync['syncAllKnownDocs']({ resume: true });
      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['doc2']);
    });

    it('resume: subscribes tracked docs this instance never subscribed (DAB-865)', async () => {
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'doc2', committedRev: 5 },
      ] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      // doc1 was subscribed by this instance; doc2 was tracked while the stream was
      // down (offline or DAB-831 degraded mode) and never subscribed by anyone — the
      // server-restored set can't cover it, so the resume pass must.
      (sync as any)._subscribedIds = new Set(['doc1']);

      await sync['syncAllKnownDocs']({ resume: true });

      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['doc2']);
      // Still no per-doc pull: it's a subscription gap, not a content gap — the doc is
      // clean and the replay covers the committed tail.
      expect(syncDocSpy).not.toHaveBeenCalled();
      // The successor case: an instance with no subscribe history re-subscribes all
      // tracked docs in one idempotent POST rather than silently missing pushes.
      (sync as any)._subscribedIds = new Set();
      vi.mocked(mockWebSocket.subscribe).mockClear();
      await sync['syncAllKnownDocs']({ resume: true });
      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['doc1', 'doc2']);
    });

    it('should keep docs tracked concurrently during the rebuild window', async () => {
      let releaseListDocs!: () => void;
      const gate = new Promise<void>(resolve => (releaseListDocs = resolve));
      mockAlgorithm.listDocs.mockImplementation(async () => {
        await gate;
        return [{ docId: 'doc1', committedRev: 5 }];
      });
      vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      const syncAll = sync['syncAllKnownDocs']();
      // Tracked while the store snapshot read is in flight
      const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];
      await trackHandler(['docNew'], 'ot');
      expect(sync['trackedDocs'].has('docNew')).toBe(true);

      releaseListDocs();
      await syncAll;

      // The stale snapshot must not evict the concurrently tracked doc
      expect(sync['trackedDocs'].has('docNew')).toBe(true);
      expect(sync.docStates.state.docNew).toBeDefined();
      expect(sync['trackedDocs'].has('doc1')).toBe(true);
    });

    it('should not resurrect docs untracked during the rebuild window', async () => {
      let releaseListDocs!: () => void;
      const gate = new Promise<void>(resolve => (releaseListDocs = resolve));
      mockAlgorithm.listDocs.mockImplementation(async () => {
        await gate;
        // Stale snapshot: still lists doc2, untracked mid-rebuild below
        return [
          { docId: 'doc1', committedRev: 5 },
          { docId: 'doc2', committedRev: 3 },
        ];
      });
      vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      const syncAll = sync['syncAllKnownDocs']();
      const untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls[0][0];
      await untrackHandler(['doc2']);

      releaseListDocs();
      await syncAll;

      expect(sync['trackedDocs'].has('doc2')).toBe(false);
      expect(sync.docStates.state.doc2).toBeUndefined();
      expect(sync.docStates.state.doc1).toBeDefined();
    });
  });

  describe('syncDoc method', () => {
    beforeEach(() => {
      sync['updateState']({ connected: true });
    });

    it('should sync document with pending changes', async () => {
      const pendingChanges: Change[] = [
        {
          id: 'c1',
          rev: 1,
          baseRev: 0,
          ops: [],
          createdAt: 0,
          committedAt: 0,
        },
      ];

      // Sync now calls algorithm methods
      mockAlgorithm.getPendingToSend.mockResolvedValue(pendingChanges);

      const flushDocSpy = vi.spyOn(sync as any, 'flushDoc').mockResolvedValue(undefined);

      await sync['syncDoc']('doc1');

      expect(flushDocSpy).toHaveBeenCalledWith('doc1', pendingChanges);
    });

    it('should sync document without pending changes', async () => {
      // Sync now calls algorithm methods
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);

      const serverChanges: Change[] = [
        {
          id: 'c2',
          rev: 6,
          baseRev: 5,
          ops: [],
          createdAt: 0,
          committedAt: 0,
        },
      ];

      mockWebSocket.getChangesSince.mockResolvedValue(serverChanges);

      const applySpy = vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);

      await sync['syncDoc']('doc1');

      expect(mockWebSocket.getChangesSince).toHaveBeenCalledWith('doc1', 5);
      expect(applySpy).toHaveBeenCalledWith('doc1', serverChanges);
    });

    it('should get full document snapshot if no committed rev', async () => {
      // Sync now calls algorithm methods
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(0); // No committed rev

      const snapshot = { state: { content: 'new' }, rev: 1, changes: [] };
      mockWebSocket.getDoc.mockResolvedValue(snapshot);

      await sync['syncDoc']('doc1');

      expect(mockWebSocket.getDoc).toHaveBeenCalledWith('doc1');
      // Sync saves the doc via algorithm.store.saveDoc (no open doc, so no importDoc)
      expect(mockAlgorithm.store.saveDoc).toHaveBeenCalledWith('doc1', snapshot);
    });

    it('should update open document syncing state', async () => {
      const mockDoc = {
        updateSyncStatus: vi.fn(),
        import: vi.fn(),
      };

      const snapshot = { state: { content: 'new' }, rev: 1 };
      mockWebSocket.getDoc.mockResolvedValue(snapshot);

      mockPatches.getOpenDoc.mockReturnValue(mockDoc);
      // Sync now calls algorithm methods
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(0);

      await sync['syncDoc']('doc1');

      expect(mockDoc.updateSyncStatus).toHaveBeenCalledWith('syncing');
      expect(mockDoc.updateSyncStatus).toHaveBeenCalledWith('synced');
    });

    it('should route fresh-doc snapshot through patches.applySnapshot and reach the doc', async () => {
      const mockDoc = {
        updateSyncStatus: vi.fn(),
        import: vi.fn(),
      };

      const snapshot = { state: { content: 'new' }, rev: 1 };
      mockWebSocket.getDoc.mockResolvedValue(snapshot);

      mockPatches.getOpenDoc.mockReturnValue(mockDoc);
      // Wire applySnapshot to forward to the open doc, so the test verifies the full
      // delivery route (DAB-503), not just that PatchesSync called the right method.
      mockPatches.applySnapshot.mockImplementation((_docId: string, s: any) => mockDoc.import(s));
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(0);
      // After saveDoc, sync re-reads via loadDoc so import() sees any pending the store
      // preserved across saveDoc (DAB-507 fix). Mock loadDoc to return the snapshot with
      // a representative pending change to assert that path through.
      const storeSnapshot = { ...snapshot, changes: [{ id: 'p1', rev: 2, baseRev: 1, ops: [], created: 0 } as any] };
      mockAlgorithm.loadDoc.mockResolvedValue(storeSnapshot);

      await sync['syncDoc']('doc1');

      expect(mockAlgorithm.loadDoc).toHaveBeenCalledWith('doc1');
      expect(mockPatches.applySnapshot).toHaveBeenCalledWith('doc1', storeSnapshot);
      expect(mockDoc.import).toHaveBeenCalledWith(storeSnapshot);
    });

    it('should not sync if not connected', async () => {
      sync['updateState']({ connected: false });

      await sync['syncDoc']('doc1');

      // Sync now calls algorithm methods
      expect(mockAlgorithm.getPendingToSend).not.toHaveBeenCalled();
    });

    it('should not sync if offline even when connection state is stale-connected', async () => {
      // Worker: state.connected can stay stale-true; onlineState.isOffline gates it.
      setOffline(true);

      await sync['syncDoc']('doc1');

      expect(mockAlgorithm.getPendingToSend).not.toHaveBeenCalled();
    });
  });

  describe('committed-changes gap recovery (SSE-2)', () => {
    it('falls back to syncDoc when applying a non-contiguous server change throws MissingChangesError', async () => {
      const gapErr = new MissingChangesError(6, 9, 5);
      vi.spyOn(sync as any, '_applyServerChangesToDoc').mockRejectedValue(gapErr);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      const onError = vi.fn();
      sync.onError(onError);

      await sync['_receiveCommittedChanges']('doc1', [
        { id: 'c', rev: 9, baseRev: 8, ops: [], createdAt: 1, committedAt: 1 },
      ]);

      // Gap recovered by pulling the authoritative tail — not silently dropped.
      expect(syncDocSpy).toHaveBeenCalledWith('doc1');
      expect(onError).not.toHaveBeenCalled();
    });

    it('emits onError without syncDoc for a non-gap apply error', async () => {
      const otherErr = new Error('some other failure');
      vi.spyOn(sync as any, '_applyServerChangesToDoc').mockRejectedValue(otherErr);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      const onError = vi.fn();
      sync.onError(onError);

      await sync['_receiveCommittedChanges']('doc1', [
        { id: 'c', rev: 6, baseRev: 5, ops: [], createdAt: 1, committedAt: 1 },
      ]);

      expect(syncDocSpy).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(otherErr, { docId: 'doc1' });
    });

    it('emits onServerCommit when a broadcast delivers server changes', async () => {
      const emitted: Array<[string, Change[]]> = [];
      mockPatches.onServerCommit((docId: string, changes: Change[]) => emitted.push([docId, changes]));
      const changes: Change[] = [{ id: 'c', rev: 6, baseRev: 5, ops: [], createdAt: 1, committedAt: 1 }];

      await sync['_receiveCommittedChanges']('doc1', changes);

      expect(emitted).toEqual([['doc1', changes]]);
    });
  });

  describe('apply-failure recovery (P-1)', () => {
    it('falls back to syncDoc when a committed change fails to apply (ApplyChangesError)', async () => {
      // A change that fails to apply must trigger recovery — silently skipping it would
      // diverge this client from every other client that applied it, with zero signal.
      const applyErr = new ApplyChangesError('c-bad', 6, 0, new Error('[op:add] invalid path'));
      vi.spyOn(sync as any, '_applyServerChangesToDoc').mockRejectedValue(applyErr);
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      const onError = vi.fn();
      sync.onError(onError);

      await expect(
        sync['_receiveCommittedChanges']('doc1', [
          { id: 'c-bad', rev: 6, baseRev: 5, ops: [], createdAt: 1, committedAt: 1 },
        ])
      ).resolves.toBeUndefined(); // recovered, not an unhandled rejection

      expect(syncDocSpy).toHaveBeenCalledWith('doc1');
    });

    it('syncDoc recovers from an ApplyChangesError during catch-up by reloading the authoritative snapshot', async () => {
      sync['updateState']({ connected: true });
      const applyErr = new ApplyChangesError('c-bad', 6, 0, new Error('bad op'));
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      mockWebSocket.getChangesSince.mockResolvedValue([
        { id: 'c-bad', rev: 6, baseRev: 5, ops: [], createdAt: 1, committedAt: 1 },
      ]);
      mockAlgorithm.applyServerChanges.mockRejectedValue(applyErr);
      const snapshot = { state: { content: 'authoritative' }, rev: 6 };
      mockWebSocket.getDoc.mockResolvedValue(snapshot);
      const onError = vi.fn();
      sync.onError(onError);
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await sync['syncDoc']('doc1');

      // Surfaced for telemetry even though recovery succeeded — a failed apply is a
      // corruption signal, unlike a benign rev gap.
      expect(onError).toHaveBeenCalledWith(applyErr, { docId: 'doc1' });
      // Recovered by pulling the full authoritative snapshot (incremental catch-up
      // would refetch the same changes and fail the same way).
      expect(mockWebSocket.getDoc).toHaveBeenCalledWith('doc1');
      expect(mockAlgorithm.store.saveDoc).toHaveBeenCalledWith('doc1', snapshot);
      expect(sync.docStates.state['doc1']?.syncStatus).toBe('synced');
      consoleSpy.mockRestore();
    });

    it('falls through to normal error handling when the snapshot reload also fails', async () => {
      sync['updateState']({ connected: true });
      const applyErr = new ApplyChangesError('c-bad', 6, 0, new Error('bad op'));
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      mockWebSocket.getChangesSince.mockResolvedValue([
        { id: 'c-bad', rev: 6, baseRev: 5, ops: [], createdAt: 1, committedAt: 1 },
      ]);
      mockAlgorithm.applyServerChanges.mockRejectedValue(applyErr);
      mockWebSocket.getDoc.mockRejectedValue(new Error('network down'));
      const onError = vi.fn();
      sync.onError(onError);
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await sync['syncDoc']('doc1');

      // Original apply failure still surfaced; the doc lands in error state (with a
      // scheduled transient retry) instead of crashing or silently dropping the batch.
      expect(onError).toHaveBeenCalledWith(applyErr, { docId: 'doc1' });
      expect(sync.docStates.state['doc1']?.syncStatus).toBe('error');
      consoleSpy.mockRestore();
    });
  });

  describe('recovery pending reconciliation (double-commit guard)', () => {
    beforeEach(() => {
      sync['updateState']({ connected: true });
    });

    it('reconciles just-committed pending against the tail before adopting the reloaded snapshot', async () => {
      // The dangerous shape: the commit SUCCEEDS on the wire (server tip now includes the
      // batch), but the echo fails to apply locally before anything persists — pending
      // still holds the batch. The reloaded snapshot's state already contains those edits,
      // so preserving pending verbatim would re-apply them (doubled content) and re-send
      // them past the server's idempotency window (permanent duplication).
      const pending: Change[] = [
        { id: 'b1', rev: 6, baseRev: 5, ops: [{ op: 'add', path: '/a', value: 1 }], createdAt: 1, committedAt: 0 },
      ];
      mockAlgorithm.getPendingToSend.mockResolvedValueOnce(pending);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      const committedEcho = [{ ...pending[0], committedAt: 100 }];
      mockWebSocket.commitChanges.mockResolvedValue({ changes: committedEcho });
      mockAlgorithm.applyServerChanges.mockRejectedValue(new ApplyChangesError('b1', 6, 0, new Error('bad op')));
      mockWebSocket.getDoc.mockResolvedValue({ state: { a: 1 }, rev: 6 });
      mockWebSocket.getChangesSince.mockResolvedValue(committedEcho);
      // Pending exists going into recovery; reconciliation clears it (all committed).
      mockAlgorithm.hasPending.mockResolvedValueOnce(true).mockResolvedValue(false);
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await sync['syncDoc']('doc1');

      // The committed tail is fetched from the pre-reload rev and pending reconciled
      // against it — dropping the already-committed batch by id.
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledWith('doc1', 5);
      expect(mockAlgorithm.reconcilePending).toHaveBeenCalledWith('doc1', committedEcho);
      // Reconciliation must complete before the snapshot is adopted, so doc.import can
      // never re-apply the committed batch on top of a state that already contains it.
      expect(mockAlgorithm.reconcilePending.mock.invocationCallOrder[0]).toBeLessThan(
        mockStore.saveDoc.mock.invocationCallOrder[0]
      );
      // Cleared pending is reflected in the doc's sync state, not left latched true.
      expect(sync.docStates.state['doc1']?.hasPending).toBe(false);
      expect(sync.docStates.state['doc1']?.syncStatus).toBe('synced');
      consoleSpy.mockRestore();
    });

    it('excludes tail changes past the snapshot rev — the catch-up path rebases against those', async () => {
      const pending: Change[] = [
        { id: 'b1', rev: 6, baseRev: 5, ops: [{ op: 'add', path: '/a', value: 1 }], createdAt: 1, committedAt: 0 },
      ];
      mockAlgorithm.getPendingToSend.mockResolvedValueOnce(pending);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      const committedEcho = { ...pending[0], committedAt: 100 };
      mockWebSocket.commitChanges.mockResolvedValue({ changes: [committedEcho] });
      mockAlgorithm.applyServerChanges.mockRejectedValue(new ApplyChangesError('b1', 6, 0, new Error('bad op')));
      mockWebSocket.getDoc.mockResolvedValue({ state: { a: 1 }, rev: 6 });
      // A foreign change landed between getDoc and getChangesSince — not in the snapshot.
      const later = { id: 'f1', rev: 7, baseRev: 6, ops: [], createdAt: 2, committedAt: 101 };
      mockWebSocket.getChangesSince.mockResolvedValue([committedEcho, later]);
      mockAlgorithm.hasPending.mockResolvedValueOnce(true).mockResolvedValue(false);
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await sync['syncDoc']('doc1');

      expect(mockAlgorithm.reconcilePending).toHaveBeenCalledWith('doc1', [committedEcho]);
      consoleSpy.mockRestore();
    });

    it('skips the tail fetch when recovery has nothing pending to reconcile', async () => {
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      mockWebSocket.getChangesSince.mockResolvedValue([
        { id: 'c-bad', rev: 6, baseRev: 5, ops: [], createdAt: 1, committedAt: 1 },
      ]);
      mockAlgorithm.applyServerChanges.mockRejectedValue(new ApplyChangesError('c-bad', 6, 0, new Error('bad op')));
      mockWebSocket.getDoc.mockResolvedValue({ state: { content: 'authoritative' }, rev: 6 });
      mockAlgorithm.hasPending.mockResolvedValue(false);
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await sync['syncDoc']('doc1');

      // Called once for the catch-up attempt; recovery doesn't refetch a tail it won't use.
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(1);
      expect(mockAlgorithm.reconcilePending).not.toHaveBeenCalled();
      expect(sync.docStates.state['doc1']?.syncStatus).toBe('synced');
      consoleSpy.mockRestore();
    });
  });

  describe('transient sync-error auto-retry', () => {
    // First backoff is SYNC_RETRY_BASE_MS (1000ms) in PatchesSync.
    const FIRST_RETRY_MS = 1000;

    beforeEach(() => {
      vi.useFakeTimers();
      sync['updateState']({ connected: true });
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries a doc that failed transiently and recovers without a refresh', async () => {
      mockWebSocket.getChangesSince.mockRejectedValueOnce(new Error('network blip')).mockResolvedValue([]);

      await sync['syncDoc']('doc1');
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);

      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(2);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(sync.docStates.state['doc1'].syncError).toBeUndefined();
    });

    it('does not retry a terminal (403) sync error — it stays latched for the app to handle', async () => {
      const errors: Error[] = [];
      sync.onError((err: Error) => {
        errors.push(err);
      });
      mockWebSocket.getChangesSince.mockRejectedValue(new StatusError(403, 'Forbidden'));

      await sync['syncDoc']('doc1');
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(1);
      // A definitive error has nothing to recover it, so it surfaces immediately.
      expect(errors).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(1);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
    });

    it('stays quiet on a transient failure while a retry is still pending', async () => {
      const errors: Error[] = [];
      sync.onError((err: Error) => {
        errors.push(err);
      });
      mockWebSocket.getChangesSince.mockRejectedValueOnce(new Error('network blip')).mockResolvedValue([]);

      await sync['syncDoc']('doc1');
      // The doc reflects the error in its own sync state, but we don't surface it via
      // onError/logs while a retry that's expected to recover it is pending.
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      expect(errors).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);

      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(errors).toHaveLength(0);
    });

    it('gives up after the attempt cap and surfaces the error exactly once', async () => {
      const errors: Error[] = [];
      sync.onError((err: Error) => {
        errors.push(err);
      });
      mockWebSocket.getChangesSince.mockRejectedValue(new Error('persistent blip'));

      await sync['syncDoc']('doc1');
      // Drain the full backoff schedule (1 + 2 + 4 + 8 + 16 + 30×5 ≈ 181s).
      await vi.advanceTimersByTimeAsync(200_000);

      // 1 initial attempt + SYNC_RETRY_MAX_ATTEMPTS (10) retries, then it stops.
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(11);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      // Quiet across every retry; a single emit when we exhaust retries and give up.
      expect(errors).toHaveLength(1);

      // Nothing left armed — advancing further does nothing.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(11);
    });

    it('cancels a pending retry when the doc is untracked', async () => {
      mockWebSocket.getChangesSince.mockRejectedValue(new Error('blip'));

      await sync['syncDoc']('doc1');
      expect((sync as any)._syncRetryTimers.size).toBe(1);

      await sync['_handleDocsUntracked'](['doc1']);
      expect((sync as any)._syncRetryTimers.size).toBe(0);
      expect((sync as any)._syncRetryAttempts.size).toBe(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(1);
    });

    it('cancels pending retries on disconnect', async () => {
      mockWebSocket.getChangesSince.mockRejectedValue(new Error('blip'));

      await sync['syncDoc']('doc1');
      expect((sync as any)._syncRetryTimers.size).toBe(1);

      sync.disconnect();
      expect((sync as any)._syncRetryTimers.size).toBe(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(1);
    });

    it('backs off across repeated failures, then recovers', async () => {
      mockWebSocket.getChangesSince
        .mockRejectedValueOnce(new Error('blip 1'))
        .mockRejectedValueOnce(new Error('blip 2'))
        .mockResolvedValue([]);

      await sync['syncDoc']('doc1');
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(1);

      // 1st retry at 1s fails again
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(2);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');

      // 2nd retry waits 2s (backoff) then succeeds
      await vi.advanceTimersByTimeAsync(2000);
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(3);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
    });
  });

  describe('error-latch background re-probe', () => {
    const REPROBE_EXHAUSTED_MS = 5 * 60_000;
    const REPROBE_TERMINAL_MS = 10 * 60_000;
    const pendingChanges: Change[] = [{ id: 'p1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 }];
    let pendingRef: { current: Change[] | null };

    beforeEach(() => {
      vi.useFakeTimers();
      sync['updateState']({ connected: true });
      pendingRef = { current: pendingChanges };
      mockAlgorithm.getPendingToSend.mockImplementation(async () => pendingRef.current);
      // A successful commit confirms the sent changes, leaving nothing pending
      mockAlgorithm.confirmSent.mockImplementation(async () => {
        pendingRef.current = null;
      });
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('schedules a 5-minute re-probe after retry exhaustion and recovers when the server does', async () => {
      mockWebSocket.commitChanges.mockRejectedValue(new Error('commit outage'));

      await sync['syncDoc']('doc1');
      // Drain the full backoff ladder (≈181s): initial attempt + 10 retries, then exhaustion.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(11);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      // The outage ends after the ladder gave up — only the re-probe can notice.
      mockWebSocket.commitChanges.mockResolvedValue({ changes: pendingChanges });
      await vi.advanceTimersByTimeAsync(REPROBE_EXHAUSTED_MS);

      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(12);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect((sync as any)._syncReprobeTimers.size).toBe(0);
    });

    it('schedules a 10-minute re-probe after a terminal 403 latch', async () => {
      mockWebSocket.commitChanges.mockRejectedValue(new StatusError(403, 'Forbidden'));

      await sync['syncDoc']('doc1');
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(1);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      // Terminal codes get no fast ladder, only the slow probe
      expect((sync as any)._syncRetryTimers.size).toBe(0);
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      // Lazier than the exhaustion probe — nothing at 5 minutes
      await vi.advanceTimersByTimeAsync(REPROBE_EXHAUSTED_MS);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(1);

      // A server-side policy fix makes the pending change valid; the probe picks it up
      mockWebSocket.commitChanges.mockResolvedValue({ changes: pendingChanges });
      await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS - REPROBE_EXHAUSTED_MS);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(2);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
    });

    it('re-latches and schedules another probe while the terminal error persists', async () => {
      mockWebSocket.commitChanges.mockRejectedValue(new StatusError(403, 'Forbidden'));

      await sync['syncDoc']('doc1');
      await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(2);
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(3);
    });

    it('surfaces a persistent terminal error once, not on every background probe', async () => {
      mockWebSocket.commitChanges.mockRejectedValue(new StatusError(403, 'Forbidden'));
      const onError = vi.fn();
      sync.onError(onError);

      await sync['syncDoc']('doc1');
      expect(onError).toHaveBeenCalledTimes(1);

      // Two more background probes fail identically — no repeat log/emit spam.
      await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS);
      await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(3);
      expect(onError).toHaveBeenCalledTimes(1);

      // A reconnect is a fresh session: a still-failing doc may surface once more.
      sync.disconnect();
      sync['updateState']({ connected: true });
      await sync['syncDoc']('doc1');
      expect(onError).toHaveBeenCalledTimes(2);
    });

    it('clears the re-probe timer when the doc is untracked', async () => {
      mockWebSocket.commitChanges.mockRejectedValue(new StatusError(403, 'Forbidden'));

      await sync['syncDoc']('doc1');
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      await sync['_handleDocsUntracked'](['doc1']);
      expect((sync as any)._syncReprobeTimers.size).toBe(0);

      await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(1);
    });

    it('clears re-probe timers on disconnect and does not re-arm without a sync', async () => {
      mockWebSocket.commitChanges.mockRejectedValue(new StatusError(403, 'Forbidden'));

      await sync['syncDoc']('doc1');
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      sync.disconnect();
      expect((sync as any)._syncReprobeTimers.size).toBe(0);

      await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(1);
    });

    it('clears a pending re-probe when a sync succeeds first', async () => {
      mockWebSocket.commitChanges.mockRejectedValueOnce(new StatusError(403, 'Forbidden'));

      await sync['syncDoc']('doc1');
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      // e.g. a local edit re-triggers syncDoc before the probe fires
      mockWebSocket.commitChanges.mockResolvedValue({ changes: pendingChanges });
      await sync['syncDoc']('doc1');
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect((sync as any)._syncReprobeTimers.size).toBe(0);

      await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(2);
    });

    it('does not schedule a re-probe when the doc has no pending changes', async () => {
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockWebSocket.getChangesSince.mockRejectedValue(new StatusError(403, 'Forbidden'));

      await sync['syncDoc']('doc1');

      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      expect((sync as any)._syncReprobeTimers.size).toBe(0);
    });

    // DAB-1074. The pending-changes gate above reads as "only a doc with local work is worth
    // re-probing", but it silently abandoned the opposite case: a doc that has never hydrated has
    // no state AT ALL. `_handleDocsTracked` gives it one attempt, the ladder spends its retries,
    // and then nothing in this instance touches it again. `projects/<id>/roles` is exactly such a
    // doc — the client only reads it — and losing it let a collaborator run a whole session with
    // no roles data (DAB-1024).
    describe('a doc that never hydrated (committedRev 0, nothing pending)', () => {
      beforeEach(() => {
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        mockAlgorithm.getCommittedRev.mockResolvedValue(0);
      });

      it('is re-probed after a terminal latch, unlike a hydrated doc with nothing pending', async () => {
        mockWebSocket.getDoc.mockRejectedValue(new StatusError(403, 'Forbidden'));

        await sync['syncDoc']('doc1');

        expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
        expect((sync as any)._syncReprobeTimers.size).toBe(1);
      });

      it('is re-probed after the fast ladder is exhausted', async () => {
        mockWebSocket.getDoc.mockRejectedValue(new StatusError(500, 'Server Error'));

        await sync['syncDoc']('doc1');
        await vi.advanceTimersByTimeAsync(200_000); // initial attempt + 10 retries

        expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
        expect((sync as any)._syncReprobeTimers.size).toBe(1);
      });

      it('hydrates when the probe finds the server healthy — the recovery that was missing', async () => {
        mockWebSocket.getDoc.mockRejectedValue(new StatusError(403, 'Forbidden'));

        await sync['syncDoc']('doc1');
        expect((sync as any)._syncReprobeTimers.size).toBe(1);

        // Access is granted (or the outage ends) after the doc was already latched. Nothing else
        // would notice: no local edit is coming for a doc the client only reads.
        mockWebSocket.getDoc.mockResolvedValue({ state: { users: {} }, rev: 3 });
        mockAlgorithm.getCommittedRev.mockResolvedValue(3);
        await vi.advanceTimersByTimeAsync(REPROBE_TERMINAL_MS);

        expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
        expect((sync as any)._syncReprobeTimers.size).toBe(0);
      });
    });
  });

  describe('network-class failures defer to connection recovery (no per-doc error latch)', () => {
    // The class behind Sentry's `sync_doc_error_latched: … (unknown)` issues: a
    // status-less "Failed to fetch" (server unreachable for this client, network blip,
    // CORS-opaque failure) flowed into the per-doc error path, the ladder exhausted
    // while `connected` still read true (SSE alive, or a half-open stream), and N docs
    // latched 'error' — the amber-indicator + latch-telemetry state — for what is ONE
    // connection-level problem.
    const REPROBE_EXHAUSTED_MS = 5 * 60_000;
    let observedStatuses: string[];
    let errors: Error[];

    beforeEach(() => {
      vi.useFakeTimers();
      sync['updateState']({ connected: true });
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      // Record every docStates emission for doc1 — consumers broadcast every
      // transition, so not even an intermediate 'error' may appear.
      observedStatuses = [];
      sync.docStates.subscribe(state => {
        const status = state['doc1']?.syncStatus;
        if (status) observedStatuses.push(status);
      }, false);
      errors = [];
      sync.onError((err: Error) => {
        errors.push(err);
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('recovers a network-failed pull through the retry ladder without ever reporting error', async () => {
      mockWebSocket.getChangesSince
        .mockRejectedValueOnce(new NetworkError('GET /docs/doc1/_changes failed without a response'))
        .mockResolvedValue([]);

      await sync['syncDoc']('doc1');
      // Parked at the stable disconnect posture, not 'error'; the ladder is armed.
      expect(sync.docStates.state['doc1'].syncStatus).not.toBe('error');
      expect(sync.docStates.state['doc1'].syncError).toBeUndefined();
      expect((sync as any)._syncRetryTimers.size).toBe(1);

      await vi.advanceTimersByTimeAsync(1000);

      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(2);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(observedStatuses).not.toContain('error');
      expect(errors).toHaveLength(0);
    });

    it('classifies a raw request timeout (TimeoutError) the same way', async () => {
      mockWebSocket.getChangesSince
        .mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
        .mockResolvedValue([]);

      await sync['syncDoc']('doc1');
      expect(sync.docStates.state['doc1'].syncStatus).not.toBe('error');

      await vi.advanceTimersByTimeAsync(1000);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(observedStatuses).not.toContain('error');
      expect(errors).toHaveLength(0);
    });

    it('parks a brand-new doc at unsynced when its hydration dies at the network level', async () => {
      mockAlgorithm.getCommittedRev.mockResolvedValue(0);
      mockWebSocket.getDoc.mockRejectedValue(new NetworkError('GET /docs/doc1 failed without a response'));

      await sync['syncDoc']('doc1');

      expect(sync.docStates.state['doc1'].syncStatus).toBe('unsynced');
      expect(observedStatuses).not.toContain('error');
    });

    it('exhausted retries park the doc and arm the re-probe even with nothing pending', async () => {
      sync['_initDocSyncState']('doc1', { committedRev: 5, syncStatus: 'synced' });
      mockWebSocket.getChangesSince.mockRejectedValue(new NetworkError('fetch failed'));

      await sync['syncDoc']('doc1');
      // Drain the full backoff ladder (≈181s): initial attempt + 10 retries, then exhaustion.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(11);

      // Waiting-for-connection posture, quiet, with the background probe armed — the
      // connection can still read up (SSE alive, fetches failing), so without the
      // probe nothing would ever re-attempt this pending-less doc.
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(sync.docStates.state['doc1'].syncError).toBeUndefined();
      expect(observedStatuses).not.toContain('error');
      expect(errors).toHaveLength(0);
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      // The network heals after the ladder gave up — the probe recovers the doc.
      mockWebSocket.getChangesSince.mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(REPROBE_EXHAUSTED_MS);
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(12);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect((sync as any)._syncReprobeTimers.size).toBe(0);
    });

    it('keeps a doc with unsent work at synced+hasPending across a network-failed flush', async () => {
      const pendingChanges: Change[] = [{ id: 'p1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 }];
      const pendingRef: { current: Change[] | null } = { current: pendingChanges };
      mockAlgorithm.getPendingToSend.mockImplementation(async () => pendingRef.current);
      mockAlgorithm.hasPending.mockImplementation(async () => pendingRef.current !== null);
      mockAlgorithm.confirmSent.mockImplementation(async () => {
        pendingRef.current = null;
      });
      sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: true, syncStatus: 'synced' });
      mockWebSocket.commitChanges.mockRejectedValue(new NetworkError('POST /docs/doc1/_changes failed'));

      await sync['syncDoc']('doc1');
      await vi.advanceTimersByTimeAsync(200_000);
      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(11);

      // The unsent work stays visible via hasPending; the posture never reads 'error'.
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(sync.docStates.state['doc1'].hasPending).toBe(true);
      expect(observedStatuses).not.toContain('error');
      expect(errors).toHaveLength(0);
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      // Heal: the probe flushes the pending change through.
      mockWebSocket.commitChanges.mockResolvedValue({ changes: pendingChanges });
      await vi.advanceTimersByTimeAsync(REPROBE_EXHAUSTED_MS);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(sync.docStates.state['doc1'].hasPending).toBe(false);
    });

    it('a reconnect re-syncs a parked doc through syncAllKnownDocs', async () => {
      sync['_initDocSyncState']('doc1', { committedRev: 5, syncStatus: 'synced' });
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'doc1', committedRev: 5 }]);
      mockWebSocket.getChangesSince.mockRejectedValue(new NetworkError('fetch failed'));

      await sync['syncDoc']('doc1');
      await vi.advanceTimersByTimeAsync(200_000);
      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(11);

      // The transport notices the dead connection (e.g. SSE liveness watchdog) and
      // cycles: disconnect clears the probe, reconnect re-syncs everything.
      sync['_handleConnectionChange']('disconnected');
      expect((sync as any)._syncReprobeTimers.size).toBe(0);

      mockWebSocket.getChangesSince.mockResolvedValue([]);
      sync['_handleConnectionChange']('connected');
      await vi.advanceTimersByTimeAsync(0);

      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(observedStatuses).not.toContain('error');
      expect(errors).toHaveLength(0);
    });

    it('still latches and surfaces a coded 403 — interruption handling must not widen', async () => {
      mockWebSocket.getChangesSince.mockRejectedValue(new StatusError(403, 'Forbidden'));

      await sync['syncDoc']('doc1');

      expect(sync.docStates.state['doc1'].syncStatus).toBe('error');
      expect(errors).toHaveLength(1);
    });
  });

  describe('aborted requests (DOMException AbortError, code 20)', () => {
    // The class behind Sentry's `sync_doc_error_latched: … (20)` issues: fetches abort
    // when the page/worker is torn down mid-sync (app quit, navigation, update reload)
    // and IndexedDB transactions abort under storage pressure. Neither says anything
    // about the doc or the server, so the doc must never latch per-doc 'error' (the
    // amber-indicator + latch-telemetry state) — pending data is safe locally and the
    // retry ladder / reprobe / reconnect machinery finishes the job.
    const FIRST_RETRY_MS = 1000;
    const REPROBE_EXHAUSTED_MS = 5 * 60_000;
    const pendingChanges: Change[] = [{ id: 'p1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 }];

    const fetchAbort = () => new DOMException('The user aborted a request.', 'AbortError');
    const idbAbort = () => new DOMException('The transaction was aborted.', 'AbortError');

    beforeEach(() => {
      vi.useFakeTimers();
      sync['updateState']({ connected: true });
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not latch an aborted pull as a doc error and recovers via the retry ladder', async () => {
      const errors: Error[] = [];
      sync.onError((err: Error) => errors.push(err));
      mockWebSocket.getChangesSince.mockRejectedValueOnce(fetchAbort()).mockResolvedValue([]);

      await sync['syncDoc']('doc1');

      expect(sync.docStates.state['doc1'].syncStatus).not.toBe('error');
      expect(sync.docStates.state['doc1'].syncError).toBeUndefined();
      expect(errors).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);

      expect(mockWebSocket.getChangesSince).toHaveBeenCalledTimes(2);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(errors).toHaveLength(0);
    });

    it('never paints a transient per-doc error into the docStates stream on an aborted flush', async () => {
      // The consuming hub broadcasts EVERY docStates transition to its tabs, where a
      // momentary 'error' fires latch telemetry and the amber indicator — so not even
      // an intermediate transition may show 'error'.
      const seenStatuses: string[] = [];
      sync.docStates.subscribe(states => {
        const status = states['doc1']?.syncStatus;
        if (status) seenStatuses.push(status);
      });
      const pendingRef = { current: pendingChanges as Change[] | null };
      mockAlgorithm.getPendingToSend.mockImplementation(async () => pendingRef.current);
      mockAlgorithm.confirmSent.mockImplementation(async () => {
        pendingRef.current = null;
      });
      mockWebSocket.commitChanges.mockRejectedValueOnce(fetchAbort()).mockResolvedValue({ changes: pendingChanges });

      await sync['syncDoc']('doc1');

      // Pending survived the abort untouched — nothing was confirmed away.
      expect(mockAlgorithm.confirmSent).not.toHaveBeenCalled();
      expect(seenStatuses).not.toContain('error');
      // Stable status while interrupted: local data exists, so 'synced' (same rule as
      // the disconnect reset), with the retry ladder armed to finish the flush.
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');

      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);

      expect(mockAlgorithm.confirmSent).toHaveBeenCalledTimes(1);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect(seenStatuses).not.toContain('error');
    });

    it('treats an aborted IndexedDB read like an aborted request (storage abort, same DOMException)', async () => {
      const errors: Error[] = [];
      sync.onError((err: Error) => errors.push(err));
      mockAlgorithm.getPendingToSend.mockRejectedValueOnce(idbAbort()).mockResolvedValue(null);

      await sync['syncDoc']('doc1');

      expect(sync.docStates.state['doc1'].syncStatus).not.toBe('error');
      expect(errors).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
    });

    it('leaves a brand-new empty doc as unsynced when its first pull aborts', async () => {
      mockAlgorithm.getCommittedRev.mockResolvedValue(0);
      mockWebSocket.getDoc.mockRejectedValue(fetchAbort());

      await sync['syncDoc']('doc1');

      expect(sync.docStates.state['doc1'].syncStatus).toBe('unsynced');
      expect(sync.docStates.state['doc1'].syncError).toBeUndefined();
    });

    it('stays quiet with nothing armed when the abort coincides with teardown/disconnect', async () => {
      const errors: Error[] = [];
      sync.onError((err: Error) => errors.push(err));
      mockWebSocket.getChangesSince.mockImplementation(async () => {
        // The same teardown that aborted the fetch also dropped the connection.
        sync['updateState']({ connected: false });
        throw fetchAbort();
      });

      await sync['syncDoc']('doc1');

      expect(sync.docStates.state['doc1'].syncStatus).not.toBe('error');
      expect(errors).toHaveLength(0);
      expect((sync as any)._syncRetryTimers.size).toBe(0);
      expect((sync as any)._syncReprobeTimers.size).toBe(0);
    });

    it('bounds retries on persistent aborts, surfaces once, keeps reprobing — never latches', async () => {
      const errors: Error[] = [];
      sync.onError((err: Error) => errors.push(err));
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const pendingRef = { current: pendingChanges as Change[] | null };
      mockAlgorithm.getPendingToSend.mockImplementation(async () => pendingRef.current);
      mockAlgorithm.confirmSent.mockImplementation(async () => {
        pendingRef.current = null;
      });
      mockWebSocket.commitChanges.mockRejectedValue(fetchAbort());

      await sync['syncDoc']('doc1');
      // Drain the full backoff ladder (≈181s): initial attempt + 10 retries, then exhaustion.
      await vi.advanceTimersByTimeAsync(200_000);

      expect(mockWebSocket.commitChanges).toHaveBeenCalledTimes(11);
      // A persistent abort while connected+online is a real environment problem
      // (storage pressure, wedged network stack): telemetry hears about it once…
      expect(errors).toHaveLength(1);
      expect(errors[0].name).toBe('AbortError');
      // …but the doc still never latches, and the slow reprobe keeps working the pending.
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect((sync as any)._syncReprobeTimers.size).toBe(1);

      mockWebSocket.commitChanges.mockResolvedValue({ changes: pendingChanges });
      await vi.advanceTimersByTimeAsync(REPROBE_EXHAUSTED_MS);

      expect(mockAlgorithm.confirmSent).toHaveBeenCalledTimes(1);
      expect(sync.docStates.state['doc1'].syncStatus).toBe('synced');
      expect((sync as any)._syncReprobeTimers.size).toBe(0);
      expect(errors).toHaveLength(1);
      consoleSpy.mockRestore();
    });
  });

  describe('docStates untrack race (no resurrection)', () => {
    it('does not resurrect a docStates entry when an in-flight sync fails after untrack', async () => {
      sync['updateState']({ connected: true });
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      let rejectPull!: (err: Error) => void;
      mockWebSocket.getChangesSince.mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectPull = reject;
          })
      );

      const inFlight = sync['syncDoc']('doc1');
      await vi.waitFor(() => expect(mockWebSocket.getChangesSince).toHaveBeenCalled());
      expect(sync.docStates.state['doc1'].syncStatus).toBe('syncing');

      await sync['_handleDocsUntracked'](['doc1']);
      expect(sync.docStates.state['doc1']).toBeUndefined();

      rejectPull(new StatusError(403, 'Forbidden'));
      await inFlight;

      // The late failure must not re-create the entry — it would be unreachable
      // by any cleanup until the next reconnect.
      expect(sync.docStates.state['doc1']).toBeUndefined();
    });
  });

  describe('applyMergeChanges', () => {
    const mergeChanges: Change[] = [
      { id: 'm1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 1000 },
      { id: 'm2', rev: 7, baseRev: 6, ops: [], createdAt: 0, committedAt: 1001 },
    ];

    it('should be a no-op for an empty merge', async () => {
      const applySpy = vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);
      const syncSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync.applyMergeChanges('doc1', []);

      expect(applySpy).not.toHaveBeenCalled();
      expect(syncSpy).not.toHaveBeenCalled();
      expect(mockAlgorithm.getCommittedRev).not.toHaveBeenCalled();
    });

    it('should be a no-op when the merge is already applied (committedRev >= lastRev)', async () => {
      mockAlgorithm.getCommittedRev.mockResolvedValue(7);
      const applySpy = vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);
      const syncSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync.applyMergeChanges('doc1', mergeChanges);

      expect(applySpy).not.toHaveBeenCalled();
      expect(syncSpy).not.toHaveBeenCalled();
    });

    it('should apply contiguous merge changes (committedRev === firstRev - 1)', async () => {
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      const applySpy = vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);
      const syncSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync.applyMergeChanges('doc1', mergeChanges);

      expect(applySpy).toHaveBeenCalledTimes(1);
      expect(applySpy).toHaveBeenCalledWith('doc1', mergeChanges);
      expect(syncSpy).not.toHaveBeenCalled();
    });

    it('should fall back to syncDoc when there is a gap (committedRev < firstRev - 1)', async () => {
      mockAlgorithm.getCommittedRev.mockResolvedValue(3);
      const applySpy = vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);
      const syncSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync.applyMergeChanges('doc1', mergeChanges);

      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).toHaveBeenCalledWith('doc1');
      expect(applySpy).not.toHaveBeenCalled();
    });

    it('should fall back to syncDoc on a partial overlap (firstRev <= committedRev < lastRev)', async () => {
      // committedRev sits inside the merge block (e.g. only the first merge rev landed).
      // The old subclass impl did nothing here, stranding the doc behind the tail.
      mockAlgorithm.getCommittedRev.mockResolvedValue(6);
      const applySpy = vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);
      const syncSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await sync.applyMergeChanges('doc1', mergeChanges);

      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).toHaveBeenCalledWith('doc1');
      expect(applySpy).not.toHaveBeenCalled();
    });
  });

  describe('flushDoc method', () => {
    beforeEach(() => {
      sync['updateState']({ connected: true });
      sync['trackedDocs'].add('doc1');
    });

    it('should throw if document not tracked', async () => {
      await expect(sync['flushDoc']('untracked-doc')).rejects.toThrow('Document untracked-doc is not tracked');
    });

    it('should throw if not connected', async () => {
      sync['updateState']({ connected: false });

      await expect(sync['flushDoc']('doc1')).rejects.toThrow('Cannot send changes');
    });

    it('should throw if offline even when connection state is stale-connected', async () => {
      setOffline(true);

      await expect(sync['flushDoc']('doc1')).rejects.toThrow('Cannot send changes');
      expect(mockWebSocket.commitChanges).not.toHaveBeenCalled();
    });

    it('should return early if no pending changes', async () => {
      // Sync now calls algorithm.getPendingToSend
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);

      await sync['flushDoc']('doc1');

      expect(mockWebSocket.commitChanges).not.toHaveBeenCalled();
    });

    it('should flush pending changes in batches', async () => {
      const pendingChanges: Change[] = [
        {
          id: 'c1',
          rev: 1,
          baseRev: 0,
          ops: [],
          createdAt: 0,
          committedAt: 0,
        },
        {
          id: 'c2',
          rev: 2,
          baseRev: 1,
          ops: [],
          createdAt: 1000,
          committedAt: 1000,
        },
      ];

      // Sync now calls algorithm.getPendingToSend
      mockAlgorithm.getPendingToSend
        .mockResolvedValueOnce(pendingChanges) // Initial call
        .mockResolvedValueOnce(null); // After flush

      const committed = pendingChanges.map(c => ({ ...c, rev: c.rev + 10 }));
      mockWebSocket.commitChanges.mockResolvedValue({ changes: committed });

      const applySpy = vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);

      await sync['flushDoc']('doc1');

      expect(mockWebSocket.commitChanges).toHaveBeenCalledWith('doc1', pendingChanges);
      expect(applySpy).toHaveBeenCalledWith('doc1', committed);
    });

    it('drops sent changes the server rebased away and re-syncs the open doc', async () => {
      const sent: Change[] = [
        { id: 'root', rev: 1, baseRev: 0, ops: [{ op: 'replace', path: '', value: {} }], createdAt: 0, committedAt: 0 },
      ];
      mockAlgorithm.getPendingToSend.mockResolvedValueOnce(sent).mockResolvedValueOnce(null);

      // Server returned only an unrelated catchup change — `sent` was rebased away (absent).
      const committed: Change[] = [{ id: 'srv', rev: 11, baseRev: 10, ops: [], createdAt: 0, committedAt: 0 }];
      mockWebSocket.commitChanges.mockResolvedValue({ changes: committed });
      vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);

      // One pending dropped + an open doc → re-import from store to stay consistent.
      mockAlgorithm.dropResolvedPending.mockResolvedValue(1);
      mockPatches.getOpenDoc.mockReturnValue({} as any);
      const reimported = { state: {}, rev: 11, changes: [] };
      mockAlgorithm.loadDoc.mockResolvedValue(reimported);

      await sync['flushDoc']('doc1');

      expect(mockAlgorithm.dropResolvedPending).toHaveBeenCalledWith('doc1', sent, committed);
      expect(mockPatches.applySnapshot).toHaveBeenCalledWith('doc1', reimported);
    });

    it('does not re-sync when nothing was rebased away', async () => {
      const sent: Change[] = [{ id: 'c1', rev: 1, baseRev: 0, ops: [], createdAt: 0, committedAt: 0 }];
      mockAlgorithm.getPendingToSend.mockResolvedValueOnce(sent).mockResolvedValueOnce(null);
      mockWebSocket.commitChanges.mockResolvedValue({ changes: sent.map(c => ({ ...c, rev: c.rev + 10 })) });
      vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);
      mockAlgorithm.dropResolvedPending.mockResolvedValue(0);
      mockPatches.getOpenDoc.mockReturnValue({} as any);

      await sync['flushDoc']('doc1');

      expect(mockPatches.applySnapshot).not.toHaveBeenCalled();
    });

    it('creates a docStates entry when flushDoc is reached before _initDocSyncState ran', async () => {
      // beforeEach only does trackedDocs.add('doc1') — no docStates entry — mirroring a
      // subclass calling the protected flushDoc directly without going through syncDoc first.
      expect(sync.docStates.state['doc1']).toBeUndefined();
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);

      await sync['flushDoc']('doc1');

      expect(sync.docStates.state['doc1']).toBeDefined();
    });
  });

  describe('_applyServerChangesToDoc method', () => {
    it('should apply server changes to document', async () => {
      const serverChanges: Change[] = [
        {
          id: 'c1',
          rev: 6,
          baseRev: 5,
          ops: [],
          createdAt: 0,
          committedAt: 0,
        },
      ];

      await sync['_applyServerChangesToDoc']('doc1', serverChanges);

      // Sync now calls algorithm.applyServerChanges, not store.applyServerChanges
      // Third arg is the open doc (or null if not open)
      expect(mockAlgorithm.applyServerChanges).toHaveBeenCalledWith('doc1', serverChanges, null);
    });

    it('should handle empty changes array', async () => {
      // Empty changes should still call applyServerChanges (algorithm handles the empty case)
      await sync['_applyServerChangesToDoc']('doc1', []);

      expect(mockAlgorithm.applyServerChanges).toHaveBeenCalledWith('doc1', [], null);
    });

    it('creates a docStates entry for a tracked doc reached before _initDocSyncState ran', async () => {
      // doc1 is tracked (constructor seeds trackedDocs from patches.trackedDocs) but has no
      // docStates entry yet — the shape reached via applyMergeChanges or a raw
      // onChangesCommitted push before syncDoc/flushDoc ever initialized it.
      expect(sync.docStates.state['doc1']).toBeUndefined();

      const serverChanges: Change[] = [{ id: 'c1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 }];
      await sync['_applyServerChangesToDoc']('doc1', serverChanges);

      expect(sync.docStates.state['doc1']?.committedRev).toBe(6);
    });

    it('emits onServerCommit(docId, serverChanges) once server changes are durably applied', async () => {
      const emitted: Array<[string, Change[]]> = [];
      mockPatches.onServerCommit((docId: string, changes: Change[]) => emitted.push([docId, changes]));
      const serverChanges: Change[] = [{ id: 'c1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 }];

      await sync['_applyServerChangesToDoc']('doc1', serverChanges);

      expect(emitted).toEqual([['doc1', serverChanges]]);
    });

    it('does not emit onServerCommit for an empty batch', async () => {
      const emitted: Array<[string, Change[]]> = [];
      mockPatches.onServerCommit((docId: string, changes: Change[]) => emitted.push([docId, changes]));

      await sync['_applyServerChangesToDoc']('doc1', []);

      expect(emitted).toEqual([]);
    });

    it('does not re-emit onServerCommit for a re-delivered (already-durable) rev', async () => {
      // DAB-773 echoes every flushed commit back to its sender, and catchup can overlap a
      // broadcast, so the same rev is delivered more than once. Only newly-durable revs fire.
      sync['_initDocSyncState']('doc1', { committedRev: 6 });
      const emitted: Array<[string, Change[]]> = [];
      mockPatches.onServerCommit((docId: string, changes: Change[]) => emitted.push([docId, changes]));

      await sync['_applyServerChangesToDoc']('doc1', [
        { id: 'c1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 },
      ]);

      expect(emitted).toEqual([]);
    });

    it('emits onServerCommit only for the newly-durable revs in a mixed batch', async () => {
      sync['_initDocSyncState']('doc1', { committedRev: 6 });
      const emitted: Array<[string, Change[]]> = [];
      mockPatches.onServerCommit((docId: string, changes: Change[]) => emitted.push([docId, changes]));
      const stale: Change = { id: 'c1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 };
      const fresh: Change = { id: 'c2', rev: 7, baseRev: 6, ops: [], createdAt: 0, committedAt: 0 };

      await sync['_applyServerChangesToDoc']('doc1', [stale, fresh]);

      expect(emitted).toEqual([['doc1', [fresh]]]);
    });
  });

  describe('connection state handling', () => {
    it('should handle connection state changes', () => {
      const connectionHandler = vi.mocked(mockWebSocket.onStateChange).mock.calls[0][0];

      const stateHandler = vi.fn();
      sync.subscribe(stateHandler, false);

      connectionHandler('connected');

      expect(sync.state.connected).toBe(true);
      expect(stateHandler).toHaveBeenCalled();
    });

    it('should sync all docs when connected', () => {
      const connectionHandler = vi.mocked(mockWebSocket.onStateChange).mock.calls[0][0];
      const syncAllSpy = vi.spyOn(sync as any, 'syncAllKnownDocs').mockResolvedValue(undefined);

      connectionHandler('connected');

      expect(syncAllSpy).toHaveBeenCalled();
    });

    it('should preserve syncing state when connecting', () => {
      sync['updateState']({ syncStatus: 'syncing' });

      const connectionHandler = vi.mocked(mockWebSocket.onStateChange).mock.calls[0][0];

      connectionHandler('connecting');

      expect(sync.state.syncStatus).toBe('syncing'); // Preserved
    });

    it('should reset syncing state when disconnected', () => {
      sync['updateState']({ connected: true, syncStatus: 'syncing' });

      const connectionHandler = vi.mocked(mockWebSocket.onStateChange).mock.calls[0][0];

      connectionHandler('disconnected');

      expect(sync.state.connected).toBe(false);
      expect(sync.state.syncStatus).toBe('unsynced'); // Reset
    });
  });

  describe('document tracking handlers', () => {
    beforeEach(() => {
      sync['updateState']({ connected: true });
    });

    it('should handle new tracked documents', async () => {
      const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

      await trackHandler(['doc3', 'doc4'], 'ot');

      expect(sync['trackedDocs'].has('doc3')).toBe(true);
      expect(sync['trackedDocs'].has('doc4')).toBe(true);
      expect(sync['docAlgorithms'].get('doc3')).toBe('ot');
      expect(sync['docAlgorithms'].get('doc4')).toBe('ot');
      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['doc3', 'doc4']);
      expect(syncDocSpy).toHaveBeenCalledWith('doc3');
      expect(syncDocSpy).toHaveBeenCalledWith('doc4');
    });

    it('should handle already tracked documents', async () => {
      const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];

      await trackHandler(['doc1'], 'ot'); // Already tracked

      expect(mockWebSocket.subscribe).not.toHaveBeenCalled();
    });

    it('should still run the initial syncDoc when subscribe fails for newly tracked docs', async () => {
      const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      const errors: Error[] = [];
      sync.onError(err => errors.push(err));
      mockWebSocket.subscribe.mockRejectedValue(new Error('transient subscribe failure'));

      await trackHandler(['doc3', 'doc4'], 'ot');

      // A failed subscribe surfaces but must not skip the initial sync — offline pending
      // changes would otherwise never be sent (nothing retries a skipped syncDoc).
      expect(errors).toHaveLength(1);
      expect(syncDocSpy).toHaveBeenCalledWith('doc3');
      expect(syncDocSpy).toHaveBeenCalledWith('doc4');
    });

    it('does not reject, and still subscribes and syncs, when a store read for a newly tracked doc times out', async () => {
      // `onTrackDocs` is an easy-signal: `emit` re-raises a rejected subscriber as an unhandled
      // rejection, and nothing awaits it. A hung IndexedDB `[docs]` read here used to escape as
      // an unhandled StorageTimeoutError with no caller in the stack, after the doc had already
      // been marked tracked, so it was never subscribed or synced for the rest of the session.
      const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      const errors: { error: Error; context?: { docId?: string } }[] = [];
      sync.onError((error, context) => errors.push({ error, context }));
      const timeout = Object.assign(new Error('IndexedDB transaction [docs] did not settle within 4248ms'), {
        name: 'StorageTimeoutError',
      });
      mockAlgorithm.getCommittedRev.mockImplementation(async (docId: string) => {
        if (docId === 'doc3') throw timeout;
        return 4;
      });

      await expect(trackHandler(['doc3', 'doc4'], 'ot')).resolves.toBeUndefined();

      expect(errors).toEqual([{ error: timeout, context: { docId: 'doc3' } }]);
      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['doc3', 'doc4']);
      expect(syncDocSpy).toHaveBeenCalledWith('doc3');
      expect(syncDocSpy).toHaveBeenCalledWith('doc4');
      // The doc whose read succeeded still gets its state from the store.
      expect(sync.docStates.state.doc4?.committedRev).toBe(4);
    });

    it('should handle untracked documents', async () => {
      const untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls[0][0];

      await untrackHandler(['doc1', 'doc2']);

      expect(sync['trackedDocs'].has('doc1')).toBe(false);
      expect(sync['trackedDocs'].has('doc2')).toBe(false);
      expect(mockWebSocket.unsubscribe).toHaveBeenCalledWith(['doc1', 'doc2']);
    });

    it('should handle non-existent untracked documents', async () => {
      const untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls[0][0];

      await untrackHandler(['nonexistent']);

      expect(mockWebSocket.unsubscribe).not.toHaveBeenCalled();
    });
  });

  describe('re-subscribe retry for docs a subscribe threw on (DAB-1539 / DAB-1540)', () => {
    // SUBSCRIBE_RETRY_DELAYS_MS in PatchesSync; jitter only ever shortens a delay, so
    // advancing by the nominal value always reaches the timer.
    const RUNGS = [30_000, 60_000, 120_000, 300_000];
    const incomplete = () => new Error('Subscribe left 2 of 2 requested documents unaccounted for after 4 attempts');

    beforeEach(() => {
      vi.useFakeTimers();
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'doc2', committedRev: 5 },
      ] as TrackedDoc[]);
      mockAlgorithm.hasPending.mockResolvedValue(false);
      vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);
      sync['updateState']({ connected: true });
    });

    afterEach(() => {
      (sync as any)._clearSubscribeRetry();
      vi.useRealTimers();
    });

    it('re-asks for the docs after the first rung when the resync-pass subscribe throws', async () => {
      // The server answered "nothing registered" four times (a misrouted request, an
      // unanswered forward to the stream's owner). The stream is fine; nothing but this
      // timer would re-subscribe before the next reconnect, up to an hour away.
      mockWebSocket.subscribe.mockRejectedValueOnce(incomplete()).mockResolvedValue(['doc1', 'doc2']);
      const errors: Error[] = [];
      sync.onError(err => errors.push(err));

      await sync['syncAllKnownDocs']();
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(1);
      expect((sync as any)._subscribedIds.size).toBe(0);
      expect(errors).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(RUNGS[0]);

      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(2);
      expect(mockWebSocket.subscribe).toHaveBeenLastCalledWith(['doc1', 'doc2']);
      expect((sync as any)._subscribedIds.has('doc1')).toBe(true);
      expect((sync as any)._subscribedIds.has('doc2')).toBe(true);
      // A clean round ends the ladder — nothing more fires.
      await vi.advanceTimersByTimeAsync(RUNGS[3]);
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(2);
    });

    it('re-asks for newly tracked docs whose subscribe threw, and merges into one round', async () => {
      const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];
      mockWebSocket.subscribe.mockRejectedValue(incomplete());

      await trackHandler(['doc3'], 'ot');
      await trackHandler(['doc4'], 'ot');
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(2);

      mockWebSocket.subscribe.mockResolvedValue(['doc3', 'doc4']);
      await vi.advanceTimersByTimeAsync(RUNGS[0]);

      // One timer, one POST for both — not one per failed call.
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(3);
      expect(mockWebSocket.subscribe).toHaveBeenLastCalledWith(['doc3', 'doc4']);
    });

    it('climbs the ladder while the retry keeps failing, without re-emitting onError', async () => {
      mockWebSocket.subscribe.mockRejectedValue(incomplete());
      const errors: Error[] = [];
      sync.onError(err => errors.push(err));

      await sync['syncAllKnownDocs']();
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(RUNGS[0]);
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(2);
      // Second rung is 60 s: nothing at +30 s, the retry at +60 s.
      await vi.advanceTimersByTimeAsync(RUNGS[0]);
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(RUNGS[1] - RUNGS[0]);
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(RUNGS[2]);
      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(4);
      // Only the original failure reached the consumer; the ladder is console-only.
      expect(errors).toHaveLength(1);
    });

    it('drops docs untracked before the round and skips docs subscribed meanwhile', async () => {
      const untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls[0][0];
      mockWebSocket.subscribe.mockRejectedValueOnce(incomplete()).mockResolvedValue(['doc1']);

      await sync['syncAllKnownDocs']();
      await untrackHandler(['doc2']);
      await vi.advanceTimersByTimeAsync(RUNGS[0]);

      expect(mockWebSocket.subscribe).toHaveBeenLastCalledWith(['doc1']);
    });

    it('does not fire once the round has nothing left to ask for', async () => {
      const untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls[0][0];
      mockWebSocket.subscribe.mockRejectedValueOnce(incomplete()).mockResolvedValue([]);

      await sync['syncAllKnownDocs']();
      await untrackHandler(['doc1', 'doc2']);
      vi.mocked(mockWebSocket.subscribe).mockClear();
      await vi.advanceTimersByTimeAsync(RUNGS[0]);

      expect(mockWebSocket.subscribe).not.toHaveBeenCalled();
    });

    it('is retired by any connection transition — the reconnect pass owns the gap', async () => {
      mockWebSocket.subscribe.mockRejectedValueOnce(incomplete()).mockResolvedValue(['doc1', 'doc2']);
      await sync['syncAllKnownDocs']();
      expect((sync as any)._subscribeRetryTimer).not.toBeNull();

      const connectionHandler = vi.mocked(mockWebSocket.onStateChange).mock.calls[0][0];
      connectionHandler('disconnected');
      expect((sync as any)._subscribeRetryTimer).toBeNull();
      expect((sync as any)._pendingResubscribeIds.size).toBe(0);

      vi.mocked(mockWebSocket.subscribe).mockClear();
      await vi.advanceTimersByTimeAsync(RUNGS[3]);
      expect(mockWebSocket.subscribe).not.toHaveBeenCalled();
    });

    it('is retired by disconnect()', async () => {
      mockWebSocket.subscribe.mockRejectedValueOnce(incomplete()).mockResolvedValue(['doc1', 'doc2']);
      await sync['syncAllKnownDocs']();
      expect((sync as any)._subscribeRetryTimer).not.toBeNull();

      sync.disconnect();

      expect((sync as any)._subscribeRetryTimer).toBeNull();
      vi.mocked(mockWebSocket.subscribe).mockClear();
      await vi.advanceTimersByTimeAsync(RUNGS[3]);
      expect(mockWebSocket.subscribe).not.toHaveBeenCalled();
    });

    it('does not arm while the stream is down — a failed subscribe there is the reconnect pass to fix', async () => {
      sync['updateState']({ connected: false });
      (sync as any)._scheduleSubscribeRetry(['doc1']);

      expect((sync as any)._subscribeRetryTimer).toBeNull();
      expect((sync as any)._pendingResubscribeIds.size).toBe(0);
    });
  });

  describe('document deletion handling', () => {
    beforeEach(() => {
      sync['updateState']({ connected: true });
    });

    it('should delete document on server when connected', async () => {
      const deleteHandler = vi.mocked(mockPatches.onDeleteDoc).mock.calls[0][0];

      await deleteHandler('doc1');

      expect(mockWebSocket.deleteDoc).toHaveBeenCalledWith('doc1');
      // Sync now calls algorithm.confirmDeleteDoc, not store.confirmDeleteDoc
      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('doc1');
    });

    it('should defer deletion when offline', async () => {
      sync['updateState']({ connected: false });

      const deleteHandler = vi.mocked(mockPatches.onDeleteDoc).mock.calls[0][0];
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await deleteHandler('doc1');

      expect(consoleSpy).toHaveBeenCalledWith('Offline: Server delete for doc doc1 deferred.');
      expect(mockWebSocket.deleteDoc).not.toHaveBeenCalled();

      consoleSpy.mockRestore();
    });
  });

  describe('committed changes handling', () => {
    it('should receive and apply committed changes', async () => {
      const changesHandler = vi.mocked(mockWebSocket.onChangesCommitted).mock.calls[0][0];
      const applySpy = vi.spyOn(sync as any, '_applyServerChangesToDoc').mockResolvedValue(undefined);

      const serverChanges: Change[] = [
        {
          id: 'c1',
          rev: 6,
          baseRev: 5,
          ops: [],
          createdAt: 0,
          committedAt: 0,
        },
      ];

      await changesHandler('doc1', serverChanges);

      expect(applySpy).toHaveBeenCalledWith('doc1', serverChanges);
    });
  });

  describe('subscribeFilter', () => {
    // Simulates a hierarchical doc database: subscribing to a root doc (e.g. 'users/:uid')
    // covers all subdocs (e.g. 'users/:uid/preferences', 'users/:uid/stats/2026-02').
    // The filter maps any doc ID to its root subscription endpoint.
    const hierarchicalFilter = (docIds: string[]) => {
      const roots = new Set<string>();
      for (const id of docIds) {
        // Extract root: first two path segments (e.g. 'users/:uid')
        const parts = id.split('/');
        roots.add(parts.slice(0, 2).join('/'));
      }
      return [...roots];
    };

    let syncWithFilter: PatchesSync;
    let trackHandler: (docIds: string[], algorithmName?: AlgorithmName) => Promise<void>;
    let untrackHandler: (docIds: string[]) => Promise<void>;

    beforeEach(() => {
      mockPatches.trackedDocs = [];
      syncWithFilter = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        subscribeFilter: hierarchicalFilter,
      });
      syncWithFilter['updateState']({ connected: true });

      trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls.at(-1)![0];
      untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls.at(-1)![0];

      vi.spyOn(syncWithFilter as any, 'syncDoc').mockResolvedValue(undefined);
    });

    it('should subscribe to root when tracking root doc', async () => {
      await trackHandler(['users/u1'], 'ot');

      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['users/u1']);
    });

    it('should not re-subscribe when tracking a subdoc under an already-tracked root', async () => {
      await trackHandler(['users/u1'], 'ot');
      mockWebSocket.subscribe.mockClear();

      await trackHandler(['users/u1/preferences'], 'ot');

      expect(mockWebSocket.subscribe).not.toHaveBeenCalled();
    });

    it('should subscribe once when tracking root and subdocs together', async () => {
      await trackHandler(['users/u1', 'users/u1/preferences', 'users/u1/stats'], 'ot');

      expect(mockWebSocket.subscribe).toHaveBeenCalledTimes(1);
      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['users/u1']);
    });

    it('should subscribe to a new root when tracking docs under a different root', async () => {
      await trackHandler(['users/u1'], 'ot');
      mockWebSocket.subscribe.mockClear();

      await trackHandler(['projects/p1', 'projects/p1/tasks'], 'ot');

      expect(mockWebSocket.subscribe).toHaveBeenCalledWith(['projects/p1']);
    });

    it('should not unsubscribe root when untracking a subdoc while root is still tracked', async () => {
      await trackHandler(['users/u1', 'users/u1/preferences'], 'ot');
      mockWebSocket.subscribe.mockClear();

      await untrackHandler(['users/u1/preferences']);

      expect(mockWebSocket.unsubscribe).not.toHaveBeenCalled();
    });

    it('should not unsubscribe root when untracking a subdoc while other subdocs remain', async () => {
      await trackHandler(['users/u1', 'users/u1/preferences', 'users/u1/stats'], 'ot');
      mockWebSocket.subscribe.mockClear();

      await untrackHandler(['users/u1/preferences']);

      expect(mockWebSocket.unsubscribe).not.toHaveBeenCalled();
    });

    it('should unsubscribe root when all docs under that root are untracked', async () => {
      await trackHandler(['users/u1', 'users/u1/preferences'], 'ot');
      mockWebSocket.subscribe.mockClear();

      await untrackHandler(['users/u1', 'users/u1/preferences']);

      expect(mockWebSocket.unsubscribe).toHaveBeenCalledWith(['users/u1']);
    });

    it('should only unsubscribe the root whose docs are all gone', async () => {
      await trackHandler(['users/u1', 'users/u1/preferences', 'projects/p1'], 'ot');
      mockWebSocket.subscribe.mockClear();

      await untrackHandler(['projects/p1']);

      expect(mockWebSocket.unsubscribe).toHaveBeenCalledWith(['projects/p1']);
    });

    it('should still sync all newly tracked docs regardless of subscribe filter', async () => {
      const syncDocSpy = vi.spyOn(syncWithFilter as any, 'syncDoc').mockResolvedValue(undefined);

      await trackHandler(['users/u1', 'users/u1/preferences'], 'ot');

      expect(syncDocSpy).toHaveBeenCalledWith('users/u1');
      expect(syncDocSpy).toHaveBeenCalledWith('users/u1/preferences');
    });

    it('should still track all docs locally regardless of subscribe filter', async () => {
      await trackHandler(['users/u1', 'users/u1/preferences'], 'ot');

      expect(syncWithFilter['trackedDocs'].has('users/u1')).toBe(true);
      expect(syncWithFilter['trackedDocs'].has('users/u1/preferences')).toBe(true);
    });
  });

  describe('synced doc status', () => {
    describe('initial state', () => {
      it('should initialize with empty synced map', () => {
        expect(sync.docStates.state).toEqual({});
      });

      it('should have docStates store with subscribe', () => {
        expect(sync.docStates).toBeDefined();
        expect(typeof sync.docStates.subscribe).toBe('function');
      });
    });

    describe('_updateDocSyncState', () => {
      it('should add a new doc entry via _initDocSyncState and emit', async () => {
        const handler = vi.fn();
        sync.docStates.subscribe(handler, false);

        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: false, syncStatus: 'unsynced' });

        expect(sync.docStates.state).toEqual({
          doc1: { committedRev: 0, hasPending: false, syncStatus: 'unsynced', syncError: undefined, isLoaded: false },
        });
        await vi.waitFor(() => expect(handler).toHaveBeenCalledWith(sync.docStates.state));
      });

      it('should no-op a partial update for a doc not in the map', () => {
        const handler = vi.fn();
        sync.docStates.subscribe(handler, false);

        sync['_updateDocSyncState']('ghost', { syncStatus: 'error', syncError: new Error('late failure') });

        expect(sync.docStates.state.ghost).toBeUndefined();
        expect(handler).not.toHaveBeenCalled();
      });

      it('should create new object reference on add', () => {
        const before = sync.docStates.state;
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        expect(sync.docStates.state).not.toBe(before);
      });

      it('should merge updates into an existing entry and emit', async () => {
        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: false, syncStatus: 'unsynced' });

        const handler = vi.fn();
        sync.docStates.subscribe(handler, false);

        sync['_updateDocSyncState']('doc1', { syncStatus: 'syncing' });

        expect(sync.docStates.state.doc1).toEqual({
          committedRev: 0,
          hasPending: false,
          syncStatus: 'syncing',
          syncError: undefined,
          isLoaded: false,
        });
        await vi.waitFor(() => expect(handler).toHaveBeenCalledWith(sync.docStates.state));
      });

      it('should no-op if nothing changed on existing entry', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });

        const handler = vi.fn();
        sync.docStates.subscribe(handler, false);

        sync['_updateDocSyncState']('doc1', { committedRev: 5 });

        expect(handler).not.toHaveBeenCalled();
      });

      it('should create new object reference on update', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: false, syncStatus: 'unsynced' });
        const before = sync.docStates.state;

        sync['_updateDocSyncState']('doc1', { hasPending: true });

        expect(sync.docStates.state).not.toBe(before);
      });

      it('should remove a doc entry when updates is undefined and emit', async () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });

        const handler = vi.fn();
        sync.docStates.subscribe(handler, false);

        sync['_updateDocSyncState']('doc1', undefined);

        expect(sync.docStates.state).toEqual({});
        await vi.waitFor(() => expect(handler).toHaveBeenCalledWith(sync.docStates.state));
      });

      it('should no-op when removing a doc not in the map', () => {
        const handler = vi.fn();
        sync.docStates.subscribe(handler, false);

        sync['_updateDocSyncState']('nonexistent', undefined);

        expect(handler).not.toHaveBeenCalled();
      });

      it('should not resurrect the entry when a doc is untracked mid-sync', async () => {
        sync['updateState']({ connected: true });
        let resolveGetChanges!: (changes: Change[]) => void;
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        mockAlgorithm.getCommittedRev.mockResolvedValue(5);
        mockWebSocket.getChangesSince.mockImplementation(
          () => new Promise<Change[]>(resolve => (resolveGetChanges = resolve))
        );

        const syncPromise = sync['syncDoc']('doc1');
        await vi.waitFor(() => expect(sync.docStates.state.doc1?.syncStatus).toBe('syncing'));

        const untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls[0][0];
        await untrackHandler(['doc1']);
        expect(sync.docStates.state.doc1).toBeUndefined();

        resolveGetChanges([]);
        await syncPromise;

        // The 'synced' continuation must not recreate a ghost entry for the untracked doc
        expect(sync.docStates.state.doc1).toBeUndefined();
      });

      it('should create new object reference on remove', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        const before = sync.docStates.state;

        sync['_updateDocSyncState']('doc1', undefined);

        expect(sync.docStates.state).not.toBe(before);
      });
    });

    describe('isLoaded stickiness', () => {
      it('should set isLoaded true when committedRev > 0', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);
      });

      it('should set isLoaded true when hasPending is true', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: true, syncStatus: 'unsynced' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);
      });

      it('should set isLoaded true when syncStatus is synced', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: false, syncStatus: 'synced' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);
      });

      it('should set isLoaded true when syncStatus is error', () => {
        sync['_initDocSyncState']('doc1', {
          committedRev: 0,
          hasPending: false,
          syncStatus: 'error',
          syncError: new Error('fail'),
        });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);
      });

      it('should start isLoaded false for fresh unsynced doc', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: false, syncStatus: 'unsynced' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(false);
      });

      it('should keep isLoaded true when syncStatus changes to syncing (reconnect)', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: false, syncStatus: 'synced' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);

        sync['_updateDocSyncState']('doc1', { syncStatus: 'syncing' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);
      });

      it('should keep isLoaded true when status resets to unsynced on disconnect', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: true, syncStatus: 'syncing' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);

        sync.disconnect();
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);
      });

      it('should reset isLoaded when doc is untracked and re-tracked', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);

        sync['_updateDocSyncState']('doc1', undefined);
        expect(sync.docStates.state.doc1).toBeUndefined();

        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: false, syncStatus: 'unsynced' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(false);
      });

      it('should preserve isLoaded true across syncAllKnownDocs reconnect', async () => {
        sync['updateState']({ connected: true });
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);

        const activeDocs: TrackedDoc[] = [{ docId: 'doc1', committedRev: 5 }];
        mockAlgorithm.listDocs.mockResolvedValue(activeDocs);
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        await sync['syncAllKnownDocs']();
        expect(sync.docStates.state.doc1.isLoaded).toBe(true);
      });
    });

    describe('syncAllKnownDocs integration', () => {
      beforeEach(() => {
        sync['updateState']({ connected: true });
      });

      it('should populate synced map for active docs', async () => {
        const activeDocs: TrackedDoc[] = [
          { docId: 'doc1', committedRev: 5 },
          { docId: 'doc2', committedRev: 0 },
        ];
        mockAlgorithm.listDocs.mockResolvedValue(activeDocs);
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        await sync['syncAllKnownDocs']();

        expect(sync.docStates.state.doc1).toEqual({
          committedRev: 5,
          hasPending: false,
          syncStatus: 'synced',
          syncError: undefined,
          isLoaded: true,
        });
        expect(sync.docStates.state.doc2).toEqual({
          committedRev: 0,
          hasPending: false,
          syncStatus: 'unsynced',
          syncError: undefined,
          isLoaded: false,
        });
      });

      it('should set hasPending true when doc has pending changes', async () => {
        const activeDocs: TrackedDoc[] = [{ docId: 'doc1', committedRev: 3 }];
        mockAlgorithm.listDocs.mockResolvedValue(activeDocs);
        mockAlgorithm.hasPending.mockResolvedValue(true);
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        await sync['syncAllKnownDocs']();

        expect(sync.docStates.state.doc1.hasPending).toBe(true);
      });

      // DAB-1616. The bulk query replaced a per-doc `hasPending` fan at both boot call sites.
      // The pre-existing tests in this file all take the FALLBACK, because `mockAlgorithm` has
      // no `listDocIdsWithPending` — so without these the bulk branch was executed on every run
      // and asserted by nothing.
      describe('listDocIdsWithPending at the boot call sites (DAB-1616)', () => {
        it('syncAllKnownDocs reads the bulk set and does not fan out per doc', async () => {
          mockAlgorithm.listDocs.mockResolvedValue([
            { docId: 'clean', committedRev: 3 },
            { docId: 'dirty', committedRev: 4 },
          ] as TrackedDoc[]);
          mockAlgorithm.listDocIdsWithPending = vi.fn().mockResolvedValue(new Set(['dirty']));
          vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

          await sync['syncAllKnownDocs']();

          expect(sync.docStates.state.dirty.hasPending).toBe(true);
          expect(sync.docStates.state.clean.hasPending).toBe(false);
          expect(mockAlgorithm.listDocIdsWithPending).toHaveBeenCalledTimes(1);
          expect(mockAlgorithm.hasPending).not.toHaveBeenCalled();
        });

        it('_handleDocsTracked reads the bulk set and does not fan out per doc', async () => {
          mockAlgorithm.listDocIdsWithPending = vi.fn().mockResolvedValue(new Set(['dirty']));
          mockAlgorithm.getCommittedRev.mockResolvedValue(2);
          vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

          await sync['_handleDocsTracked'](['clean', 'dirty']);

          expect(sync.docStates.state.dirty.hasPending).toBe(true);
          expect(sync.docStates.state.clean.hasPending).toBe(false);
          expect(mockAlgorithm.listDocIdsWithPending).toHaveBeenCalledTimes(1);
          expect(mockAlgorithm.hasPending).not.toHaveBeenCalled();
        });

        // The bug this guards: the bulk sets were unioned and the union treated as
        // authoritative for EVERY doc, so as soon as one algorithm implemented the optional
        // method, docs belonging to an algorithm that did NOT were answered from a set that
        // could never contain them — silently reported clean. Offline there is no compensating
        // `syncDoc`, so an unsent doc would sit `hasPending:false` indefinitely.
        it('answers per algorithm: a doc whose algorithm lacks the bulk query still reports pending', async () => {
          // Assigned BEFORE the spread, so the `delete` below actually removes something —
          // the whole point of this algorithm is that it lacks the optional method.
          mockAlgorithm.listDocIdsWithPending = vi.fn().mockResolvedValue(new Set(['otDirty']));

          const lwwAlgorithm: any = {
            ...mockAlgorithm,
            name: 'lww',
            hasPending: vi.fn().mockResolvedValue(true),
            getCommittedRev: vi.fn().mockResolvedValue(0),
            listDocs: vi.fn().mockResolvedValue([]),
          };
          delete lwwAlgorithm.listDocIdsWithPending;
          expect(lwwAlgorithm.listDocIdsWithPending).toBeUndefined();

          mockAlgorithm.getCommittedRev.mockResolvedValue(2);
          mockPatches.algorithms = { ot: mockAlgorithm, lww: lwwAlgorithm };
          mockPatches.getDocAlgorithm.mockImplementation((docId: string) =>
            docId.startsWith('lww') ? lwwAlgorithm : mockAlgorithm
          );
          vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

          await sync['_handleDocsTracked'](['otDirty', 'lwwDirty']);

          expect(sync.docStates.state.otDirty.hasPending).toBe(true);
          // The one that matters: answered by its OWN algorithm's per-doc read, not by the
          // other algorithm's set.
          expect(sync.docStates.state.lwwDirty.hasPending).toBe(true);
          expect(lwwAlgorithm.hasPending).toHaveBeenCalledWith('lwwDirty');
        });

        it('falls back per doc when the bulk read throws', async () => {
          mockAlgorithm.listDocIdsWithPending = vi.fn().mockRejectedValue(new Error('store stalled'));
          mockAlgorithm.hasPending.mockResolvedValue(true);
          mockAlgorithm.getCommittedRev.mockResolvedValue(1);
          vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

          await sync['_handleDocsTracked'](['freshDoc', 'freshDoc2']);

          expect(sync.docStates.state.freshDoc.hasPending).toBe(true);
          expect(sync.docStates.state.freshDoc2.hasPending).toBe(true);
          expect(mockAlgorithm.hasPending).toHaveBeenCalledWith('freshDoc');
          // Cached as null rather than re-attempted per doc — otherwise the degraded path
          // re-reads a failing store, and re-warns, once for every doc in the batch.
          expect(mockAlgorithm.listDocIdsWithPending).toHaveBeenCalledTimes(1);
        });
      });

      it('should not include deleted docs in synced map', async () => {
        const docs: TrackedDoc[] = [
          { docId: 'doc1', committedRev: 5 },
          { docId: 'doc2', committedRev: 3, deleted: true },
        ];
        mockAlgorithm.listDocs.mockResolvedValue(docs);
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        await sync['syncAllKnownDocs']();

        expect(sync.docStates.state.doc1).toBeDefined();
        expect(sync.docStates.state.doc2).toBeUndefined();
      });

      it('should emit onSyncedChange once for bulk population', async () => {
        const activeDocs: TrackedDoc[] = [
          { docId: 'doc1', committedRev: 5 },
          { docId: 'doc2', committedRev: 0 },
        ];
        mockAlgorithm.listDocs.mockResolvedValue(activeDocs);
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        const handler = vi.fn();
        sync.docStates.subscribe(handler, false);

        await sync['syncAllKnownDocs']();

        // Should emit once for the bulk population (individual syncDoc updates are mocked out)
        expect(handler).toHaveBeenCalledTimes(1);
      });
    });

    describe('syncDoc status transitions', () => {
      beforeEach(() => {
        sync['updateState']({ connected: true });
        // Pre-populate synced entry so _updateDocSyncState has something to update
        sync['_initDocSyncState']('doc1', { committedRev: 0, hasPending: false, syncStatus: 'unsynced' });
      });

      it('should set status to syncing at start of syncDoc', async () => {
        const statuses: string[] = [];
        sync.docStates.subscribe(() => {
          statuses.push(sync.docStates.state.doc1?.syncStatus);
        }, false);

        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        mockAlgorithm.getCommittedRev.mockResolvedValue(5);
        mockWebSocket.getChangesSince.mockResolvedValue([]);

        await sync['syncDoc']('doc1');

        expect(statuses[0]).toBe('syncing');
      });

      it('should set status to synced on successful sync', async () => {
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        mockAlgorithm.getCommittedRev.mockResolvedValue(5);
        mockWebSocket.getChangesSince.mockResolvedValue([]);

        await sync['syncDoc']('doc1');

        expect(sync.docStates.state.doc1.syncStatus).toBe('synced');
      });

      it('should set status to error on sync failure', async () => {
        mockAlgorithm.getPendingToSend.mockRejectedValue(new Error('store failure'));

        await sync['syncDoc']('doc1');

        expect(sync.docStates.state.doc1.syncStatus).toBe('error');
      });

      it('should update committedRev when server changes are applied', async () => {
        sync['_updateDocSyncState']('doc1', { committedRev: 5, syncStatus: 'synced' });

        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        mockAlgorithm.getCommittedRev.mockResolvedValue(5);
        const serverChanges = [{ id: 'c1', rev: 8, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 }];
        mockWebSocket.getChangesSince.mockResolvedValue(serverChanges);

        await sync['syncDoc']('doc1');

        expect(sync.docStates.state.doc1.committedRev).toBe(8);
      });
    });

    describe('flushDoc status transitions', () => {
      beforeEach(() => {
        sync['updateState']({ connected: true });
        sync['trackedDocs'].add('doc1');
        sync['_initDocSyncState']('doc1', { committedRev: 3, hasPending: true, syncStatus: 'syncing' });
      });

      it('should set hasPending false and status synced after successful flush', async () => {
        const pending = [{ id: 'c1', rev: 4, baseRev: 3, ops: [], createdAt: 0, committedAt: 0 }];
        const committed = [{ id: 'c1', rev: 4, baseRev: 3, ops: [], createdAt: 0, committedAt: 0 }];
        mockWebSocket.commitChanges.mockResolvedValue({ changes: committed });
        mockAlgorithm.hasPending.mockResolvedValueOnce(false); // After confirm — no more pending

        await sync['flushDoc']('doc1', pending as Change[]);

        expect(sync.docStates.state.doc1.hasPending).toBe(false);
        expect(sync.docStates.state.doc1.syncStatus).toBe('synced');
      });

      it('should keep hasPending true if more pending remain after flush', async () => {
        const pending = [{ id: 'c1', rev: 4, baseRev: 3, ops: [], createdAt: 0, committedAt: 0 }];
        const committed = [{ id: 'c1', rev: 4, baseRev: 3, ops: [], createdAt: 0, committedAt: 0 }];
        mockWebSocket.commitChanges.mockResolvedValue({ changes: committed });
        mockAlgorithm.hasPending.mockResolvedValueOnce(true); // More pending

        await sync['flushDoc']('doc1', pending as Change[]);

        expect(sync.docStates.state.doc1.hasPending).toBe(true);
      });

      it('should set status to error on flush failure', async () => {
        const pending = [{ id: 'c1', rev: 4, baseRev: 3, ops: [], createdAt: 0, committedAt: 0 }];
        mockWebSocket.commitChanges.mockRejectedValue(new Error('network error'));

        await expect(sync['flushDoc']('doc1', pending as Change[])).rejects.toThrow('network error');

        expect(sync.docStates.state.doc1.syncStatus).toBe('error');
      });
    });

    describe('tracking handler integration', () => {
      beforeEach(() => {
        sync['updateState']({ connected: true });
      });

      it('should add synced entries when docs are tracked', async () => {
        const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];
        mockAlgorithm.getCommittedRev.mockResolvedValue(5);
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        await trackHandler(['doc3'], 'ot');

        expect(sync.docStates.state.doc3).toEqual({
          committedRev: 5,
          hasPending: false,
          syncStatus: 'synced',
          syncError: undefined,
          isLoaded: true,
        });
      });

      it('should add unsynced entry for new doc with committedRev 0', async () => {
        const trackHandler = vi.mocked(mockPatches.onTrackDocs).mock.calls[0][0];
        mockAlgorithm.getCommittedRev.mockResolvedValue(0);
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        await trackHandler(['doc3'], 'ot');

        expect(sync.docStates.state.doc3).toEqual({
          committedRev: 0,
          hasPending: false,
          syncStatus: 'unsynced',
          syncError: undefined,
          isLoaded: false,
        });
      });

      it('should remove synced entries when docs are untracked', async () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        sync['_initDocSyncState']('doc2', { committedRev: 3, hasPending: false, syncStatus: 'synced' });

        const untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls[0][0];

        await untrackHandler(['doc1', 'doc2']);

        expect(sync.docStates.state.doc1).toBeUndefined();
        expect(sync.docStates.state.doc2).toBeUndefined();
      });

      it('should set hasPending true on doc change', async () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        sync['trackedDocs'].add('doc1');

        // Mock syncDoc to prevent actual sync
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        const changeHandler = vi.mocked(mockPatches.onChange).mock.calls[0][0];
        await changeHandler('doc1');

        expect(sync.docStates.state.doc1.hasPending).toBe(true);
      });

      it('should set hasPending true on doc change while offline', async () => {
        sync['updateState']({ connected: false });
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        sync['trackedDocs'].add('doc1');

        const changeHandler = vi.mocked(mockPatches.onChange).mock.calls[0][0];
        await changeHandler('doc1');

        expect(sync.docStates.state.doc1.hasPending).toBe(true);
        // Status stays synced (not syncing) since we're offline
        expect(sync.docStates.state.doc1.syncStatus).toBe('synced');
      });

      it('should update committedRev when server pushes committed changes', async () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });

        const changesHandler = vi.mocked(mockWebSocket.onChangesCommitted).mock.calls[0][0];
        const serverChanges = [
          { id: 'c1', rev: 9, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 },
          { id: 'c2', rev: 10, baseRev: 9, ops: [], createdAt: 0, committedAt: 0 },
        ];

        await changesHandler('doc1', serverChanges);

        expect(sync.docStates.state.doc1.committedRev).toBe(10);
      });

      it('should reset syncing statuses on disconnect', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: true, syncStatus: 'syncing' });
        sync['_initDocSyncState']('doc2', { committedRev: 0, hasPending: false, syncStatus: 'syncing' });
        sync['_initDocSyncState']('doc3', { committedRev: 3, hasPending: false, syncStatus: 'synced' });

        sync.disconnect();

        expect(sync.docStates.state.doc1.syncStatus).toBe('synced');
        expect(sync.docStates.state.doc2.syncStatus).toBe('unsynced');
        expect(sync.docStates.state.doc3.syncStatus).toBe('synced'); // unchanged
      });

      it('should reset syncing statuses on connection loss', () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'syncing' });

        const connectionHandler = vi.mocked(mockWebSocket.onStateChange).mock.calls[0][0];
        connectionHandler('disconnected');

        expect(sync.docStates.state.doc1.syncStatus).toBe('synced');
      });

      it('should re-populate synced map on reconnection', async () => {
        // Initial state with some docs
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: true, syncStatus: 'syncing' });

        // Simulate disconnect
        const connectionHandler = vi.mocked(mockWebSocket.onStateChange).mock.calls[0][0];
        connectionHandler('disconnected');

        expect(sync.docStates.state.doc1.syncStatus).toBe('synced'); // Reset from syncing

        // Set up mocks for reconnection sync
        const activeDocs: TrackedDoc[] = [
          { docId: 'doc1', committedRev: 5 },
          { docId: 'doc3', committedRev: 10 },
        ];
        mockAlgorithm.listDocs.mockResolvedValue(activeDocs);
        mockAlgorithm.getPendingToSend.mockResolvedValue(null);
        vi.spyOn(sync as any, 'syncDoc').mockResolvedValue(undefined);

        // Simulate reconnect
        connectionHandler('connected');
        // Wait for syncAllKnownDocs to complete
        await vi.waitFor(() => expect(sync.state.syncStatus).toBe('synced'));

        // Synced map should be rebuilt from store
        expect(sync.docStates.state.doc1).toEqual({
          committedRev: 5,
          hasPending: false,
          syncStatus: 'synced',
          syncError: undefined,
          isLoaded: true,
        });
        expect(sync.docStates.state.doc3).toEqual({
          committedRev: 10,
          hasPending: false,
          syncStatus: 'synced',
          syncError: undefined,
          isLoaded: true,
        });
      });

      it('should remove synced entry on remote doc deleted', async () => {
        sync['_initDocSyncState']('doc1', { committedRev: 5, hasPending: false, syncStatus: 'synced' });
        sync['trackedDocs'].add('doc1');
        mockAlgorithm.collectUnsyncedForDiscard.mockResolvedValue([]);
        mockPatches.closeDoc = vi.fn().mockResolvedValue(undefined);

        await sync['_handleRemoteDocDeleted']('doc1');

        expect(sync.docStates.state.doc1).toBeUndefined();
      });
    });
  });

  describe('PatchesConnection constructor overload', () => {
    it('should accept a PatchesConnection instead of a URL', () => {
      const mockConnection = {
        url: 'https://api.example.com',
        connect: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn(),
        subscribe: vi.fn().mockResolvedValue([]),
        unsubscribe: vi.fn().mockResolvedValue(undefined),
        getDoc: vi.fn().mockResolvedValue({ state: {}, rev: 0 }),
        getChangesSince: vi.fn().mockResolvedValue([]),
        commitChanges: vi.fn().mockResolvedValue({ changes: [] }),
        deleteDoc: vi.fn().mockResolvedValue(undefined),
        createVersion: vi.fn().mockResolvedValue(''),
        listVersions: vi.fn().mockResolvedValue([]),
        getVersionState: vi.fn().mockResolvedValue({ state: {}, rev: 0 }),
        getVersionChanges: vi.fn().mockResolvedValue([]),
        updateVersion: vi.fn().mockResolvedValue(undefined),
        onStateChange: vi.fn(),
        onChangesCommitted: vi.fn(),
        onDocDeleted: vi.fn(),
      };

      const connectionSync = new PatchesSync(mockPatches, mockConnection as any);
      expect(connectionSync).toBeInstanceOf(PatchesSync);
      // Should NOT have created a PatchesWebSocket
      expect(connectionSync['connection']).toBe(mockConnection);
    });

    it('should still work with URL string (backward compat)', () => {
      const urlSync = new PatchesSync(mockPatches, 'ws://localhost:8080');
      expect(PatchesWebSocket).toHaveBeenCalledWith('ws://localhost:8080', undefined);
    });

    it('should return undefined for rpc when using non-WebSocket connection', () => {
      const mockConnection = {
        url: 'https://api.example.com',
        connect: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn(),
        subscribe: vi.fn().mockResolvedValue([]),
        unsubscribe: vi.fn().mockResolvedValue(undefined),
        getDoc: vi.fn().mockResolvedValue({ state: {}, rev: 0 }),
        getChangesSince: vi.fn().mockResolvedValue([]),
        commitChanges: vi.fn().mockResolvedValue({ changes: [] }),
        deleteDoc: vi.fn().mockResolvedValue(undefined),
        createVersion: vi.fn().mockResolvedValue(''),
        listVersions: vi.fn().mockResolvedValue([]),
        getVersionState: vi.fn().mockResolvedValue({ state: {}, rev: 0 }),
        getVersionChanges: vi.fn().mockResolvedValue([]),
        updateVersion: vi.fn().mockResolvedValue(undefined),
        onStateChange: vi.fn(),
        onChangesCommitted: vi.fn(),
        onDocDeleted: vi.fn(),
      };

      const connectionSync = new PatchesSync(mockPatches, mockConnection as any);
      expect(connectionSync.rpc).toBeUndefined();
    });

    it('should return rpc when using WebSocket connection (URL constructor)', () => {
      // mockWebSocket has an rpc property via PatchesClient
      expect(sync.rpc).toBeDefined();
    });
  });

  describe('edge cases and robustness', () => {
    it('should handle empty tracked docs list', async () => {
      mockPatches.trackedDocs = [];
      const newSync = new PatchesSync(mockPatches, 'ws://localhost:8080');

      expect(newSync['trackedDocs'].size).toBe(0);
    });

    it('should handle missing docOptions', () => {
      mockPatches.docOptions = undefined;
      const newSync = new PatchesSync(mockPatches, 'ws://localhost:8080');

      expect(newSync['maxPayloadBytes']).toBeUndefined();
    });

    it('should handle concurrent sync operations', async () => {
      sync['updateState']({ connected: true });

      const syncPromise1 = sync['syncDoc']('doc1');
      const syncPromise2 = sync['syncDoc']('doc2');

      await Promise.all([syncPromise1, syncPromise2]);

      // Sync now calls algorithm.getPendingToSend(docId, openDoc) — getOpenDoc returns null here.
      expect(mockAlgorithm.getPendingToSend).toHaveBeenCalledWith('doc1', null);
      expect(mockAlgorithm.getPendingToSend).toHaveBeenCalledWith('doc2', null);
    });
  });

  describe('syncDoc serialGate: one in-flight at a time per doc', () => {
    beforeEach(() => {
      sync['updateState']({ connected: true });
      sync['trackedDocs'].add('doc1');
    });

    it('should run exactly one follow-up sync when changes arrive during in-flight', async () => {
      let resolveFirst!: () => void;
      const callCount = { value: 0 };

      // Spy on flushDoc (called inside syncDoc) to track actual send attempts
      // Since syncDoc is the gate, we count via flushDoc invocations
      const flushSpy = vi.spyOn(sync as any, 'flushDoc').mockResolvedValue(undefined);
      mockAlgorithm.getPendingToSend
        .mockResolvedValueOnce([{ id: 'a', rev: 1, baseRev: 0, ops: [], createdAt: 0, committedAt: 0 }])
        .mockResolvedValueOnce([{ id: 'b', rev: 2, baseRev: 1, ops: [], createdAt: 0, committedAt: 0 }])
        .mockResolvedValue(null);

      // Gate is on syncDoc itself now; hold it open via flushDoc
      let resolveFlush!: () => void;
      flushSpy.mockImplementationOnce(
        () =>
          new Promise<void>(r => {
            resolveFlush = r;
          })
      );

      // First call: in-flight (blocked inside flushDoc)
      const p1 = sync['syncDoc']('doc1');
      // Two more: should collapse to one queued follow-up
      sync['syncDoc']('doc1');
      sync['syncDoc']('doc1');

      await Promise.resolve();
      // Only one flush started
      expect(flushSpy).toHaveBeenCalledTimes(1);

      // Unblock the first
      resolveFlush();
      await p1;
      await vi.waitFor(() => flushSpy.mock.calls.length === 2);

      // Exactly one follow-up flush (not two)
      expect(flushSpy).toHaveBeenCalledTimes(2);
    });

    it('should not run a follow-up when no additional triggers arrived', async () => {
      mockAlgorithm.getPendingToSend.mockResolvedValue(null);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      mockWebSocket.getChangesSince.mockResolvedValue([]);

      await sync['syncDoc']('doc1');

      await Promise.resolve();
      await Promise.resolve();

      // getCommittedRev called exactly once (one syncDoc run, no follow-up)
      expect(mockAlgorithm.getCommittedRev).toHaveBeenCalledTimes(1);
    });

    it('should be a no-op after disconnect (syncDoc returns early)', async () => {
      let resolveFlush!: () => void;
      const flushSpy = vi.spyOn(sync as any, 'flushDoc').mockImplementation(
        () =>
          new Promise<void>(r => {
            resolveFlush = r;
          })
      );
      mockAlgorithm.getPendingToSend.mockResolvedValue([
        { id: 'a', rev: 1, baseRev: 0, ops: [], createdAt: 0, committedAt: 0 },
      ]);

      const p1 = sync['syncDoc']('doc1'); // in-flight
      sync['syncDoc']('doc1'); // queued

      // Wait for getPendingToSend to resolve so flushDoc is actually called
      await vi.waitFor(() => flushSpy.mock.calls.length > 0);

      const connectionHandler = vi.mocked(mockWebSocket.onStateChange).mock.calls[0][0];
      connectionHandler('disconnected');

      resolveFlush();
      await p1;
      // Let follow-up attempt settle
      await vi.waitFor(() => true);
      await Promise.resolve();
      await Promise.resolve();

      // Follow-up ran but returned early (not connected), so only one flush
      expect(flushSpy).toHaveBeenCalledTimes(1);
    });

    it('should be a no-op after doc is untracked (syncDoc returns early)', async () => {
      let resolveFlush!: () => void;
      const flushSpy = vi.spyOn(sync as any, 'flushDoc').mockImplementation(
        () =>
          new Promise<void>(r => {
            resolveFlush = r;
          })
      );
      mockAlgorithm.getPendingToSend.mockResolvedValue([
        { id: 'a', rev: 1, baseRev: 0, ops: [], createdAt: 0, committedAt: 0 },
      ]);

      const p1 = sync['syncDoc']('doc1'); // in-flight
      sync['syncDoc']('doc1'); // queued

      const untrackHandler = vi.mocked(mockPatches.onUntrackDocs).mock.calls[0][0];
      await untrackHandler(['doc1']); // removes doc1 from trackedDocs

      resolveFlush();
      await p1;
      await vi.waitFor(() => true);
      await Promise.resolve();
      await Promise.resolve();

      // Follow-up ran but returned early (not tracked), so only one flush
      expect(flushSpy).toHaveBeenCalledTimes(1);
    });

    it('should gate each docId independently', async () => {
      let resolveDoc1!: () => void;
      const flushCalls: string[] = [];

      vi.spyOn(sync as any, 'flushDoc').mockImplementation(function (this: any, ...args: unknown[]) {
        const [docId] = args as [string];
        flushCalls.push(docId);
        if (docId === 'doc1' && flushCalls.filter(id => id === 'doc1').length === 1) {
          return new Promise<void>(resolve => {
            resolveDoc1 = resolve;
          });
        }
        return Promise.resolve();
      });
      mockAlgorithm.getPendingToSend.mockResolvedValue([
        { id: 'a', rev: 1, baseRev: 0, ops: [], createdAt: 0, committedAt: 0 },
      ]);

      sync['trackedDocs'].add('doc2');

      const doc1Promise = sync['syncDoc']('doc1');
      await sync['syncDoc']('doc2');

      // doc2 completed; doc1 still in-flight
      expect(flushCalls.filter(id => id === 'doc1').length).toBe(1);
      expect(flushCalls.filter(id => id === 'doc2').length).toBe(1);

      resolveDoc1();
      await doc1Promise;
    });
  });

  describe('syncPendingBranchMetas', () => {
    let mockBranchStore: any;
    let mockBranchApi: any;

    beforeEach(() => {
      mockBranchStore = {
        listBranches: vi.fn().mockResolvedValue([]),
        createBranch: vi.fn().mockResolvedValue('branch-id'),
        updateBranch: vi.fn().mockResolvedValue(undefined),
        deleteBranch: vi.fn().mockResolvedValue(undefined),
        loadBranch: vi.fn().mockResolvedValue(undefined),
        saveBranches: vi.fn().mockResolvedValue(undefined),
        confirmPendingBranch: vi.fn().mockResolvedValue(undefined),
        removeBranches: vi.fn().mockResolvedValue(undefined),
        listPendingBranches: vi.fn().mockResolvedValue([]),
        getLastModifiedAt: vi.fn().mockResolvedValue(undefined),
      };
      mockBranchApi = {
        listBranches: vi.fn().mockResolvedValue([]),
        createBranch: vi.fn().mockResolvedValue('branch-id'),
        updateBranch: vi.fn().mockResolvedValue(undefined),
        deleteBranch: vi.fn().mockResolvedValue(undefined),
        mergeBranch: vi.fn().mockResolvedValue(undefined),
      };
    });

    it('should do nothing without branchStore', async () => {
      sync['updateState']({ connected: true });
      await sync['syncPendingBranchMetas']();
      // No errors, no calls
    });

    it('should create pending branches on server and clear pendingOp', async () => {
      const pendingBranch = {
        id: 'my-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 1000,

        contentStartRev: 2,
        name: 'Feature',
        pendingOp: 'create' as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([pendingBranch]);

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      // Should create on server with metadata (no docId/branchedAtRev/createdAt/modifiedAt/pendingOp)
      expect(mockBranchApi.createBranch).toHaveBeenCalledWith('doc1', 5, {
        id: 'my-branch',
        contentStartRev: 2,
        name: 'Feature',
      });

      // Confirms the row as read — the store clears the flag (DAB-1013: a saveBranches
      // of the same row minus pendingOp was a no-op, so the flag was permanent).
      expect(mockBranchStore.confirmPendingBranch).toHaveBeenCalledWith(pendingBranch);
      expect(mockBranchStore.saveBranches).not.toHaveBeenCalled();
    });

    it('should stop processing on API error', async () => {
      const branch1 = {
        id: 'b1',
        docId: 'doc1',
        branchedAtRev: 3,
        createdAt: 100,
        modifiedAt: 100,

        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      const branch2 = {
        id: 'b2',
        docId: 'doc1',
        branchedAtRev: 4,
        createdAt: 200,
        modifiedAt: 200,

        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([branch1, branch2]);
      mockBranchApi.createBranch.mockRejectedValueOnce(new Error('Network error'));

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      // Should have tried first but not second
      expect(mockBranchApi.createBranch).toHaveBeenCalledTimes(1);
      expect(mockBranchStore.confirmPendingBranch).not.toHaveBeenCalled();
    });

    it('should stop if disconnected mid-sync', async () => {
      const branch = {
        id: 'b1',
        docId: 'doc1',
        branchedAtRev: 3,
        createdAt: 100,
        modifiedAt: 100,

        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([branch]);

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      // Not connected
      syncWithBranches['updateState']({ connected: false });

      await syncWithBranches['syncPendingBranchMetas']();

      expect(mockBranchApi.createBranch).not.toHaveBeenCalled();
    });

    it('should query all pending branches regardless of docId', async () => {
      const branch1 = {
        id: 'b1',
        docId: 'doc1',
        branchedAtRev: 3,
        createdAt: 100,
        modifiedAt: 100,

        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      const branch2 = {
        id: 'b2',
        docId: 'doc2',
        branchedAtRev: 1,
        createdAt: 200,
        modifiedAt: 200,

        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([branch1, branch2]);

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      // Should create both branches from different docs
      expect(mockBranchApi.createBranch).toHaveBeenCalledTimes(2);
      expect(mockBranchApi.createBranch).toHaveBeenCalledWith('doc1', 3, expect.objectContaining({ id: 'b1' }));
      expect(mockBranchApi.createBranch).toHaveBeenCalledWith('doc2', 1, expect.objectContaining({ id: 'b2' }));
    });

    it('should sync pending branch deletions to server and remove tombstone', async () => {
      const deletedBranch = {
        id: 'del-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 2000,

        contentStartRev: 2,
        pendingOp: 'delete' as const,
        deleted: true as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([deletedBranch]);

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      // Should call deleteBranch on server
      expect(mockBranchApi.deleteBranch).toHaveBeenCalledWith('del-branch');
      // Should NOT call createBranch
      expect(mockBranchApi.createBranch).not.toHaveBeenCalled();
      // Should physically remove tombstone from local store
      expect(mockBranchStore.removeBranches).toHaveBeenCalledWith(['del-branch']);
    });

    it('should process creations before deletions', async () => {
      const callOrder: string[] = [];
      const createdBranch = {
        id: 'new-branch',
        docId: 'doc1',
        branchedAtRev: 3,
        createdAt: 100,
        modifiedAt: 100,

        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      const deletedBranch = {
        id: 'old-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 500,
        modifiedAt: 600,

        contentStartRev: 2,
        pendingOp: 'delete' as const,
        deleted: true as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([deletedBranch, createdBranch]);
      mockBranchApi.createBranch.mockImplementation(() => {
        callOrder.push('create');
        return Promise.resolve('new-branch');
      });
      mockBranchApi.deleteBranch.mockImplementation(() => {
        callOrder.push('delete');
        return Promise.resolve();
      });

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      expect(callOrder).toEqual(['create', 'delete']);
    });

    it('should emit onBranchMetasSynced after syncing pending branches', async () => {
      const pendingBranch = {
        id: 'b1',
        docId: 'doc1',
        branchedAtRev: 3,
        createdAt: 100,
        modifiedAt: 100,

        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([pendingBranch]);

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      const handler = vi.fn();
      syncWithBranches.onBranchMetasSynced(handler);

      await syncWithBranches['syncPendingBranchMetas']();

      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('should not emit onBranchMetasSynced when no pending branches', async () => {
      mockBranchStore.listPendingBranches.mockResolvedValue([]);

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      const handler = vi.fn();
      syncWithBranches.onBranchMetasSynced(handler);

      await syncWithBranches['syncPendingBranchMetas']();

      expect(handler).not.toHaveBeenCalled();
    });

    it('should stop processing deletions on error and keep tombstone', async () => {
      const deletedBranch = {
        id: 'del-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 2000,

        contentStartRev: 2,
        pendingOp: 'delete' as const,
        deleted: true as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([deletedBranch]);
      mockBranchApi.deleteBranch.mockRejectedValueOnce(new Error('Network error'));

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      // Should have tried to delete
      expect(mockBranchApi.deleteBranch).toHaveBeenCalledWith('del-branch');
      // Should NOT have removed the tombstone (kept for retry)
      expect(mockBranchStore.removeBranches).not.toHaveBeenCalled();
    });

    describe('a tombstone written over an unconfirmed create', () => {
      const tombstone = (extra: Record<string, unknown>) => ({
        id: 'del-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 2000,
        contentStartRev: 2,
        pendingOp: 'delete' as const,
        deleted: true as const,
        ...extra,
      });

      it('takes a 404 as the delete satisfied and clears the tombstone', async () => {
        // The create may never have reached the server; a not-found is the honest answer, not a
        // failure to break the pass on (which would have wedged every later delete behind it).
        const unconfirmed = tombstone({ createUnconfirmed: true });
        const later = { ...tombstone({}), id: 'other-branch' };
        mockBranchStore.listPendingBranches.mockResolvedValue([unconfirmed, later]);
        mockBranchApi.deleteBranch.mockRejectedValueOnce(new StatusError(404, 'Branch not found'));

        const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
          branchStore: mockBranchStore,
          branchApi: mockBranchApi,
        });
        syncWithBranches['updateState']({ connected: true });

        await syncWithBranches['syncPendingBranchMetas']();

        expect(mockBranchStore.removeBranches).toHaveBeenCalledWith(['del-branch']);
        // The pass carried on to the next tombstone.
        expect(mockBranchApi.deleteBranch).toHaveBeenCalledWith('other-branch');
        expect(mockBranchStore.removeBranches).toHaveBeenCalledWith(['other-branch']);
      });

      it('still keeps the tombstone on any other failure', async () => {
        mockBranchStore.listPendingBranches.mockResolvedValue([tombstone({ createUnconfirmed: true })]);
        mockBranchApi.deleteBranch.mockRejectedValueOnce(new StatusError(500, 'Server error'));

        const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
          branchStore: mockBranchStore,
          branchApi: mockBranchApi,
        });
        syncWithBranches['updateState']({ connected: true });

        await syncWithBranches['syncPendingBranchMetas']();

        expect(mockBranchStore.removeBranches).not.toHaveBeenCalled();
      });

      it('a 404 on an unmarked tombstone keeps it — for a branch the server has, 404 is noise', async () => {
        mockBranchStore.listPendingBranches.mockResolvedValue([tombstone({})]);
        mockBranchApi.deleteBranch.mockRejectedValueOnce(new StatusError(404, 'Not found'));

        const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
          branchStore: mockBranchStore,
          branchApi: mockBranchApi,
        });
        syncWithBranches['updateState']({ connected: true });

        await syncWithBranches['syncPendingBranchMetas']();

        expect(mockBranchStore.removeBranches).not.toHaveBeenCalled();
      });

      it('a 410 clears any tombstone — the source doc is gone and the server cascaded the branch', async () => {
        // Project deleted elsewhere while a branch tombstone waited here: leaving it would re-block
        // every later delete on every pass.
        const later = { ...tombstone({}), id: 'other-branch' };
        mockBranchStore.listPendingBranches.mockResolvedValue([tombstone({}), later]);
        mockBranchApi.deleteBranch.mockRejectedValueOnce(new StatusError(410, 'Gone'));

        const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
          branchStore: mockBranchStore,
          branchApi: mockBranchApi,
        });
        syncWithBranches['updateState']({ connected: true });

        await syncWithBranches['syncPendingBranchMetas']();

        expect(mockBranchStore.removeBranches).toHaveBeenCalledWith(['del-branch']);
        expect(mockBranchStore.removeBranches).toHaveBeenCalledWith(['other-branch']);
      });
    });

    it('should sync pending update operations', async () => {
      const updatedBranch = {
        id: 'update-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 2000,

        contentStartRev: 2,
        lastMergedRev: 10,
        pendingOp: 'update' as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([updatedBranch]);

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      // Should call updateBranch with editable metadata (lastMergedRev, name, etc.)
      expect(mockBranchApi.updateBranch).toHaveBeenCalledWith(
        'update-branch',
        expect.objectContaining({
          lastMergedRev: 10,
        })
      );
      expect(mockBranchStore.confirmPendingBranch).toHaveBeenCalledWith(updatedBranch);
      expect(mockBranchStore.saveBranches).not.toHaveBeenCalled();
    });

    it('does not confirm an update the server rejected', async () => {
      const updatedBranch = {
        id: 'update-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 2000,
        contentStartRev: 2,
        name: 'Renamed',
        pendingOp: 'update' as const,
      };
      mockBranchStore.listPendingBranches.mockResolvedValue([updatedBranch]);
      mockBranchApi.updateBranch.mockRejectedValueOnce(new Error('Network error'));

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      expect(mockBranchApi.updateBranch).toHaveBeenCalledTimes(1);
      expect(mockBranchStore.confirmPendingBranch).not.toHaveBeenCalled();
      expect(mockBranchStore.removeBranches).not.toHaveBeenCalled();
    });

    it.each([
      [404, 'Branch not found'],
      [410, 'Gone'],
    ])('drops a pending update for a branch gone server-side (%i) and carries on', async (code, message) => {
      // Deleted on another device: the server 404s a tombstoned branch before authorizing. The
      // row could never be confirmed, a full list never touches a pending row, so the ghost stayed
      // in the sidebar for good — and the loop's break left every update behind it unflushed.
      const gone = {
        id: 'gone-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 2000,
        contentStartRev: 2,
        name: 'Renamed on this device',
        pendingOp: 'update' as const,
      };
      const next = { ...gone, id: 'live-branch', name: 'Also renamed' };
      mockBranchStore.listPendingBranches.mockResolvedValue([gone, next]);
      mockBranchApi.updateBranch.mockRejectedValueOnce(new StatusError(code, message));

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      expect(mockBranchStore.removeBranches).toHaveBeenCalledWith(['gone-branch']);
      expect(mockBranchStore.confirmPendingBranch).not.toHaveBeenCalledWith(gone);
      // The pass carried on to the next pending update.
      expect(mockBranchApi.updateBranch).toHaveBeenCalledWith(
        'live-branch',
        expect.objectContaining({ name: 'Also renamed' })
      );
      expect(mockBranchStore.confirmPendingBranch).toHaveBeenCalledWith(next);
    });

    it.each([403, 402])('discards a refused (%i) update but keeps the row, and carries on', async code => {
      // Write access revoked with a rename still queued: the branch exists, so the row stays; the
      // edit can never land, so its flag comes off and the next full list overwrites the name.
      const refused = {
        id: 'refused-branch',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 2000,
        contentStartRev: 2,
        name: 'Not allowed',
        pendingOp: 'update' as const,
      };
      const next = { ...refused, id: 'live-branch', name: 'Fine' };
      mockBranchStore.listPendingBranches.mockResolvedValue([refused, next]);
      mockBranchApi.updateBranch.mockRejectedValueOnce(new StatusError(code, 'Refused'));
      const errors: unknown[] = [];

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches.onError(err => errors.push(err));
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      expect(mockBranchStore.removeBranches).not.toHaveBeenCalled();
      expect(mockBranchStore.confirmPendingBranch).toHaveBeenCalledWith(refused);
      expect(mockBranchStore.confirmPendingBranch).toHaveBeenCalledWith(next);
      // Surfaced, since the user's edit was thrown away.
      expect(errors).toHaveLength(1);
    });

    it('a 401 on an update still breaks the pass — re-auth heals it', async () => {
      const first = {
        id: 'b1',
        docId: 'doc1',
        branchedAtRev: 5,
        createdAt: 1000,
        modifiedAt: 2000,
        contentStartRev: 2,
        name: 'One',
        pendingOp: 'update' as const,
      };
      const second = { ...first, id: 'b2', name: 'Two' };
      mockBranchStore.listPendingBranches.mockResolvedValue([first, second]);
      mockBranchApi.updateBranch.mockRejectedValueOnce(new StatusError(401, 'Unauthorized'));

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      expect(mockBranchApi.updateBranch).toHaveBeenCalledTimes(1);
      expect(mockBranchStore.confirmPendingBranch).not.toHaveBeenCalled();
      expect(mockBranchStore.removeBranches).not.toHaveBeenCalled();
    });

    it('drops a pending create whose source doc is gone (410) and carries on to the next', async () => {
      // The motivating wedge from dw3's `_clearStalePendingCreates` comment: one branch of a
      // deleted project broke the loop and stranded every create queued behind it, on every pass.
      const dead = {
        id: 'dead-branch',
        docId: 'deleted-doc',
        branchedAtRev: 3,
        createdAt: 100,
        modifiedAt: 100,
        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      const live = { ...dead, id: 'live-branch', docId: 'doc1' };
      mockBranchStore.listPendingBranches.mockResolvedValue([dead, live]);
      mockBranchApi.createBranch.mockRejectedValueOnce(new StatusError(410, 'Gone'));

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      expect(mockBranchStore.removeBranches).toHaveBeenCalledWith(['dead-branch']);
      expect(mockBranchApi.createBranch).toHaveBeenCalledWith(
        'doc1',
        3,
        expect.objectContaining({ id: 'live-branch' })
      );
      expect(mockBranchStore.confirmPendingBranch).toHaveBeenCalledWith(live);
    });

    it('a 404 on a create still breaks the pass — the source may not have synced yet', async () => {
      const first = {
        id: 'b1',
        docId: 'doc1',
        branchedAtRev: 3,
        createdAt: 100,
        modifiedAt: 100,
        contentStartRev: 2,
        pendingOp: 'create' as const,
      };
      const second = { ...first, id: 'b2' };
      mockBranchStore.listPendingBranches.mockResolvedValue([first, second]);
      mockBranchApi.createBranch.mockRejectedValueOnce(new StatusError(404, 'Not found'));

      const syncWithBranches = new PatchesSync(mockPatches, 'ws://localhost:8080', {
        branchStore: mockBranchStore,
        branchApi: mockBranchApi,
      });
      syncWithBranches['updateState']({ connected: true });

      await syncWithBranches['syncPendingBranchMetas']();

      expect(mockBranchApi.createBranch).toHaveBeenCalledTimes(1);
      expect(mockBranchStore.removeBranches).not.toHaveBeenCalled();
      expect(mockBranchStore.confirmPendingBranch).not.toHaveBeenCalled();
    });
  });

  describe('DAB-831: sends decoupled from push-stream liveness (sendRequiresStream)', () => {
    let restSyncs: PatchesSync[];

    /**
     * REST-like connection: same mock surface as mockWebSocket, but sends are
     * independent requests that don't ride the push stream. Built fresh (no spies
     * shared with mockWebSocket) so call attribution between the WS `sync` and the
     * REST instance can never blur.
     */
    function makeRestSync() {
      const restConnection: any = {
        url: 'mock://rest',
        connect: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn(),
        subscribe: vi.fn().mockResolvedValue([]),
        unsubscribe: vi.fn().mockResolvedValue(undefined),
        getDoc: vi.fn().mockResolvedValue({ state: { content: 'server' }, rev: 10 }),
        getChangesSince: vi.fn().mockResolvedValue([]),
        commitChanges: vi.fn().mockResolvedValue({ changes: [] }),
        deleteDoc: vi.fn().mockResolvedValue(undefined),
        onStateChange: vi.fn(),
        onChangesCommitted: vi.fn(),
        onDocDeleted: vi.fn(),
        resumedStream: false,
        sendRequiresStream: false,
      };
      const restSync = new PatchesSync(mockPatches, restConnection);
      // Arm the started intent the way the app does. The mock connect resolves and no
      // state events fire, so this only flips the flag — sends require it now that
      // `connected` no longer gates them on REST.
      void restSync.connect();
      restSyncs.push(restSync);
      return { restConnection, restSync };
    }

    const pendingChange = { id: 'p1', rev: 6, baseRev: 5, ops: [], createdAt: 0, committedAt: 0 };

    beforeEach(() => {
      restSyncs = [];
    });

    afterEach(() => {
      // Kill any degraded-pass/retry timers so they can't fire into a later test.
      for (const s of restSyncs) {
        (s as any)._clearDegradedSync();
        (s as any)._clearAllSyncRetries();
      }
    });

    it('flushDoc succeeds while the push stream is down but online (REST)', async () => {
      const { restConnection, restSync } = makeRestSync();
      restSync['updateState']({ connected: false });
      mockAlgorithm.getPendingToSend.mockResolvedValue([pendingChange]);

      await restSync['flushDoc']('doc1');

      expect(restConnection.commitChanges).toHaveBeenCalledWith('doc1', [pendingChange]);
    });

    it('a local edit while the stream is down syncs immediately (outer gate, REST)', () => {
      const { restSync } = makeRestSync();
      restSync['updateState']({ connected: false });
      const syncDocSpy = vi.spyOn(restSync as any, 'syncDoc').mockResolvedValue(undefined);

      restSync['_handleDocChange']('doc1');

      expect(syncDocSpy).toHaveBeenCalledWith('doc1');
    });

    it('WebSocket transport still gates sends on the socket being up', async () => {
      sync['updateState']({ connected: false });
      const syncDocSpy = vi.spyOn(sync as any, 'syncDoc');

      sync['_handleDocChange']('doc1');
      expect(syncDocSpy).not.toHaveBeenCalled();

      await expect(sync['flushDoc']('doc1')).rejects.toThrow('Cannot send changes');
    });

    it('never-connects: a failed connect() keeps the error off the sync posture and drains the backlog (REST)', async () => {
      const { restConnection, restSync } = makeRestSync();
      restConnection.connect.mockRejectedValue(new Error('SSE connection timed out'));
      mockAlgorithm.getPendingToSend.mockResolvedValue([pendingChange]);
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);

      await expect(restSync.connect()).rejects.toThrow('SSE connection timed out');

      // Not a sync failure: sends still work over plain requests. (Old posture: 'error',
      // which drove "Can't reach Dabble" while every POST would have succeeded.)
      expect(restSync.state.syncStatus).not.toBe('error');
      // The degraded pass drains the pending backlog without any 'connected' event ever
      // firing — the never-connects cohort's fix.
      await vi.waitFor(() => {
        expect(restConnection.commitChanges).toHaveBeenCalledWith('doc1', [pendingChange]);
      });
    });

    it('WS: a failed connect() still latches the error posture', async () => {
      mockWebSocket.connect.mockRejectedValue(new Error('socket refused'));

      await expect(sync.connect()).rejects.toThrow('socket refused');

      expect(sync.state.syncStatus).toBe('error');
    });

    it('stream drop while online arms a jittered degraded pass and hands off on reconnect (REST)', async () => {
      vi.useFakeTimers();
      try {
        const { restConnection, restSync } = makeRestSync();
        mockAlgorithm.getCommittedRev.mockResolvedValue(5);

        restSync['_handleConnectionChange']('error');
        expect((restSync as any)._degradedSyncTimer).not.toBeNull();

        await vi.advanceTimersByTimeAsync(30_000);
        // No pending → the pass pulls committed catch-up for every tracked doc.
        expect(restConnection.getChangesSince).toHaveBeenCalledWith('doc1', 5);
        expect(restConnection.getChangesSince).toHaveBeenCalledWith('doc2', 5);
        // Re-armed for the next pass while still degraded.
        expect((restSync as any)._degradedSyncTimer).not.toBeNull();

        // The stream re-establishing cancels the poll — syncAllKnownDocs takes over.
        restSync['_handleConnectionChange']('connected');
        expect((restSync as any)._degradedSyncTimer).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("a clean degraded pass reports global 'synced' (REST)", async () => {
      const { restSync } = makeRestSync();
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);

      await (restSync as any)._syncAllDegraded();

      expect(restSync.state.syncStatus).toBe('synced');
    });

    it('degraded pass drains delete tombstones while the stream is down (REST, DAB-1214)', async () => {
      const { restConnection, restSync } = makeRestSync();
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      // A doc deleted while offline: its tombstone is only in the store, never in trackedDocs.
      mockAlgorithm.listDocs.mockResolvedValue([
        { docId: 'doc1', committedRev: 5 },
        { docId: 'gone', committedRev: 3, deleted: true },
      ] as TrackedDoc[]);

      await (restSync as any)._syncAllDegraded();

      // deleteDoc is a plain request on a send-independent transport, so a stream that
      // never connects must not keep the doc alive on the server and every other device.
      expect(restConnection.deleteDoc).toHaveBeenCalledWith('gone');
      expect(mockAlgorithm.confirmDeleteDoc).toHaveBeenCalledWith('gone');
      expect(restConnection.deleteDoc).not.toHaveBeenCalledWith('doc1');
      // A replayed push for it after the confirm is dropped, as on a connected pass.
      expect((restSync as any)._confirmedDeletedDocs.has('gone')).toBe(true);
    });

    it('degraded pass sends local edits and deletes before starting any download (REST, DAB-2382)', async () => {
      const { restConnection, restSync } = makeRestSync();
      restSync['trackedDocs'] = new Set(['slow', 'edited']);
      mockAlgorithm.hasPending.mockImplementation(async (id: string) => id === 'edited');
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'gone', committedRev: 1, deleted: true }] as TrackedDoc[]);
      const order: string[] = [];
      restConnection.deleteDoc.mockImplementation(async (id: string) => void order.push(`delete ${id}`));
      vi.spyOn(restSync as any, 'syncDoc').mockImplementation(async (id: any) => void order.push(`sync ${id}`));

      await (restSync as any)._syncAllDegraded();

      expect(order).toEqual(['sync edited', 'delete gone', 'sync slow']);
    });

    it('degraded pass falls back to per-doc reads after one failed bulk pending read (REST)', async () => {
      const { restSync } = makeRestSync();
      restSync['trackedDocs'] = new Set(['a', 'b', 'c']);
      const bulk = vi.fn().mockRejectedValue(new Error('store stalled'));
      (mockAlgorithm as any).listDocIdsWithPending = bulk;
      mockAlgorithm.hasPending.mockImplementation(async (id: string) => id === 'c');

      const pending = await (restSync as any)._trackedDocsWithPending();

      expect(bulk).toHaveBeenCalledTimes(1);
      expect([...pending]).toContain('c');
    });

    it('degraded pass keeps a tombstone whose server delete fails, for the next pass (REST)', async () => {
      const { restConnection, restSync } = makeRestSync();
      mockAlgorithm.getCommittedRev.mockResolvedValue(5);
      mockAlgorithm.listDocs.mockResolvedValue([{ docId: 'gone', committedRev: 3, deleted: true }] as TrackedDoc[]);
      restConnection.deleteDoc.mockRejectedValueOnce(new Error('network down'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      await (restSync as any)._syncAllDegraded();

      expect(restConnection.deleteDoc).toHaveBeenCalledWith('gone');
      expect(mockAlgorithm.confirmDeleteDoc).not.toHaveBeenCalledWith('gone');
      // The next degraded pass is still armed to retry it.
      expect((restSync as any)._degradedSyncTimer).not.toBeNull();
    });

    it('degraded pass declines while offline, and never engages on a stream-bound transport', async () => {
      const { restConnection, restSync } = makeRestSync();
      setOffline(true);
      await (restSync as any)._syncAllDegraded();
      expect(restConnection.getChangesSince).not.toHaveBeenCalled();
      expect((restSync as any)._degradedSyncTimer).toBeNull();
      setOffline(false);

      // WS: the stream-drop transition never arms the degraded machinery.
      sync['_handleConnectionChange']('error');
      expect((sync as any)._degradedSyncTimer).toBeNull();
    });

    it('a server delete while the stream is down goes out over a plain request (REST)', async () => {
      const { restConnection, restSync } = makeRestSync();
      restSync['updateState']({ connected: false });

      await restSync['_handleDocDeleted']('doc1');

      expect(restConnection.deleteDoc).toHaveBeenCalledWith('doc1');
    });

    it('disconnect() stops the send path and an in-flight degraded pass cannot re-arm', async () => {
      const { restConnection, restSync } = makeRestSync();
      restSync['updateState']({ connected: false });
      let releasePending!: () => void;
      mockAlgorithm.getPendingToSend.mockReturnValue(
        new Promise(resolve => (releasePending = () => resolve([pendingChange])))
      );

      const pass = (restSync as any)._syncAllDegraded();
      // Wait until the pass is inside syncDoc awaiting the store read, then tear the
      // instance down — logout-while-degraded is exactly when DAB-765 users hit this.
      await vi.waitFor(() => expect(mockAlgorithm.getPendingToSend).toHaveBeenCalled());
      restSync.disconnect();
      releasePending();
      await pass;

      // The finally must not re-arm on a stopped instance, and nothing went out.
      expect((restSync as any)._degradedSyncTimer).toBeNull();
      expect(restConnection.commitChanges).not.toHaveBeenCalled();

      // An explicit stop parks keystrokes again, like the pre-DAB-831 disconnect did.
      const syncDocSpy = vi.spyOn(restSync as any, 'syncDoc').mockResolvedValue(undefined);
      restSync['_handleDocChange']('doc1');
      expect(syncDocSpy).not.toHaveBeenCalled();

      // connect() re-arms the intent: sends flow again with no stream event needed.
      await restSync.connect();
      restSync['_handleDocChange']('doc1');
      expect(syncDocSpy).toHaveBeenCalledWith('doc1');
    });

    it('REST stream-drop events preserve retry state, error dedup, and global status', () => {
      const { restSync } = makeRestSync();
      restSync['updateState']({ connected: true, syncStatus: 'synced' });
      (restSync as any)._surfacedSyncErrors.add('doc1');
      (restSync as any)._syncRetryAttempts.set('doc1', 2);

      // The transport retries the stream forever (~30s backoff) and emits 'error' on
      // every failed attempt — this branch must not wipe sync state on that cadence.
      restSync['_handleConnectionChange']('error');

      expect(restSync.state.syncStatus).toBe('synced'); // no unsynced↔synced flap
      expect((restSync as any)._surfacedSyncErrors.has('doc1')).toBe(true); // no telemetry re-drip
      expect((restSync as any)._syncRetryAttempts.get('doc1')).toBe(2);

      // A genuine reconnect starts a fresh surfacing session: ladders drop so a
      // still-failing doc may surface once more while syncAllKnownDocs re-attempts all.
      restSync['_handleConnectionChange']('connected');
      expect((restSync as any)._surfacedSyncErrors.size).toBe(0);

      // WS drops still wipe, exactly as before — sends are blocked there.
      sync['updateState']({ connected: true, syncStatus: 'synced' });
      (sync as any)._surfacedSyncErrors.add('doc1');
      sync['_handleConnectionChange']('error');
      expect(sync.state.syncStatus).toBe('unsynced');
      expect((sync as any)._surfacedSyncErrors.size).toBe(0);
    });
  });
});
