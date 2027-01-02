import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "../_generated/api";
import { STRANDED_PENDING_MS } from "@codecast/shared/contracts/runStart";
import { RUNNER_LEFT } from "./access";
import { hashToken } from "../apiTokens";
import schema from "../schema";
import { allModules } from "../testModules.testkit";

setDefaultTimeout(120_000);

const ORIGIN = "git@github.com:codecast-sh/codecast.git";
const box = (device_id: string, over: Record<string, unknown> = {}) => ({
  device_id, label: device_id, platform: "linux", is_remote: true, last_seen: Date.now(), cli_version: "1.1.900",
  git_plane: [{ root: `/src/${device_id}`, origin: "https://github.com/codecast-sh/codecast", origin_ok: true }], ...over,
});

async function world(boxes: Array<Record<string, unknown>>) {
  const t = convexTest(schema, allModules);
  const me = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Ada" } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken("t"), name: "cli", created_at: 1, last_used_at: 1 });
    for (const b of boxes) await ctx.db.insert("devices", { user_id: me, ...b } as any);
    return me;
  });
  const start = (over: Record<string, unknown> = {}) => t.mutation(api.workflow_runs.createFromCli, {
    api_token: "t", workflow_name: "change", detach: true, run_on_device: "laptop", project_path: "/home/me/codecast", place_device: "any", place_origin: ORIGIN, placed_change: { branch: "codecast/x", worktree: "x" }, ...over,
  });
  const run = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
  const orders = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => !c.executed_at).map((c: any) => c.target_device_id));
  const fails = (id: any, runner_device?: string, over: Record<string, unknown> = {}) => t.mutation(api.workflow_runs.updateProgress, {
    api_token: "t", run_id: id, current_node_id: "start", node_id: "start", node_status: "failed", run_status: "failed", fail_reason: "disk 97% full", ...(runner_device ? { runner_device } : {}), ...over,
  } as any);
  return { t, me, start, run, orders, fails };
}

