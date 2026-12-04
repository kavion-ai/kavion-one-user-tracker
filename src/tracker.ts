import { classifyClick, describeTarget, documentFromDom, findActionable } from "./dom.js";
import type {
  AxiosLikeInstance,
  AxiosLikeRequestConfig,
  ClientEvent,
  DocumentRef,
  IngestBody,
  ResolvedFeature,
  StorageLike,
  TrackerConfig,
  TrackerEventType,
  TrackerSessionInfo,
  TrackOptions,
} from "./types.js";
import {
  hasWindow,
  MAX_BODY_BYTES,
  MAX_EVENTS_PER_REQUEST,
  safeStorage,
  sanitizeEvent,
  sleep,
  splitBatch,
  uuid,
} from "./utils.js";

export const SDK_NAME = "kavion-one-user-tracker";
export const SDK_VERSION = "0.3.0";

const SESSION_ID_KEY = "kt_session_id";
const SEQ_KEY = "kt_seq";
const STARTED_KEY = "kt_session_started";
const PENDING_KEY = "kt_pending_v1";
const MAX_PENDING = 1000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const ACTION_WINDOW_MS = 5000;
const DEFAULT_FLUSH_INTERVAL_MS = 120_000;

/**
 * Event types sent at once: the user created, changed or deleted something
 * (C/U/D), so the record should not wait for the next batch window.
 */
export const IMMEDIATE_TYPES: readonly TrackerEventType[] = [
  "create",
  "update",
  "delete",
  "upload",
  "status_change",
  "restore",
  "form_submit",
];
/** Click intents (button labels) that start a C/U/D action. */
const IMMEDIATE_INTENTS = new Set(["delete", "upload", "restore"]);
const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 500;
const ERROR_LIMIT_PER_MINUTE = 10;

export const HEADER_SESSION = "X-KT-Session-Id";
export const HEADER_ACTION = "X-KT-Action-Id";

type State = "idle" | "starting" | "active" | "disabled" | "stopped";

type SendResult = "ok" | "drop" | "retry";

interface HistoryPatch {
  push: History["pushState"];
  replace: History["replaceState"];
  patchedPush: History["pushState"];
  patchedReplace: History["replaceState"];
}

export class Tracker {
  private readonly config: TrackerConfig;
  private state: State = "idle";
  private session: TrackerSessionInfo | null = null;
  private sessionPromise: Promise<TrackerSessionInfo | null> | null = null;
  private queue: ClientEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending: Promise<void> = Promise.resolve();
  private seq = 0;
  private readonly sessionId: string;
  private lastClick: { id: string; at: number } | null = null;
  private lastPath: string | null = null;
  private context: Record<string, unknown> = {};
  private readonly cleanups: Array<() => void> = [];
  private historyPatch: HistoryPatch | null = null;
  private errorWindow: { start: number; count: number } = { start: 0, count: 0 };
  private readonly local: StorageLike | null;
  private readonly perTab: StorageLike | null;

