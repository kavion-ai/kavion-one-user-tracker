// Public types. Contract source of truth:
// xtract-api/docs/usertracker/01-architecture-and-contracts.md (§3, §4).

export const EVENT_TYPES = [
  "page_view",
  "click",
  "view",
  "download",
  "share",
  "upload",
  "delete",
  "restore",
  "search",
  "filter",
  "form_submit",
  "status_change",
  "create",
  "update",
  "login",
  "logout",
  "error",
  "session_start",
  "session_end",
  "custom",
] as const;

export type TrackerEventType = (typeof EVENT_TYPES)[number];

/** What `GET /api/v1/user-tracker/session/` returns (envelope unwrapped). */
export interface TrackerSessionInfo {
  enabled: boolean;
  token: string | null;
  expires_at: string | null;
  expires_in?: number;
  client_id?: string | null;
  user_id?: string | null;
  /** Lambda function URL / API Gateway URL. Empty → use `apiIngestUrl`. */
  ingest_url?: string | null;
  flush_delay_ms?: number;
  track_ui?: boolean;
  excluded_features?: string[];
}

export interface DocumentRef {
  id?: string;
  name?: string;
  doctype?: string;
  department?: string;
  status?: string;
  version?: number | null;
}

export interface TargetInfo {
  tag?: string;
  text?: string;
  id?: string;
  name?: string;
  role?: string;
  track_id?: string;
  href?: string;
  selector?: string;
}

export interface EventPage {
  path?: string;
  route?: string;
  title?: string;
  referrer?: string;
}

/** One event as sent to the ingest endpoint (contract §4 "ClientEvent"). */
export interface ClientEvent {
  event_id: string;
  ts: string;
  seq: number;
  session_id: string;
  action_id: string | null;
  type: TrackerEventType;
  action: string;
  feature: string;
  sub_feature: string | null;
  page: EventPage | null;
  target: TargetInfo | null;
  document: DocumentRef | null;
  props: Record<string, unknown> | null;
  duration_ms: number | null;
  viewport: { w: number; h: number } | null;
}

export interface ResolvedFeature {
  feature: string;
  sub_feature?: string | null;
  /** Route pattern, e.g. `/client-admin/documents/view/[id]`. */
  route?: string | null;
}

export interface AutoCaptureOptions {
  pageViews?: boolean;
  clicks?: boolean;
  /** Infer `download` from `a[download]` / "Download" labels. */
  downloads?: boolean;
  errors?: boolean;
  /** `session_start` on init, `session_end` on pagehide. */
  sessionLifecycle?: boolean;
}

export interface TrackOptions {
  action?: string;
  /** Overrides `resolveFeature(location)`. */
  feature?: string;
  sub_feature?: string | null;
  document?: DocumentRef | null;
  target?: TargetInfo | null;
  props?: Record<string, unknown> | null;
  duration_ms?: number | null;
  action_id?: string | null;
}

/**
 * Minimal axios-like surface so the SDK needs no axios dependency. Loosely
 * typed on purpose: axios' own interceptor types differ between versions.
 */
export interface AxiosLikeInstance {
  interceptors: {
    request: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      use(onFulfilled: (config: any) => any, ...rest: any[]): number;
      eject(id: number): void;
    };
  };
}

export interface AxiosLikeRequestConfig {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  headers?: any;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface TrackerConfig {
  /** Fetches the tracker session (token + switches) from the backend. */
  getSession: () => Promise<TrackerSessionInfo>;
  /** The user's xtract-api access JWT, sent as `Authorization: Bearer`
   *  on every ingest call (Lambda and API both reject requests without
   *  it). Return `null` when logged out. */
  getAuthToken: () => string | null | undefined | Promise<string | null | undefined>;
  /** Absolute URL of `POST /api/v1/user-tracker/ingest/`, used when the
   *  session has no `ingest_url` (no Lambda configured). */
  apiIngestUrl?: string;
  /** Maps a pathname to a feature. Return `null` to not track that page. */
  resolveFeature?: (path: string) => ResolvedFeature | null;
  /** Stripped from `location.pathname` before `resolveFeature` (e.g. `/xtract`). */
  basePath?: string;
  autoCapture?: AutoCaptureOptions;
  /**
   * Batch window: events wait at most this long, counted from the first
   * queued one. Default 120000 (2 min); the session's `flush_delay_ms`
   * wins. C/U/D events (see `immediateTypes`) never wait.
   */
  flushDelayMs?: number;
  /** Event types sent at once. Default `IMMEDIATE_TYPES` (create, update,
   *  delete, upload, status_change, restore, form_submit). */
  immediateTypes?: readonly TrackerEventType[];
  /** Events per request, capped at 500. Default 100. */
  maxBatchSize?: number;
  debug?: boolean;
  /** Last chance to edit or drop (return `null`) an event. */
  beforeSend?: (event: ClientEvent) => ClientEvent | null;
  sdkVersion?: string;
  /** First retry backoff in ms (doubles per retry, 3 retries). Default 500. */
  retryBaseMs?: number;
  /** Injection points (tests, non-browser runtimes). */
  fetch?: typeof fetch;
  storage?: StorageLike | null;
  sessionStorage?: StorageLike | null;
}

export interface IngestBody {
  token: string;
  sdk: { name: string; version: string };
  sent_at: string;
  events: ClientEvent[];
}
