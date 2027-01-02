import { landedStage, RESUME_STILL_QUEUED } from "@codecast/shared/contracts/moveRehearsal";
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import {
  matchesProject,
  performBeginSession,
  performCancelBatch,
  performCreateBatch,
  performEnqueueQuiesce,
  performFailSession,
  performFinishSession,
  performCheckoutHolder,
  performReapStale,
  performRunHere,
} from "./sessionMigrations";
import { performRetryFailed } from "./lib/heldMoves";
import { settleLateResume, reissueWaitingMigrations } from "./lib/migrationReissue";
import { isStaleMigration, planMigration, STALE_MIGRATION_MS, summarizeBatch } from "./lib/sessionMigrationPlan";
import { canDaemonSeePendingMessage } from "./pendingMessages";
import { templateMoveRefusal } from "./lib/templateHost";
import { MOVE_INTERRUPT_MESSAGE } from "@codecast/shared/contracts";
import { performReassignToDevice } from "./devices";
import { performResumeWithoutSource } from "./sessionMigrationResume";

// The bulk-migration rail, end to end on the fake db: planning, the fence,
// the quiesce target, the one-transaction flip, and the reaper. Transfers
// themselves live in the CLI; here the rows and the conversation are what
// must be right after every step.

const ME = "u".repeat(31) + "m";
const OTHER = "u".repeat(31) + "o";
const LAPTOP = "laptop-device";
const LAPTOP2 = "laptop-two";
const BOX = "box-device";
const NOW = 1_700_000_000_000;
const ONLINE = NOW - 10_000;
const OFFLINE = NOW - 60 * 60 * 1000;

function fixtures(overrides: { conversations?: any[]; devices?: any[]; managed?: any[] } = {}) {
  return makeFakeDb({
    users: [{ _id: ME, name: "Me" }, { _id: OTHER, name: "Other" }],
    devices: overrides.devices ?? [
      { _id: "d1", user_id: ME, device_id: LAPTOP, label: "MacBook", last_seen: ONLINE },
      { _id: "d2", user_id: ME, device_id: LAPTOP2, label: "Desk", last_seen: ONLINE - 5_000 },
      { _id: "d3", user_id: ME, device_id: BOX, label: "Linux box", is_remote: true, last_seen: OFFLINE },
    ],
    conversations: overrides.conversations ?? [
      { _id: "c1", short_id: "c1short", session_id: "s1", user_id: ME, owner_device_id: LAPTOP, agent_type: "claude_code", status: "active", project_path: "/Users/me/src/repo/.codecast/worktrees/a", title: "A" },
      { _id: "c2", short_id: "c2short", session_id: "s2", user_id: ME, owner_device_id: LAPTOP, agent_type: "claude_code", status: "active", project_path: "/Users/me/src/repo/.codecast/worktrees/a", title: "B" },
      { _id: "c3", short_id: "c3short", session_id: "s3", user_id: ME, owner_device_id: BOX, agent_type: "claude_code", status: "active", project_path: "/home/ubuntu/work/repo/.codecast/worktrees/cloud-1", title: "On the box" },
    ],
    managed_sessions: overrides.managed ?? [
      { _id: "m1", session_id: "s1", conversation_id: "c1", user_id: ME, agent_status: "working" },
    ],
    daemon_commands: [],
    migration_batches: [],
    session_migrations: [],
    pending_messages: [],
  });
}

const conv = (db: any, id: string) => db._tables.conversations.find((c: any) => c._id === id);
const commands = (db: any) => db._tables.daemon_commands as any[];
const rowsOf = (db: any) => db._tables.session_migrations as any[];