  constructor(config: TrackerConfig) {
    this.config = config;
    this.local = config.storage !== undefined ? config.storage : safeStorage("localStorage");
    this.perTab =
      config.sessionStorage !== undefined ? config.sessionStorage : safeStorage("sessionStorage");
    this.sessionId = this.loadSessionId();
    this.seq = Number(this.read(this.perTab, SEQ_KEY) || "0") || 0;
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  /** Loads the session; installs auto-capture when tracking is enabled. */
  async start(): Promise<boolean> {
    if (this.state !== "idle") return this.state === "active";
    this.state = "starting";
    const session = await this.ensureSession();
    if ((this.state as State) === "stopped") return false;
    // `track_ui: false` means the super admin switched UI tracking off for
    // this client: record nothing at all (API events are synced server-side).
    if (!session || !session.enabled || !session.token || session.track_ui === false) {
      this.disable();
      return false;
    }
    this.state = "active";
    this.restorePending();
    this.installAutoCapture();
    // Entering the page: send what the start produced (session start, the
    // first page view, events left over from the last page) right away.
    if (this.queue.length) void this.flush();
    return true;
  }

  /** Flushes what is queued and removes every listener. */
  async shutdown(): Promise<void> {
    if (this.state === "active" || this.state === "starting") {
      await this.flush();
    }
    this.teardown();
    this.state = "stopped";
  }

  get isActive(): boolean {
    return this.state === "active";
  }

  get currentSessionId(): string {
    return this.sessionId;
  }

  setContext(props: Record<string, unknown>): void {
    this.context = { ...this.context, ...props };
  }

  // ------------------------------------------------------------------
  // Public tracking API
  // ------------------------------------------------------------------

  track(type: TrackerEventType, options: TrackOptions = {}): ClientEvent | null {
    return this.record(type, options, null);
  }

  private record(
    type: TrackerEventType,
    options: TrackOptions,
    page: { path: string; referrer: string | null } | null,
  ): ClientEvent | null {
    if (this.state === "disabled" || this.state === "stopped") return null;
    const event = this.build(type, options, page);
    if (event) this.enqueue(event);
    return event;
  }

  trackDocument(
    type: TrackerEventType,
    document: DocumentRef,
    options: TrackOptions = {},
  ): ClientEvent | null {
    return this.track(type, {
      ...options,
      document,
      action: options.action ?? `document.${type}`,
    });
  }

  trackPage(path?: string, options: TrackOptions = {}): ClientEvent | null {
    const current = path ?? this.currentPath();
    if (current === null) return null;
    const referrer = this.lastPath;
    this.lastPath = current;
    return this.record(
      "page_view",
      { ...options, action: options.action ?? "page.view" },
      { path: current, referrer },
    );
  }

  /** Headers that link the next API calls to the last click. */
  getCorrelationHeaders(): Record<string, string> {
    if (this.state !== "active") return {};
    const headers: Record<string, string> = { [HEADER_SESSION]: this.sessionId };
    if (this.lastClick && Date.now() - this.lastClick.at <= ACTION_WINDOW_MS) {
      headers[HEADER_ACTION] = this.lastClick.id;
    }
    return headers;
  }

  /**
   * Adds the correlation headers to every request of an axios instance.
   * Headers are only added while tracking is active, so a backend without
   * the tracker (and without the CORS allow-list entries) is never affected.
   * Returns a function that removes the interceptor.
   */
  attachAxios(instance: AxiosLikeInstance): () => void {
    const id = instance.interceptors.request.use((config: AxiosLikeRequestConfig) => {
      const extra = this.getCorrelationHeaders();
      const keys = Object.keys(extra);
      if (!keys.length) return config;
      if (!config.headers) config.headers = {};
      for (const key of keys) {
        if (typeof config.headers.set === "function") config.headers.set(key, extra[key]);
        else config.headers[key] = extra[key];
      }
      return config;
    });
    const eject = () => instance.interceptors.request.eject(id);
    this.cleanups.push(eject);
    return eject;
  }

  /** Sends everything queued now (normal fetch). */
  flush(): Promise<void> {
    this.clearTimer();
    if (!this.queue.length) return this.sending;
    const batch = this.queue.splice(0, this.queue.length);
    this.sending = this.sending.then(() => this.sendAll(batch)).catch((err) => this.log("flush failed", err));
    return this.sending;
  }

  // ------------------------------------------------------------------
  // Building events
  // ------------------------------------------------------------------

  private build(
    type: TrackerEventType,
    options: TrackOptions,
    page: { path: string; referrer: string | null } | null,
  ): ClientEvent | null {
    const path = page ? page.path : this.currentPath();
    let resolved: ResolvedFeature | null = null;
    if (options.feature) {
      resolved = { feature: options.feature, sub_feature: options.sub_feature ?? null };
    } else if (path !== null && this.config.resolveFeature) {
      resolved = this.config.resolveFeature(path);
    } else if (path !== null) {
      resolved = { feature: "other" };
    }
    if (!resolved) return null;
    if (this.isExcluded(resolved.feature)) return null;

    const props = { ...this.context, ...(options.props || {}) };
    const referrer = page ? page.referrer : null;

    this.seq += 1;
    this.write(this.perTab, SEQ_KEY, String(this.seq));

    let event: ClientEvent | null = sanitizeEvent({
      event_id: uuid(),
      ts: new Date().toISOString(),
      seq: this.seq,
      session_id: this.sessionId,
      action_id: options.action_id ?? this.recentActionId(),
      type,
      action: options.action
        ? options.action.replace("__feature__", resolved.feature)
        : `${resolved.feature}.${type}`,
      feature: resolved.feature,
      sub_feature: options.sub_feature ?? resolved.sub_feature ?? null,
      page:
        path === null
          ? null
          : {
              path,
              route: resolved.route ?? undefined,
              title: hasWindow() ? document.title : undefined,
              referrer: referrer || undefined,
            },
      target: options.target ?? null,
      document: options.document ?? null,
      props: Object.keys(props).length ? props : null,
      duration_ms: options.duration_ms ?? null,
      viewport: hasWindow() ? { w: window.innerWidth, h: window.innerHeight } : null,
    });
    if (this.config.beforeSend) {
      try {
        event = this.config.beforeSend(event);
      } catch (err) {
        this.log("beforeSend threw", err);
      }
    }
    return event;
  }

  private currentPath(): string | null {
    if (!hasWindow()) return null;
    let path = window.location.pathname || "/";
    const base = this.config.basePath;
    if (base && base !== "/" && (path === base || path.startsWith(`${base}/`))) {
      path = path.slice(base.length) || "/";
    }
    return path;
  }

  private recentActionId(): string | null {
    if (this.lastClick && Date.now() - this.lastClick.at <= ACTION_WINDOW_MS) return this.lastClick.id;
    return null;
  }

  private isExcluded(feature: string): boolean {
    const excluded = this.session?.excluded_features;
    return !!excluded && excluded.includes(feature);
  }

  // ------------------------------------------------------------------
  // Queue + batch window
  // ------------------------------------------------------------------

  /**
   * C/U/D events (and a full batch) go out at once, together with whatever
   * is queued. Everything else waits for the batch window.
   */
  private enqueue(event: ClientEvent): void {
    this.queue.push(event);
    if (this.state !== "active") return; // sent once start() finishes
    if (this.queue.length >= this.batchSize() || this.isImmediate(event)) {
      void this.flush();
      return;
    }
    this.schedule();
  }

  private isImmediate(event: ClientEvent): boolean {
    const types = this.config.immediateTypes ?? IMMEDIATE_TYPES;
    if (types.includes(event.type)) return true;
    const intent = event.props && (event.props as Record<string, unknown>).intent;
    return event.type === "click" && typeof intent === "string" && IMMEDIATE_INTENTS.has(intent);
  }

  /**
   * Opens the batch window on the first queued event: the batch goes out
   * N ms later. Later events join it without moving it, so a busy user
   * still sends at most one batch per window.
   */
  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.flushDelay());
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private flushDelay(): number {
    return this.session?.flush_delay_ms ?? this.config.flushDelayMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  }

