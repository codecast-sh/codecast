import { expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { fixture } from "./accountSwitch.recovery.testkit";
import { repairKeptMachine } from "./lib/recordsHold";
import { recoverPending, wakeDevicesFor } from "./cloudWake";
import { performSetDeviceReservation } from "./deviceReservation";
import { insertSwitchCommands } from "./lib/switchCommands";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";
import { enqueuePendingMessage } from "./pendingMessages";

// "Continue all" pressed while a cloud host is switched off, with no laptop to take the session over, waits as a
// "continue" for that host. A reservation for its records leaves that wait alone, and one that an earlier rule parked
// comes back when the reservation ends.

const USER = "users_owner" as any;

/** A cloud host that is switched off, with two sessions a usage limit stopped. */
function world(reserved = "off") {
  const f = fixture();
  const host: any = { ...f.device, _id: "devices_host", device_id: "host", label: "Host", is_remote: true, last_seen: 1, reserved_for: reserved || undefined };
  f.tables.devices!.splice(0, 1, host);
  const [first, second]: any[] = ["conversations_first", "conversations_second"].map((id) => f.conversation(id, "limit", { owner_device_id: "host" }));
  f.tables.conversations!.push(first, second);
  const jobs: string[] = [];
  const ctx: any = { db: f.db, scheduler: { async runAt() {}, async runAfter(_delay: number, fn: any) { jobs.push(getFunctionName(fn)); } } };
  return {
    host, first, second,
    rows: () => f.tables.pending_messages!.map((m) => [m.conversation_id, m.content, m.status]),
    /** What recovery and "continue all" both run. */
    continueAll: () => insertSwitchCommands(ctx, USER, { blocked: [first, second], online: [], primary: undefined, continueBlocked: true, now: f.now }),
    say: (conv: any, content: string) => enqueuePendingMessage(ctx, conv, USER, { content, human: true }),
    reserve: (purpose: string) => performSetDeviceReservation(ctx, USER, "host", purpose),
    /** As the earlier rule left them: parked, with the note on each session. */
    park: () => {
      for (const m of f.tables.pending_messages!) m.status = "held";
      for (const c of [first, second]) Object.assign(c, { has_pending_messages: false, session_error: RECORDS_KEPT_NOTE });
    },
    /** Another device row of the same cloud machine. */
    alias: (reserved_for: string) => {
      host.cloud_host = { instance_id: "i-1" };
      f.tables.devices!.push({ ...host, _id: "devices_alias", device_id: "alias", reserved_for });
    },
    repair: () => repairKeptMachine(ctx, host),
    jobs,
    woken: async () => {
      await (recoverPending as any)._handler(ctx, { ownerUserId: USER, deviceId: "host", lifted: true });
      return wakeDevicesFor([host], Date.now()).length > 0;
    },
  };
}

test("a waiting continue goes on waiting, and wakes the machine, when it becomes one kept for its records", async () => {
  const w = world();
  await w.continueAll();
  await w.reserve("records");
  expect(w.rows().map((r) => r[2])).toEqual(["pending", "pending"]);
  expect(w.first.session_error).toBeUndefined();
  expect(await w.woken()).toBe(true);
});

test("a parked continue comes back when the reservation ends, and the note goes", async () => {
  const w = world("records");
  await w.continueAll();
  w.park();
  await w.reserve("");
  expect(w.rows().map((r) => r[2])).toEqual(["pending", "pending"]);
  expect([w.first.session_error, w.first.has_pending_messages]).toEqual([undefined, true]);
  expect(await w.woken()).toBe(true);
});

test("a person's message to a session whose continue is parked goes through in its place", async () => {
  const w = world("records");
  await w.continueAll();
  w.park();
  await w.say(w.first, "please go on with the second part");
  expect(w.rows()).toEqual([[w.first._id, "continue", "cancelled"], [w.second._id, "continue", "held"], [w.first._id, "please go on with the second part", "pending"]]);
});

test("a parked continue does not come back to a session killed since, or held to its brief", async () => {
  for (const since of [{ inbox_killed_at: 5 }, { one_brief: true }]) {
    const w = world("records");
    await w.continueAll();
    w.park();
    Object.assign(w.first, since);
    await w.reserve("");
    expect(w.rows().map((r) => [r[0], r[2]])).toEqual([[w.first._id, "cancelled"], [w.second._id, "pending"]]);
  }
});

test("the repair sends the parked continues and books a recovery pass with the reservation standing, once", async () => {
  const w = world("records");
  await w.continueAll();
  w.park();
  w.jobs.length = 0;
  await w.repair();
  expect(w.rows().map((r) => r[2])).toEqual(["pending", "pending"]);
  expect([w.first.session_error, w.first.has_pending_messages, w.host.reserved_for]).toEqual([undefined, true, "records"]);
  expect(w.jobs.filter((j) => j === "accountSwitch:autoSwitchCheck")).toHaveLength(1);
  w.jobs.length = 0;
  await w.repair();
  expect(w.jobs).toEqual([]);
  expect(await w.woken()).toBe(true);
});

test("the repair starts no session killed since or held to its brief, and no machine switched off under another id", async () => {
  for (const since of [{ inbox_killed_at: 5 }, { one_brief: true }]) {
    const w = world("records");
    await w.continueAll();
    w.park();
    Object.assign(w.first, since);
    await w.repair();
    expect(w.rows().map((r) => r[2])).toEqual(["cancelled", "pending"]);
  }
  const w = world("records");
  await w.continueAll();
  w.park();
  w.alias("off: account blocked");
  await w.repair();
  expect(w.rows().map((r) => r[2])).toEqual(["held", "held"]);
});
