// A person's two presses while a move waits for the turn: Move now, which
// covers the attempt it was pressed on, and Cancel, which the server honours
// until the session is stopped or handed over. And the press after a handoff
// its destination did not start: Start there.
//
// Run: bun test convex/sessionMigrations.moveNow.test.ts
import { ASKED_TO_START_THERE, WAITING_FOR_TURN } from "@codecast/shared/contracts/moveRehearsal";
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import {
  performBeginSession,
  performCancelBatch,
  performCreateBatch,
  performEnqueueQuiesce,
  performFailSession,
  performRunHere,
} from "./sessionMigrations";
import { performRetryFailed } from "./lib/heldMoves";
import { performResumeWithoutSource, performStartThere } from "./sessionMigrationResume";
import { settleLateResume } from "./lib/migrationReissue";
import { performMoveNow, turnWaitOf } from "./lib/moveNow";

const ME = "u".repeat(31) + "m";
const LAPTOP = "laptop-device";
const BOX = "box-device";
const NOW = 1_700_000_000_000;

const session = (id: string, owner: string) => ({
  _id: id, short_id: `${id}short`, session_id: `s-${id}`, user_id: ME, owner_device_id: owner, agent_type: "claude_code",
  status: "active", project_path: "/Users/me/src/repo", title: id,
});
const fixtures = () => makeFakeDb({
  users: [{ _id: ME, name: "Me" }],
  devices: [
    { _id: "d1", user_id: ME, device_id: LAPTOP, label: "MacBook", last_seen: NOW - 10_000 },
    { _id: "d2", user_id: ME, device_id: BOX, label: "Linux box", is_remote: true, last_seen: NOW - 10_000 },
  ],
  conversations: [session("c1", LAPTOP), session("c2", LAPTOP), session("c3", BOX)],
  managed_sessions: [], daemon_commands: [], migration_batches: [], session_migrations: [], pending_messages: [],
});
const conv = (db: any, id: string) => db._tables.conversations.find((c: any) => c._id === id);
const commands = (db: any) => db._tables.daemon_commands as any[];
const rowsOf = (db: any) => db._tables.session_migrations as any[];

async function startedBatch(db: any, ids: string[]) {
  const res = await performCreateBatch({ db }, ME as any, { conversation_ids: ids, to_device_id: BOX }, NOW);
  return { batchId: res.batch_id!, rows: res.rows };
}

