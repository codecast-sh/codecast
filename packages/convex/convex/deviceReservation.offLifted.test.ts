import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { makeFakeDb } from "./testDb";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { performSetDeviceReservation, sendHeldMoves, startParkedSessions } from "./deviceReservation";
import { claimCloudWake, recoverPending, reconcileCloudWakes, requestRemoteWake, wakeDevicesFor } from "./cloudWake";
import { performBeginSession, performCreateBatch, performFinishSession } from "./sessionMigrations";
import { performRetryFailed } from "./lib/heldMoves";
import { offMachineWaits, reissueWaitingMigrations, runnerRowsOf, WAITING_MIGRATION_LOOKBACK_MS } from "./lib/migrationReissue";
import { summarizeBatch } from "./lib/sessionMigrationPlan";
import { catchUpCameOnline } from "./users";

setDefaultTimeout(30_000);

// A machine that was switched off is opened again: the message, the moves and
// the parked sessions that waited for it go on without anyone sending anything new.
const ME = "u".repeat(31) + "m";
const asleep = () => Date.now() - DEVICE_ONLINE_MS * 3;
const saved = process.env.CAST_CLOUD_WAKE_HOSTS;
beforeEach(() => { delete process.env.CAST_CLOUD_WAKE_HOSTS; });
afterEach(() => { if (saved === undefined) delete process.env.CAST_CLOUD_WAKE_HOSTS; else process.env.CAST_CLOUD_WAKE_HOSTS = saved; });

type Job = { fn: string; args: any; delay: number };
const HANDLERS: Record<string, any> = {
  "cloudWake:recoverPending": recoverPending,
  "deviceReservation:sendHeldMoves": sendHeldMoves,
  "deviceReservation:startParkedSessions": startParkedSessions,
};

function setup(o: { box?: any; laptop?: any; more?: any[]; conversations?: any[]; messageFor?: string; cast?: boolean } = {}) {
  const db = makeFakeDb({
    users: [{ _id: ME, name: "Me" }],
    devices: [
      { _id: "d1", user_id: ME, device_id: "laptop", label: "Laptop", last_seen: Date.now(), ...o.laptop },
      { _id: "d2", user_id: ME, device_id: "box", label: "Box", is_remote: true, last_seen: asleep(), reserved_for: "off", ...o.box },
      { _id: "d3", user_id: ME, device_id: "other", label: "Other", is_remote: true, last_seen: asleep() },
      ...(o.more ?? []),
    ],
    conversations: o.conversations ?? [],
    pending_messages: o.messageFor ? [{ _id: "pm1", conversation_id: o.messageFor, status: "pending" }] : [],
    cast_machines: o.cast ? [{ _id: "cm1", user_id: ME, region: "us-west-2", status: "ready", device_id: "box", instance_id: "i-0123456789abcdef0", held_conversation_ids: [] }] : [],
    daemon_commands: [], migration_batches: [], session_migrations: [], managed_sessions: [],
  });
  const jobs: Job[] = [];
  const ctx: any = { db, scheduler: { runAfter: async (delay: number, fn: any, args: any) => { jobs.push({ delay, fn: getFunctionName(fn), args }); } } };
  const box = () => db.get("d2");
  /** What the scheduler would run at once; a wake and a later look stay listed. */
  const runJobs = async () => {
    for (let i = 0; i < jobs.length; i++) {
      if (jobs[i].delay > 0 || !HANDLERS[jobs[i].fn]) continue;
      const [job] = jobs.splice(i--, 1);
      await HANDLERS[job.fn]._handler(ctx, job.args);
    }
  };
  const reserve = async (purpose: string) => { await performSetDeviceReservation(ctx, ME as any, "box", purpose); await runJobs(); };
  const runners = () => (db._tables.daemon_commands as any[]).map((c) => [c.target_device_id, JSON.parse(c.args).batch_id]);
  const rows = () => db._tables.session_migrations as any[];
  return { db, ctx, jobs, box, runJobs, reserve, runners, rows };
}

