import { describe, expect, test } from "bun:test";
import { decideAutoSwitch } from "../ccAccountsShared";
import { rankForMachine } from "@codecast/shared/contracts";
import { keptAccounts, machinesByAccount } from "./accountSpread";

const now = 1_800_000_000_000;
const HOUR = 3600_000;
const usage = (percent: number) => ({ fetched_at: now - 1000, session: { percent, resets_at: now + HOUR }, weekly: { percent: 5, resets_at: now + 90 * HOUR } });
const profile = (name: string, percent?: number) => ({ name, email: `${name}@x.com`, usage: percent === undefined ? undefined : usage(percent) });
const machine = (id: string, on: string, extra: object = {}) => ({
  device_id: id,
  cc_accounts: { fleet_store: true, launch_profile: on, active_since: now - HOUR, profiles: [profile("a"), profile("b"), profile("c")] },
  ...extra,
}) as any;

describe("machines spread over the accounts with room", () => {
  test("nine machines leaving one account do not all take the roomiest", () => {
    const accounts = [profile("spent", 100), profile("a", 10), profile("b", 20), profile("c", 30)];
    const placed: any[] = [];
    for (let i = 0; i < 9; i++) {
      const decision = decideAutoSwitch({
        now, parkedAt: now - 60_000, activeEmail: "spent@x.com", profiles: accounts, attempts: [],
        choice: { machines: machinesByAccount(placed, `m${i}`, now) },
      });
      if (decision.action !== "switch") throw new Error(decision.action);
      // The command is sent; the heartbeat still shows the account it leaves.
      placed.push(machine(`m${i}`, "spent", { cc_auto_switch_state: { last_action: `switch:${decision.profile}`, last_action_at: now } }));
    }
    expect(Object.fromEntries(machinesByAccount(placed, "none", now))).toEqual({ "a@x.com": 3, "b@x.com": 3, "c@x.com": 3 });
  });

  test("a machine does not count itself, and an old move gives way to what it reports", () => {
    const moved = machine("m1", "a", { cc_auto_switch_state: { last_action: "ahead:b", last_action_at: now - HOUR } });
    expect(Object.fromEntries(machinesByAccount([moved, machine("m2", "c")], "m2", now))).toEqual({ "a@x.com": 1 });
  });

  test("room comes before spreading: a nearly spent or unmeasured account waits behind a shared one", () => {
    const order = rankForMachine([profile("a", 30), profile("b", 90), profile("c")], { machines: new Map([["a@x.com", 6]]) }, now);
    expect(order.map((p) => p.name)).toEqual(["a", "b", "c"]);
  });
});

describe("accounts kept for the computers a person sits at", () => {
  const devices = [{ device_id: "mac" }, { device_id: "mac2" }, { device_id: "cloud", is_remote: true }];
  test("only a list with no cloud host on it keeps an account", () => {
    const shares = [
      { email: "Kept@x.com", device_ids: ["mac", "mac2"] },
      { email: "mixed@x.com", device_ids: ["mac", "cloud"] },
      { email: "open@x.com" },
      { email: "team@x.com", team_id: "t", device_ids: ["mac"] },
    ] as any;
    expect([...keptAccounts(shares, devices, "mac")]).toEqual(["kept@x.com"]);
    expect([...keptAccounts(shares, devices, "cloud")]).toEqual([]);
  });
  test("they go first while they have room, and not once nearly spent", () => {
    const kept = new Set(["b@x.com"]);
    expect(rankForMachine([profile("a", 5), profile("b", 60)], { kept }, now)[0].name).toBe("b");
    expect(rankForMachine([profile("a", 5), profile("b", 85)], { kept }, now)[0].name).toBe("a");
  });
});

// Spreading only orders what the machine may already use.
describe("reserved and narrowed accounts stay out of the spreading", () => {
  const spent = profile("spent", 100);
  const pick = (profiles: any[], choice: object) => decideAutoSwitch({
    now, parkedAt: now - 60_000, activeEmail: "spent@x.com", profiles, attempts: [], choice,
  });
  // Six machines on the open account, none on the other.
  const machines = new Map([["open@x.com", 6]]);

  test("an empty reserved account is passed over, even one kept for this machine", () => {
    const reserved = { ...profile("held", 0), reserved_for: "reviews" };
    expect(pick([spent, reserved, profile("open", 60)], { machines, kept: new Set(["held@x.com"]) })).toMatchObject({ action: "switch", profile: "open" });
    expect(pick([spent, reserved], { machines }).action).not.toBe("switch");
  });
  test("an account narrowed to other machines is not in this one's list, so being kept elsewhere adds nothing", () => {
    expect(pick([spent, profile("open", 60)], { machines, kept: new Set(["held@x.com"]) })).toMatchObject({ action: "switch", profile: "open" });
  });
});
