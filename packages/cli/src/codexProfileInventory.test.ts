import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { profileDir } from "./codexAccounts.js";
import { codexMachine, fakeToken, type CodexMachine } from "./test-helpers/codexProfileHomes.js";
import {
  codexProfileHome,
  collectCodexProfileHomes,
  collectCodexProfileInventory,
  ensureCodexProfileInventoryFresh,
  onCodexProfileHomes,
  markCodexProfileInventorySent,
  pendingCodexProfileInventoryPayload,
  resetCodexProfileInventoryForTests,
} from "./codexProfileInventory.js";

let machine: CodexMachine;
let tmp: string;

beforeEach(() => {
  machine = codexMachine();
  tmp = machine.root;
  resetCodexProfileInventoryForTests();
});

afterEach(() => machine.restore());

const savedProfile = (name: string, email: string, accountId: string, config?: string): void => machine.saveProfile(name, email, accountId, config);

describe("codex profile inventory", () => {
  test("an unreadable profile index is an error for the homes, and an empty report that no listener hears as 'no profiles'", async () => {
    savedProfile("work", "work@example.test", "acct-work");
    fs.writeFileSync(path.join(tmp, "codecast", "codex-accounts.json"), "{ not json");
    await expect(collectCodexProfileHomes()).rejects.toThrow();
    const heard: number[] = [];
    const stop = onCodexProfileHomes((homes) => heard.push(homes.length));
    try {
      expect((await collectCodexProfileInventory()).profiles).toEqual([]);
    } finally {
      stop();
    }
    expect(heard).toEqual([]);
  });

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
