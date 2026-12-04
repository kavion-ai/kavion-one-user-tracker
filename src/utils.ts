import type { ClientEvent } from "./types.js";

export const MAX_EVENTS_PER_REQUEST = 500;
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_STRING_CHARS = 512;
export const MAX_PROPS_BYTES = 4 * 1024;
export const MAX_TARGET_TEXT = 120;

export function hasWindow(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

export function uuid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** UTF-8 byte length without TextEncoder dependency surprises. */
export function byteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
  return unescape(encodeURIComponent(text)).length;
}

export function cap(value: unknown, max = MAX_STRING_CHARS): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  return text.length > max ? text.slice(0, max) : text;
}

export function collapseText(text: string | null | undefined, max = MAX_TARGET_TEXT): string {
  if (!text) return "";
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}

function capObjectStrings<T extends object | null>(obj: T): T {
  if (!obj) return obj;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    out[key] = typeof value === "string" ? cap(value) : value;
  }
  return out as T;
}

/** Enforces the contract's size caps on one event (mutates a copy). */
export function sanitizeEvent(event: ClientEvent): ClientEvent {
  const out: ClientEvent = {
    ...event,
    action: cap(event.action) ?? "",
    feature: cap(event.feature, 64) ?? "other",
    sub_feature: event.sub_feature ? cap(event.sub_feature, 128) ?? null : null,
    page: capObjectStrings(event.page),
    target: capObjectStrings(event.target),
    document: capObjectStrings(event.document),
  };
  if (out.props) {
    try {
      const serialized = JSON.stringify(out.props);
      if (byteLength(serialized) > MAX_PROPS_BYTES) {
        out.props = { _truncated: true, _original_bytes: byteLength(serialized) };
      }
    } catch {
      out.props = { _unserializable: true };
    }
  }
  return out;
}

/**
 * Splits events into request-sized chunks: at most `maxEvents` per chunk and
 * at most `maxBytes` of serialized events (leaving room for the envelope).
 * An event that alone exceeds the byte budget is dropped.
 */
export function splitBatch(
  events: ClientEvent[],
  maxEvents: number,
  maxBytes = MAX_BODY_BYTES,
): ClientEvent[][] {
  const envelopeReserve = 4 * 1024;
  const budget = maxBytes - envelopeReserve;
  const chunks: ClientEvent[][] = [];
  let current: ClientEvent[] = [];
  let currentBytes = 0;
  for (const event of events) {
    const size = byteLength(JSON.stringify(event)) + 1;
    if (size > budget) continue;
    if (current.length >= maxEvents || currentBytes + size > budget) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(event);
    currentBytes += size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function safeStorage(kind: "localStorage" | "sessionStorage") {
  try {
    if (!hasWindow()) return null;
    const store = window[kind];
    const probe = "__kt_probe__";
    store.setItem(probe, "1");
    store.removeItem(probe);
    return store;
  } catch {
    return null;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
