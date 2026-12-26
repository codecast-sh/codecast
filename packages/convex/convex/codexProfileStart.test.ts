// Starting a session under a Codex profile (a saved Codex account on the target
// machine): the request is checked against what that machine reported, the row
// keeps the profile and model ids, and every start, resume, fork and move of
// that row carries them or is refused before anything changes.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { codexProfileCarry } from "./codexProfileLaunch";
import { conversationForAccess } from "./conversations";
import { buildCargo, projectAction } from "./syncLog";
import { enqueueStartSession } from "./lib/startQueue";

const TOKEN = "codex-profile-start-token";
const PATH = "/Users/me/app";
const PROFILES = [{ id: "work", models: [{ id: "gpt-5.5-codex" }] }, { id: "home", models: [] }];

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    for (const [device_id, codex_profiles] of [
      ["laptop", { hash: "a", collected_at: 1, can_launch: true, live_profile: true, profiles: PROFILES }],
      ["desktop", undefined],
      // A daemon that reports profiles but cannot launch them.
      ["old", { hash: "b", collected_at: 1, profiles: PROFILES }],
    ] as const) {
      await ctx.db.insert("devices", {
        user_id: user, device_id, label: device_id, platform: "darwin", last_seen: now,
        local_project_roots: [PATH], ...(codex_profiles ? { codex_profiles: codex_profiles as any } : {}),
      });
    }
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  let n = 0;
  const create = (opts: Record<string, unknown> = {}) => authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: `stub-${++n}`, agent_type: "codex", project_path: PATH, git_root: PATH, target_device_id: "laptop", ...opts }],
  });
  const starts = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c) => c.command === "start_session")
    .map((c) => ({ device: c.target_device_id, args: JSON.parse(c.args!) })));
  const rows = () => t.run((ctx) => ctx.db.query("conversations").collect());
  return { t, user, authed, create, starts, rows };
}

describe("a start under a Codex profile", () => {
  test("stores the profile and model ids and sends both to the machine that reported them", async () => {
    const { t, create, starts, rows } = await setup();
    const id = await create({ codex_profile: "work", model: "gpt-5.5-codex" });
    const [row] = await rows();
    expect(row).toMatchObject({ codex_profile: "work", codex_profile_model: "gpt-5.5-codex", model: "gpt-5.5-codex", owner_device_id: "laptop" });
    const [start] = await starts();
    expect(start.device).toBe("laptop");
    expect(start.args).toMatchObject({ codex_profile: "work", model: "gpt-5.5-codex" });
    const info = await t.query(api.conversations.getProjectInfo, { conversation_id: id as any, api_token: TOKEN });
    expect(info).toMatchObject({ codex_profile: "work", codex_profile_model: "gpt-5.5-codex" });
  });

  test("with no model chosen, the user's default model stays out of it", async () => {
    const { create, starts, rows } = await setup();
    await create({ codex_profile: "home" });
    const [start] = await starts();
    expect(start.args.codex_profile).toBe("home");
    expect(start.args.model).toBeUndefined();
    expect((await rows())[0].model).toBeUndefined();
  });

  test.each([
    ["an unknown profile", { codex_profile: "nope" }, /no Codex profile "nope"/],
    ["a profile of another machine", { codex_profile: "work", target_device_id: "desktop" }, /no Codex profile "work"/],
    ["a value that is not an id", { codex_profile: "../etc" }, /Unknown Codex profile/],
    ["a model the profile does not list", { codex_profile: "work", model: "gpt-9" }, /has no model "gpt-9"/],
    ["another agent", { codex_profile: "work", agent_type: "claude_code" }, /only applies to Codex/],
    ["a daemon that cannot launch profiles", { codex_profile: "work", target_device_id: "old" }, /Update codecast/],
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
    expect(row.codex_profile).toBeUndefined();
    expect(row.codex_profile_model).toBeUndefined();
    const [start] = await starts();
    expect(start.args).not.toHaveProperty("codex_profile");
  });

  test("a start that finds the profile gone says so on the row and queues nothing", async () => {
    const { t, user, create, starts, rows } = await setup();
    const id = await create({ codex_profile: "work" });
    await t.run(async (ctx) => {
      const laptop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "laptop")!;
      await ctx.db.patch(laptop._id, { codex_profiles: { hash: "c", collected_at: 2, can_launch: true, profiles: [] } });
    });
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id as any, agentType: "codex" }));
    expect(await starts()).toHaveLength(1);
    expect((await rows())[0].session_error).toBe('This machine has no Codex profile "work"');
  });

  test("a Claude profile start is not touched by the Codex step", async () => {
    const { create, rows } = await setup();
    await expect(create({ agent_type: "claude_code", claude_profile: "claude-go" })).rejects.toThrow(/no Claude provider profile/);
    expect(await rows()).toEqual([]);
  });
});

