import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import {
  CLOUD_SPAWN_RUN_MS,
  COMMAND_TTL_MS,
  cloudPlacementNeeded,
  cloudSpawnLive,
  enqueueCloudSpawn,
  liveCloudSpawnFor,
  parkOnCloudHost,
  reissueStrandedCloudSpawns,
  resolveCloudDevice,
  supersedeCloudSpawns,
} from "./cloudPlacement";
import { reportCloudHost, reportPlacementFailure, reportStartBase } from "./cloud";
import { createQuickSession, reconfigureSession, repairSession, restartSession } from "./conversations";
import { resumeConversationSession } from "./daemonCommandUtils";
import { dispatch } from "./dispatch";
import { enqueueStartSession } from "./lib/startQueue";
import { enqueuePendingMessage } from "./pendingMessages";

const ME = "users_me" as any;
const BOT = "users_bot" as any;
const OTHER = "users_other" as any;
const now = () => Date.now();
const online = () => now() - 10_000;
const asleep = () => now() - DEVICE_ONLINE_MS - 60_000;

const host = () => ({ _id: "dev_host", user_id: ME, device_id: "host", label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true, last_seen: asleep(), local_project_roots: ["/home/ubuntu/work/app"], cloud_host: { managed_by: "laptop", state: "stopped", at: now() } });
/** A host no laptop reports on, so nothing says which laptop manages it. */
const unreported = () => ({ ...host(), cloud_host: undefined });
const laptop = (over: Record<string, any> = {}) => ({ _id: "dev_laptop", user_id: ME, device_id: "laptop", label: "macOS - MacBook", platform: "darwin", is_remote: false, last_seen: online(), local_project_roots: ["/Users/me/src/app"], ...over });
const oldLaptop = (over: Record<string, any> = {}) => ({ _id: "dev_old", user_id: ME, device_id: "old-laptop", label: "macOS - Old", platform: "darwin", is_remote: false, last_seen: online() - 5_000, local_project_roots: [], ...over });

function fixture(opts: { devices?: any[]; conversations?: any[]; commands?: any[]; users?: any[] } = {}) {
  return makeFakeDb({
    users: opts.users ?? [{ _id: ME }, { _id: BOT, is_bot: true }, { _id: OTHER }],
    devices: opts.devices ?? [host(), laptop()],
    conversations: opts.conversations ?? [],
    daemon_commands: opts.commands ?? [],
  });
}
const blankRow = (over: Record<string, any> = {}) => ({ _id: "conv_1", user_id: ME, session_id: "sess-1", project_path: "/Users/me/src/app", git_root: "/Users/me/src/app", message_count: 0, status: "active", ...over });
const spawnArgs = (c: any) => JSON.parse(c.args);
const spawns = (db: any) => db._tables.daemon_commands.filter((c: any) => c.command === "cloud_spawn");

describe("resolveCloudDevice — the caller's own wake-on-use host", () => {
  test("returns the host and rejects another user's device, a laptop, and a bot owner", async () => {
    const db = fixture({ devices: [host(), laptop(), { ...host(), _id: "dev_x", user_id: OTHER, device_id: "other-host" }, { ...host(), _id: "dev_b", user_id: BOT, device_id: "bot-host" }] });
    expect((await resolveCloudDevice({ db }, ME, "host")).device_id).toBe("host");
    await expect(resolveCloudDevice({ db }, ME, "other-host")).rejects.toThrow("Not a cloud host you own");
    await expect(resolveCloudDevice({ db }, ME, "laptop")).rejects.toThrow("Not a cloud host you own");
    await expect(resolveCloudDevice({ db }, BOT, "bot-host")).rejects.toThrow("Not a cloud host you own");
  });
});

describe("cloudPlacementNeeded — the chokepoint's upgrade rule", () => {
  const base = () => ({ callerUserId: ME, runnerUserId: ME, conv: blankRow(), targetDeviceId: "host", paths: ["/Users/me/src/app"] });

  test.each(["linux", "darwin"])("caller=runner + own %s remote + a laptop path → the host", async (platform) => {
    const db = fixture({ devices: [{ ...host(), platform, local_project_roots: [platform === "darwin" ? "/Users/codecast/work/app" : "/home/ubuntu/work/app"] }, laptop()] });
    expect((await cloudPlacementNeeded({ db }, base()))?.device_id).toBe("host");
  });

  test("caller ≠ runner (an agent box), a bot runner, or no caller → null", async () => {
    const db = fixture();
    expect(await cloudPlacementNeeded({ db }, { ...base(), callerUserId: OTHER })).toBeNull();
    expect(await cloudPlacementNeeded({ db }, { ...base(), callerUserId: undefined })).toBeNull();
    const botDb = fixture({ devices: [{ ...host(), user_id: BOT }, { ...laptop(), user_id: BOT }] });
    expect(await cloudPlacementNeeded({ db: botDb }, { ...base(), callerUserId: BOT, runnerUserId: BOT })).toBeNull();
  });

  test("a row already pending or already holding a worktree → null", async () => {
    const db = fixture();
    expect(await cloudPlacementNeeded({ db }, { ...base(), conv: blankRow({ cloud_placement: "pending" }) })).toBeNull();
    expect(await cloudPlacementNeeded({ db }, { ...base(), conv: blankRow({ worktree_path: "/home/ubuntu/work/app/.codecast/worktrees/x" }) })).toBeNull();
  });

  test("a host-native path, an ambiguous path, or a foreign id → null", async () => {
    const db = fixture();
    expect(await cloudPlacementNeeded({ db }, { ...base(), paths: ["/home/ubuntu/work/app/.codecast/worktrees/x"] })).toBeNull();
    expect(await cloudPlacementNeeded({ db }, { ...base(), paths: ["/opt/thing"] })).toBeNull();
    expect(await cloudPlacementNeeded({ db }, { ...base(), targetDeviceId: "nope" })).toBeNull();
    const macDb = fixture({ devices: [{ ...host(), platform: "darwin", local_project_roots: ["/Users/codecast/work/app"] }, laptop()] });
    expect(await cloudPlacementNeeded({ db: macDb }, { ...base(), paths: ["/Users/codecast/work/app/.codecast/worktrees/x"] })).toBeNull();
  });

  test("a remote device no laptop manages (another user's daemon on the box) → null: a plain start there", async () => {
    const { cloud_host: _, ...peer } = { ...host(), _id: "dev_peer", device_id: "peer", last_seen: online() };
    const db = fixture({ devices: [host(), peer, laptop()] });
    expect(await cloudPlacementNeeded({ db }, { ...base(), targetDeviceId: "peer" })).toBeNull();
    expect((await cloudPlacementNeeded({ db }, base()))?.device_id).toBe("host");
  });

  test("a runner with no local device → null (nothing could prepare)", async () => {
    const db = fixture({ devices: [host()] });
    expect(await cloudPlacementNeeded({ db }, base())).toBeNull();
  });
});

