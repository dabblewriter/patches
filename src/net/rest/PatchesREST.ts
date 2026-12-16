import { createId } from 'crypto-id';
import { signal, type Unsubscriber } from 'easy-signal';
import type {
  Branch,
  Change,
  ChangeInput,
  CommitChangesOptions,
  DeleteDocOptions,
  CreateBranchMetadata,
  EditableBranchMetadata,
  EditableVersionMetadata,
  ListVersionsOptions,
  PatchesSnapshot,
  PatchesState,
  VersionMetadata,
} from '../../types.js';
import { NetworkError, StatusError } from '../error.js';
import type { PatchesConnection } from '../PatchesConnection.js';
import type { ConnectionState } from '../protocol/types.js';
import { onlineState } from '../websocket/onlineState.js';
import { normalizeIds } from './utils.js';

/** Total time allowed for a mutating request, response body included. */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Longest a GET may go without receiving anything (response headers or a body chunk). Reads
 * have no total limit: a snapshot can be megabytes, and cutting off a slow download that is
 * still arriving only makes the retry start again from zero, so it never completes.
 */
const READ_IDLE_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 30_000;
/**
 * If no SSE frame (a committed-change/signal/resync event OR the server's periodic
 * `heartbeat` event) arrives within this window, the watchdog treats the stream as
 * half-open and forces a reconnect. A half-open EventSource can stay `connected`
 * forever without ever firing `onerror`, silently freezing the client.
 *
 * INVARIANT: this must be >= ~2x the server's `heartbeatIntervalMs` (SSEServer default
 * 30s) plus margin for jitter/proxies, so a single dropped/late heartbeat on a healthy
 * idle stream never false-fires the watchdog. The server interval is configurable and
 * lives in a different module (no shared constant); if it is ever raised above ~37s,
 * raise this in step.
 */
const LIVENESS_TIMEOUT_MS = 75_000;
/** How often the liveness watchdog checks for a stalled stream. */
const LIVENESS_CHECK_MS = 15_000;
/** Initial reconnect backoff after a fatal error / watchdog teardown. */
const INITIAL_RECONNECT_BACKOFF_MS = 1_000;
/** Cap on the exponential reconnect backoff. */
const MAX_RECONNECT_BACKOFF_MS = 30_000;
/** Max characters of a malformed SSE payload included in the surfaced error message. */
const MALFORMED_EVENT_SNIPPET_CHARS = 200;
/**
 * Total attempts for a subscribe whose response registered nothing. On a
 * multi-instance server without subscribe routing, a POST that lands on an
 * instance that doesn't own this client's event stream silently registers
 * nothing and returns an empty list — indistinguishable from every docId being
 * denied. Each retry re-rolls the load balancer, so a small budget recovers
 * most misdirected subscribes while an all-denied response stays cheap.
 */
const SUBSCRIBE_MAX_ATTEMPTS = 4;
/** Base delay between subscribe attempts; doubles each retry (500ms, 1s, 2s). */
const SUBSCRIBE_RETRY_BASE_DELAY_MS = 500;

/**
 * Options for creating a PatchesREST instance.
 */
export interface PatchesRESTOptions {
  /**
   * Explicit client ID. If not provided, a random id is generated per instance.
   * Sent as a `clientId` query parameter on mutating requests so the server can
   * exclude this client from SSE notifications about its own commits/deletes, so
   * it must be unique per live connection: two connected clients sharing an id
   * would each be excluded from the other's changes.
   */
  clientId?: string;

  /** Static headers added to every fetch request (e.g. Authorization). */
  headers?: Record<string, string>;

  /**
   * Dynamic header provider called before every fetch request. Useful for token refresh.
   * Merged on top of static headers (same-name keys override).
   */
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;

  /**
   * Authorize the event stream with a per-client token. A clientId is not a secret (presence
   * rosters broadcast it), and an EventSource can't send an `Authorization` header, so a
   * server can't tell who opened `/events/:clientId` from the request alone. When true,
   * every stream open first POSTs `/events/:clientId/token` — an ordinary authenticated
   * request with this client's headers and credentials, answered `{ token }` — and opens
   * `/events/:clientId?token=…`. The browser's native auto-reconnect reuses that URL, so the
   * server must keep a token valid while it is in use; when it refuses one (any non-200
   * makes the EventSource fatal), the backoff rebuild below mints again. A failed mint
   * fails the open the same way a failed stream does: `error`, then a backoff reconnect.
   * A 404 from the mint (a server without stream tokens) opens the stream tokenless.
   */
  streamToken?: boolean;
}

/**
 * Client for the Patches real-time collaboration service using SSE + REST.
 *
 * Uses Server-Sent Events for receiving other clients' changes and HTTP/fetch
 * for sending changes. Drop-in replacement for PatchesWebSocket when paired
 * with PatchesSync.
 */
export class PatchesREST implements PatchesConnection {
  /**
   * Sends are independent fetches — only server→client pushes ride the SSE stream, so
   * commits and reads keep working while the stream is down (see PatchesConnection).
   */
  readonly sendRequiresStream = false;

