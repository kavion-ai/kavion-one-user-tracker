import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { createTracker, sanitizeEvent, splitBatch } from "../src/index";
import type { ClientEvent, IngestBody, StorageLike, TrackerConfig, TrackerSessionInfo } from "../src/index";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function memoryStorage(): StorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = {};
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
}

function session(overrides: Partial<TrackerSessionInfo> = {}): TrackerSessionInfo {
  return {
    enabled: true,
    token: "tok-1",
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    ingest_url: "https://ingest.example/",
    flush_delay_ms: 50,
    track_ui: true,
    excluded_features: ["permissions", "home"],
    ...overrides,
  };
}

interface FakeFetch {
  fn: typeof fetch;
  calls: { url: string; body: IngestBody; headers: Record<string, string>; keepalive?: boolean }[];
}

function fakeFetch(statuses: number[] = []): FakeFetch {
  const calls: FakeFetch["calls"] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      body: JSON.parse(String(init.body)),
      headers: (init.headers || {}) as Record<string, string>,
      keepalive: init.keepalive,
    });
    const status = statuses.length ? statuses.shift()! : 202;
    return { status } as Response;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function makeTracker(extra: Partial<TrackerConfig> = {}, sess = session()) {
  const fetcher = fakeFetch();
  let sessionCalls = 0;
  const tracker = createTracker({
    getSession: async () => {
      sessionCalls += 1;
      return sess;
    },
    getAuthToken: () => "jwt-1",
    fetch: fetcher.fn,
    storage: memoryStorage(),
    sessionStorage: memoryStorage(),
    retryBaseMs: 1,
    ...extra,
  });
  return { tracker, fetcher, sessionCalls: () => sessionCalls };
}

describe("batching", () => {
  it("sends one batch per window (2 min, here 50 ms) counted from the FIRST event", async () => {
    const { tracker, fetcher } = makeTracker();
    await tracker.start();
    tracker.track("click", { feature: "documents" });
    await wait(30);
    tracker.track("click", { feature: "documents" });
    await wait(10);
    tracker.track("download", { feature: "documents" });
    assert.equal(fetcher.calls.length, 0, "reads wait for the window");
    await wait(30);
    // 70 ms after the first event: a debounce would still be waiting.
    assert.equal(fetcher.calls.length, 1, "later events must not move the window");
    assert.equal(fetcher.calls[0].body.events.length, 3);
    assert.equal(fetcher.calls[0].body.token, "tok-1");
    assert.equal(fetcher.calls[0].body.sdk.name, "kavion-one-user-tracker");
    await tracker.shutdown();
  });

  for (const type of ["create", "update", "delete", "upload", "status_change"] as const) {
    it(`sends a ${type} event at once, with what is queued`, async () => {
      const { tracker, fetcher } = makeTracker({}, session({ flush_delay_ms: 60_000 }));
      await tracker.start();
      tracker.track("page_view", { feature: "documents" });
      tracker.track(type, { feature: "documents" });
      await wait(5);
      assert.equal(fetcher.calls.length, 1);
      assert.deepEqual(fetcher.calls[0].body.events.map((e) => e.type), ["page_view", type]);
      await tracker.shutdown();
    });
  }

  it("sends a click on a Delete button at once, other clicks wait", async () => {
    const { tracker, fetcher } = makeTracker({}, session({ flush_delay_ms: 60_000 }));
    await tracker.start();
    tracker.track("click", { feature: "documents", props: { intent: "download" } });
    await wait(5);
    assert.equal(fetcher.calls.length, 0);
    tracker.track("click", { feature: "documents", props: { intent: "delete" } });
    await wait(5);
    assert.equal(fetcher.calls.length, 1);
    assert.equal(fetcher.calls[0].body.events.length, 2);
    await tracker.shutdown();
  });

  it("immediateTypes overrides the default list", async () => {
    const { tracker, fetcher } = makeTracker({ immediateTypes: ["view"] }, session({ flush_delay_ms: 60_000 }));
    await tracker.start();
    tracker.track("delete", { feature: "documents" });
    await wait(5);
    assert.equal(fetcher.calls.length, 0);
    tracker.track("view", { feature: "documents" });
    await wait(5);
    assert.equal(fetcher.calls.length, 1);
    await tracker.shutdown();
  });

  it("sends what was left from the last page as soon as it starts", async () => {
    const storage = memoryStorage();
    const left = sanitizeEvent({
      event_id: "old-1", ts: new Date().toISOString(), seq: 1, session_id: "s", action_id: null,
      type: "click", action: "documents.click", feature: "documents",
    } as ClientEvent);
    storage.setItem("kt_pending_v1", JSON.stringify([left]));
    const { tracker, fetcher } = makeTracker({ storage }, session({ flush_delay_ms: 60_000 }));
    await tracker.start();
    await wait(5);
    assert.equal(fetcher.calls.length, 1);
    assert.equal(fetcher.calls[0].body.events[0].event_id, "old-1");
    await tracker.shutdown();
  });

  it("sends nothing while the queue is empty", async () => {
    const { tracker, fetcher } = makeTracker();
    await tracker.start();
    await wait(120);
    await tracker.flush();
    assert.equal(fetcher.calls.length, 0);
    await tracker.shutdown();
  });

  it("flushes immediately when maxBatchSize is reached", async () => {
    const { tracker, fetcher } = makeTracker({ maxBatchSize: 2 });
    await tracker.start();
    tracker.track("click", { feature: "documents" });
    tracker.track("click", { feature: "documents" });
    await wait(5);
    assert.equal(fetcher.calls.length, 1);
    await tracker.shutdown();
  });

  it("numbers events with a monotonic seq and one session id", async () => {
    const { tracker, fetcher } = makeTracker();
    await tracker.start();
    tracker.track("click", { feature: "documents" });
    tracker.track("view", { feature: "documents" });
    await tracker.flush();
    const [a, b] = fetcher.calls[0].body.events;
    assert.equal(b.seq, a.seq + 1);
    assert.equal(a.session_id, b.session_id);
    assert.notEqual(a.event_id, b.event_id);
    await tracker.shutdown();
  });
});

