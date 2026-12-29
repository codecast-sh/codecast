import { expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { autoSwitchCheck } from "./accountSwitch";
import { fixture } from "./accountSwitch.recovery.testkit";
import { reconcileCloudWakes, recoverPending, requestRemoteWake, wakeDevicesFor } from "./cloudWake";
import { performSetDeviceReservation } from "./deviceReservation";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";
import { isOffReservation, isRecordsReservation } from "./deviceRouting";

// Two reservations with a rule each: "off" is never woken by itself, "records"
// lets no session go on over a usage limit. A machine changes from one to the
// other, and each rule holds from then on, the other one ending.

/** A Mac, and a cloud host that is not running, with one session a usage limit stopped and one a message waits for. */
function world(reserved_for: string) {
  const f = fixture();
  const account = { name: "current", email: "current@example.com", token: { expires_at: f.now + 86_400_000 }, usage: { fetched_at: f.now - 1_000, session: { percent: 5, resets_at: f.now + 3_600_000 } } };
  const cc_accounts = { ...f.device.cc_accounts, fleet_store: true, launch_profile: "current", profiles: [account] };
  Object.assign(f.device, { cc_auto_switch: true, cc_accounts });
  const host: any = { ...f.device, _id: "devices_host", device_id: "host", label: "Host", is_remote: true, cc_auto_switch_state: {}, last_seen: 1, reserved_for };
  f.tables.devices.push(host);
  const stopped: any = f.conversation("conversations_stopped", "limit", { cc_account: undefined, owner_device_id: "host" });
  const asked: any = { ...f.conversation("conversations_asked", "limit", { owner_device_id: "host" }), pending_api_error: false, pending_api_error_kind: undefined, has_pending_messages: true };
  f.tables.conversations.push(stopped, asked);
  f.tables.pending_messages.push({ _id: "pending_messages_1", conversation_id: asked._id, status: "pending" } as any);
  const jobs: string[] = [];
  const ctx: any = { db: f.db, scheduler: { async runAt() {}, async runAfter(_delay: number, fn: any) { jobs.push(getFunctionName(fn)); } } };
  return {
    host, stopped, asked, jobs, ctx,
    reserve: (purpose: string, allow?: any) => performSetDeviceReservation(ctx, "users_owner" as any, "host", purpose, allow),
    recover: async () => { for (const d of [undefined, "host"]) await (autoSwitchCheck as any)._handler(ctx, { user_id: "users_owner", ...(d ? { device_id: d } : {}) }); },
    scan: () => (recoverPending as any)._handler(ctx, { ownerUserId: "users_owner", deviceId: "host", lifted: true }),
    /** What recovery sent: a message to the stopped session, or a command. */
    recovered: () => [...f.tables.pending_messages.filter((m) => m.conversation_id === stopped._id), ...f.tables.daemon_commands],
    wakes: () => wakeDevicesFor([host], Date.now()).length,
  };
}

test("no reservation is both", () => {
  for (const reserved_for of ["off", "off: kept for records", "records", "records, switched off"]) expect(isOffReservation({ reserved_for })).not.toBe(isRecordsReservation({ reserved_for }));
});

test("records to off: the note comes off, and neither recovery, a message nor the server's own look wakes it", async () => {
  const w = world("records");
  await w.recover();
  expect(w.stopped.session_error).toBe(RECORDS_KEPT_NOTE);
  await w.reserve("off");
  expect(w.stopped.session_error).toBeUndefined();
  expect(w.jobs).not.toContain("cloudWake:recoverPending");
  await w.recover();
  expect(await requestRemoteWake(w.ctx, w.asked)).toBe(false);
  await reconcileCloudWakes(w.ctx);
  expect(await w.scan()).toBe(false);
  expect(w.recovered()).toEqual([]);
  expect(w.host.wake_requested_at).toBeUndefined();
  expect(w.wakes()).toBe(0);
});

test("off to records: what a person asked for goes on, the session a limit stopped stays and says why", async () => {
  const w = world("off");
  await w.reserve("records", [{ conversation_id: "conversations_stopped" }]);
  expect(w.jobs).toEqual(["cloudWake:recoverPending", "deviceReservation:startParkedSessions", "deviceReservation:sendHeldMoves"]);
  await w.scan();
  expect(w.wakes()).toBe(1);
  w.host.last_seen = Date.now();
  await w.recover();
  expect(w.recovered()).toEqual([]);
  expect(w.stopped.session_error).toBe(RECORDS_KEPT_NOTE);

  // Off again: the list of sessions ends with the records reservation.
  await w.reserve("off");
  expect(w.host.records_allow).toBeUndefined();
});