describe("Move now", () => {
  /** A Run here whose runner has claimed the row and waits for the turn. */
  async function waitingForTurn(rereads_wait: boolean | undefined = true) {
    const db = fixtures();
    const { batch_id } = await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP }) as any;
    const row = () => rowsOf(db)[0];
    const begin = async () => {
      await performBeginSession({ db }, ME as any, { migration_id: row()._id, device_id: LAPTOP, rereads_wait }, NOW);
      row().stage = `${WAITING_FOR_TURN} (working; up to 1m more)`;
    };
    await begin();
    return { db, batch_id, row, begin, wait: () => turnWaitOf(db._tables.migration_batches[0], row()), press: (attempt: number, who = ME) => performMoveNow({ db }, who as any, batch_id, attempt, NOW) };
  }

  test("Run here never cuts a turn by itself; Move now does", async () => {
    const w = await waitingForTurn();
    expect(w.wait()).toEqual({ wait_for_idle_ms: 600_000, interrupt_on_timeout: false });
    await expect(w.press(1, "someone-else")).rejects.toThrow("no such batch");
    await w.press(1);
    expect(w.wait()).toEqual({ wait_for_idle_ms: 0, interrupt_on_timeout: true });
    await performCancelBatch({ db: w.db }, ME as any, w.batch_id, NOW);
    await expect(w.press(1)).rejects.toThrow("cancelled");
  });

  test("Move now covers the attempt it was pressed on: after a failure, Try again waits for the turn in full", async () => {
    const w = await waitingForTurn();
    await w.press(1);
    await performFailSession({ db: w.db }, ME as any, { migration_id: w.row()._id, error: "ssh: connection refused" }, NOW);
    await expect(w.press(1)).rejects.toThrow("no longer waiting");
    await performRetryFailed({ db: w.db }, ME as any, w.batch_id, NOW);
    await expect(w.press(1)).rejects.toThrow("no longer waiting");
    await w.begin();
    expect(w.wait()).toEqual({ wait_for_idle_ms: 600_000, interrupt_on_timeout: false });
    // A banner still showing the first try cannot cut the second one's turn.
    await expect(w.press(1)).rejects.toThrow("no longer waiting");
    await w.press(2);
    expect(w.wait().wait_for_idle_ms).toBe(0);
  });

  test("Move now is refused while the move checks the host instead of waiting for a turn", async () => {
    const w = await waitingForTurn();
    w.row().stage = "rehearsing the move";
    await expect(w.press(1)).rejects.toThrow("no longer waiting");
  });

  test("the server refuses to cut the turn until Move now is pressed", async () => {
    const w = await waitingForTurn();
    const stop = () => performEnqueueQuiesce({ db: w.db }, ME as any, { migration_id: w.row()._id, mode: "force" }, NOW);
    await expect(stop()).rejects.toThrow("must not interrupt");
    await w.press(1);
    expect((await stop()).command_id).not.toBeNull();
  });

  test("a runner from before Move now, which keeps the wait it started with, is not offered it", async () => {
    const w = await waitingForTurn(false);
    await expect(w.press(1)).rejects.toThrow("update codecast");
    expect(w.wait()).toEqual({ wait_for_idle_ms: 600_000, interrupt_on_timeout: false });
    // The retry is taken by an updated runner, then again by an old one: the offer follows the attempt.
    const retry = async (rereads_wait?: boolean) => {
      await performFailSession({ db: w.db }, ME as any, { migration_id: w.row()._id, error: "offline" }, NOW);
      await performRetryFailed({ db: w.db }, ME as any, w.batch_id, NOW);
      await performBeginSession({ db: w.db }, ME as any, { migration_id: w.row()._id, device_id: LAPTOP, rereads_wait }, NOW);
    };
    await retry(true);
    expect(w.row().rereads_wait).toBe(true);
    await retry();
    expect(w.row().rereads_wait).toBeUndefined();
  });

  test("Move now refuses a batch of several sessions and a resource offload", async () => {
    const db = fixtures();
    const { batchId } = await startedBatch(db, ["c1", "c2"]);
    await expect(performMoveNow({ db }, ME as any, batchId, 0)).rejects.toThrow("single session");
    const one = fixtures();
    const { batchId: offload } = await startedBatch(one, ["c1"]);
    one._tables.migration_batches[0].resource_offload = {};
    await expect(performMoveNow({ db: one }, ME as any, offload, 0)).rejects.toThrow("single session");
  });
});

describe("Cancel before the stop", () => {
  test("Cancel after the runner's last poll: no stop is queued and the move settles cancelled, whatever the runner reports", async () => {
    const db = fixtures();
    const { batchId, rows } = await startedBatch(db, ["c1"]);
    const id = rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    await performCancelBatch({ db }, ME as any, batchId, NOW);
    const before = commands(db).length;
    for (const mode of ["idle", "force"] as const) {
      await expect(performEnqueueQuiesce({ db }, ME as any, { migration_id: id, mode }, NOW)).rejects.toThrow("cancelled before the session stopped");
    }
    expect(commands(db)).toHaveLength(before);
    // A runner released before this only knows that the stop was refused.
    const r = await performFailSession({ db }, ME as any, { migration_id: id, error: "This move was cancelled before the session stopped" }, NOW);
    expect(r.status).toBe("cancelled");
    expect(rowsOf(db)[0].error).toBeUndefined();
    expect(conv(db, "c1")).toMatchObject({ owner_device_id: LAPTOP });
    expect(conv(db, "c1").migration).toBeUndefined();
  });

  test("a move that failed after its session was stopped stays a failure, cancelled or not", async () => {
    const db = fixtures();
    const { batchId, rows } = await startedBatch(db, ["c1"]);
    const id = rows[0].migration_id as any;
    await performBeginSession({ db }, ME as any, { migration_id: id, device_id: LAPTOP }, NOW);
    rowsOf(db)[0].status = "transferring";
    await performCancelBatch({ db }, ME as any, batchId, NOW);
    expect((await performFailSession({ db }, ME as any, { migration_id: id, error: "push refused", restore: true }, NOW)).status).toBe("failed");
  });

  test("Cancel while the cloud host is being woken: it cannot wake, and the session still stays where it is", async () => {
    const db = fixtures();
    const { batch_id } = await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP }) as any;
    const row = rowsOf(db)[0];
    await performBeginSession({ db }, ME as any, { migration_id: row._id, device_id: LAPTOP }, NOW);
    row.status = "quiescing";
    await performCancelBatch({ db }, ME as any, batch_id, NOW);
    const before = commands(db).length;
    const r = await performResumeWithoutSource({ db }, ME as any, { migration_id: row._id, reason: "the box cannot wake" }, NOW);
    expect(r).toEqual({ ok: false, reason: "This move was cancelled before the session moved" });
    expect(commands(db)).toHaveLength(before);
    expect(conv(db, "c3").owner_device_id).toBe(BOX);
    expect(conv(db, "c3").migration).toBeDefined();
    // What any runner reports next, which lifts the fence.
    expect((await performFailSession({ db }, ME as any, { migration_id: row._id, error: "handoff refused" }, NOW)).status).toBe("cancelled");
    expect(conv(db, "c3").migration).toBeUndefined();
  });
});