const onBox = (id: string, more: any = {}) => ({ _id: id, user_id: ME, session_id: `s-${id}`, agent_type: "claude_code", status: "active", owner_device_id: "box", ...more });
const waiting = { conversations: [onBox("c1", { has_pending_messages: true })], messageFor: "c1" };
const listed = (row: any) => wakeDevicesFor([row], Date.now()).map((d) => d.device_id);

describe("a message that waited wakes the machine once it is no longer switched off", () => {
  test.each([["", "opened"], ["records, until lifted", "kept for records"], ["ci: pool", "kept for ci"]])("a host a laptop wakes (%p, %s)", async (purpose) => {
    const s = setup(waiting);
    expect(await requestRemoteWake(s.ctx, await s.db.get("c1"))).toBe(false);
    expect(listed(await s.box())).toEqual([]);
    await s.reserve(purpose);
    expect(listed(await s.box())).toEqual(["box"]);
  });

  test("a cast machine", async () => {
    const s = setup({ ...waiting, cast: true });
    await s.reserve("");
    const requestAt = (await s.box()).wake_requested_at;
    expect(requestAt).toBeGreaterThan(Date.now() - 5_000);
    expect(s.jobs.map((j) => [j.fn, j.args])).toEqual([["cloudWake:wake", { ownerUserId: ME, deviceId: "box", requestAt }]]);
  });

  test("a message far down the list is found on a later page", async () => {
    const many = Array.from({ length: 120 }, (_, i) => onBox(`c${i}`));
    const s = setup({ conversations: [...many, onBox("late", { has_pending_messages: true })], messageFor: "late" });
    await s.reserve("");
    expect(listed(await s.box())).toEqual(["box"]);
  });

  test("a wake planned before it was switched off, and dropped, is planned again for a cast machine", async () => {
    const s = setup({ ...waiting, cast: true, box: { reserved_for: undefined } });
    await requestRemoteWake(s.ctx, await s.db.get("c1"));
    const { args } = s.jobs[0];
    await s.reserve("off");
    expect(await claimCloudWake(s.ctx, args)).toEqual({ claimed: false, reason: "Reserved" });
    s.jobs.length = 0;
    await reconcileCloudWakes(s.ctx);
    expect(s.jobs).toEqual([]);
    await s.reserve("");
    expect(s.jobs.map((j) => [j.fn, j.args])).toEqual([["cloudWake:wake", args]]);
    expect((await claimCloudWake(s.ctx, args)).claimed).toBe(true);
  });

  test("one that stopped a moment ago still reads as online: it is looked at when that is settled", async () => {
    const s = setup({ ...waiting, box: { last_seen: Date.now() - 60_000 } });
    await s.reserve("");
    const scan = s.jobs.find((j) => j.fn === "cloudWake:recoverPending")!;
    expect(scan.delay).toBeGreaterThan(55_000);
    await s.db.patch("d2", { last_seen: asleep() });
    scan.delay = 0;
    await s.runJobs();
    expect(listed(await s.box())).toEqual(["box"]);
  });
});

