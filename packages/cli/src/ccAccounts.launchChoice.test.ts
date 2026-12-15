import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  FLEET_GATE_ACCOUNT,
  invalidateAccountsCache,
  launchAccountPrefix,
  putFleetOn,
  usageCachePath,
  writeAccountToken,
} from "./ccAccounts.js";
import { setRemoteMarkerForTests } from "./remote/device.js";
import { chooseLaunchAccount, usableAgainAt, type LaunchOption } from "@codecast/shared/contracts";

// ct-111027: unattended line hands started on an account at its weekly limit
// while the machine had another with room, and each stopped on its first turn.

const HOUR = 3_600_000;
const now = Date.UTC(2026, 10, 19, 12);
const spentUntil = (at: number) => ({ fetched_at: now - 60_000, session: { percent: 20, resets_at: now + HOUR }, weekly: { percent: 100, resets_at: at } });
const roomy = (percent = 30) => ({ fetched_at: now - 60_000, session: { percent, resets_at: now + HOUR }, weekly: { percent, resets_at: now + 48 * HOUR } });

describe("chooseLaunchAccount", () => {
  const spent: LaunchOption = { name: "spent", email: "spent@x.com", usage: spentUntil(now + 40 * HOUR) };
  const room: LaunchOption = { name: "room", email: "room@x.com", usage: roomy() };

  it("keeps an account with room, without reading the others", () => {
    const choice = chooseLaunchAccount({ natural: room, personPin: false, others: () => { throw new Error("read"); }, now });
    expect(choice).toEqual({ kind: "keep" });
  });

  it("moves a machine-placed launch off a spent account onto one with room", () => {
    const choice = chooseLaunchAccount({ natural: spent, personPin: false, others: () => [room], now });
    expect(choice.kind).toBe("move");
    expect(choice.kind === "move" && choice.to).toBe("room");
    expect(choice.note).toContain(`"spent" is at its limit until ${new Date(now + 40 * HOUR).toISOString()}`);
  });

  it("keeps a person's spent pin and says so", () => {
    const choice = chooseLaunchAccount({ natural: spent, personPin: true, others: () => [room], now });
    expect(choice.kind).toBe("keep");
    expect(choice.note).toContain("asked for by name and is at its limit");
  });

  it("never moves onto a dead login, a refused account or one kept for a job", () => {
    const others: LaunchOption[] = [
      { name: "dead", email: "dead@x.com", usage: roomy(), login_expired_at: 1 },
      { name: "refused", email: "refused@x.com", usage: roomy(), access_refused_at: 1 },
      { name: "reviews", email: "reviews@x.com", usage: roomy(), reserved_for: "reviews" },
    ];
    expect(chooseLaunchAccount({ natural: spent, personPin: false, others: () => others, now })).toMatchObject({ kind: "wait", to: "spent" });
  });

  it("with every account spent, never waits on a dead login, a refused account or one kept for a job, even when it resets first", () => {
    const soon = spentUntil(now + HOUR);
    const others: LaunchOption[] = [
      { name: "dead", email: "dead@x.com", usage: soon, login_expired_at: 1 },
      { name: "refused", email: "refused@x.com", usage: soon, access_refused_at: 1 },
      { name: "reviews", email: "reviews@x.com", usage: soon, reserved_for: "reviews" },
    ];
    expect(chooseLaunchAccount({ natural: spent, personPin: false, others: () => others, now })).toMatchObject({ kind: "wait", to: "spent", resets_at: now + 40 * HOUR });
    // A dead login with a live setup-token can carry sessions, so it can be waited on.
    const minted: LaunchOption = { ...others[0]!, name: "minted", setup_token: { expires_at: now + 24 * HOUR } };
    expect(chooseLaunchAccount({ natural: spent, personPin: false, others: () => [...others, minted], now })).toMatchObject({ kind: "wait", to: "minted" });
  });

  it("with every account spent, runs on the one that resets first", () => {
    const sooner: LaunchOption = { name: "sooner", email: "sooner@x.com", usage: spentUntil(now + 3 * HOUR) };
    const unknown: LaunchOption = { name: "unknown", email: "unknown@x.com", usage: { fetched_at: now, weekly: { percent: 100 } } };
    const choice = chooseLaunchAccount({ natural: spent, personPin: false, others: () => [unknown, sooner], now });
    expect(choice).toMatchObject({ kind: "wait", to: "sooner", resets_at: now + 3 * HOUR });
    expect(choice.note).toContain("every saved account is at its limit");
    // The asked account resetting first stays put.
    const stay = chooseLaunchAccount({ natural: sooner, personPin: false, others: () => [spent], now });
    expect(stay).toMatchObject({ kind: "wait", to: "sooner" });
  });

  it("a spend block counts until it ends", () => {
    expect(usableAgainAt({ fetched_at: now, blocked_until: now + 5 * HOUR }, now)).toBe(now + 5 * HOUR);
    expect(usableAgainAt(spentUntil(now + HOUR), now)).toBe(now + HOUR);
    expect(usableAgainAt(roomy(), now)).toBeUndefined();
  });
});

