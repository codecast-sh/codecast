// Starting a session under an OpenCode profile (an isolated OpenCode setup on the
// target machine): the request is checked against what that machine reported, the
// row keeps the profile and model ids, and every start, resume, move and handoff
// of that row carries them or is refused before anything changes. A fork of a
// profile session is refused in this release.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { conversationForAccess } from "./conversations";
import { buildCargo, projectAction } from "./syncLog";
import { enqueueStartSession } from "./lib/startQueue";
import { opencodeProfileCreate, opencodeProfileStart, refuseOpencodeProfileFork } from "./opencodeProfileLaunch";

const TOKEN = "opencode-profile-start-token";
const PATH = "/Users/me/app";
const MODEL = "opencode-go/kimi-k2.6";
const PROFILES = [{ id: "go", models: [{ id: MODEL }] }, { id: "kimi", models: [] }];

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    for (const [device_id, opencode_profiles] of [
      ["laptop", { hash: "a", collected_at: 1, can_launch: true, live_profile: true, profiles: PROFILES }],
      ["desktop", undefined],
      // A daemon that reports profiles but cannot launch them.
      ["old", { hash: "b", collected_at: 1, profiles: PROFILES }],
    ] as const) {
      await ctx.db.insert("devices", {
        user_id: user, device_id, label: device_id, platform: "darwin", last_seen: now,
        local_project_roots: [PATH], ...(opencode_profiles ? { opencode_profiles: opencode_profiles as any } : {}),
      });
    }
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  let n = 0;
  const create = (opts: Record<string, unknown> = {}) => authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: `stub-${++n}`, agent_type: "opencode", project_path: PATH, git_root: PATH, target_device_id: "laptop", ...opts }],
  });
  const starts = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c) => c.command === "start_session")
    .map((c) => ({ device: c.target_device_id, args: JSON.parse(c.args!) })));
  const rows = () => t.run((ctx) => ctx.db.query("conversations").collect());
  return { t, user, authed, create, starts, rows };
}

describe("a start under an OpenCode profile", () => {
  test("stores the profile and model ids and sends both to the machine that reported them", async () => {
    const { t, create, starts, rows } = await setup();
    const id = await create({ opencode_profile: "go", model: MODEL });
    const [row] = await rows();
    expect(row).toMatchObject({ opencode_profile: "go", opencode_profile_model: MODEL, model: MODEL, owner_device_id: "laptop" });
    const [start] = await starts();
    expect(start.device).toBe("laptop");
    expect(start.args).toMatchObject({ opencode_profile: "go", model: MODEL });
    const info = await t.query(api.conversations.getProjectInfo, { conversation_id: id as any, api_token: TOKEN });
    expect(info).toMatchObject({ opencode_profile: "go", opencode_profile_model: MODEL });
  });

  test("with no model chosen, the user's default model stays out of it", async () => {
    const { create, starts, rows } = await setup();
    await create({ opencode_profile: "kimi" });
    const [start] = await starts();
    expect(start.args.opencode_profile).toBe("kimi");
    expect(start.args.model).toBeUndefined();
    expect((await rows())[0].model).toBeUndefined();
  });

  test.each([
    ["an unknown profile", { opencode_profile: "nope" }, /no OpenCode profile "nope"/],
    ["a profile of another machine", { opencode_profile: "go", target_device_id: "desktop" }, /no OpenCode profile "go"/],
    ["a value that is not an id", { opencode_profile: "../etc" }, /Unknown OpenCode profile/],
    ["an upper-case id", { opencode_profile: "Go" }, /Unknown OpenCode profile/],
    ["a model the profile does not list", { opencode_profile: "go", model: "opencode-go/nope" }, /has no model "opencode-go\/nope"/],
    ["another agent", { opencode_profile: "go", agent_type: "claude_code" }, /only applies to OpenCode/],
    ["a daemon that cannot launch profiles", { opencode_profile: "go", target_device_id: "old" }, /Update codecast/],
  ])("refuses %s before anything exists", async (_name, opts, message) => {
    const { create, starts, rows } = await setup();
    await expect(create(opts)).rejects.toThrow(message);
    expect(await rows()).toEqual([]);
    expect(await starts()).toEqual([]);
  });

  test("a refusal names the id and never a path or a key", async () => {
    const { create } = await setup();
    const err = await create({ opencode_profile: "nope", model: "sk-live-secret" }).catch((e: Error) => e.message);
    expect(err).toContain('"nope"');
    expect(err).not.toContain("sk-live-secret");
    const err2 = await create({ opencode_profile: "go", model: "https://x.test/v1?key=abc" }).catch((e: Error) => e.message);
    expect(err2).toContain("such model");
    expect(err2).not.toContain("x.test");
  });

  test("a request without a profile is the request it was", async () => {
    const { create, starts, rows } = await setup();
    await create();
    const [row] = await rows();
    expect(row.opencode_profile).toBeUndefined();
    expect(row.opencode_profile_model).toBeUndefined();
    const [start] = await starts();
    expect(start.args).not.toHaveProperty("opencode_profile");
  });

  test("a start that finds the profile gone says so on the row and queues nothing", async () => {
    const { t, user, create, starts, rows } = await setup();
    const id = await create({ opencode_profile: "go" });
    await t.run(async (ctx) => {
      const laptop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "laptop")!;
      await ctx.db.patch(laptop._id, { opencode_profiles: { hash: "c", collected_at: 2, can_launch: true, profiles: [] } });
    });
    await t.run((ctx) => enqueueStartSession(ctx, user, { conversationId: id as any, agentType: "opencode" }));
    expect(await starts()).toHaveLength(1);
    expect((await rows())[0].session_error).toBe('This machine has no OpenCode profile "go"');
  });

  test("a Claude or Codex profile start is not touched by the OpenCode step", async () => {
    const { create, rows } = await setup();
    await expect(create({ agent_type: "claude_code", claude_profile: "claude-go" })).rejects.toThrow(/no Claude provider profile/);
    await expect(create({ agent_type: "codex", codex_profile: "work" })).rejects.toThrow(/no Codex profile/);
    expect(await rows()).toEqual([]);
  });
});