  private batchSize(): number {
    return Math.max(1, Math.min(this.config.maxBatchSize ?? 100, MAX_EVENTS_PER_REQUEST));
  }

  // ------------------------------------------------------------------
  // Session / token
  // ------------------------------------------------------------------

  private async ensureSession(force = false): Promise<TrackerSessionInfo | null> {
    if (!force && this.session && !this.expiresSoon(this.session)) return this.session;
    if (this.sessionPromise) return this.sessionPromise;
    this.sessionPromise = (async () => {
      try {
        const session = await this.config.getSession();
        this.session = session;
        return session;
      } catch (err) {
        this.log("getSession failed", err);
        return this.session; // keep using the old one if we had it
      } finally {
        this.sessionPromise = null;
      }
    })();
    return this.sessionPromise;
  }

  private expiresSoon(session: TrackerSessionInfo): boolean {
    if (!session.expires_at) return false;
    const at = Date.parse(session.expires_at);
    return Number.isFinite(at) && at - Date.now() < TOKEN_REFRESH_MARGIN_MS;
  }

  private ingestUrl(): string | null {
    return this.session?.ingest_url || this.config.apiIngestUrl || null;
  }

  // ------------------------------------------------------------------
  // Transport
  // ------------------------------------------------------------------

  private async sendAll(events: ClientEvent[]): Promise<void> {
    const session = await this.ensureSession();
    if (!session || !session.enabled || !session.token) {
      this.disable();
      return;
    }
    const allowed = events.filter((e) => !this.isExcluded(e.feature));
    for (const chunk of splitBatch(allowed, this.batchSize(), MAX_BODY_BYTES)) {
      const ok = await this.sendWithRetry(chunk);
      if (!ok) this.persist(chunk);
    }
  }

