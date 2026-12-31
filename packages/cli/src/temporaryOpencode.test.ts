import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CLOCK_SKEW_MS, RECENT_WRITE_MS, TRAILING_ROWS_MS, createRemover, type FileDeps, type SessionInfo } from "./temporaryLocalFiles.js";
import type { OpencodeStore } from "./temporaryOpencode.js";

// Every store here is a SQLite file in a temp dir, read by the real code. The `opencode` command is a stub that
// deletes from the machine store the way the real one does, so no agent binary ever runs.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-opencode-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const OC = "ses_1a2b3c4d5e6f7g8h9i0j";
/** The message addSession puts in the session, and the last one the server held. */
const HELD_UUID = `msg_${OC}`;
const OLD = Date.now() - 3 * RECENT_WRITE_MS;

let n = 0;
let machine: string;
let profile: string;

function makeStore(file: string, opts: { withParentColumn?: boolean } = {}): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.run(`CREATE TABLE session (id TEXT PRIMARY KEY${opts.withParentColumn === false ? "" : ", parent_id TEXT"}, time_updated INTEGER)`);
  db.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER)");
  db.run("CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, time_updated INTEGER)");
  db.close();
  return file;
}
function addSession(file: string, id: string, opts: { parent?: string; updated?: number; messageUpdated?: number } = {}): void {
  const db = new Database(file);
  const hasParent = db.query("SELECT 1 FROM pragma_table_info('session') WHERE name = 'parent_id'").get() != null;
  if (hasParent) db.run("INSERT INTO session (id, parent_id, time_updated) VALUES (?, ?, ?)", [id, opts.parent ?? null, opts.updated ?? OLD]);
  else db.run("INSERT INTO session (id, time_updated) VALUES (?, ?)", [id, opts.updated ?? OLD]);
  const at = opts.messageUpdated ?? opts.updated ?? OLD;
  db.run("INSERT OR REPLACE INTO message (id, session_id, time_created, time_updated) VALUES (?, ?, ?, ?)", [`msg_${id}`, id, at, at]);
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

/** The session expired 10 minutes ago: OLD (30 minutes ago) is before the expiry bound, so only the other checks decide. */
const EXPIRED: SessionInfo = { expired_at: Date.now() - RECENT_WRITE_MS, conversation_id: "conv-purged" };
const touch = (file: string, id: string, at: number) => { const db = new Database(file); db.run("UPDATE session SET time_updated = ? WHERE id = ?", [at, id]); db.run("UPDATE message SET time_created = ?, time_updated = ? WHERE id = ?", [at, at, HELD_UUID]); db.close(); };

/** What the tests mean by a tombstone with an expiry: the server holds a last message exactly where the old expiry-less-skew bound sat, unless the test names `last_message_at` itself (undefined included). */
const withLast = (info: SessionInfo): SessionInfo => (info.expired_at !== undefined && !("last_message_at" in info) ? { last_message_uuid: HELD_UUID, ...info, last_message_at: info.expired_at - CLOCK_SKEW_MS - TRAILING_ROWS_MS } : { last_message_uuid: HELD_UUID, ...info });
function run(extra: Partial<FileDeps> = {}, info: SessionInfo = EXPIRED) {
  const calls: string[][] = [];
  const stores = (): OpencodeStore[] => [{ path: machine, profile: null }, { path: profile, profile: "work" }];
  const deps: FileDeps = {
    deletes: () => true,
    localConversation: () => ({ conversation: "conv-purged" }),
    provenLink: () => "proven",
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
  return { calls, remove: () => createRemover(deps).remove(OC, withLast({ conversation_id: "conv-purged", ...info })) };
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

  test("a failing command, a timeout and one that cannot start leave the session and are tried again", async () => {
    addSession(machine, OC);
    expect(await run({ runAgent: async () => ({ code: 1, output: "" }) }).remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("exited 1") })]);
    // A command that failed is never trusted to have removed the row, whatever the store says afterwards.
    const removedAnyway = run({ runAgent: async (_c, args) => { const db = new Database(machine); db.run("DELETE FROM session WHERE id = ?", [args[2]]); db.close(); return { code: 1, output: "" }; } });
    expect(await removedAnyway.remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("exited 1") })]);
    addSession(machine, OC);
    const missing = Object.assign(new Error("gone"), { code: "ENOENT" });
    expect(await run({ runAgent: async () => { throw missing; } }).remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("ENOENT") })]);
    expect(await run({ runAgent: async () => ({ code: null, output: "" }) }).remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("without a code") })]);
  });

  test("with no delete command, or no known store, the database is left and the outcome says why", async () => {
    addSession(machine, OC);
    expect(await run({ runAgent: undefined }).remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("one database") })]);
    expect(await run({ opencodeStores: undefined }).remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("stores are not known") })]);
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

  test("a store that is there but cannot be opened is busy and logged, not read as holding nothing and not final", async () => {
    fs.rmSync(machine);
    fs.mkdirSync(machine); // exists, and opening it as a database fails at once
    addSession(profile, OC);
    const { calls, remove } = run();
    expect(await remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("could not be read") })]);
    expect(calls).toEqual([]);
    expect(has(profile, OC)).toBe(true);
  });

  test("a store file that does not exist holds nothing, and the others are still read", async () => {
    addSession(machine, OC);
    const { remove } = run({ opencodeStores: () => [{ path: path.join(scratch, "nowhere", "opencode.db"), profile: "gone" }, { path: machine, profile: null }] });
    expect(await remove()).toEqual([expect.objectContaining({ action: "deleted" })]);
  });

  test("a store whose folder cannot be read is unknown and busy, never read as no store, and the delete command never runs", async () => {
    if (process.getuid?.() === 0) return; // root reads any folder
    addSession(machine, OC);
    const locked = path.join(scratch, `locked${n}`);
    fs.mkdirSync(locked);
    const hidden = makeStore(path.join(locked, "inside", "opencode.db"));
    addSession(hidden, OC);
    fs.chmodSync(locked, 0o000);
    try {
      const { calls, remove } = run({ opencodeStores: () => [{ path: hidden, profile: "work" }, { path: machine, profile: null }] });
      expect(await remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("could not be read") })]);
      expect(calls).toEqual([]);
    } finally { fs.chmodSync(locked, 0o755); }
    expect(has(machine, OC)).toBe(true);
  });

  test("a read-back that fails after an exit 0 is not a delete, and is tried again", async () => {
    addSession(machine, OC);
    const { remove } = run({ runAgent: async () => { fs.rmSync(machine); fs.mkdirSync(machine); return { code: 0, output: "" }; } });
    expect(await remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("read back") })]);
  });

  test("a store that cannot say whether it has children is busy: it is read again later", async () => {
    const old = makeStore(path.join(scratch, `w${n}-old`, "opencode.db"), { withParentColumn: false });
    addSession(old, OC);
    const { calls, remove } = run({ opencodeStores: () => [{ path: old, profile: null }] });
    expect(await remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("could not be read") })]);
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
    const AHEAD = { expired_at: Date.now() + 3_600_000 }; // the expiry is still ahead of the write, so only the recent write holds it
    const first = run({}, AHEAD);
    expect(await first.remove()).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(first.calls).toEqual([]);

    const db = new Database(machine);
    db.run("UPDATE message SET time_created = ?, time_updated = ?", [OLD, OLD]);
    db.run("UPDATE session SET time_updated = ?", [Date.now() - 1000]);
    db.close();
    expect(await run({}, AHEAD).remove()).toEqual([expect.objectContaining({ action: "busy" })]);

    const aged = new Database(machine);
    aged.run("UPDATE session SET time_updated = ?", [OLD]);
    aged.close();
    expect(await run({}, AHEAD).remove()).toEqual([expect.objectContaining({ action: "deleted" })]);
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