describe("nothing is woken", () => {
  const unwoken = async (s: ReturnType<typeof setup>) => {
    expect((await s.box()).wake_requested_at).toBeUndefined();
    expect(s.jobs.filter((j) => j.fn === "cloudWake:wake")).toEqual([]);
  };

  test.each([["open", undefined, "off"], ["off to another off", "off", "off: until later"], ["records to open", "records, until lifted", ""], ["ci to open", "ci: pool", ""]])("%s", async (_name, before, after) => {
    const s = setup({ ...waiting, cast: true, box: { reserved_for: before } });
    await s.reserve(after);
    await unwoken(s);
    // A machine no longer kept for its records gets one look at its stopped sessions (lib/recordsHold.ts).
    expect(s.jobs.map((j) => j.fn)).toEqual(before?.startsWith("records") ? ["accountSwitch:autoSwitchCheck"] : []);
  });

  test("a machine that is online", async () => {
    const s = setup({ ...waiting, cast: true, box: { last_seen: Date.now() } });
    await s.reserve("");
    for (const j of s.jobs) j.delay = 0;
    await s.runJobs();
    await unwoken(s);
  });

  test("a device that is not remote", async () => {
    const s = setup({ ...waiting, box: { is_remote: false } });
    await s.reserve("");
    await unwoken(s);
    expect(s.jobs).toEqual([]);
  });

  test("a machine with nothing waiting, or whose message belongs to a killed session", async () => {
    for (const conversations of [[onBox("c1")], [onBox("c1", { has_pending_messages: true, inbox_killed_at: 1 })]]) {
      const s = setup({ cast: true, conversations, messageFor: "c1" });
      await s.reserve("");
      await unwoken(s);
    }
  });

  test("one that is switched off again before the scan runs", async () => {
    const s = setup({ ...waiting, cast: true });
    await performSetDeviceReservation(s.ctx, ME as any, "box", "");
    await performSetDeviceReservation(s.ctx, ME as any, "box", "off: again");
    await s.runJobs();
    await unwoken(s);
  });
});

