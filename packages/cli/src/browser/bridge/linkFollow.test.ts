import { describe, expect, test } from "bun:test";
import { followAsLink } from "./linkFollow.js";

/** A tab whose frame tree reads `frame`, and whose location.assign runs `onAssign`. */
function tab(frame: Record<string, unknown>, onAssign: (url: string) => void) {
  const assigned: string[] = [];
  const cdp = async (method: string, params: Record<string, unknown>) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { ...frame } } };
    if (method === "Runtime.evaluate") {
      const url = JSON.parse(String(params.expression).replace(/^location\.assign\((.*)\)$/, "$1"));
      assigned.push(url);
      onAssign(url);
      return { result: { type: "undefined" } };
    }
    throw new Error(`unexpected ${method}`);
  };
  return { cdp, assigned };
}

describe("followAsLink", () => {
  test("a load a router intercepts (same loader, the target's url) answers as staying in the document, even for a URL not written the way Chrome reports it", async () => {
    for (const [from, raw, reported] of [
      ["https://app.example.org/spa", "https://app.example.org/spa/next", "https://app.example.org/spa/next"],
      ["https://app.example.org/spa", "https://app.example.org/s?k=milk bread", "https://app.example.org/s?k=milk%20bread"],
      ["https://app.example.org/spa", "https://app.example.org", "https://app.example.org/"],
    ]) {
      const frame: Record<string, unknown> = { id: "F", loaderId: "L1", url: from };
      const t = tab(frame, (url) => (frame.url = url));
      const started = Date.now();
      expect(await followAsLink(t.cdp, { url: raw })).toEqual({ frameId: "F" });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(t.assigned).toEqual([reported]);
    }
  });

  test("a change of hash alone answers as staying in the document", async () => {
    const frame: Record<string, unknown> = { id: "F", loaderId: "L1", url: "https://app.example.org/doc" };
    const t = tab(frame, (url) => (frame.urlFragment = new URL(url).hash));
    expect(await followAsLink(t.cdp, { url: "https://app.example.org/doc#part 2" })).toEqual({ frameId: "F" });
  });

  test("reopening the URL the tab is on, with a fragment or without, is left to Page.navigate", async () => {
    for (const [frame, url] of [
      [{ id: "F", loaderId: "L1", url: "https://example.com/", urlFragment: "#part" }, "https://example.com/#part"],
      [{ id: "F", loaderId: "L1", url: "https://example.com/spa/b" }, "https://example.com/spa/b"],
    ] as const) {
      const t = tab(frame, () => {});
      expect(await followAsLink(t.cdp, { url })).toBeNull();
      expect(t.assigned).toEqual([]);
    }
  });

  test("another origin, a caller's own referrer, or a non-web URL is left to Page.navigate", async () => {
    const t = tab({ id: "F", loaderId: "L1", url: "https://app.example.org/" }, () => {});
    expect(await followAsLink(t.cdp, { url: "https://other.test/" })).toBeNull();
    expect(await followAsLink(t.cdp, { url: "https://app.example.org/b", referrer: "https://x.test/" })).toBeNull();
    expect(await followAsLink(t.cdp, { url: "about:blank" })).toBeNull();
    expect(t.assigned).toEqual([]);
  });
});
