// A blank Codex session whose row already exists: reconfigureSession takes the
// Codex profile and the profile's own model id (or null, back to the machine's
// own login) and runs the refusal a create under the profile gets.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const PATH = "/Users/me/app";
const PROFILES = [{ id: "work", models: [{ id: "gpt-x" }] }, { id: "personal", models: [{ id: "gpt-y" }] }];
const CLAUDE_PROFILES = [{ id: "zai", models: [{ id: "glm-5.4", aliases: [] }] }];

type Create = Record<string, unknown>;
const CODEX_CREATE: Create = { agent_type: "codex", codex_profile: "work", model: "gpt-x" };

async function setup(create: Create = CODEX_CREATE) {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    for (const [device_id, codex_profiles, claude_profiles] of [
      ["laptop", { hash: "a", collected_at: 1, can_launch: true, live_profile: true, profiles: PROFILES }, { hash: "c", collected_at: 1, can_launch: true, live_profile: true, profiles: CLAUDE_PROFILES }],
      ["old", { hash: "b", collected_at: 1, profiles: PROFILES }, undefined],
      ["desktop", undefined, undefined],
    ] as const) {
      await ctx.db.insert("devices", {
        user_id: user, device_id, label: device_id, platform: "darwin", last_seen: now,
        local_project_roots: [PATH], ...(codex_profiles ? { codex_profiles: codex_profiles as any } : {}),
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

describe("reconfigureSession with a Codex profile", () => {
  test("moves a session created on one profile to another, with the new profile's own model", async () => {
    const { reconfigure, row } = await setup();
    expect(await row()).toMatchObject({ codex_profile: "work", codex_profile_model: "gpt-x" });
    await reconfigure({ codex_profile: "personal", model: "gpt-y", target_device_id: "laptop" });
    expect(await row()).toMatchObject({ codex_profile: "personal", codex_profile_model: "gpt-y", model: "gpt-y" });
  });

  test("a profile with no model of its own leaves the profile's default", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ codex_profile: "personal", model: "default", target_device_id: "laptop" });
    const r = await row();
    expect(r.codex_profile).toBe("personal");
    expect(r.codex_profile_model).toBeUndefined();
    expect(r.model).toBeUndefined();
  });

  test("null goes back to the machine's own login", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ codex_profile: null, model: "default", target_device_id: "laptop" });
    const r = await row();
    expect(r.codex_profile).toBeUndefined();
    expect(r.codex_profile_model).toBeUndefined();
  });

  test("a model the profile does not list, a profile the machine lacks, or a machine that cannot launch one is refused and nothing is written", async () => {
    const { reconfigure, row } = await setup();
    const before = await row();
    await expect(reconfigure({ codex_profile: "personal", model: "gpt-x", target_device_id: "laptop" })).rejects.toThrow("has no");
    await expect(reconfigure({ codex_profile: "nope", target_device_id: "laptop" })).rejects.toThrow("no Codex profile");
    await expect(reconfigure({ codex_profile: "personal", model: "gpt-y", target_device_id: "desktop" })).rejects.toThrow("no Codex profile");
    await expect(reconfigure({ codex_profile: "personal", model: "gpt-y", target_device_id: "old" })).rejects.toThrow("Update codecast");
    expect(await row()).toEqual(before);
  });

  test("a non-Codex session refuses a Codex profile, and two profiles at once are refused", async () => {
    const { reconfigure, row } = await setup();
    const before = await row();
    await expect(reconfigure({ agent_type: "claude_code", codex_profile: "personal", model: "gpt-y", target_device_id: "laptop" })).rejects.toThrow("only applies to Codex");
    await expect(reconfigure({ codex_profile: "personal", claude_profile: "zai" })).rejects.toThrow("one profile at a time");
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
    await expect(asGuest.mutation(api.conversations.reconfigureSession, { conversation_id: before._id, codex_profile: null, model: "default" } as any)).rejects.toThrow("Only the session's runner can pick its Codex profile");
    expect(await row()).toEqual(before);
  });
});