describe("a queued move never starts a machine that is switched off", () => {
  const local = (id: string) => onBox(id, { owner_device_id: "laptop" });
  const beat = (s: ReturnType<typeof setup>, device_id = "laptop") => (catchUpCameOnline as any)._handler(s.ctx, { user_id: ME, device_id });
  const settle = (s: ReturnType<typeof setup>) => { for (const c of s.db._tables.daemon_commands) c.executed_at = Date.now(); };
  /** Moves queued a moment ago, before the machine was reserved, whose first runner command is spent. */
  const queued = async (s: ReturnType<typeof setup>, conversation_ids: string[], to: string, at = Date.now() - 1000) => {
    const { reserved_for } = await s.box();
    await s.db.patch("d2", { reserved_for: undefined });
    const { batch_id } = await performCreateBatch(s.ctx, ME as any, { conversation_ids, to_device_id: to }, at);
    await s.db.patch("d2", { reserved_for });
    s.db._tables.daemon_commands.length = 0;
    return batch_id!;
  };
  const handed = async (s: ReturnType<typeof setup>, batch: string, device = "laptop") => (await runnerRowsOf(s.ctx, ME as any, batch, device)).map((r) => r.conversation_id);

  test.each([["to it", "c1", "box"], ["back from it", "c2", "laptop"]])("a move %s is not sent, handed out or begun, and goes out once that is lifted", async (_name, id, to) => {
    const s = setup({ conversations: [local("c1"), onBox("c2")] });
    const batch = await queued(s, [id], to);
    const before = structuredClone(s.rows());
    await beat(s);
    expect(s.runners()).toEqual([]);
    expect(await handed(s, batch)).toEqual([]);
    const begun = await performBeginSession(s.ctx, ME as any, { migration_id: before[0]._id, device_id: "laptop" });
    expect(begun).toEqual({ ok: false, reason: expect.stringContaining("switched off") });
    expect(s.rows()).toEqual(before);
    expect((await s.db.get(id)).migration).toBeUndefined();
    expect(summarizeBatch(s.rows())).toMatchObject({ state: "running", queued: 1, failed: 0 });

    await s.reserve("");
    expect(s.runners()).toEqual([["laptop", batch]]);
    expect(await handed(s, batch)).toEqual([id]);
    expect((await performBeginSession(s.ctx, ME as any, { migration_id: before[0]._id, device_id: "laptop" })).ok).toBe(true);
  });

  test("a session no machine owned: held on the laptop that sends it, it waits when that is off and ends when it is kept for records", async () => {
    const s = setup({ conversations: [onBox("c1", { owner_device_id: undefined })], box: { reserved_for: undefined } });
    const batch = await queued(s, ["c1"], "box");
    const [row] = s.rows();
    expect(row).toMatchObject({ executor_device_id: "laptop", status: "queued" });
    expect(row.from_device_id).toBeUndefined();
    const begin = () => performBeginSession(s.ctx, ME as any, { migration_id: row._id, device_id: "laptop" });

    await s.db.patch("d1", { reserved_for: "off" });
    expect(await handed(s, batch)).toEqual([]);
    expect(await begin()).toEqual({ ok: false, reason: expect.stringContaining("switched off") });
    expect(s.rows()[0].status).toBe("queued");

    await s.db.patch("d1", { reserved_for: "records, until lifted" });
    expect(await begin()).toEqual({ ok: false, reason: expect.stringContaining("kept for its records") });
    expect(s.rows()[0].status).toBe("failed");
    expect((await s.db.get("c1")).migration).toBeUndefined();
  });

  test("a row that waits says for which machine and how it is reserved, and a settled list reads no machine", async () => {
    const s = setup({ box: { reserved_for: "off until Friday" }, conversations: [local("c1"), onBox("c2", { owner_device_id: "other" })] });
    await queued(s, ["c1"], "box");
    await queued(s, ["c2"], "laptop");
    const waits = offMachineWaits(s.ctx, ME as any);
    expect(await Promise.all(s.rows().map(waits))).toEqual(['Box is switched off on purpose (reserved as "off until Friday"), so this move waits until that is lifted', null]);
    const read: string[] = [];
    const settled = offMachineWaits({ db: { query: (table: string) => { read.push(table); return s.db.query(table); } } }, ME as any);
    expect(await settled({ ...s.rows()[0], status: "failed" })).toBeNull();
    expect(read).toEqual([]);
  });

  test.each([["to it", "c1", "box"], ["back from it", "c2", "laptop"]])("a failed move %s is not run again: nothing is queued or sent, and the reason names the reservation", async (_name, id, to) => {
    for (const reserved_for of ["off until Friday", "records, until lifted"]) {
      const s = setup({ box: { reserved_for }, conversations: [local("c1"), onBox("c2")] });
      const batch = await queued(s, [id], to);
      Object.assign(s.rows()[0], { status: "failed", error: "pull failed" });
      const before = structuredClone(s.rows());
      await expect(performRetryFailed(s.ctx, ME as any, batch)).rejects.toThrow(reserved_for.startsWith("off") ? 'Nothing was moved again: Box is switched off on purpose (reserved as "off until Friday")' : "Nothing was moved again: Box is kept for its records");
      expect(s.rows()).toEqual(before);
      expect(s.runners()).toEqual([]);
      await s.db.patch("d2", { reserved_for: "Office builds" });
      expect(await performRetryFailed(s.ctx, ME as any, batch)).toMatchObject({ requeued: 1, refused: [] });
      expect(s.runners()).toEqual([["laptop", batch]]);
    }
  });

  test("running a batch again takes the rows that can move, and the others stay failed and say why", async () => {
    const s = setup({ box: { reserved_for: "off (disk full)" }, conversations: [onBox("c1"), onBox("c2", { owner_device_id: "other" })] });
    const batch = await queued(s, ["c1", "c2"], "laptop");
    for (const r of s.rows()) Object.assign(r, { status: "failed", error: "pull failed" });
    expect(await performRetryFailed(s.ctx, ME as any, batch)).toMatchObject({ requeued: 1, refused: [{ conversation_id: "c1", reason: expect.stringContaining('Box is switched off on purpose (reserved as "off (disk full)")') }] });
    expect(s.rows().map((r) => [r.conversation_id, r.status, r.error])).toEqual([["c1", "failed", expect.stringContaining("not moved again: Box is switched off on purpose")], ["c2", "queued", undefined]]);
    expect(s.runners()).toEqual([["laptop", batch]]);
  });

  test("a batch with other rows is sent, and only those are handed out", async () => {
    const s = setup({ conversations: [onBox("c1"), onBox("c2", { owner_device_id: "other" })] });
    const batch = await queued(s, ["c1", "c2"], "laptop");
    await beat(s);
    expect(s.runners()).toEqual([["laptop", batch]]);
    expect(await handed(s, batch)).toEqual(["c2"]);
    s.rows().find((r) => r.conversation_id === "c2").status = "done";
    expect(summarizeBatch(s.rows())).toMatchObject({ state: "running", done: 1, queued: 1 });
    // With its other rows through, the batch has nothing left to send.
    settle(s);
    await beat(s);
    expect(s.runners()).toHaveLength(1);
  });

  test("lifted while the runner is still on the batch's other rows: the waiting row is sent when it is through", async () => {
    const s = setup({ conversations: [onBox("c1"), onBox("c2", { owner_device_id: "other" })] });
    const batch = await queued(s, ["c1", "c2"], "laptop");
    const other = s.rows().find((r) => r.conversation_id === "c2");
    other.status = "transferring";
    await s.reserve("");
    expect(s.runners()).toEqual([]);
    const again = () => { const j = s.jobs.find((j) => j.fn === "deviceReservation:sendHeldMoves")!; expect(j.delay).toBeGreaterThan(60_000); j.delay = 0; return s.runJobs(); };
    other.status = "done";
    await again();
    expect(s.runners()).toEqual([["laptop", batch]]);
    // Sent once while the command is on its way, and not looked at again once the row is taken.
    await again();
    expect(s.runners()).toHaveLength(1);
    s.rows().find((r) => r.conversation_id === "c1").status = "done";
    await again();
    expect(s.runners()).toHaveLength(1);
    expect(s.jobs.filter((j) => j.fn === "deviceReservation:sendHeldMoves")).toEqual([]);
  });

  test("an executor that is offline when it is lifted gets the row when it comes online", async () => {
    const s = setup({ conversations: [local("c1")], laptop: { last_seen: asleep() } });
    const batch = await queued(s, ["c1"], "box");
    await s.reserve("");
    expect(s.runners()).toEqual([]);
    await beat(s);
    expect(s.runners()).toEqual([["laptop", batch]]);
  });

  test("switched off again before the moves are sent: nothing goes out", async () => {
    const s = setup({ conversations: [local("c1")] });
    await queued(s, ["c1"], "box");
    await performSetDeviceReservation(s.ctx, ME as any, "box", "");
    await performSetDeviceReservation(s.ctx, ME as any, "box", "off");
    await s.runJobs();
    expect(s.runners()).toEqual([]);
  });

  test("a cancelled batch, one for another machine and one older than the lookback stay as they are", async () => {
    const s = setup({ conversations: [local("c1"), local("c2"), local("c3")] });
    const cancelled = await queued(s, ["c1"], "box");
    s.db._tables.migration_batches.find((b: any) => b.batch_id === cancelled).cancelled_at = Date.now();
    await queued(s, ["c2"], "other");
    await queued(s, ["c3"], "box", Date.now() - WAITING_MIGRATION_LOOKBACK_MS - 60_000);
    const before = structuredClone(s.rows());
    await s.reserve("");
    expect(s.runners()).toEqual([]);
    expect(s.rows()).toEqual(before);
  });

  test("a laptop that is switched off holds its moves the same way, in both directions", async () => {
    const s = setup({ conversations: [local("c1"), onBox("c2")], box: { reserved_for: undefined } });
    const out = await queued(s, ["c1"], "box");
    const back = await queued(s, ["c2"], "laptop");
    await s.db.patch("d1", { reserved_for: "off" });
    const before = structuredClone(s.rows());
    await beat(s);
    expect(s.runners()).toEqual([]);
    expect([await handed(s, out), await handed(s, back)]).toEqual([[], []]);
    for (const row of before) expect(await performBeginSession(s.ctx, ME as any, { migration_id: row._id, device_id: "laptop" })).toMatchObject({ ok: false });
    expect(s.rows()).toEqual(before);
    await performSetDeviceReservation(s.ctx, ME as any, "laptop", "");
    await s.runJobs();
    expect(s.runners().map(([, batch]) => batch).sort()).toEqual([out, back].sort());
  });

  // Kept for its records after the move was queued: the row ends and says why, and nothing was started for it.
  test.each([["to it", "c1", "box", "nothing moves there"], ["off it", "c2", "laptop", "its sessions stay there"]])("a queued move %s ends when the machine is kept for its records", async (_name, id, to, why) => {
    const s = setup({ conversations: [local("c1"), onBox("c2")], box: { reserved_for: "records, until lifted" } });
    await queued(s, [id], to);
    const begun = await performBeginSession(s.ctx, ME as any, { migration_id: s.rows()[0]._id, device_id: "laptop" });
    expect(begun).toEqual({ ok: false, reason: expect.stringContaining(why) });
    expect(s.rows()[0]).toMatchObject({ status: "failed", error: expect.stringContaining("Box is kept for its records") });
    expect((await s.db.get(id)).migration).toBeUndefined();
    expect(s.runners()).toEqual([]);
  });

  test("a machine kept for its records while the files were on their way does not get the session", async () => {
    const s = setup({ conversations: [local("c1")], box: { reserved_for: undefined } });
    await queued(s, ["c1"], "box");
    const migration_id = s.rows()[0]._id;
    expect((await performBeginSession(s.ctx, ME as any, { migration_id, device_id: "laptop" })).ok).toBe(true);
    await s.db.patch("d2", { reserved_for: "records, until lifted" });
    expect(await performFinishSession(s.ctx, ME as any, { migration_id, project_path: "/x" })).toEqual({ ok: false, reason: expect.stringContaining("Box is kept for its records") });
    expect((await s.db.get("c1")).owner_device_id).toBe("laptop");
  });

  test.each([undefined, "ci: pool"])("a machine reserved as %p takes its moves as before", async (reserved_for) => {
    const s = setup({ conversations: [local("c1")], box: { reserved_for } });
    const batch = await queued(s, ["c1"], "box");
    expect(await reissueWaitingMigrations(s.ctx, ME as any, "laptop")).toHaveLength(1);
    expect(await handed(s, batch)).toEqual(["c1"]);
    expect((await performBeginSession(s.ctx, ME as any, { migration_id: s.rows()[0]._id, device_id: "laptop" })).ok).toBe(true);
  });
});

