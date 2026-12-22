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
import { performBeginSession } from "./sessionMigrations";
import { enqueueStartSession } from "./lib/startQueue";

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
      ["laptop", { hash: "a", collected_at: 1, can_launch: true, live_profile: true, profiles: PROFILES }],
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
    expect(Object.keys(start.args).sort()).toEqual(["agent_type", "conversation_id", "model", "model_default", "project_path"]);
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

  test("a restart after the profile left the machine says so and changes nothing", async () => {
    const { t, user, authed, create, starts, rows } = await setup();
    const id = await create({ claude_profile: "claude-go" });
    await t.run(async (ctx) => {
      const laptop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "laptop")!;
      await ctx.db.patch(laptop._id, { claude_profiles: { hash: "c", collected_at: 2, can_launch: true, profiles: [] } });
    });
    await expect(authed.mutation(api.conversations.reconfigureSession, { conversation_id: id as any, effort: "high" }))
      .rejects.toThrow('This machine has no Claude provider profile "claude-go"');
    expect(await starts()).toHaveLength(1);
    expect((await rows())[0].effort).toBeUndefined();
    // A start with no request to refuse says why on the row.
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id as any, agentType: "claude" }));
    expect(await starts()).toHaveLength(1);
    expect((await rows())[0].session_error).toBe('This machine has no Claude provider profile "claude-go"');
  });

  test("a resume of a profile session is never pinned to a Claude account", async () => {
    const { authed, create } = await setup();
    const id = await create({ claude_profile: "claude-go" });
    expect(await authed.mutation(api.accountSwitch.pinForResume, { conversation_id: id as any, device_id: "laptop", api_token: TOKEN }))
      .toEqual({ cc_account: null, cc_account_auto: false });
  });

  test("only the owner's own fork keeps the profile", async () => {
    const { t, user, create, rows } = await setup();
    await create({ claude_profile: "claude-go", model: "glm-5.4" });
    const [row] = await rows();
    const other = await t.run((ctx) => ctx.db.insert("users", { name: "O" }));
    expect(claudeProfileCarry(row, user, "claude_code")).toEqual({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    expect(claudeProfileCarry(row, other, "claude_code")).toEqual({});
    // Only a Claude fork holds the id.
    expect(claudeProfileCarry(row, user, "codex")).toEqual({});
    // A session switched in place to Codex keeps the id on its row, for a fork back into Claude.
    expect(claudeProfileCarry({ ...row, agent_type: "codex" }, user, "claude_code")).toEqual({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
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
    expect((await stored())?.live_profile).toBeUndefined();
    // A daemon that reads the row says so, and that is stored even with the same profiles.
    expect(await report({ can_launch: true, live_profile: true })).toEqual({ recorded: true });
    expect((await stored())?.live_profile).toBe(true);
    // Anything but a literal true is not a capability.
    await report({ can_launch: true, live_profile: "yes" });
    expect((await stored())?.live_profile).toBeUndefined();
  });
});

// Every path that hands a profile session to another machine refuses one that
// could not start it, before the row or the old machine is touched.
describe("a profile session and other machines", () => {
  async function profiled() {
    const s = await setup();
    const id = await s.create({ claude_profile: "claude-go" }) as any;
    const snapshot = () => s.t.run(async (ctx) => ({
      row: await ctx.db.get(id),
      rows: (await ctx.db.query("conversations").collect()).length,
      commands: (await ctx.db.query("daemon_commands").collect()).map((c) => [c.command, c.target_device_id]),
    }));
    return { ...s, id, snapshot, before: await snapshot() };
  }
  const REFUSALS = [
    ["desktop", /no Claude provider profile "claude-go"/],
    ["old", /Update codecast/],
  ] as const;

  const MOVES: Array<[string, (s: Awaited<ReturnType<typeof profiled>>, device: string) => Promise<unknown>]> = [
    ["a move", (s, device) => s.authed.mutation(api.devices.moveSessionToDevice, { conversation_id: s.id, owner_device_id: device, project_path: PATH, api_token: TOKEN })],
    ["a reassign", (s, device) => s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: device, api_token: TOKEN })],
    ["a reparent", (s, device) => s.authed.mutation(api.devices.reparentSessionToDevice, { session_id: s.id, device_id: device, api_token: TOKEN })],
    ["an ownership flip", (s, device) => s.authed.mutation(api.devices.setConversationOwner, { conversation_id: s.id, owner_device_id: device, api_token: TOKEN })],
    ["a reconfigure", (s, device) => s.authed.mutation(api.conversations.reconfigureSession, { conversation_id: s.id, target_device_id: device, effort: "high" })],
  ];

  for (const [name, move] of MOVES) {
    test.each(REFUSALS)(`${name} to "%s" is refused with nothing changed`, async (device, message) => {
      const s = await profiled();
      await expect(move(s, device)).rejects.toThrow(message);
      expect(await s.snapshot()).toEqual(s.before);
    });
  }

  test("a reassign to a machine that reports the profile goes through", async () => {
    const s = await profiled();
    await s.t.run(async (ctx) => {
      const desktop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "desktop")!;
      await ctx.db.patch(desktop._id, { claude_profiles: { hash: "d", collected_at: 2, can_launch: true, live_profile: true, profiles: PROFILES } });
    });
    await s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: "desktop", api_token: TOKEN });
    expect((await s.snapshot()).row!.owner_device_id).toBe("desktop");
  });

  test("a resume the move or reassign queues carries the profile, or an explicit null", async () => {
    const s = await profiled();
    await s.t.run(async (ctx) => {
      const desktop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "desktop")!;
      await ctx.db.patch(desktop._id, { claude_profiles: { hash: "d", collected_at: 2, can_launch: true, live_profile: true, profiles: PROFILES } });
    });
    const resumes = () => s.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
      .filter((c) => c.command === "resume_session").map((c) => JSON.parse(c.args!)));
    await s.authed.mutation(api.devices.moveSessionToDevice, { conversation_id: s.id, owner_device_id: "desktop", project_path: PATH, api_token: TOKEN });
    expect((await resumes()).at(-1)).toMatchObject({ claude_profile: "claude-go" });
    // Back to the default account: the resume says so, rather than saying nothing.
    await s.t.run((ctx) => ctx.db.patch(s.id, { claude_profile: undefined, claude_profile_model: undefined }));
    await s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: "laptop", api_token: TOKEN });
    const last = (await resumes()).at(-1);
    expect(last).toHaveProperty("claude_profile", null);
  });

  test("a resume of a session that is not Claude Code carries no profile field", async () => {
    const s = await setup();
    await s.authed.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ session_id: "codex-1", agent_type: "codex", project_path: PATH, git_root: PATH, target_device_id: "laptop" }] });
    const conv = (await s.rows())[0];
    await s.t.run((ctx) => ctx.db.patch(conv._id, { owner_device_id: undefined }));
    await s.authed.mutation(api.devices.moveSessionToDevice, { conversation_id: conv._id, owner_device_id: "laptop", project_path: PATH, api_token: TOKEN });
    const resume = (await s.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "resume_session"))).at(-1);
    expect(JSON.parse(resume!.args!)).not.toHaveProperty("claude_profile");
  });

  test("a move to a machine whose daemon cannot follow a profile is refused with nothing changed", async () => {
    const s = await profiled();
    await s.t.run(async (ctx) => {
      const desktop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "desktop")!;
      await ctx.db.patch(desktop._id, { claude_profiles: { hash: "d", collected_at: 2, can_launch: true, profiles: PROFILES } });
    });
    for (const [name, move] of MOVES.slice(0, 4)) {
      await expect(move(s, "desktop"), name).rejects.toThrow("Update codecast on that machine to move a session under a Claude provider profile");
    }
    expect(await s.snapshot()).toEqual(s.before);
  });

  test("a move to a cloud host without the profile queues no transfer", async () => {
    const s = await profiled();
    await s.t.run((ctx) => ctx.db.insert("devices", { user_id: s.user, device_id: "box", label: "box", platform: "linux", is_remote: true, last_seen: Date.now() }));
    await expect(s.authed.mutation(api.devices.moveToRemote, { conversation_id: s.id, to_device_id: "box", api_token: TOKEN }))
      .rejects.toThrow(/no Claude provider profile/);
    expect(await s.snapshot()).toEqual(s.before);
  });

  test("a batch migration fails at its first step, before the source is torn down", async () => {
    const s = await profiled();
    const result = await s.t.run(async (ctx) => {
      const now = Date.now();
      await ctx.db.patch(s.id, { session_id: "s-1" });
      await ctx.db.insert("migration_batches", {
        user_id: s.user, batch_id: "mg-1", to_device_id: "desktop", created_at: now, updated_at: now,
        wait_for_idle_ms: 0, concurrency: 1, executor_device_ids: ["laptop"],
      });
      const row = await ctx.db.insert("session_migrations", {
        user_id: s.user, batch_id: "mg-1", conversation_id: s.id, direction: "to_cloud", to_device_id: "desktop",
        executor_device_id: "laptop", status: "queued", position: 0, attempt: 0, created_at: now, updated_at: now,
      });
      return performBeginSession(ctx, s.user, { migration_id: row, device_id: "laptop" });
    });
    expect(result).toEqual({ ok: false, reason: 'This machine has no Claude provider profile "claude-go"' });
    expect((await s.snapshot()).row!.migration).toBeUndefined();
  });

  test.each(REFUSALS)('a fork whose source machine is now "%s" is refused before it exists', async (device, message) => {
    const s = await profiled();
    await s.t.run((ctx) => ctx.db.patch(s.id, { owner_device_id: device }));
    const before = await s.snapshot();
    await expect(s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN }))
      .rejects.toThrow(message);
    expect(await s.snapshot()).toEqual(before);
  });

  test("a fork stays on the source's machine and keeps the profile", async () => {
    const s = await profiled();
    // Another machine would win path routing once the source's looks offline.
    await s.t.run(async (ctx) => {
      for (const d of await ctx.db.query("devices").collect()) {
        if (d.device_id === "laptop") await ctx.db.patch(d._id, { last_seen: 0 });
      }
    });
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN });
    const forks = await s.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => c._id !== s.id));
    expect(forks).toHaveLength(1);
    expect(forks[0]).toMatchObject({ claude_profile: "claude-go", owner_device_id: "laptop" });
  });

  test("a fork into Codex does not hold the profile", async () => {
    const s = await profiled();
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN, target_agent_type: "codex" } as any);
    const forks = await s.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => c._id !== s.id));
    expect(forks).toHaveLength(1);
    expect(forks[0].agent_type).toBe("codex");
    expect(forks[0].claude_profile).toBeUndefined();
    expect(forks[0].claude_profile_model).toBeUndefined();
  });

  test("a fork into Claude of a profile session switched to Codex keeps the profile, and is refused where the profile is gone", async () => {
    const s = await profiled();
    await s.t.run((ctx) => ctx.db.patch(s.id, { agent_type: "codex" }));
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN, target_agent_type: "claude_code" } as any);
    const forks = await s.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => c._id !== s.id));
    expect(forks).toHaveLength(1);
    expect(forks[0]).toMatchObject({ claude_profile: "claude-go", owner_device_id: "laptop" });
    await s.t.run((ctx) => ctx.db.patch(s.id, { owner_device_id: "desktop" }));
    await expect(s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN, target_agent_type: "claude_code" } as any))
      .rejects.toThrow(/no Claude provider profile/);
  });

  test("a handoff to Claude is refused, since it would run on the default account", async () => {
    const s = await profiled();
    const handoff = (agent_type: "claude_code" | "codex") => s.authed.mutation(api.spawn.createSessionFromCli, {
      api_token: TOKEN, handoff_from_session: s.id, agent_type, prompt: "continue",
    });
    await expect(handoff("claude_code")).rejects.toThrow(/handoff can't carry/);
    expect((await s.snapshot()).rows).toBe(1);
    await handoff("codex");
    expect((await s.snapshot()).rows).toBe(2);
  });

  test("a hosted session refuses a profile instead of ignoring it", async () => {
    const { create, rows } = await setup();
    await expect(create({ agent_type: "codecast", claude_profile: "claude-go" })).rejects.toThrow("claude_profile only applies to Claude Code sessions");
    expect(await rows()).toEqual([]);
  });

  test("a cloud create parks for the host's placement, which then refuses a host without the profile", async () => {
    const s = await setup();
    const box = await s.t.run((ctx) => ctx.db.insert("devices", {
      user_id: s.user, device_id: "box", label: "box", platform: "linux", is_remote: true, last_seen: Date.now(),
      claude_profiles: { hash: "e", collected_at: 1, can_launch: true, live_profile: true, profiles: PROFILES },
    }));
    const id = await s.create({ claude_profile: "claude-go", cloud_device_id: "box", target_device_id: undefined }) as any;
    const [row] = await s.rows();
    expect(row).toMatchObject({ claude_profile: "claude-go", owner_device_id: "box", cloud_placement: "pending" });
    expect(await s.starts()).toEqual([]);
    await s.t.run((ctx) => ctx.db.patch(box, { claude_profiles: { hash: "f", collected_at: 2, can_launch: true, profiles: [] } }));
    await expect(s.authed.mutation(api.cloud.placeConversation, {
      api_token: TOKEN, conversation_id: id, device_id: "box", project_path: PATH, start: true,
    })).rejects.toThrow(/no Claude provider profile/);
    expect((await s.rows())[0].cloud_placement).toBe("pending");
  });
});
