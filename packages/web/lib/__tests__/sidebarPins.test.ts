import { describe, expect, it } from "bun:test";
import { isThreadsPin, readPins, reorderPins } from "../sidebarPins";

// The Threads page pins as a view. Before it left chat it pinned as a channel
// with the literal id "threads" — persisted arrays still carry that form, and
// both must resolve to the page without rewriting what is stored.
describe("isThreadsPin", () => {
  it("accepts the view form and the legacy channel form", () => {
    expect(isThreadsPin({ kind: "view", id: "threads" })).toBe(true);
    expect(isThreadsPin({ kind: "channel", id: "threads" })).toBe(true);
  });

  it("rejects other pins", () => {
    expect(isThreadsPin({ kind: "project", id: "threads" })).toBe(false);
    expect(isThreadsPin({ kind: "channel", id: "chan1234567890123456789012345678" })).toBe(false);
    expect(isThreadsPin({ kind: "view", id: "v1" })).toBe(false);
  });

  it("readPins hands back the stored array unchanged (stable ref, no rewrite)", () => {
    const pins = [{ kind: "channel", id: "threads", label: "Threads" }];
    const state = { clientState: { ui: { sidebar_pins: pins } } };
    expect(readPins(state)).toBe(pins as any);
    expect(readPins({ clientState: { ui: {} } })).toBe(readPins({}));
  });
});

describe("reorderPins", () => {
  const a = { kind: "channel", id: "a", label: "a" } as const;
  const b = { kind: "project", id: "b", label: "b" } as const;
  const c = { kind: "view", id: "c", label: "c" } as const;
  const ids = (l: any[] | null) => l?.map((p) => p.id).join("");

  it("moves a pin before or after another", () => {
    expect(ids(reorderPins([a, b, c], c, a, false))).toBe("cab");
    expect(ids(reorderPins([a, b, c], a, c, true))).toBe("bca");
    expect(ids(reorderPins([a, b, c], a, b, true))).toBe("bac");
  });

  it("a drop that changes nothing returns null", () => {
    expect(reorderPins([a, b, c], a, b, false)).toBeNull();
    expect(reorderPins([a, b, c], b, b, true)).toBeNull();
    expect(reorderPins([a, b, c], { kind: "view", id: "zz" }, a, false)).toBeNull();
  });
});
