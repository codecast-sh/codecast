// The work queue's moves, restarts and resumes (workQueue.ts startQueuedOn,
// startQueuedForResume): each starts a queued row once, where it was sent,
// and never writes a kill or a resume.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { canDaemonSeePendingMessage, enqueuePendingMessage } from "./pendingMessages";
import type { Id } from "./_generated/dataModel";
import { GB, TOKEN, world, type MachineSpec } from "./workQueue.testkit";

setDefaultTimeout(60_000);

describe("a reconfigure keeps the pin", () => {
  test("a row pinned to one machine still starts there after a model change", async () => {
    const w = await world({ machines: [{ id: "macA", free: 2 * GB }, { id: "macB", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a, { targetDeviceId: "macA" });
    await w.asUser.mutation(api.conversations.reconfigureSession, { conversation_id: a, model: "opus" });
    const r = await w.row(a);
    expect(r.start_queue.device).toBe("macA");
    expect(r.start_queue.start.targetDeviceId).toBe("macA");
    await w.setMachine("macB", { free: 40 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([]);
    await w.setMachine("macA", { free: 30 * GB });
    await w.drain();
    expect(await w.starts()).toEqual([{ conversation: a, device: "macA" }]);
    expect((await w.startArgs())[0].model).toBe("opus");
  });

  test("a real device in a reconfigure re-pins", async () => {
    const w = await world({ machines: [{ id: "macA", free: 2 * GB }, { id: "macB", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a, { targetDeviceId: "macA" });
    await w.asUser.mutation(api.conversations.reconfigureSession, { conversation_id: a, target_device_id: "macB" });
    expect((await w.row(a)).start_queue.device).toBe("macB");
  });
});

describe("moving a queued row starts it there, never resumes it", () => {
  const commands = (w: any, name: string) => w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === name));
  async function queuedWithMessage(machines: MachineSpec[]) {
    const w = await world({ machines });
    const a = await w.conv("a");
    await w.start(a);
    await w.t.run(async (ctx) => enqueuePendingMessage(ctx, await ctx.db.get(a), w.user, { content: "brief" }));
    return { w, a };
  }
  async function expectStartedOn(w: any, a: Id<"conversations">, device: string) {
    expect(await w.starts()).toEqual([{ conversation: a, device }]);
    expect(await commands(w, "resume_session")).toEqual([]);
    expect(await commands(w, "move_to_device")).toEqual([]);
    const r = await w.row(a);
    expect(r.start_queue_key).toBeUndefined();
    expect(r.start_queue).toBeUndefined();
    const deliverable = await w.t.run(async (ctx: any) => {
      const conv = await ctx.db.get(a);
      return (await ctx.db.query("pending_messages").collect()).filter((m: any) => canDaemonSeePendingMessage(m, conv, w.user, device)).map((m: any) => m.content);
    });
    expect(deliverable).toEqual(["brief"]);
    const stamped = await w.t.run(async (ctx: any) => (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === device).queue_started_at);
    expect(stamped).toBeGreaterThan(0);
  }

  test("Run here (reassignToDevice) on a full machine", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "mini", free: 2 * GB }]);
    const res = await w.asUser.mutation(api.devices.reassignToDevice, { conversation_id: a, device_id: "mini", request_id: "req-1" });
    expect(res.device_id).toBe("mini");
    await expectStartedOn(w, a, "mini");
    // The move's request id rides the start: a replay answers from it and moves nothing again.
    await w.asUser.mutation(api.devices.reassignToDevice, { conversation_id: a, device_id: "mini", request_id: "req-1" });
    expect(await w.starts()).toHaveLength(1);
    expect(await commands(w, "resume_session")).toEqual([]);
  });

  test("the web's Run here through sessionMigrations.runHere", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "mini", free: 2 * GB }]);
    await w.asUser.mutation(api.sessionMigrations.runHere, { conversation_id: a, device_id: "mini" });
    await expectStartedOn(w, a, "mini");
  });

  test("a reparent (cast pull)", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "mini", free: 2 * GB }]);
    await w.asUser.mutation(api.devices.reparentSessionToDevice, { session_id: a, device_id: "mini" });
    await expectStartedOn(w, a, "mini");
  });

  test("move to a remote box (moveToRemote)", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "box", free: 2 * GB }]);
    await w.t.run(async (ctx) => {
      const box = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "box")!;
      await ctx.db.patch(box._id, { is_remote: true });
    });
    const res = await w.asUser.mutation(api.devices.moveToRemote, { conversation_id: a, to_device_id: "box" });
    expect(res).toMatchObject({ source: null, dest: "box" });
    await expectStartedOn(w, a, "box");
  });

  test("cast remote move (moveSessionToDevice) starts in the folder it names", async () => {
    const { w, a } = await queuedWithMessage([{ id: "mac", free: 2 * GB }, { id: "box", roots: ["/home/u/repo"], free: 2 * GB }]);
    await w.t.mutation(api.devices.moveSessionToDevice, { api_token: TOKEN, conversation_id: a, owner_device_id: "box", project_path: "/home/u/repo" });
    await expectStartedOn(w, a, "box");
    expect((await w.startArgs())[0].project_path).toBe("/home/u/repo");
  });
});

