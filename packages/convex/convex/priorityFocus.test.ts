// "Only my top priorities" under convex-test: which of a person's session
// alerts ring and which land quiet in the bell, the partial writes that shape
// the set, and why a session rings or is held.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { deliverSessionNotification } from "./lib/sessionNotify";
import { performIdleDigestFlush } from "./notifications";

setDefaultTimeout(120_000);
const NOW = Date.now();

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", notifications_enabled: true, push_token: "ExponentPushToken[ana]" } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", notifications_enabled: true, push_token: "ExponentPushToken[ben]" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, features: { priorities: true } } as any);
    for (const u of [ana, ben]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 } as any);
    const ws = `team:${team}`;
    const priority = (user: Id<"users">, short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("priorities", {
      user_id: user, workspace: ws, short_id, title: short_id, summary: "", status: "active", steps: [],
      first_seen_at: NOW, last_active_at: NOW, pass_at: NOW, created_at: NOW, updated_at: NOW, ...fields,
    } as any);
    const first = await priority(ana, "pri-1", { person_pos: 1 });
    const second = await priority(ana, "pri-2", { person_pos: 2 });
    const third = await priority(ana, "pri-3", { person_pos: 3 });
    const old = await priority(ana, "pri-4", { status: "merged", merged_into: first });
    const bens = await priority(ben, "pri-5", { person_pos: 1 });
    const conv = (title: string, fields: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: ana, team_id: team, agent_type: "claude_code", session_id: title, title,
      started_at: NOW, updated_at: NOW, message_count: 2, is_private: false, status: "active", ...fields,
    } as any);
    return {
      ana, ben, team, first, second, third, old, bens,
      onFirst: await conv("on first", { priority_id: first }),
      onSecond: await conv("on second", { priority_id: second }),
      onOld: await conv("on old", { priority_id: old }),
      unfiled: await conv("unfiled"),
      bensOwn: await conv("ben's", { user_id: ben, priority_id: bens }),
    };
  });
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  const ask = (recipient: Id<"users">, conv: Id<"conversations">) =>
    t.run((ctx) => deliverSessionNotification(ctx, recipient, conv, "permission_request", "Needs approval", "Run tests?"));
  const rowFor = (recipient: Id<"users">, conv: Id<"conversations">) => t.run(async (ctx) =>
    (await ctx.db.query("notifications").collect()).find((n) => n.recipient_user_id === recipient && n.conversation_id === conv));
  const pushes = (recipient: Id<"users">) => t.run(async (ctx) =>
    (await ctx.db.query("push_outbox").collect()).filter((r) => r.user_id === recipient).map((r) => String(r.data?.conversationId)));
  return { t, as, ask, rowFor, pushes, ...ids };
}

