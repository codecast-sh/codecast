import { describe, expect, test } from "bun:test";
import { requestAccountSwitch } from "./accountSwitch";
import { fixture } from "./accountSwitch.recovery.testkit";

describe("a person's switch across two machines", () => {
  const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
  // One banner press, two machines, two accounts: one request each, in either order.
  const twoMachines = () => {
    const f = fixture();
    const account = (name: string) => ({
      name, email: `${name}@example.com`, token: { expires_at: f.now + 86_400_000 },
      usage: { fetched_at: f.now - 1_000, session: { percent: 5, resets_at: f.now + 3_600_000 } },
    });
    const store = () => ({
      ...f.device.cc_accounts, fleet_store: true, launch_profile: "current",
      profiles: [f.device.cc_accounts.profiles[0], account("ashley"), account("bea"), account("spare")],
    });
    Object.assign(f.device, { cc_auto_switch: true, cc_accounts: store() });
    const linux = { ...f.device, _id: "devices_linux", device_id: "linux", is_remote: true, cc_accounts: store(), cc_auto_switch_state: {} as any };
    f.tables.devices.push(linux);
    const sessions = { mac: f.conversation("conversations_mac", "limit"), linux: f.conversation("conversations_linux", "limit", { owner_device_id: "linux" }) };
    f.tables.conversations.push(sessions.mac, sessions.linux);
    const press = (machine: "mac" | "linux", name?: string) => (requestAccountSwitch as any)._handler({ db: f.db, auth }, {
      ...(name ? { email: `${name}@example.com` } : {}), conversation_ids: [sessions[machine]._id],
    });
    return { ...f, linux, sessions, press };
  };
  for (const order of [["mac", "linux"], ["linux", "mac"]] as const) {
    test(`one press sending each machine to its own account records each its own target (${order[0]} first)`, async () => {
      const f = twoMachines();
      const to = { mac: "ashley", linux: "bea" } as const;
      for (const machine of order) await f.press(machine, to[machine]);
      expect(f.tables.daemon_commands.map((c) => [c.target_device_id, JSON.parse(c.args).profile]).sort()).toEqual([["linux", "bea"], ["mac", "ashley"]]);
      expect(f.device.cc_auto_switch_state).toMatchObject({ last_action: "manual", last_decision: { kind: "switch", target_email: "ashley@example.com" } });
      expect(f.linux.cc_auto_switch_state).toMatchObject({ last_action: "manual", last_decision: { kind: "switch", target_email: "bea@example.com" } });

      // Twenty minutes on, the Mac is on ashley and ashley is spent: recovery moves it.
      const past = f.now - 20 * 60_000;
      Object.assign(f.device.cc_auto_switch_state, { last_action_at: past, others_moved_at: past, attempts: [] });
      f.device.cc_auto_switch_state.last_decision.at = past;
      Object.assign(f.device.cc_accounts, { active_email: "ashley@example.com", launch_profile: "ashley", active_since: past });
      f.device.cc_accounts.profiles.find((p: any) => p.name === "ashley")!.usage.session.percent = 100;
      f.device.cc_accounts.profiles.find((p: any) => p.name === "bea")!.usage.session.percent = 100;
      f.tables.daemon_commands.length = 0;
      expect(await f.run()).toMatchObject({ acted: "switch", profile: "spare" });
      expect(f.tables.daemon_commands).toHaveLength(1);
    });
  }
  test("switching another machine holds the primary's loop back for its cooldown and answers its ask", async () => {
    const f = twoMachines();
    f.device.cc_auto_switch_state = { last_action: "continue", last_action_at: f.now - 3_600_000, last_decision: { kind: "propose", at: f.now - 60_000, target_email: "spare@example.com" } };
    await f.press("linux", "bea");
    expect(f.device.cc_auto_switch_state.last_decision).toBeUndefined();
    // Nothing was done on the Mac, so its park card has no newer action to claim.
    expect(f.device.cc_auto_switch_state.last_action_at).toBe(f.now - 3_600_000);
    expect(await f.run()).toEqual({ acted: "cooldown" });
  });
  // The primary's loop also recovers a second laptop's parks, so its next check
  // could move the session off the account the person just picked for it.
  const secondLaptop = (earlierSwitch: boolean) => {
    const f = twoMachines();
    f.linux.is_remote = false;
    f.sessions.mac.pending_api_error = false;
    const since = f.now - 20 * 60_000;
    Object.assign(f.device.cc_accounts, { active_email: "ashley@example.com", launch_profile: "ashley", active_since: since });
    f.device.cc_accounts.profiles.find((p) => p.name === "ashley")!.usage.session.percent = 100;
    for (const d of [f.device, f.linux]) d.cc_accounts.profiles.find((p) => p.name === "bea")!.usage.session.percent = 60;
    if (earlierSwitch) f.device.cc_auto_switch_state = {
      last_action: "manual", last_action_at: since, last_decision: { kind: "switch", at: since, target_email: "ashley@example.com" },
    };
    return { ...f, since };
  };
  for (const earlierSwitch of [true, false]) {
    test(`a pick for a second laptop stands through the primary's cooldown (${earlierSwitch ? "after an earlier" : "no earlier"} switch on the primary)`, async () => {
      const f = secondLaptop(earlierSwitch);
      const before = f.device.cc_auto_switch_state;
      await f.press("linux", "bea");
      expect(f.tables.daemon_commands.map((c) => [c.target_device_id, JSON.parse(c.args).profile])).toEqual([["linux", "bea"]]);
      // The primary's own switch keeps its target and its time, so its hold runs no longer.
      const { last_action, last_action_at, last_decision } = f.device.cc_auto_switch_state;
      expect({ last_action, last_action_at, last_decision }).toEqual({ last_action: before.last_action, last_action_at: before.last_action_at, last_decision: before.last_decision });

      expect(await f.run()).toEqual({ acted: "cooldown" });
      expect(f.tables.daemon_commands).toHaveLength(1);
      // One check is booked for when the cooldown ends, and by then the loop may act.
      const booked = f.device.cc_auto_switch_state.next_check_at;
      expect(f.scheduled.filter((s) => s.at === booked)).toHaveLength(1);
      expect(booked).toBeGreaterThan(f.now + 3 * 60_000);
      f.device.cc_auto_switch_state.others_moved_at = f.now - 4 * 60_000;
      expect(await f.run()).toMatchObject({ acted: "switch", profile: "spare" });
    });
  }
  test("a session parked on one model's week stays on the account picked for it too", async () => {
    const f = secondLaptop(true);
    const week = (percent: number) => ({ percent, resets_at: f.now + 86_400_000, label: "Fable" });
    for (const p of f.linux.cc_accounts.profiles) Object.assign(p.usage, { weekly_scoped: week(p.name === "spare" ? 5 : p.name === "bea" ? 60 : 100) });
    Object.assign(f.sessions.linux, { model: "claude-fable-5-2", cc_account: undefined });
    f.tables.conversations.push(...["a", "b", "c"].map((id) => f.conversation(`conversations_opus_${id}`, "limit", { pending_api_error: false, model: "claude-opus-5-5" })));
    f.tables.messages = [{ _id: "messages_1", conversation_id: f.sessions.linux._id, role: "assistant", timestamp: f.now - 30_000,
      content: "You've hit your Fable limit · resets Nov 24 at 2am (America/Los_Angeles). /model to switch models." }];
    await f.press("linux", "bea");
    expect(await f.run()).toEqual({ acted: "cooldown" });
    expect(f.tables.daemon_commands).toHaveLength(1);
    expect(f.sessions.linux.cc_account).toBeUndefined();
    // Without the press, the same check moves it: the hold is what kept it.
    f.device.cc_auto_switch_state = {};
    expect(await f.run()).toMatchObject({ acted: "model_pin" });
  });
  for (const order of [["mac", "linux"], ["linux", "mac"]] as const) {
    test(`continuing one machine in place leaves the other's switch on record (${order[0]} first)`, async () => {
      const f = twoMachines();
      for (const machine of order) await f.press(machine, machine === "mac" ? "ashley" : undefined);
      expect(f.device.cc_auto_switch_state.last_decision).toMatchObject({ kind: "switch", target_email: "ashley@example.com" });
      expect(f.linux.cc_auto_switch_state.last_decision).toMatchObject({ kind: "continue" });
    });
  }
  test("a whole-fleet switch the primary is not part of leaves it no account to wait for", async () => {
    const f = twoMachines();
    f.sessions.mac.pending_api_error = false;
    await (requestAccountSwitch as any)._handler({ db: f.db, auth }, { email: "bea@example.com" });
    expect(f.tables.daemon_commands.map((c) => c.target_device_id)).toEqual(["linux"]);
    expect(f.device.cc_auto_switch_state.last_decision).toBeUndefined();
  });
});
