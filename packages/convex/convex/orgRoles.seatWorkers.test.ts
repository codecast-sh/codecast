// A role's seat moves to another session (restart --fresh, adopt): the workers
// still running under the old seat move with it. Killing the old seat used to
// kill them, so a lead about to be restarted made its person an owner of each
// one first, and every worker landed in that person's inbox (jx71h0y).
// Run: bun test convex/orgRoles.seatWorkers.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { ownersOf } from "@codecast/shared/contracts/sessionOwners";
import { NESTED_GROUP_SCAN } from "@codecast/shared/contracts/closeCascade";
import { sessionOwnerFactsOf } from "./sessionOwners";

setDefaultTimeout(60_000);

const TOKEN = "ashot-token";
const MATE_TOKEN = "mate-token";

async function world() {
  // Convex's own caps on what one function reads, as production has them.
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  const now = Date.now();
  const seed = await t.run(async (ctx) => {
    const ashot = await ctx.db.insert("users", { name: "Ashot" });
    const mate = await ctx.db.insert("users", { name: "Mate" });
    for (const [user, token] of [[ashot, TOKEN], [mate, MATE_TOKEN]] as const) {
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "t", created_at: 1, last_used_at: 1 });
    }
    const team = await ctx.db.insert("teams", { name: "Acme", features: { org: true, session_owners: true }, invite_code: "acme-seat-workers", created_at: now });
    for (const user of [ashot, mate]) await ctx.db.insert("team_memberships", { team_id: team, user_id: user, role: "admin", joined_at: now });
    await ctx.db.insert("devices", { user_id: ashot, device_id: "ashot-box", label: "ashot-box", platform: "linux", last_seen: now });
    return { ashot, mate, team };
  });
  const session = (short: string, extra: Record<string, unknown> = {}): Promise<any> => t.run((ctx: any) => ctx.db.insert("conversations", {
    user_id: seed.ashot, team_id: seed.team, agent_type: "claude_code", session_id: `sess-${short}`, short_id: short,
    started_at: now - 3_600_000, updated_at: now - 3_600_000, message_count: 12, is_private: false, status: "active",
    owner_device_id: "ashot-box", project_path: "/home/ashot/src/acme", title: `Session ${short}`, ...extra,
  }));
  const seat = await session("jxseat1");
  const worker = (short: string, extra: Record<string, unknown> = {}) =>
    session(short, { parent_conversation_id: seat, spawned_by_conversation_id: seat, is_subagent: true, runs_in_parent: false, ...extra });
  const role = await t.withIdentity({ subject: `${seed.ashot}|test` }).mutation(anyApi.orgRoles.create, { name: "Infra lead", handle: "infra", team_id: seed.team, provision: false });
  const role_id = String(role._id);
  await t.mutation(anyApi.orgRoles.provision, { api_token: TOKEN, role_id, adopt_conversation_id: String(seat) });
  const get = (id: any): Promise<any> => t.run((ctx: any) => ctx.db.get(id));
  const owners = (id: any) => t.run(async (ctx: any) => ownersOf(await sessionOwnerFactsOf(ctx, await ctx.db.get(id))));
  const restart = async () => String((await t.mutation(anyApi.orgRoles.restart, { api_token: TOKEN, role_id, fresh: true })).conversation_id);
  const adopt = async (to: string, token = TOKEN) => String((await t.mutation(anyApi.orgRoles.adopt, { api_token: token, role_id, session: to })).conversation_id);
  const killsOf = (id: any) => t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "kill_session" && JSON.parse(c.args).conversation_id === String(id)).length);
  const queuedIn = (id: any): Promise<any[]> => t.run((ctx: any) => ctx.db.query("pending_messages").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id)).collect());
  return { t, now, seed, seat, session, worker, get, owners, restart, adopt, killsOf, queuedIn };
}

const moves: Array<[string, (w: Awaited<ReturnType<typeof world>>) => Promise<string>]> = [
  ["a fresh restart", (w) => w.restart()],
  ["an adopt", async (w) => { await w.session("jxspare"); return w.adopt("jxspare"); }],
];

for (const [by, move] of moves) describe(`${by} of a role's seat`, () => {
  test("a running worker works for the new seat, is not stopped, and no person owns it", async () => {
    const w = await world();
    const worker = await w.worker("jxworkr");
    const seat = await move(w);
    expect(seat).not.toBe(String(w.seat));
    expect((await w.get(w.seat)).inbox_killed_at).toBeGreaterThan(0);
    const row = await w.get(worker);
    expect([row.status, row.inbox_killed_at, row.inbox_dismissed_at, row.parent_released_at]).toEqual(["active", undefined, undefined, undefined]);
    expect(await w.killsOf(worker)).toBe(0);
    expect(await w.owners(worker)).toEqual({ people: [], role: null, parentSession: seat, implicitStarter: null });
  });

  test("its triggers and the messages waiting for it are kept", async () => {
    const w = await world();
    const worker = await w.worker("jxworkr", { has_pending_messages: true });
    const [trigger, message] = await w.t.run(async (ctx: any) => [
      await ctx.db.insert("agent_tasks", { user_id: w.seed.ashot, originating_conversation_id: worker, title: "Recheck", prompt: "Recheck", run_at: w.now + 60_000, created_at: w.now, updated_at: w.now, status: "scheduled", schedule_type: "once" }),
      await ctx.db.insert("pending_messages", { conversation_id: worker, from_user_id: w.seed.ashot, owner_user_id: w.seed.ashot, content: "Go on", status: "pending", created_at: w.now, retry_count: 0 }),
    ]);
    await move(w);
    expect([(await w.get(trigger)).status, (await w.get(message)).status]).toEqual(["scheduled", "pending"]);
  });
});