describe("a session written after the expiry holds work the server never took", () => {
  test("no known expiry or delete time leaves the session, and the command never runs", async () => {
    addSession(machine, OC);
    const { calls, remove } = run({}, {});
    expect(await remove()).toEqual([expect.objectContaining({ agent: "opencode", action: "left", reason: expect.stringContaining("names no last message") })]);
    expect(calls).toEqual([]);
    expect(has(machine, OC)).toBe(true);
  });

  test("a session row, a message or a part written after the expiry bound is left, one written before it goes", async () => {
    const expiredAt = Date.now() - 10 * RECENT_WRITE_MS;
    const info = { expired_at: expiredAt };
    addSession(machine, OC, { updated: expiredAt + 60_000 });
    expect(await run({}, info).remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("newer than the last one the server held") })]);
    // 23 hours after the expiry, the case the review reproduced.
    touch(machine, OC, expiredAt + 23 * 3_600_000 - RECENT_WRITE_MS);
    const late = run({}, { expired_at: expiredAt - 24 * 3_600_000 });
    expect(await late.remove()).toEqual([expect.objectContaining({ action: "left" })]);
    expect(late.calls).toEqual([]);
    // Only a message is late.
    touch(machine, OC, expiredAt - 2 * CLOCK_SKEW_MS);
    const db = new Database(machine);
    db.run("INSERT INTO message (id, session_id, time_updated) VALUES ('m1', ?, ?)", [OC, expiredAt + 60_000]);
    db.close();
    expect(await run({}, info).remove()).toEqual([expect.objectContaining({ action: "left" })]);
    const aged = new Database(machine);
    aged.run("DELETE FROM message WHERE id = 'm1'");
    aged.run("INSERT INTO part (id, session_id, time_updated) VALUES ('p1', ?, ?)", [OC, expiredAt + 60_000]);
    aged.close();
    expect(await run({}, info).remove()).toEqual([expect.objectContaining({ action: "left" })]);
    const clean = new Database(machine);
    clean.run("DELETE FROM part");
    clean.close();
    expect(await run({}, info).remove()).toEqual([expect.objectContaining({ action: "deleted" })]);
  });

  test("a tombstone with only the delete time leaves the session, however old it is", async () => {
    const deletedAt = Date.now() - 2 * RECENT_WRITE_MS;
    addSession(machine, OC, { updated: deletedAt - 3 * 24 * 3_600_000 });
    const { calls, remove } = run({}, { deleted_at: deletedAt });
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("names no last message") })]);
    expect(calls).toEqual([]);
    expect(has(machine, OC)).toBe(true);
  });
});

