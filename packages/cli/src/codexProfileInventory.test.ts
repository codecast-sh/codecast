import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { invalidateCodexAccountsCache, profileDir, saveCodexProfile } from "./codexAccounts.js";
import {
  codexProfileHome,
  collectCodexProfileHomes,
  collectCodexProfileInventory,
  ensureCodexProfileInventoryFresh,
  markCodexProfileInventorySent,
  pendingCodexProfileInventoryPayload,
  resetCodexProfileInventoryForTests,
} from "./codexProfileInventory.js";

let tmp: string;
const saved: Record<string, string | undefined> = {};

// Built at runtime: no token-shaped literal is committed.
function fakeToken(label: string): string {
  return `${label}-${Buffer.from(label).toString("hex")}`;
}

function authJson(email: string, accountId: string): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      id_token: `${enc({ alg: "none" })}.${enc({ email })}.sig`,
      access_token: fakeToken("access"),
      refresh_token: fakeToken("refresh"),
      account_id: accountId,
    },
    last_refresh: "2026-07-30T00:00:00Z",
  });
}

function signIn(email: string, accountId: string): void {
  fs.mkdirSync(process.env.CODECAST_CODEX_HOME!, { recursive: true });
  fs.writeFileSync(path.join(process.env.CODECAST_CODEX_HOME!, "auth.json"), authJson(email, accountId));
  invalidateCodexAccountsCache();
}

/** A saved profile whose account is no longer the signed-in one. */
function savedProfile(name: string, email: string, accountId: string, config?: string): void {
  signIn(email, accountId);
  saveCodexProfile(name);
  if (config !== undefined) fs.writeFileSync(path.join(profileDir(name), "config.toml"), config);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-profile-inventory-"));
  for (const k of ["CODECAST_CODEX_HOME", "CODECAST_DIR"]) saved[k] = process.env[k];
  process.env.CODECAST_CODEX_HOME = path.join(tmp, "codex");
  process.env.CODECAST_DIR = path.join(tmp, "codecast");
  invalidateCodexAccountsCache();
  resetCodexProfileInventoryForTests();
});

afterEach(() => {
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  invalidateCodexAccountsCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("codex profile inventory", () => {
  test("a machine with no saved account reports no profile", async () => {
    expect(await collectCodexProfileHomes()).toEqual([]);
    const inventory = await collectCodexProfileInventory();
    expect(inventory.profiles).toEqual([]);
    expect(inventory.can_launch).toBe(true);
    expect(inventory.live_profile).toBe(true);
  });

  test("saved accounts are the profiles, each with the home it launches under", async () => {
    savedProfile("work", "work@example.test", "acct-work");
    savedProfile("home", "home@example.test", "acct-home");
    // "home" is the signed-in account, so it runs in the machine's own home. "work" is dormant.
    const found = await collectCodexProfileHomes();
    expect(found.map((p) => p.profile.id)).toEqual(["home", "work"]);
    expect(found.find((p) => p.profile.id === "work")!.home).toBe(profileDir("work"));
    expect(found.find((p) => p.profile.id === "home")!.home).toBe(process.env.CODECAST_CODEX_HOME!);
    expect(codexProfileHome("work")).toBe(profileDir("work"));
    expect(codexProfileHome("home")).toBe(process.env.CODECAST_CODEX_HOME!);
  });

  test("a profile whose snapshot lost its login is not launchable and is not reported", async () => {
    savedProfile("work", "work@example.test", "acct-work");
    savedProfile("home", "home@example.test", "acct-home");
    fs.rmSync(path.join(profileDir("work"), "auth.json"));
    expect((await collectCodexProfileHomes()).map((p) => p.profile.id)).toEqual(["home"]);
  });

  test("the model a home's config pins at its top level is the profile's model list", async () => {
    savedProfile("work", "work@example.test", "acct-work", 'model = "gpt-5.5-codex" # pinned\n[profiles.fast]\nmodel = "other"\n');
    savedProfile("home", "home@example.test", "acct-home");
    const byId = new Map((await collectCodexProfileHomes()).map((p) => [p.profile.id, p.profile]));
    expect(byId.get("work")!.models).toEqual([{ id: "gpt-5.5-codex" }]);
    expect(byId.get("home")!.models).toEqual([]);
  });

  test("a model that could carry a credential or an endpoint is not reported", async () => {
    const url = ["https:", "", "gateway.invalid", "v1"].join("/");
    savedProfile("work", "work@example.test", "acct-work", `model = "${url}"\n`);
    savedProfile("home", "home@example.test", "acct-home");
    expect((await collectCodexProfileHomes()).find((p) => p.profile.id === "work")!.profile.models).toEqual([]);
  });

  test("nothing but ids and model ids is in the report", async () => {
    const secret = fakeToken("refresh");
    savedProfile("work", "work@example.test", "acct-work", 'model_provider = "gateway"\nmodel = "gpt-5.5-codex"\n[model_providers.gateway]\nbase_url = "https://gateway.invalid/v1"\n');
    savedProfile("home", "home@example.test", "acct-home");
    const wire = JSON.stringify(await collectCodexProfileInventory());
    for (const leak of [secret, "gateway.invalid", "example.test", "acct-work", tmp, "access", "base_url"]) {
      expect(wire).not.toContain(leak);
    }
  });

  test("the hash follows the profiles and a changed report is attached until sent", async () => {
    savedProfile("work", "work@example.test", "acct-work");
    savedProfile("home", "home@example.test", "acct-home");
    await ensureCodexProfileInventoryFresh();
    const first = pendingCodexProfileInventoryPayload();
    expect(first?.profiles.map((p) => p.id)).toEqual(["home", "work"]);
    markCodexProfileInventorySent(first!.hash);
    expect(pendingCodexProfileInventoryPayload()).toBeUndefined();
  });
});
