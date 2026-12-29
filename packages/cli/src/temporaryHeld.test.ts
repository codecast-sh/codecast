// The clean-up of deleted temporary sessions on a machine with a never-touch list (workspace/treePolicy.ts): what the
// list covers stays, the session waits, and its files go once the hold is lifted.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { isolateCodecastDirEachTest } from "./test-helpers/codecastDir.js";
import { appendCleanupLog, runTemporaryCleanup, type CleanupDeps } from "./temporaryCleanup.js";
import { HELD_REASON, RECENT_WRITE_MS, type FileDeps } from "./temporaryLocalFiles.js";
import { BUSY_RETRY_MS, forgetTombstoneCache, unhandledDeleted } from "./temporaryTombstones.js";
import { treePolicyFile } from "./workspace/treePolicy.js";

isolateCodecastDirEachTest("temporary-held-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-held-agents-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const CONV = "conv-purged";
const UUID = "bbbbbbbb-0000-4000-8000-000000000001";
const OC = "ses_1a2b3c4d5e6f7g8h9i0j";
const OLD = Date.now() - 2 * RECENT_WRITE_MS;

let n = 0;
let root: string;
let clock: number;
beforeEach(() => {
  root = path.join(scratch, `w${n++}`);
  clock = Date.now();
  forgetTombstoneCache();
});

const setList = (value: unknown) => fs.writeFileSync(treePolicyFile(), typeof value === "string" ? value : JSON.stringify(value));
const lift = () => fs.rmSync(treePolicyFile());

function put(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}\n");
  fs.utimesSync(file, new Date(OLD), new Date(OLD));
  return file;
}
function putStore(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, time_updated INTEGER)");
  db.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_updated INTEGER)");
  db.run("CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, time_updated INTEGER)");
  db.run("INSERT INTO session (id, time_updated) VALUES (?, ?)", [OC, OLD]);
  db.close();
  return file;
}
const inStore = (file: string) => {
  const db = new Database(file, { readonly: true });
  try { return db.query("SELECT 1 FROM session WHERE id = ?").get(OC) != null; } finally { db.close(); }
};
const store = () => path.join(root, "opencode", "opencode.db");