describe("planMigration", () => {
  const devices = [
    { device_id: LAPTOP, last_seen: ONLINE, label: "MacBook" },
    { device_id: LAPTOP2, last_seen: OFFLINE, label: "Desk" },
    { device_id: BOX, is_remote: true, last_seen: OFFLINE, label: "Linux box" },
  ];
  const base = { session_id: "s", agent_type: "claude_code", status: "active" };

  test("laptop → cloud: the owner executes (it holds the files), an offline owner's row waits for it, and an unowned row goes to the freshest online laptop", () => {
    const { rows, skipped } = planMigration({
      conversations: [
        { ...base, _id: "a", owner_device_id: LAPTOP },
        { ...base, _id: "b", owner_device_id: LAPTOP2 },
        { ...base, _id: "c" },
      ],
      devices, targetDeviceId: BOX, now: NOW,
    });
    expect(skipped).toEqual([]);
    expect(rows.map((r) => [r.conversation_id, r.direction, r.executor_device_id, r.waits_for])).toEqual([
      ["a", "to_cloud", LAPTOP, undefined],
      ["b", "to_cloud", LAPTOP2, "Desk"],
      ["c", "to_cloud", LAPTOP, undefined],
    ]);
  });

  test("a row waiting in the work queue is skipped: nothing has started to move, and the drain must not start it twice", () => {
    const { rows, skipped } = planMigration({
      conversations: [{ ...base, _id: "queued", owner_device_id: LAPTOP, start_queue_key: 1 }, { ...base, _id: "live", owner_device_id: LAPTOP }],
      devices, targetDeviceId: BOX, now: NOW,
    });
    expect(rows.map((r) => r.conversation_id)).toEqual(["live"]);
    expect(skipped).toEqual([{ conversation_id: "queued", short_id: undefined, title: undefined, reason: "waiting in the work queue" }]);
  });

  test("cloud → laptop: the destination executes, and an offline destination's row waits for it", () => {
    const ok = planMigration({ conversations: [{ ...base, _id: "x", owner_device_id: BOX }], devices, targetDeviceId: LAPTOP, now: NOW });
    expect(ok.rows).toHaveLength(1);
    expect(ok.rows[0]).toMatchObject({ direction: "to_local", executor_device_id: LAPTOP, from_device_id: BOX });
    expect(ok.rows[0].waits_for).toBeUndefined();
    const offline = planMigration({ conversations: [{ ...base, _id: "x", owner_device_id: BOX }], devices, targetDeviceId: LAPTOP2, now: NOW });
    expect(offline.skipped).toEqual([]);
    expect(offline.rows[0]).toMatchObject({ direction: "to_local", executor_device_id: LAPTOP2, waits_for: "Desk" });
  });

  test("an ended session never goes out to a host, but one that ended on a host can come home", () => {
    const out = planMigration({ conversations: [{ ...base, _id: "ended", owner_device_id: LAPTOP, status: "completed" }], devices, targetDeviceId: BOX, now: NOW });
    expect(out.skipped[0]?.reason).toContain("ended");
    const devicesOnline = devices.map((d: any) => ({ ...d, last_seen: ONLINE }));
    const home = planMigration({ conversations: [{ ...base, _id: "ended", owner_device_id: BOX, status: "completed" }], devices: devicesOnline, targetDeviceId: LAPTOP, now: NOW });
    expect(home.rows.map((r) => r.direction)).toEqual(["to_local"]);
  });

  test("every refusal names its reason", () => {
    const { rows, skipped } = planMigration({
      conversations: [
        { ...base, _id: "killed", owner_device_id: LAPTOP, inbox_killed_at: 1 },
        { ...base, _id: "closed", owner_device_id: LAPTOP, inbox_dismissed_at: 1, inbox_closed_at: 1 },
        { ...base, _id: "sub", owner_device_id: LAPTOP, is_subagent: true, held: "a subagent moves with its parent" },
        { ...base, _id: "busy", owner_device_id: LAPTOP, migration: { batch_id: "mg-old" } },
        { ...base, _id: "placing", owner_device_id: BOX, cloud_placement: "pending" },
        { ...base, _id: "codex", owner_device_id: LAPTOP, agent_type: "codex" },
        { ...base, _id: "notranscript", owner_device_id: LAPTOP, session_id: undefined },
        { ...base, _id: "local2local", owner_device_id: LAPTOP2 },
      ],
      devices, targetDeviceId: LAPTOP, now: NOW,
    });
    expect(rows).toEqual([]);
    const reasons = Object.fromEntries(skipped.map((s) => [s.conversation_id, s.reason]));
    expect(reasons.killed).toContain("killed");
    // A bulk move leaves a closed session where it is (it wakes there), as it does a killed one.
    expect(reasons.closed).toContain("closed");
    expect(reasons.sub).toContain("subagent");
    expect(reasons.busy).toContain("mg-old");
    expect(reasons.placing).toContain("placed");
    expect(reasons.codex).toContain("Claude Code");
    expect(reasons.notranscript).toContain("transcript");
    expect(reasons.local2local).toContain("Run on this device");
  });

  test("a session already on the destination, and a cloud-to-cloud move, are refused", () => {
    const { rows, skipped } = planMigration({
      conversations: [
        { ...base, _id: "here", owner_device_id: BOX },
        { ...base, _id: "c2c", owner_device_id: "other-box" },
      ],
      devices: [...devices, { device_id: "other-box", is_remote: true, last_seen: ONLINE }],
      targetDeviceId: BOX, now: NOW,
    });
    expect(rows).toEqual([]);
    expect(skipped.map((s) => s.reason)).toEqual([expect.stringContaining("already on"), expect.stringContaining("two cloud hosts")]);
  });

  test("with no laptop online, an owned row waits for its owner and an unowned one has nobody to run it", () => {
    const { rows, skipped } = planMigration({
      conversations: [{ ...base, _id: "a", owner_device_id: LAPTOP }, { ...base, _id: "unowned" }],
      devices: [{ device_id: LAPTOP, label: "MacBook", last_seen: OFFLINE }, { device_id: BOX, is_remote: true, last_seen: ONLINE }],
      targetDeviceId: BOX, now: NOW,
    });
    expect(rows.map((r) => [r.conversation_id, r.waits_for])).toEqual([["a", "MacBook"]]);
    expect(skipped.map((s) => s.reason)).toEqual([expect.stringContaining("no online local machine")]);
  });
});

describe("a row planned onto an offline machine runs when it comes back", () => {
  test("its runner command expired; the machine's first beat back issues a fresh one, once", async () => {
    const db = fixtures({ devices: [
      { _id: "d1", user_id: ME, device_id: LAPTOP, label: "MacBook", last_seen: OFFLINE },
      { _id: "d3", user_id: ME, device_id: BOX, label: "Linux box", is_remote: true, last_seen: ONLINE },
    ] });
    const created = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c3"], to_device_id: LAPTOP }, NOW);
    expect(created.rows[0].waits_for).toBe("MacBook");
    expect(created.skipped).toEqual([]);
    // The laptop stayed away past the command's TTL: the queue expired it.
    for (const c of commands(db)) Object.assign(c, { executed_at: NOW + 1, error: "expired_ttl" });
    const later = NOW + 3 * 60 * 60 * 1000;
    const issued = await reissueWaitingMigrations({ db }, ME as any, LAPTOP, later);
    expect(issued).toHaveLength(1);
    const fresh = commands(db).find((c) => c.executed_at === undefined)!;
    expect(fresh).toMatchObject({ command: "migrate_sessions", target_device_id: LAPTOP });
    expect(JSON.parse(fresh.args).batch_id).toBe(created.batch_id);
    // A second beat while that command is still live adds nothing.
    expect(await reissueWaitingMigrations({ db }, ME as any, LAPTOP, later + 1000)).toEqual([]);
  });

  test("a cancelled batch, a finished row and another machine's rows are left alone", async () => {
    const db = fixtures({ devices: [
      { _id: "d1", user_id: ME, device_id: LAPTOP, label: "MacBook", last_seen: OFFLINE },
      { _id: "d2", user_id: ME, device_id: LAPTOP2, label: "Desk", last_seen: OFFLINE },
      { _id: "d3", user_id: ME, device_id: BOX, label: "Linux box", is_remote: true, last_seen: ONLINE },
    ] });
    const created = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c3"], to_device_id: LAPTOP }, NOW);
    for (const c of commands(db)) Object.assign(c, { executed_at: NOW + 1 });
    expect(await reissueWaitingMigrations({ db }, ME as any, LAPTOP2, NOW + 10_000)).toEqual([]);
    rowsOf(db)[0].status = "done";
    expect(await reissueWaitingMigrations({ db }, ME as any, LAPTOP, NOW + 10_000)).toEqual([]);
    rowsOf(db)[0].status = "queued";
    await performCancelBatch({ db }, ME as any, created.batch_id!, NOW + 5_000);
    rowsOf(db)[0].status = "queued";
    expect(await reissueWaitingMigrations({ db }, ME as any, LAPTOP, NOW + 10_000)).toEqual([]);
  });
});

