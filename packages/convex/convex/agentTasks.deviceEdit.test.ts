// Moving a trigger to another machine (cast trigger update --device).
//
// A trigger runs only on the device it is bound to (created_device_id,
// TaskScheduler.canServeTask). When the work moves to another machine, the
// trigger had to be cancelled and armed again there, which loses its id, its
// run history and its edit history. The device is editable instead:
//
//   owner      moves a scheduled or paused trigger to another machine of
//              theirs, and the edit is in the history with the old device
//   unknown    a device that is not the owner's is refused, nothing changes
//   teammate   someone who may manage the trigger cannot choose the machine
//              it runs on
//   running    a firing in flight holds its machine: refused like any other
//              non-prompt edit
//   role       a role's trigger stays with the role's session
// Run: bun test convex/agentTasks.deviceEdit.test.ts
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

async function world(taskFields: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owner" });
    const mate = await ctx.db.insert("users", { name: "Mate" });
    for (const [u, tok] of [[owner, "owner-token"], [mate, "mate-token"]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(tok), name: "t", created_at: 1, last_used_at: 1 });
    }
    const team = await ctx.db.insert("teams", { name: "Crew", features: { org: true }, invite_code: "crew-device", created_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: owner, role: "admin", joined_at: now });
    await ctx.db.insert("team_memberships", { team_id: team, user_id: mate, role: "member", joined_at: now });
    const deviceOf = (user: any, device_id: string, label: string) =>
      ctx.db.insert("devices", { user_id: user, device_id, label, platform: "linux", last_seen: now, created_at: now } as any);
    await deviceOf(owner, "dev-laptop", "macOS - laptop");
    await deviceOf(owner, "dev-server", "Linux - server");
    await deviceOf(mate, "dev-mate", "Linux - mate");
    const home = await ctx.db.insert("conversations", {
      user_id: owner, team_id: team, agent_type: "claude_code", session_id: "s-owner", started_at: now, updated_at: now,
      message_count: 1, is_private: false, status: "active",
    } as any);
    const task = await ctx.db.insert("agent_tasks", {
      user_id: owner, short_id: "tr-1", title: "Nightly check", prompt: "Check", originating_conversation_id: home,
      schedule_type: "recurring", interval_ms: 86_400_000, mode: "apply", status: "scheduled", run_at: now + 60_000,
      retry_count: 0, max_retries: 3, run_count: 0, created_at: 1, created_device_id: "dev-laptop", ...taskFields,
    } as any);
    return { owner, mate, team, home, task };
  });
  return { t, ...ids };
}

const read = (w: any) => w.t.run((ctx: any) => ctx.db.get(w.task));
const update = (w: any, token: string, fields: Record<string, unknown>) =>
  w.t.mutation(anyApi.agentTasks.updateTask, { api_token: token, task_id: w.task, ...fields });

test("the owner moves a scheduled trigger to another machine of theirs, and the history keeps the old one", async () => {
  const w = await world();
  expect(await update(w, "owner-token", { created_device_id: "dev-server" })).toEqual({ ok: true, changed: ["created_device_id"] });
  expect((await read(w)).created_device_id).toBe("dev-server");
  const history = await w.t.query(anyApi.agentTasks.listRevisions, { api_token: "owner-token", task_id: w.task });
  expect(history.revisions).toHaveLength(1);
  expect(history.revisions[0].changed_fields).toEqual(["created_device_id"]);
  expect(history.revisions[0].before.created_device_id).toBe("dev-laptop");
  expect(history.current.created_device_id).toBe("dev-server");
  // The machine it is already on is no edit.
  expect(await update(w, "owner-token", { created_device_id: "dev-server" })).toEqual({ ok: true, changed: [] });
}, 60_000);

test("a paused trigger moves too", async () => {
  const w = await world({ status: "paused" });
  expect(await update(w, "owner-token", { created_device_id: "dev-server" })).toEqual({ ok: true, changed: ["created_device_id"] });
  expect(await read(w)).toMatchObject({ created_device_id: "dev-server", status: "paused" });
}, 60_000);

test("a device that is not the owner's is refused and nothing changes", async () => {
  const w = await world();
  await expect(update(w, "owner-token", { created_device_id: "dev-mate" })).rejects.toThrow(/not one of the trigger owner's machines/);
  await expect(update(w, "owner-token", { created_device_id: "dev-nowhere" })).rejects.toThrow(/not one of the trigger owner's machines/);
  expect((await read(w)).created_device_id).toBe("dev-laptop");
}, 60_000);

test("a teammate who may manage the trigger cannot choose the machine it runs on", async () => {
  const w = await world();
  await expect(update(w, "mate-token", { created_device_id: "dev-server" })).rejects.toThrow(/Only the trigger's owner can change its machine/);
  expect((await read(w)).created_device_id).toBe("dev-laptop");
}, 60_000);

test("a running trigger keeps its machine until the run ends", async () => {
  const w = await world({ status: "running" });
  expect(await update(w, "owner-token", { created_device_id: "dev-server" })).toEqual({ ok: false, changed: [], status: "running" });
  expect((await read(w)).created_device_id).toBe("dev-laptop");
}, 60_000);

test("a role's trigger stays with the role's session", async () => {
  const w = await world();
  const role = await w.t.run(async (ctx: any) => {
    const id = await ctx.db.insert("org_roles", { team_id: w.team, name: "Keeper", created_at: 1 } as any);
    await ctx.db.patch(w.task, { role_id: id });
    return id;
  });
  expect(role).toBeTruthy();
  await expect(update(w, "owner-token", { created_device_id: "dev-server" })).rejects.toThrow(/belongs to a role/);
  expect((await read(w)).created_device_id).toBe("dev-laptop");
}, 60_000);
