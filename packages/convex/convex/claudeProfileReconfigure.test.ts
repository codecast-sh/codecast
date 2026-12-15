// The new-session picker's choice on a blank session whose row already exists:
// reconfigureSession takes the Claude provider profile and the profile's own
// model id, or null to go back to the default account.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const PATH = "/Users/me/app";
const PROFILES = [{ id: "claude-go", models: [{ id: "glm-5.4", aliases: [] }, { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", aliases: ["opus" as const] }] }];

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    for (const [device_id, claude_profiles] of [
      ["laptop", { hash: "a", collected_at: 1, can_launch: true, live_profile: true, profiles: PROFILES }],
      // A daemon from before a profile could change after launch: it launches under one but keeps what it first heard.
      ["legacy", { hash: "l", collected_at: 1, can_launch: true, profiles: PROFILES }],
      ["desktop", undefined],
    ] as const) {
      await ctx.db.insert("devices", {
        user_id: user, device_id, label: device_id, platform: "darwin", last_seen: now,
        local_project_roots: [PATH], ...(claude_profiles ? { claude_profiles: claude_profiles as any } : {}),
      });
    }
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  const convId = await authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: "stub-1", agent_type: "claude_code", project_path: PATH, git_root: PATH, target_device_id: "laptop", model: "opus" }],
  }) as any;
  const row = () => t.run(async (ctx) => (await ctx.db.query("conversations").first())!);
  const reconfigure = (args: Record<string, unknown>) => authed.mutation(api.conversations.reconfigureSession, { conversation_id: (convId?.conversation_id ?? convId) as any, ...args } as any);
  const lastStart = () => t.run(async (ctx) => {
    const starts = (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "start_session");
    const last = starts[starts.length - 1];
    return last && { device: last.target_device_id, args: JSON.parse(last.args!) };
  });
  const meta = () => authed.query(api.conversations.getConversationWithMeta, { conversation_id: (convId?.conversation_id ?? convId) as any }) as Promise<any>;
  return { t, user, reconfigure, row, lastStart, meta };
}