describe("feature exclusion and switches", () => {
  it("drops events of excluded features", async () => {
    const { tracker, fetcher } = makeTracker();
    await tracker.start();
    assert.equal(tracker.track("click", { feature: "permissions" }), null);
    tracker.track("click", { feature: "documents" });
    await tracker.flush();
    assert.deepEqual(
      fetcher.calls[0].body.events.map((e) => e.feature),
      ["documents"],
    );
    await tracker.shutdown();
  });

  it("drops events when resolveFeature returns null", async () => {
    const { tracker } = makeTracker({ resolveFeature: () => null });
    await tracker.start();
    // No window in node → no path → only explicit features are tracked.
    assert.equal(tracker.track("click"), null);
    await tracker.shutdown();
  });

  it("records nothing when the session is disabled", async () => {
    const { tracker, fetcher } = makeTracker({}, session({ enabled: false, token: null }));
    const started = await tracker.start();
    assert.equal(started, false);
    assert.equal(tracker.track("click", { feature: "documents" }), null);
    await tracker.flush();
    assert.equal(fetcher.calls.length, 0);
  });

  it("records nothing when UI tracking is switched off", async () => {
    const { tracker } = makeTracker({}, session({ track_ui: false }));
    assert.equal(await tracker.start(), false);
    assert.equal(tracker.track("click", { feature: "documents" }), null);
  });
});

describe("transport", () => {
  it("refreshes the token once on 401 and retries", async () => {
    const fetcher = fakeFetch([401, 202]);
    let n = 0;
    const tracker = createTracker({
      getSession: async () => session({ token: `tok-${++n}` }),
      getAuthToken: () => "jwt-1",
      fetch: fetcher.fn,
      storage: memoryStorage(),
      sessionStorage: memoryStorage(),
      retryBaseMs: 1,
    });
    await tracker.start();
    tracker.track("click", { feature: "documents" });
    await tracker.flush();
    assert.equal(fetcher.calls.length, 2);
    assert.equal(fetcher.calls[0].body.token, "tok-1");
    assert.equal(fetcher.calls[1].body.token, "tok-2");
    await tracker.shutdown();
  });

  it("retries 5xx three times, then persists the events offline", async () => {
    const fetcher = fakeFetch([503, 503, 503, 503]);
    const storage = memoryStorage();
    const tracker = createTracker({
      getSession: async () => session(),
      getAuthToken: () => "jwt-1",
      fetch: fetcher.fn,
      storage,
      sessionStorage: memoryStorage(),
      retryBaseMs: 1,
    });
    await tracker.start();
    tracker.track("delete", { feature: "documents" });
    await tracker.flush();
    assert.equal(fetcher.calls.length, 4);
    const pending = JSON.parse(storage.data.kt_pending_v1) as ClientEvent[];
    assert.equal(pending.length, 1);
    assert.equal(pending[0].type, "delete");
    await tracker.shutdown();

    // Next start resends what was persisted.
    const next = fakeFetch();
    const again = createTracker({
      getSession: async () => session(),
      getAuthToken: () => "jwt-1",
      fetch: next.fn,
      storage,
      sessionStorage: memoryStorage(),
    });
    await again.start();
    await again.flush();
    assert.equal(next.calls[0].body.events[0].type, "delete");
    assert.equal(storage.data.kt_pending_v1, undefined);
    await again.shutdown();
  });

  it("uses apiIngestUrl when the session has no ingest_url", async () => {
    const { tracker, fetcher } = makeTracker(
      { apiIngestUrl: "https://api.example/api/v1/user-tracker/ingest/" },
      session({ ingest_url: "" }),
    );
    await tracker.start();
    tracker.track("click", { feature: "documents" });
    await tracker.flush();
    assert.equal(fetcher.calls[0].url, "https://api.example/api/v1/user-tracker/ingest/");
    await tracker.shutdown();
  });
});

