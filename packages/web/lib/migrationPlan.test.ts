import { describe, expect, test } from "bun:test";
import { ASKED_TO_START_THERE, landedStage, RESUME_STILL_QUEUED, WAITING_FOR_TURN } from "@codecast/shared/contracts/moveRehearsal";
import { startSuperseded, batchLooksUnclaimed, conversationMigrationOf, eligibilityFor, migrationMoveView, MIGRATION_DONE_LINGER_MS, MIGRATION_FAILED_LINGER_MS, MOVES_PAGE, moveClock, type MigrationBatch, type MigrationCandidate, type MigrationDevice } from "./migrationPlan";

// The panel's eligibility mirror of convex/sessionMigrations planMigration:
// the same answers, so a greyed row here is a skipped row there.

const laptop: MigrationDevice = { device_id: "laptop", is_remote: false, online: true, label: "MacBook" };
const laptopOff: MigrationDevice = { device_id: "desk", is_remote: false, online: false, label: "Desk" };
const box: MigrationDevice = { device_id: "box", is_remote: true, online: false, label: "Linux box" };
const devices = [laptop, laptopOff, box];

function c(over: Partial<MigrationCandidate> = {}): MigrationCandidate {
  return {
    _id: "c1", short_id: "c1short", title: "A", owner_device_id: "laptop", agent_type: "claude_code", project_path: "/x",
    worktree_name: null, worktree_branch: null, updated_at: 0, has_pending_messages: false, migration: null,
    cloud_placement: null, inbox_stashed_at: null, inbox_dismissed_at: null, ...over,
  };
}

describe("eligibilityFor", () => {
  test("laptop → cloud, cloud → laptop", () => {
    expect(eligibilityFor(c(), box, devices)).toEqual({ ok: true, direction: "to_cloud" });
    expect(eligibilityFor(c({ owner_device_id: "box" }), laptop, devices)).toEqual({ ok: true, direction: "to_local" });
    expect(eligibilityFor(c({ owner_device_id: null }), box, devices)).toEqual({ ok: true, direction: "to_cloud" });
  });

  test("refusals name their code and reason", () => {
    expect(eligibilityFor(c(), undefined, devices)).toEqual({ ok: false, code: "no_target", reason: "pick a destination" });
    expect(eligibilityFor(c({ owner_device_id: "box" }), box, devices)).toEqual({ ok: false, code: "same_device", reason: "already here" });
    expect(eligibilityFor(c({ migration: { batch_id: "mg-1", migration_id: "m" } }), box, devices)).toMatchObject({ ok: false, code: "migrating" });
    expect(eligibilityFor(c({ cloud_placement: "pending" }), box, devices)).toMatchObject({ ok: false, code: "placing" });
    expect(eligibilityFor(c({ agent_type: "codex" }), box, devices)).toEqual({ ok: false, code: "not_claude", reason: "only Claude Code sessions can be transferred" });
    expect(eligibilityFor(c(), laptopOff, devices)).toEqual({ ok: false, code: "not_on_cloud", reason: "not on a cloud host (use Run on this device instead)" });
    expect(eligibilityFor(c({ owner_device_id: "box" }), laptopOff, devices)).toEqual({ ok: false, code: "target_offline", reason: "Desk is offline" });
    expect(eligibilityFor(c(), box, [laptopOff, box])).toMatchObject({ ok: false, code: "no_online_laptop" });
    expect(eligibilityFor(c({ owner_device_id: "desk" }), box, devices)).toEqual({ ok: false, code: "source_offline", reason: "Desk is offline" });
    expect(eligibilityFor(c({ owner_device_id: null }), box, [laptopOff, box])).toEqual({ ok: false, code: "no_online_laptop", reason: "no online laptop can run the transfer" });
  });
});

describe("batchLooksUnclaimed", () => {
  const b = (statuses: string[], age: number) => ({ created_at: 1_000_000 - age, rows: statuses.map((status) => ({ status })) });
  test("only a batch with nothing started, past the grace, looks unclaimed", () => {
    expect(batchLooksUnclaimed(b(["queued"], 10_000), 1_000_000)).toBe(false);
    expect(batchLooksUnclaimed(b(["queued"], 60_000), 1_000_000)).toBe(true);
    expect(batchLooksUnclaimed(b(["queued", "transferring"], 60_000), 1_000_000)).toBe(false);
    expect(batchLooksUnclaimed(b(["done"], 60_000), 1_000_000)).toBe(false);
    expect(batchLooksUnclaimed(b(["cancelled"], 60_000), 1_000_000)).toBe(false);
    // Held back on purpose is not a machine that failed to pick it up.
    const held = { created_at: 940_000, rows: [{ status: "queued", waiting_on: "Box is switched off on purpose" }] };
    expect(batchLooksUnclaimed(held, 1_000_000)).toBe(false);
    expect(batchLooksUnclaimed({ ...held, rows: [...held.rows, { status: "queued" }] }, 1_000_000)).toBe(true);
  });
});