describe("the store is read again right before the delete command", () => {
  test("a write that lands while the process check runs stops the delete", async () => {
    addSession(machine, OC);
    const { calls, remove } = run({ opencodeRunning: async () => { touch(machine, OC, Date.now()); return false; } });
    expect(await remove()).toEqual([expect.objectContaining({ agent: "opencode", action: "busy", reason: expect.stringContaining("changed") })]);
    expect(calls).toEqual([]);
    expect(has(machine, OC)).toBe(true);
  });

  test("a message that lands while the process check runs stops it too, even with the session row untouched", async () => {
    addSession(machine, OC);
    const { calls, remove } = run({ opencodeRunning: async () => { const db = new Database(machine); db.run("INSERT INTO message (id, session_id, time_updated) VALUES ('m9', ?, ?)", [OC, OLD + 1000]); db.close(); return false; } });
    expect(await remove()).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(calls).toEqual([]);
  });

  test("a child session that appears meanwhile stops it", async () => {
    addSession(machine, OC);
    const { calls, remove } = run({ opencodeRunning: async () => { addSession(machine, "ses_child0000000000000000", { parent: OC }); return false; } });
    expect(await remove()).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(calls).toEqual([]);
    expect(has(machine, OC)).toBe(true);
  });

  test("a copy that shows up in a profile store, or a row that is gone, stops it", async () => {
    addSession(machine, OC);
    const copied = run({ opencodeRunning: async () => { addSession(profile, OC); return false; } });
    expect(await copied.remove()).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(copied.calls).toEqual([]);
    const cleared = new Database(profile);
    cleared.run("DELETE FROM session");
    cleared.close();
    const gone = run({ opencodeRunning: async () => { const db = new Database(machine); db.run("DELETE FROM session"); db.close(); return false; } });
    expect(await gone.remove()).toEqual([expect.objectContaining({ action: "busy" })]);
    expect(gone.calls).toEqual([]);
  });

  test("a store that cannot be read at that point stops it", async () => {
    addSession(machine, OC);
    const { calls, remove } = run({ opencodeRunning: async () => { fs.rmSync(machine); fs.mkdirSync(machine); return false; } });
    expect(await remove()).toEqual([expect.objectContaining({ action: "busy", reason: expect.stringContaining("could not be read again") })]);
    expect(calls).toEqual([]);
  });
});

