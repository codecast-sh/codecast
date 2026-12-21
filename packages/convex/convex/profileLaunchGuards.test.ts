// Guards that keep a Codex or an OpenCode profile session on the machine that holds its profile. Each test
// fails when its one guard is deleted: the restart refusal of each agent, the owner routing of a restart,
// and the profile fields reconfigureSession alone may write.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { claudeProfileRestartRefusal } from "./sessionLaunch";
import { enqueueStartSession } from "./lib/startQueue";
import { withoutCommandWrites } from "./lib/reconfigureWrites";

const PATH = "/Users/me/app";

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "U" });
    const base = { user_id: user, platform: "darwin", local_project_roots: [PATH] };
    // The owner has been silent for a day but reports the profile. The other machine is online, holds the checkout and reports none.
    const reported = { hash: "a", collected_at: 1, can_launch: true, live_profile: true, profiles: [{ id: "work", models: [] }] };
    await ctx.db.insert("devices", { ...base, device_id: "owner", label: "owner", last_seen: 1, codex_profiles: reported, opencode_profiles: reported } as any);
    await ctx.db.insert("devices", { ...base, device_id: "other", label: "other", last_seen: Date.now() });
    return user;
  });
  const row = (fields: Record<string, unknown>) => t.run((ctx) => ctx.db.insert("conversations", {
    user_id: user, session_id: crypto.randomUUID(), started_at: 1, updated_at: 1, message_count: 0, is_private: false,
    status: "active", project_path: PATH, git_root: PATH, owner_device_id: "owner", ...fields,
  } as any));
  const commands = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c) => c.command === "start_session").map((c) => c.target_device_id));
  return { t, user, row, commands };
}

const AGENTS = [
  { agent: "codex", label: "Codex", profile: "codex_profile" },
  { agent: "opencode", label: "OpenCode", profile: "opencode_profile" },
] as const;

describe.each(AGENTS)("a $label profile session", ({ agent, label, profile }) => {
  test("a relaunch on its own machine is refused when that machine lacks the profile", async () => {
    const { t, row } = await setup();
    const id = await row({ agent_type: agent, [profile]: "gone" });
    const refusal = await t.run(async (ctx) => claudeProfileRestartRefusal(ctx, (await ctx.db.get(id))!));
    expect(refusal).toBe(`This machine has no ${label} profile "gone"`);
  });

  test("a restart goes to the machine that owns it, not to the online checkout", async () => {
    const { t, user, row, commands } = await setup();
    const id = await row({ agent_type: agent, [profile]: "work" });
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id as any, agentType: agent }));
    expect(await commands()).toEqual(["owner"]);
  });

  test("a session without the profile follows the online checkout, so the routing test above tests the guard", async () => {
    const { t, user, row, commands } = await setup();
    const id = await row({ agent_type: agent });
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id as any, agentType: agent }));
    expect(await commands()).toEqual(["other"]);
  });

  test("the profile and its model are written by reconfigureSession alone, never by the command's own patch", () => {
    for (const field of [profile, `${profile}_model`]) {
      const patches = { conversations: { c1: { [field]: "x" } } };
      expect(withoutCommandWrites("convCommand", ["c1", "reconfigureSession"], patches)).toEqual({ conversations: {} });
    }
  });
});

describe("the restart refusal runs every applicable check", () => {
  test("a Codex profile that does not apply does not skip the Claude profile's refusal", async () => {
    const { t, row } = await setup();
    const id = await row({ agent_type: "claude_code", codex_profile: "work", claude_profile: "team" });
    const refusal = await t.run(async (ctx) => claudeProfileRestartRefusal(ctx, (await ctx.db.get(id))!));
    expect(refusal).not.toBeNull();
  });

  test("an OpenCode profile that does not apply does not skip the Claude profile's refusal", async () => {
    const { t, row } = await setup();
    const id = await row({ agent_type: "claude_code", opencode_profile: "go", claude_profile: "team" });
    const refusal = await t.run(async (ctx) => claudeProfileRestartRefusal(ctx, (await ctx.db.get(id))!));
    expect(refusal).not.toBeNull();
  });
});