describe("a change nobody named a machine for", () => {
  test("goes to a free cloud machine, never a person's computer or one set aside, held, too old or without the repository", async () => {
    const w = await world([
      box("laptop", { is_remote: false }), box("set-aside", { reserved_for: "CI" }), box("held", { line_hold: { why: "disk", at: 1 } }),
      box("old", { cli_version: "1.1.700" }), box("away", { last_seen: 1 }), box("other", { git_plane: [] }), box("free"),
    ]);
    const { run_id } = (await w.start()) as any;
    expect(await w.run(run_id)).toMatchObject({ runner_device: "free", project_path: "/src/free", status: "pending" });
  });

  test("automatic placement and a failed start's replacement skip machines set to no check rounds", async () => {
    const w = await world([box("no-rounds", { settings: { change_checks_per_machine: 0 } }), box("a"), box("b")]);
    await w.t.run((ctx) => ctx.db.insert("workflows", { user_id: w.me, slug: "change", name: "change", source: "", nodes: [{ id: "verify", type: "command", machine_slot: "change_checks" }], edges: [], created_at: 1, updated_at: 1 } as any));
    expect(await w.t.query(api.runPlacement.check, { api_token: "t", place_device: "any", place_origin: ORIGIN, workflow_name: "change", nodes: [{ type: "command", machine_slot: "change_checks" }] })).toMatchObject({ project_path: expect.stringMatching(/^\/src\/[ab]$/) });
    const { run_id } = (await w.start()) as any;
    const first = (await w.run(run_id)).runner_device;
    expect(["a", "b"]).toContain(first);
    expect((await w.run(run_id)).anywhere.needs).toContain("slot:change_checks");
    await w.fails(run_id, first);
    expect((await w.run(run_id)).runner_device).toBe(first === "a" ? "b" : "a");
    await w.fails(run_id, (await w.run(run_id)).runner_device);
    expect(await w.run(run_id)).toMatchObject({ status: "failed" });
    expect(await w.orders()).not.toContain("no-rounds");
  });

  test("goes to a busy machine that said it can push before a free one that has not said, and to that one when it is all there is", async () => {
    const pushes = (id: string) => box(id, { git_plane: [{ root: `/src/${id}`, origin: "https://github.com/codecast-sh/codecast", origin_ok: true, push_ok: true }] });
    const land = (w: any) => w.t.run((ctx: any) => ctx.db.insert("workflows", { user_id: w.me, slug: "change", name: "change", source: "", nodes: [{ id: "land", type: "command" }], edges: [], created_at: 1, updated_at: 1 } as any));
    const w = await world([box("unsaid-1"), box("unsaid-2"), { ...pushes("can"), reserved_for: "load too high" }]);
    await land(w);
    const { run_id } = (await w.start()) as any;
    expect((await w.run(run_id)).anywhere.needs).toContain("push");
    expect((await w.run(run_id)).runner_device).toBe("can");
    // Usage counts first: a review on a machine with none waits hours, where a refused push moves on at once.
    const full = { weekly: { percent: 100, resets_at: Date.now() + 86_400_000 }, fetched_at: Date.now() };
    const spent = { cc_accounts: { active_email: "0@x.co", updated_at: 1, profiles: [{ name: "p0", email: "0@x.co", usage: full }] }, codex_usage: full };
    const dry = await world([box("unsaid-1"), { ...pushes("can"), ...spent }]);
    await land(dry);
    expect((await dry.run(((await dry.start()) as any).run_id)).runner_device).toBe("unsaid-1");
    const only = await world([box("unsaid-1")]);
    await land(only);
    expect((await only.run(((await only.start()) as any).run_id)).runner_device).toBe("unsaid-1");
  });

  test("keeps the repository's name and nothing else of a remote that holds a password", async () => {
    const w = await world([box("a")]);
    const { run_id } = (await w.start({ place_origin: "https://ada:s3cr@t-word@github.com/codecast-sh/codecast.git" })) as any;
    expect((await w.run(run_id)).anywhere.origin).toBe("github.com/codecast-sh/codecast");
    await expect(w.start({ place_origin: "https://github.com/codecast-sh/codecast.git?token=s3cr@t" })).rejects.toThrow("no machine can take the change");
    expect(JSON.stringify(await w.t.run(async (ctx) => [await ctx.db.query("workflow_runs").collect(), await ctx.db.query("daemon_commands").collect()]))).not.toMatch(/s3cr|t-word|token=/);
  });

  test("is refused from a checkout its library flow does not belong to, and starts from one it does", async () => {
    const w = await world([box("a")]);
    await w.t.run((ctx) => ctx.db.insert("workflows", { user_id: w.me, slug: "change", name: "change", source: "", nodes: [], edges: [], runs_from: "library", repository: "github.com/acme/product", created_at: 1, updated_at: 1 } as any));
    await expect(w.start()).rejects.toThrow("change runs in github.com/acme/product, and it was asked for from a checkout of github.com/codecast-sh/codecast");
    expect(await w.orders()).toEqual([]);
    await w.t.run(async (ctx) => { for (const f of await ctx.db.query("workflows").collect()) await ctx.db.patch(f._id, { repository: "github.com/codecast-sh/codecast" }); });
    expect(await w.run(((await w.start()) as any).run_id)).toMatchObject({ runner_device: "a" });
  });

  test("goes to the machine with fewer runs, and last to one that failed a start or is overloaded", async () => {
    const sample = { at: 1, memoryTotal: 1, memoryAvailable: 1, memoryAvailableIsEstimate: false, pressure: "normal", load1: 73, logicalCpus: 16 };
    const w = await world([box("failed", { start_failed_at: Date.now() }), box("loaded"), box("one"), box("two")]);
    await w.t.run((ctx) => ctx.db.insert("machine_resources", { user_id: w.me, device_id: "loaded", received_at: Date.now(), history: [], snapshot: { version: 1, deviceId: "loaded", platform: "linux", sample, processes: [], groups: [], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [] } } as any));
    const got: string[] = [];
    for (let i = 0; i < 3; i++) got.push((await w.run(((await w.start()) as any).run_id)).runner_device);
    expect(got.slice(0, 2).sort()).toEqual(["one", "two"]);
    expect(["one", "two"]).toContain(got[2]);
  });

  test("goes to a machine with usage left before a freer one with none, and to a spent one when all are", async () => {
    const usage = (percent: number) => ({ weekly: { percent, resets_at: Date.now() + 86_400_000 }, fetched_at: Date.now() });
    const accounts = (...percents: number[]) => ({ active_email: "0@x.co", updated_at: 1, profiles: percents.map((p, i) => ({ name: `p${i}`, email: `${i}@x.co`, usage: usage(p) })) });
    const spent = { cc_accounts: accounts(100, 100), codex_usage: usage(100) };
    const w = await world([box("spent", spent), box("busy", { cc_accounts: accounts(100, 30), codex_usage: usage(100) })]);
    for (let i = 0; i < 3; i++) expect((await w.run(((await w.start()) as any).run_id)).runner_device).toBe("busy");
    const roster = (await w.t.query(api.devices.listDevices, { api_token: "t" })) as any[];
    expect(roster.map((d) => [d.device_id, d.out_of_usage]).sort()).toEqual([["busy", undefined], ["spent", true]]);
    const none = await world([box("spent", spent)]);
    expect((await none.run(((await none.start()) as any).run_id)).runner_device).toBe("spent");
    // Codex with room, or with no reading, is not known to be spent.
    for (const codex of [{ codex_usage: usage(40) }, { codex_usage: undefined }]) {
      const c = await world([box("a", { cc_accounts: accounts(100), ...codex })]);
      expect(((await c.t.query(api.devices.listDevices, { api_token: "t" })) as any[])[0].out_of_usage).toBeUndefined();
    }
  });

  test("goes to a machine set aside only as overloaded when no other can take it, and to any other first", async () => {
    const busy = box("busy", { reserved_for: "load too high, new runs elsewhere until it is under 40" });
    const w = await world([busy, box("disk", { reserved_for: "short of disk, new runs elsewhere" })]);
    expect((await w.run(((await w.start()) as any).run_id)).runner_device).toBe("busy");
    // So does one whose Claude account ran out: its Codex may have room.
    const spent = await world([box("spent", { reserved_for: "its Claude account is used up, new runs elsewhere" }), box("disk", { reserved_for: "short of disk, new runs elsewhere" })]);
    expect((await spent.run(((await spent.start()) as any).run_id)).runner_device).toBe("spent");
    const two = await world([busy, box("strained", { start_failed_at: Date.now() })]);
    expect((await two.run(((await two.start()) as any).run_id)).runner_device).toBe("strained");
    // Its old row says the machine is kept for its records, which the busy note never lifts.
    const cloud_host = { provider: "aws", instance_id: "i-1", region: "us-west-2" };
    const kept = await world([{ ...busy, cloud_host }, box("old-row", { cloud_host, reserved_for: "records", last_seen: 1 })]);
    await expect(kept.start()).rejects.toThrow("no machine can take the change right now");
  });

  const GB = 1024 ** 3;
  const reads = (w: Awaited<ReturnType<typeof world>>, device_id: string, over: Record<string, unknown> = {}) => w.t.run((ctx) => ctx.db.insert("machine_resources", { user_id: w.me, device_id, received_at: Date.now(), history: [], snapshot: { version: 1, deviceId: device_id, platform: "linux",
    sample: { at: Date.now(), memoryTotal: 64 * GB, memoryAvailable: 40 * GB, memoryAvailableIsEstimate: false, pressure: "normal", load1: 3, logicalCpus: 8, diskFreeBytes: 300 * GB, ...over }, processes: [], groups: [], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [] } } as any));
  const placed = async (w: Awaited<ReturnType<typeof world>>) => (await w.run(((await w.start()) as any).run_id)).runner_device;

  test("a note of a shortage gives way to the machine's own readings, and stands without them", async () => {
    const short = () => world([box("short", { reserved_for: "short of memory, new runs elsewhere" })]);
    const clear = await short();
    await reads(clear, "short");
    expect(await placed(clear)).toBe("short");
    for (const still of [null, { memoryAvailable: 2 * GB }, { diskFreeBytes: 30 * GB }, { diskFreeBytes: undefined }, { load1: 40 }, { pressure: "critical" }]) {
      const w = await short();
      if (still) await reads(w, "short", still);
      expect(await w.start()).toMatchObject({ waiting: true });
      expect(await w.orders()).toEqual([]);
    }
  });

  test("a machine whose readings are clear is no longer last for a note that it was overloaded", async () => {
    const w = await world([box("noted", { reserved_for: "load too high, new runs elsewhere until it is under 24" }), box("failed", { start_failed_at: Date.now() })]);
    await reads(w, "noted");
    expect(await placed(w)).toBe("noted");
  });

  test("goes to the less strained of two overloaded machines, also when that one carries the note", async () => {
    const pair = async (busy: number, open: number) => {
      const w = await world([box("noted", { reserved_for: "busy: kept for landings" }), box("open")]);
      await reads(w, "noted", { load1: busy });
      await reads(w, "open", { load1: open });
      return placed(w);
    };
    expect(await pair(18, 56)).toBe("noted");
    expect(await pair(18, 18)).toBe("open");
    expect(await pair(56, 18)).toBe("open");
  });

  test("a machine noted as out of usage comes after the others until its usage shows room, however calm it is", async () => {
    const at = (percent: number) => ({ weekly: { percent, resets_at: Date.now() + 86_400_000 }, fetched_at: Date.now() });
    for (const [codex_usage, goes] of [[undefined, "failed"], [at(100), "failed"], [at(20), "noted"]] as const) {
      const w = await world([box("noted", { reserved_for: "its Codex account is used up, new runs elsewhere", codex_usage }), box("failed", { start_failed_at: Date.now() })]);
      await reads(w, "noted");
      expect(await placed(w)).toBe(goes);
    }
  });

  test("never goes to a machine with too little disk for a run, noted or not", async () => {
    const w = await world([box("full"), box("roomy")]);
    await reads(w, "full", { diskFreeBytes: 9 * GB });
    for (let i = 0; i < 2; i++) expect(await placed(w)).toBe("roomy");
  });

  test("its readings open no machine kept for its records, switched off or given a job", async () => {
    for (const reserved_for of ["records, until lifted", "off: out of disk", "paid tests until Friday", "ci: pool"]) {
      const w = await world([box("kept", { reserved_for })]);
      await reads(w, "kept");
      await expect(w.start()).rejects.toThrow("no machine can take the change right now");
    }
  });

  test("is refused, making no run, when no machine can take it", async () => {
    const w = await world([box("laptop", { is_remote: false })]);
    await expect(w.start()).rejects.toThrow("no machine can take the change right now");
  });
});

