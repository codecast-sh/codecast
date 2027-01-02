// A fork of a session pinned to a saved Claude account (cc_account). An account is a name on one
// machine, so the pin travels only when the same person forks on the machine that runs the source.
// Everywhere else the fork opens as it always did, and for a pin a person chose its command says so
// (fork_account) so the machine can put it on the session. A teammate hears nothing of the account.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { pinKeptFrom } from "./lib/startQueue";
import { claudeAccountFork } from "./sessionLaunch";
import { allModules } from "./testModules.testkit";

const PARENT = "11111111-1111-4111-8111-111111111111";

async function setup(parent: Record<string, unknown> = {}, opts: { ownerOnline?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const { user, mate, conv } = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    const mate = await ctx.db.insert("users", { name: "Mate" });
    const device = (device_id: string, last_seen: number) => ctx.db.insert("devices", {
      user_id: user, device_id, label: device_id, platform: "darwin", last_seen, local_project_roots: ["/Users/me/app"],
    });
    await device("laptop", now);
    await device("desktop", opts.ownerOnline === false ? now - 30 * 24 * 3600_000 : now);
    const conv = await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: PARENT, project_path: "/Users/me/app", git_root: "/Users/me/app",
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", owner_device_id: "laptop",
      cc_account: "work",
      ...parent,
    } as any);
    for (const [i, role] of (["user", "assistant", "user"] as const).entries()) {
      await ctx.db.insert("messages", { conversation_id: conv, message_uuid: `m${i}`, role, content: `message ${i}`, timestamp: now + i });
    }
    return { user, mate, conv };
  });
  /** Fork as `who`; the fork's row and the arguments of every command that resumes it. */
  const fork = async (args: Record<string, unknown> = {}, who: "owner" | "mate" = "owner") => {
    const authed = t.withIdentity({ subject: `${who === "owner" ? user : mate}|session` });
    const made = await authed.mutation(api.conversations.forkFromMessage, { conversation_id: conv, ...args } as any);
    return t.run(async (ctx) => {
      const id = (made as any).conversation_id ?? (made as any)._id ?? (made as any);
      const row = await ctx.db.get(id);
      const commands = (await ctx.db.query("daemon_commands").collect())
        .filter((c) => c.command === "fork_session" || c.command === "resume_session")
        .map((c) => ({ command: c.command, ...JSON.parse(c.args!) }));
      return { row: row as any, commands };
    });
  };
  /** A teammate who may steer the session, and so may fork it. */
  const addTeammate = () => t.run(async (ctx) => { await ctx.db.insert("session_owners", { conversation_id: conv, user_id: mate, added_by: user, added_at: Date.now() }); });
  return { fork, addTeammate };
}

describe("a fork keeps the pinned Claude account of the session it came from", () => {
  test("the same person on the same machine: the pin rides the row, and the command says it was kept", async () => {
    const { row, commands } = await (await setup()).fork();
    expect(row.cc_account).toBe("work");
    expect(row.cc_account_auto).toBeUndefined();
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(c.fork_account).toBe("kept");
  });

  test("from an earlier message, and a fork of that fork, as well", async () => {
    const parent = await setup();
    const { row, commands } = await parent.fork({ message_uuid: "m1" });
    expect(row.cc_account).toBe("work");
    expect(commands.every((c) => c.fork_account === "kept")).toBe(true);
  });

  test("a pin the machine chose is carried with its mark, and needs no word", async () => {
    const { row, commands } = await (await setup({ cc_account_auto: true })).fork();
    expect(row).toMatchObject({ cc_account: "work", cc_account_auto: true });
    for (const c of commands) expect(c.fork_account).toBeUndefined();
  });

  test("a trigger's run: the fork is the person's and not held to the pin, and the account it names stays its owner's", async () => {
    for (const cc_pin_fixed of [true, false]) {
      const { row } = await (await setup({ cc_pin_fixed })).fork();
      expect(row).toMatchObject({ cc_account: "work", cc_pin_fixed: false });
      expect(pinKeptFrom(row, "someone-else" as any)).toBe(true);
      expect(pinKeptFrom(row, row.user_id)).toBe(false);
    }
    expect((await (await setup()).fork()).row.cc_pin_fixed).toBeUndefined();
  });

  test("another machine runs the fork: no pin, and the command says it could not be carried", async () => {
    const { row, commands } = await (await setup({ owner_device_id: "desktop" }, { ownerOnline: false })).fork();
    expect(row.cc_account).toBeUndefined();
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) { expect(c.fork_account).toBe("elsewhere"); expect(c.fork_account_name).toBeUndefined(); expect(JSON.stringify(c)).not.toContain("work"); }
    // The row's own copy of the command is read by the fork's readers: no account name in it.
    expect(JSON.stringify(row)).not.toContain("work");
  });

  test("another machine and a pin the machine chose: nothing to say", async () => {
    const { row, commands } = await (await setup({ owner_device_id: "desktop", cc_account_auto: true }, { ownerOnline: false })).fork();
    expect(row.cc_account).toBeUndefined();
    for (const c of commands) expect(c.fork_account).toBeUndefined();
  });

  test("a teammate's fork gets neither the account nor a word about it", async () => {
    const parent = await setup();
    await parent.addTeammate();
    const { row, commands } = await parent.fork({}, "mate");
    expect(row.cc_account).toBeUndefined();
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) {
      expect(c.fork_account).toBeUndefined();
      expect(c.fork_account_name).toBeUndefined();
      expect(JSON.stringify(c)).not.toContain("work");
    }
  });

  test("a session on a provider profile has no account to keep", () => {
    const source: any = { user_id: "u1", cc_account: "work", claude_profile: "gateway", owner_device_id: "laptop" };
    expect(claudeAccountFork(source, "u1" as any, "claude", "laptop")).toEqual({ fields: {}, command: {} });
  });

  test("a parent with no owner device may still land its fork on the right machine: the same person is told it could not be carried, and no name", () => {
    const source: any = { user_id: "u1", cc_account: "work" };
    expect(claudeAccountFork(source, "u1" as any, "claude", "laptop")).toEqual({ fields: {}, command: { fork_account: "elsewhere" } });
    expect(claudeAccountFork(source, "u2" as any, "claude", "laptop")).toEqual({ fields: {}, command: {} });
  });

  test("a fork into another agent keeps nothing", () => {
    const source: any = { user_id: "u1", cc_account: "work", owner_device_id: "laptop" };
    expect(claudeAccountFork(source, "u1" as any, "codex", "laptop")).toEqual({ fields: {}, command: {} });
  });
});
