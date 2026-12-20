// `cast server ls` and `cast server share` read the profile inventories in the CLI's own process. That read changes
// nothing on the machine and starts nothing: no file is written (the Claude profile dir ledger), no model refresh
// is started (it can run `opencode`), and it does not wait on a background collection. Nothing here spawns an agent.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetClaudeProfileInventoryForTests } from "../claudeProfileInventory.js";
import { resetCodexProfileInventoryForTests } from "../codexProfileInventory.js";
import { resetOpencodeProfileInventoryForTests, setOpencodeModelsRefresherForTests } from "../opencodeProfileInventory.js";
import { codexMachine, type CodexMachine } from "../test-helpers/codexProfileHomes.js";
import { defaultServersDeps } from "./command.js";
import { shownProfiles } from "./shareOut.js";

let machine: CodexMachine;
let home: string;
let prevHome: string | undefined;
let refreshed: string[][];

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
/** Every file under `dir` with its size and mtime, so a write or a touch shows. */
const tree = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
  const file = path.join(e.parentPath, e.name);
  return `${file}:${fs.statSync(file).size}:${fs.statSync(file).mtimeMs}`;
}).sort();
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 150));

beforeEach(() => {
  machine = codexMachine();
  prevHome = process.env.HOME;
  home = path.join(machine.root, "home");
  process.env.HOME = home;
  resetClaudeProfileInventoryForTests();
  resetCodexProfileInventoryForTests();
  resetOpencodeProfileInventoryForTests();
  refreshed = [];
  setOpencodeModelsRefresherForTests((ids) => { refreshed.push(ids); });
  write(path.join(home, ".claude-go", ".claude.json"), "{}");
  write(path.join(home, ".claude-go", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://llm.corp.example/v1", ANTHROPIC_MODEL: "glm-5" } }));
  machine.saveProfile("work", [["pat", "corp.example"].join("@")].join(""), "acct-1");
  machine.saveProfile("carol", [["carol", "corp.example"].join("@")].join(""), "acct-2");
  fs.mkdirSync(path.join(machine.root, "codecast", "opencode-profiles", "oc-one", "data", "opencode"), { recursive: true });
});

afterEach(() => {
  setOpencodeModelsRefresherForTests(() => {});
  resetClaudeProfileInventoryForTests();
  resetCodexProfileInventoryForTests();
  resetOpencodeProfileInventoryForTests();
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  machine.restore();
});

describe("the CLI's profile read", () => {
  test("it lists every agent's profiles, writes no file and starts no model refresh", async () => {
    const before = tree(machine.root);
    const raw = await defaultServersDeps.profiles!();
    await settle();
    const shown = shownProfiles(raw);
    expect(shown.claude.ids).toEqual(["claude-go"]);
    expect(shown.codex).toEqual({ ids: ["work"], withheld: 1, withheldIds: ["carol"] });
    expect(shown.opencode.ids).toEqual(["oc-one"]);
    expect(tree(machine.root)).toEqual(before);
    expect(fs.existsSync(path.join(machine.root, "codecast", "claude-profile-dirs.json"))).toBe(false);
    expect(refreshed).toEqual([]);
  });

  test("an agent whose profiles cannot be read is absent, not empty, and the others are still read", async () => {
    fs.writeFileSync(path.join(machine.root, "codecast", "codex-accounts.json"), "{ not json");
    const raw = await defaultServersDeps.profiles!();
    expect(raw.codex).toBeUndefined();
    expect(shownProfiles(raw).claude.ids).toEqual(["claude-go"]);
  });
});
