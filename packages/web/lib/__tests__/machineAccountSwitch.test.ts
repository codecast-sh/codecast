import { describe, expect, test } from "bun:test";
import {
  MACHINE_SWITCH_SLOW_MS,
  MACHINE_SWITCH_TIMEOUT_MS,
  humanizeSwitchError,
  machineSwitchBlock,
  machineSwitchPendingCopy,
  machineSwitchSuccessCopy,
  profileIsCurrentLogin,
  profileIsFleetAccount,
  resolveMachineSwitch,
  stripSwitchPrefix,
} from "../machineAccountSwitch";

test("a Codex switch takes effect between turns", () => {
  expect(machineSwitchSuccessCopy("next", "codex").description).toBe("The current Codex turn finishes on the old account. The next turn uses the new account.");
  expect(machineSwitchSuccessCopy("next").description).toBe("New and resumed sessions use it");
});

describe("machineSwitchBlock", () => {
  const base = { isActive: false, thisProfile: "petrosianasho" };

  test("active account cannot switch to itself", () => {
    expect(machineSwitchBlock({ ...base, isActive: true })?.block).toBe("active");
  });

  test("expired login must sign in before a machine switch", () => {
    const blocked = machineSwitchBlock({ ...base, loginExpired: true });
    expect(blocked?.block).toBe("login_expired");
    expect(blocked?.label).toMatch(/sign in again/i);
  });

  test("offline and remote machines cannot switch", () => {
    expect(machineSwitchBlock({ ...base, online: false })?.block).toBe("offline");
    expect(machineSwitchBlock({ ...base, isRemote: true })?.block).toBe("remote");
  });

  test("a live saved account on an online primary can switch", () => {
    expect(machineSwitchBlock({ ...base, online: true })).toBeNull();
  });
});

describe("profileIsCurrentLogin", () => {
  test("matches the saved profile by email", () => {
    expect(profileIsCurrentLogin({ name: "jo", email: "jo@x.com" }, "jo@x.com")).toBe(true);
    expect(profileIsCurrentLogin({ name: "jo", email: "other@x.com" }, "jo@x.com")).toBe(false);
  });

  test("an email-less snapshot matches the current login's local part", () => {
    expect(profileIsCurrentLogin({ name: "pool-extra" }, "pool-extra@example.com")).toBe(true);
    expect(profileIsCurrentLogin({ name: "fresh" }, "pool-extra@example.com")).toBe(false);
  });
});

