// A role follows its standing session's handoff (ct-104725, GitHub #447).
//
// The report: a role's standing session handed off to a continuation
// (`cast handoff --to`), and the role stayed bound to the old session, so its
// check trigger kept firing into a session that had finished. These run the
// real functions: the role is seated by orgRoles.provision, the handoff is
// handoff.start, and the check is claimed and injected the way a daemon does.
//
//   handoff   the continuation becomes the seat: the check fires into it, the
//             old seat retires as restart --fresh retires one
//   adopt     `cast role adopt` does the same move by hand, with the checks
//             provision --adopt applies to a session
//   held      a paused role or a fenced queued message leaves the role on the
//             old seat, never failing the handoff; the continuation is told
//   plain     a handoff from a session that is no seat leaves roles alone
// Run: bun test convex/orgRoles.seatHandoff.test.ts
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { classifyUserSend, queuedBy } from "./lib/userSend";

async function world() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const seed = await t.run(async (ctx) => {
    const ashot = await ctx.db.insert("users", { name: "Ashot" });
    const outsider = await ctx.db.insert("users", { name: "Outsider" });
    await ctx.db.insert("api_tokens", { user_id: ashot, token_hash: await hashToken("ashot-token"), name: "t", created_at: 1, last_used_at: 1 });
    const team = await ctx.db.insert("teams", { name: "Acme", features: { org: true }, invite_code: "acme-seat-handoff", created_at: now });
    const other = await ctx.db.insert("teams", { name: "Elsewhere", features: { org: true }, invite_code: "elsewhere-seat-handoff", created_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: ashot, role: "admin", joined_at: now });
    await ctx.db.insert("team_memberships", { team_id: other, user_id: ashot, role: "admin", joined_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: outsider, role: "member", joined_at: now });
    await ctx.db.insert("devices", { user_id: ashot, device_id: "ashot-box", label: "ashot-box", platform: "linux", last_seen: now });
    const session = (short: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: ashot, team_id: team, agent_type: "claude_code", session_id: `sess-${short}`, short_id: short,
      started_at: now - 3_600_000, updated_at: now - 3_600_000, message_count: 12, is_private: false, status: "active",
      owner_device_id: "ashot-box", project_path: "/home/ashot/src/acme", title: `Session ${short}`, ...extra,
    } as any);
    return {
      ashot, team, other,
      seat: await session("jxseat1"),
      spare: await session("jxspare"),
      foreign: await session("jxforgn", { team_id: other }),
      plain: await session("jxplain"),
    };
  });
  const asAshot = t.withIdentity({ subject: `${seed.ashot}|test` });
  const role = await asAshot.mutation(anyApi.orgRoles.create, { name: "Infra lead", handle: "infra", team_id: seed.team, provision: false });
  await t.mutation(anyApi.orgRoles.provision, { api_token: "ashot-token", role_id: String(role._id), adopt_conversation_id: String(seed.seat) });
  return { t, now, seed, role };
}

const read = (t: any, id: any) => t.run((ctx: any) => ctx.db.get(id));
const seatOf = (t: any, roleId: any) => t.run(async (ctx: any) => {
  const role = await ctx.db.get(roleId);
  const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
  return anchor?.conversation_id ? String(anchor.conversation_id) : null;
});
const checkOf = (t: any, roleId: any) => t.run(async (ctx: any) =>
  (await ctx.db.query("agent_tasks").collect()).find((r: any) => String(r.role_id ?? "") === String(roleId) && /check/i.test(r.title ?? "") && r.schedule_type === "recurring"));

// What a daemon does with a due inject trigger (taskScheduler.executeTask):
// claim it, then send the frame into the session the claim names.
async function fire(t: any, taskId: any): Promise<string> {
  await t.run((ctx: any) => ctx.db.patch(taskId, { run_at: Date.now() - 1_000 }));
  const due = ((await t.query(anyApi.agentTasks.getDueTasks, { api_token: "ashot-token" })) as any[]).map((r) => String(r._id));
  expect(due).toContain(String(taskId));
  const claimed = await t.mutation(anyApi.agentTasks.claimTask, { api_token: "ashot-token", task_id: taskId, daemon_id: "d" });
  expect(claimed).not.toBeNull();
  const into = String(claimed.originating_conversation_id ?? claimed.target_conversation_id);
  await t.mutation(anyApi.pendingMessages.sendMessageToSession, { api_token: "ashot-token", conversation_id: into, content: "<scheduled-task>check</scheduled-task>", origin: "scheduler" });
  await t.mutation(anyApi.agentTasks.completeTaskRun, { api_token: "ashot-token", task_id: taskId, daemon_id: "d", conversation_id: into });
  return into;
}