  private async sendWithRetry(events: ClientEvent[]): Promise<boolean> {
    let refreshed = false;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const result = await this.post(events);
      if (result === "ok" || result === "drop") return true;
      if (result === "retry-auth" && !refreshed) {
        refreshed = true;
        const session = await this.ensureSession(true);
        if (!session || !session.enabled) {
          this.disable();
          return true;
        }
        attempt -= 1; // an auth refresh does not use up a retry
        continue;
      }
      if (attempt < MAX_RETRIES) await sleep((this.config.retryBaseMs ?? BASE_BACKOFF_MS) * 2 ** attempt);
    }
    return false;
  }

  private body(events: ClientEvent[]): string {
    const body: IngestBody = {
      token: this.session?.token || "",
      sdk: { name: SDK_NAME, version: this.config.sdkVersion || SDK_VERSION },
      sent_at: new Date().toISOString(),
      events,
    };
    return JSON.stringify(body);
  }

  /** Latest access JWT, kept for the synchronous page-exit flush. */
  private authToken: string | null = null;

  private async refreshAuthToken(): Promise<string | null> {
    try {
      this.authToken = (await this.config.getAuthToken()) || null;
    } catch (err) {
      this.log("getAuthToken failed", err);
      this.authToken = null;
    }
    return this.authToken;
  }

  private headers(token: string): Record<string, string> {
    return {
      "Content-Type": "text/plain;charset=UTF-8",
      Authorization: `Bearer ${token}`,
    };
  }

  private async post(events: ClientEvent[]): Promise<SendResult | "retry-auth"> {
    const url = this.ingestUrl();
    const fetchImpl = this.config.fetch || (typeof fetch !== "undefined" ? fetch : null);
    if (!url || !fetchImpl) return "drop";
    const token = await this.refreshAuthToken();
    if (!token) return "retry"; // logged out or token not ready: keep the batch
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: this.headers(token),
        body: this.body(events),
        credentials: "omit",
        keepalive: false,
      });
      if (response.status >= 200 && response.status < 300) return "ok";
      // 401: no or bad token. 403: the API Gateway authorizer denied the JWT.
      if (response.status === 401 || response.status === 403) return "retry-auth";
      if (response.status === 413 && events.length > 1) {
        const half = Math.ceil(events.length / 2);
        const a = await this.sendWithRetry(events.slice(0, half));
        const b = await this.sendWithRetry(events.slice(half));
        return a && b ? "ok" : "retry";
      }
      if (response.status === 429 || response.status >= 500) return "retry";
      this.log(`ingest rejected batch with ${response.status}`);
      return "drop"; // 400/413 single: retrying will not help
    } catch (err) {
      this.log("ingest network error", err);
      return "retry";
    }
  }

  /**
   * Page is going away: send what is queued with `fetch(..., {keepalive})`
   * (no retries possible). `navigator.sendBeacon` is not used because it
   * cannot send the Authorization header. Whatever cannot be sent is
   * persisted and goes out on the next page load.
   */
  private flushOnExit(): void {
    this.clearTimer();
    if (!this.queue.length || !this.session?.token) return;
    const url = this.ingestUrl();
    const events = this.queue.splice(0, this.queue.length).filter((e) => !this.isExcluded(e.feature));
    const token = this.authToken;
    const fetchImpl = this.config.fetch || (typeof fetch !== "undefined" ? fetch : null);
    if (!url || !token || !fetchImpl) {
      this.persist(events);
      return;
    }
    // Browsers cap all in-flight keepalive bodies at 64 KB, so chunk smaller;
    // a chunk over the cap makes fetch throw and is persisted instead.
    for (const chunk of splitBatch(events, this.batchSize(), 60 * 1024)) {
      const payload = this.body(chunk);
      try {
        void fetchImpl(url, {
          method: "POST",
          headers: this.headers(token),
          body: payload,
          keepalive: true,
          credentials: "omit",
        }).catch(() => this.persist(chunk));
      } catch {
        this.persist(chunk);
      }
    }
  }

  // ------------------------------------------------------------------
  // Offline persistence
  // ------------------------------------------------------------------

  private persist(events: ClientEvent[]): void {
    if (!this.local || !events.length) return;
    try {
      const existing = JSON.parse(this.local.getItem(PENDING_KEY) || "[]") as ClientEvent[];
      const merged = existing.concat(events).slice(-MAX_PENDING);
      this.local.setItem(PENDING_KEY, JSON.stringify(merged));
    } catch (err) {
      this.log("could not persist events", err);
    }
  }

  private restorePending(): void {
    if (!this.local) return;
    try {
      const raw = this.local.getItem(PENDING_KEY);
      if (!raw) return;
      this.local.removeItem(PENDING_KEY);
      const events = JSON.parse(raw) as ClientEvent[];
      if (Array.isArray(events) && events.length) this.queue.unshift(...events.slice(-MAX_PENDING));
    } catch (err) {
      this.log("could not restore events", err);
    }
  }

  // ------------------------------------------------------------------
  // Auto capture
  // ------------------------------------------------------------------

  private installAutoCapture(): void {
    if (!hasWindow()) return;
    const opts = {
      pageViews: true,
      clicks: true,
      downloads: true,
      errors: true,
      sessionLifecycle: true,
      ...(this.config.autoCapture || {}),
    };

    if (opts.sessionLifecycle && this.read(this.perTab, STARTED_KEY) !== this.sessionId) {
      this.write(this.perTab, STARTED_KEY, this.sessionId);
      this.track("session_start", { action: "session.start" });
    }

    if (opts.pageViews) {
      this.trackPage();
      this.patchHistory();
      this.listen(window, "popstate", () => this.onLocationChange());
    }

    if (opts.clicks) {
      this.listen(
        document,
        "click",
        (e) => this.onClick(e as MouseEvent, opts.downloads),
        { capture: true, passive: true },
      );
    }

    if (opts.errors) {
      this.listen(window, "error", (e) => {
        const ev = e as ErrorEvent;
        this.onError(ev.message || "Script error", ev.filename);
      });
      this.listen(window, "unhandledrejection", (e) => {
        const reason = (e as PromiseRejectionEvent).reason;
        this.onError(reason instanceof Error ? reason.message : String(reason ?? "Unhandled rejection"));
      });
    }

    this.listen(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") this.flushOnExit();
    });
    this.listen(window, "pagehide", () => {
      if (opts.sessionLifecycle) this.track("session_end", { action: "session.end" });
      this.flushOnExit();
    });
  }

  private onClick(event: MouseEvent, downloads: boolean): void {
    try {
      const el = findActionable(event.target as Element | null);
      if (!el) return;
      const target = describeTarget(el);
      const { type, intent } = classifyClick(el, target.text || "", downloads);
      const actionId = uuid();
      this.lastClick = { id: actionId, at: Date.now() };
      this.record(
        type,
        {
          action: target.track_id || (intent ? `__feature__.${intent}` : undefined),
          target,
          document: documentFromDom(el),
          action_id: actionId,
          props: intent ? { intent } : null,
        },
        null,
      );
    } catch (err) {
      this.log("click capture failed", err);
    }
  }

  private onError(message: string, filename?: string): void {
    const now = Date.now();
    if (now - this.errorWindow.start > 60_000) this.errorWindow = { start: now, count: 0 };
    if (this.errorWindow.count >= ERROR_LIMIT_PER_MINUTE) return;
    this.errorWindow.count += 1;
    this.track("error", {
      action: "app.error",
      props: { message: String(message).slice(0, 300), source: (filename || "").split("?")[0] },
    });
  }

  private onLocationChange(): void {
    const path = this.currentPath();
    if (path === null || path === this.lastPath) return;
    this.trackPage(path);
  }

  private patchHistory(): void {
    if (this.historyPatch) return;
    const push = history.pushState;
    const replace = history.replaceState;
    const self = this;
    const patchedPush: History["pushState"] = function (this: History, ...args) {
      const out = push.apply(this, args);
      self.onLocationChange();
      return out;
    };
    const patchedReplace: History["replaceState"] = function (this: History, ...args) {
      const out = replace.apply(this, args);
      self.onLocationChange();
      return out;
    };
    history.pushState = patchedPush;
    history.replaceState = patchedReplace;
    this.historyPatch = { push, replace, patchedPush, patchedReplace };
  }

  private listen(
    target: Window | Document,
    type: string,
    handler: (e: Event) => void,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(type, handler, options);
    this.cleanups.push(() => target.removeEventListener(type, handler, options));
  }

  private disable(): void {
    this.queue = [];
    this.clearTimer();
    this.teardown();
    this.state = "disabled";
  }

  private teardown(): void {
    this.clearTimer();
    while (this.cleanups.length) {
      const fn = this.cleanups.pop();
      try {
        fn?.();
      } catch {
        /* ignore */
      }
    }
    if (this.historyPatch && hasWindow()) {
      // Only restore if nobody patched over us since.
      if (history.pushState === this.historyPatch.patchedPush) history.pushState = this.historyPatch.push;
      if (history.replaceState === this.historyPatch.patchedReplace) {
        history.replaceState = this.historyPatch.replace;
      }
      this.historyPatch = null;
    }
  }

  // ------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------

  private loadSessionId(): string {
    const existing = this.read(this.perTab, SESSION_ID_KEY);
    if (existing) return existing;
    const id = uuid();
    this.write(this.perTab, SESSION_ID_KEY, id);
    return id;
  }

  private read(store: StorageLike | null, key: string): string | null {
    try {
      return store ? store.getItem(key) : null;
    } catch {
      return null;
    }
  }

  private write(store: StorageLike | null, key: string, value: string): void {
    try {
      store?.setItem(key, value);
    } catch {
      /* storage full / blocked */
    }
  }

  private log(message: string, err?: unknown): void {
    if (this.config.debug && typeof console !== "undefined") {
      console.debug(`[${SDK_NAME}] ${message}`, err ?? "");
    }
  }
}
