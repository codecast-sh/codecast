import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { reissueStrandedCloudSpawns } from "./cloudPlacement";
import { hashToken } from "./apiTokens";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { startParkedSessions } from "./deviceReservation";
import { getFunctionName } from "convex/server";
import { catchUpCameOnline, daemonHeartbeat } from "./users";

// A row parked while no laptop was online carries "Waiting for <laptop> to
// come online"; the beat that ends that wait is the daemon's REAL heartbeat
// (users.daemonHeartbeat upserts the device row itself — nothing calls
// devices.registerDevice), so the catch-up has to run there.
const USER = "users_1" as any;
const TOKEN = "laptop-token";
const stale = () => Date.now() - DEVICE_ONLINE_MS - 60_000;

async function fixture(opts: { laptopLastSeen: number; laptopRoots?: string[]; extraDevices?: any[] }) {
  return makeFakeDb({
    users: [{ _id: USER, cli_version: "1.0.0" }],
    api_tokens: [{ _id: "tok_1", user_id: USER, token_hash: await hashToken(TOKEN), name: "laptop", created_at: 1, last_used_at: 1 }],
    devices: [
      { _id: "dev_host", user_id: USER, device_id: "host", label: "Linux - ip-1-2-3-4", platform: "linux", is_remote: true, last_seen: stale() },
      { _id: "dev_laptop", user_id: USER, device_id: "laptop", label: "macOS - MacBook", platform: "darwin", is_remote: false, last_seen: opts.laptopLastSeen, local_project_roots: opts.laptopRoots ?? ["/Users/me/app"] },
      ...(opts.extraDevices ?? []),
    ],
    conversations: [{ _id: "conv_1", user_id: USER, session_id: "s", project_path: "/Users/me/app", git_root: "/Users/me/app", owner_device_id: "host", cloud_placement: "pending", cloud_placement_token: "tok", session_error: "Waiting for MacBook to come online to prepare the cloud host" }],
    daemon_commands: [],
    system_config: [],
    team_memberships: [],
  });
}

type Scheduled = { name: string; args: any };
const ctx = (db: any, scheduled: Scheduled[] = []) => ({
  db,
  scheduler: { runAfter: async (_delay: number, ref: any, args: any) => { scheduled.push({ name: getFunctionName(ref), args }); } },
});
const beatOnly = async (db: any, over: Record<string, unknown> = {}) => {
  const scheduled: Scheduled[] = [];
  const reply = await (daemonHeartbeat as any)._handler(ctx(db, scheduled), {
    api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, device_id: "laptop", device_label: "macOS - MacBook",
    is_remote_device: false, local_project_roots: ["/Users/me/app"], ...over,
  });
  return { reply, catchUps: scheduled.filter((s) => s.name === "users:catchUpCameOnline") };
};
// The beat, then the catch-up it scheduled, as the scheduler would run them.
const beat = async (db: any, over: Record<string, unknown> = {}) => {
  const { reply, catchUps } = await beatOnly(db, over);
  for (const c of catchUps) await (catchUpCameOnline as any)._handler(ctx(db), c.args);
  return reply;
};
const spawns = (db: any) => db._tables.daemon_commands.filter((c: any) => c.command === "cloud_spawn");

