import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RECENT_WRITE_MS, createRemover, type FileDeps } from "./temporaryLocalFiles.js";
import type { OpencodeStore } from "./temporaryOpencode.js";

// Every store here is a SQLite file in a temp dir, read by the real code. The `opencode` command is a stub that
// deletes from the machine store the way the real one does, so no agent binary ever runs.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-opencode-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const OC = "ses_1a2b3c4d5e6f7g8h9i0j";
const OLD = Date.now() - 3 * RECENT_WRITE_MS;

let n = 0;
let machine: string;
let profile: string;

function makeStore(file: string, opts: { withParentColumn?: boolean } = {}): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.run(`CREATE TABLE session (id TEXT PRIMARY KEY${opts.withParentColumn === false ? "" : ", parent_id TEXT"}, time_updated INTEGER)`);
  db.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_updated INTEGER)");
  db.run("CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, time_updated INTEGER)");
  db.close();
  return file;
}
function addSession(file: string, id: string, opts: { parent?: string; updated?: number; messageUpdated?: number } = {}): void {
  const db = new Database(file);
  const hasParent = db.query("SELECT 1 FROM pragma_table_info('session') WHERE name = 'parent_id'").get() != null;
  if (hasParent) db.run("INSERT INTO session (id, parent_id, time_updated) VALUES (?, ?, ?)", [id, opts.parent ?? null, opts.updated ?? OLD]);
  else db.run("INSERT INTO session (id, time_updated) VALUES (?, ?)", [id, opts.updated ?? OLD]);
  if (opts.messageUpdated !== undefined) db.run("INSERT INTO message (id, session_id, time_updated) VALUES (?, ?, ?)", [`msg_${id}`, id, opts.messageUpdated]);
  db.close();
}
const has = (file: string, id: string) => {
  const db = new Database(file, { readonly: true });
  try { return db.query("SELECT 1 FROM session WHERE id = ?").get(id) != null; } finally { db.close(); }
};

beforeEach(() => {
  const root = path.join(scratch, `w${n++}`);
  machine = makeStore(path.join(root, "machine", "opencode.db"));
  profile = makeStore(path.join(root, "profile", "opencode.db"));
});

function run(extra: Partial<FileDeps> = {}) {
  const calls: string[][] = [];
  const stores = (): OpencodeStore[] => [{ path: machine, profile: null }, { path: profile, profile: "work" }];
  const deps: FileDeps = {
    claudeConfigDirs: () => [],
    codexHome: () => path.join(scratch, "no-codex"),
    isRunning: () => false,
    isHeld: async () => false,
    opencodeRunning: async () => false,
    opencodeStores: stores,
    // The stub removes the session and its children from the machine store, like `opencode session delete`.
    runAgent: async (command, args) => {
      calls.push([command, ...args]);
      const db = new Database(machine);
      db.run("DELETE FROM session WHERE id = ?", [args[2]]);
      db.close();
      return { code: 0, output: "" };
    },
    ...extra,
  };
  return { calls, remove: () => createRemover(deps).remove(OC) };
}

