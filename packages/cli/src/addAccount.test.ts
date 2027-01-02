import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { accountLaunchInfo, deriveProfileName, invalidateAccountsCache, readActiveCredential, saveProfile } from "./ccAccounts.js";
import { enrollSignedInAccount, newClaudeLoginDir } from "./addAccount.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";

describe("signing in to a further account (sandboxed $HOME, file store)", () => {
  let home: string;
  let dir: string;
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
  const signIn = async (token: string) => {
    const dir = await newClaudeLoginDir();
    fs.writeFileSync(path.join(dir, ".credentials.json"), credFor(token, Date.now() + 3_600_000));
    return dir;
  };
  const leftovers = () => fs.readdirSync(path.join(sandbox.dir, "claude-new-login"));
  const index = () => JSON.parse(fs.readFileSync(path.join(sandbox.dir, "cc-accounts.json"), "utf-8")).profiles;
  const savedToken = (name: string) => JSON.parse(fs.readFileSync(path.join(sandbox.dir, "cc-accounts", `${name}.json`), "utf-8")).credentials.claudeAiOauth.accessToken;

  it("saves it as a profile sessions can launch on and leaves the machine's login alone", async () => {
    login("at-a", "u-a", "a@x.com");
    saveProfile("a");
    const before = readActiveCredential();
    dir = await signIn("at-n");
    expect(await enrollSignedInAccount(dir, { fetchImpl: answers("u-n", "new@x.com") })).toEqual({ name: "new", email: "new@x.com" });
    expect(readActiveCredential()).toBe(before);
    expect(index().new).toMatchObject({ uuid: "u-n", email: "new@x.com" });
    expect(savedToken("new")).toBe("at-n");
    expect(accountLaunchInfo("new")).not.toBeNull();
    expect(leftovers()).toEqual([]);
  });

  it("an account that works here keeps the login it has; one whose login expired gets this one", async () => {
    login("at-a", "u-a", "a@x.com");
    saveProfile("a");
    dir = await signIn("at-a2");
    expect(await enrollSignedInAccount(dir, { fetchImpl: answers("u-a", "a@x.com") })).toMatchObject({ name: "a", already: true });
    expect(savedToken("a")).toBe("at-a");
    const at = path.join(sandbox.dir, "cc-accounts.json");
    const all = JSON.parse(fs.readFileSync(at, "utf-8"));
    all.profiles.a = { ...all.profiles.a, login_expired_at: Date.now(), reserved_for: "reviews" };
    fs.writeFileSync(at, JSON.stringify(all));
    dir = await signIn("at-a3");
    expect(await enrollSignedInAccount(dir, { fetchImpl: answers("u-a", "a@x.com") })).toEqual({ name: "a", email: "a@x.com" });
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
    dir = await signIn("at-n");
    expect(await enrollSignedInAccount(dir, { fetchImpl: answers("u-n", "n@x.com") })).toEqual({ name: "n", email: "n@x.com" });
    expect(index()["pool-n"].pool_share_id).toBe("s1");
  });

  it("a sign-in nobody can name saves nothing and leaves nothing behind", async () => {
    login("at-a", "u-a", "a@x.com");
    saveProfile("a");
    dir = await signIn("at-dead");
    const refused = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(enrollSignedInAccount(dir, { fetchImpl: refused })).rejects.toThrow("401");
    await expect(enrollSignedInAccount(dir)).rejects.toThrow("left no usable login");
    expect(Object.keys(index())).toEqual(["a"]);
    expect(leftovers()).toEqual([]);
  });

  it("becomes the login of a machine that has none, and never of one whose login could not be read", async () => {
    dir = await signIn("at-n");
    expect(await enrollSignedInAccount(dir, { fetchImpl: answers("u-n", "new@x.com") })).toEqual({ name: "new", email: "new@x.com", active: true });
    expect(JSON.parse(readActiveCredential()!).claudeAiOauth.accessToken).toBe("at-n");
    // A login that is there and cannot be read: a directory answers EISDIR, as a refused read would.
    const login = path.join(home, ".claude", ".credentials.json");
    fs.rmSync(login);
    fs.mkdirSync(login);
    dir = await signIn("at-o");
    expect(await enrollSignedInAccount(dir, { fetchImpl: answers("u-o", "other@x.com") })).toEqual({ name: "other", email: "other@x.com" });
    expect(fs.statSync(login).isDirectory()).toBe(true);
  });

  it("a machine login that expired is still a login, and stays", async () => {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), credFor("at-old", Date.now() - 1_000).replace("rt-at-old", ""));
    const before = readActiveCredential();
    dir = await signIn("at-n");
    expect(await enrollSignedInAccount(dir, { fetchImpl: answers("u-n", "new@x.com") })).toEqual({ name: "new", email: "new@x.com" });
    expect(readActiveCredential()).toBe(before);
  });

  it("touches no saved profile, whatever it is called", async () => {
    const name = deriveProfileName("new-account-sign-in@example.com", []);
    login("at-a", "u-a", "new-account-sign-in@example.com");
    saveProfile(name);
    dir = await signIn("at-dead");
    await signIn("at-again");
    expect(leftovers()).toHaveLength(1);
    await expect(enrollSignedInAccount(dir)).rejects.toThrow("left no usable login");
    expect(savedToken(name)).toBe("at-a");
    expect(accountLaunchInfo(name)).not.toBeNull();
  });
});
