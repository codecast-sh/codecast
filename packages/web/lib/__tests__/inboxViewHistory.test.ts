import { describe, expect, it } from "bun:test";
import { sameFilterTerms, sameInboxView, withInboxView, type InboxViewSnapshot } from "../inboxViewHistory";

const snap = (extra: Partial<InboxViewSnapshot> = {}): InboxViewSnapshot => ({
  labels: [{ id: "b1", exclude: false }],
  projects: [],
  group: "status",
  sort: "recent",
  ...extra,
});

describe("sameInboxView", () => {
  it("treats a missing term list (an entry from before it existed) as empty", () => {
    expect(sameInboxView(snap({ projects: undefined }), snap())).toBe(true);
    expect(sameFilterTerms(undefined, [])).toBe(true);
  });

  it("a term added, removed, flipped, or reordered on either axis is a new view", () => {
    const base = snap({ projects: [{ id: "web", path: "/x/web", exclude: true }] });
    expect(sameInboxView(base, snap({ projects: [{ id: "web", path: "/x/web", exclude: true }] }))).toBe(true);
    expect(sameInboxView(base, snap())).toBe(false);
    expect(sameInboxView(base, snap({ projects: [{ id: "web", path: "/x/web", exclude: false }] }))).toBe(false);
    const two = snap({ labels: [{ id: "b2", exclude: false }, { id: "b3", exclude: true }] });
    expect(sameInboxView(two, snap({ labels: [{ id: "b3", exclude: true }, { id: "b2", exclude: false }] }))).toBe(false);
  });

  it("a different group or sort is a new view", () => {
    expect(sameInboxView(snap(), snap({ group: "none" }))).toBe(false);
    expect(sameInboxView(snap(), snap({ sort: "priority" }))).toBe(false);
  });
});

describe("withInboxView", () => {
  it("carries the current entry's view tag onto a session navigation state", () => {
    const g = globalThis as any;
    const saved = g.window;
    g.window = { history: { state: { inboxView: snap({ labels: [{ id: "b2", exclude: true }] }) } } };
    try {
      expect(withInboxView({ inboxId: "c1" })).toEqual({ inboxId: "c1", inboxView: snap({ labels: [{ id: "b2", exclude: true }] }) });
      g.window.history.state = { inboxId: "c0" };
      expect(withInboxView({ inboxId: "c1" })).toEqual({ inboxId: "c1" });
    } finally {
      if (saved === undefined) delete g.window; else g.window = saved;
    }
  });
});