// The same rule through launchAccountPrefix, against a sandboxed $HOME on the
// file-backed store: the fleet store carries "live", "tok" has a setup-token.
describe("launchAccountPrefix on a spent account (sandboxed $HOME)", () => {
  const TOKEN = "sk-ant-oat01-" + "a".repeat(90);
  let home: string;
  const savedEnv: Record<string, string | undefined> = {};
  const realNow = Date.now();
  const usageFor = (u: Record<string, unknown>) => fs.writeFileSync(usageCachePath(), JSON.stringify({ accounts: u }));
  const spentAt = (at: number) => ({ fetched_at: realNow - 60_000, weekly: { percent: 100, resets_at: at } });
  const room = { fetched_at: realNow - 60_000, weekly: { percent: 10, resets_at: realNow + 48 * HOUR } };

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-launch-choice-"));
    for (const k of ["HOME", "PATH", "CC_ACCOUNTS_FORCE_FILE", "CODECAST_DIR", "CODECAST_CC_FLEET", "CODECAST_REMOTE_DEVICE"]) savedEnv[k] = process.env[k];
    process.env.HOME = home;
    process.env.PATH = path.join(home, "empty-path");
    process.env.CC_ACCOUNTS_FORCE_FILE = "1";
    delete process.env.CODECAST_DIR;
    delete process.env.CODECAST_CC_FLEET;
    process.env.CODECAST_REMOTE_DEVICE = "0";
    setRemoteMarkerForTests(false); // a host's own ~/.codecast/remote-device marker must not decide these
    const cfg = path.join(home, ".codecast");
    fs.mkdirSync(path.join(cfg, "cc-accounts"), { recursive: true });
    fs.writeFileSync(path.join(cfg, "cc-accounts.json"), JSON.stringify({
      profiles: {
        tok: { email: "tok@x.com", uuid: "u-tok", subscription: "max", saved_at: 1 },
        live: { email: "live@x.com", uuid: "u-live", subscription: "max", saved_at: 1 },
      },
    }));
    const login = { claudeAiOauth: { accessToken: "access-live", refreshToken: "r", expiresAt: realNow + 6 * HOUR, scopes: ["user:inference"], subscriptionType: "max" } };
    fs.writeFileSync(path.join(cfg, "cc-accounts", "live.json"), JSON.stringify({ credentials: login, oauthAccount: {}, saved_at: 1 }));
    writeAccountToken("tok", TOKEN);
    invalidateAccountsCache();
    await putFleetOn("live", realNow);
  });

  afterEach(() => {
    setRemoteMarkerForTests(null);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
    invalidateAccountsCache();
  });

  it("a pin the machine kept on a spent account yields to the fleet store's account with room", () => {
    usageFor({ "u-tok": spentAt(realNow + 40 * HOUR), "u-live": room });
    const notes: string[] = [];
    const launch = launchAccountPrefix("tok", (m) => notes.push(m), { pinBy: "machine" });
    expect(launch.account).toBe(FLEET_GATE_ACCOUNT);
    expect(launch.prefix).toContain("cc-fleet.env");
    expect(notes.join("\n")).toContain(`launching on "live", which has room`);
  });

  it("an unpinned launch leaves a spent fleet store for a profile with room", () => {
    usageFor({ "u-live": spentAt(realNow + 40 * HOUR), "u-tok": room });
    const launch = launchAccountPrefix(undefined, () => {});
    expect(launch.account).toBe("tok");
    expect(launch.prefix).toContain("cc-token-tok.env");
    expect(launch.prefix).not.toContain("cc-fleet.env");
  });

  it("a person's --account on a spent account still wins, and the log says it is spent", () => {
    usageFor({ "u-tok": spentAt(realNow + 40 * HOUR), "u-live": room });
    const notes: string[] = [];
    const launch = launchAccountPrefix("tok", (m) => notes.push(m));
    expect(launch.account).toBe("tok");
    expect(launch.prefix).not.toContain("cc-fleet.env");
    expect(notes.join("\n")).toContain(`cc_account "tok" was asked for by name and is at its limit`);
  });

  it("with every account spent, launches on the one that resets first so the session parks until then", () => {
    usageFor({ "u-tok": spentAt(realNow + 3 * HOUR), "u-live": spentAt(realNow + 40 * HOUR) });
    const notes: string[] = [];
    const launch = launchAccountPrefix(undefined, (m) => notes.push(m));
    expect(launch.account).toBe("tok");
    expect(notes.join("\n")).toContain("every saved account is at its limit");
    expect(notes.join("\n")).toContain(new Date(realNow + 3 * HOUR).toISOString());
  });

  it("an account with room launches as before, with nothing logged", () => {
    usageFor({ "u-tok": room, "u-live": room });
    const notes: string[] = [];
    expect(launchAccountPrefix(undefined, (m) => notes.push(m)).account).toBe(FLEET_GATE_ACCOUNT);
    expect(launchAccountPrefix("tok", (m) => notes.push(m), { pinBy: "machine" }).account).toBe("tok");
    expect(notes).toEqual([]);
  });
});
