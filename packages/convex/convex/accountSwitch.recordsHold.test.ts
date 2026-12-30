import { describe, expect, test } from "bun:test";
import { autoSwitchCheck, continueAllBlocked, requestAccountSwitch, sweepStaleApiErrorFlags, switchAheadCheck, throttleContinueCheck } from "./accountSwitch";
import { fixture } from "./accountSwitch.recovery.testkit";
import { performSetDeviceReservation } from "./deviceReservation";
import { shouldSweepStaleFlag } from "./ccAccountsShared";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";
import { performRemoveDevices } from "./devices";
import { deleteDevice } from "./lib/recordsHold";
import { resumeRecovery } from "./lib/hostRecovery";

// Nothing starts by itself on a machine kept for its records, a usage limit
// that ends included: no continue, no restart, no move to another account.

const RECORDS = "records, until the lead lifts it";
const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };

/** A Mac and a cloud host with one session each, both stopped by a limit that has since ended. */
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
    cc_auto_switch_state: {} as any, reserved_for: RECORDS as string | undefined, records_allow: undefined as any, ...host,
  };
  f.tables.devices.push(kept);
  const mac = f.conversation("conversations_mac", "limit", { cc_account: undefined }) as any;
  const held = f.conversation("conversations_held", "limit", { cc_account: undefined, owner_device_id: "kept" }) as any;
  f.tables.conversations.push(mac, held);
  const jobs: Array<{ user_id: string; device_id?: string }> = [];
  const scheduler = { async runAt() {}, async runAfter(_delay: number, _fn: any, args: any) { jobs.push(args); } };
  const ctx = { db: f.db, auth, scheduler };
  const call = (fn: any, args: Record<string, unknown> = {}) => fn._handler(ctx, args);
  const auto = (fn: any, device_id?: string) => call(fn, { user_id: "users_owner", ...(device_id ? { device_id } : {}) });
  /** The sessions something was sent to: a message, or a restart by command. */
  const woken = () => [...new Set([
    ...f.tables.pending_messages.map((m) => m.conversation_id),
    ...f.tables.daemon_commands.flatMap((c) => JSON.parse(c.args).conversation_ids ?? []),
  ])].sort();
  const commandsTo = (device: string) => f.tables.daemon_commands.filter((c) => c.target_device_id === device);
  const spend = (d: any) => { for (const p of d.cc_accounts.profiles) if (p.name === "current") p.usage.session.percent = 100; };
  return { ...f, kept, mac, held, jobs, ctx, call, auto, woken, commandsTo, spend };
}

describe("a machine kept for its records", () => {
  test("a limit that ends wakes the other machines' sessions and leaves its own", async () => {
    const w = world();
    await w.auto(autoSwitchCheck);
    await w.auto(autoSwitchCheck, "kept");
    await w.auto(throttleContinueCheck);
    await w.auto(throttleContinueCheck, "kept");
    expect(w.woken()).toEqual(["conversations_mac"]);
    expect(w.commandsTo("kept")).toEqual([]);
  });
  test("the same without the reservation wakes it", async () => {
    const w = world({ reserved_for: undefined });
    await w.auto(autoSwitchCheck, "kept");
    expect(w.woken()).toEqual(["conversations_held"]);
  });
  test("another reservation goes on with its own work", async () => {
    const w = world({ reserved_for: "Union line" });
    await w.auto(autoSwitchCheck, "kept");
    expect(w.woken()).toEqual(["conversations_held"]);
  });
  test("a host on the laptop's login is left alone too, and so is one that is offline", async () => {
    for (const host of [{ cc_accounts: undefined }, { last_seen: 0 }]) {
      const w = world(host);
      await w.auto(autoSwitchCheck);
      expect(w.woken()).toEqual(["conversations_mac"]);
    }
  });
  test("a spent account moves no machine kept for its records", async () => {
    const w = world();
    w.spend(w.device);
    w.spend(w.kept);
    await w.auto(autoSwitchCheck);
    await w.auto(autoSwitchCheck, "kept");
    await w.auto(switchAheadCheck, "kept");
    expect(w.woken()).toEqual(["conversations_mac"]);
    expect(w.commandsTo("kept")).toEqual([]);
  });
  test("a switch of the whole fleet by hand restarts nothing there and names the machine", async () => {
    const w = world();
    const res = await w.call(requestAccountSwitch, { email: "spare@example.com" });
    expect(w.woken()).toEqual(["conversations_mac"]);
    expect(w.commandsTo("kept")).toEqual([]);
    expect(res).toMatchObject({ kept: 1, kept_ids: ["conversations_held"], kept_on: ["Archive host"] });
  });
  test("a switch picked for that machine is refused and says why", async () => {
    const w = world();
    await expect(w.call(requestAccountSwitch, { email: "spare@example.com", device_id: "kept", continue_blocked: false })).rejects.toThrow("Archive host is kept for its records");
    expect(w.tables.daemon_commands).toEqual([]);
  });
  test("a continue of every stopped session by hand leaves it and names the machine, before and after", async () => {
    const w = world();
    expect(await w.call(continueAllBlocked, { dry_run: true })).toMatchObject({ would_continue: 1, kept: 1, kept_on: ["Archive host"] });
    expect(await w.call(continueAllBlocked)).toMatchObject({ continued: 1, kept: 1, kept_on: ["Archive host"] });
    expect(w.woken()).toEqual(["conversations_mac"]);
  });
});