describe("daemonHeartbeat re-issues stranded cloud_spawns on a local device's offline→online transition", () => {
  test("the transition beat re-issues to this laptop with the row's token and clears the waiting error", async () => {
    const db = await fixture({ laptopLastSeen: stale() });
    const reply = await beat(db);
    expect(reply.error).toBeUndefined();
    expect(spawns(db)).toHaveLength(1);
    expect(spawns(db)[0].target_device_id).toBe("laptop");
    expect(JSON.parse(spawns(db)[0].args)).toEqual({ conversation_id: "conv_1", cloud_device_id: "host", placement_token: "tok" });
    expect((await db.get("conv_1")).session_error).toBeUndefined();
    // (The same beat's reply would carry the command too; the fake db stamps
    // no _creationTime, which the poll's TTL filter reads, so not asserted.)
  });

  test("a per-beat online heartbeat does not scan, and a second transition does not double-issue a live command", async () => {
    const online = await fixture({ laptopLastSeen: Date.now() - 10_000 });
    await beat(online);
    expect(spawns(online)).toHaveLength(0);

    const db = await fixture({ laptopLastSeen: stale() });
    await beat(db);
    await db.patch("dev_laptop", { last_seen: stale() });
    await beat(db);
    expect(spawns(db)).toHaveLength(1);
  });

  test("the host's own beat and a remote box's beat never re-issue", async () => {
    const db = await fixture({ laptopLastSeen: stale() });
    await beat(db, { device_id: "host", device_label: "Linux - ip-1-2-3-4", platform: "linux", is_remote_device: true, local_project_roots: [] });
    expect(spawns(db)).toHaveLength(0);
  });

  test("a park whose `cast cloud start` already failed is left alone until a human re-picks", async () => {
    // Without this the box is woken, and the error the human is reading is
    // cleared, on every laptop that comes back online.
    const db = await fixture({ laptopLastSeen: stale() });
    await db.patch("conv_1", { cloud_placement_failed_at: Date.now() - 60_000, session_error: "cloud host preparation failed (exit 1): no space left on device" });
    await beat(db);
    expect(spawns(db)).toHaveLength(0);
    expect((await db.get("conv_1")).session_error).toContain("no space left on device");
  });

  test("an online laptop holding the checkout is preferred over the one that just came back", async () => {
    const db = await fixture({
      laptopLastSeen: stale(),
      laptopRoots: [],
      extraDevices: [{ _id: "dev_desk", user_id: USER, device_id: "desk", label: "macOS - Desk", platform: "darwin", is_remote: false, last_seen: Date.now() - 5_000, local_project_roots: ["/Users/me/app"] }],
    });
    await beat(db, { local_project_roots: [] });
    expect(spawns(db)).toHaveLength(1);
    expect(spawns(db)[0].target_device_id).toBe("desk");
  });
});

// A laptop minutes late is back before its command expires, so its return sends nothing. Overloaded, it may still not
// pick the command up in time, and it will not "come online" again: the expiry itself sends the start once more.
describe("a start nobody picked up before it expired", () => {
  const hostBeat = { device_id: "host", device_label: "Linux - ip-1-2-3-4", platform: "linux", is_remote_device: true, local_project_roots: [] };
  const expiredBeat = async (laptopLastSeen: number, over: Record<string, unknown> = {}) => {
    const db = await fixture({ laptopLastSeen });
    const at = Date.now() - 6 * 60_000;
    await db.insert("daemon_commands", { user_id: USER, command: "cloud_spawn", args: JSON.stringify({ conversation_id: "conv_1", cloud_device_id: "host", placement_token: "tok" }), created_at: at, _creationTime: at, target_device_id: "laptop", ...over });
    const scheduled: Scheduled[] = [];
    await (daemonHeartbeat as any)._handler(ctx(db, scheduled), { api_token: TOKEN, version: "1.0.0", pid: 1, ...hostBeat });
    for (const s of scheduled.filter((s) => s.name === "deviceReservation:startParkedSessions")) await (startParkedSessions as any)._handler(ctx(db), s.args);
    return db;
  };

  test("is sent again to the laptop that is online", async () => {
    const db = await expiredBeat(Date.now() - 10_000);
    expect(spawns(db).map((c: any) => [c.target_device_id, c.error])).toEqual([["laptop", "expired_ttl"], ["laptop", undefined]]);
    expect((await db.get("conv_1")).session_error).toBeUndefined();
  });

  test("waits while the laptop is away, and one that was picked up is not sent twice", async () => {
    expect(spawns(await expiredBeat(stale()))).toHaveLength(1);
    expect(spawns(await expiredBeat(Date.now() - 10_000, { claimed_at: Date.now() - 5.5 * 60_000 }))).toHaveLength(1);
  });
});