describe("a Codex profile session and other machines", () => {
  async function profiled() {
    const s = await setup();
    const id = await s.create({ codex_profile: "work" }) as any;
    const snapshot = () => s.t.run(async (ctx) => ({
      row: await ctx.db.get(id),
      rows: (await ctx.db.query("conversations").collect()).length,
      commands: (await ctx.db.query("daemon_commands").collect()).map((c) => [c.command, c.target_device_id]),
    }));
    return { ...s, id, snapshot, before: await snapshot() };
  }
  const REFUSALS = [
    ["desktop", /no Codex profile "work"/],
    ["old", /Update codecast/],
  ] as const;

  const MOVES: Array<[string, (s: Awaited<ReturnType<typeof profiled>>, device: string) => Promise<unknown>]> = [
    ["a move", (s, device) => s.authed.mutation(api.devices.moveSessionToDevice, { conversation_id: s.id, owner_device_id: device, project_path: PATH, api_token: TOKEN })],
    ["a reassign", (s, device) => s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: device, api_token: TOKEN })],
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

  test("a reassign to a machine that reports the profile carries it, and back to none says none", async () => {
    const s = await profiled();
    await s.t.run(async (ctx) => {
      const desktop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "desktop")!;
      await ctx.db.patch(desktop._id, { codex_profiles: { hash: "d", collected_at: 2, can_launch: true, live_profile: true, profiles: PROFILES } });
    });
    const resumes = () => s.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
      .filter((c) => c.command === "resume_session").map((c) => JSON.parse(c.args!)));
    await s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: "desktop", api_token: TOKEN });
    expect((await s.snapshot()).row!.owner_device_id).toBe("desktop");
    expect((await resumes()).at(-1)).toMatchObject({ codex_profile: "work" });
    await s.t.run((ctx) => ctx.db.patch(s.id, { codex_profile: undefined, codex_profile_model: undefined }));
    await s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: "laptop", api_token: TOKEN });
    expect((await resumes()).at(-1)).toHaveProperty("codex_profile", null);
  });

  test("a move to a machine whose daemon cannot follow a profile is refused with nothing changed", async () => {
    const s = await profiled();
    await s.t.run(async (ctx) => {
      const desktop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "desktop")!;
      await ctx.db.patch(desktop._id, { codex_profiles: { hash: "d", collected_at: 2, can_launch: true, profiles: PROFILES } });
    });
    for (const [name, move] of MOVES.slice(0, 3)) {
      await expect(move(s, "desktop"), name).rejects.toThrow("Update codecast on that machine to move a session under a Codex profile");
    }
    expect(await s.snapshot()).toEqual(s.before);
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
    await s.t.run(async (ctx) => {
      for (const d of await ctx.db.query("devices").collect()) {
        if (d.device_id === "laptop") await ctx.db.patch(d._id, { last_seen: 0 });
      }
    });
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN });
    const forks = await s.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => c._id !== s.id));
    expect(forks).toHaveLength(1);
    expect(forks[0]).toMatchObject({ codex_profile: "work", owner_device_id: "laptop" });
  });

  test("a fork into Claude does not hold the profile", async () => {
    const s = await profiled();
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN, target_agent_type: "claude_code" } as any);
    const forks = await s.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => c._id !== s.id));
    expect(forks).toHaveLength(1);
    expect(forks[0].codex_profile).toBeUndefined();
    expect(forks[0].codex_profile_model).toBeUndefined();
  });

  test("only the owner's own fork keeps the profile", async () => {
    const { t, user, create, rows } = await setup();
    await create({ codex_profile: "work", model: "gpt-5.5-codex" });
    const [row] = await rows();
    const other = await t.run((ctx) => ctx.db.insert("users", { name: "O" }));
    expect(codexProfileCarry(row, user, "codex")).toEqual({ codex_profile: "work", codex_profile_model: "gpt-5.5-codex" });
    expect(codexProfileCarry(row, other, "codex")).toEqual({});
    expect(codexProfileCarry(row, user, "claude_code")).toEqual({});
  });

  test("a handoff to Codex is refused, since it would run on the machine's login", async () => {
    const s = await profiled();
    const handoff = (agent_type: "claude_code" | "codex") => s.authed.mutation(api.spawn.createSessionFromCli, {
      api_token: TOKEN, handoff_from_session: s.id, agent_type, prompt: "continue",
    });
    await expect(handoff("codex")).rejects.toThrow(/handoff can't carry/);
    expect((await s.snapshot()).rows).toBe(1);
    await handoff("claude_code");
    expect((await s.snapshot()).rows).toBe(2);
  });

  test("a hosted session refuses a profile instead of ignoring it", async () => {
    const { create, rows } = await setup();
    await expect(create({ agent_type: "codecast", codex_profile: "work" })).rejects.toThrow("codex_profile only applies to Codex sessions");
    expect(await rows()).toEqual([]);
  });
});

describe("a Codex profile is the owner's alone", () => {
  const PROFILE = { codex_profile: "work", codex_profile_model: "gpt-5.5-codex" };

  test("a teammate, a summary viewer and a share link never get it", () => {
    const conversation = { _id: "c", title: "x", user_id: "u1", ...PROFILE };
    expect(conversationForAccess(conversation, "owner", "u1")).toMatchObject(PROFILE);
    for (const access of ["team", "summary", "shared"] as const) {
      const seen = conversationForAccess(conversation, access, "u1") as Record<string, unknown>;
      expect(seen).not.toHaveProperty("codex_profile");
      expect(seen).not.toHaveProperty("codex_profile_model");
      expect(seen.title).toBe("x");
    }
  });

  test("the sync log hands both fields to the owner and neither to a teammate", () => {
    const logged: any = {
      position: 1, entity_type: "conversations", entity_id: "c1", op: "upsert",
      access_owner: "owner", access_grants: ["team:t1"], full: true,
      patch: buildCargo("conversations", { _id: "c1", title: "x", user_id: "owner", ...PROFILE }, { full: true }).patch,
    };
    const seen = projectAction(logged, { userId: "mate", heldKeys: new Set(["user:mate", "team:t1"]) });
    expect(seen.patch).toMatchObject({ title: "x" });
    expect(seen.patch).not.toHaveProperty("codex_profile");
    expect(seen.patch).not.toHaveProperty("codex_profile_model");
    expect(projectAction(logged, { userId: "owner", heldKeys: new Set(["user:owner"]) }).patch).toMatchObject(PROFILE);
    expect(projectAction(logged, undefined).patch).not.toHaveProperty("codex_profile");
  });
});