describe("enqueueCloudSpawn — which laptop prepares", () => {
  test("prefers the online local whose roots cover the path over a more recent one without", async () => {
    const db = fixture({ devices: [host(), laptop({ last_seen: online() - 20_000 }), oldLaptop({ last_seen: online() })] });
    const r = await enqueueCloudSpawn({ db }, ME, { conversationId: "conv_1" as any, cloudDeviceId: "host", projectPath: "/Users/me/src/app", token: "t1" });
    expect(r.preparerOnline).toBe(true);
    const cmd = await db.get(r.commandId);
    expect(cmd.target_device_id).toBe("laptop");
    expect(spawnArgs(cmd)).toEqual({ conversation_id: "conv_1", cloud_device_id: "host", placement_token: "t1" });
  });

  test("with no checkout holder the most recent online local wins; offline falls to the most recent local", async () => {
    const db = fixture({ devices: [unreported(), laptop({ last_seen: online() - 20_000, local_project_roots: [] }), oldLaptop({ last_seen: online() })] });
    const r = await enqueueCloudSpawn({ db }, ME, { conversationId: "conv_1" as any, cloudDeviceId: "host", projectPath: "/Users/me/src/other" });
    expect((await db.get(r.commandId)).target_device_id).toBe("old-laptop");
    const offline = fixture({ devices: [unreported(), laptop({ last_seen: asleep() - 1000 }), oldLaptop({ last_seen: asleep() })] });
    const r2 = await enqueueCloudSpawn({ db: offline }, ME, { conversationId: "conv_1" as any, cloudDeviceId: "host" });
    expect(r2.preparerOnline).toBe(false);
    expect((await offline.get(r2.commandId)).target_device_id).toBe("old-laptop");
  });

  test("the re-issue's nominated laptop ranks below an online checkout holder and above a more recent online local", async () => {
    // `laptop` holds the checkout and is online; `old-laptop` (no roots) just came back.
    const holder = fixture({ devices: [host(), laptop(), oldLaptop({ last_seen: online() + 1_000 })] });
    const r1 = await enqueueCloudSpawn({ db: holder }, ME, { conversationId: "conv_1" as any, cloudDeviceId: "host", projectPath: "/Users/me/src/app", preparerDeviceId: "old-laptop" });
    expect(r1.preparer.device_id).toBe("laptop");
    // Nobody holds the checkout: the nominated laptop beats the more recent one.
    const nobody = fixture({ devices: [unreported(),laptop({ local_project_roots: [], last_seen: online() + 1_000 }), oldLaptop()] });
    const r2 = await enqueueCloudSpawn({ db: nobody }, ME, { conversationId: "conv_1" as any, cloudDeviceId: "host", projectPath: "/Users/me/src/app", preparerDeviceId: "old-laptop" });
    expect(r2.preparer.device_id).toBe("old-laptop");
    // A nominated laptop that is not online is not preferred over one that is.
    const offlineNominee = fixture({ devices: [host(), laptop({ local_project_roots: [] }), oldLaptop({ last_seen: asleep() })] });
    const r3 = await enqueueCloudSpawn({ db: offlineNominee }, ME, { conversationId: "conv_1" as any, cloudDeviceId: "host", projectPath: "/Users/me/src/app", preparerDeviceId: "old-laptop" });
    expect(r3.preparer.device_id).toBe("laptop");
  });

  test("throws only when the user has no local device at all", async () => {
    const db = fixture({ devices: [host()] });
    await expect(enqueueCloudSpawn({ db }, ME, { conversationId: "conv_1" as any, cloudDeviceId: "host" })).rejects.toThrow("No laptop can prepare the cloud host");
  });
});

