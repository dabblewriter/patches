import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleOfflineSessionsAndBatches } from '../../../../src/algorithms/ot/server/handleOfflineSessionsAndBatches';
import type { OTStoreBackend } from '../../../../src/server/types';
import type { Change } from '../../../../src/types';

describe('handleOfflineSessionsAndBatches', () => {
  let mockStore: OTStoreBackend;
  const sessionTimeoutMillis = 300000; // 5 minutes

  const createChange = (id: string, rev: number, createdAtMs: number): Change => ({
    id,
    rev,
    baseRev: rev - 1,
    ops: [{ op: 'add', path: `/change-${id}`, value: `data-${id}` }],
    createdAt: createdAtMs,
    committedAt: Date.now(),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockStore = {
      createVersion: vi.fn(),
      listVersions: vi.fn().mockResolvedValue([]),
      // The parent lookup bounds itself by the committed head; keep it past every test rev.
      getCurrentRev: vi.fn().mockResolvedValue(100),
    } as any;
  });

  it('should call store.createVersion for a single session of changes', async () => {
    const changes = [createChange('1', 6, 1000), createChange('2', 7, 1100)];

    await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch');

    expect(mockStore.createVersion).toHaveBeenCalledTimes(1);
    expect(mockStore.createVersion).toHaveBeenCalledWith(
      'doc1',
      expect.objectContaining({
        origin: 'offline-branch',
        startRev: 6,
        endRev: 7,
        startedAt: 1000,
        endedAt: 1100,
      }),
      changes
    );
  });

  it('should call store.createVersion per session when there are gaps', async () => {
    const changes = [
      createChange('1', 6, 1000),
      createChange('2', 7, 1100),
      createChange('3', 8, 400000), // Large gap - new session
      createChange('4', 9, 400100),
    ];

    await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch');

    expect(mockStore.createVersion).toHaveBeenCalledTimes(2);
    expect(mockStore.createVersion).toHaveBeenNthCalledWith(
      1,
      'doc1',
      expect.objectContaining({
        origin: 'offline-branch',
        startRev: 6,
        endRev: 7,
        startedAt: 1000,
        endedAt: 1100,
      }),
      [changes[0], changes[1]]
    );
    expect(mockStore.createVersion).toHaveBeenNthCalledWith(
      2,
      'doc1',
      expect.objectContaining({
        origin: 'offline-branch',
        startRev: 8,
        endRev: 9,
        startedAt: 400000,
        endedAt: 400100,
      }),
      [changes[2], changes[3]]
    );
  });

  it('should handle single change', async () => {
    const changes = [createChange('1', 6, 1000)];

    await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch');

    expect(mockStore.createVersion).toHaveBeenCalledTimes(1);
    expect(mockStore.createVersion).toHaveBeenCalledWith(
      'doc1',
      expect.objectContaining({
        origin: 'offline-branch',
        startRev: 6,
        endRev: 6,
        startedAt: 1000,
        endedAt: 1000,
      }),
      [changes[0]]
    );
  });

  it('should detect three sessions with two gaps', async () => {
    const changes = [
      createChange('1', 6, 1000),
      createChange('2', 7, 400000), // Gap 1
      createChange('3', 8, 800000), // Gap 2
    ];

    await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch');

    expect(mockStore.createVersion).toHaveBeenCalledTimes(3);
    expect(mockStore.createVersion).toHaveBeenNthCalledWith(
      1,
      'doc1',
      expect.objectContaining({ startRev: 6, endRev: 6, startedAt: 1000, endedAt: 1000 }),
      [changes[0]]
    );
    expect(mockStore.createVersion).toHaveBeenNthCalledWith(
      2,
      'doc1',
      expect.objectContaining({ startRev: 7, endRev: 7, startedAt: 400000, endedAt: 400000 }),
      [changes[1]]
    );
    expect(mockStore.createVersion).toHaveBeenNthCalledWith(
      3,
      'doc1',
      expect.objectContaining({ startRev: 8, endRev: 8, startedAt: 800000, endedAt: 800000 }),
      [changes[2]]
    );
  });

  it('should set parentId from last main version on first session', async () => {
    const changes = [createChange('1', 6, 1000), createChange('2', 7, 1100)];
    const mainVersion = { id: 'main-v1', endRev: 5, origin: 'main' };

    vi.mocked(mockStore.listVersions).mockResolvedValue([mainVersion] as any);

    await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch');

    expect(mockStore.listVersions).toHaveBeenCalledWith('doc1', {
      limit: 1,
      reverse: true,
      startAfter: 6, // findLatestMainVersion's upperBound + 1, i.e. firstRev when the head is past it
      origin: 'main',
      orderBy: 'endRev',
    });

    expect(mockStore.createVersion).toHaveBeenCalledWith(
      'doc1',
      expect.objectContaining({ parentId: 'main-v1' }),
      changes
    );
  });

  it('should set undefined parentId when no main version exists', async () => {
    const changes = [createChange('1', 6, 1000)];

    // No main versions found
    vi.mocked(mockStore.listVersions).mockResolvedValue([]);

    await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch');

    // parentId should not be set (undefined is not included in objectContaining)
    expect(mockStore.createVersion).toHaveBeenCalledWith(
      'doc1',
      expect.not.objectContaining({ parentId: expect.anything() }),
      changes
    );
  });

  it('should set parentId from last main version when origin is main', async () => {
    const changes = [createChange('1', 6, 1000)];
    const mainVersion = { id: 'main-v1', endRev: 5, origin: 'main' };

    vi.mocked(mockStore.listVersions).mockResolvedValue([mainVersion] as any);

    await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'main');

    expect(mockStore.createVersion).toHaveBeenCalledWith(
      'doc1',
      expect.objectContaining({ origin: 'main', parentId: 'main-v1' }),
      changes
    );
  });

  // DAB-1263 — with server time given, a trailing session that is still live may be one piece of
  // a larger upload, so it is left for the regular versioning to close.
  describe('with server time', () => {
    it('leaves a live single session unversioned', async () => {
      const now = 10_000_000;
      const changes = [createChange('1', 6, now - 2000), createChange('2', 7, now - 1000)];

      await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'main', now);

      expect(mockStore.createVersion).not.toHaveBeenCalled();
    });

    it('seals closed offline sessions and leaves the live tail open', async () => {
      const now = 10_000_000;
      const changes = [
        createChange('1', 6, 1000),
        createChange('2', 7, 1100),
        createChange('3', 8, now - 1000), // gap, and within the timeout of now
      ];

      await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch', now);

      expect(mockStore.createVersion).toHaveBeenCalledTimes(1);
      expect(mockStore.createVersion).toHaveBeenCalledWith(
        'doc1',
        expect.objectContaining({ startRev: 6, endRev: 7 }),
        [changes[0], changes[1]]
      );
    });

    it('leaves an old trailing session open when it belongs to a batch upload', async () => {
      // Split pieces keep the original change's createdAt, so an offline-made piece is old here
      // and its upload may still continue in the next request.
      const now = 10_000_000;
      const changes = [
        { ...createChange('1', 6, 1000), batchId: 'b1' },
        { ...createChange('2', 7, 1100), batchId: 'b1' },
      ];

      await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch', now);

      expect(mockStore.createVersion).not.toHaveBeenCalled();
    });

    it('still seals a trailing session that is older than the timeout', async () => {
      const now = 10_000_000;
      const changes = [createChange('1', 6, 1000), createChange('2', 7, 1100)];

      await handleOfflineSessionsAndBatches(mockStore, sessionTimeoutMillis, 'doc1', changes, 'offline-branch', now);

      expect(mockStore.createVersion).toHaveBeenCalledTimes(1);
    });
  });
});