describe("performCreateBatch", () => {
  test("safe offload persists its policy and refuses an older runner's forced stop", async () => {
    const db = fixtures();
    const created = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c1"], to_device_id: BOX, interrupt_on_timeout: false }, NOW);
    expect(db._tables.migration_batches[0].interrupt_on_timeout).toBe(false);
    const id = created.rows[0].migration_id as any;
    const before = commands(db).length;
    await expect(performEnqueueQuiesce({ db }, ME as any, { migration_id: id, mode: "force" }, NOW)).rejects.toThrow("must not interrupt");
    expect(commands(db)).toHaveLength(before);
    await performEnqueueQuiesce({ db }, ME as any, { migration_id: id, mode: "idle" }, NOW);
    expect(commands(db)).toHaveLength(before + 1);
    await performCancelBatch({ db }, ME as any, created.batch_id!, NOW + 1);
    await expect(performEnqueueQuiesce({ db }, ME as any, { migration_id: id, mode: "idle" }, NOW + 2)).rejects.toThrow("cancelled");
    expect(commands(db)).toHaveLength(before + 1);
  });
  test("one batch, one row per session, one command per executor", async () => {
    const db = fixtures();
    const res = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c1", "c2", "c3", "nope"], to_device_id: BOX }, NOW);
    expect(res.batch_id).toMatch(/^mg-[a-z0-9]{8}$/);
    expect(res.rows.map((r) => r.conversation_id)).toEqual(["c1", "c2"]);
    expect(res.skipped).toEqual([
      { conversation_id: "nope", reason: "not a session you run" },
      expect.objectContaining({ conversation_id: "c3", reason: expect.stringContaining("already on") }),
    ]);
    expect(rowsOf(db).map((r) => [r.position, r.status, r.executor_device_id])).toEqual([[0, "queued", LAPTOP], [1, "queued", LAPTOP]]);
    const cmds = commands(db);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ command: "migrate_sessions", target_device_id: LAPTOP, user_id: ME });
    expect(JSON.parse(cmds[0].args)).toEqual({ batch_id: res.batch_id });
    const batch = db._tables.migration_batches[0];
    expect(batch).toMatchObject({ batch_id: res.batch_id, to_device_id: BOX, concurrency: 2, executor_device_ids: [LAPTOP] });
    expect(batch.wait_for_idle_ms).toBe(10 * 60 * 1000);
    // Creating the batch fences nothing yet: rows queued deep in a batch keep receiving messages.
    expect(conv(db, "c1").migration).toBeUndefined();
  });

  test("short ids resolve like ids; options are clamped", async () => {
    const db = fixtures();
    const res = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c1short"], to_device_id: BOX, wait_for_idle_ms: -5, concurrency: 99 }, NOW);
    expect(res.rows.map((r) => r.conversation_id)).toEqual(["c1"]);
    expect(db._tables.migration_batches[0]).toMatchObject({ wait_for_idle_ms: 0, concurrency: 4 });
  });

  test("nothing movable → no batch, no command", async () => {
    const db = fixtures();
    const res = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c3"], to_device_id: BOX }, NOW);
    expect(res.batch_id).toBeNull();
    expect(db._tables.migration_batches).toEqual([]);
    expect(commands(db)).toEqual([]);
  });

  test("another user's sessions are not yours to move", async () => {
    const db = fixtures({ conversations: [{ _id: "x", session_id: "sx", user_id: OTHER, owner_device_id: LAPTOP, agent_type: "claude_code", status: "active" }] });
    const res = await performCreateBatch({ db }, ME as any, { conversation_ids: ["x"], to_device_id: BOX }, NOW);
    expect(res.batch_id).toBeNull();
    expect(res.skipped[0].reason).toBe("not a session you run");
  });
});

