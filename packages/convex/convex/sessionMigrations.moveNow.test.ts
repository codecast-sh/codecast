// A person's two presses while a move waits for the turn: Move now, which
// covers the attempt it was pressed on, and Cancel, which the server honours
// until the session is stopped.
//
// Run: bun test convex/sessionMigrations.moveNow.test.ts
import { WAITING_FOR_TURN } from "@codecast/shared/contracts/moveRehearsal";
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import {
  performBeginSession,
  performCancelBatch,
  performCreateBatch,
  performEnqueueQuiesce,
  performFailSession,
  performRetryFailed,
  performRunHere,
} from "./sessionMigrations";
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
  async function waitingForTurn() {
    const db = fixtures();
    const { batch_id } = await performRunHere({ db }, ME as any, { conversation_id: "c3", device_id: LAPTOP }) as any;
    const row = () => rowsOf(db)[0];
    const begin = async () => {
      await performBeginSession({ db }, ME as any, { migration_id: row()._id, device_id: LAPTOP }, NOW);
      row().stage = `${WAITING_FOR_TURN} (working; up to 1m more)`;
    };
    await begin();
    return { db, batch_id, row, begin, wait: () => turnWaitOf(db._tables.migration_batches[0], row()), press: (attempt: number, who = ME) => performMoveNow({ db }, who as any, batch_id, attempt, NOW) };
  }

  test("a turn in progress gets a minute, then is interrupted; Move now drops even that", async () => {
    const w = await waitingForTurn();
    expect(w.wait()).toEqual({ wait_for_idle_ms: 60_000, interrupt_on_timeout: true });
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
    expect(w.wait()).toEqual({ wait_for_idle_ms: 60_000, interrupt_on_timeout: true });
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

  test("Move now lets a move that promised not to interrupt stop its turn", async () => {
    const w = await waitingForTurn();
    w.db._tables.migration_batches[0].interrupt_on_timeout = false;
    const stop = () => performEnqueueQuiesce({ db: w.db }, ME as any, { migration_id: w.row()._id, mode: "force" }, NOW);
    await expect(stop()).rejects.toThrow("must not interrupt");
    await w.press(1);
    expect((await stop()).command_id).not.toBeNull();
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
});
