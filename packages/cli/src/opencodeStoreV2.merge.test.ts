// Which table set a session is read from when an upgraded file holds it in both: the copy with the newer message. The
// 2.x import keeps a message's id and times, so an untouched session ties and reads from 2.x, and a person who goes on
// in 1.x (or comes back to 2.x) moves the session to the copy they went on in. Rows are hand-built (see
// test-helpers/opencodeV2Store.ts), not recorded.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { opencodeSessionDirectory, opencodeSessionSource, listOpencodeSessionIds, queryOpencodeDelta, readOpencodeSession, resetUnreadableOpencodeStoreWarnings, type OpencodeSql } from "./opencodeStorageQuery.js";
import { sessionExistsInOpencodeDb } from "./opencodeStorage.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { addV1Message, addV2Message, addV2Session, addV2Text, createV1Store, createV2Store, importV1Session, type TextMessage } from "./test-helpers/opencodeV2Store.js";

const isolated = isolateCodecastDir("cast-test-opencode-source-");
const dirs: string[] = [];
afterAll(() => {
  isolated.restore();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => resetUnreadableOpencodeStoreWarnings());

const ID = "ses_src";
const MESSAGES: TextMessage[] = [
  { id: "msg_1", role: "user", text: "first prompt", at: 1000 },
  { id: "msg_2", role: "assistant", text: "first answer", at: 1100 },
];

/** A 1.x session holding MESSAGES, then the upgrade: 2.x imports it. The copies differ only in `directory`, so a reader
 *  shows which one it used. */
function upgraded(): { file: string; db: Database } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-oc-src-"));
  dirs.push(dir);
  const file = path.join(dir, "opencode.db");
  const db = new Database(file);
  createV1Store(db);
  db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/in-1x', 't', 1000, 1100)").run(ID);
  for (const m of MESSAGES) addV1Message(db, { ...m, session: ID });
  createV2Store(db);
  importV1Session(db, { id: ID, directory: "/in-2x", title: "t" }, MESSAGES);
  return { file, db };
}

const continuedIn1x: TextMessage[] = [
  { id: "msg_3", role: "user", text: "typed in 1.x", at: 2000 },
  { id: "msg_4", role: "assistant", text: "answered in 1.x", at: 2100 },
];
const continuedIn2x: TextMessage[] = [
  { id: "msg_5", role: "user", text: "typed in 2.x", at: 3000 },
  { id: "msg_6", role: "assistant", text: "answered in 2.x", at: 3100 },
];
const add1x = (db: Database, ms: TextMessage[]) => ms.forEach((m) => addV1Message(db, { ...m, session: ID }));
const add2x = (db: Database, ms: TextMessage[], seq: number) => ms.forEach((m, i) => addV2Text(db, ID, m, seq + i));
const text = (db: Database, file: string) => readOpencodeSession(db, ID, { dbPath: file })?.content ?? "";