describe("selectors — the agent's 'move everything labeled x'", () => {
  function labeled() {
    const db = fixtures();
    db._tables.inbox_buckets = [{ _id: "b1", user_id: ME, name: "rollout", created_at: NOW, updated_at: NOW }];
    db._tables.bucket_assignments = [
      { _id: "ba1", user_id: ME, conversation_id: "c2", bucket_id: "b1", updated_at: NOW },
      { _id: "ba2", user_id: ME, conversation_id: "c3", bucket_id: "b1", updated_at: NOW },
    ];
    return db;
  }

  test("--label picks the filed sessions; the plan still decides direction and skips", async () => {
    const db = labeled();
    const res = await performCreateBatch({ db }, ME as any, { selector: { label: "rollout" }, to_device_id: BOX }, NOW);
    expect(res.rows.map((r) => r.conversation_id)).toEqual(["c2"]);
    expect(res.skipped.map((s) => [s.conversation_id, s.reason])).toEqual([["c3", expect.stringContaining("already on")]]);
    expect(res.batch_id).toMatch(/^mg-/);
  });

  test("an unknown label is an error naming the labels you have", async () => {
    const db = labeled();
    await expect(performCreateBatch({ db }, ME as any, { selector: { label: "nope" }, to_device_id: BOX }, NOW)).rejects.toThrow(/No label matching "nope"/);
  });

  test("--from and --project narrow; --all takes everything movable; selectors AND together", async () => {
    const db = labeled();
    const from = await performCreateBatch({ db }, ME as any, { selector: { from_device_id: BOX }, to_device_id: LAPTOP, dry_run: true }, NOW);
    expect(from.rows.map((r) => [r.conversation_id, r.direction])).toEqual([["c3", "to_local"]]);
    const proj = await performCreateBatch({ db }, ME as any, { selector: { project: "repo" }, to_device_id: BOX, dry_run: true }, NOW);
    expect(proj.rows.map((r) => r.conversation_id).sort()).toEqual(["c1", "c2"]);
    const both = await performCreateBatch({ db }, ME as any, { selector: { label: "rollout", project: "repo" }, to_device_id: BOX, dry_run: true }, NOW);
    expect(both.rows.map((r) => r.conversation_id)).toEqual(["c2"]);
    const all = await performCreateBatch({ db }, ME as any, { selector: { all: true }, to_device_id: BOX, dry_run: true }, NOW);
    expect(all.rows.map((r) => r.conversation_id).sort()).toEqual(["c1", "c2"]);
    const none = await performCreateBatch({ db }, ME as any, { selector: {}, to_device_id: BOX, dry_run: true }, NOW);
    expect(none.rows).toEqual([]);
  });

  test("a dry run plans and writes nothing", async () => {
    const db = labeled();
    const res = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c1"], selector: { label: "rollout" }, to_device_id: BOX, dry_run: true }, NOW);
    expect(res.dry_run).toBe(true);
    expect(res.batch_id).toBeNull();
    expect(res.rows.map((r) => r.conversation_id)).toEqual(["c1", "c2"]);
    expect(db._tables.migration_batches).toEqual([]);
    expect(rowsOf(db)).toEqual([]);
    expect(commands(db)).toEqual([]);
  });

  test("matchesProject: a path prefix, a repo-name substring, or a worktree of that repo", () => {
    expect(matchesProject("/Users/me/src/platform", "/Users/me/src/platform")).toBe(true);
    expect(matchesProject("/Users/me/src/platform/apps/web", "/Users/me/src/platform")).toBe(true);
    expect(matchesProject("/Users/me/src/platformer", "/Users/me/src/platform")).toBe(false);
    expect(matchesProject("/Users/me/src/platform", "plat")).toBe(true);
    expect(matchesProject("/Users/me/src/codecast/.codecast/worktrees/cloud-1", "codecast")).toBe(true);
    expect(matchesProject("/Users/me/src/codecast/.codecast/worktrees/cloud-1", "cloud-1")).toBe(true);
    expect(matchesProject("/Users/me/src/codecast", "platform")).toBe(false);
    expect(matchesProject(undefined, "x")).toBe(false);
  });
});

async function startedBatch(db: any, ids = ["c1", "c2"], to = BOX) {
  const res = await performCreateBatch({ db }, ME as any, { conversation_ids: ids, to_device_id: to }, NOW);
  return { batchId: res.batch_id!, rows: res.rows };
}

describe("beginSession — the fence", () => {
  test("fences the conversation, claims the row, and reports the live agent status", async () => {
    const db = fixtures();
    const { batchId, rows } = await startedBatch(db);
    const r = await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW + 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r).toMatchObject({ session_id: "s1", direction: "to_cloud", owner_device_id: LAPTOP, agent_status: "working", to_label: "Linux box", owner_is_remote: false });
    expect(conv(db, "c1").migration).toEqual({ batch_id: batchId, migration_id: rows[0].migration_id, to_device_id: BOX, started_at: NOW + 1 });
    const row = rowsOf(db).find((x) => x._id === rows[0].migration_id);
    expect(row).toMatchObject({ status: "waiting_idle", attempt: 1, started_at: NOW + 1 });

    // Fenced: no daemon — not even the owner — may deliver into it now.
    const msg = { from_user_id: ME as any, status: "pending" };
    expect(canDaemonSeePendingMessage(msg as any, conv(db, "c1"), ME as any, LAPTOP)).toBe(false);
    // ...while an unfenced sibling still delivers to its owner.
    expect(canDaemonSeePendingMessage(msg as any, conv(db, "c2"), ME as any, LAPTOP)).toBe(true);
  });

  test("a session closed after the plan fails its row and is not fenced", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db, ["c1"]);
    Object.assign(conv(db, "c1"), { inbox_dismissed_at: 7, inbox_closed_at: 7 });
    const r = await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW + 1);
    expect(r).toEqual({ ok: false, reason: "the session was closed" });
    expect(conv(db, "c1").migration).toBeUndefined();
    expect(rowsOf(db)[0]).toMatchObject({ status: "failed", error: "the session was closed" });
  });

  test("so does one closed in the middle of a turn, and a fire-and-forget session's birth hide is no close", async () => {
    const hide = { inbox_closed_at: 7, inbox_stashed_at: 7, inbox_stash_hidden: true };
    for (const [more, ok] of [[{ started_at: 5 }, false], [{ started_at: 5, fire_and_forget: true }, false], [{ started_at: 7, fire_and_forget: true }, true]] as const) {
      const db = fixtures();
      const { rows } = await startedBatch(db, ["c1"]);
      Object.assign(conv(db, "c1"), hide, more);
      const r = await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW + 1);
      expect(r.ok).toBe(ok);
      if (!r.ok) expect(r.reason).toBe("the session was closed");
    }
  });

  test("only the executor may begin a row, and only once", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db);
    const wrong = await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP2 }, NOW);
    expect(wrong).toEqual({ ok: false, reason: "another machine executes this row" });
    const first = await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW);
    expect(first.ok).toBe(true);
    const again = await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW);
    expect(again).toEqual({ ok: false, reason: "row is waiting_idle" });
  });

  test("a cancelled batch cancels the row instead of fencing", async () => {
    const db = fixtures();
    const { batchId, rows } = await startedBatch(db);
    await performCancelBatch({ db }, ME as any, batchId, NOW);
    const r = await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW);
    expect(r).toEqual({ ok: false, reason: "row is cancelled" });
    expect(conv(db, "c1").migration).toBeUndefined();
  });

  test("a session that moved to the cloud on its own since planning is refused, not re-moved", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db);
    conv(db, "c1").owner_device_id = BOX;
    const r = await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW);
    expect(r).toEqual({ ok: false, reason: "already on the destination" });
    expect(rowsOf(db)[0]).toMatchObject({ status: "failed", error: "already on the destination" });
    expect(conv(db, "c1").migration).toBeUndefined();
  });
});