describe("reconfigureSession with a Claude provider profile", () => {
  test("a profile and its model id are stored and sent to the machine that reported them", async () => {
    const { reconfigure, row, lastStart } = await setup();
    await reconfigure({ claude_profile: "claude-go", model: "kimi-k3.1-pro", target_device_id: "laptop" });
    expect(await row()).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "kimi-k3.1-pro", model: "kimi-k3.1-pro" });
    const start = await lastStart();
    expect(start.device).toBe("laptop");
    expect(start.args.claude_profile).toBe("claude-go");
  });

  test("a profile with no model leaves the profile's own default", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ claude_profile: "claude-go", model: "default", target_device_id: "laptop" });
    const r = await row();
    expect(r.claude_profile).toBe("claude-go");
    expect(r.claude_profile_model).toBeUndefined();
  });

  test("null goes back to the default account and a catalog model", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" });
    await reconfigure({ claude_profile: null, model: "sonnet", target_device_id: "laptop" });
    const r = await row();
    expect(r.claude_profile).toBeUndefined();
    expect(r.claude_profile_model).toBeUndefined();
    expect(r.model).toBe("claude-sonnet");
  });

  test("a model the profile does not list, or a machine without the profile, is refused and nothing is written", async () => {
    const { reconfigure, row } = await setup();
    const before = await row();
    await expect(reconfigure({ claude_profile: "claude-go", model: "gpt-9", target_device_id: "laptop" })).rejects.toThrow("has no");
    await expect(reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "desktop" })).rejects.toThrow("no Claude provider profile");
    await expect(reconfigure({ claude_profile: "nope", target_device_id: "laptop" })).rejects.toThrow("no Claude provider profile");
    expect(await row()).toEqual(before);
  });

  test("the owner's conversation read carries the profile, and an explicit null once it is cleared", async () => {
    const { reconfigure, meta } = await setup();
    expect((await meta()).claude_profile).toBeNull();
    await reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" });
    expect(await meta()).toMatchObject({ claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    await reconfigure({ claude_profile: null, model: "sonnet", target_device_id: "laptop" });
    const cleared = await meta();
    expect(cleared.claude_profile).toBeNull();
    expect(cleared.claude_profile_model).toBeNull();
  });

  test("a co-owner may not pick or clear the runner's profile, and nothing is written", async () => {
    const { t, user, reconfigure, row } = await setup();
    await reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" });
    const before = await row();
    const guest = await t.run(async (ctx) => {
      const guest = await ctx.db.insert("users", { name: "Co-owner" });
      await ctx.db.insert("session_owners", { conversation_id: before._id, user_id: guest, added_by: user, added_at: Date.now() });
      return guest;
    });
    const asGuest = t.withIdentity({ subject: `${guest}|session` });
    const call = (args: Record<string, unknown>) => asGuest.mutation(api.conversations.reconfigureSession, { conversation_id: before._id, ...args } as any);
    await expect(call({ claude_profile: null, model: "sonnet" })).rejects.toThrow("Only the session's runner can pick its Claude profile");
    await expect(call({ claude_profile: "claude-go", model: "kimi-k3.1-pro" })).rejects.toThrow("Only the session's runner");
    expect(await row()).toEqual(before);
  });

  test("a pick or a clear on a session that already launched is refused on a machine that cannot follow the change", async () => {
    const { reconfigure, row } = await setup();
    const before = await row();
    await expect(reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "legacy" })).rejects.toThrow("Update codecast on this machine to change a session's Claude provider profile");
    expect(await row()).toEqual(before);
    // The same pick on a machine that reads the row goes through, and then so does the way back there.
    await reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" });
    // A session first created under a profile on the legacy machine can still launch, but not be cleared.
    await reconfigure({ claude_profile: null, model: "sonnet", target_device_id: "laptop" });
  });

  test("a machine switch that drops the profile is not held up by the new machine's daemon", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" });
    // The desktop never launched the session, so it has no stale answer to keep: nothing to update there.
    await reconfigure({ claude_profile: null, model: "default", target_device_id: "desktop" });
    expect((await row()).claude_profile).toBeUndefined();
  });

  test("a profiled session moved to a machine whose daemon cannot follow it is refused, with the profile kept", async () => {
    const { reconfigure, row } = await setup();
    await reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" });
    const before = await row();
    // No claude_profile in the call: the row keeps it, and the legacy machine would resume it on the default account.
    await expect(reconfigure({ target_device_id: "legacy" })).rejects.toThrow("Update codecast on that machine to move a session under a Claude provider profile");
    expect(await row()).toEqual(before);
    // A machine that reads the row from the server takes it.
    await reconfigure({ target_device_id: "laptop" });
  });

  test("a profiled row that no machine owns is not moved by a reconfigure that names a machine", async () => {
    const { t, reconfigure, row } = await setup();
    await reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" });
    // Never launched (or unparked): there is no machine it moves from, and its start carries the profile.
    await t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("conversations").first())!._id, { owner_device_id: undefined }); });
    await reconfigure({ effort: "high", target_device_id: "legacy" });
    expect((await row()).claude_profile).toBe("claude-go");
  });

  test("a clear is refused on the legacy machine, and an unchanged profile is not a change", async () => {
    const { t, reconfigure, row } = await setup();
    await t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("conversations").first())!._id, { claude_profile: "claude-go", owner_device_id: "legacy" }); });
    const before = await row();
    await expect(reconfigure({ claude_profile: null, model: "sonnet", target_device_id: "legacy" })).rejects.toThrow("Update codecast on this machine");
    expect(await row()).toEqual(before);
    // Naming the profile it already has changes nothing, so an older daemon may take it.
    await reconfigure({ claude_profile: "claude-go", target_device_id: "legacy" });
    expect((await row()).claude_profile).toBe("claude-go");
  });

  test("a session with messages is refused a profile pick or clear: switching is for blank sessions only", async () => {
    const { t, reconfigure, row } = await setup();
    await t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("conversations").first())!._id, { message_count: 1 }); });
    const before = await row();
    // A pick from a row with no profile, then (after a profile is on it) a clear.
    await expect(reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" })).rejects.toThrow("Cannot reconfigure session with messages");
    expect(await row()).toEqual(before);
    await t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("conversations").first())!._id, { claude_profile: "claude-go" }); });
    const withProfile = await row();
    await expect(reconfigure({ claude_profile: null, model: "sonnet", target_device_id: "laptop" })).rejects.toThrow("Cannot reconfigure session with messages");
    expect(await row()).toEqual(withProfile);
  });

  test("a blank session switched to another agent keeps the profile on its row, and switching back relaunches under it", async () => {
    const { reconfigure, row, lastStart } = await setup();
    await reconfigure({ claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" });
    await reconfigure({ agent_type: "codex", target_device_id: "laptop" });
    expect(await row()).toMatchObject({ agent_type: "codex", claude_profile: "claude-go", claude_profile_model: "glm-5.4" });
    expect((await lastStart()).args.claude_profile).toBeUndefined();
    await reconfigure({ agent_type: "claude_code", target_device_id: "laptop" });
    expect((await lastStart()).args).toMatchObject({ claude_profile: "claude-go" });
  });

  test("a profile on another agent is refused", async () => {
    const { reconfigure } = await setup();
    await expect(reconfigure({ agent_type: "codex", claude_profile: "claude-go", target_device_id: "laptop" })).rejects.toThrow("only applies to Claude Code");
  });
});