  /** The client ID used for SSE connection and subscription management. */
  readonly clientId: string;
  /**
   * `clientId` percent-encoded for URLs. Every carrier — the `/events/`,
   * `/subscriptions/`, and `/signal/` paths and the mutation query param —
   * must use the same encoding: the server keys the SSE stream on the decoded
   * path id and excludes the sender by exact match against the decoded query
   * id, so an asymmetry (e.g. a raw `#` truncating the path) would silently
   * break sender exclusion for caller-supplied ids.
   */
  private readonly _encodedClientId: string;

  // --- Public Signals ---

  readonly onStateChange = signal<(state: ConnectionState) => void>();
  readonly onChangesCommitted = signal<(docId: string, changes: Change[], options?: CommitChangesOptions) => void>();
  readonly onDocDeleted = signal<(docId: string) => void>();
  /**
   * Emits raw JSON-RPC strings received over the multiplexed `signal` SSE channel.
   * Used by `PatchesRESTSignalingTransport` to drive `WebRTCTransport`'s signaling.
   */
  readonly onSignal = signal<(raw: string) => void>();
  /**
   * Emits transport-level errors that don't reject a specific request — currently a
   * malformed server-pushed SSE event (unparseable JSON or wrong shape) that had to be
   * dropped. PatchesSync forwards these to its own onError so they reach app telemetry;
   * a dropped `changesCommitted` event otherwise means silently missed changes until the
   * next event opens a rev gap or a reconnect resync catches up.
   */
  readonly onError = signal<(error: Error) => void>();
  /**
   * Emits when the server refuses this clientId because it belongs to another user
   * (403 with `data.code === 'CLIENT_ID_IN_USE'`). Retrying with the same id can never
   * succeed, so an app that persists its clientId should drop it and use a fresh one
   * (a new PatchesREST) — otherwise subscribes and stream opens keep failing. Emitted
   * once per refused request; the request still rejects as usual. A refused stream-token
   * mint is not retried: the stream stays down (state `error`) until the app reconnects
   * with another id.
   */
  readonly onClientIdRejected = signal<(clientId: string) => void>();

  private _url: string;
  private _state: ConnectionState = 'disconnected';
  private eventSource: EventSource | null = null;
  private options: PatchesRESTOptions;
  private shouldBeConnected = false;
  private onlineUnsubscriber: Unsubscriber | null = null;
  /** Timestamp (ms) of the last SSE frame received (event or heartbeat). 0 until first open. */
  private _lastEventAt = 0;
  /** The cursor the current stream carries; the resume cursor (see `lastEventId`). */
  private _lastEventId: string | undefined;
  /** Whether the server replayed into the currently open stream (see `resumedStream`). */
  private _streamResumed = false;
  /** Opaque info from the server's `connected` frame (e.g. version); undefined until connected. */
  private _serverInfo: unknown;
  /** Interval handle for the half-open-stream watchdog; null while not connected. */
  private livenessTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  /** In-flight stream-token mint + open (see `streamToken`); null when none. */
  private _opening: Promise<void> | null = null;
  /** Pending reconnect attempt scheduled after a fatal error / teardown; null when none. */
  private reconnectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  /** Current exponential reconnect backoff (ms); reset on a successful open. */
  private reconnectBackoff = INITIAL_RECONNECT_BACKOFF_MS;

  constructor(url: string, options?: PatchesRESTOptions) {
    this._url = url.replace(/\/$/, ''); // Strip trailing slash
    this.options = options ?? {};

    // Per-instance, never persisted: sessionStorage survives Duplicate Tab, and
    // two live clients sharing an id would miss each other's changes.
    this.clientId = this.options.clientId ?? createId(22);
    this._encodedClientId = encodeURIComponent(this.clientId);
  }

  // --- URL ---

  get url(): string {
    return this._url;
  }

  set url(url: string) {
    this._url = url.replace(/\/$/, '');
  }

  // --- Connection State ---

  /**
   * The resume cursor of the current stream: the id of the last id-bearing SSE frame
   * received, or the cursor `connect()` was opened with until the first frame arrives.
   * The server's `connected` anchor frame sets it at stream start, so a client holds
   * a cursor even before any change arrives. Undefined on a cold stream before its
   * anchor; a cold `connect()` clears it (the previous stream's id is not this one's).
   */
  get lastEventId(): string | undefined {
    return this._lastEventId;
  }

  /**
   * Opaque payload the server sent on the `connected` frame (e.g. its version), or
   * undefined before the stream connects. Informational — the resume cursor, not
   * this, is what the sync layer depends on.
   */
  get serverInfo(): unknown {
    return this._serverInfo;
  }

  /**
   * Whether the server replayed into the currently open stream — i.e. it opened with a
   * cursor: a caller-supplied `lastEventId`, the `Last-Event-ID` header the browser sends
   * on its own auto-reconnect, or the cursor this transport's backoff rebuild carries.
   * Derived on every `onopen` from the cursor held at that moment, and reset to false on
   * a cold open and on a server `resync` re-anchor — so it always reflects the live
   * stream, never a stale intent. See {@link PatchesConnection.resumedStream}.
   */
  get resumedStream(): boolean {
    return this._streamResumed;
  }