// The picker switches the agent and picks a profile on the new one before the create's echo:
// one call carries the new agent's profile and a null that clears the one left.
describe("reconfigureSession switching agent and picking a profile in one call", () => {
  const CLAUDE_CREATE: Create = { agent_type: "claude_code", claude_profile: "zai", model: "glm-5.4" };

  test("Claude on a provider profile to Codex on a profile: the switch and the pick both land", async () => {
    const { reconfigure, row } = await setup(CLAUDE_CREATE);
    expect(await row()).toMatchObject({ agent_type: "claude_code", claude_profile: "zai" });
    await reconfigure({ agent_type: "codex", claude_profile: null, codex_profile: "work", model: "gpt-x", target_device_id: "laptop" });
    const r = await row();
    expect(r).toMatchObject({ agent_type: "codex", codex_profile: "work", codex_profile_model: "gpt-x", model: "gpt-x" });
    expect(r.claude_profile).toBeUndefined();
    expect(r.claude_profile_model).toBeUndefined();
  });

  test("Codex on a profile to Claude on a provider profile: the mirror", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ agent_type: "claude_code", codex_profile: null, claude_profile: "zai", model: "glm-5.4", target_device_id: "laptop" });
    const r = await row();
    expect(r).toMatchObject({ agent_type: "claude_code", claude_profile: "zai", claude_profile_model: "glm-5.4", model: "glm-5.4" });
    expect(r.codex_profile).toBeUndefined();
    expect(r.codex_profile_model).toBeUndefined();
  });

  test("a null on both sides clears both profiles", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ agent_type: "claude_code", codex_profile: null, claude_profile: null, model: "default", target_device_id: "laptop" });
    const r = await row();
    expect(r.codex_profile).toBeUndefined();
    expect(r.claude_profile).toBeUndefined();
    expect(r.model).toBeUndefined();
  });

  test("a profile that belongs to the agent the call did not switch to is still refused, and nothing is written", async () => {
    const { reconfigure, row } = await setup(CLAUDE_CREATE);
    const before = await row();
    // The pick is for Codex but the call stays on Claude, and the mirror.
    await expect(reconfigure({ claude_profile: null, codex_profile: "work", model: "gpt-x", target_device_id: "laptop" })).rejects.toThrow("only applies to Codex");
    await expect(reconfigure({ agent_type: "codex", codex_profile: null, claude_profile: "zai", model: "glm-5.4", target_device_id: "laptop" })).rejects.toThrow("only applies to Claude");
    expect(await row()).toEqual(before);
  });

  test("two profile ids are refused whichever agent the call switches to", async () => {
    const { reconfigure, row } = await setup(CLAUDE_CREATE);
    const before = await row();
    await expect(reconfigure({ agent_type: "codex", claude_profile: "zai", codex_profile: "work", model: "gpt-x" })).rejects.toThrow("one profile at a time");
    expect(await row()).toEqual(before);
  });

  test("a machine that cannot restart the picked profile still refuses the switch, and nothing is written", async () => {
    const { reconfigure, row } = await setup(CLAUDE_CREATE);
    const before = await row();
    await expect(reconfigure({ agent_type: "codex", claude_profile: null, codex_profile: "work", model: "gpt-x", target_device_id: "old" })).rejects.toThrow("Update codecast");
    await expect(reconfigure({ agent_type: "codex", claude_profile: null, codex_profile: "work", model: "gpt-x", target_device_id: "desktop" })).rejects.toThrow("no Codex profile");
    expect(await row()).toEqual(before);
  });

  test("a co-owner's call naming both profiles is refused as a call for both agents", async () => {
    const { t, user, row } = await setup(CLAUDE_CREATE);
    const before = await row();
    const guest = await t.run(async (ctx) => {
      const guest = await ctx.db.insert("users", { name: "Co-owner" });
      await ctx.db.insert("session_owners", { conversation_id: before._id, user_id: guest, added_by: user, added_at: Date.now() });
      return guest;
    });
    const asGuest = t.withIdentity({ subject: `${guest}|session` });
    await expect(asGuest.mutation(api.conversations.reconfigureSession, { conversation_id: before._id, agent_type: "codex", claude_profile: null, codex_profile: "work", model: "gpt-x" } as any)).rejects.toThrow("Claude or Codex profile");
    expect(await row()).toEqual(before);
  });
});
