// Workers and stations that wait in the fleet queue for a machine reserved for its records: which of them a drain turns
// away, and that the ones behind them start in the same drain.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { api } from "./_generated/api";
import { drainFleet } from "./subagentFleet";
import { PATH, setup, TOKEN } from "./recordsMachines.testkit";

describe("workers waiting in the fleet queue", () => {
  type Waiting = { device?: string; slotDevice?: string; at: number; owner?: string; start?: Record<string, unknown> };
  /** File `id` as a worker of `parent` waiting for its one slot, in the order of `at`. */
  const wait = (t: any, parent: any, id: any, w: Waiting) => t.run((ctx: any) => ctx.db.patch(id, {
    owner_device_id: w.owner, parent_conversation_id: parent, subagent_slot: "queued", subagent_slot_at: w.at, subagent_caps: { per_session: 1 }, subagent_slot_device: w.slotDevice ?? w.device,
    subagent_queued_start: { agentType: "claude", projectPath: PATH, targetDeviceId: w.device ?? null, createdAt: w.at, ...w.start },
  }));
  const drain = (t: any, user: any): Promise<string[]> => t.run((ctx: any) => drainFleet(ctx, user));
  const rowOf = (t: any, id: any) => t.run((ctx: any) => ctx.db.get(id));
  /** A run on the records machine, going on, and its session. */
  const liveRun = (t: any, user: any) => t.run(async (ctx: any) => {
    const run = await ctx.db.insert("workflow_runs", { user_id: user, status: "running", node_statuses: [], runner_device: "rec", workflow_name: "a-flow", created_at: 1, updated_at: 1 } as any);
    const session = await ctx.db.insert("conversations", { user_id: user, session_id: `run-${String(run)}`, agent_type: "claude_code", status: "active", started_at: 1, updated_at: 1, message_count: 0, is_workflow_primary: true, workflow_run_id: run, owner_device_id: "rec" } as any);
    return { run, session };
  });
  /** A station spawned with fleet limits while another worker holds its run's one slot, and that slot's row. */
  const waitingStation = async (t: any, user: any, parent: any, holder: any) => {
    const slot = await t.run((ctx: any) => ctx.db.insert("subagent_slots", { user_id: user, conversation_id: holder, parent_conversation_id: parent, device: "lap", caps: { per_session: 1, per_machine: 0 }, at: Date.now() } as any));
    const out = await t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: PATH, git_root: PATH, device: "rec", parent_session: String(parent), workflow_station: true, subagent_caps: { per_session: 1 } } as any);
    expect((await rowOf(t, out.conversation_id)).subagent_slot).toBe("queued");
    return { id: out.conversation_id, slot };
  };

  test("a refusal loads nothing at run time: a mutation may not import()", () => {
    for (const file of ["lib/recordsMachine.ts", "lib/startQueue.ts", "lib/queueWait.ts", "subagentFleet.ts"]) {
      expect(readFileSync(join(import.meta.dir, file), "utf8")).not.toMatch(/\bimport\s*\(/);
    }
  });

  test("a worker that already lives on the records machine is not turned away with the others, and starts there", async () => {
    const { t, user, livingOn, starts } = await setup();
    const [parent, refused, living] = [await livingOn("lap"), await livingOn("lap"), await livingOn("lap")];
    const before = (await starts()).length;
    await wait(t, parent, refused, { device: "rec", at: 1 });
    await wait(t, parent, living, { device: "rec", at: 2, owner: "rec" });
    expect(await drain(t, user)).toEqual([String(living)]);
    expect((await rowOf(t, living)).session_error).toBeUndefined();
    expect((await rowOf(t, refused)).session_error).toMatch(/reserved for its records/);
    expect((await starts()).slice(before)).toEqual(["rec"]);
  });

  test("a worker that names no machine is not turned away for the one it was filed under, and starts on an open one", async () => {
    const { t, user, livingOn, starts } = await setup();
    const [parent, refused, unnamed] = [await livingOn("lap"), await livingOn("lap"), await livingOn("lap")];
    const before = (await starts()).length;
    await wait(t, parent, refused, { device: "rec", at: 1 });
    await wait(t, parent, unnamed, { slotDevice: "rec", at: 2 });
    expect(await drain(t, user)).toEqual([String(unnamed)]);
    expect((await starts()).slice(before)).toEqual(["lap"]);
  });

  test("workers waiting for two records machines are turned away in one drain, and the open one behind them starts in it", async () => {
    const { t, user, livingOn, starts } = await setup();
    const parent = await livingOn("lap");
    const waiting = [["rec", 1], ["box", 2], ["rec", 3], ["box", 4]] as const;
    const refused: any[] = [];
    for (const [device, at] of waiting) {
      const id = await livingOn("lap");
      refused.push(id);
      await wait(t, parent, id, { device, at, start: { prompt: `brief ${at}` } });
    }
    const open = await livingOn("lap");
    await wait(t, parent, open, { device: "lap", at: 9 });
    const before = (await starts()).length;
    expect(await drain(t, user)).toEqual([String(open)]);
    for (const [n, id] of refused.entries()) {
      const row = await rowOf(t, id);
      expect(row.session_error).toMatch(new RegExp(`^${waiting[n][0]} is reserved for its records`));
      expect(row.subagent_slot).toBeUndefined();
    }
    expect((await starts()).slice(before)).toEqual(["lap"]);
  });

  test("a worker waiting for a managed cloud host that is reserved costs only its own row, not the drain", async () => {
    const { t, user, livingOn, starts } = await setup();
    const [parent, refused, open] = [await livingOn("lap"), await livingOn("lap"), await livingOn("lap")];
    await t.run(async (ctx: any) => {
      const box = (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "box");
      await ctx.db.patch(box._id, { cloud_host: { managed_by: "lap", instance_id: "i-1", provider: "aws", state: "running", images: [], logins_held: [], at: Date.now() }, local_project_roots: ["/home/other/app"] });
    });
    await wait(t, parent, refused, { device: "box", at: 1, start: { callerUserId: String(user), prompt: "the brief" } });
    await wait(t, parent, open, { device: "lap", at: 2 });
    const before = (await starts()).length;
    expect(await drain(t, user)).toEqual([String(open)]);
    const row = await rowOf(t, refused);
    expect(row.session_error).toMatch(/^box is reserved for its records/);
    expect(row.cloud_placement).toBeUndefined();
    expect((await starts()).slice(before)).toEqual(["lap"]);
  });

  test("a station that waited for a slot starts on its run's records machine", async () => {
    const { t, user, livingOn, starts } = await setup();
    const { session } = await liveRun(t, user);
    const station = await waitingStation(t, user, session, await livingOn("lap"));
    await t.run((ctx: any) => ctx.db.delete(station.slot));
    expect(await drain(t, user)).toEqual([String(station.id)]);
    expect((await starts()).at(-1)).toBe("rec");
  });

  test("a waiting station is not turned away with the workers refused in front of it", async () => {
    const { t, user, livingOn, starts } = await setup();
    const { session } = await liveRun(t, user);
    const refused = await livingOn("lap");
    const station = await waitingStation(t, user, session, await livingOn("lap"));
    await wait(t, session, refused, { device: "rec", at: 1 });
    await t.run((ctx: any) => ctx.db.delete(station.slot));
    expect(await drain(t, user)).toEqual([String(station.id)]);
    expect((await rowOf(t, refused)).session_error).toMatch(/reserved for its records/);
    expect((await starts()).at(-1)).toBe("rec");
  });

  test("a station whose run ended while it waited is refused", async () => {
    const { t, user, livingOn, starts } = await setup();
    const { run, session } = await liveRun(t, user);
    const station = await waitingStation(t, user, session, await livingOn("lap"));
    const before = (await starts()).length;
    await t.run(async (ctx: any) => { await ctx.db.patch(run, { status: "completed" }); await ctx.db.delete(station.slot); });
    expect(await drain(t, user)).toEqual([]);
    expect((await rowOf(t, station.id)).session_error).toMatch(/reserved for its records/);
    expect((await starts()).length).toBe(before);
  });

  test("a caller cannot name a station's machine itself, and a station without a run behind it is refused when drawn", async () => {
    const { t, user, livingOn, reserve } = await setup();
    const parent = await livingOn("lap");
    const args = { api_token: TOKEN, agent_type: "claude_code", project_path: PATH, git_root: PATH, device: "rec", parent_session: String(parent), workflow_station: true, subagent_caps: { per_session: 1 } };
    await expect(t.mutation(api.spawn.createSessionFromCli, { ...args, stationOfRunOn: "rec" } as any)).rejects.toThrow();
    // Queue while open, then reserve before its slot frees. New admission to an already reserved machine refuses immediately.
    await reserve("rec", null);
    const station = await waitingStation(t, user, parent, await livingOn("lap"));
    await reserve("rec");
    expect((await rowOf(t, station.id)).subagent_queued_start.stationOfRunOn).toBeUndefined();
    await t.run((ctx: any) => ctx.db.delete(station.slot));
    expect(await drain(t, user)).toEqual([]);
    expect((await rowOf(t, station.id)).session_error).toMatch(/reserved for its records/);
  });
});
