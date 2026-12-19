// A blank OpenCode session whose row already exists: reconfigureSession takes the
// OpenCode profile and the profile's own model id (or null, back to the machine's
// own setup) and runs the refusal a create under the profile gets. It also takes
// an agent switch with a pick in one call, among all three agents that have profiles.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const PATH = "/Users/me/app";
const OPENCODE_PROFILES = [{ id: "go", models: [{ id: "go/kimi-x" }] }, { id: "zen", models: [{ id: "zen/glm-y" }] }];
const CODEX_PROFILES = [{ id: "work", models: [{ id: "gpt-x" }] }];
const CLAUDE_PROFILES = [{ id: "zai", models: [{ id: "glm-5.4", aliases: [] }] }];

type Create = Record<string, unknown>;
const OPENCODE_CREATE: Create = { agent_type: "opencode", opencode_profile: "go", model: "go/kimi-x" };

async function setup(create: Create = OPENCODE_CREATE) {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    for (const [device_id, opencode_profiles, codex_profiles, claude_profiles] of [
      ["laptop", { hash: "a", collected_at: 1, can_launch: true, live_profile: true, profiles: OPENCODE_PROFILES }, { hash: "b", collected_at: 1, can_launch: true, live_profile: true, profiles: CODEX_PROFILES }, { hash: "c", collected_at: 1, can_launch: true, live_profile: true, profiles: CLAUDE_PROFILES }],
      ["old", { hash: "d", collected_at: 1, profiles: OPENCODE_PROFILES }, undefined, undefined],
      ["desktop", undefined, undefined, undefined],
    ] as const) {
      await ctx.db.insert("devices", {
        user_id: user, device_id, label: device_id, platform: "darwin", last_seen: now,
        local_project_roots: [PATH],
        ...(opencode_profiles ? { opencode_profiles: opencode_profiles as any } : {}),
        ...(codex_profiles ? { codex_profiles: codex_profiles as any } : {}),
        ...(claude_profiles ? { claude_profiles: claude_profiles as any } : {}),
      });
    }
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  const created = await authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: "stub-1", project_path: PATH, git_root: PATH, target_device_id: "laptop", ...create }],
  }) as any;
  const id = (created?.conversation_id ?? created) as any;
  const row = () => t.run(async (ctx) => (await ctx.db.query("conversations").first())!);
  const reconfigure = (args: Record<string, unknown>) => authed.mutation(api.conversations.reconfigureSession, { conversation_id: id, ...args } as any);
  return { t, user, id, reconfigure, row };
}

describe("reconfigureSession with an OpenCode profile", () => {
  test("moves a session created on one profile to another, with the new profile's own model", async () => {
    const { reconfigure, row } = await setup();
    expect(await row()).toMatchObject({ opencode_profile: "go", opencode_profile_model: "go/kimi-x" });
    await reconfigure({ opencode_profile: "zen", model: "zen/glm-y", target_device_id: "laptop" });
    expect(await row()).toMatchObject({ opencode_profile: "zen", opencode_profile_model: "zen/glm-y", model: "zen/glm-y" });
  });

  test("a profile pick on a session with none sets it", async () => {
    const { reconfigure, row } = await setup({ agent_type: "opencode" });
    expect((await row()).opencode_profile).toBeUndefined();
    await reconfigure({ opencode_profile: "go", model: "go/kimi-x", target_device_id: "laptop" });
    expect(await row()).toMatchObject({ opencode_profile: "go", opencode_profile_model: "go/kimi-x", model: "go/kimi-x" });
  });

  test("a profile with the default model leaves the profile's default", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ opencode_profile: "zen", model: "default", target_device_id: "laptop" });
    const r = await row();
    expect(r.opencode_profile).toBe("zen");
    expect(r.opencode_profile_model).toBeUndefined();
    expect(r.model).toBeUndefined();
  });

  test("null goes back to the machine's own setup", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ opencode_profile: null, model: "default", target_device_id: "laptop" });
    const r = await row();
    expect(r.opencode_profile).toBeUndefined();
    expect(r.opencode_profile_model).toBeUndefined();
  });

  test("a model the profile does not list, a profile the machine lacks, or a machine that cannot launch one is refused and nothing is written", async () => {
    const { reconfigure, row } = await setup();
    const before = await row();
    await expect(reconfigure({ opencode_profile: "zen", model: "go/kimi-x", target_device_id: "laptop" })).rejects.toThrow("has no");
    await expect(reconfigure({ opencode_profile: "nope", target_device_id: "laptop" })).rejects.toThrow("no OpenCode profile");
    await expect(reconfigure({ opencode_profile: "zen", model: "zen/glm-y", target_device_id: "desktop" })).rejects.toThrow("no OpenCode profile");
    await expect(reconfigure({ opencode_profile: "zen", model: "zen/glm-y", target_device_id: "old" })).rejects.toThrow("Update codecast");
    expect(await row()).toEqual(before);
  });

  test("a non-OpenCode session refuses an OpenCode profile", async () => {
    const { reconfigure, row } = await setup();
    const before = await row();
    await expect(reconfigure({ agent_type: "claude_code", opencode_profile: "zen", model: "zen/glm-y", target_device_id: "laptop" })).rejects.toThrow("only applies to OpenCode");
    expect(await row()).toEqual(before);
  });

  test("two profile ids are refused, whichever pair of agents", async () => {
    const { reconfigure, row } = await setup();
    const before = await row();
    await expect(reconfigure({ opencode_profile: "zen", claude_profile: "zai" })).rejects.toThrow("one profile at a time");
    await expect(reconfigure({ opencode_profile: "zen", codex_profile: "work" })).rejects.toThrow("one profile at a time");
    await expect(reconfigure({ claude_profile: "zai", codex_profile: "work", opencode_profile: "zen" })).rejects.toThrow("one profile at a time");
    expect(await row()).toEqual(before);
  });

  test("a co-owner may not pick or clear the runner's profile", async () => {
    const { t, user, row } = await setup();
    const before = await row();
    const guest = await t.run(async (ctx) => {
      const guest = await ctx.db.insert("users", { name: "Co-owner" });
      await ctx.db.insert("session_owners", { conversation_id: before._id, user_id: guest, added_by: user, added_at: Date.now() });
      return guest;
    });
    const asGuest = t.withIdentity({ subject: `${guest}|session` });
    await expect(asGuest.mutation(api.conversations.reconfigureSession, { conversation_id: before._id, opencode_profile: null, model: "default" } as any)).rejects.toThrow("Only the session's runner can pick its OpenCode profile");
    await expect(asGuest.mutation(api.conversations.reconfigureSession, { conversation_id: before._id, agent_type: "claude_code", claude_profile: null, opencode_profile: null, model: "default" } as any)).rejects.toThrow("Claude or OpenCode profile");
    expect(await row()).toEqual(before);
  });
});

