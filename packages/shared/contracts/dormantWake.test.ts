import { describe, expect, test } from "bun:test";
import { notTheMachine } from "./__fixtures__/notTheMachine";
import { dormantWakeOf } from "./dormantWake";
import { MACHINE_WAIT_SHOWN_MS, machineWaits, machineWaitSince } from "./machineWait";
import { sessionActivity } from "./sessionActivity";
import { sessionActivityWords } from "./sessionActivityWords";

const NOW = 1_800_000_000_000;

// A session waiting in the work queue has no process, so nothing it armed or
// claimed can wake it: the queue's drain does, when a machine has room. Read as
// a claim, its line said "nothing scheduled · back to you in 1h 55m" under a
// warning, which was false and hid its place.
describe("dormantWakeOf: a session waiting in the work queue", () => {
  const queued = { start_queue_key: 42, agent_status: "dormant", updated_at: NOW - 5 * 60_000, thread_state: "Waiting on the reviewer" };

  test("its wake is its place in the queue, never a claim", () => {
    expect(dormantWakeOf(queued, [], [], NOW, 1)).toEqual({ kind: "queued", place: 1 });
    expect(dormantWakeOf(queued, [], [], NOW)).toEqual({ kind: "queued", place: null });
    // The same row out of the queue is the agent's unverified claim again.
    expect(dormantWakeOf({ ...queued, start_queue_key: null }, [], [], NOW).kind).toBe("claim");
    // The person's own filing still outranks it.
    expect(dormantWakeOf({ ...queued, user_rest: "dormant" }, [], [], NOW, 1)).toEqual({ kind: "parked" });
  });

  test("its rail line sleeps as queued and says its place", () => {
    const a = sessionActivity({ row: queued, triggers: [], queuePlace: 1, now: NOW });
    expect(a).toMatchObject({ state: "sleeping", flavor: "queued", wake: { kind: "queued", place: 1 } });
    expect(sessionActivityWords(a, NOW)).toBe("Waiting to start · 1st");
  });
});

// A parked session whose machine is stuck stays out of Needs You while only
// machines wait on it (ct-116717), so its line must not say it is back to the
// person now: the message in its queue wakes it.
describe("dormantWakeOf: a message its machine has not taken", () => {
  const held = { has_pending: true, pending_since: NOW - 5 * 3_600_000, agent_status: "stopped", updated_at: NOW - 5 * 3_600_000, thread_state: "Waiting on the reviewer" };

  test("the message is the wake, with no warning and no return time", () => {
    expect(dormantWakeOf(held, [], [], NOW)).toEqual({ kind: "undelivered", machine: null, since: held.pending_since });
    const a = sessionActivity({ row: held, triggers: [], machineName: "Studio Mac", now: NOW });
    expect(a).toMatchObject({ state: "sleeping", flavor: "waiting", wake: { kind: "undelivered", machine: "Studio Mac" } });
    expect(sessionActivityWords(a, NOW)).toBe("Studio Mac isn't responding · 5h");
    expect(sessionActivityWords(sessionActivity({ row: { ...held, pending_since: null }, triggers: [], now: NOW }), NOW)).toBe("its machine isn't responding");
    expect(dormantWakeOf({ ...held, has_pending: false }, [], [], NOW).kind).toBe("claim");
  });

  // A stopped session on a healthy machine takes seconds to come back for a
  // message, and a cloud host minutes to boot, so the line names the machine
  // only when the machine's own notice would.
  test("a message just queued is on its way, and names the machine only once the machine reads as stuck", () => {
    const queuedAt = (ms: number) => ({ ...held, pending_since: NOW - ms, updated_at: NOW - ms, daemon_alive_until: NOW + 60_000 });
    for (const ms of [5_000, 60_000, 90_000, 5 * 60_000, MACHINE_WAIT_SHOWN_MS - 1]) {
      expect(dormantWakeOf(queuedAt(ms), [], [], NOW)).toEqual({ kind: "arriving" });
      const a = sessionActivity({ row: queuedAt(ms), triggers: [], machineName: "Studio Mac", now: NOW });
      expect(a).toMatchObject({ state: "sleeping", flavor: "waiting", on: null, wake: { kind: "arriving" } });
      expect(sessionActivityWords(a, NOW)).toBe("a message is on its way");
    }
    expect(dormantWakeOf(queuedAt(MACHINE_WAIT_SHOWN_MS), [], [], NOW).kind).toBe("undelivered");
    // A queue older than the field is judged by when the row last moved.
    expect(dormantWakeOf({ ...queuedAt(5_000), pending_since: null }, [], [], NOW)).toEqual({ kind: "arriving" });
  });

  // The session's own doing, or the server's, and never the machine's: read by
  // the sleeping line and the machine's notice through one rule.
  for (const [why, extra] of notTheMachine(NOW)) test(`a five hour old message is not the machine's fault when ${why}`, () => {
    expect(["arriving", "queued"]).toContain(dormantWakeOf({ ...held, ...extra }, [], [], NOW).kind);
    const notice = machineWaits([{ ...held, ...extra, owner_device_id: "desk" }], (r) => machineWaitSince({ ...r, has_pending_messages: r.has_pending }), NOW);
    expect(notice).toEqual([]);
  });

  test("a wake the server sees still speaks first", () => {
    const onWorker = { ...held, parked_wake_kind: "worker", updated_at: NOW };
    expect(dormantWakeOf(onWorker, [], [], NOW)).toEqual({ kind: "worker" });
    expect(sessionActivity({ row: onWorker, triggers: [], machineName: "Studio Mac", now: NOW })).toMatchObject({ since: null, wake: { kind: "worker" } });
  });
});