/** One session of each agent: what it puts on disk, whether that is still there, and the slow check that runs before it goes. */
const AGENTS = [
  { agent: "a Claude transcript", id: UUID, put: () => put(path.join(root, ".claude", "projects", "proj", `${UUID}.jsonl`)), there: (f: string) => fs.existsSync(f), slow: "isHeld" },
  { agent: "a Codex rollout", id: UUID, put: () => put(path.join(root, ".codex", "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${UUID}.jsonl`)), there: (f: string) => fs.existsSync(f), slow: "isHeld" },
  { agent: "an OpenCode session", id: OC, put: () => putStore(store()), there: inStore, slow: "opencodeRunning" },
] as const;

/** A machine with the one deleted session. `slow` runs inside the slow check; `ran` names the slow checks and commands that ran. */
function machine(id: string, slow: () => void = () => {}) {
  const ran: string[] = [];
  const lines: string[] = [];
  const check = (name: string) => async () => { ran.push(name); slow(); return false; };
  const files: FileDeps = {
    localConversation: () => ({ conversation: CONV }),
    provenLink: () => "proven",
    claudeConfigDirs: () => [path.join(root, ".claude")],
    codexHome: () => path.join(root, ".codex"),
    isRunning: () => false,
    isHeld: check("isHeld"),
    opencodeRunning: check("opencodeRunning"),
    opencodeStores: () => [{ path: store(), profile: null }],
    // Deletes from the store the way `opencode session delete` does. No agent binary runs.
    runAgent: async (_command, args) => {
      ran.push("delete");
      const db = new Database(store());
      db.run("DELETE FROM session WHERE id = ?", [args[2]!]);
      db.close();
      return { code: 0, output: "" };
    },
  };
  const row = { session_id: id, conversation_id: CONV, deleted_at: 98, expired_at: Date.now(), last_message_at: OLD };
  const deps: CleanupDeps = { signedIn: async () => true, fetchPage: async () => ({ deleted: [row], next: null }), files, log: (line) => lines.push(line), now: () => clock };
  return { ran, lines, run: () => runTemporaryCleanup(deps) };
}

const LISTS: Array<[string, (file: string) => unknown]> = [
  ["a held host", () => ({ hold: { host: "records are being kept" } })],
  ["the path itself held", (file) => ({ hold: { paths: [file] } })],
  ["a folder above it held", (file) => ({ hold: { paths: [{ path: path.dirname(path.dirname(file)), reason: "evidence" }] } })],
  ["a list that cannot be read", () => "{ not json"],
];

describe.each([...AGENTS])("$agent", ({ id, put: create, there, slow }) => {
  test.each(LISTS)("with %s it stays and waits, and goes once the hold is lifted", async (_name, list) => {
    const file = create();
    setList(list(file));
    const m = machine(id);
    expect(await m.run()).toEqual({ refreshed: true, deleted: 0, left: 0, waiting: 1 });
    expect(there(file)).toBe(true);
    expect(m.ran).toEqual([]); // asked before the slow checks
    expect(m.lines).toEqual([expect.stringContaining(HELD_REASON)]);
    expect(unhandledDeleted(clock + BUSY_RETRY_MS)).toEqual([id]);

    // Held for longer: still waiting, never decided for good.
    clock += BUSY_RETRY_MS;
    expect(await m.run()).toMatchObject({ deleted: 0, left: 0, waiting: 1 });

    lift();
    clock += BUSY_RETRY_MS;
    expect(await m.run()).toMatchObject({ deleted: 1, left: 0, waiting: 0 });
    expect(there(file)).toBe(false);
  });

  test("a hold that comes while the slow checks run is seen before anything goes", async () => {
    const file = create();
    const m = machine(id, () => setList({ hold: { paths: [file] } }));
    expect(await m.run()).toMatchObject({ deleted: 0, left: 0, waiting: 1 });
    expect(m.ran).toEqual([slow]);
    expect(there(file)).toBe(true);
  });

  test("a hold on another path changes nothing", async () => {
    const file = create();
    setList({ hold: { paths: [path.join(root, "elsewhere")] } });
    expect(await machine(id).run()).toMatchObject({ deleted: 1, waiting: 0 });
    expect(there(file)).toBe(false);
  });
});

test("a held transcript waits while the same session's rollout, which is not held, goes", async () => {
  const held = AGENTS[0].put();
  const free = AGENTS[1].put();
  setList({ hold: { paths: [held] } });
  expect(await machine(UUID).run()).toMatchObject({ deleted: 1, waiting: 1 });
  expect([fs.existsSync(held), fs.existsSync(free)]).toEqual([true, false]);
});

describe("temporary-cleanup.log", () => {
  const LIMIT = 200 * 1024;
  const log = () => codecastPath("temporary-cleanup.log");
  const full = (mark: string) => fs.writeFileSync(log(), `${mark}\n${"x".repeat(LIMIT)}\n`);

  test.each([["a held host", () => ({ hold: { host: true } })], ["the log held", () => ({ hold: { paths: [log()] } })], ["a list that cannot be read", () => "{ not json"]] as Array<[string, () => unknown]>)("with %s nothing of it is dropped: each full log keeps a number of its own", (_name, list) => {
    setList(list());
    full("first");
    appendCleanupLog("second line");
    full("third");
    appendCleanupLog("fourth line");
    expect(fs.readFileSync(`${log()}.1`, "utf8")).toStartWith("first\n");
    expect(fs.readFileSync(`${log()}.2`, "utf8")).toStartWith("third\n");
    expect(fs.readFileSync(log(), "utf8")).toEndWith("fourth line\n");
    expect(fs.readdirSync(path.dirname(log())).filter((name) => name.startsWith("temporary-cleanup.log")).length).toBe(3);
  });

  test("with no hold its older half is dropped, as before", () => {
    full("first");
    appendCleanupLog("second line");
    expect(fs.readFileSync(log(), "utf8")).not.toContain("first");
    expect(fs.existsSync(`${log()}.1`)).toBe(false);
  });
});
