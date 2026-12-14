// Starting a session under a machine-local Claude provider profile: the request
// is validated against what the target machine reported, the row keeps the
// profile and model ids, and every start of that row carries them.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { claudeProfileCarry } from "./sessionLaunch";

const TOKEN = "claude-profile-start-token";
const PATH = "/Users/me/app";
const PROFILES = [{ id: "claude-go", models: [{ id: "glm-5.4", aliases: [] }, { id: "kimi-k3.1-pro", aliases: ["opus" as const] }] }];

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U", default_models: { claude: "opus" } });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    for (const [device_id, claude_profiles] of [
      ["laptop", { hash: "a", collected_at: 1, can_launch: true, profiles: PROFILES }],
      ["desktop", undefined],
      // A daemon that reports profiles but cannot launch them.
      ["old", { hash: "b", collected_at: 1, profiles: PROFILES }],
    ] as const) {
      await ctx.db.insert("devices", {
        user_id: user, device_id, label: device_id, platform: "darwin", last_seen: now,
        local_project_roots: [PATH], ...(claude_profiles ? { claude_profiles: claude_profiles as any } : {}),
      });
    }
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  let n = 0;
  const create = (opts: Record<string, unknown> = {}) => authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: `stub-${++n}`, agent_type: "claude_code", project_path: PATH, git_root: PATH, target_device_id: "laptop", ...opts }],
  });
  const starts = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c) => c.command === "start_session")
    .map((c) => ({ device: c.target_device_id, args: JSON.parse(c.args!) })));
  const rows = () => t.run((ctx) => ctx.db.query("conversations").collect());
  return { t, user, authed, create, starts, rows };
}

