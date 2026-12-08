import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  accountSwitchRestartReason,
  deviceClaimSettled,
  healedTokenRestartReason,
  previousAccountToClaim,
  readDeviceAccountBearer,
  readDeviceAccountStamp,
  writeDeviceAccountStamp,
} from "./deviceAccount";

describe("device account switch", () => {
  test("a changed user id is a restart, the same id is not", () => {
    expect(accountSwitchRestartReason("dev", "ops")).toMatch(/dev/);
    expect(accountSwitchRestartReason("dev", "dev")).toBeNull();
    expect(accountSwitchRestartReason(null, "ops")).toBeNull();
  });

  test("the stamp names the previous account only when it differs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "device-account-"));
    expect(readDeviceAccountStamp(dir)).toBeNull();
    writeDeviceAccountStamp(dir, "dev");
    expect(readDeviceAccountStamp(dir)).toBe("dev");
    expect(previousAccountToClaim("dev", "ops")).toBe("dev");
    expect(previousAccountToClaim("ops", "ops")).toBeNull();
    expect(fs.statSync(path.join(dir, "device-account.json")).mode & 0o077).toBe(0);
  });

  // F31: the stamp keeps the previous login's token, encrypted, so the claim
  // can prove the machine really was signed in as that account.
  test("the stamp keeps the account's token encrypted and hands back the bearer", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "device-account-"));
    expect(readDeviceAccountBearer(dir)).toBeUndefined();
    writeDeviceAccountStamp(dir, "dev", "plain-secret-token");
    const raw = fs.readFileSync(path.join(dir, "device-account.json"), "utf8");
    expect(raw).not.toContain("plain-secret-token");
    expect(readDeviceAccountStamp(dir)).toBe("dev");
    expect(readDeviceAccountBearer(dir)).toBe("plain-secret-token");
    writeDeviceAccountStamp(dir, "dev");
    expect(readDeviceAccountBearer(dir)).toBeUndefined();
  });

  test("a handover refused for want of proof, still pending, or with more to move is kept", () => {
    expect(deviceClaimSettled({ moved: 0, more: false, needs_proof: true, error: "no proof" })).toBe(false);
    expect(deviceClaimSettled({ moved: 0, more: false, pending: true })).toBe(false);
    expect(deviceClaimSettled({ moved: 100, more: true })).toBe(false);
    expect(deviceClaimSettled(undefined)).toBe(false);
    expect(deviceClaimSettled({ moved: 3, more: false })).toBe(true);
    expect(deviceClaimSettled({ moved: 0, more: false, error: "the two accounts do not share a team" })).toBe(true);
  });
});

describe("healed token restart", () => {
  const HERE = "newdev0000000001";
  test("a daemon still presenting the pre-move token restarts once the heal wrote one bound here", () => {
    expect(healedTokenRestartReason("cxb_old.olddev000000001", `cxb_new.${HERE}`, HERE)).toMatch(/olddev000000001/);
  });
  test("no restart before the heal lands, after it, or for unbound tokens", () => {
    expect(healedTokenRestartReason("cxb_old.olddev000000001", "cxb_old.olddev000000001", HERE)).toBeNull();
    expect(healedTokenRestartReason(`cxb_new.${HERE}`, `cxb_new.${HERE}`, HERE)).toBeNull();
    expect(healedTokenRestartReason("plain", "plain2", HERE)).toBeNull();
    expect(healedTokenRestartReason("cxb_old.olddev000000001", "cxb_other.thirddev00000001", HERE)).toBeNull();
    expect(healedTokenRestartReason(null, `cxb_new.${HERE}`, HERE)).toBeNull();
  });
});