describe("only my top priorities", () => {
  test("off: every session rings as before", async () => {
    const w = await setup();
    await w.ask(w.ana, w.unfiled);
    expect((await w.rowFor(w.ana, w.unfiled))?.quiet).toBeUndefined();
    expect(await w.pushes(w.ana)).toEqual([String(w.unfiled)]);
  });

  test("on, top 1: the first priority's session rings; the second's and an unfiled one land quiet", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1 });
    for (const c of [w.onFirst, w.onSecond, w.unfiled]) await w.ask(w.ana, c);
    expect((await w.rowFor(w.ana, w.onFirst))?.quiet).toBeUndefined();
    expect((await w.rowFor(w.ana, w.onSecond))?.quiet).toBe(true);
    expect((await w.rowFor(w.ana, w.unfiled))?.quiet).toBe(true);
    expect(await w.pushes(w.ana)).toEqual([String(w.onFirst)]);
  });

  test("a priority's own switch overrides its rank, and setting it back keeps no override", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1 });
    await w.as(w.ana).mutation(api.priorityFocus.set, { priority: "pri-2", rings: true });
    const after = await w.as(w.ana).mutation(api.priorityFocus.set, { priority: String(w.first), rings: false });
    expect(after.always).toEqual([w.second]);
    expect(after.never).toEqual([w.first]);
    await w.ask(w.ana, w.onFirst);
    await w.ask(w.ana, w.onSecond);
    expect(await w.pushes(w.ana)).toEqual([String(w.onSecond)]);

    const back = await w.as(w.ana).mutation(api.priorityFocus.set, { priority: "pri-1", rings: true });
    expect(back.never).toEqual([]);
    expect(back.always).toEqual([w.second]);
  });

  test("a pin holds whatever the rank becomes, and auto drops it", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 3 });
    // pri-2 already rings at #2: a pin is kept anyway, so moving the cut keeps it ringing.
    expect((await w.as(w.ana).mutation(api.priorityFocus.set, { priority: "pri-2", pin: "ring" })).always).toEqual([w.second]);
    await w.as(w.ana).mutation(api.priorityFocus.set, { top: 1 });
    await w.ask(w.ana, w.onSecond);
    expect(await w.pushes(w.ana)).toEqual([String(w.onSecond)]);
    expect((await w.as(w.ana).mutation(api.priorityFocus.set, { priority: "pri-2", pin: "hold" }))).toMatchObject({ always: [], never: [w.second] });
    expect((await w.as(w.ana).mutation(api.priorityFocus.set, { priority: "pri-2", pin: "auto" }))).toMatchObject({ always: [], never: [] });
  });

  test("a priority that is not yours cannot be switched", async () => {
    const w = await setup();
    await expect(w.as(w.ana).mutation(api.priorityFocus.set, { priority: "pri-5", rings: true })).rejects.toThrow(/No priority pri-5 of yours/);
  });

  test("each write changes one part and keeps the rest", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 2 });
    await w.as(w.ana).mutation(api.priorityFocus.set, { priority: "pri-3", rings: true });
    const f = await w.as(w.ana).mutation(api.priorityFocus.set, { unfiled: true });
    expect(f).toMatchObject({ on: true, top: 2, always: [w.third], never: [], unfiled: true });
    expect((await w.as(w.ana).mutation(api.priorityFocus.set, { top: 99 })).top).toBe(10);
  });

  test("unfiled sessions ring when the person says so", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1, unfiled: true });
    await w.ask(w.ana, w.unfiled);
    expect(await w.pushes(w.ana)).toEqual([String(w.unfiled)]);
  });

  test("a merged priority answers as the one it went into, and an override on the old id still holds", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1 });
    await w.ask(w.ana, w.onOld);
    expect(await w.pushes(w.ana)).toEqual([String(w.onOld)]);
    await w.t.run((ctx) => ctx.db.patch(w.ana, { priority_focus: { on: true, top: 1, always: [], never: [w.old] } }));
    await w.ask(w.ana, w.onOld);
    expect((await w.rowFor(w.ana, w.onOld))?.quiet).toBe(true);
  });

  test("a worker takes its parent's priority", async () => {
    const w = await setup();
    const worker = await w.t.run((ctx) => ctx.db.insert("conversations", {
      user_id: w.ana, team_id: w.team, agent_type: "claude_code", session_id: "worker", title: "worker",
      started_at: NOW, updated_at: NOW, message_count: 2, is_private: false, status: "active", parent_conversation_id: w.onFirst,
    } as any));
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1 });
    await w.ask(w.ana, worker);
    expect(await w.pushes(w.ana)).toEqual([String(worker)]);
  });

  test("another person's session reaching you is addressed to you, and rings", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1 });
    await w.ask(w.ana, w.bensOwn);
    expect(await w.pushes(w.ana)).toEqual([String(w.bensOwn)]);
  });

  test("a session the person set to ring rings whatever focus says", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1 });
    await w.as(w.ana).mutation(api.sessionWatch.setLevel, { conversation_id: w.unfiled, level: "needs_input" });
    await w.ask(w.ana, w.unfiled);
    expect(await w.pushes(w.ana)).toEqual([String(w.unfiled)]);
  });

  test("the hourly fold-up leaves held sessions out", async () => {
    const w = await setup();
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.ana, {
        notification_preferences: { team_session_start: true, mention: true, permission_request: true, session_idle: true },
        priority_focus: { on: true, top: 1 },
        idle_digest_state: { last_alerted_at: 1 },
      } as any);
      for (const c of [w.onFirst, w.unfiled]) {
        await ctx.db.patch(c, { needs_input_notified_key: "2:x" } as any);
        await ctx.db.insert("notifications", { recipient_user_id: w.ana, type: "session_idle", conversation_id: c, message: "waiting", read: false, created_at: NOW, quiet: true } as any);
      }
    });
    const r = await w.t.run((ctx) => performIdleDigestFlush(ctx, w.ana));
    expect(r).toMatchObject({ notified: true, count: 1 });
  });

  test("why: names the verdict and the priority", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1 });
    expect(await w.as(w.ana).query(api.priorityFocus.why, { conversation_id: w.onSecond })).toMatchObject({
      held: true, reason: "out_of_set", priority: { short_id: "pri-2", rank: 2 },
    });
    expect(await w.as(w.ana).query(api.priorityFocus.why, { conversation_id: w.bensOwn })).toMatchObject({ held: false, reason: "not_yours" });
  });

  test("get lists each active priority with whether it rings", async () => {
    const w = await setup();
    await w.as(w.ana).mutation(api.priorityFocus.set, { on: true, top: 1 });
    await w.as(w.ana).mutation(api.priorityFocus.set, { priority: "pri-3", rings: true });
    const got = await w.as(w.ana).query(api.priorityFocus.get, {});
    expect(got!.priorities.map((p) => [p.short_id, p.rank, p.rings, p.override])).toEqual([
      ["pri-1", 1, true, null],
      ["pri-2", 2, false, null],
      ["pri-3", 3, true, "always"],
    ]);
  });
});