describe("a change no machine has room for", () => {
  const GB = 1024 ** 3;
  const reading = (w: Awaited<ReturnType<typeof world>>, device_id: string, diskFreeBytes: number) => w.t.run(async (ctx) => {
    for (const r of await ctx.db.query("machine_resources").collect()) await ctx.db.delete(r._id);
    await ctx.db.insert("machine_resources", { user_id: w.me, device_id, received_at: Date.now(), history: [], snapshot: { version: 1, deviceId: device_id, platform: "linux",
      sample: { at: Date.now(), memoryTotal: 64 * GB, memoryAvailable: 40 * GB, memoryAvailableIsEstimate: false, pressure: "normal", load1: 3, logicalCpus: 8, diskFreeBytes }, processes: [], groups: [], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [] } } as any);
  });
  const look = (w: Awaited<ReturnType<typeof world>>) => w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: "t", device: "full" });

  test("waits with no machine, and starts by itself on the first with room", async () => {
    const w = await world([box("full")]);
    await reading(w, "full", 5 * GB);
    const { run_id, waiting } = (await w.start()) as any;
    expect(waiting).toBe(true);
    await look(w);
    expect(await w.run(run_id)).toMatchObject({ status: "pending", anywhere: { waiting: expect.any(Number) } });
    expect((await w.run(run_id)).runner_device).toBeUndefined();
    expect(await w.orders()).toEqual([]);
    await reading(w, "full", 300 * GB);
    await look(w);
    const run = await w.run(run_id);
    expect(run).toMatchObject({ status: "pending", runner_device: "full", project_path: "/src/full" });
    expect(run.anywhere.waiting).toBeUndefined();
    expect(await w.orders()).toEqual(["full"]);
  });

  test("outlasts the limit for a silent start, and fails with the reason after two hours", async () => {
    const w = await world([box("full")]);
    await reading(w, "full", 5 * GB);
    const { run_id } = (await w.start()) as any;
    const since = (ms: number) => w.t.run(async (ctx) => { const r: any = await ctx.db.get(run_id); await ctx.db.patch(run_id, { updated_at: Date.now() - ms, anywhere: { ...r.anywhere, waiting: Date.now() - ms } } as any); });
    await since(STRANDED_PENDING_MS + 60_000);
    await look(w);
    expect((await w.run(run_id)).status).toBe("pending");
    await since(2 * 3_600_000);
    await look(w);
    expect(await w.run(run_id)).toMatchObject({ status: "failed", fail_reason: expect.stringContaining("No machine had room") });
  });

  test("wakes a stopped machine in no pool, for a person's own run too, and is refused when none can be woken or freed", async () => {
    const cloud_host = { provider: "aws", instance_id: "i-1", region: "us-west-2", managed_by: "laptop", state: "stopped", at: Date.now(), images: [], logins_held: [] };
    const w = await world([box("laptop", { is_remote: false }), box("asleep", { last_seen: Date.now() - 3_600_000, cloud_host })]);
    expect(await w.start()).toMatchObject({ waiting: true });
    const row = await w.t.run(async (ctx) => (await ctx.db.query("devices").collect()).find((d: any) => d.device_id === "asleep")) as any;
    expect(row.wake_requested_at).toBeGreaterThan(row.last_seen);
    const off = await world([box("off", { last_seen: 1, cloud_host, reserved_for: "off: AWS account blocked" })]);
    await expect(off.start()).rejects.toThrow("no machine can take the change right now");
  });

  test("ends with the reason once its runner has left the team, at the next look", async () => {
    const w = await world([box("full")]);
    await reading(w, "full", 5 * GB);
    const { run_id } = (await w.start()) as any;
    await w.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Left", created_at: 1, invite_code: "x" } as any);
      await ctx.db.patch(run_id, { team_id: team, workspace: `team:${team}` } as any);
    });
    await look(w);
    expect(await w.run(run_id)).toMatchObject({ status: "failed", fail_reason: RUNNER_LEFT });
    expect(await w.orders()).toEqual([]);
  });

  test("a second look starts nothing twice", async () => {
    const w = await world([box("full")]);
    await reading(w, "full", 5 * GB);
    await w.start();
    await reading(w, "full", 300 * GB);
    await look(w); await look(w);
    expect(await w.orders()).toEqual(["full"]);
  });
});