describe("a session parked on a machine that was switched off starts once that is lifted", () => {
  const parked = (id: string, more: any = {}) => onBox(id, {
    cloud_placement: "pending", cloud_placement_token: `tok-${id}`, project_path: "/Users/me/app", git_root: "/Users/me/app",
    session_error: "Waiting for Laptop to come online to prepare the cloud host", ...more,
  });
  const linux = { box: { platform: "linux" } };
  const starts = (s: ReturnType<typeof setup>) => (s.db._tables.daemon_commands as any[]).filter((c) => c.command === "cloud_spawn")
    .map((c) => { const a = JSON.parse(c.args); return [c.target_device_id, a.conversation_id, a.cloud_device_id, a.placement_token]; });
  const started = [["laptop", "c1", "box", "tok-c1"]];

  test("the laptop stays online: the start goes out once, and lifting it a second time sends nothing more", async () => {
    const s = setup({ ...linux, conversations: [parked("c1")] });
    await s.reserve("off: longer");
    expect(starts(s)).toEqual([]);
    await s.reserve("");
    expect(starts(s)).toEqual(started);
    expect((await s.db.get("c1")).session_error).toBeUndefined();
    await s.reserve("");
    await s.reserve("off");
    await s.reserve("");
    expect(starts(s)).toEqual(started);
  });

  test("a start already under way is not doubled", async () => {
    const s = setup({ ...linux, conversations: [parked("c1")] });
    await s.db.insert("daemon_commands", { user_id: ME, command: "cloud_spawn", target_device_id: "laptop", created_at: Date.now() - 10 * 60_000, claimed_at: Date.now() - 9 * 60_000, args: JSON.stringify({ conversation_id: "c1", cloud_device_id: "box", placement_token: "tok-c1" }) });
    await s.reserve("");
    expect(starts(s)).toEqual(started);
  });

  test("no laptop is online: nothing is sent, and the one that comes back sends it", async () => {
    const s = setup({ ...linux, laptop: { last_seen: asleep() }, conversations: [parked("c1")] });
    await s.reserve("");
    expect(starts(s)).toEqual([]);
    await s.db.patch("d1", { last_seen: Date.now() });
    await (catchUpCameOnline as any)._handler(s.ctx, { user_id: ME, device_id: "laptop" });
    expect(starts(s)).toEqual(started);
  });

  test("an account without a laptop: nothing is sent and nothing throws", async () => {
    const s = setup({ ...linux, laptop: { is_remote: true }, conversations: [parked("c1")] });
    await s.reserve("");
    expect(starts(s)).toEqual([]);
  });

  test("only this machine's sessions start, and not one whose start failed or that was killed", async () => {
    const s = setup({
      ...linux,
      more: [{ _id: "d4", user_id: ME, device_id: "host-2", label: "Host 2", platform: "linux", is_remote: true, last_seen: asleep() }],
      conversations: [parked("c1"), parked("c2", { owner_device_id: "host-2" }), parked("c3", { cloud_placement_failed_at: 1 }), parked("c4", { inbox_killed_at: 1 })],
    });
    await s.reserve("");
    expect(starts(s)).toEqual(started);
  });

  test("switched off again before the start is sent: nothing goes out", async () => {
    const s = setup({ ...linux, conversations: [parked("c1")] });
    await performSetDeviceReservation(s.ctx, ME as any, "box", "");
    await performSetDeviceReservation(s.ctx, ME as any, "box", "off");
    await s.runJobs();
    expect(starts(s)).toEqual([]);
  });
});

