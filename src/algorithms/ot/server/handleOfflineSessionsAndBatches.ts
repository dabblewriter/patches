import type { OTStoreBackend } from '../../../server/types.js';
import type { Change } from '../../../types.js';
import { createVersion } from './createVersion.js';
import { findLatestMainVersion } from './getSnapshotAtRevision.js';

/**
 * Handles offline/large batch versioning logic for multi-batch uploads.
 *
 * Detects session boundaries from timestamps and creates versions for each session.
 * Changes are never collapsed — they're preserved individually.
 *
 * Each session version gets a `parentId` linking it to the preceding version:
 * - Session 1's parent: the last main-timeline version before the batch's first change
 * - Session N's parent (N > 1): the immediately preceding session's version
 *
 * @param store Store backend for version creation
 * @param sessionTimeoutMillis Timeout for detecting session boundaries
 * @param docId Document ID
 * @param changes The incoming changes
 * @param origin The origin for version metadata
 * @param now Server time. When given, the trailing session is left unversioned if it belongs to
 *   a `batchId` upload or is still within the session timeout of `now`: either way the request
 *   that brought it may be one piece of a larger upload (a split change, a multi-batch flush)
 *   whose later pieces have not landed yet. Sealing it here would version a half-applied upload —
 *   a torn snapshot that reads as data loss in Version History (DAB-1263). Recency alone can't
 *   tell: every piece of a split change keeps the original's `createdAt`, so a change made offline
 *   looks old in every request. The regular session-gap / change-count versioning in
 *   `commitChanges` picks the tail up once the upload is complete. Omit to seal every session
 *   (historical imports, whose timestamps are not compared against server time).
 */
export async function handleOfflineSessionsAndBatches(
  store: OTStoreBackend,
  sessionTimeoutMillis: number,
  docId: string,
  changes: Change[],
  origin: 'main' | 'offline-branch' = 'offline-branch',
  now?: number
) {
  // Find the last main version at or before the batch's first change to use as the initial
  // parent. This anchors the session chain to the main timeline; unanchored, the first
  // session's state build replays the doc from rev 1.
  let parentId: string | undefined;
  if (changes.length > 0) {
    const firstRev = changes[0].rev;
    parentId = (await findLatestMainVersion(store, docId, firstRev - 1))?.id;
  }

  let sessionStartIndex = 0;

  for (let i = 1; i <= changes.length; i++) {
    const isLastChange = i === changes.length;
    const timeDiff = isLastChange ? Infinity : changes[i].createdAt - changes[i - 1].createdAt;

    // A trailing session that may continue in a later request stays open for the regular
    // versioning to close.
    if (isLastChange && now !== undefined) {
      const tail = changes[i - 1];
      if (tail.batchId || now - tail.createdAt <= sessionTimeoutMillis) break;
    }

    // Session boundary: gap exceeds timeout or we've processed all changes
    if (timeDiff > sessionTimeoutMillis || isLastChange) {
      const sessionChanges = changes.slice(sessionStartIndex, i);
      if (sessionChanges.length > 0) {
        const version = await createVersion(store, docId, sessionChanges, { origin, parentId });
        parentId = version?.id; // Each subsequent session's parent is the prior session
        sessionStartIndex = i;
      }
    }
  }
}
