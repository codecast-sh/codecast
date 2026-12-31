// `cast spawn --account <x>` used to succeed when the target machine could not
// launch on <x>: the daemon logged a warning and ran on its own login.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { enqueueStartSession } from "./lib/startQueue";

setDefaultTimeout(120_000);

const TOKEN = "account-spawn-token";
const BOX = "box-1";

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const cc_accounts = {
      active_email: "main@example.com",
      profiles: [
        { name: "main", email: "main@example.com" },
        { name: "work", email: "work@example.com", token: { stored_at: now, expires_at: now + 3_600_000 } },
        { name: "bare", email: "bare@example.com" },
      ],
    };
    await ctx.db.insert("devices", { user_id: user, device_id: BOX, label: "buildbox", platform: "linux", last_seen: now, local_project_roots: ["/repo"], cc_accounts, run_pins: true } as any);
  });
  const spawn = (cc_account: string) => t.mutation((api as any).spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: "/repo", git_root: "/repo", device: BOX, prompt: "go", cc_account });
  const written = () => t.run(async (ctx) => (await ctx.db.query("conversations").collect()).length + (await ctx.db.query("daemon_commands").collect()).length);
  const startArgs = () => t.run(async (ctx) => JSON.parse((await ctx.db.query("daemon_commands").collect()).find((c: any) => c.command === "start_session")!.args!));
  // The shared pool: the store runs "pool-mike-2", and the laptop knows that account as "mike".
  const onPool = (launch_profile: string) => t.run(async (ctx) => {
    const device = (await ctx.db.query("devices").collect())[0]!;
    await ctx.db.patch(device._id, { cc_accounts: { fleet_store: true, launch_profile, active_email: "mike@example.com", profiles: [
      { name: "pool-mike-2", email: "mike@example.com", pool_share_id: "share_1" },
      { name: "pool-ashley", email: "ashley@example.com", pool_share_id: "share_2" },
      { name: "work", email: "work@example.com", token: { stored_at: Date.now(), expires_at: Date.now() + 3_600_000 } },
    ] } } as any);
    return { user: device.user_id };
  });
  return { t, spawn, written, startArgs, onPool };
}

describe("cast spawn --account on a machine of the shared pool", () => {
  // It used to be accepted, refused by the daemon and held for good: the inbox read "Queue stuck" and no press ended it.
  test.each(["mike", "pool-ashley", "pool-gone"])("refuses %s, which it does not run on, and starts nothing", async (account) => {
    const { spawn, written, onPool } = await setup();
    await onPool("pool-mike-2");
    await expect(spawn(account)).rejects.toThrow("Leave out --account");
    expect(await written()).toBe(0);
  });

  test.each(["pool-mike-2", "work"])("starts on %s", async (account) => {
    const { spawn, startArgs, onPool } = await setup();
    await onPool("pool-mike-2");
    await spawn(account);
    expect(await startArgs()).toMatchObject({ cc_account: account, cc_account_required: true });
  });

  test("a start that goes out after the pool moved on runs on the store, and its row names no account", async () => {
    const { t, onPool, startArgs } = await setup();
    const { user } = await onPool("pool-ashley");
    const id = await t.run(async (ctx) => {
      const conversationId = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "s1", status: "active", started_at: 1, updated_at: 1, message_count: 0, is_private: true, cc_account: "pool-mike-2", project_path: "/repo", owner_device_id: BOX } as any);
      await enqueueStartSession(ctx, user, { conversationId, agentType: "claude", projectPath: "/repo", targetDeviceId: BOX, ccAccount: "pool-mike-2", ccAccountRequired: true, fromStartQueue: true } as any);
      return conversationId;
    });
    const args = await startArgs();
    expect(args.cc_account).toBeUndefined();
    expect(args.cc_account_required).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(id)))!.cc_account).toBeUndefined();
  });

  test("a run whose trigger pins its account keeps it after the pool moved on, and waits for it", async () => {
    const { t, onPool, startArgs } = await setup();
    const { user } = await onPool("pool-ashley");
    const id = await t.run(async (ctx) => {
      const conversationId = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "s1", status: "active", started_at: 1, updated_at: 1, message_count: 0, is_private: true, cc_account: "pool-mike-2", cc_pin_fixed: true, project_path: "/repo", owner_device_id: BOX } as any);
      await enqueueStartSession(ctx, user, { conversationId, agentType: "claude", projectPath: "/repo", targetDeviceId: BOX, ccAccount: "pool-mike-2", fromStartQueue: true } as any);
      return conversationId;
    });
    expect(await startArgs()).toMatchObject({ cc_account: "pool-mike-2", cc_account_required: true, cc_pin_fixed: true });
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ cc_account: "pool-mike-2", cc_pin_fixed: true });
  });

  test("a start the machine moved off its account takes that name off the session, and no other", async () => {
    const { t, spawn, onPool } = await setup();
    await onPool("pool-mike-2");
    await spawn("pool-mike-2");
    const command = (await t.run((ctx) => ctx.db.query("daemon_commands").collect())).find((c) => c.command === "start_session")!;
    const account = () => t.run(async (ctx) => (await ctx.db.query("conversations").first())!.cc_account ?? null);
    const report = (left: object) => t.mutation(api.users.reportCommandResult, { api_token: TOKEN, command_id: command._id, result: JSON.stringify({ tmux_session: "s", ...left }) });
    await report({});
    await report({ cc_account_left: "pool-ashley" });
    expect(await account()).toBe("pool-mike-2");
    await report({ cc_account_left: "pool-mike-2" });
    expect(await account()).toBeNull();
  });
});