describe("a session the reservation lets through", () => {
  const allow = (move?: boolean) => ({ records_allow: [{ conversation_id: "conversations_held", ...(move === undefined ? {} : { move }) }] });
  const named = { conversation_ids: ["conversations_held"] };
  test("goes on when a request names it alone", async () => {
    const w = world(allow());
    await w.call(requestAccountSwitch, named);
    expect(w.woken()).toEqual(["conversations_held"]);
  });
  test("without a list, naming it is refused", async () => {
    const w = world();
    await expect(w.call(requestAccountSwitch, named)).rejects.toThrow("so nothing there is continued");
    expect(w.woken()).toEqual([]);
  });
  test("never goes on with the others", async () => {
    const w = world(allow(true));
    await w.auto(autoSwitchCheck);
    await w.auto(autoSwitchCheck, "kept");
    await w.call(continueAllBlocked);
    await w.call(requestAccountSwitch, { email: "spare@example.com" });
    await w.call(requestAccountSwitch, { conversation_ids: ["conversations_mac", "conversations_held"] });
    expect(w.woken()).toEqual(["conversations_mac"]);
  });
  test("moves to another account only when its entry says so", async () => {
    const stays = world(allow());
    await expect(stays.call(requestAccountSwitch, { ...named, email: "spare@example.com" })).rejects.toThrow("so nothing there is moved to another account");
    expect(stays.woken()).toEqual([]);
    const moves = world(allow(true));
    await moves.call(requestAccountSwitch, { ...named, email: "spare@example.com" });
    expect(moves.woken()).toEqual(["conversations_held"]);
    expect(JSON.parse(moves.commandsTo("kept")[0].args).profile).toBe("spare");
  });
});

describe("a trigger's pinned run on a machine kept for its records", () => {
  const pin = { cc_account: "current", cc_pin_fixed: true };
  const named = { conversation_ids: ["conversations_held"] };
  test("counts as kept, not as left on its pin, and nothing wakes it", async () => {
    const w = world();
    Object.assign(w.held, pin);
    Object.assign(w.mac, pin);
    expect(await w.call(continueAllBlocked, { dry_run: true })).toMatchObject({ would_continue: 0, kept: 1, left_pinned: 1 });
    expect(await w.call(requestAccountSwitch, { email: "spare@example.com" })).toMatchObject({ kept_ids: ["conversations_held"], left_pinned_ids: ["conversations_mac"] });
    await w.auto(autoSwitchCheck);
    await w.auto(autoSwitchCheck, "kept");
    await expect(w.call(requestAccountSwitch, named)).rejects.toThrow("so nothing there is continued");
    expect(w.woken()).toEqual([]);
    expect([w.held.cc_pin_fixed, w.mac.cc_pin_fixed]).toEqual([true, true]);
  });
  test("named alone and on the machine's list, it goes on without losing its pin, and loses it only by a move the list allows", async () => {
    const stays = world({ records_allow: [{ conversation_id: "conversations_held" }] });
    Object.assign(stays.held, pin);
    await expect(stays.call(requestAccountSwitch, { ...named, email: "spare@example.com" })).rejects.toThrow("so nothing there is moved to another account");
    await stays.call(requestAccountSwitch, named);
    expect(stays.woken()).toEqual(["conversations_held"]);
    expect(stays.held.cc_pin_fixed).toBe(true);
    const moves = world({ records_allow: [{ conversation_id: "conversations_held", move: true }] });
    Object.assign(moves.held, pin);
    await moves.call(requestAccountSwitch, { ...named, email: "spare@example.com" });
    expect(moves.woken()).toEqual(["conversations_held"]);
    expect(moves.held.cc_pin_fixed).toBe(false);
  });
});