describe("authentication", () => {
  it("sends the access JWT as a Bearer header on every ingest call", async () => {
    const { tracker, fetcher } = makeTracker();
    await tracker.start();
    tracker.track("click", { feature: "documents" });
    await tracker.flush();
    assert.equal(fetcher.calls[0].headers.Authorization, "Bearer jwt-1");
    await tracker.shutdown();
  });

  it("reads a fresh token for each call (async getter)", async () => {
    let n = 0;
    const { tracker, fetcher } = makeTracker({ getAuthToken: async () => `jwt-${++n}` });
    await tracker.start();
    tracker.track("click", { feature: "documents" });
    await tracker.flush();
    tracker.track("click", { feature: "documents" });
    await tracker.flush();
    assert.deepEqual(
      fetcher.calls.map((c) => c.headers.Authorization),
      ["Bearer jwt-1", "Bearer jwt-2"],
    );
    await tracker.shutdown();
  });

  it("sends nothing without a token and keeps the events", async () => {
    const storage = memoryStorage();
    const { tracker, fetcher } = makeTracker({ getAuthToken: () => null, storage });
    await tracker.start();
    tracker.track("delete", { feature: "documents" });
    await tracker.flush();
    assert.equal(fetcher.calls.length, 0);
    assert.equal((JSON.parse(storage.data.kt_pending_v1) as ClientEvent[])[0].type, "delete");
    await tracker.shutdown();
  });

  it("page exit uses fetch keepalive with the Authorization header", async () => {
    const { tracker, fetcher } = makeTracker({ flushDelayMs: 60_000 });
    await tracker.start();
    tracker.track("click", { feature: "documents" });
    await tracker.flush(); // primes the cached token
    tracker.track("download", { feature: "documents" });
    (tracker as unknown as { flushOnExit: () => void }).flushOnExit();
    const last = fetcher.calls[fetcher.calls.length - 1];
    assert.equal(last.keepalive, true);
    assert.equal(last.headers.Authorization, "Bearer jwt-1");
    assert.equal(last.body.events[0].type, "download");
    await tracker.shutdown();
  });
});

describe("correlation headers", () => {
  it("adds headers only while tracking is active", async () => {
    const { tracker } = makeTracker();
    let handler: ((c: { headers?: Record<string, string> }) => { headers?: Record<string, string> }) | null = null;
    const axiosLike = {
      interceptors: {
        request: {
          use: (fn: typeof handler) => {
            handler = fn;
            return 1;
          },
          eject: () => undefined,
        },
      },
    };
    tracker.attachAxios(axiosLike as never);
    assert.deepEqual(handler!({ headers: {} }).headers, {});
    await tracker.start();
    const headers = handler!({ headers: {} }).headers!;
    assert.equal(headers["X-KT-Session-Id"], tracker.currentSessionId);
    await tracker.shutdown();
  });
});

describe("payload limits", () => {
  const event = (i: number, pad = 0): ClientEvent => ({
    event_id: `e${i}`,
    ts: new Date().toISOString(),
    seq: i,
    session_id: "s",
    action_id: null,
    type: "click",
    action: "x".repeat(pad),
    feature: "documents",
    sub_feature: null,
    page: null,
    target: null,
    document: null,
    props: null,
    duration_ms: null,
    viewport: null,
  });

  it("never puts more than maxEvents in one request", () => {
    const events = Array.from({ length: 1201 }, (_, i) => event(i));
    const chunks = splitBatch(events, 500);
    assert.deepEqual(chunks.map((c) => c.length), [500, 500, 201]);
  });

  it("keeps each request under the byte budget", () => {
    const events = Array.from({ length: 40 }, (_, i) => event(i, 30_000));
    const chunks = splitBatch(events, 500, 512 * 1024);
    for (const chunk of chunks) {
      assert.ok(JSON.stringify(chunk).length < 512 * 1024);
    }
    assert.equal(chunks.flat().length, 40);
  });

  it("truncates props over 4 KB and caps long strings", () => {
    const big = { ...event(1), action: "a".repeat(2000), props: { blob: "b".repeat(5000) } };
    const out = sanitizeEvent(big);
    assert.equal(out.action.length, 512);
    assert.deepEqual(Object.keys(out.props!), ["_truncated", "_original_bytes"]);
  });
});
