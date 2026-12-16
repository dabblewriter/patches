import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PatchesREST } from '../../../src/net/rest/PatchesREST';
import { onlineState } from '../../../src/net/websocket/onlineState';

// Mock onlineState
vi.mock('../../../src/net/websocket/onlineState', () => ({
  onlineState: {
    isOnline: true,
    isOffline: false,
    onOnlineChange: vi.fn(() => vi.fn()),
  },
}));

// --- Mock EventSource ---
class MockEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  url: string;
  readyState = MockEventSource.CONNECTING;
  onopen: ((e: any) => void) | null = null;
  onerror: ((e: any) => void) | null = null;
  onmessage: ((e: any) => void) | null = null;
  private listeners = new Map<string, ((e: any) => void)[]>();

  close = vi.fn(() => {
    this.readyState = MockEventSource.CLOSED;
  });

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (e: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(listener);
  }

  removeEventListener(type: string, listener: (e: any) => void) {
    const arr = this.listeners.get(type);
    if (arr) {
      const idx = arr.indexOf(listener);
      if (idx >= 0) arr.splice(idx, 1);
    }
  }

  // Test helpers
  simulateOpen() {
    this.readyState = MockEventSource.OPEN;
    this.onopen?.({});
  }

  simulateError() {
    this.onerror?.({});
  }

  simulateEvent(type: string, data: string, lastEventId = '') {
    const event = { data, lastEventId };
    const listeners = this.listeners.get(type) ?? [];
    for (const listener of listeners) {
      listener(event);
    }
  }

  static instances: MockEventSource[] = [];
  static reset() {
    MockEventSource.instances = [];
  }
  static get latest() {
    return MockEventSource.instances[MockEventSource.instances.length - 1];
  }
}

// --- Mock fetch ---
function mockFetchResponse(data: any, status = 200) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: () => Promise.resolve(data),
  });
}

