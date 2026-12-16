// ct-112909: the backfill turns each child stash the lead's cascade wrote into
// a ride on that stash, and leaves a stash the person made on the child.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(30_000);

const STASH = 1_797_000_000_000;

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Jo", email: "jo@example.dev" } as any);
    const conv = (extra: Record<string, unknown>) => ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1,
      message_count: 3, is_private: true, status: "active", ...extra,
    } as any);
    // A lead that came back from its stash; the event is the record of it.
    const lead = await conv({});
    await ctx.db.insert("conversation_events", { conversation_id: String(lead), ts: STASH + 20, kind: "lifecycle", changes: { inbox_stashed_at: [null, String(STASH)] } });
    // A lead still in its stash.
    const held = await conv({ inbox_stashed_at: STASH + 5, inbox_stash_hidden: true });
    // A lead stashed at STASH, back, and stashed again later: the old cascade
    // skipped its already-stamped child, which kept the first stamp.
    const again = await conv({ inbox_stashed_at: STASH + 50, inbox_stash_hidden: true });
    await ctx.db.insert("conversation_events", { conversation_id: String(again), ts: STASH + 10, kind: "lifecycle", changes: { inbox_stashed_at: [null, String(STASH)] } });
    return {
      lead,
      held,
      stale: await conv({ parent_conversation_id: again, owners_model: true, inbox_stashed_at: STASH, inbox_stash_hidden: true }),
      returned: await conv({ parent_conversation_id: lead, owners_model: true, inbox_stashed_at: STASH, inbox_stash_hidden: true }),
      mate: await conv({ spawned_by_conversation_id: held, agent_team_name: "team", agent_name: "mate", inbox_stashed_at: STASH + 5, inbox_stash_hidden: true }),
      own: await conv({ parent_conversation_id: lead, owners_model: true, inbox_stashed_at: STASH + 99, inbox_stash_hidden: true }),
    };
  });
  return { t, ids };
}

const runIt = (t: any, args: Record<string, unknown>) => t.mutation((internal as any).stashRideBackfill.run, args);

describe("stashRideBackfill", () => {
  test("dry run counts and writes nothing", async () => {
    const { t, ids } = await world();
    const out = await runIt(t, {});
    expect(out).toMatchObject({ dryRun: true, converted: 3, kept_own: 3 });
    const row = await t.run((ctx: any) => ctx.db.get(ids.returned));
    expect(row.inbox_stashed_at).toBe(STASH);
  });

  test("turns cascade stamps into rides, keeps the person's own stash, and a second run changes nothing", async () => {
    const { t, ids } = await world();
    expect(await runIt(t, { dryRun: false })).toMatchObject({ converted: 3 });
    const get = (id: any) => t.run((ctx: any) => ctx.db.get(id));
    const returned = await get(ids.returned);
    expect(returned.inbox_stashed_at).toBeUndefined();
    expect(returned.inbox_stash_hidden).toBeUndefined();
    expect(returned.inbox_stash_ride).toBe(STASH);
    expect((await get(ids.mate)).inbox_stash_ride).toBe(STASH + 5);
    // It rides the stash its lead holds now, not the stale one.
    expect((await get(ids.stale)).inbox_stash_ride).toBe(STASH + 50);
    expect((await get(ids.own)).inbox_stashed_at).toBe(STASH + 99);
    expect((await get(ids.held)).inbox_stashed_at).toBe(STASH + 5);
    expect(await runIt(t, { dryRun: false })).toMatchObject({ converted: 0, kept_own: 3 });
  });
});