describe("quiesce target", () => {
  test("goes to the current owner — the box for a move back, the executor for an unowned row", async () => {
    const db = fixtures({ devices: [
      { _id: "d1", user_id: ME, device_id: LAPTOP, label: "MacBook", last_seen: ONLINE },
      { _id: "d3", user_id: ME, device_id: BOX, label: "Linux box", is_remote: true, last_seen: ONLINE },
    ] });
    const back = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c3"], to_device_id: LAPTOP }, NOW);
    await performBeginSession({ db }, ME as any, { migration_id: back.rows[0].migration_id as any, device_id: LAPTOP }, NOW);
    const q = await performEnqueueQuiesce({ db }, ME as any, { migration_id: back.rows[0].migration_id as any, mode: "idle" }, NOW);
    expect(q.target_device_id).toBe(BOX);
    const cmd = commands(db).find((c) => c._id === q.command_id);
    expect(cmd).toMatchObject({ command: "quiesce_session", target_device_id: BOX });
    expect(JSON.parse(cmd.args)).toMatchObject({ conversation_id: "c3", session_id: "s3", mode: "idle" });
    expect(rowsOf(db).find((r) => r._id === back.rows[0].migration_id).status).toBe("quiescing");

    conv(db, "c1").owner_device_id = undefined;
    const up = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c1"], to_device_id: BOX }, NOW);
    await performBeginSession({ db }, ME as any, { migration_id: up.rows[0].migration_id as any, device_id: LAPTOP }, NOW);
    const q2 = await performEnqueueQuiesce({ db }, ME as any, { migration_id: up.rows[0].migration_id as any, mode: "force" }, NOW);
    expect(q2.target_device_id).toBe(LAPTOP);
  });
});

describe("finishSession — the flip", () => {
  test("one transaction: owner + path flip, targeted resume, release of the old owner, fence off", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db, ["c1"]);
    const id = rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    expect(conv(db, "c1").migration).toBeDefined();
    const before = commands(db).length;
    const fin = await performFinishSession({ db }, ME as any, {
      migration_id: id, project_path: "/home/ubuntu/work/a", git_root: "/home/ubuntu/work/a", verification: "branch x at abc, destination HEAD matches", source_path: "/Users/me/src/repo/.codecast/worktrees/a",
    }, NOW + 5);
    expect(fin.ok).toBe(true);
    const c = conv(db, "c1");
    expect(c).toMatchObject({ owner_device_id: BOX, project_path: "/home/ubuntu/work/a", git_root: "/home/ubuntu/work/a", status: "active" });
    expect(c.migration).toBeUndefined();
    const added = commands(db).slice(before);
    expect(added.map((x) => [x.command, x.target_device_id])).toEqual([["resume_session", BOX], ["release_session", LAPTOP]]);
    expect(JSON.parse(added[0].args)).toMatchObject({ session_id: "s1", conversation_id: "c1", project_path: "/home/ubuntu/work/a" });
    const row = rowsOf(db)[0];
    expect(row).toMatchObject({ status: "resuming", destination_path: "/home/ubuntu/work/a", source_path: "/Users/me/src/repo/.codecast/worktrees/a" });
    expect(fin.ok && fin.resume_command_id).toBe(added[0]._id);
    expect(row.resume_command_id).toBe(added[0]._id);
    // Unfenced and owned by the box: the box delivers, the laptop no longer does.
    const msg = { from_user_id: ME as any, status: "pending" };
    expect(canDaemonSeePendingMessage(msg as any, c, ME as any, BOX)).toBe(true);
    expect(canDaemonSeePendingMessage(msg as any, c, ME as any, LAPTOP)).toBe(false);
  });

  test("the continue follows what the mover saw; an older CLI that says nothing leaves it to the status row", async () => {
    const continues = async (agent_status: string, interrupted?: boolean) => {
      const db = fixtures({ managed: [{ _id: "m1", session_id: "s1", conversation_id: "c1", user_id: ME, agent_status }] });
      const { rows } = await startedBatch(db, ["c1"]);
      const id = rows[0].migration_id as any;
      await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
      const fin = await performFinishSession({ db }, ME as any, { migration_id: id, project_path: "/home/ubuntu/work/a", ...(interrupted === undefined ? {} : { interrupted }) }, NOW + 5);
      expect(fin.ok).toBe(true);
      return db._tables.pending_messages.filter((m: any) => m.content === MOVE_INTERRUPT_MESSAGE).length;
    };
    expect(await continues("working", false)).toBe(0);
    expect(await continues("idle", true)).toBe(1);
    expect(await continues("working")).toBe(1);
    expect(await continues("idle")).toBe(0);
  });

  test("siblings from one laptop folder share the host checkout; a shared cloud session holding it refuses the handoff without throwing", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db, ["c1", "c2"]);
    const root = "/home/ubuntu/work/repo";
    const source = "/Users/me/src/repo/.codecast/worktrees/a";
    for (const r of rows) {
      await performBeginSession({ db }, ME as any, { migration_id: r.migration_id as any, device_id: LAPTOP }, NOW);
      const fin = await performFinishSession({ db }, ME as any, { migration_id: r.migration_id as any, project_path: root, source_path: source }, NOW + 5);
      expect(fin.ok).toBe(true);
    }
    expect([conv(db, "c1").owner_device_id, conv(db, "c2").owner_device_id]).toEqual([BOX, BOX]);

    const other = fixtures();
    conv(other, "c3").project_path = root;
    conv(other, "c3").cloud_workspace = "shared";
    const { rows: one } = await startedBatch(other, ["c1"]);
    await performBeginSession({ db: other }, ME as any, { migration_id: one[0].migration_id as any, device_id: LAPTOP }, NOW);
    const refused = await performFinishSession({ db: other }, ME as any, { migration_id: one[0].migration_id as any, project_path: root, source_path: source }, NOW + 5);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toContain("is in use by session c3short");
    expect(conv(other, "c1").owner_device_id).toBe(LAPTOP);
  });

  test("before the push: a session outside the batch holding the host checkout is named; batch siblings never are", async () => {
    const root = "/home/ubuntu/work/repo";
    const db = fixtures();
    conv(db, "c3").project_path = root;
    const { rows } = await startedBatch(db, ["c1", "c2"]);
    const holder = await performCheckoutHolder({ db }, ME as any, { migration_id: rows[0].migration_id as any, project_path: root });
    expect(holder).toMatchObject({ conversation_id: "c3", short_id: "c3short" });
    expect(await performCheckoutHolder({ db }, ME as any, { migration_id: rows[0].migration_id as any, project_path: `${root}-mv-abc` })).toBeNull();
    conv(db, "c2").owner_device_id = BOX;
    conv(db, "c2").project_path = root;
    conv(db, "c3").project_path = "/elsewhere";
    expect(await performCheckoutHolder({ db }, ME as any, { migration_id: rows[0].migration_id as any, project_path: root })).toBeNull();
  });

  test("refuses a row that is not in flight", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db, ["c1"]);
    const r = await performFinishSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, project_path: "/x" }, NOW);
    expect(r).toEqual({ ok: false, reason: "row is queued" });
    expect(conv(db, "c1").owner_device_id).toBe(LAPTOP);
  });
});

