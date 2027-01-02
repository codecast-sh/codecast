import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { accountLaunchInfo, invalidateAccountsCache, profileStoreDir, readActiveCredential, saveProfile } from "./ccAccounts.js";
import { enrollSignedInAccount, NEW_ACCOUNT_STORE } from "./addAccount.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";

describe("signing in to a further account (sandboxed $HOME, file store)", () => {
  let home: string;
  let sandbox: IsolatedCodecastDir;
  const savedEnv: Record<string, string | undefined> = {};
  const credFor = (token: string, expiresAt: number) =>
    JSON.stringify({
      claudeAiOauth: {
        accessToken: token, refreshToken: `rt-${token}`, expiresAt,
        scopes: ["user:inference", "user:profile"], subscriptionType: "max", rateLimitTier: "default_claude_max_20x",
      },
    });
  const login = (token: string, uuid: string, email: string) => {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), credFor(token, Date.now() + 3_600_000));
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: email } }));
    invalidateAccountsCache();
  };
  const storeFile = (name: string) => path.join(profileStoreDir(name), ".credentials.json");

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-add-test-"));
    sandbox = isolateCodecastDir("cc-add-dir-");
    for (const k of ["HOME", "PATH", "CC_ACCOUNTS_FORCE_FILE"]) savedEnv[k] = process.env[k];
    process.env.HOME = home;
    process.env.PATH = path.join(home, "empty-path");
    process.env.CC_ACCOUNTS_FORCE_FILE = "1";
    invalidateAccountsCache();
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    sandbox.restore();
    fs.rmSync(home, { recursive: true, force: true });
    invalidateAccountsCache();
  });

  const answers = (uuid: string, email: string) => (async () =>
    new Response(JSON.stringify({ account: { uuid, email } }), { status: 200 })) as unknown as typeof fetch;
  const signIn = (token: string) => {
    fs.mkdirSync(profileStoreDir(NEW_ACCOUNT_STORE), { recursive: true });
    fs.writeFileSync(storeFile(NEW_ACCOUNT_STORE), credFor(token, Date.now() + 3_600_000));
  };
  const index = () => JSON.parse(fs.readFileSync(path.join(sandbox.dir, "cc-accounts.json"), "utf-8")).profiles;
  const savedToken = (name: string) => JSON.parse(fs.readFileSync(path.join(sandbox.dir, "cc-accounts", `${name}.json`), "utf-8")).credentials.claudeAiOauth.accessToken;

  it("saves it as a profile sessions can launch on and leaves the machine's login alone", async () => {
    login("at-a", "u-a", "a@x.com");
    saveProfile("a");
    const before = readActiveCredential();
    signIn("at-n");
    expect(await enrollSignedInAccount({ fetchImpl: answers("u-n", "new@x.com") })).toEqual({ name: "new", email: "new@x.com" });
    expect(readActiveCredential()).toBe(before);
    expect(index().new).toMatchObject({ uuid: "u-n", email: "new@x.com" });
    expect(savedToken("new")).toBe("at-n");
    expect(accountLaunchInfo("new")).not.toBeNull();
    expect(fs.existsSync(profileStoreDir(NEW_ACCOUNT_STORE))).toBe(false);
    expect(index()[NEW_ACCOUNT_STORE]).toBeUndefined();
  });

  it("an account that works here keeps the login it has; one whose login expired gets this one", async () => {
    login("at-a", "u-a", "a@x.com");
    saveProfile("a");
    signIn("at-a2");
    expect(await enrollSignedInAccount({ fetchImpl: answers("u-a", "a@x.com") })).toMatchObject({ name: "a", already: true });
    expect(savedToken("a")).toBe("at-a");
    const at = path.join(sandbox.dir, "cc-accounts.json");
    const all = JSON.parse(fs.readFileSync(at, "utf-8"));
    all.profiles.a = { ...all.profiles.a, login_expired_at: Date.now(), reserved_for: "reviews" };
    fs.writeFileSync(at, JSON.stringify(all));
    signIn("at-a3");
    expect(await enrollSignedInAccount({ fetchImpl: answers("u-a", "a@x.com") })).toEqual({ name: "a", email: "a@x.com" });
    expect(savedToken("a")).toBe("at-a3");
    expect(index().a.login_expired_at).toBeUndefined();
    expect(index().a.reserved_for).toBe("reviews");
  });

  it("a pooled copy of the same account does not stand in for the person's own login", async () => {
    login("at-a", "u-a", "a@x.com");
    saveProfile("a");
    const at = path.join(sandbox.dir, "cc-accounts.json");
    const all = JSON.parse(fs.readFileSync(at, "utf-8"));
    all.profiles["pool-n"] = { uuid: "u-n", email: "n@x.com", pool_share_id: "s1" };
    fs.writeFileSync(at, JSON.stringify(all));
    signIn("at-n");
    expect(await enrollSignedInAccount({ fetchImpl: answers("u-n", "n@x.com") })).toEqual({ name: "n", email: "n@x.com" });
    expect(index()["pool-n"].pool_share_id).toBe("s1");
  });

  it("a sign-in nobody can name saves nothing and leaves nothing behind", async () => {
    login("at-a", "u-a", "a@x.com");
    saveProfile("a");
    signIn("at-dead");
    const refused = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(enrollSignedInAccount({ fetchImpl: refused })).rejects.toThrow("401");
    await expect(enrollSignedInAccount()).rejects.toThrow("left no usable login");
    expect(Object.keys(index())).toEqual(["a"]);
    expect(fs.existsSync(profileStoreDir(NEW_ACCOUNT_STORE))).toBe(false);
  });
});