describe('PatchesREST', () => {
  let rest: PatchesREST;
  const originalEventSource = globalThis.EventSource;

  beforeEach(() => {
    vi.clearAllMocks();
    MockEventSource.reset();
    (globalThis as any).EventSource = MockEventSource;
    globalThis.fetch = mockFetchResponse({ ok: true });
    rest = new PatchesREST('https://api.example.com', { clientId: 'test-client-123' });
  });

  afterEach(() => {
    rest.disconnect();
    (globalThis as any).EventSource = originalEventSource;
  });

  describe('constructor', () => {
    it('should use provided clientId', () => {
      expect(rest.clientId).toBe('test-client-123');
    });

    it('should generate a clientId when not provided', () => {
      const r = new PatchesREST('https://api.example.com');
      expect(r.clientId).toBeTruthy();
      expect(r.clientId.length).toBeGreaterThan(10);
    });

    it('should strip trailing slash from URL', () => {
      const r = new PatchesREST('https://api.example.com/');
      expect(r.url).toBe('https://api.example.com');
    });
  });

  describe('connection management', () => {
    it('should open EventSource on connect', async () => {
      const connectPromise = rest.connect();
      MockEventSource.latest.simulateOpen();
      await connectPromise;

      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123');
    });

    it('appends a resume cursor as a query param when connecting with a lastEventId', async () => {
      const connectPromise = rest.connect('42');
      MockEventSource.latest.simulateOpen();
      await connectPromise;

      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?lastEventId=42');
      // The cursor is seeded even before the first replayed frame arrives.
      expect(rest.lastEventId).toBe('42');
    });

    it('tracks lastEventId from id-bearing frames', async () => {
      const connectPromise = rest.connect();
      MockEventSource.latest.simulateOpen();
      await connectPromise;

      expect(rest.lastEventId).toBeUndefined();
      MockEventSource.latest.simulateEvent('changesCommitted', JSON.stringify({ docId: 'd', changes: [] }), '7');
      expect(rest.lastEventId).toBe('7');
      MockEventSource.latest.simulateEvent('docDeleted', JSON.stringify({ docId: 'd' }), '9');
      expect(rest.lastEventId).toBe('9');
    });

    it('reports resumedStream only for a stream opened with a cursor', async () => {
      const coldConnect = rest.connect();
      MockEventSource.latest.simulateOpen();
      await coldConnect;
      expect(rest.resumedStream).toBe(false);

      rest.disconnect();

      const resumeConnect = rest.connect('42');
      MockEventSource.latest.simulateOpen();
      await resumeConnect;
      expect(rest.resumedStream).toBe(true);
    });

    it('clears resumedStream on a server resync re-anchor so the reconnect full-syncs', async () => {
      const resumeConnect = rest.connect('42');
      MockEventSource.latest.simulateOpen();
      await resumeConnect;
      expect(rest.resumedStream).toBe(true);

      // Server buffer expired: the resync frame re-anchors the stream as a cold catch-up.
      MockEventSource.latest.simulateEvent('resync', '');
      expect(rest.resumedStream).toBe(false);
    });

    it('adopts the cursor and server info from the connected anchor frame', async () => {
      const connectPromise = rest.connect();
      MockEventSource.latest.simulateOpen();
      await connectPromise;

      expect(rest.lastEventId).toBeUndefined();
      expect(rest.serverInfo).toBeUndefined();

      // The anchor rides every connect; its id becomes the resume cursor before any change arrives.
      MockEventSource.latest.simulateEvent('connected', JSON.stringify({ version: '0.24.0' }), 'c5');
      expect(rest.lastEventId).toBe('c5');
      expect(rest.serverInfo).toEqual({ version: '0.24.0' });
    });

    it('marks a browser-native reconnect as resumed once the stream holds a cursor (DAB-941)', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;
      es.simulateEvent('connected', '{}', 'c5');
      expect(rest.resumedStream).toBe(false);

      const states: string[] = [];
      rest.onStateChange(s => states.push(s));
      // Transient drop: the browser reconnects on the SAME EventSource, sending Last-Event-ID
      // itself — no connect() call, no new instance.
      es.simulateError();
      es.simulateOpen();

      expect(MockEventSource.instances.length).toBe(1);
      expect(states).toEqual(['disconnected', 'connecting', 'connected']);
      expect(rest.resumedStream).toBe(true);
    });

    it('keeps a native reconnect cold when no id-bearing frame ever arrived (the browser has nothing to send)', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;

      es.simulateError();
      es.simulateOpen();
      expect(rest.resumedStream).toBe(false);
    });

    it('a resync re-anchor makes the NEXT native reconnect a resume from the new id', async () => {
      const p = rest.connect('42');
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;
      es.simulateEvent('resync', '', 'R9');
      expect(rest.resumedStream).toBe(false);

      es.simulateError();
      es.simulateOpen();
      expect(rest.lastEventId).toBe('R9');
      expect(rest.resumedStream).toBe(true);
    });

    it('a cold connect after a resumed session drops the stale cursor rather than posing as a resume', async () => {
      const p = rest.connect('42');
      MockEventSource.latest.simulateOpen();
      await p;
      rest.disconnect();

      const cold = rest.connect();
      MockEventSource.latest.simulateOpen();
      await cold;
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123');
      expect(rest.lastEventId).toBeUndefined();
      expect(rest.resumedStream).toBe(false);
    });

    it('reconnects with the held cursor when connectivity returns (DAB-941)', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;
      es.simulateEvent('connected', '{}', 'c5');
      const onOnline = vi.mocked(onlineState.onOnlineChange).mock.calls[0][0];

      onOnline(false);
      expect(es.close).toHaveBeenCalled();
      expect(rest.state).toBe('disconnected');

      onOnline(true);
      expect(MockEventSource.instances.length).toBe(2);
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?lastEventId=c5');
      MockEventSource.latest.simulateOpen();
      expect(rest.resumedStream).toBe(true);
    });

    it('holds a cursor passed while offline and opens with it once online', async () => {
      (onlineState as any).isOffline = true;
      try {
        await rest.connect('42');
        expect(MockEventSource.instances.length).toBe(0);
        expect(rest.lastEventId).toBe('42');
      } finally {
        (onlineState as any).isOffline = false;
      }

      const onOnline = vi.mocked(onlineState.onOnlineChange).mock.calls[0][0];
      onOnline(true);
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?lastEventId=42');
    });

    it('a bare connect() while offline keeps the held cursor, so the online rebuild still resumes', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;
      es.simulateEvent('connected', '{}', 'c5');

      const onOnline = vi.mocked(onlineState.onOnlineChange).mock.calls[0][0];
      onOnline(false);

      // An app-level watchdog re-arming during the offline spell passes no cursor. It must
      // not throw away the one the online listener resumes from — no stream opens here, so
      // there is no `onopen` for a stale id to mislead.
      (onlineState as any).isOffline = true;
      try {
        await rest.connect();
        expect(MockEventSource.instances.length).toBe(1);
        expect(rest.lastEventId).toBe('c5');
      } finally {
        (onlineState as any).isOffline = false;
      }

      onOnline(true);
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?lastEventId=c5');
      MockEventSource.latest.simulateOpen();
      expect(rest.resumedStream).toBe(true);
    });

    it('disconnect() clears resumedStream — no stream is open for it to describe', async () => {
      const p = rest.connect('42');
      MockEventSource.latest.simulateOpen();
      await p;
      expect(rest.resumedStream).toBe(true);

      rest.disconnect();
      expect(rest.resumedStream).toBe(false);
      // The hand-off cursor survives a stand-down: a caller reads it across disconnect().
      expect(rest.lastEventId).toBe('42');
    });

    it('treats an empty-string cursor as no cursor', async () => {
      const p = rest.connect('');
      MockEventSource.latest.simulateOpen();
      await p;
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123');
      expect(rest.lastEventId).toBeUndefined();
      expect(rest.resumedStream).toBe(false);
    });

    it('adopts the re-anchor id from a resync frame so the next reconnect verifies', async () => {
      const resumeConnect = rest.connect('42');
      MockEventSource.latest.simulateOpen();
      await resumeConnect;

      MockEventSource.latest.simulateEvent('resync', '', 'R9');
      expect(rest.lastEventId).toBe('R9');
      expect(rest.resumedStream).toBe(false);
    });

    it('should resolve only after onopen fires', async () => {
      let resolved = false;
      const connectPromise = rest.connect().then(() => {
        resolved = true;
      });

      // Before open: still pending
      expect(resolved).toBe(false);

      MockEventSource.latest.simulateOpen();
      await connectPromise;
      expect(resolved).toBe(true);
    });

    it('should reject on initial connection error', async () => {
      const connectPromise = rest.connect();
      MockEventSource.latest.simulateError();

      await expect(connectPromise).rejects.toThrow('SSE connection failed');
    });

    it('should emit connected state on EventSource open', async () => {
      const states: string[] = [];
      rest.onStateChange(s => states.push(s));

      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;

      expect(states).toEqual(['connecting', 'connected']);
    });

    it('should close EventSource on disconnect', async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;
      const es = MockEventSource.latest;

      rest.disconnect();

      expect(es.close).toHaveBeenCalled();
    });

    it('should emit disconnected state on disconnect', async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;

      const states: string[] = [];
      rest.onStateChange(s => states.push(s));

      rest.disconnect();

      expect(states).toEqual(['disconnected']);
    });

    it('should transition through disconnected/connecting on error while connected', async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;

      const states: string[] = [];
      rest.onStateChange(s => states.push(s));

      MockEventSource.latest.simulateError();

      expect(states).toEqual(['disconnected', 'connecting']);
    });

    it('should not create duplicate EventSource on double connect', async () => {
      const p = rest.connect();
      rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;
      expect(MockEventSource.instances.length).toBe(1);
    });

    it('should not emit resync state changes after disconnect', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;

      rest.disconnect();

      const states: string[] = [];
      rest.onStateChange(s => states.push(s));

      // Resync arrives on the now-closed EventSource (shouldn't happen in practice,
      // but guards against race conditions)
      es.simulateEvent('resync', '{}');

      expect(states).toEqual([]);
    });
  });

  describe('half-open / fatal stream recovery', () => {
    it('tears down and surfaces error on a fatal post-handshake error (readyState CLOSED) so a reconnect can rebuild (SSE-1)', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;

      const states: string[] = [];
      rest.onStateChange(s => states.push(s));

      // Browser gave up and will NOT auto-reconnect: readyState CLOSED before the error fires.
      es.readyState = MockEventSource.CLOSED;
      es.simulateError();

      expect(states).toEqual(['error']);
      expect(es.close).toHaveBeenCalled();
      expect(rest.state).toBe('error');

      // The dead stream was nulled, so a fresh connect() can build a new EventSource
      // (without the fix it no-ops on the stale non-null eventSource and stays stuck).
      const p2 = rest.connect();
      expect(MockEventSource.instances.length).toBe(2);
      MockEventSource.latest.simulateOpen();
      await p2;
      expect(rest.state).toBe('connected');
    });

    it('forces a reconnect when no SSE frame arrives within the liveness window (SSE-3)', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect();
        const es = MockEventSource.latest;
        es.simulateOpen();
        await p;

        const states: string[] = [];
        rest.onStateChange(s => states.push(s));

        // Half-open stream: EventSource never fires onerror and no frames arrive.
        vi.advanceTimersByTime(90_000);

        expect(es.close).toHaveBeenCalled();
        expect(states).toContain('error');
        expect(rest.state).toBe('error');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not tear down a healthy-but-idle stream that keeps receiving heartbeats (SSE-3)', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect();
        const es = MockEventSource.latest;
        es.simulateOpen();
        await p;

        // Idle (no real changes) but the server's heartbeat keeps proving liveness
        // across a span well beyond the liveness timeout.
        for (let i = 0; i < 6; i++) {
          vi.advanceTimersByTime(30_000);
          es.simulateEvent('heartbeat', '');
        }

        expect(es.close).not.toHaveBeenCalled();
        expect(rest.state).toBe('connected');
      } finally {
        vi.useRealTimers();
      }
    });

    it('schedules a backoff reconnect after a fatal post-handshake error and rebuilds the stream', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect();
        const es = MockEventSource.latest;
        es.simulateOpen();
        await p;

        // Fatal: browser gave up (readyState CLOSED), no native auto-reconnect.
        es.readyState = MockEventSource.CLOSED;
        es.simulateError();
        expect(rest.state).toBe('error');
        expect(MockEventSource.instances.length).toBe(1);

        // Backoff elapses → the transport rebuilds the stream on its own (no consumer action).
        await vi.advanceTimersByTimeAsync(1_000);
        expect(MockEventSource.instances.length).toBe(2);

        MockEventSource.latest.simulateOpen();
        expect(rest.state).toBe('connected');
      } finally {
        vi.useRealTimers();
      }
    });

    it('reconnects after the watchdog tears down a half-open stream', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect();
        MockEventSource.latest.simulateOpen();
        await p;

        // No frames for the full liveness window → watchdog tears down to 'error'.
        await vi.advanceTimersByTimeAsync(90_000);
        expect(rest.state).toBe('error');
        expect(MockEventSource.instances.length).toBe(1);

        // Backoff elapses → transport rebuilds the stream.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(MockEventSource.instances.length).toBe(2);
        MockEventSource.latest.simulateOpen();
        expect(rest.state).toBe('connected');
      } finally {
        vi.useRealTimers();
      }
    });

    it('rebuilds after a fatal error with the cursor it holds, so the server replays instead of the client full-syncing (DAB-941)', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect();
        const es = MockEventSource.latest;
        es.simulateOpen();
        await p;
        es.simulateEvent('connected', '{}', 'c5');
        es.simulateEvent('changesCommitted', JSON.stringify({ docId: 'd', changes: [] }), '7');

        es.readyState = MockEventSource.CLOSED;
        es.simulateError();
        await vi.advanceTimersByTimeAsync(1_000);

        const rebuilt = MockEventSource.latest;
        expect(rebuilt).not.toBe(es);
        expect(rebuilt.url).toBe('https://api.example.com/events/test-client-123?lastEventId=7');
        rebuilt.simulateOpen();
        expect(rest.resumedStream).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps retrying a failed initial resume with the same cursor', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect('42');
        MockEventSource.latest.simulateError();
        await expect(p).rejects.toThrow('SSE connection failed');

        await vi.advanceTimersByTimeAsync(1_000);
        expect(MockEventSource.instances.length).toBe(2);
        expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?lastEventId=42');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not reconnect after disconnect() cancels a pending reconnect', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect();
        const es = MockEventSource.latest;
        es.simulateOpen();
        await p;

        es.readyState = MockEventSource.CLOSED;
        es.simulateError(); // schedules a backoff reconnect
        expect(rest.state).toBe('error');

        rest.disconnect(); // intent cleared — cancels the pending reconnect

        await vi.advanceTimersByTimeAsync(60_000);
        expect(MockEventSource.instances.length).toBe(1); // never rebuilt
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('SSE notifications', () => {
    it('should emit onChangesCommitted from SSE event', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;

      const received: any[] = [];
      rest.onChangesCommitted((docId, changes, options) => {
        received.push({ docId, changes, options });
      });

      es.simulateEvent(
        'changesCommitted',
        JSON.stringify({
          docId: 'doc1',
          changes: [{ id: 'c1', ops: [] }],
          options: { forceCommit: true },
        })
      );

      expect(received).toEqual([
        {
          docId: 'doc1',
          changes: [{ id: 'c1', ops: [] }],
          options: { forceCommit: true },
        },
      ]);
    });

    it('should emit onDocDeleted from SSE event', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;

      const deleted: string[] = [];
      rest.onDocDeleted(docId => deleted.push(docId));

      es.simulateEvent('docDeleted', JSON.stringify({ docId: 'doc2' }));

      expect(deleted).toEqual(['doc2']);
    });

    it('should cycle state on resync event', async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;

      const states: string[] = [];
      rest.onStateChange(s => states.push(s));

      MockEventSource.latest.simulateEvent('resync', '{}');

      expect(states).toEqual(['disconnected', 'connected']);
    });

    it('should emit onSignal with raw payload from signal SSE event', async () => {
      const p = rest.connect();
      const es = MockEventSource.latest;
      es.simulateOpen();
      await p;

      const received: string[] = [];
      rest.onSignal(raw => received.push(raw));

      const payload = '{"jsonrpc":"2.0","method":"peer-welcome","params":{"id":"abc","peers":[]}}';
      es.simulateEvent('signal', payload);

      expect(received).toEqual([payload]);
    });
  });

  describe('malformed SSE events (P-5)', () => {
    let es: MockEventSource;
    let errors: Error[];
    let committed: any[];
    let deleted: string[];
    let consoleSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) as any;
      const p = rest.connect();
      es = MockEventSource.latest;
      es.simulateOpen();
      await p;

      errors = [];
      committed = [];
      deleted = [];
      rest.onError(err => errors.push(err));
      rest.onChangesCommitted((docId, changes) => committed.push({ docId, changes }));
      rest.onDocDeleted(docId => deleted.push(docId));
    });

    afterEach(() => {
      consoleSpy.mockRestore();
    });

    it('surfaces unparseable changesCommitted JSON through onError with a payload snippet', () => {
      es.simulateEvent('changesCommitted', 'not valid json {{{');

      expect(committed).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toContain("Malformed SSE 'changesCommitted' event");
      expect(errors[0].message).toContain('not valid json {{{');
    });

    it('surfaces valid-JSON-wrong-shape changesCommitted through onError', () => {
      es.simulateEvent('changesCommitted', JSON.stringify({ docId: 42, changes: 'nope' }));

      expect(committed).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0].message).toContain("Malformed SSE 'changesCommitted' event");
      expect(errors[0].message).toContain('expected shape');
    });

    it('rejects a changesCommitted event whose changes is not an array', () => {
      es.simulateEvent('changesCommitted', JSON.stringify({ docId: 'doc1', changes: { id: 'c1' } }));

      expect(committed).toEqual([]);
      expect(errors).toHaveLength(1);
    });

    it('handles a null JSON payload without crashing', () => {
      es.simulateEvent('changesCommitted', 'null');

      expect(committed).toEqual([]);
      expect(errors).toHaveLength(1);
    });

    it('truncates a long malformed payload in the surfaced error', () => {
      const longPayload = `{"docId": 1, "junk": "${'x'.repeat(1000)}"}`;
      es.simulateEvent('changesCommitted', longPayload);

      expect(errors).toHaveLength(1);
      // 200-char snippet + ellipsis + fixed message framing — never the whole payload.
      expect(errors[0].message.length).toBeLessThan(320);
      expect(errors[0].message).toContain('…');
    });

    it('surfaces malformed docDeleted events through onError', () => {
      es.simulateEvent('docDeleted', 'not json');
      es.simulateEvent('docDeleted', JSON.stringify({ docId: 123 }));

      expect(deleted).toEqual([]);
      expect(errors).toHaveLength(2);
      expect(errors[0].message).toContain("Malformed SSE 'docDeleted' event");
    });

    it('keeps the connection usable after a malformed event', () => {
      es.simulateEvent('changesCommitted', 'garbage');
      expect(rest.state).toBe('connected');

      // A subsequent well-formed event still flows through.
      es.simulateEvent('changesCommitted', JSON.stringify({ docId: 'doc1', changes: [{ id: 'c1', ops: [] }] }));
      es.simulateEvent('docDeleted', JSON.stringify({ docId: 'doc2' }));

      expect(committed).toEqual([{ docId: 'doc1', changes: [{ id: 'c1', ops: [] }] }]);
      expect(deleted).toEqual(['doc2']);
      expect(errors).toHaveLength(1);
    });
  });

  describe('sendSignal', () => {
    beforeEach(async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;
    });

    it('should POST raw body to /signal/:clientId', async () => {
      globalThis.fetch = mockFetchResponse(undefined, 204);

      const raw = '{"jsonrpc":"2.0","method":"peer-signal","params":{"to":"peer-1","data":{}}}';
      await rest.sendSignal(raw);

      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/signal/test-client-123');
      expect(init?.method).toBe('POST');
      // Body is sent verbatim — not re-stringified.
      expect(init?.body).toBe(raw);
      expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    });

    it('should throw StatusError on non-OK response', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: () => Promise.resolve({}),
      });

      await expect(rest.sendSignal('{}')).rejects.toThrow();
    });
  });

  describe('DAB-831: sends independent of the stream', () => {
    it('declares sendRequiresStream = false', () => {
      expect(rest.sendRequiresStream).toBe(false);
    });

    it('commits without the stream ever opening', async () => {
      const committed = { changes: [{ id: 'c1', rev: 6 }] };
      globalThis.fetch = mockFetchResponse(committed);

      // No connect() — the EventSource never existed. The POST must still go out:
      // PatchesSync relies on this to keep saving while a hostile network blocks SSE.
      const result = await rest.commitChanges('doc1', [{ id: 'c1', ops: [] }]);

      expect(result).toEqual(committed);
      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_changes?clientId=test-client-123');
      expect(init?.method).toBe('POST');
    });
  });

  describe('API methods', () => {
    beforeEach(async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;
    });

    it('should POST to subscribe endpoint', async () => {
      globalThis.fetch = mockFetchResponse({ docIds: ['doc1'] });
      const result = await rest.subscribe(['doc1']);
      expect(result).toEqual(['doc1']);

      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/subscriptions/test-client-123?clientId=test-client-123');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(init?.body as string)).toEqual({ docIds: ['doc1'] });
    });

    it('should normalize single string id for subscribe', async () => {
      globalThis.fetch = mockFetchResponse({ docIds: ['doc1'] });
      await rest.subscribe('doc1');

      const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(JSON.parse(init?.body as string)).toEqual({ docIds: ['doc1'] });
    });

    it('should DELETE to unsubscribe endpoint', async () => {
      globalThis.fetch = mockFetchResponse(undefined, 204);
      await rest.unsubscribe(['doc1']);

      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/subscriptions/test-client-123?clientId=test-client-123');
      expect(init?.method).toBe('DELETE');
    });

    it('should resolve an empty subscribe without a request', async () => {
      const result = await rest.subscribe([]);
      expect(result).toEqual([]);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('should GET doc state', async () => {
      const docState = { state: { title: 'Hello' }, rev: 5 };
      globalThis.fetch = mockFetchResponse(docState);

      const result = await rest.getDoc('users/abc/stats/2026-01');

      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/users/abc/stats/2026-01');
      expect(result).toEqual(docState);
    });

    it('should GET changes since revision', async () => {
      globalThis.fetch = mockFetchResponse([{ id: 'c1', rev: 6 }]);
      const result = await rest.getChangesSince('doc1', 5);

      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_changes?since=5');
      expect(result).toEqual([{ id: 'c1', rev: 6 }]);
    });

    it('should POST to commit changes', async () => {
      const committed = { changes: [{ id: 'c1', rev: 6 }] };
      globalThis.fetch = mockFetchResponse(committed);

      const result = await rest.commitChanges('doc1', [{ id: 'c1', ops: [] }]);

      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_changes?clientId=test-client-123');
      expect(init?.method).toBe('POST');
      expect(result).toEqual(committed);
    });

    it('should DELETE doc', async () => {
      globalThis.fetch = mockFetchResponse(undefined, 204);
      await rest.deleteDoc('doc1');

      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1?clientId=test-client-123');
      expect(init?.method).toBe('DELETE');
    });

    it('should append clientId to a relative base URL', async () => {
      const relative = new PatchesREST('/api', { clientId: 'test-client-123' });
      globalThis.fetch = mockFetchResponse({ changes: [] });
      await relative.commitChanges('doc1', [{ id: 'c1', ops: [] }]);

      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('/api/docs/doc1/_changes?clientId=test-client-123');
    });

    it('should send the generated clientId when none is configured', async () => {
      const generated = new PatchesREST('https://api.example.com');
      globalThis.fetch = mockFetchResponse({ changes: [] });
      await generated.commitChanges('doc1', [{ id: 'c1', ops: [] }]);

      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(new URL(url as string).searchParams.get('clientId')).toBe(generated.clientId);
    });

    it('should not send clientId on GETs so they stay CORS-simple (no preflight)', async () => {
      globalThis.fetch = mockFetchResponse({ doc: {} });
      await rest.getDoc('doc1');

      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(new URL(url as string).searchParams.has('clientId')).toBe(false);
    });

    it('should mint a fresh clientId per instance (never shared via storage)', () => {
      const a = new PatchesREST('https://api.example.com');
      const b = new PatchesREST('https://api.example.com');
      expect(a.clientId).not.toBe(b.clientId);
    });

    it('should percent-encode the clientId identically in path and query', async () => {
      // The server keys the SSE stream on the decoded path id and excludes the
      // sender by exact match against the decoded query id, so every carrier
      // must encode the same way — a raw '#' would truncate the path id and
      // silently break sender exclusion.
      const special = new PatchesREST('https://api.example.com', { clientId: 'tab#7 x' });
      const p = special.connect();
      MockEventSource.latest.simulateOpen();
      await p;
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/tab%237%20x');

      globalThis.fetch = mockFetchResponse({ docIds: ['doc1'] });
      await special.subscribe(['doc1']);
      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/subscriptions/tab%237%20x?clientId=tab%237%20x');
      special.disconnect();
    });

    it('should throw StatusError on non-OK response', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        json: () => Promise.resolve({ message: 'Document not found' }),
      });

      await expect(rest.getDoc('missing')).rejects.toMatchObject({
        code: 404,
        message: 'Document not found',
      });
    });

    it('rehydrates the error body `data` onto StatusError (the poison-pill ejection wire contract)', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 422,
        statusText: 'Unprocessable Entity',
        json: () => Promise.resolve({ message: 'rejected', data: { changeId: 'culprit', scope: 'change' } }),
      });

      await expect(rest.commitChanges('doc1', [{ id: 'culprit', ops: [] } as any])).rejects.toMatchObject({
        code: 422,
        message: 'rejected',
        data: { changeId: 'culprit', scope: 'change' },
      });
    });

    it('wraps a status-less fetch rejection in NetworkError, preserving the cause', async () => {
      // fetch rejects without ever producing a response (DNS/TCP/TLS failure or a
      // CORS-opaque rejection) — the browser shape is a bare TypeError.
      const cause = new TypeError('Failed to fetch');
      globalThis.fetch = vi.fn().mockRejectedValue(cause);

      await expect(rest.getDoc('doc1')).rejects.toMatchObject({
        name: 'NetworkError',
        cause,
      });
      // The message keeps the request context and the original reason for debugging.
      await expect(rest.getDoc('doc1')).rejects.toThrow(/GET \/docs\/doc1 .*Failed to fetch/);
    });

    it('wraps an AbortSignal timeout rejection in NetworkError', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'));

      await expect(rest.commitChanges('doc1', [])).rejects.toMatchObject({ name: 'NetworkError' });
    });

    it('does not wrap a coded HTTP failure — StatusError passes through untouched', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        json: () => Promise.resolve({ message: 'Forbidden' }),
      });

      // StatusError, not NetworkError (StatusError keeps the default Error name).
      await expect(rest.getDoc('doc1')).rejects.toMatchObject({ code: 403, name: 'Error' });
    });
  });

  describe('read timeout', () => {
    /**
     * fetch mock whose body delivers `chunks` one per `everyMs`, then closes — or goes silent
     * when `stall` is set. Honors the request signal the way a real fetch body does.
     */
    function mockStreamingFetch(chunks: Uint8Array[], everyMs: number, stall = false) {
      return vi.fn().mockImplementation((_url: string, { signal }: RequestInit) => {
        let i = 0;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const timer = globalThis.setInterval(() => {
              if (i < chunks.length) return controller.enqueue(chunks[i++]);
              globalThis.clearInterval(timer);
              if (!stall) controller.close();
            }, everyMs);
            signal!.addEventListener('abort', () => {
              globalThis.clearInterval(timer);
              controller.error(signal!.reason);
            });
          },
        });
        return Promise.resolve(new Response(body));
      });
    }

    beforeEach(() => {
      vi.useFakeTimers();
      // The native AbortSignal.timeout ignores fake timers, which would hide a total limit.
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
        const controller = new AbortController();
        globalThis.setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
        return controller.signal;
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it('lets a slow download finish as long as data keeps arriving (DAB-2382)', async () => {
      const doc = { state: { text: 'é'.repeat(20) }, rev: 7 };
      const bytes = new TextEncoder().encode(JSON.stringify(doc));
      // 3-byte chunks split the two-byte characters; 20s apart, far past 30s in total.
      const chunks = Array.from({ length: Math.ceil(bytes.length / 3) }, (_, i) => bytes.slice(i * 3, i * 3 + 3));
      globalThis.fetch = mockStreamingFetch(chunks, 20_000);

      const result = rest.getDoc('doc1');
      await vi.advanceTimersByTimeAsync(20_000 * (chunks.length + 1));

      await expect(result).resolves.toEqual(doc);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('fails a download that stalls partway with a NetworkError', async () => {
      globalThis.fetch = mockStreamingFetch([new TextEncoder().encode('{"rev":')], 1_000, true);

      const settled = vi.fn();
      const result = rest.getDoc('doc1').catch(err => {
        settled();
        return err;
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(result).resolves.toMatchObject({ name: 'NetworkError', cause: { name: 'TimeoutError' } });
    });

    it('restarts the limit when the headers arrive', async () => {
      const body = mockStreamingFetch([new TextEncoder().encode('{"rev":7}')], 25_000);
      globalThis.fetch = vi.fn().mockImplementation(async (url: string, init: RequestInit) => {
        await new Promise(resolve => globalThis.setTimeout(resolve, 20_000));
        return body(url, init);
      });

      const result = rest.getDoc('doc1');
      await vi.advanceTimersByTimeAsync(75_000);

      await expect(result).resolves.toEqual({ rev: 7 });
    });

    it('fails a read whose response never starts', async () => {
      globalThis.fetch = vi
        .fn()
        .mockImplementation(
          (_url: string, { signal }: RequestInit) =>
            new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)))
        );

      const result = rest.getDoc('doc1').catch(err => err);
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(result).resolves.toMatchObject({ name: 'NetworkError', cause: { name: 'TimeoutError' } });
    });

    it('keeps the fixed total limit on mutations', async () => {
      globalThis.fetch = mockFetchResponse({ changes: [] });
      await rest.commitChanges('doc1', []);
      expect(AbortSignal.timeout).toHaveBeenCalledExactlyOnceWith(30_000);
      await rest.getDoc('doc1');
      expect(AbortSignal.timeout).toHaveBeenCalledTimes(1);
    });
  });

  describe('subscribe retry (multi-instance misdirection)', () => {
    /** fetch mock that answers each call with the next response in the list (last repeats). */
    function mockFetchSequence(responses: Array<{ data: any; status?: number }>) {
      let call = 0;
      return vi.fn().mockImplementation(() => {
        const r = responses[Math.min(call++, responses.length - 1)];
        const status = r.status ?? 200;
        return Promise.resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText: status === 200 ? 'OK' : 'Error',
          json: () => Promise.resolve(r.data),
        });
      });
    }

    beforeEach(async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries a subscribe that registered nothing and resolves once one lands', async () => {
      globalThis.fetch = mockFetchSequence([{ data: { docIds: [] } }, { data: { docIds: ['doc1'] } }]);

      const promise = rest.subscribe(['doc1']);
      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toEqual(['doc1']);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('does not retry when the server accounts for every id as denied', async () => {
      const onError = vi.fn();
      rest.onError(onError);
      globalThis.fetch = mockFetchSequence([{ data: { docIds: [], denied: ['doc1'] } }]);

      await expect(rest.subscribe(['doc1'])).resolves.toEqual([]);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });

    it('retries when denied is empty — an empty denied accounts for nothing', async () => {
      globalThis.fetch = mockFetchSequence([{ data: { docIds: [], denied: [] } }, { data: { docIds: ['doc1'] } }]);

      const promise = rest.subscribe(['doc1']);
      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toEqual(['doc1']);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('retries only the ids the response left unaccounted for', async () => {
      globalThis.fetch = mockFetchSequence([{ data: { docIds: ['doc1'] } }, { data: { docIds: ['doc2'] } }]);

      const promise = rest.subscribe(['doc1', 'doc2']);
      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toEqual(['doc1', 'doc2']);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      const [, retryInit] = vi.mocked(globalThis.fetch).mock.calls[1];
      expect(JSON.parse(retryInit?.body as string)).toEqual({ docIds: ['doc2'] });
    });

    it('does not retry a partial registration when denied accounts for the rest', async () => {
      globalThis.fetch = mockFetchSequence([{ data: { docIds: ['doc1'], denied: ['doc2'] } }]);

      await expect(rest.subscribe(['doc1', 'doc2'])).resolves.toEqual(['doc1']);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('dedupes requested ids before subscribing and gating completeness', async () => {
      globalThis.fetch = mockFetchSequence([{ data: { docIds: ['doc1'] } }]);

      await expect(rest.subscribe(['doc1', 'doc1'])).resolves.toEqual(['doc1']);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(JSON.parse(init?.body as string)).toEqual({ docIds: ['doc1'] });
    });

    it('gives up after max attempts and raises SubscribeIncompleteError through the throw path only', async () => {
      const onError = vi.fn();
      rest.onError(onError);
      globalThis.fetch = mockFetchSequence([{ data: { docIds: [] } }]);

      const promise = rest.subscribe(['doc1']);
      promise.catch(() => {}); // assertion below; avoid unhandled rejection while timers run
      await vi.advanceTimersByTimeAsync(10_000); // flush all backoff delays (0.5s + 1s + 2s)
      await expect(promise).rejects.toMatchObject({ name: 'SubscribeIncompleteError' });

      expect(globalThis.fetch).toHaveBeenCalledTimes(4);
      // The rejection is the single telemetry channel (PatchesSync catches and
      // re-emits) — a local emit would double-count every exhaustion.
      expect(onError).not.toHaveBeenCalled();
    });

    it('raises SubscribeIncompleteError when ids stay unaccounted after exhausting retries', async () => {
      globalThis.fetch = mockFetchSequence([{ data: { docIds: ['doc1'] } }]);

      const promise = rest.subscribe(['doc1', 'doc2']);
      promise.catch(() => {}); // assertion below; avoid unhandled rejection while timers run
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(promise).rejects.toMatchObject({ name: 'SubscribeIncompleteError' });
      expect(globalThis.fetch).toHaveBeenCalledTimes(4);
    });

    it('retries UNKNOWN_CLIENT and resolves when a later attempt reaches the stream', async () => {
      globalThis.fetch = mockFetchSequence([
        { data: { error: 'Unknown client', data: { code: 'UNKNOWN_CLIENT' } }, status: 409 },
        { data: { docIds: ['doc1'] } },
      ]);

      const promise = rest.subscribe(['doc1']);
      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toEqual(['doc1']);
      expect(rest.state).toBe('connected'); // no teardown on a recovered subscribe
    });

    it('rebuilds the stream when the server consistently reports UNKNOWN_CLIENT', async () => {
      const onError = vi.fn();
      rest.onError(onError);
      globalThis.fetch = mockFetchSequence([
        { data: { error: 'Unknown client', data: { code: 'UNKNOWN_CLIENT' } }, status: 409 },
      ]);
      const es = MockEventSource.latest;

      const promise = rest.subscribe(['doc1']);
      promise.catch(() => {}); // assertion below; avoid unhandled rejection while timers run
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(promise).rejects.toMatchObject({ code: 409 });
      expect(globalThis.fetch).toHaveBeenCalledTimes(4);
      expect(es.close).toHaveBeenCalled(); // stream torn down
      // The rejection is the single telemetry channel (PatchesSync catches and
      // re-emits, as with any status error) — a local emit would double-count.
      expect(onError).not.toHaveBeenCalled();
    });

    it('does not tear down a stream rebuilt while an UNKNOWN_CLIENT subscribe was retrying', async () => {
      globalThis.fetch = mockFetchSequence([
        { data: { error: 'Unknown client', data: { code: 'UNKNOWN_CLIENT' } }, status: 409 },
      ]);
      const staleEs = MockEventSource.latest;

      const promise = rest.subscribe(['doc1']);
      promise.catch(() => {}); // assertion below; avoid unhandled rejection while timers run

      // The stream dies fatally mid-retry: torn down, reconnect scheduled (1s backoff).
      staleEs.readyState = MockEventSource.CLOSED;
      staleEs.simulateError();
      await vi.advanceTimersByTimeAsync(1_000); // reconnect fires → fresh EventSource
      const freshEs = MockEventSource.latest;
      expect(freshEs).not.toBe(staleEs);
      freshEs.simulateOpen();
      await vi.advanceTimersByTimeAsync(10_000); // exhaust the remaining subscribe attempts

      await expect(promise).rejects.toMatchObject({ code: 409 });
      // The verdict belonged to the stale stream — the rebuilt one stays up.
      expect(freshEs.close).not.toHaveBeenCalled();
      expect(rest.state).toBe('connected');
    });

    it('propagates other status errors immediately without retrying', async () => {
      globalThis.fetch = mockFetchSequence([{ data: { error: 'Forbidden' }, status: 403 }]);

      await expect(rest.subscribe(['doc1'])).rejects.toMatchObject({ code: 403 });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('stops retrying quietly when disconnected mid-backoff', async () => {
      const onError = vi.fn();
      rest.onError(onError);
      globalThis.fetch = mockFetchSequence([{ data: { docIds: [] } }]);

      const promise = rest.subscribe(['doc1']);
      rest.disconnect();
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(promise).resolves.toEqual([]);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('headers', () => {
    it('should include static headers in requests', async () => {
      const r = new PatchesREST('https://api.example.com', {
        clientId: 'test',
        headers: { Authorization: 'Bearer token123' },
      });
      globalThis.fetch = mockFetchResponse({ state: {}, rev: 0 });

      await r.getDoc('doc1');

      const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer token123' });
    });

    it('should call getHeaders for dynamic headers', async () => {
      const r = new PatchesREST('https://api.example.com', {
        clientId: 'test',
        getHeaders: () => ({ Authorization: 'Bearer dynamic' }),
      });
      globalThis.fetch = mockFetchResponse({ state: {}, rev: 0 });

      await r.getDoc('doc1');

      const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer dynamic' });
    });
  });

  describe('URL management', () => {
    it('should update URL without reconnecting (PatchesSync handles reconnect)', async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;

      rest.url = 'https://new-api.example.com';

      // URL is updated but no reconnect — that's PatchesSync's job
      expect(rest.url).toBe('https://new-api.example.com');
      // Still only one EventSource (no disconnect/reconnect)
      expect(MockEventSource.instances.length).toBe(1);
    });
  });

  describe('version operations', () => {
    beforeEach(async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;
    });

    it('should POST to create version', async () => {
      globalThis.fetch = mockFetchResponse('version-123');
      await rest.createVersion('doc1', { name: 'v1' });
      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_versions?clientId=test-client-123');
      expect(init?.method).toBe('POST');
    });

    it('should GET versions list', async () => {
      globalThis.fetch = mockFetchResponse([]);
      await rest.listVersions('doc1');
      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_versions');
    });

    it('should GET version state', async () => {
      globalThis.fetch = mockFetchResponse({ state: {}, rev: 1 });
      await rest.getVersionState('doc1', 'v1');
      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_versions/v1');
    });

    it('should GET version changes', async () => {
      globalThis.fetch = mockFetchResponse([]);
      await rest.getVersionChanges('doc1', 'v1');
      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_versions/v1/_changes');
    });

    it('should PUT to update version', async () => {
      globalThis.fetch = mockFetchResponse(undefined, 204);
      await rest.updateVersion('doc1', 'v1', { name: 'Updated' });
      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_versions/v1?clientId=test-client-123');
      expect(init?.method).toBe('PUT');
    });
  });

  describe('branch operations', () => {
    beforeEach(async () => {
      const p = rest.connect();
      MockEventSource.latest.simulateOpen();
      await p;
    });

    it('should GET branches list', async () => {
      globalThis.fetch = mockFetchResponse([]);
      await rest.listBranches('doc1');
      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_branches');
    });

    it('should GET branches list with since param', async () => {
      globalThis.fetch = mockFetchResponse([]);
      await rest.listBranches('doc1', { since: 9999 });
      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_branches?since=9999');
    });

    it('should POST to create branch', async () => {
      globalThis.fetch = mockFetchResponse('branch-id');
      await rest.createBranch('doc1', 5, { name: 'Feature' });
      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_branches?clientId=test-client-123');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(init?.body as string)).toEqual({ branchedAtRev: 5, name: 'Feature' });
    });

    it('should PUT to update branch', async () => {
      globalThis.fetch = mockFetchResponse({ ok: true });
      await rest.updateBranch('doc1', 'branch-abc', { name: 'Renamed' });
      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_branches/branch-abc?clientId=test-client-123');
      expect(init?.method).toBe('PUT');
      expect(JSON.parse(init?.body as string)).toEqual({ name: 'Renamed' });
    });

    it('should DELETE branch', async () => {
      globalThis.fetch = mockFetchResponse(undefined, 204);
      await rest.deleteBranch('doc1', 'branch-abc');
      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_branches/branch-abc?clientId=test-client-123');
      expect(init?.method).toBe('DELETE');
    });

    it('should POST to merge branch and return the committed changes', async () => {
      const committed = [{ id: 'c1', rev: 6, baseRev: 5, ops: [], created: 0 }];
      globalThis.fetch = mockFetchResponse({ changes: committed });
      const result = await rest.mergeBranch('doc1', 'branch-abc');
      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_branches/branch-abc/_merge?clientId=test-client-123');
      expect(init?.method).toBe('POST');
      expect(result).toEqual(committed);
    });

    it('should return an empty array for a no-op merge (no changes in the response)', async () => {
      globalThis.fetch = mockFetchResponse({ changes: [] });
      expect(await rest.mergeBranch('doc1', 'branch-abc')).toEqual([]);
    });

    it('should encode branchId in URL', async () => {
      globalThis.fetch = mockFetchResponse(undefined, 204);
      await rest.deleteBranch('doc1', 'branch/with/slashes');
      const [url] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/docs/doc1/_branches/branch%2Fwith%2Fslashes?clientId=test-client-123');
    });
  });

  describe('onClientIdRejected', () => {
    const rejectedWith = (code: string) =>
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        json: () => Promise.resolve({ error: 'This client id belongs to another user', data: { code } }),
      });

    it('emits when the server says the clientId belongs to someone else, and still rejects', async () => {
      const seen: string[] = [];
      rest.onClientIdRejected(id => seen.push(id));
      globalThis.fetch = rejectedWith('CLIENT_ID_IN_USE');
      await expect(rest.subscribe('doc1')).rejects.toThrow();
      expect(seen).toEqual(['test-client-123']);
    });

    it('emits for a refused stream-token mint too', async () => {
      const seen: string[] = [];
      rest = new PatchesREST('https://api.example.com', { clientId: 'test-client-123', streamToken: true });
      rest.onClientIdRejected(id => seen.push(id));
      globalThis.fetch = rejectedWith('CLIENT_ID_IN_USE');
      await expect(rest.connect()).rejects.toThrow();
      expect(seen).toEqual(['test-client-123']);
    });

    it('stays quiet for any other 403', async () => {
      const seen: string[] = [];
      rest.onClientIdRejected(id => seen.push(id));
      globalThis.fetch = rejectedWith('SOMETHING_ELSE');
      await expect(rest.getDoc('doc1')).rejects.toThrow();
      expect(seen).toEqual([]);
    });
  });

  describe('streamToken: authorized stream opens', () => {
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    beforeEach(() => {
      rest = new PatchesREST('https://api.example.com', { clientId: 'test-client-123', streamToken: true });
      globalThis.fetch = mockFetchResponse({ token: 'tok-1' });
    });

    it('mints a token with an authenticated POST, then opens the stream with it', async () => {
      const p = rest.connect();
      await flush();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect(url).toBe('https://api.example.com/events/test-client-123/token?clientId=test-client-123');
      expect(init).toMatchObject({ method: 'POST', credentials: 'include' });

      MockEventSource.latest.simulateOpen();
      await p;
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?token=tok-1');
      expect(rest.state).toBe('connected');
    });

    it('carries the resume cursor alongside the token', async () => {
      const p = rest.connect('42');
      await flush();
      MockEventSource.latest.simulateOpen();
      await p;
      expect(MockEventSource.latest.url).toBe(
        'https://api.example.com/events/test-client-123?token=tok-1&lastEventId=42'
      );
      expect(rest.lastEventId).toBe('42');
    });

    it('sends the configured auth headers on the mint', async () => {
      rest = new PatchesREST('https://api.example.com', {
        clientId: 'test-client-123',
        streamToken: true,
        headers: { Authorization: 'Bearer abc' },
      });
      rest.connect().catch(() => {});
      await flush();
      const [, init] = vi.mocked(globalThis.fetch).mock.calls[0];
      expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer abc' });
    });

    it('overlapping connect() calls share one mint and open one stream', async () => {
      const a = rest.connect();
      const b = rest.connect();
      await flush();
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(MockEventSource.instances.length).toBe(1);
      MockEventSource.latest.simulateOpen();
      await Promise.all([a, b]);
    });

    it('opens nothing when disconnected while the mint is in flight', async () => {
      const p = rest.connect();
      rest.disconnect();
      await p;
      expect(MockEventSource.instances.length).toBe(0);
      expect(rest.state).toBe('disconnected');
    });

    it('a connect() after disconnect() mid-mint gets its own mint and cursor (no stale resume)', async () => {
      let release!: (v: any) => void;
      globalThis.fetch = vi
        .fn()
        .mockImplementationOnce(() => new Promise(resolve => (release = resolve)))
        .mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          json: () => Promise.resolve({ token: 'tok-2' }),
        });

      const stale = rest.connect('42');
      rest.disconnect();
      const cold = rest.connect();
      expect(rest.state).toBe('connecting');
      await flush();
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(MockEventSource.instances.length).toBe(1);
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?token=tok-2');

      // The superseded mint resolving late opens nothing.
      release({ ok: true, status: 200, statusText: 'OK', json: () => Promise.resolve({ token: 'tok-1' }) });
      await stale;
      expect(MockEventSource.instances.length).toBe(1);

      MockEventSource.latest.simulateOpen();
      await cold;
      expect(rest.resumedStream).toBe(false);
    });

    it('going offline mid-mint opens nothing and leaves the reconnect to the online listener', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect('42');
        (onlineState as any).isOffline = true;
        await vi.advanceTimersByTimeAsync(0);
        await p;
        expect(MockEventSource.instances.length).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1); // no backoff retry while offline
        expect(rest.lastEventId).toBe('42'); // the cursor the online listener resumes from
      } finally {
        (onlineState as any).isOffline = false;
        vi.useRealTimers();
      }
    });

    it('going offline mid-mint reads disconnected, and coming back online opens fresh with the cursor', async () => {
      let release!: (v: any) => void;
      globalThis.fetch = vi
        .fn()
        .mockImplementationOnce(() => new Promise(resolve => (release = resolve)))
        .mockResolvedValue({
          ok: true,
          status: 200,
          statusText: 'OK',
          json: () => Promise.resolve({ token: 'tok-2' }),
        });

      const stale = rest.connect('42');
      expect(rest.state).toBe('connecting');
      await flush(); // the mint's POST is in flight
      const onOnline = vi.mocked(onlineState.onOnlineChange).mock.calls[0][0];

      onOnline(false);
      expect(rest.state).toBe('disconnected');

      // The superseded mint settling during the offline spell opens nothing and keeps the state.
      release({ ok: true, status: 200, statusText: 'OK', json: () => Promise.resolve({ token: 'tok-1' }) });
      await stale;
      expect(MockEventSource.instances.length).toBe(0);
      expect(rest.state).toBe('disconnected');

      onOnline(true);
      expect(rest.state).toBe('connecting');
      await flush();
      expect(MockEventSource.latest.url).toBe(
        'https://api.example.com/events/test-client-123?token=tok-2&lastEventId=42'
      );
    });

    it('coming back online when the mint fails without a response leaves no unhandled rejection (DAB-2270)', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      const proc = (globalThis as any).process;
      proc.on('unhandledRejection', onUnhandled);
      vi.useFakeTimers();
      try {
        const p = rest.connect('42');
        await vi.advanceTimersByTimeAsync(0);
        MockEventSource.latest.simulateOpen();
        await p;
        const onOnline = vi.mocked(onlineState.onOnlineChange).mock.calls[0][0];

        onOnline(false);
        expect(rest.state).toBe('disconnected');

        // The browser fires `online` before the network is really back: the mint's POST fails.
        globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
        onOnline(true);
        vi.useRealTimers();
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(rest.state).toBe('error');
        expect(unhandled).toEqual([]);
      } finally {
        vi.useRealTimers();
        proc.off('unhandledRejection', onUnhandled);
      }
    });

    it('a mint that settles while offline (no listener event yet) also reads disconnected', async () => {
      const p = rest.connect('42');
      (onlineState as any).isOffline = true;
      try {
        await p;
        expect(rest.state).toBe('disconnected');
      } finally {
        (onlineState as any).isOffline = false;
      }
    });

    it('a mint refused with CLIENT_ID_IN_USE is not retried (the id can never succeed)', async () => {
      vi.useFakeTimers();
      try {
        globalThis.fetch = vi.fn().mockResolvedValue({
          ok: false,
          status: 403,
          statusText: 'Forbidden',
          json: () => Promise.resolve({ error: 'taken', data: { code: 'CLIENT_ID_IN_USE' } }),
        });
        const seen: string[] = [];
        rest.onClientIdRejected(id => seen.push(id));
        await expect(rest.connect()).rejects.toThrow();
        expect(rest.state).toBe('error');
        await vi.advanceTimersByTimeAsync(120_000);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(seen).toEqual(['test-client-123']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a refused mint fails the open, then the backoff reconnect mints again', async () => {
      vi.useFakeTimers();
      try {
        globalThis.fetch = vi
          .fn()
          .mockResolvedValueOnce({
            ok: false,
            status: 403,
            statusText: 'Forbidden',
            json: () => Promise.resolve({ error: 'nope' }),
          })
          .mockResolvedValue({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: () => Promise.resolve({ token: 'tok-2' }),
          });

        await expect(rest.connect()).rejects.toThrow();
        expect(rest.state).toBe('error');
        expect(MockEventSource.instances.length).toBe(0);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(globalThis.fetch).toHaveBeenCalledTimes(2);
        expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?token=tok-2');
        MockEventSource.latest.simulateOpen();
        expect(rest.state).toBe('connected');
      } finally {
        vi.useRealTimers();
      }
    });

    it('opens tokenless when the server has no mint route (404: it predates stream tokens)', async () => {
      globalThis.fetch = mockFetchResponse({ error: 'Not Found' }, 404);
      const p = rest.connect('7');
      await flush();
      MockEventSource.latest.simulateOpen();
      await p;
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/test-client-123?lastEventId=7');
    });

    it('a response without a token is a failed mint', async () => {
      globalThis.fetch = mockFetchResponse({});
      await expect(rest.connect()).rejects.toThrow('Stream token response had no token');
      expect(MockEventSource.instances.length).toBe(0);
    });

    it('re-mints before rebuilding a stream the server refused (fatal error)', async () => {
      vi.useFakeTimers();
      try {
        const p = rest.connect();
        await vi.advanceTimersByTimeAsync(0);
        const es = MockEventSource.latest;
        es.simulateOpen();
        await p;

        // e.g. the server answered the browser's auto-reconnect 401 (token no longer valid).
        es.readyState = MockEventSource.CLOSED;
        es.simulateError();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(globalThis.fetch).toHaveBeenCalledTimes(2);
        expect(MockEventSource.instances.length).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('is off by default: no mint, no token in the URL', async () => {
      const plain = new PatchesREST('https://api.example.com', { clientId: 'plain' });
      const p = plain.connect();
      MockEventSource.latest.simulateOpen();
      await p;
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(MockEventSource.latest.url).toBe('https://api.example.com/events/plain');
      plain.disconnect();
    });
  });
});