describe("resumeWithoutSource — a host that cannot wake", () => {
  const WHY = "Linux box cannot wake (An error occurred (Blocked) when calling the StartInstances operation)";
  async function backFromBox(db: any) {
    const back = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c3"], to_device_id: LAPTOP }, NOW);
    const id = back.rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    return id;
  }

  test("a move back to a laptop resumes the synced conversation there, lifts the fence and waits for the resume", async () => {
    const db = fixtures();
    const id = await backFromBox(db);
    expect(conv(db, "c3").migration).toBeDefined();
    const before = commands(db).length;
    const r = await performResumeWithoutSource({ db }, ME as any, { migration_id: id, reason: WHY }, NOW + 5);
    expect(r.ok).toBe(true);
    const c = conv(db, "c3");
    expect(c.owner_device_id).toBe(LAPTOP);
    expect(c.migration).toBeUndefined();
    const resume = commands(db).slice(before).find((x) => x.command === "resume_session");
    expect(resume).toMatchObject({ target_device_id: LAPTOP });
    const row = rowsOf(db).find((x) => x._id === id);
    expect(row).toMatchObject({ status: "resuming", resume_command_id: resume._id, updated_at: NOW + 5 });
    expect(row.verification).toContain("(Blocked)");
    expect(row.verification).toContain("files on the host were not brought");
    expect(r.ok && r.resume_command_id).toBe(resume._id);
  });

  test("refuses another user's row, a row that is not in flight, and a move up to a cloud host, changing nothing", async () => {
    const db = fixtures();
    const id = await backFromBox(db);
    const stranger = await performResumeWithoutSource({ db }, OTHER as any, { migration_id: id, reason: WHY }, NOW);
    expect(stranger).toEqual({ ok: false, reason: "no such migration" });
    expect(conv(db, "c3")).toMatchObject({ owner_device_id: BOX });
    expect(conv(db, "c3").migration).toBeDefined();

    rowsOf(db).find((x) => x._id === id).status = "done";
    expect(await performResumeWithoutSource({ db }, ME as any, { migration_id: id, reason: WHY }, NOW)).toEqual({ ok: false, reason: "row is done" });
    expect(conv(db, "c3").owner_device_id).toBe(BOX);

    const up = fixtures();
    const { rows } = await startedBatch(up, ["c1"]);
    await performBeginSession({ db: up }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW);
    const refused = await performResumeWithoutSource({ db: up }, ME as any, { migration_id: rows[0].migration_id as any, reason: WHY }, NOW);
    expect(refused).toEqual({ ok: false, reason: "only a move back from a cloud host can go on without it" });
    expect(conv(up, "c1").owner_device_id).toBe(LAPTOP);
    expect(conv(up, "c1").migration).toBeDefined();
    expect(commands(up).some((x) => x.command === "resume_session")).toBe(false);
  });
});