describe("a session without an OpenCode profile takes no extra read", () => {
  // A ctx whose db fails the test on any use: the helper must answer from the row alone.
  const noDb = { db: new Proxy({}, { get: () => { throw new Error("unexpected read"); } }) };

  test("the create step returns the prior result as it was, for OpenCode and for any other agent", async () => {
    const prior = { opts: { model: "m", target_device_id: "laptop" }, fields: { a: 1 } };
    expect(await opencodeProfileCreate(noDb, "u" as any, "opencode", prior)).toBe(prior);
    expect(await opencodeProfileCreate(noDb, "u" as any, "claude", prior)).toBe(prior);
  });

  test("the start step answers null with no read when the row has no profile or the agent is another", async () => {
    expect(await opencodeProfileStart(noDb, "u" as any, { _id: "c" } as any, "opencode", "laptop")).toBeNull();
    expect(await opencodeProfileStart(noDb, "u" as any, null, "opencode", "laptop")).toBeNull();
    expect(await opencodeProfileStart(noDb, "u" as any, { _id: "c", opencode_profile: "go" } as any, "claude", "laptop")).toBeNull();
  });

  test("a no-profile OpenCode start sends the start args it sent before", async () => {
    const { create, starts } = await setup();
    await create();
    const [start] = await starts();
    expect(Object.keys(start.args).filter((k) => k.includes("opencode_profile"))).toEqual([]);
  });
});