describe("Start there", () => {
  /** A Run here that handed the session to the laptop, which failed to resume it. */
  async function refusedThere() {
    const db = fixtures();
    await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP });
    const row = rowsOf(db)[0];
    Object.assign(row, { status: "failed", attempt: 1, handed_off: true, error: "No local checkout", finished_at: NOW });
    const session = conv(db, "c3");
    Object.assign(session, { owner_device_id: LAPTOP, migration: undefined });
    db._tables.daemon_commands.length = 0;
    return { db, row, session, press: (attempt = 1, at = NOW + 1000, who = ME) => performStartThere({ db }, who as any, { migration_id: row._id, attempt }, at) };
  }
  const agent = (over: Record<string, unknown> = {}) => ({ _id: "ms1", user_id: ME, session_id: "s-c3", conversation_id: "c3", last_heartbeat: NOW + 900, agent_status: "working", agent_status_updated_at: NOW + 500, ...over });

  test("asks the destination once with a plain resume, never a stop, and its answer settles the move", async () => {
    const w = await refusedThere();
    await w.press();
    await w.press();
    expect(commands(w.db).map((c) => [c.command, c.target_device_id])).toEqual([["resume_session", LAPTOP]]);
    expect(w.row).toMatchObject({ status: "failed", stage: ASKED_TO_START_THERE });
    expect(w.row.error).toBeUndefined();
    await settleLateResume({ db: w.db }, commands(w.db)[0], NOW + 2000, "No local checkout");
    expect(w.row.error).toContain("No local checkout");
    await w.press(1, NOW + 3000);
    expect(commands(w.db)).toHaveLength(2);
    await settleLateResume({ db: w.db }, commands(w.db)[1], NOW + 4000);
    expect(w.row).toMatchObject({ status: "done", stage: "running on the destination" });
  });

  test("an ask nobody took can be made again once its command has expired", async () => {
    const w = await refusedThere();
    await w.press();
    await w.press(1, NOW + 1000 + 5 * 60_000);
    expect(commands(w.db)).toHaveLength(2);
  });

  test("a message started the session before the press: nothing is sent to it, and the move reads done", async () => {
    const w = await refusedThere();
    w.db._tables.managed_sessions.push(agent());
    await w.press();
    expect(commands(w.db)).toEqual([]);
    expect(w.row).toMatchObject({ status: "done", stage: "running on the destination" });
  });

  test("a status from before the failure, or of an agent that is gone, does not count as running", async () => {
    for (const over of [{ agent_status_updated_at: NOW - 1 }, { agent_status: "stopped" }, { last_heartbeat: NOW - 60 * 60_000 }]) {
      const w = await refusedThere();
      w.db._tables.managed_sessions.push(agent(over));
      await w.press();
      expect(commands(w.db)).toHaveLength(1);
    }
  });

  test("a stale press after the session changed machines, moved again or was retried sends nothing", async () => {
    const owner = await refusedThere();
    owner.session.owner_device_id = BOX;
    await expect(owner.press()).rejects.toThrow("moved since");
    const again = await refusedThere();
    rowsOf(again.db).push({ ...again.row, _id: "later", created_at: again.row.created_at + 1 });
    await expect(again.press()).rejects.toThrow("moved since");
    const moving = await refusedThere();
    moving.session.migration = { batch_id: "mg-2" };
    await expect(moving.press()).rejects.toThrow("moved since");
    const retried = await refusedThere();
    await expect(retried.press(2)).rejects.toThrow("no longer waiting");
    await expect(retried.press(1, NOW, "someone-else")).rejects.toThrow("no such migration");
    for (const w of [owner, again, moving, retried]) expect(commands(w.db)).toEqual([]);
  });
});
