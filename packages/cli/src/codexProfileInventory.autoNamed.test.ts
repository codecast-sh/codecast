// Which saved Codex profiles are named after their own account's email, so an extra server is never sent them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { codexAutoNamedIds } from "./codexProfileInventory.js";
import { codexMachine, type CodexMachine } from "./test-helpers/codexProfileHomes.js";

let machine: CodexMachine;

beforeEach(() => { machine = codexMachine(); });
afterEach(() => machine.restore());

describe("a saved Codex profile named after its account's email", () => {
  test("a legacy org-named profile that the rename skipped is withheld too", () => {
    machine.saveProfile("acme", "jane.doe@acme.example", "acct-a");
    machine.saveProfile("acme-2", "kim@acme.example", "acct-b");
    machine.saveProfile("acme-team", "lee@acme.example", "acct-c");
    expect(codexAutoNamedIds().sort()).toEqual(["acme", "acme-2"]);
  });
});
