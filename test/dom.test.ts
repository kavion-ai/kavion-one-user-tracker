import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { classifyClick } from "../src/dom";

function fakeEl(tag: string, attrs: Record<string, string> = {}): Element {
  return {
    tagName: tag.toUpperCase(),
    getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
    hasAttribute: (k: string) => k in attrs,
  } as unknown as Element;
}

describe("classifyClick", () => {
  it("a[download] is a real download", () => {
    assert.deepEqual(classifyClick(fakeEl("a", { download: "x.pdf" }), "", true), {
      type: "download",
      intent: "download",
    });
  });

  it("labelled buttons stay clicks with an intent (no double counting)", () => {
    assert.deepEqual(classifyClick(fakeEl("button"), "Delete document", true), {
      type: "click",
      intent: "delete",
    });
    assert.equal(classifyClick(fakeEl("button"), "Share", true).intent, "share");
    assert.equal(classifyClick(fakeEl("button"), "Shared with me", true).intent, null);
  });

  it("data-track-type wins", () => {
    assert.equal(classifyClick(fakeEl("button", { "data-track-type": "share" }), "Copy", true).type, "share");
  });

  it("ignores an unknown data-track-type", () => {
    assert.equal(classifyClick(fakeEl("button", { "data-track-type": "bogus" }), "Go", true).type, "click");
  });
});