describe("resolveMachineSwitch", () => {
  const pending = { profile: "petrosianasho", email: "petrosianasho@gmail.com", startedAt: 1_000 };
  const waiting = { pending, activeEmail: "ashotp@gmail.com", now: 1_000 };

  test("no pending switch is idle", () => {
    expect(resolveMachineSwitch({ pending: null, now: 0 }).phase).toBe("idle");
  });

  test("queued command is waiting until the daemon answers", () => {
    expect(resolveMachineSwitch(waiting).phase).toBe("waiting");
    expect(resolveMachineSwitch({ ...waiting, now: 1_000 + MACHINE_SWITCH_SLOW_MS }).phase).toBe("slow");
  });

  test("heartbeat moving to the target is success even before the command row", () => {
    expect(
      resolveMachineSwitch({
        ...waiting,
        activeEmail: "petrosianasho@gmail.com",
      }).phase,
    ).toBe("succeeded");
  });

  test("already on the target (email-less profile, chip labelled from the login) is success, not a wait", () => {
    expect(
      resolveMachineSwitch({
        pending: { profile: "pool-extra", startedAt: 1_000 },
        activeEmail: "pool-extra@example.com",
        now: 1_000,
      }).phase,
    ).toBe("succeeded");
  });

  test("daemon error is the failure the UI must show", () => {
    const res = resolveMachineSwitch({
      ...waiting,
      command: { executed_at: 2_000, error: 'Account switch failed: Profile "petrosianasho" holds an unusable credential (logged-out)' },
    });
    expect(res.phase).toBe("failed");
    expect(res.error).toBe("This saved login no longer works. Sign in again on this account, then switch.");
  });

  test("executed command waits for the active account inventory", () => {
    expect(
      resolveMachineSwitch({
        ...waiting,
        command: { executed_at: 2_000, error: null },
      }).phase,
    ).toBe("confirming");
    expect(resolveMachineSwitch({
      ...waiting,
      command: { executed_at: 2_000 },
      activeEmail: pending.email,
    }).phase).toBe("succeeded");
  });

  test("command errors take precedence over a matching account snapshot", () => {
    expect(resolveMachineSwitch({
      ...waiting,
      activeEmail: pending.email,
      command: { executed_at: 2_000, error: "Account switch failed: access denied" },
    })).toEqual({ phase: "failed", error: "access denied" });
  });

  test("missing confirmation times out without claiming the swap failed", () => {
    const res = resolveMachineSwitch({
      ...waiting,
      command: { executed_at: 2_000 },
      now: pending.startedAt + MACHINE_SWITCH_TIMEOUT_MS,
    });
    expect(res.phase).toBe("failed");
    expect(res.error).toContain("updated login hasn't been confirmed");
  });

  test("timeout names the daemon, not a silent no-op", () => {
    const res = resolveMachineSwitch({
      ...waiting,
      now: 1_000 + MACHINE_SWITCH_TIMEOUT_MS,
    });
    expect(res.phase).toBe("failed");
    expect(res.error).toMatch(/didn't confirm/);
    expect(res.error).toContain("may still complete");
  });
});

test("stripSwitchPrefix leaves unrelated errors intact", () => {
  expect(stripSwitchPrefix("That device's daemon is offline")).toBe("That device's daemon is offline");
});

test("humanizeSwitchError keeps a missing-profile error", () => {
  expect(humanizeSwitchError('Account switch failed: No saved profile "x" on this machine')).toContain("No saved profile");
});

test("pending copy distinguishes a slow wait", () => {
  expect(machineSwitchPendingCopy("waiting", "a@x.com")).toBe("Switching to a@x.com…");
  expect(machineSwitchPendingCopy("slow", "a@x.com", "ashot-mbp")).toBe("Still switching on ashot-mbp to a@x.com…");
});

describe("token switch", () => {
  test("a live minted token lifts the expired-login block", () => {
    expect(machineSwitchBlock({ isActive: false, thisProfile: "tok", loginExpired: true, tokenLive: true })).toBeNull();
    expect(machineSwitchBlock({ isActive: false, thisProfile: "tok", loginExpired: true, tokenLive: false })?.block).toBe("login_expired");
    expect(machineSwitchBlock({ isActive: false, thisProfile: "tok", loginExpired: true, tokenLive: true, online: false })?.block).toBe("offline");
  });

  test("the fleet account is the launch profile when one is set, else the keychain login", () => {
    const tok = { name: "tok", email: "tok@x.com" };
    const key = { name: "key", email: "key@x.com" };
    expect(profileIsFleetAccount(tok, { activeEmail: "key@x.com", launchProfile: "tok" })).toBe(true);
    expect(profileIsFleetAccount(key, { activeEmail: "key@x.com", launchProfile: "tok" })).toBe(false);
    expect(profileIsFleetAccount(key, { activeEmail: "key@x.com" })).toBe(true);
    expect(profileIsFleetAccount(tok, { activeEmail: "key@x.com" })).toBe(false);
  });

  test("a token switch succeeds when the machine reports the launch profile, though the login never moves", () => {
    const pending = { profile: "tok", email: "tok@x.com", startedAt: 0 };
    expect(resolveMachineSwitch({ pending, activeEmail: "key@x.com", now: 1_000 }).phase).toBe("waiting");
    expect(resolveMachineSwitch({ pending, activeEmail: "key@x.com", launchProfile: "tok", now: 1_000 }).phase).toBe("succeeded");
    expect(machineSwitchSuccessCopy("tok@x.com").title).toBe("Now on tok@x.com");
  });
});