describe("migrationMoveView", () => {
  const NOW = 1_000_000;
  const names = { dest: "Main Mac", from: "union-line-1", executor: "Main Mac" };
  const batch = (rowPatch: Record<string, unknown>, batchPatch: Record<string, unknown> = {}): MigrationBatch => ({
    batch_id: "mg-1", to_device_id: "mac", created_at: NOW - 60_000, updated_at: NOW, cancelled_at: null, wait_for_idle_ms: 0,
    concurrency: 1, executor_device_ids: ["mac"], total: 1, done: 0, failed: 0, cancelled: 0, active: 1, queued: 0, state: "running",
    rows: [{ migration_id: "r1", conversation_id: "c1", title: null, short_id: null, direction: "to_local", from_device_id: "box", to_device_id: "mac",
      executor_device_id: "mac", status: "transferring", stage: null, error: null, attempt: 1, rereads_wait: true, started_at: NOW - 30_000, finished_at: null,
      updated_at: NOW, destination_path: null, verification: null, ...rowPatch } as any],
    ...batchPatch,
  });
  const view = (b: MigrationBatch, now = NOW) => migrationMoveView(conversationMigrationOf([b], "c1"), names, now);

  const withSecond = (b: MigrationBatch): MigrationBatch => ({ ...b, rows: [...b.rows, { ...b.rows[0], migration_id: "r2", conversation_id: "c2" }] });

  test("one of several sessions offers nothing that would act on the others, and names the page that does", () => {
    const waiting = batch({ status: "waiting_idle", stage: WAITING_FOR_TURN }, { wait_for_idle_ms: 60_000 });
    expect(view(waiting)).toMatchObject({ cancellable: true, page: null });
    expect(view(withSecond(waiting))).toMatchObject({ cancellable: false, canMoveNow: false, page: MOVES_PAGE });
    expect(view(withSecond(batch({ status: "failed", finished_at: NOW })))).toMatchObject({ recovery: null, page: MOVES_PAGE });
  });

  test("a failed offload whose destination still works on the resume says so, and offers nothing that would cut it", () => {
    const row = { status: "failed", handed_off: true, error: "Moved to Main Mac, which took its resume and is still starting it.", finished_at: NOW };
    const offload = { resource_offload: {} as any };
    expect(view(batch({ ...row, stage: landedStage("the destination", true) }, offload))).toEqual({ phase: "landed", label: "Moved to Main Mac · still starting there" });
    expect(view(batch({ ...row, stage: null, error: "No local checkout" }, offload))).toMatchObject({ phase: "failed", recovery: "start" });
  });

  test("an ask to start there is offered again once its command has expired with no answer", () => {
    const asked = batch({ status: "failed", handed_off: true, stage: ASKED_TO_START_THERE, finished_at: NOW });
    expect(view(asked)).toEqual({ phase: "landed", label: "Moved to Main Mac · asked it to start there" });
    expect(view(asked, NOW + 5 * 60_000)).toMatchObject({ phase: "failed", recovery: "start" });
  });

  test("a failed handoff is out of date once the session ran or changed machines, not by a status from before it", () => {
    const row = batch({ status: "failed", handed_off: true, finished_at: NOW }).rows[0];
    const session = { owner_device_id: "mac", agent_status: "idle", agent_status_updated_at: NOW - 1 };
    expect(startSuperseded(row, undefined)).toBe(false);
    expect(startSuperseded(row, session)).toBe(false);
    expect(startSuperseded(row, { ...session, agent_status: "stopped", agent_status_updated_at: NOW + 1 })).toBe(false);
    expect(startSuperseded(row, { ...session, agent_status: "working", agent_status_updated_at: NOW + 1 })).toBe(true);
    expect(startSuperseded(row, { ...session, owner_device_id: "box" })).toBe(true);
  });

  test("a wait of zero is already interrupting: nothing left to cancel", () => {
    expect(view(batch({ status: "waiting_idle", stage: WAITING_FOR_TURN }))).toMatchObject({ detail: "interrupting the turn", cancellable: false, canMoveNow: false });
  });

  test("a failure after the handoff is started on the destination, whatever else was in the batch; before it, the move runs again", () => {
    const failed = { status: "failed", error: "No local checkout", finished_at: NOW };
    expect(view(batch(failed))).toMatchObject({ recovery: "retry" });
    const there = batch({ ...failed, handed_off: true });
    for (const b of [there, withSecond(there), { ...there, resource_offload: {} as any }]) {
      expect(view(b)).toEqual({ phase: "failed", label: "Main Mac did not start the session · No local checkout", recovery: "start", page: null });
    }
  });

  test("a failed move off a busy machine goes back to its review, never to a plain retry", () => {
    expect(view(batch({ status: "failed", finished_at: NOW, from_device_id: "lap top" }, { resource_offload: {} as any }))).toMatchObject({ recovery: null, page: "/resources?offload=lap%20top" });
  });

  test("a running move names its destination and phase, and can be cancelled only before copying starts", () => {
    expect(view(batch({}))).toMatchObject({ phase: "moving", label: "Moving to Main Mac", detail: "copying work and transcript", cancellable: false, startedAt: NOW - 30_000 });
    expect(view(batch({ status: "waiting_idle", stage: WAITING_FOR_TURN }, { wait_for_idle_ms: 60_000 }))).toMatchObject({ detail: "waiting for this turn", cancellable: true, step: 0 });
    expect(view(batch({ stage: "copying the conversation" }))).toMatchObject({ detail: "copying the conversation", step: 2, waitEndsAt: null, canMoveNow: false });
  });

  test("the wait for the turn counts down, and one session's move can skip it", () => {
    const waiting = { status: "waiting_idle", stage: `${WAITING_FOR_TURN} (working; up to 1m more)` };
    expect(view(batch(waiting, { wait_for_idle_ms: 60_000 }))).toMatchObject({ waitEndsAt: NOW + 30_000, canMoveNow: true });
    expect(view(batch(waiting, { wait_for_idle_ms: 60_000, resource_offload: {} as any }))).toMatchObject({ canMoveNow: false });
    const two = batch(waiting, { wait_for_idle_ms: 60_000 });
    expect(view(withSecond(two))).toMatchObject({ canMoveNow: false });
  });

  test("a runner from before Move now keeps the wait it started with: no Move now, and Cancel stays", () => {
    const waiting = { status: "waiting_idle", stage: `${WAITING_FOR_TURN} (working; up to 10m more)` };
    for (const rereads_wait of [undefined, false]) {
      expect(view(batch({ ...waiting, rereads_wait }, { wait_for_idle_ms: 600_000 }))).toMatchObject({ canMoveNow: false, cancellable: true, detail: "waiting for this turn" });
    }
  });

  test("the wait says whether the turn is cut at its end", () => {
    const waiting = { status: "waiting_idle", stage: WAITING_FOR_TURN };
    expect(view(batch(waiting, { wait_for_idle_ms: 60_000 }))).toMatchObject({ interrupts: true });
    expect(view(batch(waiting, { wait_for_idle_ms: 60_000, interrupt_on_timeout: false }))).toMatchObject({ interrupts: false });
  });

  test("Move now and Cancel show the moment they are pressed", () => {
    const waiting = { status: "waiting_idle", stage: `${WAITING_FOR_TURN} (working; up to 1m more)` };
    expect(view(batch(waiting, { wait_for_idle_ms: 60_000, move_now_attempt: 1 }))).toMatchObject({ detail: "interrupting the turn", canMoveNow: false, cancellable: false, waitEndsAt: null });
    // Pressed on the first try: the second waits for the turn again.
    expect(view(batch({ ...waiting, attempt: 2 }, { wait_for_idle_ms: 60_000, move_now_attempt: 1 }))).toMatchObject({ detail: "waiting for this turn", canMoveNow: true, attempt: 2, waitEndsAt: NOW + 30_000 });
    expect(view(batch(waiting, { wait_for_idle_ms: 60_000, cancelled_at: NOW }))).toMatchObject({ detail: "cancelling", canMoveNow: false, cancellable: false, waitEndsAt: null });
  });

  test("an idle session's move to the cloud names its checks, with no clock and no Move now, and can be cancelled", () => {
    for (const stage of ["checking union-line-1", "rehearsing the move"]) {
      const row = { status: "waiting_idle", direction: "to_cloud", stage };
      expect(view(batch(row, { wait_for_idle_ms: 600_000 }))).toMatchObject({ detail: stage, waitEndsAt: null, canMoveNow: false, cancellable: true });
      expect(view(batch(row, { wait_for_idle_ms: 0 }))).toMatchObject({ detail: stage, cancellable: true });
      expect(view(batch(row, { cancelled_at: NOW }))).toMatchObject({ detail: "cancelling", cancellable: false });
    }
  });

  test("a queued move that waits for a machine that is off says so at once, and can be cancelled", () => {
    const waiting_on = 'Box is switched off on purpose (reserved as "off until Friday"), so this move waits until that is lifted';
    for (const created_at of [NOW, NOW - 120_000]) {
      expect(view(batch({ status: "queued", started_at: null, waiting_on }, { created_at }))).toMatchObject({ tone: "warn", detail: waiting_on, cancellable: true });
    }
    expect(view(batch({ status: "transferring", waiting_on }))).toMatchObject({ tone: "active", detail: "copying work and transcript" });
  });

  test("a queued move nobody picked up warns about the machine that should run it", () => {
    expect(view(batch({ status: "queued", started_at: null }, { created_at: NOW - 120_000 }))).toMatchObject({ tone: "warn", detail: "waiting for Main Mac to start it" });
  });

  test("a landed move says so briefly; a failed one carries the reason; a cancelled one says nothing", () => {
    expect(view(batch({ status: "done", finished_at: NOW - 1000 }))).toEqual({ phase: "done", label: "Now running on Main Mac" });
    expect(view(batch({ status: "done", finished_at: NOW - MIGRATION_DONE_LINGER_MS - 1 }))).toBeNull();
    expect(view(batch({ status: "failed", error: "worktree pull failed", finished_at: NOW }))).toEqual({ phase: "failed", label: "Move to Main Mac failed · worktree pull failed", recovery: "retry", page: null });
    expect(view(batch({ status: "queued" }, { cancelled_at: NOW }))).toBeNull();
  });

  test("a move whose destination has not started the session never says it is running there", () => {
    const queued = { status: "done", stage: `moved to Main Mac; ${RESUME_STILL_QUEUED}` };
    expect(view(batch({ ...queued, finished_at: NOW - MIGRATION_FAILED_LINGER_MS - 1 }))).toBeNull();
    // The resume lands late: only then is it running there.
    expect(view(batch({ status: "done", stage: "running on the destination", finished_at: NOW - 1000 }))).toEqual({ phase: "done", label: "Now running on Main Mac" });
    // What older runners wrote reads like a resume nobody took.
    for (const stage of [queued.stage, landedStage("Main Mac", false)]) {
      expect(view(batch({ status: "done", stage, finished_at: NOW - 60_000 }))).toEqual({ phase: "landed", label: "Moved to Main Mac · not started there yet, a message starts it" });
    }
    expect(view(batch({ status: "done", stage: landedStage("Main Mac", true), finished_at: NOW }))).toEqual({ phase: "landed", label: "Moved to Main Mac · still starting there" });
  });

  test("the newest batch holding the conversation wins", () => {
    const old = batch({ status: "failed" }, { batch_id: "mg-0", created_at: NOW - 600_000 });
    expect(conversationMigrationOf([old, batch({})], "c1")?.batch.batch_id).toBe("mg-1");
    expect(conversationMigrationOf([old], "other")).toBeNull();
  });
});

test("the clock counts down a wait and says when the turn is cut, else counts up after a moment", () => {
  expect(moveClock({ startedAt: 0, waitEndsAt: 50_000 }, 1_000)).toBe("49s left");
  expect(moveClock({ startedAt: 0, waitEndsAt: 600_000 }, 0)).toBe("10:00 left");
  expect(moveClock({ startedAt: 0, waitEndsAt: 50_000, waitInterrupts: true }, 1_000)).toBe("interrupts it in 49s");
  expect(moveClock({ startedAt: 1_000 }, 2_000)).toBeNull();
  expect(moveClock({ startedAt: 1_000 }, 13_000)).toBe("12s");
  expect(moveClock({ startedAt: null }, 13_000)).toBeNull();
});
