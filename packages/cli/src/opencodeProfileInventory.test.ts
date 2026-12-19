import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import {
  collectOpencodeProfileInventory,
  collectOpencodeProfiles,
  ensureOpencodeProfileInventoryFresh,
  hashOpencodeProfiles,
  markOpencodeProfileInventorySent,
  opencodeProfileBeat,
  parseJsonc,
  pendingOpencodeProfileInventoryPayload,
  resetOpencodeProfileInventoryForTests,
  setOpencodeModelsRefresherForTests,
} from "./opencodeProfileInventory.js";

let root: string;
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.CODECAST_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-profiles-"));
  pointCodecastDir(root);
  resetOpencodeProfileInventoryForTests();
  setOpencodeModelsRefresherForTests(() => {}); // these tests never run OpenCode
});

afterEach(() => {
  if (previous === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const profilesDir = (): string => path.join(root, "opencode-profiles");
const configFile = (id: string, name = "opencode.json"): string => path.join(profilesDir(), id, "config", "opencode", name);

/** A profile the way a login leaves it: a data dir, and a config dir when `config` is given. */
function profile(id: string, config?: string, name = "opencode.json"): void {
  fs.mkdirSync(path.join(profilesDir(), id, "data", "opencode"), { recursive: true });
  if (config === undefined) return;
  fs.mkdirSync(path.dirname(configFile(id, name)), { recursive: true });
  fs.writeFileSync(configFile(id, name), config);
}

const ids = async (): Promise<string[]> => (await collectOpencodeProfiles()).map((p) => p.id);
const modelsOf = async (id: string): Promise<string[]> => (await collectOpencodeProfiles()).find((p) => p.id === id)!.models.map((m) => m.id);

describe("discovery", () => {
  test("a directory with a data/opencode dir is a profile, and the list is sorted", async () => {
    for (const id of ["kimi", "go", "work.2"]) profile(id);
    expect(await ids()).toEqual(["go", "kimi", "work.2"]);
  });

  test("a symlink, a file, a bad id (uppercase included) and a profile without a data dir are skipped", async () => {
    profile("good");
    profile("real");
    fs.symlinkSync(path.join(profilesDir(), "real"), path.join(profilesDir(), "linked"));
    fs.writeFileSync(path.join(profilesDir(), "plain-file"), "x");
    profile("has space");
    profile(".hidden");
    profile("-lead");
    profile("Mixed-Case");
    fs.mkdirSync(path.join(profilesDir(), "no-opencode", "data"), { recursive: true });
    fs.mkdirSync(path.join(profilesDir(), "config-only", "config", "opencode"), { recursive: true });
    fs.mkdirSync(path.join(profilesDir(), "data-file", "data"), { recursive: true });
    fs.writeFileSync(path.join(profilesDir(), "data-file", "data", "opencode"), "x");
    fs.mkdirSync(path.join(profilesDir(), "data-link", "data"), { recursive: true });
    fs.symlinkSync(path.join(profilesDir(), "real", "data", "opencode"), path.join(profilesDir(), "data-link", "data", "opencode"));
    expect(await ids()).toEqual(["good", "real"]);
  });

  test("at most 16 profiles, the first 16 by name", async () => {
    for (let i = 0; i < 20; i++) profile(`p${String(i).padStart(2, "0")}`);
    const found = await ids();
    expect(found).toHaveLength(16);
    expect(found[0]).toBe("p00");
    expect(found[15]).toBe("p15");
  });

  test("a profile dir outside the codecast config dir is never looked at", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-elsewhere-"));
    try {
      fs.mkdirSync(path.join(other, "opencode-profiles", "stray", "data", "opencode"), { recursive: true });
      expect(await ids()).toEqual([]);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("models from the config", () => {
  test("model, small_model and the provider's model keys", async () => {
    profile("go", JSON.stringify({
      model: "opencode-go/kimi-k2.6",
      small_model: "opencode-go/glm-5",
      provider: { "opencode-go": { models: { "kimi-k2.6": {}, "qwen3": { name: "Qwen" } } }, other: { models: { x: {} } } },
    }));
    expect(await modelsOf("go")).toEqual(["opencode-go/kimi-k2.6", "opencode-go/glm-5", "opencode-go/qwen3", "other/x"]);
  });

  test("opencode.jsonc, with comments, trailing commas and comment markers inside strings", async () => {
    profile("go", `// the model\n{\n  /* pinned */ "model": "p/main", // trailing\n  "provider": {\n    "p": { "models": { "a": {}, "b,}": {}, }, "options": { "note": "see // not a comment, ] /* nor this */", }, },\n  },\n}\n`, "opencode.jsonc");
    expect(await modelsOf("go")).toEqual(["p/main", "p/a"]);
  });

  test("opencode.json wins when both files exist", async () => {
    profile("go", JSON.stringify({ model: "p/from-json" }));
    fs.writeFileSync(configFile("go", "opencode.jsonc"), JSON.stringify({ model: "p/from-jsonc" }));
    expect(await modelsOf("go")).toEqual(["p/from-json"]);
  });

  test("no config, an invalid one, an oversize one and a non-object name no model but keep the profile", async () => {
    profile("none");
    profile("invalid", "{ not json");
    profile("big", JSON.stringify({ model: "p/m", pad: "x".repeat(256 * 1024) }));
    profile("array", JSON.stringify(["p/m"]));
    profile("dirlike", "");
    fs.rmSync(configFile("dirlike"));
    fs.mkdirSync(configFile("dirlike"));
    expect(await ids()).toEqual(["array", "big", "dirlike", "invalid", "none"]);
    for (const id of await ids()) expect(await modelsOf(id)).toEqual([]);
  });

  test("a file just under the cap is read", async () => {
    const config = JSON.stringify({ model: "p/m", pad: "x".repeat(200 * 1024) });
    profile("ok", config);
    expect(await modelsOf("ok")).toEqual(["p/m"]);
  });

  test("an id the contract rejects, a repeat and a non-string are dropped", async () => {
    const url = ["https:", "", "gateway.invalid", "v1"].join("/");
    profile("go", JSON.stringify({ model: url, small_model: 7, provider: { p: { models: { "bad model": {}, "../x": {}, ok: {}, "": {} } }, "bad provider": { models: { y: {} } }, q: { models: ["z"] }, r: "models" } }));
    expect(await modelsOf("go")).toEqual(["p/ok"]);
    profile("dup", JSON.stringify({ model: "p/ok", small_model: "p/ok", provider: { p: { models: { ok: {} } } } }));
    expect(await modelsOf("dup")).toEqual(["p/ok"]);
  });

  test("one profile never lists more than 200 models", async () => {
    const models = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`m-${i}`, {}]));
    profile("big", JSON.stringify({ provider: { p: { models } } }));
    expect(await modelsOf("big")).toHaveLength(200);
  });
});

describe("parseJsonc", () => {
  test("leaves strings whole and drops comments and trailing commas", () => {
    expect(parseJsonc('{ "a": "x // y", /* c */ "b": [1, 2,], // end\n}')).toEqual({ a: "x // y", b: [1, 2] });
    expect(parseJsonc('{ "a": "q\\" // still a string" }')).toEqual({ a: 'q" // still a string' });
  });
});

describe("privacy", () => {
  test("nothing but ids and model ids is in the report or its hash input", async () => {
    // Built at runtime so no key-shaped literal sits in the source.
    const key = ["sk", "live", Buffer.from("opencode-key").toString("hex")].join("-");
    const envRef = `{env:${["OPENCODE", "SECRET", "TOKEN"].join("_")}}`;
    const fileRef = "{file:" + path.join(os.homedir(), ".secret", "token") + "}";
    const baseUrl = ["https:", "", "gateway.invalid", "v1"].join("/");
    profile("go", JSON.stringify({
      model: "gw/main",
      provider: { gw: { npm: "@ai-sdk/openai-compatible", options: { baseURL: baseUrl, apiKey: key, headers: { Authorization: envRef, "X-File": fileRef } }, models: { main: { name: "Main" } } } },
      mcp: { local: { command: ["node", path.join(root, "server.js")] } },
    }));
    const inventory = await collectOpencodeProfileInventory();
    const wire = JSON.stringify(inventory);
    const hashInput = JSON.stringify(inventory.profiles);
    expect(inventory.profiles).toEqual([{ id: "go", models: [{ id: "gw/main" }] }]);
    for (const leak of [key, envRef, fileRef, "gateway.invalid", "apiKey", "baseURL", "openai-compatible", "Authorization", "server.js", root, os.homedir(), "opencode-profiles", "config.json"]) {
      expect(wire).not.toContain(leak);
      expect(hashInput).not.toContain(leak);
    }
    expect(Object.keys(inventory).sort()).toEqual(["can_launch", "collected_at", "hash", "live_profile", "profiles"]);
  });

  test("an unreadable config puts no error text or path anywhere", async () => {
    profile("go", "{ \"apiKey\": \"unterminated");
    const logged: unknown[][] = [];
    const spies = (["log", "error", "warn"] as const).map((m) => spyOn(console, m).mockImplementation((...args: unknown[]) => { logged.push(args); }));
    try {
      const inventory = await collectOpencodeProfileInventory();
      expect(inventory.profiles).toEqual([{ id: "go", models: [] }]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(logged).toEqual([]);
  });

  test("this module starts no process and logs nothing", () => {
    const source = readFileSync(new URL("./opencodeProfileInventory.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/child_process|proc\.js|spawn|exec\(|console\.|log\(/);
  });
});

describe("the report", () => {
  test("this daemon starts sessions under the profiles and reads a session's profile at a launch", async () => {
    profile("go");
    const inventory = await collectOpencodeProfileInventory();
    expect(inventory.can_launch).toBe(true);
    expect(inventory.live_profile).toBe(true);
  });

  test("the hash is the same across runs and follows the profiles and their models", async () => {
    profile("go", JSON.stringify({ model: "p/a" }));
    const first = await collectOpencodeProfileInventory();
    const again = await collectOpencodeProfileInventory();
    expect(again.hash).toBe(first.hash);
    expect(first.hash).toBe(hashOpencodeProfiles(first.profiles));
    expect(first.hash).toMatch(/^[0-9a-f]{16}$/);
    fs.writeFileSync(configFile("go"), JSON.stringify({ model: "p/b" }));
    expect((await collectOpencodeProfileInventory()).hash).not.toBe(first.hash);
    profile("more");
    fs.writeFileSync(configFile("go"), JSON.stringify({ model: "p/a" }));
    expect((await collectOpencodeProfileInventory()).hash).not.toBe(first.hash);
  });

  test("a changed report is attached until sent, then again after the resend floor", async () => {
    profile("go", JSON.stringify({ model: "p/a" }));
    expect(pendingOpencodeProfileInventoryPayload()).toBeUndefined();
    await ensureOpencodeProfileInventoryFresh();
    const first = pendingOpencodeProfileInventoryPayload();
    expect(first?.profiles).toEqual([{ id: "go", models: [{ id: "p/a" }] }]);
    markOpencodeProfileInventorySent(first!);
    expect(pendingOpencodeProfileInventoryPayload()).toBeUndefined();
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now + 61 * 60 * 1000);
    try {
      expect(pendingOpencodeProfileInventoryPayload()?.hash).toBe(first!.hash);
    } finally {
      clock.mockRestore();
    }
  });

  test("a profile that goes away is reported empty once, and an empty report is not resent hourly", async () => {
    profile("go");
    await ensureOpencodeProfileInventoryFresh();
    markOpencodeProfileInventorySent(pendingOpencodeProfileInventoryPayload()!);
    fs.rmSync(profilesDir(), { recursive: true });
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now + 6 * 60 * 1000);
    try {
      await ensureOpencodeProfileInventoryFresh();
      const empty = pendingOpencodeProfileInventoryPayload();
      expect(empty?.profiles).toEqual([]);
      markOpencodeProfileInventorySent(empty!);
      clock.mockReturnValue(now + 2 * 60 * 60 * 1000);
      expect(pendingOpencodeProfileInventoryPayload()).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });
});

describe("a machine with no opencode-profiles dir", () => {
  test("one readdir, no other fs read, no report after the first", async () => {
    const calls: string[] = [];
    const watch = (name: "readdir" | "stat" | "lstat" | "readFile" | "readlink" | "access" | "opendir") =>
      spyOn(fs.promises, name).mockImplementation((async (...args: unknown[]) => { calls.push(`${name}:${String(args[0])}`); throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }) as never);
    const spies = (["readdir", "stat", "lstat", "readFile", "readlink", "access", "opendir"] as const).map(watch);
    const sync = (["readdirSync", "statSync", "lstatSync", "readFileSync", "existsSync"] as const).map((name) =>
      spyOn(fs, name).mockImplementation(((...args: unknown[]) => { calls.push(`${name}:${String(args[0])}`); throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }) as never));
    try {
      await ensureOpencodeProfileInventoryFresh();
      await ensureOpencodeProfileInventoryFresh();
      const first = pendingOpencodeProfileInventoryPayload();
      expect(first?.profiles).toEqual([]);
      markOpencodeProfileInventorySent(first!);
      expect(pendingOpencodeProfileInventoryPayload()).toBeUndefined();
    } finally {
      for (const spy of [...spies, ...sync]) spy.mockRestore();
    }
    expect(calls).toEqual([`readdir:${profilesDir()}`]);
  });
});

describe("the heartbeat wiring", () => {
  const daemonSource = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
  const beat = /async function sendHeartbeat[\s\S]*?\n}\n/.exec(daemonSource)?.[0] ?? "";

  test("the module is imported lazily, never statically", () => {
    expect(daemonSource).not.toMatch(/^import .*opencodeProfileInventory/m);
    expect(daemonSource.match(/opencodeProfileInventory\.js/g)).toHaveLength(1);
    expect(beat).toMatch(/await import\("\.\/opencodeProfileInventory\.js"\)\)\.opencodeProfileBeat\(\)/);
  });

  test("the beat body carries opencode_profiles and the sent mark follows an accepted beat", () => {
    expect(beat).toContain("opencode_profiles: opencodeProfiles.payload,");
    const accepted = beat.indexOf("if (!response.ok)");
    const mark = beat.indexOf("opencodeProfiles.markSent();");
    expect(accepted).toBeGreaterThan(0);
    expect(mark).toBeGreaterThan(accepted);
    expect(beat.indexOf("opencodeProfiles.markSent();", mark + 1)).toBe(-1);
  });

  test("a beat sends the report, marks it once accepted, and sends nothing more until it changes", async () => {
    profile("go", JSON.stringify({ model: "p/a" }));
    await ensureOpencodeProfileInventoryFresh();
    const sent = opencodeProfileBeat();
    expect(sent.payload?.profiles).toEqual([{ id: "go", models: [{ id: "p/a" }] }]);
    // A beat the server rejected is never marked: the next one carries the report again.
    expect(opencodeProfileBeat().payload?.hash).toBe(sent.payload!.hash);
    sent.markSent();
    expect(opencodeProfileBeat().payload).toBeUndefined();
    expect(opencodeProfileBeat().markSent()).toBeUndefined();
  });
});
