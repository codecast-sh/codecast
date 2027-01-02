import { describe, expect, it } from "bun:test";
import { type InboxSession } from "../inboxStore";
import { orderSections, placeSections } from "./placeTestHarness";

// A session waiting in the work queue has no messages yet. A "new" row is drawn
// only in the window that just started it (open, a draft, a send in flight),
// so a queued row filed there had no card in any other window and a queued
// `cast spawn` never had one. It files as dormant, where its card says
// "Waiting to start · Nth", for as long as it waits.

const NOW = Date.now();
const blank = (id: string, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: id,
  session_id: `s-${id}`,
  updated_at: NOW - 15 * 60_000,
  agent_type: "claude_code",
  message_count: 0,
  title: id,
  ...extra,
});
const ids = (xs: InboxSession[]) => xs.map((x) => x._id);

describe("a queued session in a window that did not start it", () => {
  it("is drawn under Dormant, while the same blank row unqueued is not drawn", () => {
    const sessions = { q: blank("q", { start_queue_key: 7 }), b: blank("b") };
    const placed = placeSections(sessions, new Set(), new Set(), { now: NOW });
    expect(ids(placed.dormant)).toEqual(["q"]);
    expect(ids(placed.newSessions)).toEqual([]);
    expect(ids(orderSections(sessions, new Set(), null, new Set(), { now: NOW }))).toEqual(["q"]);
  });
});
