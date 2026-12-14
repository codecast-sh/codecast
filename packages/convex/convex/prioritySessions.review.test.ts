// The change-flow review of priority sessions (ct-110815): a killed session
// keeps nothing armed beside its replacement, the spend cap holds new
// sessions, the migration chain runs only during a migration, adopt refuses
// another priority's session. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { killConversation } from "./conversations";
import { ADA, DAY, NOW, pri, ps, world } from "./prioritySessions.lifecycle.testkit";

setDefaultTimeout(60_000);

type W = Awaited<ReturnType<typeof world>>;

const queued = async (w: W, conv: any, statuses = ["pending", "held"]): Promise<any[]> =>
  ((await w.t.run((ctx: any) => ctx.db.query("pending_messages").filter((q: any) => q.eq(q.field("conversation_id"), conv)).collect())) as any[])
    .filter((m) => statuses.includes(m.status));

const armLook = (w: W, conv: any) => w.t.run((ctx: any) => ctx.db.insert("agent_tasks", {
  user_id: w.ada, title: "next look", prompt: "review", status: "scheduled", originating_conversation_id: conv, created_at: NOW, updated_at: NOW,
} as any));

const queueWake = (w: W, conv: any, status = "pending") => w.t.run((ctx: any) => ctx.db.insert("pending_messages", {
  conversation_id: conv, from_user_id: w.ada, owner_user_id: w.ada, content: "a wake", status, created_at: NOW, retry_count: 0,
} as any));

describe("a killed priority session", () => {
  test("killConversation retires its armed next looks and its queue, so its replacement runs alone", async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    const look = await armLook(w, a);
    await queueWake(w, a);
    await queueWake(w, a, "held");
    await w.t.run((ctx: any) => killConversation(ctx, w.ada, { conversation_id: a, mark_completed: true }));
    expect((await w.get(a)).inbox_killed_at).toBeDefined();
    expect(["scheduled", "running", "paused"]).not.toContain((await w.get(look)).status);
    expect(await queued(w, a)).toEqual([]);
    // The next note starts its replacement; A is no longer the priority's session.
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: false, source_kind: "settle" });
    const b = (await w.get(w.p1)).session_id;
    expect(String(b)).not.toBe(String(a));
  });

  test("a persistent session that is no priority's still sleeps on a kill: its schedules and queue stay", async () => {
    const w = await world();
    const anchor = await w.conv("jx7anc1", { persistent: true });
    const look = await armLook(w, anchor);
    await queueWake(w, anchor);
    await w.t.run((ctx: any) => killConversation(ctx, w.ada, { conversation_id: anchor, mark_completed: true }));
    expect((await w.get(look)).status).toBe("scheduled");
    expect(await queued(w, anchor)).toHaveLength(1);
  });

  test("the web's kill gesture (applyHideTransition) retires it the same way", async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    const look = await armLook(w, a);
    await queueWake(w, a);
    await w.t.mutation((api as any).conversations.cliSetSessionVisibility, { api_token: ADA, session: "jx7pri1", action: "kill" });
    expect(["scheduled", "running", "paused"]).not.toContain((await w.get(look)).status);
    expect(await queued(w, a)).toEqual([]);
  });

  test("a merge cancels the absorbed session's queue", async () => {
    const w = await world();
    await w.seat(w.p2, "jx7pri2");
    const absorbed = await w.seat(w.p1, "jx7pri1");
    await queueWake(w, absorbed);
    await w.t.mutation(pri.cliMerge, { api_token: ADA, short_id: "pri-1", into: "pri-2" });
    expect(await queued(w, absorbed)).toEqual([]);
  });

  test("a replaced session writes to the priority as any session of its owner, never as its own", async () => {
    const w = await world();
    const a = await w.seat(w.p1, "jx7pri1");
    await w.t.run((ctx: any) => killConversation(ctx, w.ada, { conversation_id: a, mark_completed: true }));
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: false, source_kind: "settle" });
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { written_at: 1 }));
    expect(await w.t.mutation(pri.cliNotesSeen, { api_token: ADA, short_id: "pri-1", seen_at: Date.now(), conversation_id: "uuid-jx7pri1" })).toMatchObject({ marked: false });
    await w.t.mutation(pri.cliSet, { api_token: ADA, short_id: "pri-1", done_when: "ten users", conversation_id: "uuid-jx7pri1" });
    expect((await w.get(w.p1)).written_at).toBe(1);
  });
});

/** Ada's priority sessions spent $120 today (UTC: she has no timezone), past the $20 cap. */
const overCap = (w: W) => w.t.run((ctx: any) => ctx.db.insert("user_usage_daily", {
  user_id: w.ada, day_start: Math.floor(Date.now() / DAY) * DAY, token_hours: [], spend_hours: Array(24).fill(5), priority_spend_hours: Array(24).fill(5), updated_at: Date.now(),
}));
const clearCap = (w: W) => w.t.run(async (ctx: any) => { for (const r of await ctx.db.query("user_usage_daily").collect()) await ctx.db.delete(r._id); });

describe("the spend cap holds new sessions", () => {
  test("a note over the cap writes the note, starts no session, and schedules the start for the owner's next day, once", async () => {
    const w = await world();
    await overCap(w);
    const res = await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: true, source_kind: "settle" });
    const dayEnd = Math.floor(Date.now() / DAY) * DAY + DAY;
    expect(res.session).toEqual({ state: "held", until: dayEnd });
    expect((await w.get(w.p1)).session_id).toBeUndefined();
    expect(((await w.t.run((ctx: any) => ctx.db.query("priority_notes").collect())) as any[]).map((n) => n.text)).toEqual(["still on"]);
    const [held] = await w.scheduled("spawnCapHeld");
    expect(held.scheduledTime).toBe(dayEnd);
    // A second note the same day schedules another start; the first to run starts the session and the other finds it running.
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "and this", wake: false, source_kind: "settle" });
    await clearCap(w);
    expect(await w.t.mutation(ps.spawnCapHeld, held.args[0])).toBe("spawned");
    const first = (await w.get(w.p1)).session_id;
    expect(await w.t.mutation(ps.spawnCapHeld, held.args[0])).toBe("running");
    expect(String((await w.get(w.p1)).session_id)).toBe(String(first));
  });

  test("the start comes back held while the cap still holds", async () => {
    const w = await world();
    await overCap(w);
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "still on", wake: false, source_kind: "settle" });
    const [held] = await w.scheduled("spawnCapHeld");
    expect(await w.t.mutation(ps.spawnCapHeld, held.args[0])).toBe("held");
    expect((await w.get(w.p1)).session_id).toBeUndefined();
  });

  test("a priority its owner creates by hand over the cap is held too: the cap is their own limit", async () => {
    const w = await world();
    await overCap(w);
    await w.t.mutation(pri.cliCreate, { api_token: ADA, title: "Launch the beta", workspace: "team", team_id: w.acme });
    const p: any = await w.t.run((ctx: any) => ctx.db.query("priorities").filter((q: any) => q.eq(q.field("title"), "Launch the beta")).first());
    expect(p.session_id).toBeUndefined();
    const held = await w.scheduled("spawnCapHeld");
    expect(held.map((j) => String(j.args[0].priority_id))).toEqual([String(p._id)]);
    // Started at the next day with the brief it would have had.
    await clearCap(w);
    await w.t.mutation(ps.spawnCapHeld, held[0].args[0]);
    expect(await w.briefOf((await w.get(p._id)).session_id)).toContain("Why it was started: Ada created it.");
  });
});
