// What a fork tells the machine about the session it came from. The daemon
// opens a Claude fork on the backend its parent runs in (terminal or Agent
// SDK, cli/src/claudeSdk/forkHost.ts), so every plain Claude fork names its
// parent: the latest message as parent_session_id (the copy hint older daemons
// know), an earlier one as fork_of_session_id (a name they never read).

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const PARENT = "11111111-1111-4111-8111-111111111111";

async function setup(agent_type: "claude_code" | "codex" = "claude_code") {
  const t = convexTest(schema, allModules);
  const { user, conv } = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("devices", {
      user_id: user, device_id: "laptop", label: "laptop", platform: "darwin", last_seen: now, local_project_roots: ["/Users/me/app"],
    });
    const conv = await ctx.db.insert("conversations", {
      user_id: user, agent_type, session_id: PARENT, project_path: "/Users/me/app", git_root: "/Users/me/app",
      started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", owner_device_id: "laptop",
    });
    for (const [i, role] of (["user", "assistant", "user"] as const).entries()) {
      await ctx.db.insert("messages", { conversation_id: conv, message_uuid: `m${i}`, role, content: `message ${i}`, timestamp: now + i });
    }
    return { user, conv };
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  /** Fork, and return the arguments of every command that resumes the fork. */
  const fork = async (args: Record<string, unknown> = {}) => {
    await authed.mutation(api.conversations.forkFromMessage, { conversation_id: conv, ...args } as any);
    return t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
      .filter((c) => c.command === "fork_session" || c.command === "resume_session")
      .map((c) => ({ command: c.command, ...JSON.parse(c.args!) })));
  };
  return { fork };
}

describe("a Claude fork names the session it came from", () => {
  test("from the latest message, on the copy command and on the deferred resume", async () => {
    const commands = await (await setup()).fork();
    expect(commands.map((c) => c.command).sort()).toEqual(["fork_session", "resume_session"]);
    for (const c of commands) expect(c).toMatchObject({ fork: true, fork_fast_path: true, parent_session_id: PARENT });
  });

  test("from an earlier message, without asking the machine to copy the whole transcript", async () => {
    const commands = await (await setup()).fork({ message_uuid: "m1" });
    expect(commands.map((c) => c.command)).toEqual(["resume_session"]);
    expect(commands[0]).toMatchObject({ fork: true, fork_of_session_id: PARENT });
    // Nothing an older daemon acts on: it sees the command it always saw.
    expect(commands[0].parent_session_id).toBeUndefined();
    expect(commands[0].fork_fast_path).toBeUndefined();
  });

  test("not when another agent's session becomes a Claude session", async () => {
    const commands = await (await setup("codex")).fork({ target_agent_type: "claude_code" });
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect([c.parent_session_id, c.fork_of_session_id]).toEqual([undefined, undefined]);
  });
});