describe("a start under a Claude provider profile", () => {
  test("stores the profile and model ids and sends both to the machine that reported them", async () => {
    const { t, create, starts, rows } = await setup();
    const id = await create({ claude_profile: "claude-go", model: "glm-5.4" });
    const [row] = await rows();
    expect(row).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4", owner_device_id: "laptop" });
    // No Claude account applies to a provider profile.
    expect(row.cc_account).toBeUndefined();
    const [start] = await starts();
    expect(start.device).toBe("laptop");
    expect(start.args).toMatchObject({ claude_profile: "claude-go", model: "glm-5.4" });
    expect(start.args.cc_account).toBeUndefined();
    const info = await t.query(api.conversations.getProjectInfo, { conversation_id: id as any, api_token: TOKEN });
    expect(info).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
  });

  test("with no model chosen, the user's default model stays out of it", async () => {
    const { create, starts, rows } = await setup();
    await create({ claude_profile: "claude-go" });
    const [start] = await starts();
    expect(start.args.claude_profile).toBe("claude-go");
    expect(start.args.model).toBeUndefined();
    expect((await rows())[0].model).toBeUndefined();
  });

  test("without a target, the routed machine is the one checked and pinned", async () => {
    const { t, create, starts } = await setup();
    await t.run(async (ctx) => {
      for (const d of await ctx.db.query("devices").collect()) {
        if (d.device_id !== "laptop") await ctx.db.patch(d._id, { local_project_roots: [] });
      }
    });
    await create({ claude_profile: "claude-go", target_device_id: undefined });
    expect((await starts())[0].device).toBe("laptop");
  });

  test.each([
    ["an unknown profile", { claude_profile: "claude-nope" }, /no Claude provider profile "claude-nope"/],
    ["a profile of another machine", { claude_profile: "claude-go", target_device_id: "desktop" }, /no Claude provider profile "claude-go"/],
    ["a value that is not an id", { claude_profile: "../etc" }, /^.*Unknown Claude provider profile/],
    ["a model the profile does not list", { claude_profile: "claude-go", model: "opus" }, /has no model "opus"/],
    ["another agent", { claude_profile: "claude-go", agent_type: "codex" }, /only applies to Claude Code/],
    ["a daemon that cannot launch profiles", { claude_profile: "claude-go", target_device_id: "old" }, /Update codecast/],
  ])("refuses %s before anything exists", async (_name, opts, message) => {
    const { create, starts, rows } = await setup();
    await expect(create(opts)).rejects.toThrow(message);
    expect(await rows()).toEqual([]);
    expect(await starts()).toEqual([]);
  });

  test("a request without a profile is the request it was", async () => {
    const { create, starts, rows } = await setup();
    await create();
    const [row] = await rows();
    expect(row.claude_profile).toBeUndefined();
    expect(row.claude_profile_model).toBeUndefined();
    expect(row.model).toBe("claude-opus");
    const [start] = await starts();
    expect(Object.keys(start.args).sort()).toEqual(["agent_type", "conversation_id", "model", "project_path"]);
  });

  test("a restart of the blank session keeps the profile and its model", async () => {
    const { authed, create, starts } = await setup();
    const id = await create({ claude_profile: "claude-go", model: "glm-5.4" });
    await authed.mutation(api.conversations.reconfigureSession, { conversation_id: id as any, effort: "high" });
    const again = (await starts()).at(-1)!;
    expect(again.device).toBe("laptop");
    expect(again.args).toMatchObject({ claude_profile: "claude-go", model: "glm-5.4", effort: "high" });
    await expect(authed.mutation(api.conversations.reconfigureSession, { conversation_id: id as any, model: "sonnet" }))
      .rejects.toThrow(/Can't change the model/);
    await authed.mutation(api.conversations.reconfigureSession, { conversation_id: id as any, model: "default" });
    expect((await starts()).at(-1)!.args.model).toBeUndefined();
  });

  test("a restart after the profile left the machine says so and starts nothing", async () => {
    const { t, authed, create, starts, rows } = await setup();
    const id = await create({ claude_profile: "claude-go" });
    await t.run(async (ctx) => {
      const laptop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "laptop")!;
      await ctx.db.patch(laptop._id, { claude_profiles: { hash: "c", collected_at: 2, can_launch: true, profiles: [] } });
    });
    await authed.mutation(api.conversations.reconfigureSession, { conversation_id: id as any, effort: "high" });
    expect(await starts()).toHaveLength(1);
    expect((await rows())[0].session_error).toBe('This machine has no Claude provider profile "claude-go"');
  });

  test("a resume of a profile session is never pinned to a Claude account", async () => {
    const { authed, create } = await setup();
    const id = await create({ claude_profile: "claude-go" });
    expect(await authed.mutation(api.accountSwitch.pinForResume, { conversation_id: id as any, device_id: "laptop", api_token: TOKEN }))
      .toEqual({ cc_account: null });
  });

  test("only the owner's own fork keeps the profile", async () => {
    const { t, user, create, rows } = await setup();
    await create({ claude_profile: "claude-go", model: "glm-5.4" });
    const [row] = await rows();
    const other = await t.run((ctx) => ctx.db.insert("users", { name: "O" }));
    expect(claudeProfileCarry(row, user)).toEqual({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    expect(claudeProfileCarry(row, other)).toEqual({});
  });

  test("an upgraded daemon reporting the same profiles is stored as able to launch them", async () => {
    const { t, user, authed } = await setup();
    const report = (extra: object) => authed.mutation(api.harnessChanges.reportClaudeProfiles, {
      api_token: TOKEN, device_id: "desktop", report: { hash: "x", collected_at: 1, profiles: PROFILES, ...extra },
    });
    const stored = () => t.run(async (ctx) => (await ctx.db.query("devices")
      .withIndex("by_user_device", (q) => q.eq("user_id", user).eq("device_id", "desktop")).first())!.claude_profiles);
    await report({});
    expect((await stored())?.can_launch).toBeUndefined();
    expect(await report({ can_launch: true })).toEqual({ recorded: true });
    expect((await stored())?.can_launch).toBe(true);
  });
});
