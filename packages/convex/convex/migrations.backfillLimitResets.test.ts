import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { backfillLimitResets } from "./migrations";
import { spendCapsOf } from "./lib/spendCaps";

// Limit parks stamped before conversations.limit_resets existed made
// listAccountProfiles scan their transcripts on every run. The backfill gives
// each one the list its tail prints, so the reader stops touching messages.

const now = Date.parse("2026-11-18T12:00:00Z");
const reset = Date.parse("2026-11-20T19:00:00Z");
const banner = { role: "assistant", content: "You've hit your weekly limit · resets Nov 20, 7pm (UTC)" };

function world() {
  const db = makeFakeDb({
    conversations: [
      { _id: "old_park", _creationTime: 1, user_id: "u1", pending_api_error: true, pending_api_error_kind: "limit", updated_at: 1 },
      { _id: "quiet_park", _creationTime: 1, user_id: "u1", pending_api_error: true, pending_api_error_kind: "limit", updated_at: 2 },
      { _id: "new_park", _creationTime: 1, user_id: "u1", pending_api_error: true, pending_api_error_kind: "limit", limit_resets: [123], updated_at: 3 },
      { _id: "auth_park", _creationTime: 1, user_id: "u1", pending_api_error: true, pending_api_error_kind: "auth", updated_at: 4 },
      { _id: "lifted", _creationTime: 1, user_id: "u1", pending_api_error: false, pending_api_error_kind: "limit", updated_at: 5 },
    ],
    messages: [
      { _id: "m1", _creationTime: 1, conversation_id: "old_park", ...banner, timestamp: now - 60_000 },
      { _id: "m2", _creationTime: 1, conversation_id: "quiet_park", role: "user", content: "hi", timestamp: now - 60_000 },
    ],
  }, { strictPatch: true });
  const scheduled: any[] = [];
  const ctx = { db, scheduler: { runAfter: async (_ms: number, _fn: unknown, a: any) => void scheduled.push(a) } } as any;
  const conv = (id: string) => db._tables.conversations.find((c: any) => c._id === id);
  return { db, ctx, scheduled, conv };
}
const run = (ctx: any, args: any) => (backfillLimitResets as any)._handler(ctx, args);

describe("backfillLimitResets", () => {
  test("a dry run counts and writes nothing", async () => {
    const { ctx, conv, scheduled } = world();
    const r = await run(ctx, { numItems: 1 });
    expect(r.dryRun).toBe(true);
    expect(scheduled).toEqual([]);
    expect(conv("old_park").limit_resets).toBeUndefined();
  });

  test("fills only limit parks without a list, then the reader skips messages; a rerun changes nothing", async () => {
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const { ctx, conv, db } = world();
      const r = await run(ctx, { dryRun: false });
      expect(r).toMatchObject({ filled: 2, withResets: 1, done: true });
      expect(conv("old_park").limit_resets).toEqual([reset]);
      expect(conv("quiet_park").limit_resets).toEqual([]);
      expect(conv("new_park").limit_resets).toEqual([123]);
      expect(conv("auth_park").limit_resets).toBeUndefined();
      expect(conv("lifted").limit_resets).toBeUndefined();

      // The reader now answers from the stored list even with no messages.
      db._tables.messages.length = 0;
      expect(await spendCapsOf({ db }, "u1" as any, now)).toEqual([reset]);

      expect(await run(ctx, { dryRun: false })).toMatchObject({ filled: 0 });
    } finally {
      Date.now = realNow;
    }
  });
});

describe("poolUsageOverlay with caps the caller read", () => {
  test("applies them without reading the parks again", async () => {
    const { poolUsageOverlay } = await import("./accountPool");
    const db = makeFakeDb({ conversations: [], messages: [] });
    const query = db.query.bind(db);
    const read: string[] = [];
    (db as any).query = (t: string) => { read.push(t); return query(t); };
    const profiles = [{ name: "a", usage: { weekly: { resets_at: reset } } }];
    const out = await poolUsageOverlay({ db } as any, "u1" as any, profiles, [reset]);
    expect(out[0].usage.blocked_until).toBe(reset);
    expect(read).not.toContain("conversations");
  });
});
