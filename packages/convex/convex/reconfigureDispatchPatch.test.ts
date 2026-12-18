// ct-112323: the web paints a reconfigureSession in the command's own draft, so
// the dispatch carries the row's new folder and profile as patches beside the
// command. reconfigureSession reads the row as it was before the call (the
// profile check, the folder change), so those fields reach the row only through
// the command: a refusal then writes nothing, and the checks see the real row.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const PATH = "/Users/me/app";
const OTHER = "/Users/me/other";
const PROFILES = [{ id: "claude-go", models: [{ id: "glm-5.4", aliases: [] }] }];

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "U" });
    for (const [device_id, claude_profiles] of [
      ["laptop", { hash: "a", collected_at: 1, can_launch: true, live_profile: true, profiles: PROFILES }],
      ["desktop", undefined],
    ] as const) {
      await ctx.db.insert("devices", {
        user_id: user, device_id, label: device_id, platform: "darwin", last_seen: Date.now(),
        local_project_roots: [PATH, OTHER], ...(claude_profiles ? { claude_profiles: claude_profiles as any } : {}),
      });
    }
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  const created = await authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: "stub-1", agent_type: "claude_code", project_path: PATH, git_root: PATH, target_device_id: "laptop" }],
  }) as any;
  const id = (created?.conversation_id ?? created) as string;
  const row = () => t.run(async (ctx) => (await ctx.db.query("conversations").first())!);
  // What the web sends: the command, and its draft's paint of the same row as patches.
  const send = (extra: Record<string, unknown>, paint: Record<string, unknown>) => authed.mutation(api.dispatch.dispatch, {
    action: "convCommand",
    args: [id, "reconfigureSession", extra],
    patches: { conversations: { [id]: paint } },
  });
  return { t, id, row, send };
}

describe("a reconfigureSession dispatch with its paint as patches", () => {
  test("a profile the target machine lacks is still refused, and nothing is written", async () => {
    const { row, send } = await setup();
    const before = await row();
    await expect(send(
      { claude_profile: "claude-go", model: "glm-5.4", target_device_id: "desktop" },
      { claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" },
    )).rejects.toThrow("no Claude provider profile");
    expect(await row()).toEqual(before);
  });

  test("a refused folder switch leaves the old folder on the row", async () => {
    const { t, id, row, send } = await setup();
    await t.run(async (ctx) => { await ctx.db.patch(id as any, { message_count: 3 }); });
    await expect(send({ project_path: OTHER, git_root: OTHER, target_device_id: "laptop" }, { project_path: OTHER, git_root: OTHER })).rejects.toThrow("Cannot reconfigure");
    expect((await row()).project_path).toBe(PATH);
  });

  test("an accepted switch lands the folder and the profile through the command", async () => {
    const { row, send } = await setup();
    await send(
      { project_path: OTHER, git_root: OTHER, claude_profile: "claude-go", model: "glm-5.4", target_device_id: "laptop" },
      { project_path: OTHER, git_root: OTHER, claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" },
    );
    expect(await row()).toMatchObject({ project_path: OTHER, git_root: OTHER, claude_profile: "claude-go", claude_profile_model: "glm-5.4", model: "glm-5.4" });
  });

  test("a row placed on the cloud host refuses another folder, as the command reads the row before the call", async () => {
    const { t, id, row, send } = await setup();
    const wt = "/home/ubuntu/work/app/.codecast/worktrees/cloud-1";
    await t.run(async (ctx) => {
      const me = (await ctx.db.query("users").first())!._id;
      await ctx.db.insert("devices", { user_id: me, device_id: "host", label: "Linux", platform: "linux", is_remote: true, last_seen: 0, local_project_roots: ["/home/ubuntu/work/app"] } as any);
      await ctx.db.patch(id as any, { owner_device_id: "host", project_path: wt, git_root: wt, worktree_path: wt });
    });
    await expect(send({ project_path: OTHER, git_root: OTHER, cloud_device_id: "host" }, { project_path: OTHER, git_root: OTHER })).rejects.toThrow("already placed on the host");
    expect((await row()).project_path).toBe(wt);
  });

  test("other fields the draft painted still land as patches", async () => {
    const { row, send } = await setup();
    await send({ project_path: OTHER, git_root: OTHER, target_device_id: "laptop" }, { project_path: OTHER, git_root: OTHER, title: "Renamed" });
    expect(await row()).toMatchObject({ project_path: OTHER, title: "Renamed" });
  });
});
