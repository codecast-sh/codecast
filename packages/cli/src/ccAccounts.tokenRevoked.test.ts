import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fallbackProfiles } from "@codecast/shared/contracts";
import {
  fleetLoginDead,
  getAccountsHeartbeatPayload,
  invalidateAccountsCache,
  listProfiles,
  maintainFleetStore,
  putFleetOn,
  readFleetState,
  readProfileIndex,
  writeAccountToken,
  writeProfileIndex,
} from "./ccAccounts.js";
import { keptFlags, setAccessRefused } from "./ccProfileFlags.js";
import { refreshUsageSnapshots } from "./ccUsagePoll.js";

const TOKEN = "sk-ant-oat01-" + "a".repeat(90);

describe("a revoked setup-token (sandboxed $HOME)", () => {
  let home: string;
  const savedEnv: Record<string, string | undefined> = {};
  const now = Date.now();

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-revoked-test-"));
    for (const k of ["HOME", "PATH", "CC_ACCOUNTS_FORCE_FILE", "CODECAST_DIR", "CODECAST_CC_FLEET", "CODECAST_REMOTE_DEVICE"]) savedEnv[k] = process.env[k];
    process.env.HOME = home;
    process.env.PATH = path.join(home, "empty-path");
    process.env.CC_ACCOUNTS_FORCE_FILE = "1";
    delete process.env.CODECAST_DIR;
    delete process.env.CODECAST_CC_FLEET;
    process.env.CODECAST_REMOTE_DEVICE = "0";
    const cfg = path.join(home, ".codecast");
    fs.mkdirSync(path.join(cfg, "cc-accounts"), { recursive: true });
    fs.writeFileSync(path.join(cfg, "cc-accounts.json"), JSON.stringify({
      profiles: {
        tok: { email: "tok@x.com", uuid: "u-tok", subscription: "max", saved_at: 1 },
        live: { email: "live@x.com", uuid: "u-live", subscription: "max", saved_at: 1 },
      },
    }));
    const login = { claudeAiOauth: { accessToken: "access-live", refreshToken: "refresh-secret", expiresAt: now + 6 * 3_600_000, scopes: ["user:inference", "user:profile"], subscriptionType: "max" } };
    fs.writeFileSync(path.join(cfg, "cc-accounts", "live.json"), JSON.stringify({ credentials: login, oauthAccount: {}, saved_at: 1 }));
    writeAccountToken("tok", TOKEN);
    invalidateAccountsCache();
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
    invalidateAccountsCache();
  });

  // 2026-12-30: a revoked token kept its account's last reading, the week in
  // it rolled over, and ten machines moved onto it as the emptiest account.
  it("moves the fleet off an account whose setup-token was revoked, until a new token is stored", async () => {
    const index = readProfileIndex();
    index.profiles.tok.login_expired_at = 1;
    writeProfileIndex(index);
    invalidateAccountsCache();
    await putFleetOn("tok", now);
    const usageOk = () => new Response(JSON.stringify({ five_hour: { utilization: 1 }, seven_day: { utilization: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    const revoked = JSON.stringify({ type: "error", error: { type: "authentication_error", message: "OAuth access token has been revoked." } });
    const fetchImpl = (async (_url: string, init: RequestInit) =>
      new Headers(init.headers).get("authorization") === `Bearer ${TOKEN}` ? new Response(revoked, { status: 401 }) : usageOk()) as unknown as typeof fetch;
    await refreshUsageSnapshots({ fetchImpl, now, minIntervalMs: 0 });

    const reported = () => getAccountsHeartbeatPayload()!.profiles.find((p) => p.name === "tok")!;
    expect(reported().setup_token).toBeUndefined();
    expect(reported().login_expired_at).toBeDefined();
    const targets = () => fallbackProfiles(listProfiles().map((p) => ({ ...p, setup_token: { expires_at: now + 86_400_000 } })), undefined, now).map((p) => p.name);
    expect(targets()).not.toContain("tok");
    expect(await maintainFleetStore(now)).toContain(`"tok"'s token was revoked`);
    expect(readFleetState()?.profile).toBe("live");

    // Signing in again renews the login, not the token the machines run on.
    expect(keptFlags(readProfileIndex().profiles.tok).token_revoked).toBe(true);
    setAccessRefused("u-tok", null);
    expect(targets()).not.toContain("tok");

    writeAccountToken("tok", TOKEN);
    expect(targets()).toContain("tok");
    expect(reported().setup_token).toBeDefined();
  });

  // An error that does not say "revoked" proves nothing about the token.
  it("keeps an account whose token probe fails for another reason", async () => {
    const index = readProfileIndex();
    index.profiles.tok.login_expired_at = 1;
    writeProfileIndex(index);
    for (const status of [401, 500]) {
      const fetchImpl = (async () => new Response("{}", { status })) as unknown as typeof fetch;
      await refreshUsageSnapshots({ fetchImpl, now, minIntervalMs: 0 });
      expect(fleetLoginDead("tok", null, now)).toBe(false);
    }
  });
});
