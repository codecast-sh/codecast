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
