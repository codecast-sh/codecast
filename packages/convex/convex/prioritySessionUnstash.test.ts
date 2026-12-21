// The one-time unstash of priority sessions (prioritySessionUnstash.ts).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "./_generated/api";
import { NOW, world } from "./prioritySessions.lifecycle.testkit";

setDefaultTimeout(30_000);
const unstash = (internal as any).prioritySessionUnstash;

describe("prioritySessionUnstash", () => {
  test("takes the stash off a priority's own session, leaves a close, a killed one and other sessions, and a second run changes nothing", async () => {
    const w = await world();
    const born = await w.seat(w.p1, "jx7born", { inbox_stashed_at: NOW, inbox_stash_hidden: true, thread_state_status: "dormant" });
    const closed = await w.seat(w.p2, "jx7clos", { inbox_closed_at: NOW, inbox_dismissed_at: NOW });
    const filed = await w.conv("jx7file", { priority_id: w.p1, inbox_stashed_at: NOW, inbox_stash_hidden: true });

    const dry = await w.t.mutation(unstash.run, {});
    expect(dry).toMatchObject({ dryRun: true, unstashed: 1, done: true });
    expect(dry.sessions).toEqual([{ priority: "pri-1", session: "jx7born", title: expect.any(String), pin: "dormant", where: "row" }]);
    expect((await w.get(born)).inbox_stashed_at).toBe(NOW);

    expect(await w.t.mutation(unstash.run, { dryRun: false })).toMatchObject({ unstashed: 1 });
    expect((await w.get(born)).inbox_stashed_at).toBeUndefined();
    expect((await w.get(born)).inbox_stash_hidden).toBeUndefined();
    expect((await w.get(closed)).inbox_dismissed_at).toBe(NOW);
    expect((await w.get(filed)).inbox_stashed_at).toBe(NOW);

    expect(await w.t.mutation(unstash.run, { dryRun: false })).toMatchObject({ unstashed: 0 });
  });

  test("clears its owner's triage stash on a team-owned session", async () => {
    const w = await world();
    const s = await w.seat(w.p1, "jx7team");
    await w.t.run((ctx: any) => ctx.db.insert("session_viewer_triage", { user_id: w.ada, conversation_id: s, inbox_stashed_at: NOW, inbox_stash_hidden: true, updated_at: NOW }));
    expect(await w.t.mutation(unstash.run, { dryRun: false })).toMatchObject({ unstashed: 1 });
    const row = await w.t.run((ctx: any) => ctx.db.query("session_viewer_triage").withIndex("by_user_conversation", (q: any) => q.eq("user_id", w.ada).eq("conversation_id", s)).first());
    expect(row.inbox_stashed_at).toBeUndefined();
  });
});