// The picker switches the agent and picks a profile on the new one before the create's echo:
// one call carries the new agent's profile and a null that clears the one left.
describe("reconfigureSession switching agent and picking an OpenCode profile in one call", () => {
  const CLAUDE_CREATE: Create = { agent_type: "claude_code", claude_profile: "zai", model: "glm-5.4" };
  const CODEX_CREATE: Create = { agent_type: "codex", codex_profile: "work", model: "gpt-x" };

  test("Claude on a provider profile to OpenCode on a profile: the switch and the pick both land", async () => {
    const { reconfigure, row } = await setup(CLAUDE_CREATE);
    await reconfigure({ agent_type: "opencode", claude_profile: null, opencode_profile: "go", model: "go/kimi-x", target_device_id: "laptop" });
    const r = await row();
    expect(r).toMatchObject({ agent_type: "opencode", opencode_profile: "go", opencode_profile_model: "go/kimi-x", model: "go/kimi-x" });
    expect(r.claude_profile).toBeUndefined();
    expect(r.claude_profile_model).toBeUndefined();
  });

  test("Codex on a profile to OpenCode on a profile, and OpenCode back to Codex: both mirrors", async () => {
    const codex = await setup(CODEX_CREATE);
    await codex.reconfigure({ agent_type: "opencode", codex_profile: null, opencode_profile: "go", model: "go/kimi-x", target_device_id: "laptop" });
    expect(await codex.row()).toMatchObject({ agent_type: "opencode", opencode_profile: "go", model: "go/kimi-x" });
    expect((await codex.row()).codex_profile).toBeUndefined();
    const opencode = await setup();
    await opencode.reconfigure({ agent_type: "codex", opencode_profile: null, codex_profile: "work", model: "gpt-x", target_device_id: "laptop" });
    const r = await opencode.row();
    expect(r).toMatchObject({ agent_type: "codex", codex_profile: "work", codex_profile_model: "gpt-x", model: "gpt-x" });
    expect(r.opencode_profile).toBeUndefined();
    expect(r.opencode_profile_model).toBeUndefined();
  });

  test("OpenCode on a profile to Claude on a provider profile: the mirror", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ agent_type: "claude_code", opencode_profile: null, claude_profile: "zai", model: "glm-5.4", target_device_id: "laptop" });
    const r = await row();
    expect(r).toMatchObject({ agent_type: "claude_code", claude_profile: "zai", claude_profile_model: "glm-5.4", model: "glm-5.4" });
    expect(r.opencode_profile).toBeUndefined();
  });

  test("a null on every side clears every profile", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ agent_type: "claude_code", opencode_profile: null, codex_profile: null, claude_profile: null, model: "default", target_device_id: "laptop" });
    const r = await row();
    expect(r.opencode_profile).toBeUndefined();
    expect(r.codex_profile).toBeUndefined();
    expect(r.claude_profile).toBeUndefined();
    expect(r.model).toBeUndefined();
  });

  test("a profile that belongs to the agent the call did not switch to is still refused, and nothing is written", async () => {
    const { reconfigure, row } = await setup(CLAUDE_CREATE);
    const before = await row();
    await expect(reconfigure({ claude_profile: null, opencode_profile: "go", model: "go/kimi-x", target_device_id: "laptop" })).rejects.toThrow("only applies to OpenCode");
    await expect(reconfigure({ agent_type: "opencode", opencode_profile: null, claude_profile: "zai", model: "glm-5.4", target_device_id: "laptop" })).rejects.toThrow("only applies to Claude");
    expect(await row()).toEqual(before);
  });

  test("a machine that cannot restart the picked profile still refuses the switch, and nothing is written", async () => {
    const { reconfigure, row } = await setup(CLAUDE_CREATE);
    const before = await row();
    await expect(reconfigure({ agent_type: "opencode", claude_profile: null, opencode_profile: "go", model: "go/kimi-x", target_device_id: "old" })).rejects.toThrow("Update codecast");
    await expect(reconfigure({ agent_type: "opencode", claude_profile: null, opencode_profile: "go", model: "go/kimi-x", target_device_id: "desktop" })).rejects.toThrow("no OpenCode profile");
    expect(await row()).toEqual(before);
  });
});