describe("an OpenCode profile session and other machines", () => {
  async function profiled() {
    const s = await setup();
    const id = await s.create({ opencode_profile: "go" }) as any;
    const snapshot = () => s.t.run(async (ctx) => ({
      row: await ctx.db.get(id),
      rows: (await ctx.db.query("conversations").collect()).length,
      commands: (await ctx.db.query("daemon_commands").collect()).map((c) => [c.command, c.target_device_id]),
    }));
    return { ...s, id, snapshot, before: await snapshot() };
  }
  const REFUSALS = [
    ["desktop", /no OpenCode profile "go"/],
    ["old", /Update codecast/],
  ] as const;

  const MOVES: Array<[string, (s: Awaited<ReturnType<typeof profiled>>, device: string) => Promise<unknown>]> = [
    ["a move", (s, device) => s.authed.mutation(api.devices.moveSessionToDevice, { conversation_id: s.id, owner_device_id: device, project_path: PATH, api_token: TOKEN })],
    ["a reassign", (s, device) => s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: device, api_token: TOKEN })],
    ["an ownership flip", (s, device) => s.authed.mutation(api.devices.setConversationOwner, { conversation_id: s.id, owner_device_id: device, api_token: TOKEN })],
    ["a reconfigure", (s, device) => s.authed.mutation(api.conversations.reconfigureSession, { conversation_id: s.id, target_device_id: device })],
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
      await ctx.db.patch(desktop._id, { opencode_profiles: { hash: "d", collected_at: 2, can_launch: true, live_profile: true, profiles: PROFILES } });
    });
    const resumes = () => s.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
      .filter((c) => c.command === "resume_session").map((c) => JSON.parse(c.args!)));
    await s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: "desktop", api_token: TOKEN });
    expect((await s.snapshot()).row!.owner_device_id).toBe("desktop");
    expect((await resumes()).at(-1)).toMatchObject({ opencode_profile: "go" });
    await s.t.run((ctx) => ctx.db.patch(s.id, { opencode_profile: undefined, opencode_profile_model: undefined }));
    await s.authed.mutation(api.devices.reassignToDevice, { conversation_id: s.id, device_id: "laptop", api_token: TOKEN });
    expect((await resumes()).at(-1)).toHaveProperty("opencode_profile", null);
  });

  test("a move to a machine whose daemon cannot follow a profile is refused with nothing changed", async () => {
    const s = await profiled();
    await s.t.run(async (ctx) => {
      const desktop = (await ctx.db.query("devices").collect()).find((d) => d.device_id === "desktop")!;
      await ctx.db.patch(desktop._id, { opencode_profiles: { hash: "d", collected_at: 2, can_launch: true, profiles: PROFILES } });
    });
    for (const [name, move] of MOVES.slice(0, 3)) {
      await expect(move(s, "desktop"), name).rejects.toThrow("Update codecast on that machine to move a session under an OpenCode profile");
    }
    expect(await s.snapshot()).toEqual(s.before);
  });

  test("a fork of the owner's profile session into OpenCode is refused before it exists", async () => {
    const s = await profiled();
    await expect(s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN }))
      .rejects.toThrow(/an OpenCode profile, which a fork can't carry yet/);
    expect(await s.snapshot()).toEqual(s.before);
  });

  test("a fork into Claude does not hold the profile", async () => {
    const s = await profiled();
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: s.id, api_token: TOKEN, target_agent_type: "claude_code" } as any);
    const forks = await s.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => c._id !== s.id));
    expect(forks).toHaveLength(1);
    expect(forks[0].opencode_profile).toBeUndefined();
    expect(forks[0].opencode_profile_model).toBeUndefined();
  });

  test("only the owner's own fork into OpenCode is refused", async () => {
    const { t, user, create, rows } = await setup();
    await create({ opencode_profile: "go", model: MODEL });
    const [row] = await rows();
    const other = await t.run((ctx) => ctx.db.insert("users", { name: "O" }));
    expect(() => refuseOpencodeProfileFork(row, user, "opencode")).toThrow(/fork can't carry/);
    expect(() => refuseOpencodeProfileFork(row, other, "opencode")).not.toThrow();
    expect(() => refuseOpencodeProfileFork(row, user, "claude_code")).not.toThrow();
    expect(() => refuseOpencodeProfileFork({ ...row, opencode_profile: undefined }, user, "opencode")).not.toThrow();
  });

  test("a handoff to OpenCode is refused, since it would run on the machine's login", async () => {
    const s = await profiled();
    const handoff = (agent_type: "claude_code" | "opencode") => s.authed.mutation(api.spawn.createSessionFromCli, {
      api_token: TOKEN, handoff_from_session: s.id, agent_type, prompt: "continue",
    });
    await expect(handoff("opencode")).rejects.toThrow(/handoff can't carry/);
    expect((await s.snapshot()).rows).toBe(1);
    await handoff("claude_code");
    expect((await s.snapshot()).rows).toBe(2);
  });

  test("a hosted session refuses a profile instead of ignoring it", async () => {
    const { create, rows } = await setup();
    await expect(create({ agent_type: "codecast", opencode_profile: "go" })).rejects.toThrow("opencode_profile only applies to OpenCode sessions");
    expect(await rows()).toEqual([]);
  });
});

describe("an OpenCode profile is the owner's alone", () => {
  const PROFILE = { opencode_profile: "go", opencode_profile_model: MODEL };

  test("a teammate, a summary viewer and a share link never get it", () => {
    const conversation = { _id: "c", title: "x", user_id: "u1", ...PROFILE };
    expect(conversationForAccess(conversation, "owner", "u1")).toMatchObject(PROFILE);
    for (const access of ["team", "summary", "shared"] as const) {
      const seen = conversationForAccess(conversation, access, "u2") as Record<string, unknown>;
      expect(seen).not.toHaveProperty("opencode_profile");
      expect(seen).not.toHaveProperty("opencode_profile_model");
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
    expect(seen.patch).not.toHaveProperty("opencode_profile");
    expect(seen.patch).not.toHaveProperty("opencode_profile_model");
    expect(projectAction(logged, { userId: "owner", heldKeys: new Set(["user:owner"]) }).patch).toMatchObject(PROFILE);
    expect(projectAction(logged, undefined).patch).not.toHaveProperty("opencode_profile");
  });
});