test("through the public functions: the runner's batch leaves the row out, and lifting the reservation schedules every part", async () => {
  const t = convexTest(schema, allModules);
  const TOKEN = "off-lifted-test-token";
  const now = Date.now();
  await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "me" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "laptop", platform: "darwin", last_seen: now } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "box", platform: "linux", is_remote: true, last_seen: asleep(), reserved_for: "off" } as any);
    await ctx.db.insert("migration_batches", { user_id: user, batch_id: "mg-abcd1234", to_device_id: "box", created_at: now, updated_at: now, wait_for_idle_ms: 0, concurrency: 1, executor_device_ids: ["laptop"] } as any);
    const conversation_id = await ctx.db.insert("conversations", {
      user_id: user, session_id: "s-1", agent_type: "claude_code", started_at: now, updated_at: now, message_count: 1, status: "active", owner_device_id: "laptop",
    } as any);
    await ctx.db.insert("session_migrations", { user_id: user, batch_id: "mg-abcd1234", conversation_id, session_id: "s-1", direction: "to_cloud", from_device_id: "laptop", to_device_id: "box", executor_device_id: "laptop", status: "queued", position: 0, attempt: 0, created_at: now, updated_at: now } as any);
  });
  const batch = () => t.query(api.sessionMigrations.runnerBatch, { api_token: TOKEN, batch_id: "mg-abcd1234", device_id: "laptop" });
  expect((await batch())!.rows).toEqual([]);
  const waitingOn = async () => (await t.query(api.sessionMigrations.listBatches, { api_token: TOKEN }))![0].rows[0].waiting_on;
  expect(await waitingOn()).toBe("this machine is switched off on purpose, so this move waits until that is lifted");
  await t.mutation(api.deviceReservation.setDeviceReservation, { api_token: TOKEN, device_id: "box", purpose: "" });
  expect((await batch())!.rows).toHaveLength(1);
  expect(await waitingOn()).toBeNull();
  const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
  expect(jobs.map((j) => j.name.replace(/\.[jt]s:/, ":")).sort()).toEqual(["cloudWake:recoverPending", "deviceReservation:sendHeldMoves", "deviceReservation:startParkedSessions"]);
  await t.finishInProgressScheduledFunctions();
});