describe("failSession / cancel / retry", () => {
  test("restore: a session stopped for a move that failed is resumed on its own machine", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db, ["c1"]);
    const id = rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    const before = commands(db).length;
    await performFailSession({ db }, ME as any, { migration_id: id, error: "push refused", restore: true }, NOW);
    const added = commands(db).slice(before);
    expect(added.map((c) => [c.command, c.target_device_id])).toEqual([["resume_session", LAPTOP]]);
    expect(JSON.parse(added[0].args)).toMatchObject({ session_id: "s1", conversation_id: "c1" });
  });

  test("a failure lifts only its own fence and leaves the session where it was", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db);
    const id = rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    // Someone else's fence on the same conversation must survive a stale failure.
    const foreign = { ...conv(db, "c1").migration, migration_id: "session_migrations_other" };
    conv(db, "c1").migration = foreign;
    await performFailSession({ db }, ME as any, { migration_id: id, error: "ssh: connection refused" }, NOW);
    expect(conv(db, "c1").migration).toEqual(foreign);
    conv(db, "c1").migration = { ...foreign, migration_id: id };
    const second = await performFailSession({ db }, ME as any, { migration_id: id, error: "again" }, NOW);
    expect(second).toEqual({ ok: false, status: "failed" });
    expect(conv(db, "c1").owner_device_id).toBe(LAPTOP);
    expect(rowsOf(db)[0]).toMatchObject({ status: "failed", error: "ssh: connection refused" });
  });

  test("a cancelled fail reads as cancelled, not failed", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db, ["c1"]);
    const id = rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    await performFailSession({ db }, ME as any, { migration_id: id, error: "cancelled before the transfer started", cancelled: true }, NOW);
    expect(rowsOf(db)[0]).toMatchObject({ status: "cancelled", stage: "cancelled before the transfer started" });
    expect(rowsOf(db)[0].error).toBeUndefined();
    expect(conv(db, "c1").migration).toBeUndefined();
  });

  test("cancel stops queued rows only; retry re-queues failed and cancelled rows and re-wakes the executor", async () => {
    const db = fixtures();
    const { batchId, rows } = await startedBatch(db);
    await performBeginSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, device_id: LAPTOP }, NOW);
    const c = await performCancelBatch({ db }, ME as any, batchId, NOW);
    expect(c.cancelled).toBe(1);
    expect(rowsOf(db).map((r) => r.status)).toEqual(["waiting_idle", "cancelled"]);
    await performFailSession({ db }, ME as any, { migration_id: rows[0].migration_id as any, error: "boom" }, NOW);
    const before = commands(db).length;
    const r = await performRetryFailed({ db }, ME as any, batchId, NOW + 10);
    expect(r.requeued).toBe(2);
    expect(rowsOf(db).map((x) => x.status)).toEqual(["queued", "queued"]);
    expect(rowsOf(db)[0].error).toBeUndefined();
    expect(commands(db).slice(before).map((x) => [x.command, x.target_device_id])).toEqual([["migrate_sessions", LAPTOP]]);
    expect(db._tables.migration_batches[0].cancelled_at).toBeUndefined();
  });
});

describe("runHere", () => {
  test("a row still waiting to be placed on the host comes home by re-homing: the park clears and it resumes here", async () => {
    const db = fixtures({ conversations: [
      { _id: "c5", short_id: "c5short", user_id: ME, owner_device_id: BOX, agent_type: "claude_code", status: "active", project_path: "/Users/me/src/notes", title: "Never placed",
        cloud_placement: "pending", cloud_placement_token: "tok", cloud_placement_failed_at: NOW - 1000, session_error: "cloud host preparation failed (exit 1): not a git repository" },
    ] });
    const res = await performRunHere({ db }, ME as any, { conversation_id: "c5", device_id: LAPTOP, request_id: "req-1" });
    expect((res as any).batch_id).toBeUndefined();
    expect(rowsOf(db)).toHaveLength(0);
    const row = conv(db, "c5");
    expect(row.owner_device_id).toBe(LAPTOP);
    expect(row.cloud_placement).toBeUndefined();
    expect(row.session_error).toBeUndefined();
    expect(commands(db).some((c) => c.command === "resume_session" && c.target_device_id === LAPTOP)).toBe(true);
  });

  test("a second press while the move is under way answers with the same batch; a press toward another machine says to cancel first", async () => {
    const db = fixtures();
    const first = await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP, request_id: "req-1" });
    expect((first as any).batch_id).toBeDefined();
    // Queued (no fence yet), then claimed (fenced): both answer with the running batch.
    const again = await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP, request_id: "req-2" });
    expect((again as any).batch_id).toBe((first as any).batch_id);
    await performBeginSession({ db }, ME as any, { migration_id: rowsOf(db)[0]._id, device_id: rowsOf(db)[0].executor_device_id }, NOW);
    const third = await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP, request_id: "req-3" });
    expect((third as any).batch_id).toBe((first as any).batch_id);
    expect(rowsOf(db)).toHaveLength(1);
    await expect(performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP2, request_id: "req-4" }))
      .rejects.toThrow("already moving to MacBook; cancel that move first");
  });

  test("a cancelled queued move no longer blocks a new one", async () => {
    const db = fixtures();
    const first = await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP });
    await performCancelBatch({ db }, ME as any, (first as any).batch_id);
    const next = await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP });
    expect((next as any).batch_id).not.toBe((first as any).batch_id);
  });
});

test("retry leaves a session that was already handed over where it is, and runs the rest again", async () => {
  const db = fixtures();
  const { batchId } = await startedBatch(db);
  for (const row of rowsOf(db)) row.status = "failed";
  Object.assign(rowsOf(db)[0], { handed_off: true, error: "No local checkout" });
  expect((await performRetryFailed({ db }, ME as any, batchId, NOW)).requeued).toBe(1);
  expect(rowsOf(db).map((r) => [r.status, r.error])).toEqual([["failed", "No local checkout"], ["queued", undefined]]);
});

describe("settleLateResume", () => {
  test("a resume that reports after the runner gave up turns the move done", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db, ["c1"]);
    const id = rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    const fin = await performFinishSession({ db }, ME as any, { migration_id: id, project_path: "/home/ubuntu/work/a", source_path: "/Users/me/src/repo/.codecast/worktrees/a" }, NOW + 5);
    await performFailSession({ db }, ME as any, { migration_id: id, error: "Moved, but its daemon has not confirmed the resume." });
    expect(rowsOf(db)[0].status).toBe("failed");
    const resume = commands(db).find((c) => c._id === (fin as any).resume_command_id);
    expect(rowsOf(db)[0].handed_off).toBe(true);
    // Another session's resume leaves the row alone.
    await settleLateResume({ db }, { ...resume, _id: "other-command" }, NOW + 10);
    expect(rowsOf(db)[0].status).toBe("failed");
    await settleLateResume({ db }, resume, NOW + 10);
    expect(rowsOf(db)[0]).toMatchObject({ status: "done", error: undefined, finished_at: NOW + 10 });
    // Counted as moved while the resume was still queued: its start clears that note.
    rowsOf(db)[0].stage = `moved to box; ${RESUME_STILL_QUEUED}`;
    await settleLateResume({ db }, resume, NOW + 20);
    expect(rowsOf(db)[0]).toMatchObject({ status: "done", stage: "running on the destination" });
    // Still starting when the runner left, then refused there; a row already running is not touched by it.
    await settleLateResume({ db }, resume, NOW + 25, "No local checkout");
    expect(rowsOf(db)[0].status).toBe("done");
    rowsOf(db)[0].stage = landedStage("box", true);
    await settleLateResume({ db }, resume, NOW + 30, "No local checkout");
    expect(rowsOf(db)[0]).toMatchObject({ status: "failed", error: "moved, but the resume there failed: No local checkout" });
  });
});