test("a standing session that hands off moves the role: the check fires into the continuation and the old seat retires", async () => {
  const w = await world();
  const check = await checkOf(w.t, w.role._id);
  expect(String(check.originating_conversation_id)).toBe(String(w.seed.seat));

  const out = await w.t.action(anyApi.handoff.start, { api_token: "ashot-token", conversation_id: "jxseat1" });
  const child = out.session.conversation_id;

  // The role's seat is the continuation, which is the seat and not a hand.
  expect(await seatOf(w.t, w.role._id)).toBe(String(child));
  const next = await read(w.t, child);
  expect(String(next.standing_role_id)).toBe(String(w.role._id));
  expect(next.persistent).toBe(true);
  expect(next.is_subagent).toBeUndefined();
  expect(next.org_role_id).toBeUndefined();
  expect(next.unattended).toBeUndefined();
  expect(String(next.handed_off_from_conversation_id)).toBe(String(w.seed.seat));

  // The old seat retires the way restart --fresh retires one.
  const old = await read(w.t, w.seed.seat);
  expect(old.standing_role_id).toBeUndefined();
  expect(old.anchor_id).toBeUndefined();
  expect(old.persistent).toBe(false);
  expect(old.status).toBe("completed");
  expect(String(old.handed_off_to_conversation_id)).toBe(String(child));
  const role = await read(w.t, w.role._id);
  expect(String(role.previous_standing_conversation_id)).toBe(String(w.seed.seat));
  const log = await w.t.run(async (ctx: any) => (await ctx.db.query("org_changes").collect()).filter((r: any) => r.effects?.reseated));
  expect(log.map((r: any) => r.effects.reseated)).toEqual([{ previous: { conversation_id: String(w.seed.seat), short_id: "jxseat1" }, via: "handoff" }]);

  // The same check, not a second one, now fires into the continuation.
  const moved = await checkOf(w.t, w.role._id);
  expect(String(moved._id)).toBe(String(check._id));
  expect(moved.status).toBe("scheduled");
  expect(await fire(w.t, moved._id)).toBe(String(child));
  const checks = await w.t.run(async (ctx: any) => (await ctx.db.query("agent_tasks").collect()).filter((r: any) => String(r.role_id ?? "") === String(w.role._id) && r.title === check.title));
  expect(checks).toHaveLength(1);

  // A wake for the role lands in the continuation.
  const woke = await w.t.mutation(anyApi.orgRoles.wake, { api_token: "ashot-token", role_id: String(w.role._id), message: "status?" });
  expect(String(woke.conversation_id)).toBe(String(child));
}, 60_000);

test("cast role adopt moves the seat onto an existing session the same way", async () => {
  const w = await world();
  const check = await checkOf(w.t, w.role._id);
  const out = await w.t.mutation(anyApi.orgRoles.adopt, { api_token: "ashot-token", role_id: String(w.role._id), session: "jxspare" });
  expect(out).toMatchObject({ adopted: true, short_id: "jxspare", previous_short_id: "jxseat1" });
  expect(await seatOf(w.t, w.role._id)).toBe(String(w.seed.spare));
  expect((await read(w.t, w.seed.seat)).standing_role_id).toBeUndefined();
  expect(await fire(w.t, check._id)).toBe(String(w.seed.spare));
  // The history cannot undo it: the old session is already killed.
  const row = await w.t.run(async (ctx: any) => (await ctx.db.query("org_changes").collect()).find((r: any) => r.effects?.reseated));
  expect(row.effects.reseated.via).toBe("adopt");
  await expect(w.t.mutation(anyApi.orgChanges.undo, { api_token: "ashot-token", batch: String(row.batch) })).rejects.toThrow("Moving the seat cannot be undone");
  expect(await seatOf(w.t, w.role._id)).toBe(String(w.seed.spare));
  // Naming the seat it already has changes nothing.
  expect(await w.t.mutation(anyApi.orgRoles.adopt, { api_token: "ashot-token", role_id: String(w.role._id), session: "jxspare" })).toMatchObject({ already: true });
  expect(await seatOf(w.t, w.role._id)).toBe(String(w.seed.spare));
}, 60_000);

