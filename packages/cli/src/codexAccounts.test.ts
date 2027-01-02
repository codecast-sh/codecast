import { addCodexLogin } from "./addAccount.js";
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  decodeCodexAuth,
  saveCodexProfile,
  switchCodexAccount,
  reserveCodexProfile,
  activeCodexProfileName,
  enrollCodexLogin,
  autoSaveActiveCodexProfile,
  migrateLegacyCodexProfileNames,
  resnapshotIfActiveCodexFresher,
  refreshCodexUsageSnapshots,
  getCodexAccountsHeartbeatPayload,
  invalidateCodexAccountsCache,
  readProfileIndex,
  readUsageCache,
  profileDir,
  resolveCodexAccount,
  CodexAccountError,
} from "./codexAccounts";

const NOW = Date.parse("2026-07-31T12:00:00Z");

function fakeIdToken(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "RS256" })}.${enc(claims)}.sig`;
}

function authJson(opts: { email?: string; accountId?: string; plan?: string; lastRefresh?: string; tokens?: boolean } = {}): string {
  const { email = "dev@almostcandid.com", accountId = "acct-1", plan = "pro", lastRefresh = "2026-07-30T00:00:00Z", tokens = true } = opts;
  return JSON.stringify({
    auth_mode: tokens ? "chatgpt" : "apikey",
    OPENAI_API_KEY: tokens ? null : "sk-test",
    tokens: tokens
      ? {
          id_token: fakeIdToken({ email, "https://api.openai.com/auth": { chatgpt_plan_type: plan } }),
          access_token: "at-1",
          refresh_token: "rt-1",
          account_id: accountId,
        }
      : undefined,
    last_refresh: lastRefresh,
  });
}

// camelCase account/rateLimits/read result (the app-server wire shape).
function rpcResult(weeklyPercent: number, plan = "pro"): any {
  return {
    rateLimits: {
      limitId: "codex",
      planType: plan,
      primary: { usedPercent: weeklyPercent, windowDurationMins: 10080, resetsAt: 1786011679 },
    },
    rateLimitResetCredits: { availableCount: 1 },
  };
}

describe("codexAccounts", () => {
  let tmp: string;
  const origEnv: Record<string, string | undefined> = {};

  function writeActiveAuth(content: string) {
    const dir = path.join(tmp, "codex");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "auth.json"), content);
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-accounts-test-"));
    for (const k of ["CODECAST_CODEX_HOME", "CODECAST_DIR"]) origEnv[k] = process.env[k];
    process.env.CODECAST_CODEX_HOME = path.join(tmp, "codex");
    process.env.CODECAST_DIR = path.join(tmp, "codecast");
    invalidateCodexAccountsCache();
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("decodeCodexAuth", () => {
    it("extracts email, plan, account id, and last_refresh", () => {
      const s = decodeCodexAuth(authJson());
      expect(s.email).toBe("dev@almostcandid.com");
      expect(s.plan).toBe("pro");
      expect(s.account_id).toBe("acct-1");
      expect(s.last_refresh).toBe(Date.parse("2026-07-30T00:00:00Z"));
      expect(s.usable).toBe(true);
    });

    it("marks API-key-only and malformed blobs unusable", () => {
      expect(decodeCodexAuth(authJson({ tokens: false })).usable).toBe(false);
      expect(decodeCodexAuth("not json").usable).toBe(false);
      expect(decodeCodexAuth(null).usable).toBe(false);
    });
  });

  it("enrolls a separate login without touching the active one", () => {
    writeActiveAuth(authJson());
    autoSaveActiveCodexProfile();
    expect(() => enrollCodexLogin(authJson())).toThrow("already active");
    const other = authJson({ email: "other@example.org", accountId: "acct-2" });
    const name = enrollCodexLogin(other);
    expect(enrollCodexLogin(other)).toBe(name);
    expect(resolveCodexAccount(name).active).toBe(false);
    expect(resolveCodexAccount().account).toBe("acct-1");
    expect(Object.keys(readProfileIndex().profiles)).toHaveLength(2);
  });

  it("adds an account beside the active one, says when it was here, and gives a machine without one its login", () => {
    const first = authJson({ email: "first@example.org" });
    const second = authJson({ email: "other@example.org", accountId: "acct-2" });
    expect(addCodexLogin(first)).toEqual({ name: "first", email: "first@example.org" });
    expect(activeCodexProfileName()).toBe("first");
    expect(addCodexLogin(first)).toEqual({ name: "first", email: "first@example.org", already: true });
    expect(addCodexLogin(second)).toEqual({ name: "other", email: "other@example.org" });
    expect(addCodexLogin(second)).toMatchObject({ name: "other", already: true });
    expect(activeCodexProfileName()).toBe("first");
  });

  it("moves the live login, preserves the outgoing rotation and rejects stale commands", () => {
    const first = authJson({ email: "first@example.org" });
    const second = authJson({ email: "other@example.org", accountId: "acct-2" });
    writeActiveAuth(first);
    saveCodexProfile("first");
    writeActiveAuth(second);
    saveCodexProfile("second");
    const rotated = second.replace("rt-1", "rt-2");
    writeActiveAuth(rotated);
    const expected = { from: "other@example.org", to: "first@example.org" };
    reserveCodexProfile("first", "reviews");
    expect(() => switchCodexAccount("first", expected)).toThrow("reserved");
    expect(getCodexAccountsHeartbeatPayload()?.profiles[0]?.reserved_for).toBe("reviews");
    reserveCodexProfile("first");
    switchCodexAccount("first", expected);
    expect(getCodexAccountsHeartbeatPayload()?.active_uuid).toBe("acct-1");
    expect(() => switchCodexAccount("first", expected)).toThrow();
    switchCodexAccount("second");
    const live = path.join(tmp, "codex", "auth.json");
    expect(fs.readFileSync(live, "utf8")).toBe(rotated);
    expect(fs.statSync(live).mode & 0o777).toBe(0o600);
    fs.writeFileSync(path.join(profileDir("first"), "auth.json"), second);
    expect(() => switchCodexAccount("first")).toThrow();
    expect(() => switchCodexAccount("../first")).toThrow();
    expect(fs.readFileSync(live, "utf8")).toBe(rotated);
  });

  it("probes each member of a workspace and restarts on a member change", async () => {
    const { codexAuthIdentity } = await import("./codexAuthDecode.js");
    writeActiveAuth(authJson());
    saveCodexProfile("one");
    const before = codexAuthIdentity();
    const other = enrollCodexLogin(authJson({ email: "second@example.org" }));
    await refreshCodexUsageSnapshots({ now: NOW, rpcFetch: async home => rpcResult(home === profileDir(other) ? 5 : 100) });
    expect(resolveCodexAccount(other).usage?.weekly?.percent).toBe(5);
    expect(resolveCodexAccount().usage?.weekly?.percent).toBe(100);
    switchCodexAccount(other);
    expect(codexAuthIdentity()).not.toBe(before);
  });

  it("keeps workspaces with the same email separate", () => {
    writeActiveAuth(authJson());
    saveCodexProfile("one");
    writeActiveAuth(authJson({ accountId: "acct-2" }));
    expect(resolveCodexAccount("one").active).toBe(false);
    expect(autoSaveActiveCodexProfile()?.account_id).toBe("acct-2");
  });

  describe("profiles", () => {
    it("saveCodexProfile snapshots auth.json + index metadata", () => {
      writeActiveAuth(authJson());
      const saved = saveCodexProfile("almostcandid");
      expect(saved.email).toBe("dev@almostcandid.com");
      expect(saved.plan).toBe("pro");
      const stored = fs.readFileSync(path.join(profileDir("almostcandid"), "auth.json"), "utf-8");
      expect(JSON.parse(stored).tokens.account_id).toBe("acct-1");
      expect(readProfileIndex().profiles.almostcandid.account_id).toBe("acct-1");
    });

    it("refuses to save without a usable login", () => {
      writeActiveAuth(authJson({ tokens: false }));
      expect(() => saveCodexProfile("nope")).toThrow(CodexAccountError);
    });

    it("auto-save enrolls once, derives the local-part name, then no-ops", () => {
      writeActiveAuth(authJson());
      expect(autoSaveActiveCodexProfile()?.name).toBe("dev");
      expect(autoSaveActiveCodexProfile()).toBeNull();
    });

    it("migrates legacy domain-derived names, moving the snapshot dir", () => {
      writeActiveAuth(authJson());
      saveCodexProfile("almostcandid"); // old auto-derived name for dev@almostcandid.com
      expect(migrateLegacyCodexProfileNames()).toEqual([{ from: "almostcandid", to: "dev" }]);
      expect(Object.keys(readProfileIndex().profiles)).toEqual(["dev"]);
      expect(fs.existsSync(path.join(profileDir("dev"), "auth.json"))).toBe(true);
      expect(fs.existsSync(profileDir("almostcandid"))).toBe(false);
      // Idempotent, and hand-picked names stay.
      expect(migrateLegacyCodexProfileNames()).toEqual([]);
    });

    it("resnapshot copies the live auth only when it rotated past the stored one", () => {
      writeActiveAuth(authJson({ lastRefresh: "2026-07-30T00:00:00Z" }));
      saveCodexProfile("almostcandid");
      expect(resnapshotIfActiveCodexFresher()).toBeNull(); // in step
      writeActiveAuth(authJson({ lastRefresh: "2026-07-31T00:00:00Z" }));
      expect(resnapshotIfActiveCodexFresher()).toBe("almostcandid");
      const stored = decodeCodexAuth(fs.readFileSync(path.join(profileDir("almostcandid"), "auth.json"), "utf-8"));
      expect(stored.last_refresh).toBe(Date.parse("2026-07-31T00:00:00Z"));
    });
  });

  describe("refreshCodexUsageSnapshots", () => {
    it("probes the active account via the real home, dormant via snapshot dirs, and skips the covered profile", async () => {
      // Dormant profile for a second account.
      writeActiveAuth(authJson({ email: "dev@footage.example", accountId: "acct-2", plan: "plus" }));
      saveCodexProfile("footage");
      // Active login is a different account (auto-enrolled by the refresh).
      writeActiveAuth(authJson());
      const homes: (string | undefined)[] = [];
      const res = await refreshCodexUsageSnapshots({
        now: NOW,
        rpcFetch: async (home) => {
          homes.push(home);
          return rpcResult(home === profileDir("footage") ? 40 : 15);
        },
      });
      expect(res.probed.sort()).toEqual(["active", "footage"]);
      // Active probed via the REAL codex home (never a snapshot copy).
      expect(homes).toContain(process.env.CODECAST_CODEX_HOME);
      expect(homes).toContain(profileDir("footage"));
      expect(homes).toHaveLength(2);
      const cache = readUsageCache();
      expect(cache.accounts["acct-1"].weekly?.percent).toBe(15);
      expect(cache.accounts["acct-2"].weekly?.percent).toBe(40);
      // The refresh auto-enrolled the active login as a profile.
      expect(readProfileIndex().profiles.dev.account_id).toBe("acct-1");
    });

    it("never starts a second app-server in a profile home that has one: the pooled profile is read through its server, the others are probed as before", async () => {
      writeActiveAuth(authJson({ email: "dev@footage.example", accountId: "acct-2", plan: "plus" }));
      saveCodexProfile("footage");
      writeActiveAuth(authJson({ email: "dev@work.com", accountId: "acct-3" }));
      saveCodexProfile("work");
      writeActiveAuth(authJson());
      const probedHomes: (string | undefined)[] = [];
      const asked: string[] = [];
      const res = await refreshCodexUsageSnapshots({
        now: NOW,
        rpcFetch: async (home) => (probedHomes.push(home), rpcResult(15)),
        backendFetch: async () => null,
        pooled: (name) => {
          asked.push(name);
          return name === "work" ? async () => rpcResult(61) : undefined;
        },
      });
      // No process of the probe's own ran in work's home...
      expect(probedHomes).not.toContain(profileDir("work"));
      expect(probedHomes.sort()).toEqual([profileDir("footage"), process.env.CODECAST_CODEX_HOME].sort());
      // ...and its snapshot still updated, from the server that holds the grant.
      expect(res.probed.sort()).toEqual(["active", "footage", "work"]);
      expect(readUsageCache().accounts["acct-3"].weekly?.percent).toBe(61);
      expect(readUsageCache().accounts["acct-2"].weekly?.percent).toBe(15);
      expect(asked).toContain("footage");
      // A pooled server that answers nothing keeps the old snapshot and is reported, never replaced by a probe of its own.
      probedHomes.length = 0;
      const next = await refreshCodexUsageSnapshots({
        now: NOW + 10 * 60_000,
        rpcFetch: async (home) => (probedHomes.push(home), rpcResult(20)),
        backendFetch: async () => null,
        pooled: (name) => (name === "work" ? async () => null : undefined),
      });
      expect(probedHomes).not.toContain(profileDir("work"));
      expect(next.failed.map((f) => f.name)).toEqual(["work"]);
      expect(readUsageCache().accounts["acct-3"].weekly?.percent).toBe(61);
    });

    it("tells its caller the profile store is in step with the login after the resnapshot and before any probe", async () => {
      writeActiveAuth(authJson({ lastRefresh: "2026-07-30T00:00:00Z" }));
      saveCodexProfile("dev");
      // The live login rotated since the snapshot.
      writeActiveAuth(authJson({ lastRefresh: "2026-07-31T00:00:00Z" }));
      const seen: string[] = [];
      await refreshCodexUsageSnapshots({
        now: NOW,
        onLoginSettled: () => {
          seen.push(`settled:${decodeCodexAuth(fs.readFileSync(path.join(profileDir("dev"), "auth.json"), "utf8")).last_refresh}`);
        },
        rpcFetch: async () => (seen.push("probe"), rpcResult(10)),
      });
      expect(seen[0]).toBe(`settled:${Date.parse("2026-07-31T00:00:00Z")}`);
      expect(seen).toContain("probe");
    });

    it("throttles per-account probes within minIntervalMs", async () => {
      writeActiveAuth(authJson());
      let calls = 0;
      const probeOnce = () =>
        refreshCodexUsageSnapshots({ now: NOW, rpcFetch: async () => (calls++, rpcResult(10)) });
      await probeOnce();
      const second = await refreshCodexUsageSnapshots({
        now: NOW + 60_000,
        rpcFetch: async () => (calls++, rpcResult(10)),
      });
      expect(calls).toBe(1);
      expect(second.skipped).toContain("active");
    });

    it("reports a failure (and keeps the old snapshot) when a probe returns nothing", async () => {
      writeActiveAuth(authJson());
      await refreshCodexUsageSnapshots({
        now: NOW,
        rpcFetch: async () => rpcResult(10),
        backendFetch: async () => null,
      });
      const res = await refreshCodexUsageSnapshots({
        now: NOW + 10 * 60_000,
        rpcFetch: async () => null,
        backendFetch: async () => null,
      });
      expect(res.failed.map((f) => f.name)).toContain("active");
      expect(readUsageCache().accounts["acct-1"].weekly?.percent).toBe(10);
    });

    it("still asks the backend for weekly when a session-window cooloff is in effect", async () => {
      writeActiveAuth(authJson());
      await refreshCodexUsageSnapshots({
        now: NOW,
        rpcFetch: async () => rpcResult(80),
        backendFetch: async () => ({ fetched_at: NOW, plan_type: "pro", weekly: { percent: 80, resets_at: 1786011679 * 1000 } }),
      });
      expect(readUsageCache().backend_retries?.["acct-1"]?.reason).toBe("no session window on this plan");
      const homes: string[] = [];
      await refreshCodexUsageSnapshots({
        now: NOW + 10 * 60_000,
        rpcFetch: async () => null,
        backendFetch: async (home) => {
          homes.push(home);
          return { fetched_at: NOW + 10 * 60_000, plan_type: "pro", weekly: { percent: 100, resets_at: 1789829744 * 1000 } };
        },
      });
      expect(homes).toHaveLength(1);
      expect(readUsageCache().accounts["acct-1"].weekly).toEqual({ percent: 100, resets_at: 1789829744 * 1000 });
    });

    it("keeps a previous weekly when RPC misses and logs only have placeholders", async () => {
      writeActiveAuth(authJson());
      await refreshCodexUsageSnapshots({
        now: NOW,
        rpcFetch: async () => rpcResult(80),
        backendFetch: async () => null,
      });
      const dir = path.join(tmp, "codex", "sessions", "2026", "07", "31");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "rollout-dummy.jsonl"),
        JSON.stringify({
          timestamp: "2026-07-31T12:01:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { total_token_usage: { total_tokens: 1000 } },
            rate_limits: {
              primary: { used_percent: 0, window_minutes: 300, resets_at: 0 },
              secondary: { used_percent: 0, window_minutes: 10080, resets_at: 0 },
            },
          },
        }) + "\n",
      );
      await refreshCodexUsageSnapshots({
        now: NOW + 10 * 60_000,
        rpcFetch: async () => null,
        backendFetch: async () => {
          throw new Error("backend down");
        },
      });
      expect(readUsageCache().accounts["acct-1"].weekly?.percent).toBe(80);
    });
  });

  describe("getCodexAccountsHeartbeatPayload", () => {
    it("returns the Claude-inventory shape with plan as subscription and no plan_type inside usage", async () => {
      writeActiveAuth(authJson());
      await refreshCodexUsageSnapshots({ now: NOW, rpcFetch: async () => rpcResult(15, "pro") });
      const payload = getCodexAccountsHeartbeatPayload()!;
      expect(payload.active_email).toBe("dev@almostcandid.com");
      expect(payload.active_uuid).toBe("acct-1");
      expect(payload.profiles).toHaveLength(1);
      const p = payload.profiles[0];
      expect(p.name).toBe("dev");
      expect(p.subscription).toBe("pro"); // RPC's live plan reading
      expect(p.usage?.weekly?.percent).toBe(15);
      expect(p.usage?.reset_credits).toEqual({ available: 1 });
      expect((p.usage as any)?.plan_type).toBeUndefined();
    });

    it("returns null when the machine has no codex state", () => {
      expect(getCodexAccountsHeartbeatPayload()).toBeNull();
    });
  });

  describe("resolveCodexAccount", () => {
    it("reads the ACTIVE account through the real codex home, never a snapshot", async () => {
      writeActiveAuth(authJson());
      saveCodexProfile("dev");
      await refreshCodexUsageSnapshots({ now: NOW, rpcFetch: async () => rpcResult(80, "pro") });
      for (const target of [resolveCodexAccount(), resolveCodexAccount("dev")]) {
        expect(target.name).toBe("dev");
        expect(target.account).toBe("acct-1");
        expect(target.active).toBe(true);
        // The live grant rotates; a copy of it goes stale. Both spellings of
        // "the account I am signed into" must read ~/.codex.
        expect(target.home).toBe(process.env.CODECAST_CODEX_HOME!);
        expect(target.usage?.reset_credits).toEqual({ available: 1 });
      }
    });

    it("reads a DORMANT profile through its own snapshot dir", () => {
      writeActiveAuth(authJson());
      saveCodexProfile("dev");
      writeActiveAuth(authJson({ email: "other@x.com", accountId: "acct-2" }));
      saveCodexProfile("other");
      const target = resolveCodexAccount("dev");
      expect(target.active).toBe(false);
      expect(target.home).toBe(profileDir("dev"));
    });

    it("names what is missing rather than guessing", () => {
      expect(() => resolveCodexAccount("nope")).toThrow(CodexAccountError);
      expect(() => resolveCodexAccount()).toThrow(/No Codex account is signed in/);
    });
  });
});