describe("a start its machine could not make", () => {
  test("moves on without failing, and the machine that failed is told nothing more is its", async () => {
    const w = await world([box("a"), box("b")]);
    const { run_id } = (await w.start()) as any;
    const first = (await w.run(run_id)).runner_device;
    const next = first === "a" ? "b" : "a";
    expect(await w.fails(run_id, first)).toEqual({ ok: true } as any);
    expect(await w.run(run_id)).toMatchObject({ status: "pending", runner_device: next, project_path: `/src/${next}`, anywhere: { tried: [first] } });
    expect((await w.run(run_id)).fail_reason).toBeUndefined();
    expect(await w.orders()).toEqual([next]);
    // The first machine reports again, late: the run stays with the next.
    expect(await w.fails(run_id, first)).toMatchObject({ ended: { reason: "The run moved to another machine" } });
    expect(await w.run(run_id)).toMatchObject({ status: "pending", runner_device: next });
  });

  test("fails once no other machine is left", async () => {
    const w = await world([box("a"), box("b")]);
    const { run_id } = (await w.start()) as any;
    for (let i = 0; i < 2; i++) await w.fails(run_id, (await w.run(run_id)).runner_device);
    expect(await w.run(run_id)).toMatchObject({ status: "failed", fail_reason: "disk 97% full" });
  });

  test("stays where a person put it, and so does a run past its start", async () => {
    const w = await world([box("a"), box("b")]);
    const named = ((await w.start({ place_device: "a" })) as any).run_id;
    await w.fails(named, "a");
    expect(await w.run(named)).toMatchObject({ status: "failed", runner_device: "a" });
    const going = ((await w.start()) as any).run_id;
    const at = (await w.run(going)).runner_device;
    await w.t.run((ctx) => ctx.db.patch(going, { status: "running", node_statuses: [{ node_id: "start", status: "completed" }, { node_id: "review", status: "running" }] } as any));
    await w.fails(going, at);
    expect(await w.run(going)).toMatchObject({ status: "failed", runner_device: at });
  });
});