describe("what does not move with the seat", () => {
  test("a finished worker and one that runs inside the old seat end with it", async () => {
    const w = await world();
    const finished = await w.worker("jxdone1", { status: "completed" });
    const inside = await w.worker("jxinsid", { session_id: "agent-a1b2c3", runs_in_parent: true });
    await w.restart();
    for (const id of [finished, inside]) {
      expect(String((await w.get(id)).parent_conversation_id)).toBe(String(w.seat));
      expect((await w.get(id)).inbox_dismissed_at).toBeGreaterThan(0);
    }
  });

  test("one a person took over stays theirs, and running", async () => {
    const w = await world();
    const theirs = await w.worker("jxtaken", { parent_released_at: w.now });
    await w.restart();
    expect(String((await w.get(theirs)).parent_conversation_id)).toBe(String(w.seat));
    expect(await w.killsOf(theirs)).toBe(0);
  });

  test("none go to a seat another person's account runs", async () => {
    const w = await world();
    const worker = await w.worker("jxworkr");
    await w.session("jxmates", { user_id: w.seed.mate, owner_device_id: undefined });
    await w.adopt("jxmates", MATE_TOKEN);
    expect(String((await w.get(worker)).parent_conversation_id)).toBe(String(w.seat));
  });

  test("a worker adopted as the new seat is not nested under itself", async () => {
    const w = await world();
    const next = await w.worker("jxnext1");
    const other = await w.worker("jxother");
    expect(await w.adopt("jxnext1")).toBe(String(next));
    expect((await w.get(next)).parent_conversation_id).toBeUndefined();
    expect(String((await w.get(other)).parent_conversation_id)).toBe(String(next));
  });
});

test("a worker blocked on the old seat is told to the new one; one that only works is not", async () => {
  const w = await world();
  const at = w.now - 1000;
  const blocked = await w.worker("jxblock", { thread_state: "Which database?", thread_state_status: "blocked", thread_state_at: at, thread_state_msg_count: 12, hand_wake_notified_key: "12:Which database?" });
  await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "sess-jxblock", conversation_id: blocked, user_id: w.seed.ashot, pid: 1, started_at: at, last_heartbeat: w.now, agent_status: "idle", agent_status_updated_at: at }));
  await w.worker("jxbusy1");
  const seat = await w.restart();
  await w.t.mutation(anyApi.workerSettle.tellParent, { conversation_id: blocked });
  const told = (await w.queuedIn(seat)).filter((m) => m.content.includes("worker-report"));
  expect(told).toHaveLength(1);
  expect(told[0].content).toContain("jxblock");
  expect(told[0].content).not.toContain("jxbusy1");
});

test("an old running worker behind a full window of finished ones moves when newer ones do", async () => {
  const w = await world();
  const oldest = await w.worker("jxoldst");
  for (let i = 0; i < NESTED_GROUP_SCAN - 1; i++) await w.worker(`jxfin${i}`, { status: "completed" });
  const newest = await w.worker("jxnewst");
  const seat = await w.restart();
  for (const id of [oldest, newest]) {
    expect(String((await w.get(id)).parent_conversation_id)).toBe(seat);
    expect(await w.killsOf(id)).toBe(0);
  }
});

// Each move costs tens of reads: all of them inside the restart passed Convex's 4096-read cap somewhere past 100 workers.
for (const [by, move] of moves) test(`${by} of a seat with 300 running workers goes through, and every one moves, none stopped`, async () => {
  const w = await world();
  const ids: any[] = [];
  for (let i = 0; i < 300; i++) ids.push(await w.worker(`jxw${i}`));
  const finished = await w.worker("jxdone1", { status: "completed" });
  const seat = await move(w);
  expect((await w.get(w.seat)).inbox_killed_at).toBeGreaterThan(0);
  const under = async () => (await Promise.all(ids.map(w.get))).filter((c) => String(c.parent_conversation_id) === seat).length;
  expect(await under()).toBeLessThan(300);
  // One whose release for the old seat's end came before its batch did.
  const late = (await Promise.all(ids.map(w.get))).find((c) => String(c.parent_conversation_id) === String(w.seat));
  await w.t.run(async (ctx: any) => ctx.db.patch(late._id, { parent_released_at: (await ctx.db.get(w.seat)).inbox_killed_at }));
  // The batches schedule each other.
  for (let i = 0; i < 600 && (await under()) < 300; i++) {
    await new Promise((r) => setTimeout(r, 20));
    await w.t.finishInProgressScheduledFunctions();
  }
  expect(await under()).toBe(300);
  const rows = await Promise.all(ids.map(w.get));
  expect(rows.filter((c) => c.inbox_killed_at || c.inbox_dismissed_at || c.parent_released_at || c.status !== "active")).toEqual([]);
  const killed = await w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "kill_session").map((c: any) => JSON.parse(c.args).conversation_id));
  expect(killed.sort()).toEqual([String(w.seat), String(finished)].sort());
  expect(await w.owners(ids[0])).toEqual({ people: [], role: null, parentSession: seat, implicitStarter: null });
});

test("a worker that a close of the old seat stood as its own card nests again", async () => {
  const w = await world();
  const closed = w.now - 5000;
  const adopted = await w.worker("jxadopt", { inbox_adopted_at: closed });
  const byHand = await w.worker("jxbyhnd", { inbox_adopted_at: closed - 1 });
  await w.t.run((ctx: any) => ctx.db.patch(w.seat, { inbox_dismissed_at: closed, inbox_closed_at: closed }));
  await w.restart();
  expect((await w.get(adopted)).inbox_adopted_at).toBeUndefined();
  expect((await w.get(byHand)).inbox_adopted_at).toBe(closed - 1);
});