test("cast role adopt refuses a session in another team, another role's seat, and a paused role", async () => {
  const w = await world();
  const adopt = (session: string, roleId = w.role._id) => w.t.mutation(anyApi.orgRoles.adopt, { api_token: "ashot-token", role_id: String(roleId), session });
  await expect(adopt("jxforgn")).rejects.toThrow(/not in the role's team/);

  const asAshot = w.t.withIdentity({ subject: `${w.seed.ashot}|test` });
  const ops = await asAshot.mutation(anyApi.orgRoles.create, { name: "Ops lead", handle: "ops", team_id: w.seed.team, provision: false });
  await w.t.mutation(anyApi.orgRoles.provision, { api_token: "ashot-token", role_id: String(ops._id), adopt_conversation_id: "jxspare" });
  await expect(adopt("jxspare")).rejects.toThrow(/another role's standing session/);

  await w.t.mutation(anyApi.orgRoles.pause, { api_token: "ashot-token", role_id: String(w.role._id) });
  await expect(adopt("jxplain")).rejects.toThrow(/paused: resume it first/);
  // Nothing moved on any refusal.
  expect(await seatOf(w.t, w.role._id)).toBe(String(w.seed.seat));
}, 60_000);

// A handoff is the agent getting out of a full context, so the seat never
// fails it: where a fresh restart would refuse, the role stays on the old seat
// and the continuation is told how to take it.
async function heldHandoff(w: any, why: RegExp) {
  const out = await w.t.action(anyApi.handoff.start, { api_token: "ashot-token", conversation_id: "jxseat1" });
  const child = out.session.conversation_id;
  expect(await seatOf(w.t, w.role._id)).toBe(String(w.seed.seat));
  expect((await read(w.t, child)).standing_role_id).toBeUndefined();
  expect(String((await read(w.t, w.seed.seat)).handed_off_to_conversation_id)).toBe(String(child));
  const told = await w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(child) && /cast role adopt @infra/.test(m.content)));
  expect(told).toHaveLength(1);
  expect(told[0].content).toMatch(why);
}

test("a paused role's seat still hands off: the role stays and the continuation is told", async () => {
  const w = await world();
  await w.t.mutation(anyApi.orgRoles.pause, { api_token: "ashot-token", role_id: String(w.role._id) });
  await heldHandoff(w, /paused/);
  expect((await read(w.t, w.role._id)).status).toBe("paused");
}, 60_000);

test("a seat with a message fenced to it still hands off: the role stays and the continuation is told", async () => {
  const w = await world();
  await w.t.run((ctx: any) => ctx.db.insert("pending_messages", {
    conversation_id: w.seed.seat, from_user_id: w.seed.ashot, content: "queued wake", status: "pending",
    created_at: Date.now(), retry_count: 0, delivery_protocol_version: 1,
  } as any));
  await heldHandoff(w, /an undelivered message that cannot move/);
}, 60_000);

test("a stale seat pointer on a session that is not the role's seat moves nothing, and its continuation is gated like any hand", async () => {
  const w = await world();
  await w.t.run((ctx: any) => ctx.db.patch(w.seed.spare, { standing_role_id: w.role._id }));
  const out = await w.t.action(anyApi.handoff.start, { api_token: "ashot-token", conversation_id: "jxspare" });
  const child = await read(w.t, out.session.conversation_id);
  expect(child.standing_role_id).toBeUndefined();
  expect(String(child.org_role_id)).toBe(String(w.role._id));
  expect(await seatOf(w.t, w.role._id)).toBe(String(w.seed.seat));
}, 60_000);

