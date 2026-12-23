import { describe, expect, test } from "bun:test";
import { contentOf, replayKeyOf, stableJson, unseenRows } from "./temporaryReview";

const row = (id: string, over: Record<string, unknown> = {}) => ({ _id: id, timestamp: 1, role: "assistant", content: "x", ...over }) as any;

describe("what a row says", () => {
  test("two copies of one row read as one whichever way the keys were built, and null or missing members change nothing", () => {
    expect(contentOf({ role: "assistant", content: "x", tool_calls: [{ id: "t", name: "Bash", input: "{}" }] })).toBe(contentOf({ tool_calls: [{ input: "{}", name: "Bash", id: "t" }], content: "x", role: "assistant", thinking: null }));
    expect(stableJson({ b: 1, a: [undefined, null, { z: 1, y: undefined }] })).toBe(stableJson({ a: [null, null, { z: 1 }], b: 1 }));
  });

  test("a field with nothing in it reads as one that is absent: a row cached before a field was kept is the row the server holds", () => {
    expect(contentOf({ role: "user", content: "x", images: [], files: [], thinking: "", tool_calls: [] })).toBe(contentOf({ role: "user", content: "x" }));
    expect(contentOf({ role: "user", content: "x", images: [{ storage_id: "s" }] })).not.toBe(contentOf({ role: "user", content: "x", images: [] }));
  });

  test("a same-length edit, an added image, an added file, a subtype and a grown tool result each change it: lengths are never read", () => {
    const base = contentOf(row("a", { content: "no " }));
    for (const change of [{ content: "yes" }, { images: [{ storage_id: "s" }] }, { files: [{ name: "a" }] }, { subtype: "compact_boundary" }, { thinking: "hm" }, { tool_results: [{ tool_use_id: "t", content: "ok" }] }, { role: "user" }]) {
      expect(contentOf(row("a", { content: "no ", ...change }))).not.toBe(base);
    }
    expect(contentOf(row("a", { tool_results: [{ tool_use_id: "t", content: "ok" }] }))).not.toBe(contentOf(row("a", { tool_results: [{ tool_use_id: "t", content: "ko" }] })));
  });
});

describe("the rows of the server's newest page the window does not show", () => {
  const server = [row("a", { timestamp: 1 }), row("b", { timestamp: 2 }), row("c", { timestamp: 3 })];

  test("a window that shows every row with the same content has none unseen, and an order of rows does not matter", () => {
    expect(unseenRows([...server].reverse(), server)).toEqual([]);
  });

  test("a row the window lacks, or shows with other content, is unseen", () => {
    expect(unseenRows([server[0], server[1]], server).map((m: any) => m._id)).toEqual(["c"]);
    expect(unseenRows([server[0], row("b", { timestamp: 2, content: "y" }), server[2]], server).map((m: any) => m._id)).toEqual(["b"]);
    expect(unseenRows([], server)).toHaveLength(3);
  });

  test("a row only the window has (the server no longer holds it) is not a reason to refuse", () => {
    expect(unseenRows([...server, row("gone", { timestamp: 0 })], server)).toEqual([]);
  });

  test("a row the window wrote and the server has not echoed is not what it saw, and does not stand for the server's row", () => {
    expect(unseenRows([server[0], server[1], row("local", { timestamp: 3, _isOptimistic: true })], server).map((m: any) => m._id)).toEqual(["c"]);
  });

  test("a batch with no uuids sent twice leaves two rows: the window that kept the first holds both, one that kept the other too", () => {
    const first = row("one", { timestamp: 5, content: "same" });
    const second = row("two", { timestamp: 5, content: "same" });
    expect(replayKeyOf(first)).toBe(replayKeyOf(second));
    expect(unseenRows([first], [first, second])).toEqual([]);
    expect(unseenRows([second], [first, second])).toEqual([]);
    // Differing in any field it is its own row, and a row with a uuid is never taken for another.
    expect(unseenRows([first], [first, row("two", { timestamp: 5, content: "same", thinking: "hm" })]).map((m: any) => m._id)).toEqual(["two"]);
    expect(unseenRows([row("one", { message_uuid: "u1" })], [row("one", { message_uuid: "u1" }), row("two", { message_uuid: "u2" })]).map((m: any) => m._id)).toEqual(["two"]);
  });
});
