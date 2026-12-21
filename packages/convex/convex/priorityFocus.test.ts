// "Only my top priorities" under convex-test: which of a person's session
// alerts ring and which land quiet in the bell under each workspace's line,
// and why a session rings or is held.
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
      personal: await conv("personal", { team_id: undefined }),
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
  const top = (n: number | null, workspace = `team:${ids.team}`) => as(ids.ana).mutation(api.priorityFocus.set, { workspace, top: n });
  return { t, as, ask, rowFor, pushes, top, ...ids };
}

describe("only my top priorities", () => {
  test("All, the default: every session rings as before", async () => {
    const w = await setup();
    await w.ask(w.ana, w.unfiled);
    expect((await w.rowFor(w.ana, w.unfiled))?.quiet).toBeUndefined();
    expect(await w.pushes(w.ana)).toEqual([String(w.unfiled)]);
  });

  test("top 1: the first priority's session rings; the second's and one with no priority land quiet", async () => {
    const w = await setup();
    await w.top(1);
    for (const c of [w.onFirst, w.onSecond, w.unfiled]) await w.ask(w.ana, c);
    expect((await w.rowFor(w.ana, w.onFirst))?.quiet).toBeUndefined();
    expect((await w.rowFor(w.ana, w.onSecond))?.quiet).toBe(true);
    expect((await w.rowFor(w.ana, w.unfiled))?.quiet).toBe(true);
    expect(await w.pushes(w.ana)).toEqual([String(w.onFirst)]);
  });

  test("each workspace has its own line: a personal session rings while the team's is top 1", async () => {
    const w = await setup();
    await w.top(1);
    await w.ask(w.ana, w.personal);
    expect(await w.pushes(w.ana)).toEqual([String(w.personal)]);
    await w.top(2, `user:${w.ana}`);
    await w.ask(w.ana, w.personal);
    expect((await w.rowFor(w.ana, w.personal))?.quiet).toBe(true);
  });

  test("set names a workspace by key or name, All removes the line, and a workspace you are not in is refused", async () => {
    const w = await setup();
    expect(await w.as(w.ana).mutation(api.priorityFocus.set, { workspace: "acme", top: 10 })).toEqual([{ workspace: `team:${w.team}`, top: 10 }]);
    expect(await w.as(w.ana).mutation(api.priorityFocus.set, { workspace: "Personal", top: 99 })).toEqual([{ workspace: `team:${w.team}`, top: 10 }, { workspace: `user:${w.ana}`, top: 10 }]);
    expect(await w.top(null)).toEqual([{ workspace: `user:${w.ana}`, top: 10 }]);
    await expect(w.as(w.ana).mutation(api.priorityFocus.set, { workspace: "team:nope", top: 1 })).rejects.toThrow(/not in a workspace called team:nope/);
  });

  test("a merged priority answers as the one it went into", async () => {
    const w = await setup();
    await w.top(1);
    await w.ask(w.ana, w.onOld);
    expect(await w.pushes(w.ana)).toEqual([String(w.onOld)]);
  });

  test("a worker takes its parent's priority", async () => {
    const w = await setup();
    const worker = await w.t.run((ctx) => ctx.db.insert("conversations", {
      user_id: w.ana, team_id: w.team, agent_type: "claude_code", session_id: "worker", title: "worker",
      started_at: NOW, updated_at: NOW, message_count: 2, is_private: false, status: "active", parent_conversation_id: w.onFirst,
    } as any));
    await w.top(1);
    await w.ask(w.ana, worker);
    expect(await w.pushes(w.ana)).toEqual([String(worker)]);
  });

  test("another person's session reaching you is addressed to you, and rings", async () => {
    const w = await setup();
    await w.top(1);
    await w.ask(w.ana, w.bensOwn);
    expect(await w.pushes(w.ana)).toEqual([String(w.bensOwn)]);
  });

  test("a session the person set to ring rings whatever the line says", async () => {
    const w = await setup();
    await w.top(1);
    await w.as(w.ana).mutation(api.sessionWatch.setLevel, { conversation_id: w.unfiled, level: "needs_input" });
    await w.ask(w.ana, w.unfiled);
    expect(await w.pushes(w.ana)).toEqual([String(w.unfiled)]);
  });

  test("the hourly fold-up leaves held sessions out", async () => {
    const w = await setup();
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.ana, {
        notification_preferences: { team_session_start: true, mention: true, permission_request: true, session_idle: true },
        priority_focus: [{ workspace: `team:${w.team}`, top: 1 }],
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

  test("why: names the verdict, the workspace's line and the priority", async () => {
    const w = await setup();
    await w.top(1);
    expect(await w.as(w.ana).query(api.priorityFocus.why, { conversation_id: w.onSecond })).toMatchObject({
      held: true, reason: "out_of_top", top: 1, workspace: `team:${w.team}`, priority: { short_id: "pri-2", rank: 2 },
    });
    expect(await w.as(w.ana).query(api.priorityFocus.why, { conversation_id: w.unfiled })).toMatchObject({ held: true, reason: "no_priority" });
    expect(await w.as(w.ana).query(api.priorityFocus.why, { conversation_id: w.personal })).toMatchObject({ held: false, reason: "all", workspace: `user:${w.ana}` });
    expect(await w.as(w.ana).query(api.priorityFocus.why, { conversation_id: w.bensOwn })).toMatchObject({ held: false, reason: "not_yours" });
  });

  test("the row stored before lines were per workspace reads as All, and the first write replaces it", async () => {
    const w = await setup();
    await w.t.run((ctx) => ctx.db.patch(w.ana, { priority_focus: { on: true, top: 1, always: [], never: [], unfiled: false } }));
    await w.ask(w.ana, w.onSecond);
    expect(await w.pushes(w.ana)).toEqual([String(w.onSecond)]);
    expect(await w.top(10)).toEqual([{ workspace: `team:${w.team}`, top: 10 }]);
  });

  test("get lists every workspace the person is in, with its line", async () => {
    const w = await setup();
    await w.top(10);
    expect(await w.as(w.ana).query(api.priorityFocus.get, {})).toEqual([
      { workspace: `team:${w.team}`, name: "Acme", top: 10 },
      { workspace: `user:${w.ana}`, name: "Personal", top: null },
    ]);
  });
});