describe("a restart, repair or resume of a queued row starts it and never resumes it", () => {
  const cmds = (w: any, name: string) => w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === name));
  async function queued(machines: MachineSpec[] = [{ id: "mac", free: 2 * GB }, { id: "mini", free: 6 * GB }], pin?: string) {
    const w = await world({ machines });
    const a = await w.conv("a");
    await w.start(a, pin ? { targetDeviceId: pin } : {});
    return { w, a };
  }
  async function expectOneStart(w: any, a: Id<"conversations">, device: string) {
    expect(await w.starts()).toEqual([{ conversation: a, device }]);
    expect(await cmds(w, "resume_session")).toEqual([]);
    expect(await cmds(w, "kill_session")).toEqual([]);
    const r = await w.row(a);
    expect(r.start_queue_key).toBeUndefined();
    expect(r.start_queue).toBeUndefined();
  }

  test("the header's Restart (restartSession) starts it on the freest able machine", async () => {
    const { w, a } = await queued();
    await w.asUser.mutation(api.conversations.restartSession, { conversation_id: a, request_id: "r-1" });
    await expectOneStart(w, a, "mini");
    // A replayed click starts nothing more.
    await w.asUser.mutation(api.conversations.restartSession, { conversation_id: a, request_id: "r-1" });
    expect(await w.starts()).toHaveLength(1);
  });

  test("Repair (repairSession) on a pinned row starts it on its pin", async () => {
    const { w, a } = await queued(undefined, "mac");
    await w.asUser.mutation(api.conversations.repairSession, { conversation_id: a });
    await expectOneStart(w, a, "mac");
  });

  test("cast restart (cliRestartSession)", async () => {
    const { w, a } = await queued();
    await w.t.mutation(api.conversations.cliRestartSession, { session: String(a), api_token: TOKEN });
    await expectOneStart(w, a, "mini");
  });

  test("cast resume --tmux (cliResumeSession)", async () => {
    const { w, a } = await queued();
    await w.t.mutation(api.conversations.cliResumeSession, { session: String(a), api_token: TOKEN });
    await expectOneStart(w, a, "mini");
  });

  test("a foreground cast resume is refused and starts nothing", async () => {
    const { w, a } = await queued();
    expect(await w.t.query(api.devices.getConversationOwner, { api_token: TOKEN, conversation_id: a })).toMatchObject({ start_queued: true });
    await expect(w.t.mutation(api.devices.moveSessionToDevice, { api_token: TOKEN, conversation_id: a, owner_device_id: "mac", project_path: "/repo", resume: false }))
      .rejects.toThrow("waiting in the work queue");
    expect(await w.starts()).toEqual([]);
    expect(await cmds(w, "resume_session")).toEqual([]);
    expect((await w.row(a)).start_queue_key).toBeDefined();
  });

  test("a project switch on a queued row writes no kill", async () => {
    const { w, a } = await queued([{ id: "mac", roots: ["/repo", "/other"], free: 2 * GB }]);
    await w.asUser.mutation(api.conversations.switchSessionProject, { conversation_id: a, project_path: "/other" });
    await w.asUser.mutation(api.dispatch.dispatch, { action: "switchProject", args: [a, "/other/app"] });
    expect(await cmds(w, "kill_session")).toEqual([]);
    expect((await w.row(a)).start_queue_key).toBeDefined();
  });
});

describe("a folder move of a queued row", () => {
  test("starts it once, in the new folder, on the machine that holds it", async () => {
    const w = await world({ machines: [{ id: "mac", roots: ["/repo"], free: 2 * GB }, { id: "mini", roots: ["/other"], free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a);
    const { performFolderMove } = await import("./lib/folderMove");
    await w.t.run(async (ctx) => { await performFolderMove(ctx as any, (await ctx.db.get(a))!, { dir: "/other/app", git_root: "/other" }, null, w.user); });
    expect(await w.starts()).toEqual([{ conversation: a, device: "mini" }]);
    expect((await w.startArgs())[0].project_path).toBe("/other/app");
    const cmds = await w.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).map((c: any) => c.command));
    expect(cmds).toEqual(["start_session"]);
    expect((await w.row(a)).start_queue_key).toBeUndefined();
  });

  test("a restart without a new folder keeps the stored one (an isolated start's own path)", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const a = await w.conv("a");
    await w.start(a, { projectPath: "/repo/.codecast/worktrees/w1", isolated: true });
    await w.asUser.mutation(api.conversations.restartSession, { conversation_id: a });
    expect((await w.startArgs())[0].project_path).toBe("/repo/.codecast/worktrees/w1");
  });
});