  /** Current connection state of the underlying SSE stream. */
  get state(): ConnectionState {
    return this._state;
  }

  // --- Connection Lifecycle ---

  connect(lastEventId?: string): Promise<void> {
    this.shouldBeConnected = true;
    this._ensureOnlineOfflineListeners();

    if (onlineState.isOffline) {
      // Defer until online: the online listener reconnects with the cursor held here, so
      // a caller's cursor survives the wait. Nothing live is overwritten — going offline
      // already tore any stream down. Seed only, never clear: no stream opens on this
      // path, so there is no `onopen` for a stale id to mislead (that is what the cold
      // open below guards), while clearing would throw away the cursor the online
      // listener resumes from — a bare `connect()` during an offline spell would silently
      // cold-sync the whole fleet on reconnect, the herd DAB-941 exists to remove.
      if (lastEventId) this._lastEventId = lastEventId;
      return Promise.resolve();
    }

    if (this.eventSource) {
      return Promise.resolve(); // Already connected or connecting
    }
    if (this._opening) return this._opening; // Minting this open's stream token

    this._setState('connecting');

    // EventSource cannot set a `Last-Event-ID` request header on a freshly
    // constructed instance (the browser only sends it on its own auto-reconnect),
    // so a caller-supplied resume cursor rides as a query param the server reads
    // as a `Last-Event-ID` equivalent. `_lastEventId` becomes exactly the cursor this
    // stream carries: seeded from the caller so a resume that yields no frames before
    // the next hand-off still carries it forward, and cleared on a cold open so a
    // previous stream's id can't pose as one the server replayed from (`onopen` derives
    // `resumedStream` from it). The already-connected path returns above without
    // opening, so it touches neither.
    this._lastEventId = lastEventId || undefined;
    this._streamResumed = false;
    if (!this.options.streamToken) return this._openStream(lastEventId);

    // Each settle first checks this mint still owns the open. `disconnect()` drops
    // `_opening`, so a mint that outlives a disconnect can't open a stream for a later
    // `connect()` with its own (stale) cursor and headers. Going offline mid-mint opens
    // nothing either, and schedules nothing: the online listener reconnects with the
    // cursor seeded above, exactly as it would had the open not been minting.
    const opening = this._fetchStreamToken().then(
      token => {
        if (this._opening !== opening) return; // Superseded: disconnected while minting.
        this._opening = null;
        if (!this.shouldBeConnected || this.eventSource) return;
        if (onlineState.isOffline) return this._setState('disconnected');
        return this._openStream(lastEventId, token);
      },
      err => {
        if (this._opening !== opening) return;
        this._opening = null;
        if (!this.shouldBeConnected) return;
        if (onlineState.isOffline) return this._setState('disconnected');
        this._setState('error');
        // The id belongs to another user (onClientIdRejected has fired): a retry with it
        // can never succeed, so stop here rather than re-POST every backoff step. The app
        // recovers by swapping in a PatchesREST with a fresh clientId.
        if (!isClientIdRejection(err)) this._scheduleReconnect();
        throw err;
      }
    );
    this._opening = opening;
    return opening;
  }

  /**
   * Mint this client's stream token (see `streamToken`). Undefined when the server has no
   * mint route (404) — a server that predates stream tokens doesn't check them either, so
   * the stream opens tokenless rather than never opening. This keeps the client safe to
   * ship ahead of (or roll back behind) the server; a server that enforces tokens serves
   * the route, so the fallback can't be used to skip its check.
   */
  private async _fetchStreamToken(): Promise<string | undefined> {
    let result: any;
    try {
      result = await this._fetch(`/events/${this._encodedClientId}/token`, { method: 'POST' });
    } catch (err) {
      if (err instanceof StatusError && err.code === 404) return undefined;
      throw err;
    }
    const token = result?.token;
    if (typeof token !== 'string' || !token) throw new Error('Stream token response had no token');
    return token;
  }

  /** Open the EventSource; the tail of `connect()`. */
  private _openStream(lastEventId: string | undefined, token?: string): Promise<void> {
    const params: string[] = [];
    if (token) params.push(`token=${encodeURIComponent(token)}`);
    if (lastEventId) params.push(`lastEventId=${encodeURIComponent(lastEventId)}`);
    const query = params.length ? `?${params.join('&')}` : '';

    return new Promise<void>((resolve, reject) => {
      const es = new EventSource(`${this._url}/events/${this._encodedClientId}${query}`);
      this.eventSource = es;
      let settled = false;

      // Hard timeout for the initial handshake. EventSource has no built-in
      // connect timeout: a reachable-but-unresponsive server can leave the
      // promise pending until the browser's TCP timeout (~minutes). Fail fast
      // so callers can fall back to the offline path.
      const timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.eventSource === es) this._teardownStream();
        else es.close();
        this._setState('error');
        this._scheduleReconnect();
        reject(new Error('SSE connection timed out'));
      }, CONNECT_TIMEOUT_MS);

