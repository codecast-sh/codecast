import { describe, expect, test } from "bun:test";
import { CLIENT_SYNC_REGISTRY, PRIORITY_OBJECT_FIELDS } from "../clientSyncRegistry";
import { applySyncTable } from "../syncProtocol";

// A priority row joins objects (items, counts, sessions). A push that changes
// only one of them must land, or an item's state stays as it was when the row
// first arrived.
describe("priorities sync", () => {
  const opts = (CLIENT_SYNC_REGISTRY.priorities as any).sync;
  const row = (state: string, extra: Record<string, unknown> = {}) => ({
    _id: "p1", short_id: "pri-1", title: "T", status: "active", rank: 1, last_active_at: 1, owner: "Sam", owner_image: null, mine: false,
    items: [{ kind: "session", id: "c1", short_id: "jx1", title: "One", state, session_state: state, last_active_at: 1, mine: false, started_by_viewer: false }], counts: { critical_done: 0, critical_total: 1 }, steps: [], sessions: [],
    ...extra,
  });

  test("a push that changes only an item's state reaches the cached row", () => {
    const first = applySyncTable("priorities", [row("working") as any], {}, {}, opts).table;
    const second = applySyncTable("priorities", [row("needs_you") as any], {}, first, opts).table;
    expect((second as any).p1.items[0].state).toBe("needs_you");
  });

  test("a push that changes only the owner's face reaches the cached row", () => {
    const first = applySyncTable("priorities", [row("working") as any], {}, {}, opts).table;
    const second = applySyncTable("priorities", [row("working", { owner_image: "https://faces.test/sam.png" }) as any], {}, first, opts).table;
    expect((second as any).p1.owner_image).toBe("https://faces.test/sam.png");
  });

  test("every object a row joins is a deep field: the list comes from the row's type (PRIORITY_OBJECT_FIELDS), and a pushed row has no other", () => {
    expect([...opts.deepFields].sort()).toEqual(Object.keys(PRIORITY_OBJECT_FIELDS).sort());
    const objects = Object.entries(row("working"))
      .filter(([, v]) => v !== null && typeof v === "object").map(([k]) => k);
    expect(opts.deepFields).toEqual(expect.arrayContaining(objects));
  });
});

// A priority's page detail (priorities.show): its History grows by calls and
// progress events, and a push whose only change is one more must land.
describe("priorityDetails sync", () => {
  const opts = (CLIENT_SYNC_REGISTRY.priorityDetails as any).sync;
  const est = (pct: number, at: number) => ({ kind: "estimate", pct, confidence: "medium", basis: "b", at });
  const detail = (extra: Record<string, unknown>) => ({ _id: "p1", short_id: "pri-1", corrections: [], shipped_sessions: [], _cachedAt: 1, ...extra });

  test("an appended progress event, call or shipped session reaches the cached row", () => {
    const first = applySyncTable("priorityDetails", [detail({ progress_history: [est(40, 1)] }) as any], {}, {}, opts).table;
    const second = applySyncTable("priorityDetails", [detail({ progress_history: [est(40, 1), est(50, 2)] }) as any], {}, first, opts).table;
    expect((second as any).p1.progress_history.map((e: any) => e.pct)).toEqual([40, 50]);
    const third = applySyncTable("priorityDetails", [detail({ progress_history: [est(40, 1), est(50, 2)], shipped_sessions: ["c1"], calls: [{ call: "t1", at: 3 }] }) as any], {}, second, opts).table;
    expect([(third as any).p1.shipped_sessions, (third as any).p1.calls.length]).toEqual([["c1"], 1]);
  });
});