describe("reaper", () => {
  test("an in-flight row nobody reported on for half an hour fails and its fence lifts", async () => {
    const db = fixtures();
    const { rows } = await startedBatch(db);
    const id = rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    expect(await performReapStale({ db }, NOW + STALE_MIGRATION_MS - 1)).toEqual({ reaped: 0 });
    expect(conv(db, "c1").migration).toBeDefined();
    expect(await performReapStale({ db }, NOW + STALE_MIGRATION_MS + 1)).toEqual({ reaped: 1 });
    expect(conv(db, "c1").migration).toBeUndefined();
    expect(rowsOf(db)[0]).toMatchObject({ status: "failed", error: expect.stringContaining("stopped reporting") });
    // The queued sibling is untouched — it never started.
    expect(rowsOf(db)[1].status).toBe("queued");
  });

  test("isStaleMigration ignores queued and terminal rows", () => {
    expect(isStaleMigration({ status: "queued", updated_at: 0 }, NOW)).toBe(false);
    expect(isStaleMigration({ status: "done", updated_at: 0 }, NOW)).toBe(false);
    expect(isStaleMigration({ status: "transferring", updated_at: NOW - STALE_MIGRATION_MS - 1 }, NOW)).toBe(true);
  });
});

describe("summarizeBatch", () => {
  const s = (statuses: string[]) => summarizeBatch(statuses.map((status) => ({ status: status as any })));
  test("states", () => {
    expect(s([]).state).toBe("empty");
    expect(s(["queued", "done"]).state).toBe("running");
    expect(s(["transferring"]).state).toBe("running");
    expect(s(["done", "done"]).state).toBe("done");
    expect(s(["done", "failed"]).state).toBe("partial");
    expect(s(["failed", "failed"]).state).toBe("failed");
    expect(s(["cancelled", "cancelled"]).state).toBe("cancelled");
    expect(s(["done", "cancelled"])).toMatchObject({ state: "partial", done: 1, cancelled: 1 });
  });
});

// A role hired from a template runs from one checkout on one machine: its
// release, its receipt and its bound secrets live there. Its standing session
// may move only back to that machine.
describe("a template role's standing session stays with its template", () => {
  const home = { machine: "MacBook.local", dir: "/Users/me/src/repo" };
  const standing = (over: any = {}) => ({ _id: "c1", short_id: "c1short", session_id: "s1", user_id: ME, owner_device_id: LAPTOP, agent_type: "claude_code", status: "active", project_path: "/Users/me/src/repo", title: "CMO", standing_role_id: "role-1", ...over });
  const withInstance = (conv: any, instance: any) => {
    const db = fixtures({ conversations: [conv] });
    db._tables.org_template_instances = [{ _id: "inst-1", role_id: "role-1", phase: "ready", ...instance }];
    return db;
  };

  test("the planner refuses any machine but the instance's home, and allows the move back", () => {
    const devices = [
      { device_id: LAPTOP, last_seen: ONLINE, label: "MacBook", hostname: "MacBook" },
      { device_id: BOX, is_remote: true, last_seen: ONLINE, label: "Linux box", hostname: "ip-172-31-1-2" },
    ];
    const base = { session_id: "s", agent_type: "claude_code", status: "active" };
    const out = planMigration({ conversations: [{ ...base, _id: "x", owner_device_id: LAPTOP, template_host: { ...home, device_id: LAPTOP } }], devices, targetDeviceId: BOX, now: NOW });
    expect(out.rows).toEqual([]);
    expect(out.skipped[0].reason).toBe("its template role runs from /Users/me/src/repo on MacBook; it can only move back there");
    const back = planMigration({ conversations: [{ ...base, _id: "x", owner_device_id: BOX, template_host: { ...home, device_id: LAPTOP } }], devices, targetDeviceId: LAPTOP, now: NOW });
    expect(back.rows.map((r) => r.direction)).toEqual(["to_local"]);
    // An instance recorded before it named its device: the host name, without its domain, finds the home.
    const older = planMigration({ conversations: [{ ...base, _id: "x", owner_device_id: BOX, template_host: home }], devices, targetDeviceId: LAPTOP, now: NOW });
    expect(older.rows).toHaveLength(1);
  });

  test("a batch to a cloud host skips the standing session; a retired instance no longer holds it", async () => {
    let db = withInstance(standing(), { host: { ...home, device_id: LAPTOP } });
    let res = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c1"], to_device_id: BOX }, NOW);
    expect(res.batch_id).toBeNull();
    expect(res.skipped[0].reason).toContain("it can only move back there");
    db = withInstance(standing(), { host: { ...home, device_id: LAPTOP }, phase: "retired" });
    res = await performCreateBatch({ db }, ME as any, { conversation_ids: ["c1"], to_device_id: BOX }, NOW);
    expect(res.rows.map((r) => r.conversation_id)).toEqual(["c1"]);
  });

  test("the single-session moves refuse the same way", async () => {
    const db = withInstance(standing(), { host: { ...home, device_id: LAPTOP } });
    expect(await templateMoveRefusal({ db }, standing(), BOX)).toContain("it can only move back there");
    expect(await templateMoveRefusal({ db }, standing(), LAPTOP)).toBeNull();
    expect(await templateMoveRefusal({ db }, standing({ standing_role_id: undefined }), BOX)).toBeNull();
    await expect(performReassignToDevice({ db }, ME as any, { conversation_id: "c1" as any, device_id: LAPTOP2 })).rejects.toThrow("This session can't move: its template role runs from /Users/me/src/repo on MacBook");
  });
});
