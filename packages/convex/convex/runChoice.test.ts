// Which machine a change run starts on (lib/runChoice.ts), the run that waits for room (lib/waitingRuns.ts) and what a
// machine's owner sets for it (deviceReservation.ts), through the functions the CLI calls. Every number is invented.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { hashToken } from "./apiTokens";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const REPO = "github.com/acme/app";
const OTHER = "github.com/acme/other";
const MIN = 60_000;

/** A report with room: 200 GB of disk, 40 GB of memory, a quiet swap, load 0.5 per core. */
const point = (over: Record<string, unknown> = {}, at = Date.now()) => ({
  at, memoryTotal: 64 * GB, memoryAvailable: 40 * GB, memoryAvailableIsEstimate: false, load1: 8, logicalCpus: 16, processCount: 5,
  pressure: "normal" as const, diskFreeBytes: 200 * GB, swapBytesPerSecond: 0, swapUsedBytes: 0, ...over,
});
const snapshot = (device: string, p: any) => ({ version: 1 as const, deviceId: device, platform: "linux", sample: p, processes: [], groups: [], omittedProcessCount: 0, limitations: [], collectionDurationMs: 4 });

type Box = { id: string; row?: Record<string, unknown>; /** null: reports nothing. */ now?: Record<string, unknown> | null; before?: Record<string, unknown>; at?: number };