      es.onopen = () => {
        // Fires on the initial open AND on every browser-native auto-reconnect (same
        // EventSource, no `connect()` call). Either way the server got this stream's
        // cursor if there is one — the query param on the initial open, the
        // `Last-Event-ID` header the browser sends on its own reconnect — and replayed
        // from it, so the stream is resumed exactly when a cursor is held (DAB-941). A
        // cursor the server can't verify comes back as a `resync` frame, which clears
        // this again.
        this._streamResumed = this._lastEventId !== undefined;
        // A healthy open clears any pending reconnect and resets the backoff.
        this._cancelReconnect();
        this.reconnectBackoff = INITIAL_RECONNECT_BACKOFF_MS;
        this._noteTraffic();
        this._startLivenessWatchdog();
        this._setState('connected');
        if (!settled) {
          settled = true;
          globalThis.clearTimeout(timer);
          resolve();
        }
      };

      es.onerror = () => {
        if (!settled) {
          // First error during initial connection — reject the promise so the caller knows
          // this attempt failed, but tear the dead stream down and schedule a backoff
          // reconnect so the transport keeps trying on its own (mirrors WebSocketTransport,
          // which reconnects after an initial failure too). Without the teardown a CLOSED
          // EventSource would linger and the next connect() would no-op on it.
          settled = true;
          globalThis.clearTimeout(timer);
          this._teardownStream();
          this._setState('error');
          this._scheduleReconnect();
          reject(new Error('SSE connection failed'));
          return;
        }
        // Post-handshake error.
        if (es.readyState === EventSource.CLOSED) {
          // Fatal: the browser has given up and will NOT auto-reconnect (e.g. the
          // auto-reconnect attempt got a non-retryable response). Left untouched the
          // stream sits dead while `connect()` no-ops on the still-non-null eventSource,
          // so the client silently stops converging (the "stuck on connecting" hole).
          // Tear it down, surface 'error', and schedule a backoff reconnect to rebuild.
          this._teardownStream();
          this._setState('error');
          this._scheduleReconnect();
        } else if (this._state === 'connected') {
          // Transient drop — the browser is auto-reconnecting (readyState CONNECTING).
          this._setState('disconnected');
          this._setState('connecting');
        }
      };

      // Listen for typed server events. Every frame also bumps the liveness clock.
      // A malformed event (unparseable JSON or wrong shape) is dropped but surfaced via
      // onError — never silently ignored, since a dropped `changesCommitted` means this
      // client misses committed changes with zero signal. The stream itself stays up:
      // one bad frame doesn't invalidate the connection, and a missed changes event is
      // recovered by the next event's rev gap (MissingChangesError → syncDoc) or a
      // reconnect resync.
      es.addEventListener('changesCommitted', (e: MessageEvent) => {
        this._noteTraffic();
        if (e.lastEventId) this._lastEventId = e.lastEventId;
        let parsed: { docId?: unknown; changes?: unknown; options?: CommitChangesOptions };
        try {
          parsed = JSON.parse(e.data) ?? {};
        } catch (err) {
          this._reportMalformedEvent('changesCommitted', e.data, err);
          return;
        }
        const { docId, changes, options } = parsed;
        if (typeof docId !== 'string' || !Array.isArray(changes)) {
          this._reportMalformedEvent(
            'changesCommitted',
            e.data,
            new Error('expected shape { docId: string, changes: Change[] }')
          );
          return;
        }
        this.onChangesCommitted.emit(docId, changes, options);
      });

      es.addEventListener('docDeleted', (e: MessageEvent) => {
        this._noteTraffic();
        if (e.lastEventId) this._lastEventId = e.lastEventId;
        let parsed: { docId?: unknown };
        try {
          parsed = JSON.parse(e.data) ?? {};
        } catch (err) {
          this._reportMalformedEvent('docDeleted', e.data, err);
          return;
        }
        const { docId } = parsed;
        if (typeof docId !== 'string') {
          this._reportMalformedEvent('docDeleted', e.data, new Error('expected shape { docId: string }'));
          return;
        }
        this.onDocDeleted.emit(docId);
      });

      es.addEventListener('signal', (e: MessageEvent) => {
        this._noteTraffic();
        this.onSignal.emit(e.data);
      });

      es.addEventListener('connected', (e: MessageEvent) => {
        this._noteTraffic();
        // The server's anchor frame at stream start. Its id is our resume cursor
        // even before any change arrives, so a cross-tab successor can resume from
        // it (see `lastEventId`). Data is opaque server info — surfaced, not required.
        if (e.lastEventId) this._lastEventId = e.lastEventId;
        if (e.data) {
          try {
            this._serverInfo = JSON.parse(e.data);
          } catch {
            // Non-JSON server info isn't worth surfacing; the cursor is what matters.
          }
        }
      });