describe("a machine that took a start and went silent", () => {
  const LATE = STRANDED_PENDING_MS + 60_000;
  test("a former member's stale team run stays put while their personal run moves", async () => {
    const w = await world([box("a"), box("b")]);
    const { run_id: shared } = await w.start() as any;
    const { run_id: personal } = await w.start() as any;
    const first = (await w.run(shared)).runner_device;
    const own = (await w.run(personal)).runner_device;
    await w.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "x" });
      const membership = await ctx.db.insert("team_memberships", { user_id: w.me, team_id: team, role: "member", joined_at: 1 });
      const stale = { created_at: Date.now() - LATE, updated_at: Date.now() - LATE };
      await ctx.db.patch(shared, { ...stale, workspace: `team:${team}`, team_id: team });
      await ctx.db.patch(personal, { ...stale, workspace: `user:${w.me}` });
      await ctx.db.delete(membership);
    });
    await w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: "t", device: "a" });
    expect((await w.run(shared)).runner_device).toBe(first);
    const next = own === "a" ? "b" : "a";
    expect((await w.run(personal)).runner_device).toBe(next);
    expect(await w.orders()).toEqual([first, next]);
  });

  /** A run its first machine took (or not), silent past the wait a start is given, and what the sweep then does. */
  async function silent(o: { took: boolean; binds: boolean }) {
    const w = await world([box("a"), box("b")]);
    const { run_id } = (await w.start()) as any;
    const first = (await w.run(run_id)).runner_device;
    const report = (over: Record<string, unknown>) => w.t.mutation(api.workflow_runs.updateProgress, { api_token: "t", run_id, current_node_id: "start", ...over } as any);
    if (o.binds) expect(await report({ runner_device: first, binds: true })).toEqual({ ok: true } as any);
    // One clock reading: an order taken a millisecond before its run was made is not that run's.
    const at = Date.now() - LATE;
    await w.t.run(async (ctx) => {
      for (const c of await ctx.db.query("daemon_commands").collect()) if (o.took) await ctx.db.patch(c._id, { claimed_device: first, claimed_at: at, executed_at: at });
      await ctx.db.patch(run_id, { created_at: at, updated_at: at });
    });
    await w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: "t", device: "a" });
    return { ...w, run_id, first, next: first === "a" ? "b" : "a", report };
  }
  const start = { node_id: "start", node_status: "running", run_status: "running" };

  test("loses the run when it had said it was preparing it, and cannot start it late", async () => {
    const w = await silent({ took: true, binds: true });
    expect(await w.run(w.run_id)).toMatchObject({ status: "pending", runner_device: w.next });
    // The first runner comes back: its machine's report, then the start it would make, both named, are turned away.
    for (const late of [{ runner_device: w.first }, { runner_device: w.first, ...start }, { runner_device: w.first, binds: true }]) expect(await w.report(late)).toMatchObject({ ended: {} });
    expect(await w.run(w.run_id)).toMatchObject({ status: "pending", runner_device: w.next });
    // The replacement starts it.
    expect(await w.report({ runner_device: w.next, binds: true })).toEqual({ ok: true } as any);
    expect(await w.report({ runner_device: w.next, ...start })).toEqual({ ok: true } as any);
    expect(await w.run(w.run_id)).toMatchObject({ status: "running", runner_device: w.next });
  });

  test("keeps it when it is too old to say so: the run fails, which turns its late runner away", async () => {
    const w = await silent({ took: true, binds: false });
    expect(await w.run(w.run_id)).toMatchObject({ status: "failed", runner_device: w.first });
    expect(await w.report(start)).toMatchObject({ ended: {} });
  });

  test("loses a start it never took as soon as it is offline, and keeps one it took or while it is online", async () => {
    const cloud = (id: string) => box(id, { cloud_host: { provider: "aws", instance_id: `i-${id}`, region: "us-west-2", managed_by: "laptop", state: "running", at: Date.now(), images: [], logins_held: [] } });
    const w = await world([cloud("a"), cloud("b")]);
    const { run_id } = (await w.start()) as any;
    const first = (await w.run(run_id)).runner_device;
    const next = first === "a" ? "b" : "a";
    const look = () => w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: "t", device: next });
    const order = (over: Record<string, unknown>) => w.t.run(async (ctx) => { for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.patch(c._id, over as any); });
    await look();
    expect((await w.run(run_id)).runner_device).toBe(first);
    await w.t.run(async (ctx) => { for (const d of await ctx.db.query("devices").collect()) if (d.device_id === first) await ctx.db.patch(d._id, { last_seen: Date.now() - 3 * 60_000 }); });
    await order({ claimed_device: first, claimed_at: Date.now() });
    await look();
    expect((await w.run(run_id)).runner_device).toBe(first);
    await order({ claimed_device: undefined, claimed_at: undefined });
    await look();
    expect(await w.run(run_id)).toMatchObject({ status: "pending", runner_device: next, anywhere: { tried: [] } });
    expect(await w.orders()).toEqual([next]);
  });

  test("an order claimed before it expired stays its machine's, whose late report is still taken", async () => {
    const w = await world([box("a"), box("b")]);
    const { run_id } = (await w.start()) as any;
    const first = (await w.run(run_id)).runner_device;
    const at = Date.now() - 6 * 60_000;
    await w.t.run(async (ctx) => {
      await ctx.db.patch(run_id, { updated_at: at } as any);
      for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.patch(c._id, { claimed_by: "boot", claimed_device: first, claimed_at: at, executed_at: Date.now(), error: "expired_ttl" });
      for (const d of await ctx.db.query("devices").collect()) if (d.device_id === first) await ctx.db.patch(d._id, { last_seen: at });
    });
    await w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: "t", device: "x" });
    expect((await w.run(run_id)).runner_device).toBe(first);
    expect(await w.orders()).toEqual([]);
    expect(await w.t.mutation(api.workflow_runs.updateProgress, { api_token: "t", run_id, current_node_id: "start", runner_device: first, binds: true } as any)).toEqual({ ok: true } as any);
  });

  test("moves on again when the next machine goes offline too, or lets the order expire", async () => {
    const w = await world([box("a"), box("b"), box("c"), box("d")]);
    const { run_id } = (await w.start()) as any;
    const look = () => w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: "t", device: "x" });
    const at = async () => (await w.run(run_id)).runner_device as string;
    const been = [await at()];
    for (const how of ["offline", "offline", "expired"]) {
      await w.t.run(async (ctx) => {
        if (how === "offline") for (const d of await ctx.db.query("devices").collect()) { if (d.device_id === been.at(-1)) await ctx.db.patch(d._id, { last_seen: Date.now() - 3 * 60_000 }); }
        else {
          // Withdrawn and placed in one instant, as the sweep does; then six minutes pass.
          const placed = Date.now() - 6 * 60_000;
          await ctx.db.patch(run_id, { updated_at: placed } as any);
          for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.patch(c._id, c.executed_at ? { executed_at: placed } : { executed_at: Date.now(), error: "expired_ttl" });
        }
      });
      await look();
      expect(been).not.toContain(await at());
      been.push(await at());
      expect(await w.orders()).toEqual([been.at(-1)]);
    }
    expect(been.toSorted()).toEqual(["a", "b", "c", "d"]);
  });

  for (const kept of [true, false]) for (const late of [6, 31, 300]) test(`an order closed ${late} minutes on is found behind hundreds of other commands, ${kept ? "kept on the run" : "on a run from before it was kept"}`, async () => {
    const w = await world([box("a"), box("b")]);
    const { run_id } = (await w.start()) as any;
    const first = (await w.run(run_id)).runner_device;
    const at = Date.now() - (late + 1) * 60_000;
    await w.t.run(async (ctx) => {
      for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.patch(c._id, { executed_at: at + late * 60_000, error: "expired_ttl" });
      for (let i = 0; i < 600; i++) await ctx.db.insert("daemon_commands", { user_id: w.me, command: "resume_session", created_at: at, executed_at: at + i } as any);
      await ctx.db.patch(run_id, { updated_at: at, ...(kept ? {} : { start_order: undefined }) } as any);
    });
    await w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: "t", device: "x" });
    expect((await w.run(run_id)).runner_device).toBe(first === "a" ? "b" : "a");
  });

  test("an order that expired unread is sent again to a machine that is back, and the run waits while none is", async () => {
    const w = await world([box("a")]);
    const { run_id } = (await w.start()) as any;
    const look = () => w.t.mutation(api.workflow_runs.liveRunsForDevice, { api_token: "t", device: "x" });
    const seen = (last_seen: number) => w.t.run(async (ctx) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.patch(d._id, { last_seen }); });
    await seen(Date.now() - 6 * 60_000);
    await w.t.run(async (ctx) => {
      await ctx.db.patch(run_id, { updated_at: Date.now() - 6 * 60_000 } as any);
      for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.patch(c._id, { executed_at: Date.now() - 1000, error: "expired_ttl" });
    });
    await look();
    expect(await w.run(run_id)).toMatchObject({ status: "pending", anywhere: { waiting: expect.any(Number) } });
    expect((await w.run(run_id)).runner_device).toBeUndefined();
    await seen(Date.now());
    await look();
    expect(await w.run(run_id)).toMatchObject({ status: "pending", runner_device: "a" });
    expect(await w.orders()).toEqual(["a"]);
    await look();
    expect(await w.orders()).toEqual(["a"]);
  });

  test("loses it when it never took the order, which is withdrawn", async () => {
    const w = await silent({ took: false, binds: false });
    expect(await w.run(w.run_id)).toMatchObject({ status: "pending", runner_device: w.next });
    expect(await w.orders()).toEqual([w.next]);
  });
});