async function world(...boxes: Box[]) {
  const t = convexTest(schema, allModules);
  const me = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Ada" } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken("t"), name: "cli", created_at: 1, last_used_at: 1 });
    for (const b of boxes) {
      await ctx.db.insert("devices", {
        user_id: me, device_id: b.id, label: b.id.toUpperCase(), platform: "linux", last_seen: Date.now(), cli_version: "1.1.900",
        git_plane: [{ root: `/src/${b.id}/app`, origin: `https://${REPO}`, origin_ok: true, push_ok: true }, { root: `/src/${b.id}/other`, origin: `https://${OTHER}`, origin_ok: true, push_ok: true }],
        run_repos: [REPO], ...b.row,
      } as any);
      if (b.now === null) continue;
      const at = b.at ?? Date.now();
      await ctx.db.insert("machine_resources", {
        user_id: me, device_id: b.id, received_at: at, snapshot: snapshot(b.id, point(b.now, at)), history: [point(b.before ?? b.now, at - MIN), point(b.now, at)],
      } as any);
    }
    return me;
  });
  const ask = (device: string, over: Record<string, unknown> = {}) => ({ place_device: device, place_origin: `git@github.com:acme/app.git`, workflow_name: "change", ...over });
  const check = (device: string, over: Record<string, unknown> = {}): Promise<any> => t.query(api.runPlacement.check, { api_token: "t", nodes: [{ type: "agent", agent: "claude" }], ...ask(device, over) } as any);
  const start = (device: string, over: Record<string, unknown> = {}): Promise<any> => t.mutation(api.workflow_runs.createFromCli, { api_token: "t", detach: true, run_on_device: "laptop", ...ask(device, over) } as any);
  const run = (id: string) => t.run((ctx) => ctx.db.get(id as Id<"workflow_runs">)) as Promise<any>;
  const commands = async () => ((await t.run((ctx) => ctx.db.query("daemon_commands").collect())) as any[]).filter((c) => c.command === "run_workflow").map((c) => ({ on: c.target_device_id, run: JSON.parse(c.args).workflow_run_id }));
  /** The machine's next report, sent as its daemon sends it. */
  const report = async (id: string, over: Record<string, unknown> = {}): Promise<any> => {
    await t.run(async (ctx) => {
      const row = await ctx.db.query("machine_resources").withIndex("by_user_device", (q) => q.eq("user_id", me).eq("device_id", id)).unique();
      if (row) await ctx.db.patch(row._id, { received_at: Date.now() - 2 * MIN, snapshot: { ...row.snapshot, sample: { ...row.snapshot.sample, at: Date.now() - MIN } } });
    });
    return t.mutation(api.machineResources.report, { api_token: "t", snapshot: snapshot(id, point(over)) } as any);
  };
  const device = (id: string) => t.run((ctx) => ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", me).eq("device_id", id)).unique()) as Promise<any>;
  const patch = (id: string, over: Record<string, unknown>) => t.run(async (ctx) => { const d = await ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", me).eq("device_id", id)).unique(); await ctx.db.patch(d!._id, over as any); });
  return { t, me, check, start, run, commands, report, device, patch };
}

const FULL = { diskFreeBytes: 20 * GB };

describe("auto", () => {
  test("takes the machine with the most room, and says its numbers", async () => {
    const w = await world({ id: "a", now: { memoryAvailable: 10 * GB } }, { id: "b" });
    expect(await w.check("auto")).toMatchObject({ device: "b", name: "B", project_path: "/src/b/app", note: expect.stringMatching(/^B has room \(200 GB disk free, .*memory available, load/) });
  });

  test("skips every machine it may not use, and says why each", async () => {
    const w = await world(
      { id: "plain", row: { run_repos: undefined } },
      { id: "records", row: { reserved_for: "records: phone data" } },
      { id: "ci", row: { reserved_for: "ci: checks" } },
      { id: "off", row: { reserved_for: "off" } },
      { id: "held", row: { line_hold: { why: "disk work", at: 1 } } },
      { id: "gone", row: { last_seen: Date.now() - 60 * MIN } },
      { id: "bare", row: { git_plane: [] } },
      { id: "readonly", row: { git_plane: [{ root: "/x", origin: `https://${REPO}`, origin_ok: true, push_ok: false }] } },
      { id: "untold", row: { git_plane: [{ root: "/x", origin: `https://${REPO}`, origin_ok: true }] } },
      { id: "signedout", row: { cc_accounts: { profiles: [] } } },
      { id: "nochecks", row: { settings: { change_checks_per_machine: 0 } } },
      { id: "silent", now: null },
    );
    const { refusal } = await w.check("auto");
    for (const why of ["RECORDS is reserved for its records", "CI takes no runs", "OFF takes no runs", "HELD is closed for runs (disk work)", "GONE is offline", "BARE reports no checkout", "READONLY cannot push", "UNTOLD has not said yet whether it can push", "SIGNEDOUT has no Claude sign-in", "NOCHECKS is set to take no change runs", "SILENT reports no numbers"]) expect(refusal).toContain(why);
    expect(refusal).not.toContain("PLAIN");
  });

  test("says that no machine is opened for the repository", async () => {
    const w = await world({ id: "a", row: { run_repos: [OTHER] } }, { id: "b", row: { run_repos: undefined } });
    expect((await w.check("auto")).refusal).toContain("no machine is opened for runs of github.com/acme/app");
  });
});

describe("a machine opened for some repositories", () => {
  test("refuses the others by name too, insisted or not, and from its own sessions", async () => {
    const w = await world({ id: "a", row: { run_repos: [OTHER] } });
    const refusal = "A takes runs of github.com/acme/other only, not of github.com/acme/app";
    expect(await w.check("a")).toEqual({ refusal });
    expect(await w.check("a", { insist: true })).toEqual({ refusal });
    await expect(w.start("a", { place_device: undefined, run_on_device: "a" })).rejects.toThrow(refusal);
    expect(await w.commands()).toEqual([]);
  });
});

describe("a named machine", () => {
  test("with room takes the run with nothing said", async () => {
    expect(await (await world({ id: "a" })).check("a")).toEqual({ device: "a", name: "A", project_path: "/src/a/app" });
  });

  test.each([
    ["disk", FULL, undefined, "20.0 GB disk free, needs 60.0 GB"],
    ["7 GB of memory", { memoryAvailable: 7 * GB }, undefined, "7.0 GB memory available, needs 8.0 GB"],
    ["load", { load1: 32 }, undefined, "load 2.0 per core"],
    ["swap half empty but busy", { swapBytesPerSecond: 5 * MB, swapUsedBytes: GB }, undefined, "swapping"],
  ])("full (%s) sends the run to one with room, in one line with both machines' numbers", async (_what, now, before, why) => {
    const w = await world({ id: "a", now, before }, { id: "b" });
    const said = await w.check("a");
    expect(said).toMatchObject({ device: "b" });
    expect(said.note.replace(/(\d)(\.0)? GB/g, "$1 GB")).toContain(`A is full (${why}`.replace(/(\d)\.0 GB/g, "$1 GB"));
    expect(said.note).toContain("; B has room (");
    expect(said.note).not.toContain("\n");
  });

  test("with a full but quiet swap has room; one busy report after a quiet one is no swapping", async () => {
    expect((await (await world({ id: "a", now: { swapUsedBytes: 8 * GB } })).check("a")).note).toBeUndefined();
    expect((await (await world({ id: "a", now: { swapBytesPerSecond: 5 * MB }, before: {} })).check("a")).device).toBe("a");
  });

  test("whose numbers are not known takes the run and says so; auto never uses it", async () => {
    for (const now of [null, { diskFreeBytes: undefined }, { swapBytesPerSecond: undefined }]) {
      const w = await world({ id: "a", now }, { id: "b" });
      expect(await w.check("a")).toMatchObject({ device: "a", note: expect.stringContaining("whether it has room is not known") });
      expect(await w.check("auto")).toMatchObject({ device: "b" });
    }
  });

  test("late with a report it used to send is full; one that never sent disk and swap is unknown", async () => {
    const late = Date.now() - 9 * MIN;
    expect((await (await world({ id: "a", at: late }, { id: "b" })).check("a"))).toMatchObject({ device: "b", note: expect.stringContaining("A is full (last report 9 minutes ago)") });
    expect((await (await world({ id: "a", at: late, now: { diskFreeBytes: undefined, swapBytesPerSecond: undefined } }, { id: "b" })).check("a")).device).toBe("a");
  });

  test("full starts the run there when insisted", async () => {
    const w = await world({ id: "a", now: FULL }, { id: "b" });
    const { run_id, runner_device, note } = await w.start("a", { insist: true });
    expect({ runner_device, note }).toEqual({ runner_device: "a", note: expect.stringContaining("because you insisted") });
    expect(await w.commands()).toEqual([{ on: "a", run: run_id }]);
  });

  test("closed is refused, insisted or not", async () => {
    for (const row of [{ reserved_for: "records" }, { reserved_for: "ci: checks" }, { reserved_for: "OFF: repair" }, { line_hold: { why: "disk work", at: 1 } }]) {
      const w = await world({ id: "a", row }, { id: "b" });
      expect((await w.check("a")).refusal).toBeString();
      expect((await w.check("a", { insist: true })).refusal).toBeString();
    }
    expect((await (await world({ id: "a", row: { reserved_for: "Union line" } })).check("a")).device).toBe("a");
    expect((await (await world({ id: "a", row: { reserved_for: "office work" } })).check("a")).device).toBe("a");
  });

  test("full, with no machine opened for the repository, takes the run as before and says so", async () => {
    const w = await world({ id: "a", now: FULL, row: { run_repos: undefined } }, { id: "b", row: { run_repos: undefined } });
    expect(await w.check("a")).toMatchObject({ device: "a", note: expect.stringContaining("no machine is opened for runs of github.com/acme/app") });
  });

  test("its own disk limit counts in place of the usual one", async () => {
    const now = { diskFreeBytes: 40 * GB };
    expect((await (await world({ id: "a", now, row: { run_disk_floor_gb: 35 } })).check("a")).note).toBeUndefined();
    expect((await (await world({ id: "a", now }, { id: "b" })).check("a")).device).toBe("b");
  });
});

describe("runs a machine's numbers do not show yet", () => {
  test("two starts in a row go to two machines", async () => {
    const mem = { memoryAvailable: 20 * GB };
    const w = await world({ id: "a", now: mem }, { id: "b", now: mem });
    const [one, two] = [await w.start("auto"), await w.start("auto")];
    expect(new Set([one.runner_device, two.runner_device])).toEqual(new Set(["a", "b"]));
  });

  test("a sent run counts until a report well after its start, and not once it ended", async () => {
    const w = await world({ id: "a", now: { memoryAvailable: 15 * GB } });
    const { run_id } = await w.start("a");
    expect((await w.check("a")).waits).toContain("7.0 GB memory available, needs 8.0 GB, counting 1 run just sent there");
    const set = (over: any) => w.t.run((ctx) => ctx.db.patch(run_id, over));
    await set({ status: "running", node_statuses: [{ node_id: "start", status: "running", started_at: Date.now() - MIN }] });
    expect((await w.check("a")).waits).toBeString();
    await set({ node_statuses: [{ node_id: "start", status: "running", started_at: Date.now() - 10 * MIN }] });
    expect((await w.check("a")).device).toBe("a");
    await set({ status: "failed", node_statuses: [] });
    expect((await w.check("a")).device).toBe("a");
  });
});

describe("a run every machine is too full for", () => {
  const full = () => world({ id: "a", now: FULL }, { id: "b", now: { memoryAvailable: 3 * GB } });

  test("waits on no machine, says the numbers, and starts once on the first with room", async () => {
    const w = await full();
    const change = { branch: "codecast/x", worktree: "x" };
    const { run_id, waits, runner_device } = await w.start("a", { placed_change: change });
    expect(waits).toContain("A (20.0 GB disk free");
    expect(waits).toContain("B (3.0 GB memory available");
    expect(runner_device).toBeUndefined();
    expect(await w.run(run_id)).toMatchObject({ status: "pending", placed_change: change, waiting_for_room: { target: "a", why: waits } });
    expect((await w.run(run_id)).runner_device).toBeUndefined();
    expect(await w.commands()).toEqual([]);

    await w.report("a", FULL);
    expect(await w.commands()).toEqual([]);
    await w.report("b");
    expect(await w.commands()).toEqual([{ on: "b", run: run_id }]);
    const started = await w.run(run_id);
    expect(started).toMatchObject({ status: "pending", runner_device: "b", project_path: "/src/b/app" });
    expect(started.waiting_for_room).toBeUndefined();
    await w.report("b");
    await w.report("a");
    expect(await w.commands()).toHaveLength(1);
  });

  test("starts once when two machines get room at the same moment", async () => {
    const w = await full();
    await w.start("auto");
    await Promise.all([w.report("a"), w.report("b")]);
    expect(await w.commands()).toHaveLength(1);
  });

  test("two waiting runs start oldest first, and the second waits when the first took the room", async () => {
    const w = await full();
    const one = await w.start("auto");
    const two = await w.start("auto");
    await w.report("b", { memoryAvailable: 12 * GB });
    expect(await w.commands()).toEqual([{ on: "b", run: one.run_id }]);
    expect((await w.run(two.run_id)).waiting_for_room).toBeDefined();
  });

  test("is ended by a cancel and never starts", async () => {
    const w = await full();
    const { run_id } = await w.start("auto");
    await w.t.mutation(api.workflow_runs.cancelFromCli as any, { api_token: "t", run_id } as any);
    const ended = await w.run(run_id);
    expect(ended.status).toBe("failed");
    expect(ended.waiting_for_room).toBeUndefined();
    await w.report("b");
    expect(await w.commands()).toEqual([]);
  });

  test("does not start on a machine closed meanwhile, or on numbers that went missing", async () => {
    const w = await full();
    await w.start("a");
    await w.patch("a", { line_hold: { why: "repair", at: 1 } });
    await w.report("a");
    await w.report("b", { diskFreeBytes: undefined });
    expect(await w.commands()).toEqual([]);
    await w.report("b");
    expect((await w.commands()).map((c) => c.on)).toEqual(["b"]);
  });
});

describe("what a machine's owner sets", () => {
  const hold = (w: any, over: Record<string, unknown>) => w.t.mutation(api.deviceReservation.setRunHold, { api_token: "t", device_id: "a", ...over } as any);
  const rules = (w: any, over: Record<string, unknown>) => w.t.mutation(api.deviceReservation.setRunRules, { api_token: "t", device_id: "a", ...over } as any);

  test("closing keeps the label, the repositories and what runs there, and opening ends it", async () => {
    const w = await world({ id: "a", row: { reserved_for: "Union line" } });
    const { run_id } = await w.start("a");
    await w.t.run((ctx) => ctx.db.patch(run_id, { status: "running" }));
    await hold(w, { why: "disk work" });
    expect(await w.device("a")).toMatchObject({ reserved_for: "Union line", run_repos: [REPO], line_hold: { why: "disk work" } });
    expect((await w.check("a")).refusal).toBe("A is closed for runs (disk work)");
    expect((await w.run(run_id)).status).toBe("running");
    await hold(w, {});
    expect((await w.device("a")).line_hold).toBeUndefined();
  });

  test("a stop with an end is over at that time, cleared or not, and never ends a newer one or a records label", async () => {
    const w = await world({ id: "a", row: { reserved_for: "records", line_hold: { why: "disk work", at: 5, until: Date.now() - 1 } } });
    expect((await w.check("a")).refusal).toContain("reserved for its records");
    await w.patch("a", { reserved_for: undefined });
    expect((await w.check("a")).device).toBe("a");
    const id = (await w.device("a"))._id;
    await w.t.mutation(internal.deviceReservation.endRunHold, { id, at: 4 });
    expect((await w.device("a")).line_hold).toBeDefined();
    await w.t.mutation(internal.deviceReservation.endRunHold, { id, at: 5 });
    expect((await w.device("a")).line_hold).toBeUndefined();
    await expect(hold(w, { why: "x", until: 1 })).rejects.toThrow("passed already");
  });

  test("repositories are kept as normalized origins, and a records machine is opened for none", async () => {
    const w = await world({ id: "a", row: { run_repos: undefined } });
    expect(await rules(w, { repos: ["acme/app", "git@github.com:acme/app.git"], disk_gb: 35 })).toEqual({ run_repos: [REPO], run_disk_floor_gb: 35 });
    expect(await rules(w, { disk_gb: null })).toEqual({ run_repos: [REPO], run_disk_floor_gb: null });
    await expect(rules(w, { disk_gb: 0 })).rejects.toThrow("number of GB");
    expect((await rules(w, { repos: [] })).run_repos).toEqual([]);
    await w.patch("a", { reserved_for: "records" });
    await expect(rules(w, { repos: ["acme/app"] })).rejects.toThrow("reserved for its records");
  });

  test("a report's answer lets a machine ask about push access, never one kept for its records", async () => {
    const w = await world({ id: "a" }, { id: "rec", row: { reserved_for: "records" } });
    expect((await w.report("a")).push_checks).toBe(true);
    expect((await w.report("rec")).push_checks).toBeUndefined();
  });
});