      es.addEventListener('resync', (e: MessageEvent) => {
        this._noteTraffic();
        if (!this.shouldBeConnected) return;
        // Adopt the server's re-anchor id: a pup `resync` rides a freshly minted
        // marker id, moving our cursor into the store's current id space so the
        // NEXT reconnect verifies from here instead of resyncing again. EventSource
        // carries the last-seen id on every frame's `lastEventId` (it persists across
        // frames per the SSE spec), so an id-less resync leaves the cursor at the last
        // real id rather than clearing it — harmless: the next connect's `connected`
        // anchor overwrites it with a verified-current cursor either way.
        if (e.lastEventId) this._lastEventId = e.lastEventId;
        // Server's buffer expired — trigger a full re-sync by cycling state.
        // PatchesSync listens to onStateChange and calls syncAllKnownDocs on 'connected'.
        // Clear the resume flag first: the re-anchor is a cold catch-up, not a replay, so
        // the 'connected' re-emit below must drive a full sync, not a resume pass.
        this._streamResumed = false;
        this._setState('disconnected');
        this._setState('connected');
      });

      // Server's periodic keep-alive. Carries no payload — its only job is to prove the
      // stream is still live so the watchdog doesn't tear down a healthy-but-idle connection.
      es.addEventListener('heartbeat', () => this._noteTraffic());
    });
  }

  disconnect(): void {
    this.shouldBeConnected = false;
    this._opening = null; // An in-flight mint is now superseded (see connect()).
    this._removeOnlineOfflineListeners();
    this._cancelReconnect();
    this._teardownStream();
    // No stream is open, so nothing was replayed into one: `resumedStream` describes the
    // live stream and must not keep answering for the torn-down one. `_lastEventId`
    // deliberately survives — it is the hand-off cursor a caller reads across a stand-down,
    // and the next open decides for itself (a cold `connect()` clears it).
    this._streamResumed = false;
    this._setState('disconnected');
  }

  // --- PatchesAPI: Subscriptions ---

  /**
   * Subscribe to server events for the given doc IDs. Returns the requested
   * ids the server registered (ids denied by authorization are excluded).
   *
   * Failure handling exists for the multi-instance hazard: subscriptions are
   * registered against the instance holding this client's event stream, and a
   * POST that lands elsewhere can register nothing.
   *
   * The response accounts for an id when it appears in `docIds` (registered)
   * or in the optional `denied` array (authoritatively refused by access
   * control). An id in NEITHER means "unknown, safe to retry" — the server's
   * access check failed transiently, or the POST was misdirected. Unaccounted
   * ids are retried (only those ids) up to {@link SUBSCRIBE_MAX_ATTEMPTS}
   * total attempts — each POST re-rolls the load balancer. Exhaustion rejects
   * with a `SubscribeIncompleteError`; like any other request-scoped error it
   * is NOT also emitted on {@link onError} (the consumer's catch is the single
   * telemetry channel). Live updates are silently missing in this state, which
   * is otherwise invisible (commits and reads still succeed).
   *
   * A server verdict that NO instance holds a stream for this client (status
   * error with `data.code === 'UNKNOWN_CLIENT'`) is retried the same way, then
   * treated as a dead stream: tear down + schedule reconnect (the fresh
   * 'connected' state drives the consumer's full re-subscribe) and reject —
   * unless the stream this subscribe was issued against has already been
   * replaced, in which case the verdict is stale and the fresh stream is left
   * alone.
   */
  async subscribe(ids: string | string[]): Promise<string[]> {
    const requested = [...new Set(normalizeIds(ids))];
    if (requested.length === 0) return [];

    // The stream this subscribe belongs to. Overlapping subscribes are routine
    // (resync and newly-tracked docs), so an exhausted UNKNOWN_CLIENT below
    // must not tear down a stream rebuilt after this call started.
    const es = this.eventSource;

    const registered = new Set<string>();
    const accounted = new Set<string>();
    let missing = requested;
    let unknownClient: Error | null = null;
    for (let attempt = 1; attempt <= SUBSCRIBE_MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        await new Promise(resolve =>
          globalThis.setTimeout(resolve, SUBSCRIBE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 2))
        );
        // Deliberately disconnected (or offline) while waiting to retry — the
        // stream these subscriptions target is gone, so stop quietly.
        if (!this.shouldBeConnected || onlineState.isOffline) return requested.filter(id => registered.has(id));
      }
      let result: { docIds?: unknown; denied?: unknown };
      try {
        result = await this._fetch(`/subscriptions/${this._encodedClientId}`, {
          method: 'POST',
          body: { docIds: missing },
        });
      } catch (err) {
        if (err instanceof StatusError && err.data?.code === 'UNKNOWN_CLIENT') {
          // The server says no instance owns a stream for our clientId. Retry —
          // right after a (re)connect this can be the server's stream registry
          // catching up — and only give up on the stream below once exhausted.
          unknownClient = err;
          continue;
        }
        throw err;
      }
      unknownClient = null;
      const docIds = Array.isArray(result?.docIds) ? (result.docIds as string[]) : [];
      const denied = Array.isArray(result?.denied) ? (result.denied as string[]) : [];
      for (const id of docIds) {
        registered.add(id);
        accounted.add(id);
      }
      for (const id of denied) accounted.add(id);
      // Completeness is set membership, never counts: an id is settled only
      // when the server put it in `docIds` or `denied`. `denied: []` accounts
      // for nothing, and an old server that never sends `denied` leaves every
      // non-registered id unaccounted — both retry naturally. An all-denied
      // response is complete: authoritative, no retry, no error.
      missing = missing.filter(id => !accounted.has(id));
      if (missing.length === 0) return requested.filter(id => registered.has(id));
    }

    if (unknownClient) {
      // Authoritative: our stream is gone server-side (stale/half-open here).
      // Rebuild it — the consumer re-subscribes everything on 'connected' —
      // but only if it is still the stream this subscribe was issued against;
      // a replacement built mid-retry is healthy and must be left alone.
      if (this.shouldBeConnected && this.eventSource === es) {
        this._teardownStream();
        this._setState('error');
        this._scheduleReconnect();
      }
      throw unknownClient;
    }
    const error = new Error(
      `Subscribe left ${missing.length} of ${requested.length} requested documents unaccounted for after ${SUBSCRIBE_MAX_ATTEMPTS} attempts`
    );
    error.name = 'SubscribeIncompleteError';
    throw error;
  }

  async unsubscribe(ids: string | string[]): Promise<void> {
    await this._fetch(`/subscriptions/${this._encodedClientId}`, {
      method: 'DELETE',
      body: { docIds: normalizeIds(ids) },
    });
  }

  // --- PatchesAPI: Documents ---

  async getDoc<T = any>(docId: string): Promise<PatchesState<T>> {
    return this._fetch(`/docs/${docId}`);
  }

  async getChangesSince(docId: string, rev: number): Promise<Change[]> {
    return this._fetch(`/docs/${docId}/_changes?since=${rev}`);
  }

  async commitChanges(
    docId: string,
    changes: ChangeInput[],
    options?: CommitChangesOptions
  ): Promise<{ changes: Change[]; docReloadRequired?: true }> {
    return this._fetch(`/docs/${docId}/_changes`, {
      method: 'POST',
      body: { changes, options },
    });
  }

  async deleteDoc(docId: string, _options?: DeleteDocOptions): Promise<void> {
    await this._fetch(`/docs/${docId}`, { method: 'DELETE' });
  }

  // --- PatchesAPI: Versions ---

  async createVersion(docId: string, metadata: EditableVersionMetadata): Promise<string> {
    return this._fetch(`/docs/${docId}/_versions`, {
      method: 'POST',
      body: metadata,
    });
  }

  async listVersions(docId: string, options?: ListVersionsOptions): Promise<VersionMetadata[]> {
    const params = options ? `?${new URLSearchParams(options as Record<string, string>)}` : '';
    return this._fetch(`/docs/${docId}/_versions${params}`);
  }

  async getVersionState(docId: string, versionId: string): Promise<PatchesSnapshot> {
    return this._fetch(`/docs/${docId}/_versions/${encodeURIComponent(versionId)}`);
  }

  async getVersionChanges(docId: string, versionId: string): Promise<Change[]> {
    return this._fetch(`/docs/${docId}/_versions/${encodeURIComponent(versionId)}/_changes`);
  }

  async updateVersion(docId: string, versionId: string, metadata: EditableVersionMetadata): Promise<void> {
    await this._fetch(`/docs/${docId}/_versions/${encodeURIComponent(versionId)}`, {
      method: 'PUT',
      body: metadata,
    });
  }

  // --- Branch Operations ---
  // Note: updateBranch, deleteBranch, and mergeBranch take (docId, branchId) rather than
  // matching BranchAPI signatures, because the REST URL pattern is /docs/:docId/_branches/:branchId.
  // Apps using PatchesREST as a branchApi need a thin adapter to bridge the difference.

  async listBranches(docId: string, options?: { since?: number }): Promise<Branch[]> {
    const params = options?.since ? `?since=${encodeURIComponent(String(options.since))}` : '';
    return this._fetch(`/docs/${docId}/_branches${params}`);
  }

  async createBranch(docId: string, rev: number, metadata?: CreateBranchMetadata): Promise<string> {
    return this._fetch(`/docs/${docId}/_branches`, {
      method: 'POST',
      body: { branchedAtRev: rev, ...metadata },
    });
  }

  async updateBranch(docId: string, branchId: string, metadata: EditableBranchMetadata): Promise<void> {
    await this._fetch(`/docs/${docId}/_branches/${encodeURIComponent(branchId)}`, {
      method: 'PUT',
      body: metadata,
    });
  }

  async deleteBranch(docId: string, branchId: string): Promise<void> {
    await this._fetch(`/docs/${docId}/_branches/${encodeURIComponent(branchId)}`, { method: 'DELETE' });
  }

  /**
   * Merge a branch into its source document. Returns the server commit change(s)
   * the merge applied to the source doc (`{ changes }` in the response body), so
   * callers can fold the merged result into an open doc directly — no follow-up
   * snapshot fetch needed. Empty for a no-op merge (nothing new to bring across).
   */
  async mergeBranch(docId: string, branchId: string): Promise<Change[]> {
    const result = await this._fetch(`/docs/${docId}/_branches/${encodeURIComponent(branchId)}/_merge`, {
      method: 'POST',
    });
    return (result?.changes as Change[]) ?? [];
  }

  // --- WebRTC Signaling ---

  /**
   * POSTs a raw JSON-RPC string to `/signal/:clientId`. Used as the upstream
   * half of the multiplexed signaling channel: receive happens via the `signal`
   * SSE event (see {@link onSignal}).
   *
   * The body is sent verbatim — callers pass an already-stringified JSON-RPC
   * message. The endpoint forwards it to {@link SignalingService.handleClientMessage}.
   *
   * Silently no-ops when the SSE stream is not connected. Signaling is
   * inherently best-effort and the server has no live `signal` channel back
   * to this client until the stream is up, so a frame sent before connect
   * resolves can't be relayed anyway.
   *
   * A failed POST (timeout, network loss, non-OK status) rejects. Through
   * `JSONRPCClient`, that rejects the pending `call()`; for a `notify()` it is
   * dropped, since a notification has no caller waiting on it.
   */
  async sendSignal(raw: string): Promise<void> {
    if (this._state !== 'connected') return;
    const headers = await this._getHeaders();
    const response = await globalThis.fetch(`${this._url}/signal/${this._encodedClientId}`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: raw,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new StatusError(response.status, response.statusText);
    }
  }

  // --- Private Helpers ---

  private _setState(state: ConnectionState) {
    if (state === this._state) return;
    this._state = state;
    this.onStateChange.emit(state);
  }

  /** Record that an SSE frame (event or heartbeat) just arrived, for the liveness watchdog. */
  private _noteTraffic(): void {
    this._lastEventAt = Date.now();
  }

  /**
   * Surfaces a malformed server-pushed SSE event through onError (and the console as a
   * fallback when nothing subscribes) with a truncated payload snippet for telemetry.
   * The event is dropped but the connection stays usable.
   */
  private _reportMalformedEvent(event: string, data: unknown, cause: unknown): void {
    const raw = typeof data === 'string' ? data : JSON.stringify(data);
    const snippet =
      raw && raw.length > MALFORMED_EVENT_SNIPPET_CHARS ? `${raw.slice(0, MALFORMED_EVENT_SNIPPET_CHARS)}…` : raw;
    const reason = cause instanceof Error ? cause.message : String(cause);
    const error = new Error(`Malformed SSE '${event}' event (${reason}). Payload: ${snippet}`, { cause });
    console.error(error);
    this.onError.emit(error);
  }

  /** Close + null the EventSource and stop the liveness watchdog. Idempotent. */
  private _teardownStream(): void {
    this._stopLivenessWatchdog();
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  /**
   * Watchdog for half-open streams. A TCP connection can silently die without the
   * browser firing `EventSource.onerror`, leaving `eventSource` non-null and the client
   * stuck `connected` forever (frozen `committedRev`). If no frame — including the
   * server's periodic `heartbeat` — has arrived within {@link LIVENESS_TIMEOUT_MS},
   * force a reconnect: tear the stream down and surface `error`, which drives the
   * consumer's reconnect path (re-subscribe + `syncAllKnownDocs` catch-up).
   */
  private _startLivenessWatchdog(): void {
    this._stopLivenessWatchdog();
    this.livenessTimer = globalThis.setInterval(() => {
      if (!this.shouldBeConnected || onlineState.isOffline || !this.eventSource) return;
      if (Date.now() - this._lastEventAt <= LIVENESS_TIMEOUT_MS) return;
      this._teardownStream();
      this._setState('error');
      this._scheduleReconnect();
    }, LIVENESS_CHECK_MS);
  }

  private _stopLivenessWatchdog(): void {
    if (this.livenessTimer !== null) {
      globalThis.clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  /**
   * Schedules a reconnect with exponential backoff after a fatal error or watchdog teardown.
   * Mirrors WebSocketTransport's self-healing: unlike that transport, a fatal SSE error has no
   * native auto-reconnect, and the consumer (PatchesSync) only re-syncs on a fresh `connected`
   * event — it never calls `connect()` on `error`. Without this, a torn-down stream would
   * surface `error` and never rebuild. The rebuild carries the cursor this transport holds,
   * so the server replays the gap (or re-anchors with `resync` when the cursor is stale) and
   * the eventual `connected` re-emit drives a resume pass rather than a full
   * `syncAllKnownDocs` (DAB-941). Single-flight and gated on intent/online.
   */
  private _scheduleReconnect(): void {
    if (!this.shouldBeConnected || onlineState.isOffline) return;
    if (this.reconnectTimer !== null) return;
    this.reconnectTimer = globalThis.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(this._lastEventId).catch(() => {
        // connect() handles its own failure (teardown + 'error' + reschedule); nothing to do here.
      });
    }, this.reconnectBackoff);
    this.reconnectBackoff = Math.min(this.reconnectBackoff * 1.5, MAX_RECONNECT_BACKOFF_MS);
  }

  private _cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      globalThis.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async _getHeaders(): Promise<Record<string, string>> {
    const staticHeaders = this.options.headers ?? {};
    if (this.options.getHeaders) {
      const dynamic = await this.options.getHeaders();
      return { ...staticHeaders, ...dynamic };
    }
    return staticHeaders;
  }

  private async _fetch(path: string, init?: { method?: string; body?: any }): Promise<any> {
    const headers = await this._getHeaders();
    const method = init?.method ?? 'GET';
    const hasBody = init?.body !== undefined;

    // Mutations carry clientId so the server can exclude the sender from its own
    // SSE fan-out; GETs omit it (see docs/sse-rest.md). String append, not the URL
    // API: this._url may be a relative base.
    let url = `${this._url}${path}`;
    if (method !== 'GET') {
      url += `${url.includes('?') ? '&' : '?'}clientId=${this._encodedClientId}`;
    }

    const idle = method === 'GET' ? new IdleTimeout(READ_IDLE_TIMEOUT_MS) : null;
    try {
      return await this._request(url, path, method, hasBody, headers, init?.body, idle);
    } finally {
      idle?.clear();
    }
  }

  private async _request(
    url: string,
    path: string,
    method: string,
    hasBody: boolean,
    headers: Record<string, string>,
    body: any,
    idle: IdleTimeout | null
  ): Promise<any> {
    let response: Response;
    try {
      response = await globalThis.fetch(url, {
        method,
        credentials: 'include',
        headers: {
          ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: hasBody ? JSON.stringify(body) : undefined,
        signal: idle?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      idle?.touch();
    } catch (err) {
      // The request died without an HTTP response — a DNS/TCP/TLS failure or a
      // CORS-opaque rejection (both a status-less TypeError), or the timeout
      // signal above firing. There is no status to classify on and the failure
      // says nothing about the doc it was for, so type it as connection trouble:
      // PatchesSync defers these to connection-level recovery instead of latching
      // the doc at per-doc 'error' (see NetworkError in ../error.ts).
      const message = err instanceof Error ? err.message : String(err);
      throw new NetworkError(`${method} ${path} failed without a response: ${message}`, { cause: err });
    }

    if (!response.ok) {
      let message = response.statusText;
      let data: Record<string, any> | undefined;
      try {
        const json = await response.json();
        message = json.message ?? json.error ?? message;
        data = json.data;
      } catch {
        // Response body wasn't JSON
      }
      if (response.status === 403 && data?.code === 'CLIENT_ID_IN_USE') {
        void this.onClientIdRejected.emit(this.clientId);
      }
      throw new StatusError(response.status, message, data);
    }

    // 204 No Content — nothing to parse
    if (response.status === 204) {
      return undefined;
    }

    if (!idle || !response.body) return response.json();

    let text: string;
    try {
      text = await readText(response.body, idle);
    } catch (err) {
      // The connection stalled or dropped partway through the body: connection trouble,
      // exactly like the rejection above. A malformed body still throws from the parse below.
      const message = err instanceof Error ? err.message : String(err);
      throw new NetworkError(`${method} ${path} failed while reading the response: ${message}`, { cause: err });
    }
    return JSON.parse(text);
  }

  private _ensureOnlineOfflineListeners(): void {
    if (!this.onlineUnsubscriber) {
      this.onlineUnsubscriber = onlineState.onOnlineChange(isOnline => {
        if (isOnline && this.shouldBeConnected && !this.eventSource) {
          // Carry the cursor so a short offline spell resumes off the replay buffer.
          this.connect(this._lastEventId).catch(() => {
            // connect() handles its own failure (state 'error' + backoff reconnect) and then
            // rethrows for an awaiting caller; this listener has none, so the rejection stops
            // here, as in `_scheduleReconnect` (DAB-2270).
          });
        } else if (!isOnline) {
          // Going offline: cancel any pending backoff reconnect and tear down the stream.
          // The online transition above rebuilds it when connectivity returns.
          this._cancelReconnect();
          if (this.eventSource) {
            this._teardownStream();
            this._setState('disconnected');
          } else if (this._opening) {
            // Mid-mint: supersede the mint (it opens nothing when it settles) so the
            // state reads `disconnected` for the offline spell, and the online
            // transition above starts a fresh open that reports `connecting`.
            this._opening = null;
            this._setState('disconnected');
          }
        }
      });
    }
  }

  private _removeOnlineOfflineListeners(): void {
    if (this.onlineUnsubscriber) {
      this.onlineUnsubscriber();
      this.onlineUnsubscriber = null;
    }
  }
}

/** The server refused this clientId as another user's (see `onClientIdRejected`). */
function isClientIdRejection(err: unknown): boolean {
  return err instanceof StatusError && err.code === 403 && err.data?.code === 'CLIENT_ID_IN_USE';
}

/** Aborts its signal once `ms` passes without a `touch()`. */
class IdleTimeout {
  private controller = new AbortController();
  private timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  constructor(private ms: number) {
    this.touch();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  touch(): void {
    this.clear();
    this.timer = globalThis.setTimeout(() => {
      this.controller.abort(new DOMException(`No data received for ${this.ms}ms`, 'TimeoutError'));
    }, this.ms);
  }

  clear(): void {
    globalThis.clearTimeout(this.timer);
  }
}

/** Reads a response body as text, restarting the idle timeout on every chunk. */
async function readText(body: ReadableStream<Uint8Array>, idle: IdleTimeout): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    idle.touch();
    text += decoder.decode(value, { stream: true });
  }
}
