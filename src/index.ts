// kavion-one-user-tracker: public entry point.
//
// Two ways to use it:
//   1. Singleton helpers (`init`, `track`, ...) for an app with one tracker.
//   2. `createTracker(config)` for full control (tests, multiple instances).
import { Tracker } from "./tracker.js";
import type {
  AxiosLikeInstance,
  ClientEvent,
  DocumentRef,
  TrackerConfig,
  TrackerEventType,
  TrackOptions,
} from "./types.js";

export { Tracker, SDK_NAME, SDK_VERSION, HEADER_ACTION, HEADER_SESSION, IMMEDIATE_TYPES } from "./tracker.js";
export { EVENT_TYPES } from "./types.js";
export type {
  AutoCaptureOptions,
  AxiosLikeInstance,
  AxiosLikeRequestConfig,
  ClientEvent,
  DocumentRef,
  IngestBody,
  ResolvedFeature,
  StorageLike,
  TargetInfo,
  TrackerConfig,
  TrackerEventType,
  TrackerSessionInfo,
  TrackOptions,
  EventPage,
} from "./types.js";
export { splitBatch, sanitizeEvent } from "./utils.js";

let instance: Tracker | null = null;

/** Creates a tracker without starting it. Call `start()` yourself. */
export function createTracker(config: TrackerConfig): Tracker {
  return new Tracker(config);
}

/**
 * Creates and starts the shared tracker (replacing any previous one).
 * Resolves to `true` when tracking is enabled for the signed-in user.
 */
export async function init(config: TrackerConfig): Promise<boolean> {
  if (instance) await instance.shutdown();
  instance = new Tracker(config);
  return instance.start();
}

export function getTracker(): Tracker | null {
  return instance;
}

export function track(type: TrackerEventType, options?: TrackOptions): ClientEvent | null {
  return instance ? instance.track(type, options) : null;
}

export function trackDocument(
  type: TrackerEventType,
  document: DocumentRef,
  options?: TrackOptions,
): ClientEvent | null {
  return instance ? instance.trackDocument(type, document, options) : null;
}

export function trackPage(path?: string, options?: TrackOptions): ClientEvent | null {
  return instance ? instance.trackPage(path, options) : null;
}

export function setContext(props: Record<string, unknown>): void {
  instance?.setContext(props);
}

export function flush(): Promise<void> {
  return instance ? instance.flush() : Promise.resolve();
}

export async function shutdown(): Promise<void> {
  const current = instance;
  instance = null;
  if (current) await current.shutdown();
}

export function getCorrelationHeaders(): Record<string, string> {
  return instance ? instance.getCorrelationHeaders() : {};
}

/**
 * Adds correlation headers to an axios instance. Bound to the shared
 * tracker at request time, so it can be attached before `init()`.
 */
export function attachAxios(axiosInstance: AxiosLikeInstance): () => void {
  const id = axiosInstance.interceptors.request.use((config) => {
    const extra = getCorrelationHeaders();
    const keys = Object.keys(extra);
    if (!keys.length) return config;
    if (!config.headers) config.headers = {};
    for (const key of keys) {
      if (typeof config.headers.set === "function") config.headers.set(key, extra[key]);
      else config.headers[key] = extra[key];
    }
    return config;
  });
  return () => axiosInstance.interceptors.request.eject(id);
}
