// A cloud worker whose machine refuses its start (ct-117011), through the calls the CLI and the daemon make: the spawn,
// the daemon's report on its start_session, the session read `cast sessions` prints, and the parent's wake.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

const TOKEN = "refused-start-token";
const HOST = "cloud-host-1";
const TREE = "/home/ubuntu/src/app/.codecast/worktrees/cloud-eecdc7";
const WHY = "could not make worktree cloud-eecdc7: fatal: 'codecast/cloud-eecdc7' is already used by worktree";

test.each(["codex", "claude_code"])("a refused %s start reads as needing input, and wakes its parent with the reason", async (agent_type) => {
  const t = convexTest(schema, allModules);
  const parent = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: HOST, label: "host", platform: "linux", last_seen: now, local_project_roots: ["/home/ubuntu/src/app"] } as any);
    return await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "parent-uuid", short_id: "parent0", project_path: "/repo", started_at: now, updated_at: now, message_count: 3, status: "active" } as any);
  });
  const worker = await t.mutation((api as any).spawn.createSessionFromCli, {
    api_token: TOKEN, agent_type, prompt: "do the work", device: HOST, isolated: true,
    project_path: TREE, git_root: TREE, worktree_name: "cloud-eecdc7", worktree_path: TREE, worktree_branch: "codecast/cloud-eecdc7",
    parent_session: "parent-uuid", subagent_caps: {}, spawn_device_id: "laptop",
  });
  const state = async () => (await t.query((api as any).conversations.inboxForCLI, { api_token: TOKEN, session_ids: [worker.conversation_id], show_all: true })).sessions[0]?.work_state;
  expect(await state()).toBe("working");

  const [start] = await t.run((ctx) => ctx.db.query("daemon_commands").filter((q) => q.eq(q.field("command"), "start_session")).collect());
  await t.mutation(api.users.reportCommandResult, { api_token: TOKEN, command_id: start._id, error: WHY });
  expect(await state()).toBe("needs_input");

  expect(await t.mutation(internal.workerSettle.tellParent, { conversation_id: worker.conversation_id })).toEqual({ told: 1 });
  await t.run(async (ctx) => {
    const wakes = (await ctx.db.query("pending_messages").collect()).filter((m) => m.conversation_id === parent);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].content).toContain("could not start");
    expect(wakes[0].content).toContain("could not make worktree cloud-eecdc7");
    // Its machine runs the start again while the brief is queued, so it keeps its slot.
    expect(await ctx.db.query("subagent_slots").collect()).toHaveLength(1);
  });
});

test("a refused start keeps its slot while its brief is queued, so a queued sibling never runs beside it", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: HOST, label: "host", platform: "linux", last_seen: now, local_project_roots: ["/repo"] } as any);
    await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "parent-uuid", short_id: "parent0", project_path: "/repo", started_at: now, updated_at: now, message_count: 3, status: "active" } as any);
  });
  const spawn = (prompt: string) => t.mutation((api as any).spawn.createSessionFromCli, {
    api_token: TOKEN, agent_type: "claude_code", prompt, device: HOST, project_path: "/repo", git_root: "/repo",
    parent_session: "parent-uuid", subagent_caps: { per_session: 1 }, spawn_device_id: HOST,
  });
  const a = await spawn("first");
  const b = await spawn("second");
  const holders = () => t.run(async (ctx) => (await ctx.db.query("subagent_slots").collect()).map((s) => s.conversation_id));
  expect(await holders()).toEqual([a.conversation_id]);

  const [start] = await t.run((ctx) => ctx.db.query("daemon_commands").filter((q) => q.eq(q.field("command"), "start_session")).collect());
  await t.mutation(api.users.reportCommandResult, { api_token: TOKEN, command_id: start._id, error: "Not started: no saved login for work" });
  expect(await t.mutation(internal.workerSettle.tellParent, { conversation_id: a.conversation_id })).toEqual({ told: 1 });
  expect(await holders()).toEqual([a.conversation_id]);

  // Past the window a started worker has to register in: its machine may still run the start.
  const user_id = await t.run(async (ctx) => {
    const slot = (await ctx.db.query("subagent_slots").first())!;
    await ctx.db.patch(slot._id, { at: slot.at - 60 * 60_000 });
    return slot.user_id;
  });
  await t.mutation(internal.subagentFleet.drainAfterLimitChange, { user_id });
  expect(await holders()).toEqual([a.conversation_id]);

  // With its brief gone nothing starts it any more, and the sibling gets the slot.
  await t.run((ctx) => ctx.db.patch(a.conversation_id, { has_pending_messages: false }));
  await t.mutation(internal.subagentFleet.drainAfterLimitChange, { user_id });
  expect(await holders()).toEqual([b.conversation_id]);
});
