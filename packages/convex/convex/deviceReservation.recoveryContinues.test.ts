import { expect, test } from "bun:test";
import { fixture } from "./accountSwitch.recovery.testkit";
import { reconcileCloudWakes, recoverPending, wakeDevicesFor, wakeOfflineDevice } from "./cloudWake";
import { performSetDeviceReservation } from "./deviceReservation";
import { insertSwitchCommands } from "./lib/switchCommands";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";
import { enqueuePendingMessage } from "./pendingMessages";

// "Continue all" pressed while a cloud host is switched off, with no laptop to take the session over, waits as a
// "continue" for that host. When the host becomes one kept for its records, that wait must not start it.

const USER = "users_owner" as any;

/** A cloud host that is switched off, with two sessions a usage limit stopped. */
function world(reserved = "off") {
  const f = fixture();
  const host: any = { ...f.device, _id: "devices_host", device_id: "host", label: "Host", is_remote: true, last_seen: 1, reserved_for: reserved || undefined };
  f.tables.devices!.splice(0, 1, host);
  const [first, second]: any[] = ["conversations_first", "conversations_second"].map((id) => f.conversation(id, "limit", { owner_device_id: "host" }));
  f.tables.conversations!.push(first, second);
  const ctx: any = { db: f.db, scheduler: { async runAt() {}, async runAfter() {} } };
  const rows = () => f.tables.pending_messages!.map((m) => [m.conversation_id, m.content, m.status]);
  return {
    host, first, second, ctx, rows, tables: f.tables,
    /** What recovery and "continue all" both run. */
    continueAll: () => insertSwitchCommands(ctx, USER, { blocked: [first, second], online: [], primary: undefined, continueBlocked: true, now: f.now }),
    say: (conv: any, content: string) => enqueuePendingMessage(ctx, conv, USER, { content, human: true }),
    reserve: (purpose: string) => performSetDeviceReservation(ctx, USER, "host", purpose),
    /** Whether the server's own looks, or the scan a reservation change asks for, wake the host. */
    woken: async () => {
      await reconcileCloudWakes(ctx);
      await (recoverPending as any)._handler(ctx, { ownerUserId: USER, deviceId: "host", lifted: true });
      return wakeDevicesFor([host], Date.now()).length > 0;
    },
  };
}

test("a waiting continue is parked when its machine becomes records, the session says why, and it goes on when that ends", async () => {
  const w = world();
  await w.continueAll();
  expect(w.rows()).toEqual([[w.first._id, "continue", "pending"], [w.second._id, "continue", "pending"]]);
  await w.reserve("records");
  expect(w.rows().map((r) => r[2])).toEqual(["held", "held"]);
  expect([w.first.session_error, w.first.has_pending_messages]).toEqual([RECORDS_KEPT_NOTE, false]);
  expect(await w.woken()).toBe(false);

  await w.reserve("");
  expect(w.rows().map((r) => r[2])).toEqual(["pending", "pending"]);
  expect([w.first.session_error, w.first.has_pending_messages]).toEqual([undefined, true]);
  expect(await w.woken()).toBe(true);
});

test("back to off, it waits for the machine again and does not wake it", async () => {
  const w = world();
  await w.continueAll();
  await w.reserve("records");
  await w.reserve("off");
  expect(w.rows().map((r) => r[2])).toEqual(["pending", "pending"]);
  expect(await w.woken()).toBe(false);
});

test("a message a person typed still wakes it, the word continue included", async () => {
  const w = world();
  await w.say(w.first, "continue");
  await w.reserve("records");
  expect(w.rows()).toEqual([[w.first._id, "continue", "pending"]]);
  expect(await w.woken()).toBe(true);
});

test("a person's message to a session whose continue is parked goes through in its place", async () => {
  const w = world();
  await w.continueAll();
  await w.reserve("records");
  await w.say(w.first, "please go on with the second part");
  expect(w.rows()).toEqual([[w.first._id, "continue", "cancelled"], [w.second._id, "continue", "held"], [w.first._id, "please go on with the second part", "pending"]]);
  await w.reserve("");
  expect(w.rows().map((r) => r[2])).toEqual(["cancelled", "pending", "pending"]);
});

test("a parked continue does not come back to a session killed since, or held to its brief", async () => {
  for (const since of [{ inbox_killed_at: 5 }, { one_brief: true }]) {
    const w = world();
    await w.continueAll();
    await w.reserve("records");
    Object.assign(w.first, since);
    await w.reserve("");
    expect(w.rows().map((r) => [r[0], r[2]])).toEqual([[w.first._id, "cancelled"], [w.second._id, "pending"]]);
  }
});

test("a continue whose session has a person's message waiting is over, whichever came first", async () => {
  for (const order of ["before", "after"]) {
    const w = world();
    if (order === "before") await w.say(w.first, "please go on");
    await w.continueAll();
    if (order === "after") await w.say(w.first, "please go on");
    await w.reserve("records");
    const status = (content: string) => w.rows().filter((r) => r[0] === w.first._id && r[1] === content).map((r) => r[2]);
    expect([order, status("please go on"), status("continue")]).toEqual([order, ["pending"], ["cancelled"]]);
  }
});

// A host nobody reserved is asked to start as soon as a message waits for it, so the wake is out before it becomes records.
const woken = (w: ReturnType<typeof world>) => wakeDevicesFor([w.host], Date.now()).length > 0;

test("a wake only the parked continues asked for is taken back, and asked for again when the reservation ends", async () => {
  const w = world("");
  await w.continueAll();
  expect(woken(w)).toBe(true);
  await w.reserve("records");
  expect([woken(w), w.host.wake_requested_at]).toEqual([false, undefined]);
  await w.reserve("");
  expect(woken(w)).toBe(true);
  await w.reserve("records");
  expect(woken(w)).toBe(false);
});

test("a wake other work asked for stays, whichever came first", async () => {
  for (const order of ["before", "after"]) {
    const trigger = world("");
    if (order === "before") await wakeOfflineDevice(trigger.ctx, USER, "host");
    await trigger.continueAll();
    if (order === "after") await wakeOfflineDevice(trigger.ctx, USER, "host");
    await trigger.reserve("records");
    expect([order, trigger.rows().map((r) => r[2]), woken(trigger)]).toEqual([order, ["held", "held"], true]);

    const person = world("");
    if (order === "before") await person.say(person.second, "please go on");
    await person.continueAll();
    if (order === "after") await person.say(person.second, "please go on");
    await person.reserve("records");
    expect([order, woken(person)]).toEqual([order, true]);
  }
});

test("a continue from before the recovery mark is known by its id, never by its words", async () => {
  const w = world();
  const row = (client_id: string, extra = {}) => ({
    _id: `pending_${client_id}`, conversation_id: w.first._id, from_user_id: USER, owner_user_id: USER, target_device_id: "host",
    content: "continue", status: "pending", created_at: 1, retry_count: 0, client_id, ...extra,
  });
  const sent = ["auto-switch-continue-1", "acct-switch-1", "continue-blocked-1", "acct-revive-1", "revive-1"].map((id) => row(id));
  const other = { conversation_id: w.second._id };
  const left = [row("typed-1", other), row("cli-send-1", other), row("continue-blocked-2", { ...other, human: true }), row("continue-blocked-3", { ...other, queued: true })];
  w.tables.pending_messages!.push(...sent, ...left);
  await w.reserve("records");
  expect(sent.map((r) => r.status)).toEqual(sent.map(() => "held"));
  expect(left.map((r) => r.status)).toEqual(left.map(() => "pending"));
});