describe("parkOnCloudHost — park, idempotency, retry", () => {
  test("patches owner/pending/token, releases the prior owner, inserts one cloud_spawn carrying the token", async () => {
    const db = fixture({ conversations: [blankRow({ owner_device_id: "laptop" })] });
    const conv = await db.get("conv_1");
    const id = await parkOnCloudHost({ db }, ME, conv, "host", { projectPath: "/Users/me/src/app" });
    expect(id).not.toBeNull();
    const row = await db.get("conv_1");
    expect(row).toMatchObject({ owner_device_id: "host", cloud_placement: "pending" });
    expect(typeof row.cloud_placement_token).toBe("string");
    expect(row.session_error).toBeUndefined();
    const spawn = spawns(db);
    expect(spawn).toHaveLength(1);
    expect(spawnArgs(spawn[0]).placement_token).toBe(row.cloud_placement_token);
    expect(spawn[0].target_device_id).toBe("laptop");
    const release = db._tables.daemon_commands.find((c: any) => c.command === "release_session");
    expect(release).toMatchObject({ target_device_id: "laptop", user_id: ME });
  });

  test("a second park with a live cloud_spawn is a no-op; an expired one re-enqueues with a NEW token and clears the error", async () => {
    const db = fixture({ conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    // Snapshot: the fake db's get() hands back the live row.
    const first = { ...(await db.get("conv_1")) };
    expect(await parkOnCloudHost({ db }, ME, first, "host")).toBeNull();
    expect(spawns(db)).toHaveLength(1);
    // The daemon ran it and failed: executed_at set, session_error on the row.
    await db.patch(spawns(db)[0]._id, { executed_at: now(), error: "cloud host preparation failed (exit 1)" });
    await db.patch("conv_1", { session_error: "cloud host preparation failed (exit 1)" });
    const again = await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    expect(again).not.toBeNull();
    const row = await db.get("conv_1");
    expect(row.cloud_placement_token).not.toBe(first.cloud_placement_token);
    expect(row.session_error).toBeUndefined();
    expect(spawns(db)).toHaveLength(2);
    expect(spawnArgs(spawns(db)[1]).placement_token).toBe(row.cloud_placement_token);
  });

  test("a command past the poll TTL no longer counts as live", async () => {
    const db = fixture({ conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    await db.patch(spawns(db)[0]._id, { created_at: now() - COMMAND_TTL_MS - 1 });
    expect(await liveCloudSpawnFor({ db }, ME, "conv_1" as any)).toBeNull();
    expect(await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host")).not.toBeNull();
    expect(spawns(db)).toHaveLength(2);
    // The stale one was superseded rather than left to be claimed later.
    expect(spawns(db)[0]).toMatchObject({ error: "superseded" });
  });

  test("a pathless park is tokenless with no cloud_spawn (nothing to prepare); the prior owner is still released", async () => {
    const db = fixture({ conversations: [blankRow({ owner_device_id: "laptop", project_path: undefined, git_root: undefined, session_error: "old" })] });
    expect(await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host")).toBeNull();
    const row = await db.get("conv_1");
    expect(row).toMatchObject({ owner_device_id: "host", cloud_placement: "pending" });
    expect(row.cloud_placement_token).toBeUndefined();
    expect(row.session_error).toBeUndefined();
    expect(spawns(db)).toHaveLength(0);
    expect(db._tables.daemon_commands.map((c: any) => c.command)).toEqual(["release_session"]);
    // The catch-up leaves it alone; the folder pick (another park) asks a laptop.
    expect(await reissueStrandedCloudSpawns({ db }, ME, "laptop")).toBe(0);
    expect(await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host", { projectPath: "/Users/me/src/app" })).not.toBeNull();
    expect(typeof (await db.get("conv_1")).cloud_placement_token).toBe("string");
    expect(spawns(db)).toHaveLength(1);
  });

  test("a workspace change re-parks past a live cloud_spawn (the toggle moved): superseded, fresh token, new mode in the args; isolated drops a stale claim", async () => {
    const db = fixture({ conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host", { workspace: "isolated" });
    const first = { ...(await db.get("conv_1")) };
    expect(await parkOnCloudHost({ db }, ME, { ...first }, "host", { workspace: "isolated" })).toBeNull();
    expect(await parkOnCloudHost({ db }, ME, { ...first }, "host", { workspace: "shared" })).not.toBeNull();
    const row = await db.get("conv_1");
    expect(row.cloud_workspace).toBe("shared");
    expect(row.cloud_placement_token).not.toBe(first.cloud_placement_token);
    expect(spawns(db)).toHaveLength(2);
    expect(spawns(db)[0]).toMatchObject({ error: "superseded" });
    expect(spawnArgs(spawns(db)[1]).workspace).toBe("shared");
    // Back to isolated: the claim a shared attempt stamped is dropped with the mode.
    await db.patch("conv_1", { cloud_checkout_path: "/home/ubuntu/work/app" });
    expect(await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host", { workspace: "isolated" })).not.toBeNull();
    expect((await db.get("conv_1")).cloud_workspace).toBe("isolated");
    expect((await db.get("conv_1")).cloud_checkout_path).toBeUndefined();
    expect(spawnArgs(spawns(db)[2]).workspace).toBe("isolated");
  });

  test("force re-parks past a live cloud_spawn (the folder changed): superseded, fresh token", async () => {
    const db = fixture({ conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    const first = { ...(await db.get("conv_1")) };
    expect(await parkOnCloudHost({ db }, ME, first, "host", { projectPath: "/Users/me/src/other", force: true })).not.toBeNull();
    const row = await db.get("conv_1");
    expect(row.cloud_placement_token).not.toBe(first.cloud_placement_token);
    expect(spawns(db).map((c: any) => c.error)).toEqual(["superseded", undefined]);
    expect(spawnArgs(spawns(db)[1]).placement_token).toBe(row.cloud_placement_token);
  });

  test("a claimed cloud_spawn stays live for the child's full run, past the poll TTL and its expired_ttl stamp", async () => {
    const t = now();
    const base = { command: "cloud_spawn", args: JSON.stringify({ conversation_id: "conv_1" }) };
    expect(cloudSpawnLive({ ...base, created_at: t - 1000 }, t)).toBe(true);
    expect(cloudSpawnLive({ ...base, created_at: t - COMMAND_TTL_MS - 1 }, t)).toBe(false);
    // Claimed 10 minutes ago, still pending (the heartbeat has not swept yet).
    expect(cloudSpawnLive({ ...base, created_at: t - 10 * 60_000, claimed_at: t - 10 * 60_000 }, t)).toBe(true);
    // Swept by the heartbeat: expired_ttl with no result means the child is still running.
    expect(cloudSpawnLive({ ...base, created_at: t - 10 * 60_000, claimed_at: t - 10 * 60_000, executed_at: t - 5 * 60_000, error: "expired_ttl" }, t)).toBe(true);
    // The child reported: done, whichever way.
    expect(cloudSpawnLive({ ...base, created_at: t - 10 * 60_000, claimed_at: t - 10 * 60_000, executed_at: t - 60_000, result: "{\"placed\":true}" }, t)).toBe(false);
    expect(cloudSpawnLive({ ...base, created_at: t - 10 * 60_000, claimed_at: t - 10 * 60_000, executed_at: t - 60_000, error: "cloud host preparation failed (exit 1)" }, t)).toBe(false);
    expect(cloudSpawnLive({ ...base, created_at: t - 10 * 60_000, claimed_at: t - 10 * 60_000, executed_at: t - 60_000, error: "superseded" }, t)).toBe(false);
    // Past the run ceiling the claim no longer counts.
    expect(cloudSpawnLive({ ...base, created_at: t - CLOUD_SPAWN_RUN_MS - 60_000, claimed_at: t - CLOUD_SPAWN_RUN_MS - 1, executed_at: t - 20 * 60_000, error: "expired_ttl" }, t)).toBe(false);
    expect(cloudSpawnLive({ command: "start_session", claimed_at: t }, t)).toBe(false);

    // Through the row: a second park while the swept child runs is a no-op — no second child.
    const db = fixture({ conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    const cmd = spawns(db)[0];
    await db.patch(cmd._id, { created_at: t - 10 * 60_000, claimed_at: t - 10 * 60_000, claimed_by: "boot", executed_at: t - 5 * 60_000, error: "expired_ttl" });
    expect((await liveCloudSpawnFor({ db }, ME, "conv_1" as any))?._id).toBe(cmd._id);
    expect(await parkOnCloudHost({ db }, ME, { ...(await db.get("conv_1")) }, "host")).toBeNull();
    expect(spawns(db)).toHaveLength(1);
    expect(await reissueStrandedCloudSpawns({ db }, ME, "laptop")).toBe(0);
  });

  test("no online laptop → still parks, targets the most-recent laptop, and says it is waiting", async () => {
    const db = fixture({ devices: [host(), laptop({ last_seen: asleep() })], conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    const row = await db.get("conv_1");
    expect(row.cloud_placement).toBe("pending");
    expect(row.session_error).toBe("Waiting for MacBook to come online to prepare the cloud host");
    expect(spawns(db)[0].target_device_id).toBe("laptop");
  });

  test("no laptop at all → throws and leaves the row alone", async () => {
    const db = fixture({ devices: [host()], conversations: [blankRow()] });
    await expect(parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host")).rejects.toThrow("No laptop can prepare");
    expect((await db.get("conv_1")).cloud_placement).toBeUndefined();
  });

  test("supersedeCloudSpawns retires every live cloud_spawn for the row only", async () => {
    const db = fixture({ conversations: [blankRow(), blankRow({ _id: "conv_2" })] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    await parkOnCloudHost({ db }, ME, await db.get("conv_2"), "host");
    expect(await supersedeCloudSpawns({ db }, ME, "conv_1" as any)).toBe(1);
    expect(spawns(db).map((c: any) => c.error)).toEqual(["superseded", undefined]);
  });
});

describe("reissueStrandedCloudSpawns — a laptop's offline→online catch-up", () => {
  test("re-issues for a pending row with no live command and skips killed/completed/placed/tokenless rows and rows with a live command", async () => {
    const db = fixture({
      conversations: [
        blankRow({ _id: "stranded", owner_device_id: "host", cloud_placement: "pending", cloud_placement_token: "tok-1", session_error: "Waiting for MacBook to come online to prepare the cloud host" }),
        blankRow({ _id: "live", owner_device_id: "host", cloud_placement: "pending", cloud_placement_token: "tok-2" }),
        blankRow({ _id: "killed", owner_device_id: "host", cloud_placement: "pending", cloud_placement_token: "tok-3", inbox_killed_at: 1 }),
        blankRow({ _id: "done", owner_device_id: "host", cloud_placement: "pending", cloud_placement_token: "tok-4", status: "completed" }),
        blankRow({ _id: "placed", owner_device_id: "host", worktree_path: "/home/ubuntu/work/app/.codecast/worktrees/x" }),
        blankRow({ _id: "refused", owner_device_id: "host", cloud_placement: "pending" }),
        blankRow({ _id: "laptop-row", owner_device_id: "laptop" }),
      ],
      commands: [{ _id: "cmd_live", user_id: ME, command: "cloud_spawn", args: JSON.stringify({ conversation_id: "live", cloud_device_id: "host", placement_token: "tok-2" }), created_at: now() - 1000, target_device_id: "laptop" }],
    });
    expect(await reissueStrandedCloudSpawns({ db }, ME, "laptop")).toBe(1);
    const issued = spawns(db).filter((c: any) => c._id !== "cmd_live");
    expect(issued).toHaveLength(1);
    expect(issued[0].target_device_id).toBe("laptop");
    expect(spawnArgs(issued[0])).toEqual({ conversation_id: "stranded", cloud_device_id: "host", placement_token: "tok-1" });
    expect((await db.get("stranded")).session_error).toBeUndefined();
    // Idempotent: the fresh command is now live.
    expect(await reissueStrandedCloudSpawns({ db }, ME, "laptop")).toBe(0);
  });
});

// Jan 2 2027, twice: a start went to a laptop that could only refuse it, and the session never began. jx72ksez: the
// laptop with the folder was overloaded and two minutes late, so another online laptop without the folder was asked.
// jx79nerq: the folder's laptop has never managed any cloud host, and the host itself was online all along.
describe("a start never goes to a laptop that is known to refuse it", () => {
  const WAITING = "Waiting for MacBook to come online to prepare the cloud host";
  const late = () => now() - DEVICE_ONLINE_MS - 30_000;
  const admin = (over: Record<string, any> = {}) => ({ _id: "dev_admin", user_id: ME, device_id: "admin", label: "macOS - Admin", platform: "darwin", is_remote: false, last_seen: online(), local_project_roots: ["/Users/administrator/src/app"], ...over });
  const awake = (over: Record<string, any> = {}) => ({ ...host(), last_seen: online(), ...over });
  const starts = (db: any) => db._tables.daemon_commands.filter((c: any) => c.command === "start_session");
  const handlerCtx = (db: any) => ({ db, scheduler: { runAfter: async () => null }, auth: { getUserIdentity: async () => ({ subject: `${ME}|session` }) } });
  const web = (db: any, over: Record<string, any> = {}) => (createQuickSession as any)._handler(handlerCtx(db), { project_path: "/Users/administrator/src/app", git_root: "/Users/administrator/src/app", cloud_device_id: "host", ...over });
  const expire = (db: any) => db.patch(spawns(db).at(-1)._id, { created_at: now() - COMMAND_TTL_MS - 1, executed_at: now(), error: "expired_ttl" });

  test("the folder's laptop is minutes late: the row waits for it, not for another online laptop, and goes on when it is back", async () => {
    const db = fixture({ devices: [host(), laptop({ last_seen: late() }), admin()], conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    expect(spawns(db).map((c: any) => c.target_device_id)).toEqual(["laptop"]);
    expect((await db.get("conv_1")).session_error).toBe(WAITING);

    // Another laptop coming online changes nothing, before and after the command has expired.
    expect(await reissueStrandedCloudSpawns({ db }, ME, "admin")).toBe(0);
    await expire(db);
    expect(await reissueStrandedCloudSpawns({ db }, ME, "admin")).toBe(0);
    expect(spawns(db)).toHaveLength(1);
    expect((await db.get("conv_1")).session_error).toBe(WAITING);

    await db.patch("dev_laptop", { last_seen: online() });
    expect(await reissueStrandedCloudSpawns({ db }, ME, "laptop")).toBe(1);
    expect(spawns(db).at(-1).target_device_id).toBe("laptop");
    expect((await db.get("conv_1")).session_error).toBeUndefined();
  });

  test("back before the command expired: the same command serves, and the row stops saying it waits", async () => {
    const db = fixture({ devices: [host(), laptop({ last_seen: late() }), admin()], conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    await db.patch("dev_laptop", { last_seen: online() });
    expect(await reissueStrandedCloudSpawns({ db }, ME, "laptop")).toBe(0);
    expect(spawns(db)).toHaveLength(1);
    expect((await db.get("conv_1")).session_error).toBeUndefined();
  });

  test("a folder only its home's laptop could have waits for that laptop too; one gone for a day yields to an online one of the same home", async () => {
    const db = fixture({ devices: [host(), laptop({ last_seen: late() }), admin()], conversations: [blankRow({ project_path: "/Users/me/src/new", git_root: "/Users/me/src/new" })] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    expect(spawns(db)[0].target_device_id).toBe("laptop");
    const gone = fixture({ devices: [{ ...host(), cloud_host_reporters: ["old-laptop"] },laptop({ last_seen: now() - 2 * 24 * 60 * 60_000 }), oldLaptop({ local_project_roots: ["/Users/me/src/other"] })], conversations: [blankRow()] });
    await parkOnCloudHost({ db: gone }, ME, await gone.get("conv_1"), "host");
    expect(spawns(gone)[0].target_device_id).toBe("old-laptop");
  });

  test("of two online laptops with the folder, the one that manages the host prepares it", async () => {
    const db = fixture({ devices: [host(), laptop({ last_seen: online() - 20_000 }), oldLaptop({ last_seen: online(), local_project_roots: ["/Users/me/src/app"] })], conversations: [blankRow()] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
    expect(spawns(db)[0].target_device_id).toBe("laptop");
  });

  test("the folder's laptop manages no host and the host is online: every explicit pick starts plainly there, in a worktree of its own", async () => {
    const db = fixture({ devices: [awake(), laptop(), admin()] });
    const id = await web(db);
    const row = await db.get(id);
    expect(row.owner_device_id).toBe("host");
    expect(row.cloud_placement).toBeUndefined();
    expect(row.cloud_placement_token).toBeUndefined();
    expect(row.session_error).toBeUndefined();
    expect(spawns(db)).toEqual([]);
    expect(starts(db).map((c: any) => c.target_device_id)).toEqual(["host"]);
    expect(spawnArgs(starts(db)[0])).toMatchObject({ conversation_id: id, agent_type: "claude", project_path: "/Users/administrator/src/app", isolated: true });

    const shared = fixture({ devices: [awake(), laptop(), admin()] });
    await web(shared, { cloud_workspace: "shared" });
    expect(spawnArgs(starts(shared)[0]).isolated).toBeUndefined();
  });

  test("the new-session page, a re-pick of a blank session, the retry of a failed one and a start that names the host do the same", async () => {
    const path = "/Users/administrator/src/app";
    const fleet = () => [awake(), laptop(), admin()];
    const plain = async (db: any, id: any) => {
      expect(spawns(db).filter((c: any) => !c.executed_at)).toEqual([]);
      expect(starts(db).map((c: any) => c.target_device_id)).toEqual(["host"]);
      expect(spawnArgs(starts(db)[0])).toMatchObject({ isolated: true, model: "opus", effort: "high" });
      const row = await db.get(id);
      expect(row).toMatchObject({ owner_device_id: "host" });
      for (const gone of ["cloud_placement", "cloud_placement_token", "cloud_placement_failed_at", "session_error"]) expect(row[gone]).toBeUndefined();
    };
    const created = fixture({ devices: fleet() });
    await plain(created, await (dispatch as any)._handler(handlerCtx(created), { action: "createSession", args: [{ session_id: "stub-1", agent_type: "claude_code", project_path: path, git_root: path, cloud_device_id: "host", target_device_id: "host", model: "opus", effort: "high" }] }));

    // Asked for the host's own checkout, which nobody holds: its own row, there before the check, is not in its way.
    const sharing = fixture({ devices: fleet() });
    const first = await (dispatch as any)._handler(handlerCtx(sharing), { action: "createSession", args: [{ session_id: "stub-2", agent_type: "claude_code", project_path: path, git_root: path, cloud_device_id: "host", cloud_workspace: "shared" }] });
    expect((await sharing.get(first)).session_error).toBeUndefined();
    expect(starts(sharing).map((c: any) => c.target_device_id)).toEqual(["host"]);
    const second = await (dispatch as any)._handler(handlerCtx(sharing), { action: "createSession", args: [{ session_id: "stub-3", agent_type: "claude_code", project_path: path, git_root: path, cloud_device_id: "host", cloud_workspace: "shared" }] });
    expect((await sharing.get(second)).session_error).toContain("is in use by session");
    expect(starts(sharing)).toHaveLength(1);

    const row = (over: Record<string, any> = {}) => blankRow({ agent_type: "claude_code", project_path: path, git_root: path, model: "claude-opus", effort: "high", ...over });
    const parked = { owner_device_id: "host", cloud_placement: "pending", cloud_placement_token: "tok", cloud_workspace: "isolated" };
    for (const pick of [{ cloud_device_id: "host" }, { target_device_id: "host" }]) {
      const repicked = fixture({ devices: fleet(), conversations: [row(parked)], commands: [{ _id: "cmd_old", user_id: ME, command: "cloud_spawn", args: JSON.stringify({ conversation_id: "conv_1", placement_token: "tok" }), created_at: now() - 1000, target_device_id: "admin" }] });
      await (reconfigureSession as any)._handler(handlerCtx(repicked), { conversation_id: "conv_1", ...pick });
      await plain(repicked, "conv_1");
    }

    const failed = fixture({ devices: fleet(), conversations: [row({ ...parked, cloud_placement_failed_at: 5, session_error: "cloud host preparation failed (exit 1)" })] });
    await resumeConversationSession(handlerCtx(failed) as any, ME, "conv_1" as any);
    await plain(failed, "conv_1");

    const named = fixture({ devices: fleet(), conversations: [row()] });
    await enqueueStartSession({ db: named }, ME, { conversationId: "conv_1" as any, agentType: "claude", projectPath: path, gitRoot: path, sessionId: "sess-1", model: "opus", effort: "high", callerUserId: ME, targetDeviceId: "host" });
    await plain(named, "conv_1");
  });

  describe("Restart on a row still parked on the host", () => {
    const path = "/Users/administrator/src/app";
    const parked = (over: Record<string, any> = {}) => blankRow({ agent_type: "claude_code", project_path: path, git_root: path, owner_device_id: "host", cloud_placement: "pending", cloud_placement_token: "tok", cloud_workspace: "isolated", ...over });
    const failed = { cloud_placement_failed_at: 5, session_error: "cloud host preparation failed (exit 1)" };
    const pendingPair = (db: any) => db._tables.daemon_commands.filter((c: any) => !c.executed_at && ["kill_session", "resume_session"].includes(c.command));
    const press = (db: any, fn: any, request_id?: string) => fn._handler(handlerCtx(db), { conversation_id: "conv_1", ...(request_id ? { request_id } : {}) });

    test.each([["restart", restartSession], ["repair", repairSession]])("%s of a failed start starts it again and never opens an agent its message is held from", async (_name, fn) => {
      const plain = fixture({ devices: [awake(), laptop(), admin()], conversations: [parked(failed)] });
      await press(plain, fn, "req-1");
      expect(pendingPair(plain)).toEqual([]);
      expect(starts(plain).map((c: any) => c.target_device_id)).toEqual(["host"]);
      const row = await plain.get("conv_1");
      expect(row.cloud_placement).toBeUndefined();
      expect(row.session_error).toBeUndefined();

      const prepared = fixture({ conversations: [parked({ ...failed, project_path: "/Users/me/src/app", git_root: "/Users/me/src/app" })] });
      await press(prepared, fn);
      expect(pendingPair(prepared)).toEqual([]);
      expect(spawns(prepared).map((c: any) => c.target_device_id)).toEqual(["laptop"]);
      expect((await prepared.get("conv_1")).cloud_placement_failed_at).toBeUndefined();
    });

    test("the press settles on its own request, and a replay starts nothing more", async () => {
      const db = fixture({ devices: [awake(), laptop(), admin()], conversations: [parked(failed)] });
      await press(db, restartSession, "req-1");
      await press(db, restartSession, "req-1");
      const answered = db._tables.daemon_commands.filter((c: any) => c.request_id === "req-1");
      expect(answered).toHaveLength(1);
      expect(answered[0]).toMatchObject({ command: "resume_session", result: JSON.stringify({ reparked: true }) });
      expect(answered[0].executed_at).toBeGreaterThan(0);
      expect(starts(db)).toHaveLength(1);
    });

    test("Resume makes a start again that nobody is preparing any more, with or without messages", async () => {
      for (const message_count of [0, 3]) {
        const db = fixture({ devices: [awake(), laptop(), admin()], conversations: [parked({ message_count })] });
        expect(await resumeConversationSession(handlerCtx(db) as any, ME, "conv_1" as any)).toEqual({ reparked: true });
        expect(pendingPair(db)).toEqual([]);
        expect(starts(db).map((c: any) => c.target_device_id)).toEqual(["host"]);
      }
    });

    test("a start still being prepared goes on as it is", async () => {
      const live = { _id: "cmd_live", user_id: ME, command: "cloud_spawn", args: JSON.stringify({ conversation_id: "conv_1", placement_token: "tok" }), created_at: now() - 1000, target_device_id: "admin" };
      const db = fixture({ devices: [awake(), laptop(), admin()], conversations: [parked()], commands: [live] });
      await press(db, restartSession);
      await press(db, repairSession);
      await resumeConversationSession(handlerCtx(db) as any, ME, "conv_1" as any);
      expect(pendingPair(db)).toEqual([]);
      expect(starts(db)).toEqual([]);
      expect(spawns(db).map((c: any) => [c._id, c.executed_at])).toEqual([["cmd_live", undefined]]);
      expect((await db.get("conv_1")).cloud_placement_token).toBe("tok");
    });
  });

  test("a plain start carries what it should start from, and the row keeps the choice", async () => {
    const db = fixture({ devices: [awake(), laptop(), admin()] });
    const id = await web(db, { cloud_start_from: "checkout" });
    expect(spawnArgs(starts(db)[0]).start_from).toBe("checkout");
    expect((await db.get(id)).cloud_start_from).toBe("checkout");
    const fresh = fixture({ devices: [awake(), laptop(), admin()] });
    await web(fresh, { cloud_start_from: "origin_main" });
    expect(spawnArgs(starts(fresh)[0]).start_from).toBe("origin_main");
  });

  describe("what the host reports it started from", () => {
    const seed = { source: "origin_main", base: "abc" };
    const old = "It starts from commit abc, 6 days old.";
    const start = (over: Record<string, any> = {}) => ({ _id: "cmd_start", user_id: ME, command: "start_session", args: JSON.stringify({ conversation_id: "conv_1" }), created_at: now() - 5000, executed_at: now() - 1000, target_device_id: "host", ...over });
    const report = (d: any, args: any = { seed, old }) => (reportStartBase as any)._handler(handlerCtx(d), { conversation_id: "conv_1", command_id: "cmd_start", ...args });
    const notes = (d: any) => (d._tables.pending_messages ?? []).filter((m: any) => m.content.includes("6 days old")).map((m: any) => m.status);

    test("is kept on the row, and old code waits for the message the start is for, never a turn of its own", async () => {
      const db = fixture({ conversations: [blankRow({ owner_device_id: "host" })], commands: [start()] });
      await report(db, { seed });
      expect((await db.get("conv_1")).cloud_seed).toMatchObject(seed);
      expect(db._tables.pending_messages ?? []).toEqual([]);
      await report(db);
      await report(db);
      expect(notes(db)).toEqual(["held"]);
      expect((await db.get("conv_1")).has_pending_messages).toBeUndefined();

      const working = fixture({ conversations: [blankRow({ owner_device_id: "host" })], commands: [start()] });
      await enqueuePendingMessage(handlerCtx(working) as any, await working.get("conv_1"), ME, { content: "Fix the login page" });
      await report(working);
      expect(notes(working)).toEqual(["pending"]);
    });

    const later = (command: string) => start({ _id: `cmd_${command}`, command, created_at: now() - 100, executed_at: undefined });
    const cases: Array<[string, Record<string, any>, any[]]> = [
      ["another person's session", { user_id: OTHER }, [start()]],
      ["a session that moved to another machine", { owner_device_id: "laptop" }, [start()]],
      ["one restarted since", {}, [start(), later("kill_session"), later("resume_session")]],
      ["one started again since", {}, [start(), later("start_session")]],
      ["one that was killed", { inbox_killed_at: 5 }, [start()]],
      ["one that is closed", { inbox_closed_at: 5, inbox_dismissed_at: 5 }, [start()]],
      ["one parked again", { cloud_placement: "pending" }, [start()]],
      ["a start of another session", {}, [start({ args: JSON.stringify({ conversation_id: "conv_2" }) })]],
      ["a command that is no start", {}, [start({ command: "resume_session" })]],
    ];
    test.each(cases)("is dropped for %s", async (_name, over, commands) => {
      const db = fixture({ conversations: [blankRow({ owner_device_id: "host", ...over })], commands });
      await report(db);
      expect((await db.get("conv_1")).cloud_seed).toBeUndefined();
      expect(db._tables.pending_messages ?? []).toEqual([]);
    });
  });

  test("a plain start in the host's own checkout is refused while another session holds it, and goes on once that one is done", async () => {
    const path = "/Users/administrator/src/app";
    const root = "/home/ubuntu/work/app";
    for (const holder of [{ cloud_workspace: "shared", cloud_checkout_path: root }, {}]) {
      const db = fixture({
        devices: [awake(), laptop(), admin()],
        conversations: [
          blankRow({ agent_type: "claude_code", project_path: path, git_root: path, owner_device_id: "admin" }),
          blankRow({ _id: "holder", short_id: "jxhold1", title: "Holder", owner_device_id: "host", project_path: root, git_root: root, ...holder }),
        ],
      });
      await (reconfigureSession as any)._handler(handlerCtx(db), { conversation_id: "conv_1", cloud_device_id: "host", cloud_workspace: "shared" });
      expect(starts(db)).toEqual([]);
      expect(spawns(db)).toEqual([]);
      const row = await db.get("conv_1");
      expect(row).toMatchObject({ owner_device_id: "host", cloud_workspace: "shared", cloud_placement: "pending" });
      expect(row.session_error).toContain(`the host checkout ${root} is in use by session jxhold1`);

      // Try again: still held, then free.
      await resumeConversationSession(handlerCtx(db) as any, ME, "conv_1" as any);
      expect(starts(db)).toEqual([]);
      await db.patch("holder", { status: "completed" });
      await resumeConversationSession(handlerCtx(db) as any, ME, "conv_1" as any);
      expect(starts(db).map((c: any) => c.target_device_id)).toEqual(["host"]);
      expect((await db.get("conv_1")).session_error).toBeUndefined();
    }
  });

  test("a laptop that may manage the host still prepares it: another laptop's report came last, or it reports other hosts", async () => {
    const other = { ...host(), _id: "dev_host2", device_id: "host2", cloud_host: { managed_by: "admin", state: "running", at: now() } };
    for (const devices of [
      [awake({ cloud_host_reporters: ["admin", "laptop"] }), laptop(), admin()],
      [awake(), laptop(), admin(), other],
    ]) {
      const db = fixture({ devices });
      await web(db);
      expect(starts(db)).toEqual([]);
      expect(spawns(db).map((c: any) => c.target_device_id)).toEqual(["admin"]);
    }
  });

  test("every laptop that reports on a host stays known, whoever reported last", async () => {
    const db = fixture({ devices: [host(), laptop(), admin()] });
    const report = (managed_by: string) => (reportCloudHost as any)._handler(handlerCtx(db), { host_device_id: "host", report: { managed_by, instance_id: "i-1", provider: "aws", state: "running", images: [], logins_held: [], at: now() } });
    await report("admin");
    expect(await db.get("dev_host")).toMatchObject({ cloud_host: { managed_by: "admin" }, cloud_host_reporters: ["laptop", "admin"] });
    await report("laptop");
    expect((await db.get("dev_host")).cloud_host_reporters).toEqual(["laptop", "admin"]);
  });

  test("the folder's laptop manages the host but is away: the row waits for its files, though the host is online", async () => {
    const db = fixture({ devices: [awake(), laptop({ last_seen: late() }), admin()] });
    const id = await web(db, { project_path: "/Users/me/src/app", git_root: "/Users/me/src/app" });
    expect(starts(db)).toEqual([]);
    expect(await db.get(id)).toMatchObject({ cloud_placement: "pending", session_error: WAITING });
  });

  test("a laptop kept for its records or switched off is never asked, though it alone has the folder", async () => {
    for (const reserved_for of ["records, until lifted", "off: account blocked"]) {
      const db = fixture({ devices: [{ ...host(), cloud_host_reporters: ["old-laptop"] },laptop({ reserved_for }), oldLaptop({ local_project_roots: ["/Users/me/src/other"] })], conversations: [blankRow()] });
      await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host");
      expect(spawns(db).map((c: any) => c.target_device_id)).toEqual(["old-laptop"]);
    }
  });
});

describe("a start a wrong laptop refused", () => {
  const NO_FOLDER = "cloud host preparation failed (exit 1): the conversation's project (/Users/me/src/app) is not on this machine — nothing to send to the host";
  const NOT_ITS_HOST = "cloud host preparation failed (exit 1): device host is not a cloud host registered on this machine (cast hosts ls); start it there directly";
  const handlerCtx = (db: any) => ({ db, scheduler: { runAfter: async () => null }, auth: { getUserIdentity: async () => ({ subject: `${ME}|session` }) } });
  const starts = (db: any) => db._tables.daemon_commands.filter((c: any) => c.command === "start_session");
  const second = (over: Record<string, any> = {}) => oldLaptop({ local_project_roots: ["/Users/me/src/app"], ...over });
  const fail = async (db: any, error: string, token?: string) => (reportPlacementFailure as any)._handler(handlerCtx(db), { conversation_id: "conv_1", placement_token: token ?? (await db.get("conv_1")).cloud_placement_token, error });
  async function parked(devices: any[]) {
    const db = fixture({ devices, conversations: [blankRow({ agent_type: "claude_code" })] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host", { startFrom: "origin_main" });
    await db.patch(spawns(db)[0]._id, { claimed_at: now() });
    return db;
  }

  test("goes to the other laptop that has the folder, under a token of its own, and fails for good when that one refuses too", async () => {
    for (const error of [NO_FOLDER, NOT_ITS_HOST]) {
      const db = await parked([{ ...host(), cloud_host_reporters: ["old-laptop"] }, laptop(), second()]);
      const token = (await db.get("conv_1")).cloud_placement_token;
      expect(await fail(db, error)).toMatchObject({ recorded: true });
      expect(spawns(db).map((c: any) => c.target_device_id)).toEqual(["laptop", "old-laptop"]);
      expect(spawnArgs(spawns(db)[1]).start_from).toBe("origin_main");
      const row = await db.get("conv_1");
      expect(row.cloud_placement_failed_at).toBeUndefined();
      expect(row.session_error).toBeUndefined();
      // The first laptop's report arriving twice is about a start that is over.
      expect(await fail(db, error, token)).toEqual({ recorded: false, reason: "superseded" });
      await fail(db, error);
      expect(spawns(db)).toHaveLength(2);
      expect(await db.get("conv_1")).toMatchObject({ cloud_placement: "pending", session_error: error });
    }
  });

  test("sent again after a night away, it keeps the files left out of it and never returns to the laptop that refused it", async () => {
    const db = fixture({ devices: [{ ...host(), cloud_host_reporters: ["old-laptop"] }, laptop(), second()], conversations: [blankRow({ agent_type: "claude_code" })] });
    await parkOnCloudHost({ db }, ME, await db.get("conv_1"), "host", { leaveOut: [".claude/big.jsonl"] });
    await fail(db, NO_FOLDER);
    const carried = { leave_out: [".claude/big.jsonl"], refused_by: "laptop" };
    expect(spawnArgs(spawns(db)[1])).toMatchObject(carried);

    const night = now() - 10 * 60 * 60_000;
    for (const c of spawns(db)) await db.patch(c._id, { created_at: night, _creationTime: night, executed_at: night + COMMAND_TTL_MS, error: "expired_ttl" });
    await db.patch("dev_old", { last_seen: night });
    // The refusing laptop has the folder and is online: the start still waits for the other one.
    expect(await reissueStrandedCloudSpawns({ db }, ME, "laptop")).toBe(0);
    expect((await db.get("conv_1")).session_error).toBe("Waiting for Old to come online to prepare the cloud host");

    await db.patch("dev_old", { last_seen: online() });
    expect(await reissueStrandedCloudSpawns({ db }, ME, "old-laptop")).toBe(1);
    expect(spawns(db).at(-1).target_device_id).toBe("old-laptop");
    expect(spawnArgs(spawns(db).at(-1))).toMatchObject(carried);
    // Refused there too, it has had its second try.
    await fail(db, NO_FOLDER);
    expect(spawns(db)).toHaveLength(3);
    expect((await db.get("conv_1")).session_error).toBe(NO_FOLDER);
  });

  test("starts plainly on the host when no other laptop is right for it and the host is online", async () => {
    const db = await parked([{ ...host(), last_seen: online() }, laptop()]);
    await fail(db, NOT_ITS_HOST);
    expect(starts(db).map((c: any) => c.target_device_id)).toEqual(["host"]);
    expect((await db.get("conv_1")).cloud_placement).toBeUndefined();
  });

  test("stays failed with its reason when nothing else can take it, or when it failed for any other reason", async () => {
    for (const [devices, error] of [[[host(), laptop()], NO_FOLDER], [[host(), laptop(), second({ last_seen: asleep() })], NO_FOLDER], [[{ ...host(), last_seen: online() }, laptop(), second()], "cloud host preparation failed (exit 1): i-1 is full"]] as const) {
      const db = await parked([...devices]);
      await fail(db, error);
      expect(spawns(db)).toHaveLength(1);
      expect(starts(db)).toEqual([]);
      const row = await db.get("conv_1");
      expect(row.session_error).toBe(error);
      expect(row.cloud_placement_failed_at).toBeGreaterThan(0);
    }
  });
});
