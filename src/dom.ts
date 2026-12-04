// DOM helpers for click auto-capture. Never reads form input values.
import type { DocumentRef, TargetInfo, TrackerEventType } from "./types.js";
import { EVENT_TYPES } from "./types.js";
import { collapseText } from "./utils.js";

export const ACTIONABLE_SELECTOR = [
  "[data-track]",
  "button",
  "a",
  '[role="button"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="link"]',
  'input[type="submit"]',
  'input[type="button"]',
].join(",");

export function findActionable(start: Element | null): Element | null {
  if (!start || typeof start.closest !== "function") return null;
  if (start.closest("[data-track-ignore]")) return null;
  return start.closest(ACTIONABLE_SELECTOR);
}

function segment(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `${tag}#${el.id}`;
  let part = tag;
  const cls = Array.from(el.classList || []).find((c) => /^[A-Za-z][\w-]*$/.test(c) && c.length <= 32);
  if (cls) part += `.${cls}`;
  const parent = el.parentElement;
  if (parent) {
    const same = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
    if (same.length > 1) part += `:nth-of-type(${same.indexOf(el) + 1})`;
  }
  return part;
}

/** Short CSS path, at most 4 levels, stopping at the first element with an id. */
export function shortSelector(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && parts.length < 4 && node.tagName && node.tagName !== "HTML" && node.tagName !== "BODY") {
    const seg = segment(node);
    parts.unshift(seg);
    if (seg.includes("#")) break;
    node = node.parentElement;
  }
  return parts.join(" > ");
}

/** Visible label of a control, never an input's typed value. */
export function labelOf(el: Element): string {
  const aria = el.getAttribute("aria-label") || el.getAttribute("title");
  if (aria) return collapseText(aria);
  const tag = el.tagName.toLowerCase();
  if (tag === "input") {
    const type = (el.getAttribute("type") || "").toLowerCase();
    // Submit/button labels are static UI text, never user data.
    if (type === "submit" || type === "button") return collapseText(el.getAttribute("value"));
    return "";
  }
  const text = (el as HTMLElement).innerText ?? el.textContent ?? "";
  return collapseText(text);
}

export function describeTarget(el: Element): TargetInfo {
  const href = el.tagName.toLowerCase() === "a" ? el.getAttribute("href") || "" : "";
  return {
    tag: el.tagName.toLowerCase(),
    text: labelOf(el),
    id: el.id || "",
    name: el.getAttribute("name") || "",
    role: el.getAttribute("role") || "",
    track_id: el.getAttribute("data-track") || "",
    // Strip query strings: they can carry signed S3 URLs / tokens.
    href: href.split("?")[0].slice(0, 512),
    selector: shortSelector(el),
  };
}

const TYPE_SET = new Set<string>(EVENT_TYPES);

export interface ClickClassification {
  type: TrackerEventType;
  /** What the label suggests the user is about to do (download, share, ...). */
  intent: string | null;
}

/**
 * Classifies an auto-captured click.
 *
 * Only two cases become a semantic type: an explicit `data-track-type`, and a
 * real browser download (`a[download]`), which has no JS handler to report
 * it. A button merely *labelled* "Delete" or "Share" usually opens a confirm
 * dialog, so it stays `type: "click"` with the label's `intent`; the code that
 * completes the action reports the semantic event (`trackDocumentAction`).
 * This keeps download/share/delete counts free of double counting.
 */
export function classifyClick(el: Element, label: string, downloads: boolean): ClickClassification {
  const explicit = (el.getAttribute("data-track-type") || "").toLowerCase();
  if (explicit && TYPE_SET.has(explicit)) return { type: explicit as TrackerEventType, intent: explicit };
  if (downloads && el.tagName.toLowerCase() === "a" && el.hasAttribute("download")) {
    return { type: "download", intent: "download" };
  }
  let intent: string | null = null;
  if (/download/i.test(label)) intent = "download";
  else if (/\bshare\b/i.test(label)) intent = "share";
  else if (/\b(delete|remove)\b/i.test(label)) intent = "delete";
  else if (/\bupload\b/i.test(label)) intent = "upload";
  else if (/\brestore\b/i.test(label)) intent = "restore";
  return { type: "click", intent };
}

export function documentFromDom(el: Element): DocumentRef | null {
  const holder = el.closest("[data-track-document-id],[data-track-document-name]");
  if (!holder) return null;
  const id = holder.getAttribute("data-track-document-id") || undefined;
  const name = holder.getAttribute("data-track-document-name") || undefined;
  if (!id && !name) return null;
  return { id, name };
}