describe("cast spawn --account", () => {
  test.each([
    ["nope", 'no saved account named "nope"'],
    ["work@example.com", 'saved there as "work"'],
    ["bare", "no launch credential"],
  ])("refuses %s and starts nothing", async (account, why) => {
    const { spawn, written } = await setup();
    await expect(spawn(account)).rejects.toThrow(why);
    expect(await written()).toBe(0);
  });

  test.each(["main", "work"])("starts on %s", async (account) => {
    const { spawn, written, startArgs } = await setup();
    await spawn(account);
    expect(await written()).toBeGreaterThan(0);
    // The daemon checks again: the inventory read here can be out of date.
    expect(await startArgs()).toMatchObject({ cc_account: account, cc_account_required: true });
  });
});

// Cmd+K handed a session to Antigravity on a Mac without it: the new session never came up and the old one read as handed off.
describe("a start on a machine that lacks the agent", () => {
  const lacking = async (agent_clis: string[] | undefined) => {
    const { t, written } = await setup();
    const ids = await t.run(async (ctx) => {
      const device = (await ctx.db.query("devices").first())!;
      await ctx.db.patch(device._id, { agent_clis } as any);
      const source = await ctx.db.insert("conversations", { user_id: device.user_id, agent_type: "claude_code", session_id: "src", short_id: "jxsrc01", status: "active", started_at: 1, updated_at: 1, message_count: 3, is_private: true, project_path: "/repo", git_root: "/repo", owner_device_id: BOX } as any);
      const task = await ctx.db.insert("tasks", { user_id: device.user_id, workspace: `user:${device.user_id}`, short_id: "ct-1", title: "Ledger", status: "open", project_path: "/repo", created_at: 1, updated_at: 1 } as any);
      return { source, task };
    });
    const before = await written();
    return { t, before, written, ...ids };
  };

  test("a hand off is refused by name, and its source is left as it was", async () => {
    const { t, before, written, source } = await lacking(["claude", "codex"]);
    const handOff = (agent_type: string) => t.mutation((api as any).spawn.createSessionFromCli, { api_token: TOKEN, agent_type, project_path: "/repo", git_root: "/repo", prompt: "go on", handoff_from_session: String(source) });
    await expect(handOff("antigravity")).rejects.toThrow("Antigravity isn't installed on buildbox");
    expect(await written()).toBe(before);
    const row: any = await t.run((ctx) => ctx.db.get(source));
    expect(row.handed_off_to_conversation_id ?? null).toBeNull();
    expect(row.thread_state_status ?? null).toBeNull();
    await handOff("codex");
    expect(await written()).toBeGreaterThan(before);
  });

  test("a machine that reports no list rules nothing out", async () => {
    const { t, before, written, source } = await lacking(undefined);
    await t.mutation((api as any).spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "antigravity", project_path: "/repo", git_root: "/repo", prompt: "go on", handoff_from_session: String(source) });
    expect(await written()).toBeGreaterThan(before);
  });

  test("a task start on it is refused, and the task keeps no session", async () => {
    const { t, before, written, task } = await lacking(["claude"]);
    await expect(t.mutation((api as any).tasks.spawnForTask, { api_token: TOKEN, short_id: "ct-1", agent_type: "antigravity", device: BOX })).rejects.toThrow("Antigravity isn't installed on buildbox");
    expect(await written()).toBe(before);
    expect(((await t.run((ctx) => ctx.db.get(task))) as any).conversation_ids ?? []).toEqual([]);
  });
});