describe("a cloud host that is switched off", () => {
  test("its parked session waits, and a laptop that comes back after the reservation is lifted starts it", async () => {
    const db = await fixture({
      laptopLastSeen: stale(),
      extraDevices: [{ _id: "dev_off", user_id: USER, device_id: "off-host", label: "Linux - ip-5-6-7-8", platform: "linux", is_remote: true, last_seen: stale(), reserved_for: "off" }],
    });
    await db.insert("conversations", { ...(await db.get("conv_1")), _id: "conv_off", session_id: "s_off", owner_device_id: "off-host", cloud_placement_token: "tok_off" });
    const parked = () => db._tables.conversations.find((c: any) => c.session_id === "s_off");
    const sent = () => spawns(db).map((c: any) => JSON.parse(c.args).cloud_device_id);
    const before = structuredClone(parked());

    await beat(db);
    expect(sent()).toEqual(["host"]);
    expect(parked()).toEqual(before);

    await db.patch("dev_off", { reserved_for: undefined });
    await db.patch("dev_laptop", { last_seen: stale() });
    await beat(db);
    expect(sent()).toEqual(["host", "off-host"]);
  });

  test("one that runs all the same gets its parked session when it comes online, or when the laptop does, once", async () => {
    const hostBeat = { device_id: "host", device_label: "Linux - ip-1-2-3-4", platform: "linux", is_remote_device: true, local_project_roots: [] };
    const scheduledStarts = async (db: any) => {
      const scheduled: Scheduled[] = [];
      await (daemonHeartbeat as any)._handler(ctx(db, scheduled), { api_token: TOKEN, version: "1.0.0", pid: 1, ...hostBeat });
      const starts = scheduled.filter((s) => s.name === "deviceReservation:startParkedSessions");
      for (const s of starts) await (startParkedSessions as any)._handler(ctx(db), s.args);
      return starts.length;
    };
    const off = async (laptopLastSeen: number, reserved_for: string | undefined = "off until Friday") => {
      const db = await fixture({ laptopLastSeen });
      await db.patch("dev_host", { reserved_for });
      return db;
    };

    const db = await off(Date.now() - 10_000);
    expect(await scheduledStarts(db)).toBe(1);
    expect(spawns(db).map((c: any) => [c.target_device_id, JSON.parse(c.args).cloud_device_id])).toEqual([["laptop", "host"]]);
    expect(await scheduledStarts(db)).toBe(0);
    expect(spawns(db)).toHaveLength(1);

    // No laptop is online when the host comes up: the one that comes back while the host runs sends it.
    const later = await off(stale());
    expect(await scheduledStarts(later)).toBe(1);
    expect(spawns(later)).toHaveLength(0);
    await beat(later);
    expect(spawns(later)).toHaveLength(1);

    // Any other host's return looks for nothing, as before.
    expect(await scheduledStarts(await off(Date.now() - 10_000, "Union CI"))).toBe(0);
  });
});

describe("the catch-up runs outside the beat", () => {
  test("the transition beat reads no conversations and schedules the catch-up once", async () => {
    // Busy cloud hosts write their conversations and commands many times a
    // second. With these reads inside the beat, every beat lost its conflict
    // retries and 500'd, the laptop stayed offline, and each next beat was
    // again a transition beat (MacBook-Pro-182, 2026-10-23).
    const db = await fixture({ laptopLastSeen: stale() });
    const query = db.query.bind(db);
    const read: string[] = [];
    db.query = (table: string) => { read.push(table); return query(table); };
    const { reply, catchUps } = await beatOnly(db);
    expect(reply.error).toBeUndefined();
    expect(read).not.toContain("conversations");
    expect(catchUps.map((c) => c.args)).toEqual([{ user_id: USER, device_id: "laptop" }]);
    expect(spawns(db)).toHaveLength(0);
  });
});

// The catch-up runs as a scheduled mutation, which retries OCC without limit.
// Reading every row a busy host owns (thousands of stations, each written by
// its transcript syncs) made it lose every commit and hold a scheduler slot
// for hours (2026-10-24), so it reads only the rows parked for a laptop.
test("the catch-up reads only parked rows, never every conversation a host runs", async () => {
  const stations = Array.from({ length: 50 }, (_, i) => ({ _id: `station_${i}`, user_id: USER, session_id: `st${i}`, owner_device_id: "host", project_path: "/Users/me/app" }));
  const base = await fixture({ laptopLastSeen: Date.now() - 1_000 });
  const db = makeFakeDb({ ...base._tables, conversations: [...base._tables.conversations, ...stations] });
  const read: any[] = [];
  const spy = {
    ...db,
    query: (table: string) => {
      const q = db.query(table);
      if (table !== "conversations") return q;
      const withIndex = q.withIndex.bind(q);
      return { ...q, withIndex: (name: string, fn: any) => { const r = withIndex(name, fn); return { ...r, collect: async () => { const rows = await r.collect(); read.push(...rows); return rows; } }; } };
    },
  };
  await reissueStrandedCloudSpawns({ db: spy } as any, USER, "laptop");
  expect(spawns(db)).toHaveLength(1);
  expect(read.map((r) => r._id)).toEqual(["conv_1"]);
});
