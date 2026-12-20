// Which saved Codex profiles are named after their own account's email, so an extra server is never sent them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { autoSaveActiveCodexProfile, invalidateCodexAccountsCache, readProfileIndex, saveCodexProfile } from "./codexAccounts.js";
import { codexAutoNamedIds } from "./codexProfileInventory.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";

let machine: CodexMachine;

beforeEach(() => { machine = codexMachine(); });
afterEach(() => machine.restore());

/** The index row as a person editing the file would see it. */
const row = (name: string): Record<string, unknown> => (readProfileIndex().profiles as Record<string, Record<string, unknown>>)[name];

describe("a saved Codex profile named after its account's email", () => {
  test("stays withheld after the same account signs in under another email", () => {
    machine.signIn("jane.doe@oldco.example", "acct-jane");
    expect(autoSaveActiveCodexProfile()?.name).toBe("jane.doe");
    expect(codexAutoNamedIds()).toEqual(["jane.doe"]);
    // The same account, a new address: the re-snapshot rewrites the row's email, so the name no longer derives from it.
    machine.signIn("jdoe@newco.example", "acct-jane");
    saveCodexProfile("jane.doe");
    expect(row("jane.doe").email).toBe("jdoe@newco.example");
    expect(codexAutoNamedIds()).toEqual(["jane.doe"]);
  });

  test("the auto-save records the flag, and a name a person gave carries none", () => {
    machine.signIn("jane.doe@example.test", "acct-jane");
    autoSaveActiveCodexProfile();
    expect(row("jane.doe").auto_named).toBe("jane.doe");
    machine.signIn("kim@example.test", "acct-kim");
    saveCodexProfile("work");
    expect(row("work").auto_named).toBeUndefined();
    expect(codexAutoNamedIds()).toEqual(["jane.doe"]);
  });

  test("a profile saved before the flag existed is still withheld by its derivation, and a hand-picked name is not", () => {
    machine.saveProfile("jane.doe", "jane.doe@example.test", "acct-jane");
    machine.saveProfile("work", "kim@example.test", "acct-kim");
    expect(row("jane.doe").auto_named).toBeUndefined();
    expect(codexAutoNamedIds()).toEqual(["jane.doe"]);
  });

  test("a person who renames it by hand shares it, the mark moving with the row", () => {
    machine.signIn("jane.doe@example.test", "acct-jane");
    autoSaveActiveCodexProfile();
    const indexFile = path.join(machine.root, "codecast", "codex-accounts.json");
    const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
    expect(index.profiles["jane.doe"].auto_named).toBe("jane.doe");
    index.profiles = { "jane-work": index.profiles["jane.doe"] };
    fs.writeFileSync(indexFile, JSON.stringify(index));
    invalidateCodexAccountsCache();
    expect(codexAutoNamedIds()).toEqual([]);
  });

  test("a legacy org-named profile that the rename skipped is withheld too", () => {
    machine.saveProfile("acme", "jane.doe@acme.example", "acct-a");
    machine.saveProfile("acme-2", "kim@acme.example", "acct-b");
    machine.saveProfile("acme-team", "lee@acme.example", "acct-c");
    expect(codexAutoNamedIds().sort()).toEqual(["acme", "acme-2"]);
  });
});