test("a handoff from a session that is no role's seat leaves the roles alone", async () => {
  const w = await world();
  const out = await w.t.action(anyApi.handoff.start, { api_token: "ashot-token", conversation_id: "jxplain" });
  const child = await read(w.t, out.session.conversation_id);
  expect(child.standing_role_id).toBeUndefined();
  expect(await seatOf(w.t, w.role._id)).toBe(String(w.seed.seat));
  expect((await read(w.t, w.seed.seat)).standing_role_id).toBeDefined();
}, 60_000);

// The side report on #447: `cast migrate start` skipped the role's session as
// "a workflow step stays with its run" while `cast migrate move` moved it. An
// older handoff filed the continuation as the old seat's hand (nested under
// it), and the old seat drives the role's runs, so heldReason read a child of
// a run's primary session as one of its steps. `migrate move` never asks
// heldReason. Adopting that continuation unnests it, and it moves.
test("a continuation an older handoff nested under the seat is held as a workflow step until the role adopts it", async () => {
  const w = await world();
  const stuck = await w.t.run(async (ctx: any) => {
    await ctx.db.insert("devices", { user_id: w.seed.ashot, device_id: "ashot-cloud", label: "ashot-cloud", platform: "linux", is_remote: true, last_seen: Date.now() });
    await ctx.db.insert("workflow_runs", { user_id: w.seed.ashot, status: "running", node_statuses: [{ node_id: "review", status: "running", session_id: "jxrevw1" }], primary_conversation_id: w.seed.seat, created_at: w.now, updated_at: w.now } as any);
    return ctx.db.insert("conversations", {
      user_id: w.seed.ashot, team_id: w.seed.team, agent_type: "claude_code", session_id: "sess-jxcont1", short_id: "jxcont1",
      started_at: w.now, updated_at: w.now, message_count: 3, is_private: false, status: "active", owner_device_id: "ashot-box",
      project_path: "/home/ashot/src/acme", parent_conversation_id: w.seed.seat, is_subagent: true, org_role_id: w.role._id,
      org_role_hold: "filed", role_started: true, unattended: true, handed_off_from_conversation_id: w.seed.seat,
    } as any);
  });
  const plan = () => w.t.mutation(anyApi.sessionMigrations.createBatch, { api_token: "ashot-token", conversation_ids: ["jxcont1"], to_device_id: "ashot-cloud", dry_run: true });
  const before = await plan();
  expect(before.rows).toHaveLength(0);
  expect(before.skipped.map((s: any) => s.reason)).toEqual(["a workflow step stays with its run"]);

  await w.t.mutation(anyApi.orgRoles.adopt, { api_token: "ashot-token", role_id: String(w.role._id), session: "jxcont1" });
  const seated = await read(w.t, stuck);
  expect(seated).toMatchObject({ standing_role_id: w.role._id });
  for (const k of ["parent_conversation_id", "is_subagent", "org_role_id", "org_role_hold", "role_started", "unattended"]) expect(seated[k]).toBeUndefined();
  const after = await plan();
  expect(after.skipped).toEqual([]);
  expect(after.rows.map((r: any) => String(r.conversation_id))).toEqual([String(stuck)]);
}, 60_000);

test("a scripted role wake reaches the seat without counting as the token owner's typing", async () => {
  const w = await world();
  const args = { api_token: "ashot-token", role_id: String(w.role._id), message: "Check the new events" };
  const seat = await read(w.t, w.seed.seat);
  for (const automated of [true, false]) {
    const wake = await w.t.mutation(anyApi.orgRoles.wake, { ...args, ...(automated ? { automated } : {}) });
    const row = await read(w.t, wake.pending_message_id);
    expect(row.conversation_id).toBe(w.seed.seat);
    expect(row.content).toContain(args.message);
    expect(row.human === true).toBe(!automated);
    const turn = { role: "user", content: row.content, queued: queuedBy(row) };
    expect(Boolean(classifyUserSend(seat, turn))).toBe(!automated);
    if (automated) expect(classifyUserSend(seat, { ...turn, queued: undefined })).toBeNull();
  }
}, 60_000);
