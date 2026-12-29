import { expect, test } from "bun:test";
import { fixture } from "./accountSwitch.recovery.testkit";
import { reconcileCloudWakes, recoverPending, wakeDevicesFor } from "./cloudWake";
import { performSetDeviceReservation } from "./deviceReservation";
import { insertSwitchCommands } from "./lib/switchCommands";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";
import { enqueuePendingMessage } from "./pendingMessages";

// "Continue all" pressed while a cloud host is switched off, with no laptop to take the session over, waits as a
// "continue" for that host. When the host becomes one kept for its records, that wait must not start it.

const USER = "users_owner" as any;

/** A cloud host that is switched off, with two sessions a usage limit stopped. */
function world() {
  const f = fixture();
  const host: any = { ...f.device, _id: "devices_host", device_id: "host", label: "Host", is_remote: true, last_seen: 1, reserved_for: "off" };
  f.tables.devices!.splice(0, 1, host);
  const [first, second]: any[] = ["conversations_first", "conversations_second"].map((id) => f.conversation(id, "limit", { owner_device_id: "host" }));
  f.tables.conversations!.push(first, second);
  const ctx: any = { db: f.db, scheduler: { async runAt() {}, async runAfter() {} } };
  const rows = () => f.tables.pending_messages!.map((m) => [m.conversation_id, m.content, m.status]);
  return {
    host, first, second, ctx, rows,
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