describe("a person's own computer kept for its records", () => {
  /** The Mac is kept; the host runs on its own accounts, or on the login the Mac pushes to it. */
  const laptopKept = (host: Record<string, unknown> = {}) => {
    const w = world({ reserved_for: undefined, ...host });
    Object.assign(w.device, { reserved_for: RECORDS });
    return w;
  };
  test("no pass takes it for the machine that switches, so none reports a switch it did not make", async () => {
    const w = laptopKept();
    w.spend(w.device);
    expect(await w.auto(switchAheadCheck)).not.toMatchObject({ acted: "switch" });
    expect(await w.auto(autoSwitchCheck)).toEqual({ acted: "off" });
    expect((w.device as any).cc_auto_switch_state?.last_action).toBeUndefined();
    expect(w.commandsTo(w.device.device_id)).toEqual([]);
    expect(w.mac).toMatchObject({ pending_api_error: true, session_error: RECORDS_KEPT_NOTE });
  });
  test("a switch by hand that names no machine says why it cannot run", async () => {
    const w = laptopKept();
    w.tables.devices.splice(w.tables.devices.indexOf(w.kept), 1);
    w.tables.conversations.length = 0;
    await expect(w.call(requestAccountSwitch, { profile: "spare", email: "spare@example.com" })).rejects.toThrow("Mac is kept for its records, so its account stays");
  });
});