describe("an OpenCode session of the machine store", () => {
  test("is deleted through the agent's command, and counted deleted only once the row is gone", async () => {
    addSession(machine, OC);
    const { calls, remove } = run();
    expect(await remove()).toEqual([expect.objectContaining({ agent: "opencode", action: "deleted" })]);
    expect(calls).toEqual([["opencode", "session", "delete", OC]]);
    expect(has(machine, OC)).toBe(false);
  });

  test("a command that exits 0 but leaves the row (an unknown id, another store) is not logged as deleted", async () => {
    addSession(machine, OC);
    const { remove } = run({ runAgent: async () => ({ code: 0, output: "" }) });
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("still in the store") })]);
    expect(has(machine, OC)).toBe(true);
  });

  test("a failing command, and one that cannot start, leave the session", async () => {
    addSession(machine, OC);
    expect(await run({ runAgent: async () => ({ code: 1, output: "" }) }).remove()).toEqual([expect.objectContaining({ action: "left" })]);
    const missing = Object.assign(new Error("gone"), { code: "ENOENT" });
    expect(await run({ runAgent: async () => { throw missing; } }).remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("ENOENT") })]);
  });

  test("with no delete command, or no known store, the database is left and the outcome says why", async () => {
    addSession(machine, OC);
    expect(await run({ runAgent: undefined }).remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("one database") })]);
    expect(await run({ opencodeStores: undefined }).remove()).toEqual([expect.objectContaining({ action: "left" })]);
  });

  test("a session no store holds has nothing to delete and the command never runs", async () => {
    const { calls, remove } = run();
    expect(await remove()).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("a session with a child session is left whole, the command would delete the child too", async () => {
    addSession(machine, OC);
    addSession(machine, "ses_child0000000000000000", { parent: OC });
    const { calls, remove } = run();
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("child sessions") })]);
    expect(calls).toEqual([]);
    expect(has(machine, OC)).toBe(true);
  });

  test("a store that is there but cannot be opened is left and logged, not read as holding nothing", async () => {
    fs.rmSync(machine);
    fs.mkdirSync(machine); // exists, and opening it as a database fails at once
    addSession(profile, OC);
    const { calls, remove } = run();
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("could not be read") })]);
    expect(calls).toEqual([]);
    expect(has(profile, OC)).toBe(true);
  });

  test("a store file that does not exist holds nothing, and the others are still read", async () => {
    addSession(machine, OC);
    const { remove } = run({ opencodeStores: () => [{ path: path.join(scratch, "nowhere", "opencode.db"), profile: "gone" }, { path: machine, profile: null }] });
    expect(await remove()).toEqual([expect.objectContaining({ action: "deleted" })]);
  });

  test("a store that cannot say whether it has children is left alone", async () => {
    const old = makeStore(path.join(scratch, `w${n}-old`, "opencode.db"), { withParentColumn: false });
    addSession(old, OC);
    const { calls, remove } = run({ opencodeStores: () => [{ path: old, profile: null }] });
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("could not be read") })]);
    expect(calls).toEqual([]);
  });
});

describe("a profile store is never touched", () => {
  test("a session only in a profile store is left, named by profile", async () => {
    addSession(profile, OC);
    const { calls, remove } = run();
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", target: "opencode profile store work" })]);
    expect(calls).toEqual([]);
    expect(has(profile, OC)).toBe(true);
  });

  test("a copy in both the machine store and a profile store is left, so the command never runs against the wrong one", async () => {
    addSession(machine, OC);
    addSession(profile, OC);
    const { calls, remove } = run();
    expect(await remove()).toEqual([expect.objectContaining({ action: "left" })]);
    expect(calls).toEqual([]);
    expect(has(machine, OC)).toBe(true);
  });
});

describe("a session OpenCode wrote lately is waited on", () => {
  test("a recent message in the store holds it back, a recent session row too, and an old one does not", async () => {
    addSession(machine, OC, { messageUpdated: Date.now() - 1000 });
    const first = run();
    expect(await first.remove()).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(first.calls).toEqual([]);

    const db = new Database(machine);
    db.run("DELETE FROM message");
    db.run("UPDATE session SET time_updated = ?", [Date.now() - 1000]);
    db.close();
    expect(await run().remove()).toEqual([expect.objectContaining({ action: "busy" })]);

    const aged = new Database(machine);
    aged.run("UPDATE session SET time_updated = ?", [OLD]);
    aged.close();
    expect(await run().remove()).toEqual([expect.objectContaining({ action: "deleted" })]);
  });

  test("any opencode process keeps its sessions, since no process carries a session id", async () => {
    addSession(machine, OC);
    const { calls, remove } = run({ opencodeRunning: async () => true });
    expect(await remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("process") })]);
    expect(calls).toEqual([]);
    expect(has(machine, OC)).toBe(true);
    expect(await run().remove()).toEqual([expect.objectContaining({ action: "deleted" })]);
  });

  test("a process that carries the id keeps it too", async () => {
    addSession(machine, OC);
    const { calls, remove } = run({ isRunning: (id) => id === OC });
    expect(await remove()).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(calls).toEqual([]);
  });
});
