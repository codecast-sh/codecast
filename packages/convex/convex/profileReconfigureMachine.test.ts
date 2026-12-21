// A session whose create still waits in the work queue, with the machine picker left on its default
// (target_picked false), has no owner and is pinned to no machine (start_queue.device null). A profile
// picked on it in flight is checked on the machine the create named (start_queue.start.targetDeviceId)
// and pins the queued start there, so the queue cannot place it on a machine without the profile.
// Leaving a profile pins nothing.

import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { GB, world } from "./workQueue.testkit";

const PATH = "/repo";
const LAUNCHABLE = (id: string, model: string, extra: Record<string, unknown> = {}) => ({
  hash: id, collected_at: 1, can_launch: true, live_profile: true, profiles: [{ id, models: [{ id: model, ...extra }] }],
});

const AGENTS = [
  { agent_type: "claude_code", field: "claude_profile", profile: "claude-go", model: "glm-5.4", label: "Claude" },
  { agent_type: "codex", field: "codex_profile", profile: "work", model: "gpt-x", label: "Codex" },
  { agent_type: "opencode", field: "opencode_profile", profile: "go", model: "go/kimi-x", label: "OpenCode" },
] as const;

/** A blank session created the way the web composer does with the picker untouched. The only machine has no room, so it stays queued. */
async function setup(agent_type: string, hasProfiles = true, machines: { id: string; free: number }[] = [{ id: "laptop", free: 2 * GB }]) {
  const w = await world({ machines });
  if (hasProfiles) {
    await w.t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").collect()).find((x) => x.device_id === "laptop")!;
      await ctx.db.patch(d._id, {
        claude_profiles: LAUNCHABLE("claude-go", "glm-5.4", { aliases: [] }) as any,
        codex_profiles: LAUNCHABLE("work", "gpt-x") as any,
        opencode_profiles: LAUNCHABLE("go", "go/kimi-x") as any,
      });
    });
  }
  const id = await w.asUser.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ agent_type, project_path: PATH, git_root: PATH, target_device_id: "laptop", target_picked: false }],
  }) as any;
  const reconfigure = (args: Record<string, unknown>) => w.asUser.mutation(api.conversations.reconfigureSession, { conversation_id: id, ...args } as any);
  /** Where the queue pins the start, and the machine its create named. */
  const pin = async () => {
    const q = (await w.row(id)).start_queue;
    return { device: q.device, target: q.start.targetDeviceId };
  };
  return { ...w, id, reconfigure, pin };
}

describe("an in-flight profile pick on a row still in the work queue", () => {
  for (const a of AGENTS) {
    test(`${a.label}: checked on the create's machine, and the queued start is pinned to it`, async () => {
      const w = await setup(a.agent_type);
      expect((await w.row(w.id)).owner_device_id).toBeUndefined();
      expect(await w.pin()).toEqual({ device: null, target: "laptop" });
      await w.reconfigure({ agent_type: a.agent_type, [a.field]: a.profile, model: a.model });
      expect(await w.row(w.id)).toMatchObject({ [a.field]: a.profile });
      expect(await w.pin()).toEqual({ device: "laptop", target: "laptop" });
      expect(await w.starts()).toEqual([]);
    });
  }

  test("leaving the profile leaves the queued start where it was", async () => {
    const w = await setup("claude_code");
    await w.t.run((ctx) => ctx.db.patch(w.id, { claude_profile: "claude-go" } as any));
    await w.reconfigure({ agent_type: "claude_code", claude_profile: null, model: "default" });
    expect((await w.row(w.id)).claude_profile).toBeUndefined();
    expect(await w.pin()).toEqual({ device: null, target: "laptop" });
    expect(await w.starts()).toEqual([]);
  });

  test("two full machines: the pick pins the start to the create's machine, so freeing the other one starts nothing there", async () => {
    const w = await setup("claude_code", true, [{ id: "laptop", free: 2 * GB }, { id: "desk", free: 2 * GB }]);
    await w.reconfigure({ agent_type: "claude_code", claude_profile: "claude-go", model: "glm-5.4" });
    await w.setMachine("desk", { free: 32 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([]);
    expect((await w.row(w.id)).session_error).toBeUndefined();
    expect((await w.row(w.id)).start_queue).toBeDefined();
    await w.setMachine("laptop", { free: 32 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([{ conversation: w.id, device: "laptop" }]);
    expect((await w.row(w.id)).session_error).toBeUndefined();
  });

  test("a queued row that also has an owner is pinned to the machine the check ran on", async () => {
    const w = await setup("claude_code", true, [{ id: "laptop", free: 2 * GB }, { id: "desk", free: 2 * GB }]);
    await w.t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").collect()).find((x) => x.device_id === "desk")!;
      await ctx.db.patch(d._id, { claude_profiles: LAUNCHABLE("claude-go", "glm-5.4", { aliases: [] }) as any });
      await ctx.db.patch(w.id, { owner_device_id: "desk" } as any);
    });
    await w.reconfigure({ agent_type: "claude_code", claude_profile: "claude-go", model: "glm-5.4" });
    expect(await w.pin()).toEqual({ device: "desk", target: "desk" });
  });

  test("a create machine without the profile still refuses the pick", async () => {
    const w = await setup("claude_code", false);
    const before = await w.row(w.id);
    await expect(w.reconfigure({ agent_type: "claude_code", claude_profile: "claude-go", model: "glm-5.4" })).rejects.toThrow(/no Claude provider profile/);
    expect(await w.row(w.id)).toEqual(before);
  });
});