describe("what the stopped session says", () => {
  test("it keeps its stop reason and says why it stays stopped; an error it shows is not replaced", async () => {
    const w = world();
    const failed = { ...w.held, _id: "conversations_failed", session_error: "Agent crashed" };
    w.tables.conversations.push(failed);
    await w.auto(autoSwitchCheck);
    expect(w.held).toMatchObject({ pending_api_error: true, pending_api_error_kind: "limit", session_error: RECORDS_KEPT_NOTE });
    expect(failed.session_error).toBe("Agent crashed");
    expect(w.mac.session_error).toBeUndefined();
  });
  test("it still says so after the 8 days a stop counts", () => {
    const old = { pending_api_error: true, pending_api_error_at: 1 };
    expect(shouldSweepStaleFlag(old, Date.now())).toBe(true);
    expect(shouldSweepStaleFlag({ ...old, session_error: RECORDS_KEPT_NOTE }, Date.now())).toBe(false);
  });
  test("lifting the reservation takes the note off, and the session goes on the normal way", async () => {
    const w = world({ records_allow: [{ conversation_id: "conversations_mac" }] });
    await w.auto(autoSwitchCheck);
    expect(w.woken()).toEqual(["conversations_mac"]);
    w.jobs.length = 0;
    await performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", "");
    expect(w.held.session_error).toBeUndefined();
    expect(w.kept.records_allow).toBeUndefined();
    expect(w.jobs).toEqual([{ user_id: "users_owner" }]);
    // The person's pass hands the host a pass of its own, as after any stop.
    await w.auto(autoSwitchCheck);
    expect(w.jobs).toContainEqual(expect.objectContaining({ device_id: "kept" }));
    await w.auto(autoSwitchCheck, "kept");
    expect(w.woken()).toEqual(["conversations_held", "conversations_mac"]);
  });
  test("lifted while the machine is offline, its sessions go on once it is back", async () => {
    const w = world();
    await w.auto(autoSwitchCheck);
    const lastSeen = w.now - 3_600_000;
    w.kept.last_seen = lastSeen;
    await performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", "");
    w.jobs.length = 0;
    await w.auto(autoSwitchCheck);
    expect(w.jobs).toEqual([]);
    // Its next beat, with the row as it stood before it.
    await resumeRecovery(w.ctx as any, "users_owner" as any, w.kept as any, Date.now());
    expect(w.jobs).toEqual([expect.objectContaining({ device_id: "kept" })]);
    w.kept.last_seen = Date.now();
    await w.auto(autoSwitchCheck, "kept");
    expect(w.woken()).toContain("conversations_held");
  });
  test("the machine stays on the list while it is reserved; lifted and removed, its sessions no longer give it as the reason", async () => {
    const w = world();
    await w.auto(autoSwitchCheck);
    w.kept.last_seen = w.now - 3_600_000;
    w.held.pending_api_error_at = 1;
    expect(await performRemoveDevices(w.ctx, "users_owner" as any, ["kept"])).toEqual({ removed: [], skipped: [{ device_id: "kept", reason: "reserved" }] });
    expect(w.tables.devices).toContain(w.kept);
    expect(w.held.session_error).toBe(RECORDS_KEPT_NOTE);
    await performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", "");
    expect(w.held.session_error).toBeUndefined();
    expect(await performRemoveDevices(w.ctx, "users_owner" as any, ["kept"])).toMatchObject({ removed: ["kept"] });
    await w.call(sweepStaleApiErrorFlags);
    expect(w.held.pending_api_error).toBe(false);
  });
  test("a row that goes with its reservation (a member taken off a team's machine) ends it for its sessions too", async () => {
    const w = world();
    await w.auto(autoSwitchCheck);
    expect(w.held.session_error).toBe(RECORDS_KEPT_NOTE);
    w.held.pending_api_error_at = 1;
    await deleteDevice(w.ctx as any, "users_owner" as any, "kept", w.kept as any);
    expect(w.held.session_error).toBeUndefined();
    await w.call(sweepStaleApiErrorFlags);
    expect(w.held.pending_api_error).toBe(false);
  });
  test("a page full of kept sessions does not keep the sweep from another person's old stop", async () => {
    const w = world();
    const old = { pending_api_error_at: 1, updated_at: 1 };
    w.tables.conversations.length = 0;
    for (let i = 0; i < 500; i++) w.tables.conversations.push({ ...w.held, ...old, _id: `conversations_kept_${i}`, session_error: RECORDS_KEPT_NOTE });
    const other = { ...w.mac, ...old, updated_at: 2, _id: "conversations_other", user_id: "users_other", owner_device_id: "elsewhere" } as any;
    w.tables.conversations.push(other);
    await w.call(sweepStaleApiErrorFlags);
    for (let job; (job = w.jobs.shift()); ) await w.call(sweepStaleApiErrorFlags, job as any);
    expect(other.pending_api_error).toBe(false);
    expect(w.tables.conversations.filter((c: any) => c.pending_api_error)).toHaveLength(500);
  });
  test("changing the words of the reservation keeps the list and wakes nothing", async () => {
    const list = [{ conversation_id: "conversations_held" }];
    const w = world({ records_allow: list });
    await performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", "records, one more week");
    expect(w.kept).toMatchObject({ reserved_for: "records, one more week", records_allow: list });
    expect(w.jobs).toEqual([]);
  });
  test("the list is set without the words of the reservation, which stay letter for letter", async () => {
    const list = [{ conversation_id: "conversations_held" as any, move: true }];
    const w = world({ reserved_for: "records, until  a (person" });
    expect(await performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", undefined, list)).toEqual({ reserved_for: "records, until  a (person" });
    expect(w.kept).toMatchObject({ reserved_for: "records, until  a (person", records_allow: list });
    await performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", undefined, []);
    expect(w.kept).toMatchObject({ reserved_for: "records, until  a (person", records_allow: [] });
    expect(w.jobs).toEqual([]);
  });
  test("the list takes only sessions that run on that machine", async () => {
    const w = world();
    await expect(performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", RECORDS, [{ conversation_id: "conversations_mac" as any }])).rejects.toThrow("does not run on this machine");
    await expect(performSetDeviceReservation(w.ctx, "users_owner" as any, "kept", "Union line", [{ conversation_id: "conversations_held" as any }])).rejects.toThrow("Only a machine kept for its records");
  });
});