// A `--spawn` trigger runs in fresh child sessions and keeps clean recurring
// runs silent (triggerLifecycle runOwnerWakeOf), waking its creator only on
// failure, unreported exit or `--needs-attention`. Its next run_at is never
// this session's scheduled wake.
describe("dormantWakeOf: --spawn triggers created by a session", () => {
  const spawnTrigger = {
    task: {
      status: "scheduled",
      schedule_type: "recurring",
      run_at: NOW + 22 * 60_000,
      created_by_conversation_id: "conv_parent",
    },
  };
  const inlineTrigger = {
    task: {
      status: "scheduled",
      schedule_type: "recurring",
      run_at: NOW + 60 * 60_000,
      originating_conversation_id: "conv_parent",
      created_by_conversation_id: "conv_parent",
    },
  };

  test("a spawn-only trigger resolves to wake kind spawn, never a scheduled trigger countdown", () => {
    const row = { agent_status: "dormant", armed_trigger_kind: "none", parked_wake_kind: "spawn", updated_at: NOW - 5 * 86_400_000 };
    expect(dormantWakeOf(row, [spawnTrigger], [], NOW)).toEqual({ kind: "spawn" });
    const a = sessionActivity({ row, triggers: [spawnTrigger], now: NOW });
    expect(a).toMatchObject({ state: "sleeping", flavor: "waiting", wake: { kind: "spawn" } });
    expect(sessionActivityWords(a, NOW)).toBe("waiting on a trigger it armed");
  });

  test("an inline trigger on the same session still wins over a spawn-only trigger", () => {
    const row = { agent_status: "dormant", armed_trigger_kind: "standing", parked_wake_kind: "spawn", updated_at: NOW };
    const w = dormantWakeOf(row, [spawnTrigger, inlineTrigger], [], NOW);
    expect(w).toEqual({ kind: "trigger", row: inlineTrigger, others: 0 });
  });

  test("a spawn-only PR event trigger does not make the creator read as waiting on that PR", () => {
    const spawnPr = {
      task: {
        status: "scheduled",
        schedule_type: "event",
        created_by_conversation_id: "conv_parent",
        event_filter: { event_type: "pr_merged", pr_number: 42, repository: "acme/app" },
      },
    };
    const row = { agent_status: "dormant", armed_trigger_kind: "none", parked_wake_kind: "spawn", updated_at: NOW };
    const a = sessionActivity({ row, triggers: [spawnPr], now: NOW });
    expect(a).toMatchObject({ state: "sleeping", flavor: "waiting", on: null, wake: { kind: "spawn" } });
  });

  test("a dormant run of a recurring --spawn trigger stays stalled, never borrowing a spawn wake", () => {
    const runRow = {
      agent_status: "dormant",
      agent_task_id: "t_spawn",
      armed_trigger_kind: "none",
      parked_wake_kind: "none",
      updated_at: NOW - 5 * 60_000,
    };
    const withCreator = { task: { _id: "t_spawn", ...spawnTrigger.task } };
    const withoutCreator = { task: { _id: "t_spawn", status: "scheduled", schedule_type: "recurring", run_at: NOW + 22 * 60_000 } };
    for (const trig of [withCreator, withoutCreator]) {
      expect(dormantWakeOf(runRow, [trig], [], NOW).kind).toBe("claim");
      const a = sessionActivity({ row: runRow, triggers: [trig], now: NOW });
      expect(a).toMatchObject({ state: "sleeping", flavor: "stalled" });
      expect(sessionActivityWords(a, NOW)).toBe("nothing scheduled · back to you in 115m");
    }
  });
});