describe("which copy of a session is read", () => {
  test("an untouched import ties, and 2.x is read", () => {
    const { file, db } = upgraded();
    expect(opencodeSessionSource(db, ID)).toBe("v2");
    expect(readOpencodeSession(db, ID, { dbPath: file })?.source).toBe("v2");
    db.close();
  });

  test("a 1.x summary message that ends the session does not make it look continued in 1.x", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-oc-src-"));
    dirs.push(dir);
    const file = path.join(dir, "opencode.db");
    const db = new Database(file);
    createV1Store(db);
    db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/in-1x', 't', 1000, 1500)").run(ID);
    addV1Message(db, { id: "msg_cu", session: ID, role: "user", text: "", at: 1300 });
    db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_cs', ?, 1310, 1500, ?)").run(ID, JSON.stringify({ role: "assistant", parentID: "msg_cu", summary: true, time: { created: 1310, completed: 1500 } }));
    createV2Store(db);
    // the import folds the summary into the compaction message: the prompt's creation time, the summary's update time
    addV2Session(db, { id: ID, directory: "/in-2x", title: "t", created: 1000, updated: 1500 });
    addV2Message(db, { id: "msg_cu", session: ID, type: "compaction", seq: 0, created: 1300, updated: 1500, data: { status: "completed", reason: "auto", summary: "the summary", time: { created: 1300 } } });
    expect(opencodeSessionSource(db, ID)).toBe("v2");
    db.close();
  });

  test("a session continued in 1.x after the import is read from the 1.x copy, with the messages 2.x never saw", () => {
    const { file, db } = upgraded();
    add1x(db, continuedIn1x);
    expect(opencodeSessionSource(db, ID)).toBe("v1");
    const read = readOpencodeSession(db, ID, { dbPath: file })!;
    expect(read.source).toBe("v1");
    expect(read.content).toContain("answered in 1.x");
    db.close();
  });

  test("and when the person comes back to 2.x and goes on there, the 2.x copy is read again", () => {
    const { file, db } = upgraded();
    add1x(db, continuedIn1x);
    add2x(db, continuedIn2x, 2);
    expect(opencodeSessionSource(db, ID)).toBe("v2");
    const content = text(db, file);
    expect(content).toContain("answered in 2.x");
    // what only the 1.x copy held is not in the 2.x list: it stays in the conversation it was synced into
    expect(content).not.toContain("answered in 1.x");
    db.close();
  });

  test("a session only one set holds is read from that set, and an unknown one from none", () => {
    const { db } = upgraded();
    db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES ('ses_old_only', '/o', 't', 1, 1)").run();
    addV1Message(db, { id: "msg_o", session: "ses_old_only", role: "user", text: "x", at: 1 });
    importV1Session(db, { id: "ses_new_only" }, [{ id: "msg_n", role: "user", text: "x", at: 1 }]);
    expect(opencodeSessionSource(db, "ses_old_only")).toBe("v1");
    expect(opencodeSessionSource(db, "ses_new_only")).toBe("v2");
    expect(opencodeSessionSource(db, "ses_nowhere")).toBeNull();
    db.close();
  });

  test("a store with one set of tables answers from it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-oc-src-"));
    dirs.push(dir);
    const old = new Database(path.join(dir, "old.db"));
    createV1Store(old);
    old.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/d', 't', 1, 1)").run(ID);
    expect(opencodeSessionSource(old, ID)).toBe("v1");
    expect(opencodeSessionSource(old, "ses_other")).toBeNull();
    const fresh = new Database(path.join(dir, "new.db"));
    createV2Store(fresh);
    importV1Session(fresh, { id: ID }, MESSAGES);
    expect(opencodeSessionSource(fresh, ID)).toBe("v2");
    old.close();
    fresh.close();
  });

  test("every reader gives the same answer: directory, existence, list and read", () => {
    const { file, db } = upgraded();
    for (const [moved, directory] of [[false, "/in-2x"], [true, "/in-1x"]] as const) {
      if (moved) add1x(db, continuedIn1x);
      expect(opencodeSessionDirectory(db, ID)).toBe(directory);
      expect(readOpencodeSession(db, ID, { dbPath: file })?.directory).toBe(directory);
      expect(listOpencodeSessionIds(db, 10)).toContain(ID);
      expect(sessionExistsInOpencodeDb(ID, file)).toBe(true);
    }
    db.close();
  });

  test("the poll reports the session when only its 1.x rows moved", () => {
    const { file, db } = upgraded();
    const mark = queryOpencodeDelta(file, 0).globalMax;
    add1x(db, continuedIn1x);
    expect(queryOpencodeDelta(file, mark).sessionIds).toEqual([ID]);
    db.close();
  });

  test("deciding costs one statement and no scan, whichever copy is newer", () => {
    const { db } = upgraded();
    add1x(db, continuedIn1x);
    const seen: { sql: string; params: unknown[] }[] = [];
    const recording: OpencodeSql = {
      query(sql) {
        const statement = db.query(sql);
        return {
          get: (...params) => { seen.push({ sql, params }); return statement.get(...params); },
          all: (...params) => { seen.push({ sql, params }); return statement.all(...params); },
        };
      },
    };
    expect(opencodeSessionSource(recording, ID, "both")).toBe("v1");
    expect(seen).toHaveLength(1);
    const plan = (db.query(`EXPLAIN QUERY PLAN ${seen[0].sql}`).all(...(seen[0].params as any[])) as { detail: string }[]).map((row) => row.detail);
    expect(plan.length).toBeGreaterThanOrEqual(4);
    for (const detail of plan) {
      expect({ detail }).toEqual({ detail: expect.not.stringMatching(/^SCAN (session|session_v2|session_message|message)\b/) });
      expect({ detail }).toEqual({ detail: expect.not.stringContaining("TEMP B-TREE") });
    }
    expect(plan.filter((detail) => /^SEARCH (message|session_message) USING (COVERING )?INDEX \w*time_created\w*/.test(detail))).toHaveLength(2);
    db.close();
  });
});