describe("Delete now soon after a message: the last message the server held bounds what the session may hold", () => {
  const expiredAt = Date.now() - 12 * 60_000;
  const lastMessage = expiredAt - 60_000;

  test("a session that ends at the last message the server held is deleted, and left without that time", async () => {
    addSession(machine, OC, { updated: lastMessage });
    const without = run({}, { expired_at: expiredAt, last_message_at: undefined });
    expect(await without.remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("names no last message") })]);
    expect(without.calls).toEqual([]);
    const withTime = run({}, { expired_at: expiredAt, last_message_at: lastMessage });
    expect(await withTime.remove()).toEqual([expect.objectContaining({ action: "deleted" })]);
    expect(withTime.calls).toEqual([["opencode", "session", "delete", OC]]);
  });

  test("a message the server never took keeps the session, however soon after the last one it held", async () => {
    addSession(machine, OC, { updated: lastMessage });
    const db = new Database(machine);
    db.run("INSERT INTO message (id, session_id, time_created, time_updated) VALUES ('msg_local', ?, ?, ?)", [OC, lastMessage, lastMessage]);
    db.close();
    const { calls, remove } = run({}, { expired_at: expiredAt, last_message_at: lastMessage });
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("does not end at the last message") })]);
    expect(calls).toEqual([]);
  });

  test("a last message that went on being written after its own time keeps the session: the server may hold only its beginning", async () => {
    addSession(machine, OC, { updated: lastMessage + 30_000 });
    const { calls, remove } = run({}, { expired_at: expiredAt, last_message_at: lastMessage });
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("does not end at the last message") })]);
    expect(calls).toEqual([]);
  });

  test("a message in the store newer than the allowance keeps it, and the log says which message", async () => {
    addSession(machine, OC, { updated: lastMessage, messageUpdated: lastMessage + 3 * 60_000 });
    const { calls, remove } = run({}, { expired_at: expiredAt, last_message_at: lastMessage });
    expect(await remove()).toEqual([expect.objectContaining({ action: "left", reason: expect.stringContaining("newer than the last one the server held") })]);
    expect(calls).toEqual([]);
  });
});

describe("the machine's own record has to prove the OpenCode session is the deleted one's", () => {
  test("another conversation, no entry and no conversation from the server leave it, and the command never runs", async () => {
    addSession(machine, OC);
    const cases: [string, Partial<FileDeps>, SessionInfo, string][] = [
      ["another conversation", { localConversation: () => ({ conversation: "conv-kept" }) }, EXPIRED, "another conversation"],
      ["no entry", { localConversation: () => ({ conversation: null }) }, EXPIRED, "no entry"],
      ["no conversation from the server", {}, { ...EXPIRED, conversation_id: undefined }, "names no conversation"],
    ];
    for (const [name, extra, info, why] of cases) {
      const { calls, remove } = run(extra, info);
      expect(await remove(), name).toEqual([expect.objectContaining({ agent: "opencode", action: "left", reason: expect.stringContaining(why) })]);
      expect(calls, name).toEqual([]);
    }
    expect(has(machine, OC)).toBe(true);
  });

  test("a record that cannot be read waits, and tries again", async () => {
    addSession(machine, OC);
    const { calls, remove } = run({ localConversation: () => "unreadable" });
    expect(await remove()).toEqual([expect.objectContaining({ agent: "opencode", action: "busy", reason: expect.stringContaining("conversations.json") })]);
    expect(calls).toEqual([]);
  });

  test("a link the machine does not know leaves it, a record that cannot be read waits, and the command never runs", async () => {
    addSession(machine, OC);
    const unknown = run({ provenLink: () => "none" });
    expect(await unknown.remove()).toEqual([expect.objectContaining({ agent: "opencode", action: "left", reason: expect.stringContaining("never saw the id assigned") })]);
    const unreadable = run({ provenLink: () => "unreadable" });
    expect(await unreadable.remove()).toEqual([expect.objectContaining({ agent: "opencode", action: "busy", reason: expect.stringContaining("proven-links.json") })]);
    const none = run({ provenLink: undefined });
    expect(await none.remove()).toEqual([expect.objectContaining({ agent: "opencode", action: "left" })]);
    expect([...unknown.calls, ...unreadable.calls, ...none.calls]).toEqual([]);
    expect(has(machine, OC)).toBe(true);
  });

  test("a record that changes while the process check runs is read again right before the command, which never runs", async () => {
    addSession(machine, OC);
    let owner = "conv-purged";
    const { calls, remove } = run({ localConversation: () => ({ conversation: owner }), opencodeRunning: async () => { owner = "conv-kept"; return false; } });
    expect(await remove()).toEqual([expect.objectContaining({ agent: "opencode", action: "left", reason: expect.stringContaining("another conversation") })]);
    expect(calls).toEqual([]);
    expect(has(machine, OC)).toBe(true);
  });

  test("an id no store holds is nothing to prove", async () => {
    const { remove } = run({ localConversation: () => ({ conversation: "conv-kept" }) });
    expect(await remove()).toEqual([]);
  });
});
