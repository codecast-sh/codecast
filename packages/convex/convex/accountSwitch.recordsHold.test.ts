import { describe, expect, test } from "bun:test";
import { autoSwitchCheck, continueAllBlocked, requestAccountSwitch } from "./accountSwitch";
import { fixture } from "./accountSwitch.recovery.testkit";
import { performSetDeviceReservation } from "./deviceReservation";
import { shouldSweepStaleFlag } from "./ccAccountsShared";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";
import { arriveRefusal, leaveRefusal } from "./lib/machineChange";
import { recordsHold } from "./lib/recordsMachine";

// A reservation for a machine's records keeps deletions and new work off it. It never holds back the sessions
// already there: on 2026-12-30 eleven of them, two roles included, sat stopped on a usage limit while other
// accounts had room, and a person's message to one was answered with the limit.

const RECORDS = "records, until the lead lifts it";
const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };

/** A Mac and a cloud host kept for its records, one session on each, both stopped by a limit that has since ended. */
function world(host: Record<string, unknown> = {}) {
  const f = fixture();
  const account = (name: string, percent: number) => ({
    name, email: `${name}@example.com`, token: { expires_at: f.now + 86_400_000 },
    usage: { fetched_at: f.now - 1_000, session: { percent, resets_at: f.now + 3_600_000 } },
  });
  const store = () => ({ ...f.device.cc_accounts, fleet_store: true, launch_profile: "current", profiles: [account("current", 5), account("spare", 5)] });
  Object.assign(f.device, { label: "Mac", cc_auto_switch: true, cc_accounts: store() });
  const kept = {
    ...f.device, _id: "devices_kept", device_id: "kept", label: "Archive host", is_remote: true, cc_accounts: store(),
    cc_auto_switch_state: {} as any, reserved_for: RECORDS as string | undefined, ...host,
  };
  f.tables.devices.push(kept);
  const mac = f.conversation("conversations_mac", "limit", { cc_account: undefined }) as any;
  const held = f.conversation("conversations_held", "limit", { cc_account: undefined, owner_device_id: "kept" }) as any;
  f.tables.conversations.push(mac, held);
  const scheduler = { async runAt() {}, async runAfter() {} };
  const ctx = { db: f.db, auth, scheduler };
  const call = (fn: any, args: Record<string, unknown> = {}) => fn._handler(ctx, args);
  const auto = (fn: any, device_id?: string) => call(fn, { user_id: "users_owner", ...(device_id ? { device_id } : {}) });
  /** The sessions something was sent to: a message, or a restart by command. */
  const woken = () => [...new Set([
    ...f.tables.pending_messages.map((m) => m.conversation_id),
    ...f.tables.daemon_commands.flatMap((c) => JSON.parse(c.args).conversation_ids ?? []),
  ])].sort();
  const commandsTo = (device: string) => f.tables.daemon_commands.filter((c) => c.target_device_id === device);
  return { ...f, kept, mac, held, ctx, call, auto, woken, commandsTo };
}

describe("the sessions on a machine kept for its records", () => {
  test("go on by themselves when their limit ends", async () => {
    const w = world();
    await w.auto(autoSwitchCheck, "kept");
    expect(w.woken()).toEqual(["conversations_held"]);
    expect(w.held.session_error).toBeUndefined();
  });
  test("move to an account with room when theirs is spent", async () => {
    const w = world();
    for (const p of w.kept.cc_accounts.profiles) if (p.name === "current") p.usage.session.percent = 100;
    await w.auto(autoSwitchCheck, "kept");
    expect(w.commandsTo("kept").map((c) => JSON.parse(c.args).profile)).toEqual(["spare"]);
    expect(w.woken()).toEqual(["conversations_held"]);
  });
  test("go on with the rest when a person continues everything or moves the fleet", async () => {
    const all = world();
    expect(await all.call(continueAllBlocked)).toMatchObject({ continued: 2 });
    expect(all.woken()).toEqual(["conversations_held", "conversations_mac"]);
    const moved = world();
    await moved.call(requestAccountSwitch, { email: "spare@example.com" });
    expect(moved.woken()).toEqual(["conversations_held", "conversations_mac"]);
  });
  test("may leave for another machine, while nothing arrives and no new work starts there", () => {
    const device = { label: "Archive host", reserved_for: RECORDS };
    expect(leaveRefusal(device)).toBeNull();
    expect(arriveRefusal(device)).toContain("is kept for its records");
    expect(recordsHold(device)).toContain("takes no new work");
  });
});

test("a stop marked while the reservation still held sessions back is cleared: by the sweep once it is old, and when the reservation ends", async () => {
  expect(shouldSweepStaleFlag({ pending_api_error: true, pending_api_error_at: 1, session_error: RECORDS_KEPT_NOTE }, Date.now())).toBe(true);
  const w = world();
  w.held.session_error = RECORDS_KEPT_NOTE;
  await performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", "");
  expect(w.held.session_error).toBeUndefined();
  expect(w.kept.reserved_for).toBeUndefined();
});
