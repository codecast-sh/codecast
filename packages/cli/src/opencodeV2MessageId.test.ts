// The ids codecast holds for a 2.x session are not all ids the store has: a compaction summary keeps the id its 1.x
// summary message had, a failed message's error banner is `<id>_failed`, and a message typed in 1.x after the import is
// not in the store at all. opencodeV2MessageId answers the other way round, which id OpenCode 2.x knows for what
// codecast holds, with the kind of answer it is. One test per row. Rows are hand-built (test-helpers/opencodeV2Store.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { assembleOpencodeSession } from "./opencodeStorage.js";
import { opencodeV2MessageId } from "./opencodeStorageQuery.js";
import { parseTranscriptFor } from "./parser.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { addV1Message, addV2Message, addV2Part, addV2Session, createV1Store, createV2Store } from "./test-helpers/opencodeV2Store.js";

const isolated = isolateCodecastDir("cast-test-opencode-v2-id-");
const dirs: string[] = [];
afterAll(() => {
  isolated.restore();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

const limit = { name: "api", message: "rate limit", retryable: false };
const model = { id: "big-pickle", providerID: "opencode" };
const SES = "ses_i";

function v1Row(db: Database, id: string, at: number, info: Record<string, unknown>, text?: string, partData?: Record<string, unknown>): void {
  db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)").run(id, SES, at, at, JSON.stringify({ time: { created: at, completed: at }, ...info }));
  if (text !== undefined || partData) db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)").run(`prt_${id}`, id, SES, at, at, JSON.stringify(partData ?? { type: "text", text }));
}

/** An upgraded file. 2.x holds: a user message, a failed assistant message with output (so it has a banner) and a
 *  later one that did not fail, a compaction under the id of its prompt, and the last message failed. 1.x holds
 *  those, the summary the import folded into the compaction, a retried compaction's summary reply, a failed
 *  compaction the import dropped, and a message typed in 1.x after the import. */
function upgraded(withOldTables = true): { file: string; db: Database } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-opencode-v2-id-"));
  dirs.push(dir);
  const file = path.join(dir, "opencode.db");
  const db = new Database(file);
  if (withOldTables) {
    createV1Store(db);
    db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/i', 'ids', 1000, 9000)").run(SES);
    addV1Message(db, { id: "msg_u", session: SES, role: "user", text: "go", at: 1000 });
    v1Row(db, "msg_f1", 1100, { role: "assistant" }, "half an answ");
    v1Row(db, "msg_cu", 1300, { role: "user" }, undefined, { type: "compaction", auto: true });
    v1Row(db, "msg_cs", 1310, { role: "assistant", parentID: "msg_cu", summary: true }, "the summary");
    // a compaction that failed: 1.x keeps it, the import drops both rows
    v1Row(db, "msg_xu", 1400, { role: "user" }, undefined, { type: "compaction", auto: true });
    v1Row(db, "msg_xs", 1410, { role: "assistant", parentID: "msg_xu", summary: true, error: { name: "UnknownError", data: { message: "failed" } } });
    // the retry on the next prompt marks its reply as a summary, and the import keeps it as an ordinary reply
    addV1Message(db, { id: "msg_p2", session: SES, role: "user", text: "again", at: 1500 });
    v1Row(db, "msg_rs", 1510, { role: "assistant", parentID: "msg_p2", summary: true }, "the reply");
    addV1Message(db, { id: "msg_only1", session: SES, role: "user", text: "typed in 1.x", at: 8000 });
  }
  createV2Store(db);
  addV2Session(db, { id: SES, directory: "/i", title: "ids", created: 1000, updated: 9000 });
  addV2Message(db, { id: "msg_u", session: SES, type: "user", seq: 0, created: 1000, updated: 1000, data: { text: "go", time: { created: 1000 } } });
  addV2Message(db, { id: "msg_f1", session: SES, type: "assistant", seq: 1, created: 1100, updated: 1200, data: { agent: "build", model, content: [], error: limit, time: { created: 1100, completed: 1200 } } });
  addV2Part(db, { message: "msg_f1", session: SES, ordinal: 0, updated: 1200, data: { type: "text", text: "half an answ" } });
  addV2Message(db, { id: "msg_idle", session: SES, type: "idle", seq: 2, created: 1250, data: { outcome: "failed", error: limit, time: { created: 1250 } } });
  addV2Message(db, { id: "msg_cu", session: SES, type: "compaction", seq: 3, created: 1300, updated: 1310, data: { status: "completed", reason: "auto", summary: "the summary", time: { created: 1300 } } });
  addV2Message(db, { id: "msg_p2", session: SES, type: "user", seq: 4, created: 1500, data: { text: "again", time: { created: 1500 } } });
  addV2Message(db, { id: "msg_rs", session: SES, type: "assistant", seq: 5, created: 1510, data: { agent: "build", model, content: [], time: { created: 1510, completed: 1510 } } });
  addV2Part(db, { message: "msg_rs", session: SES, ordinal: 0, updated: 1510, data: { type: "text", text: "the reply" } });
  addV2Message(db, { id: "msg_last", session: SES, type: "assistant", seq: 6, created: 2000, data: { agent: "build", model, content: [], error: limit, time: { created: 2000, completed: 2100 } } });
  addV2Part(db, { message: "msg_last", session: SES, ordinal: 0, updated: 2100, data: { type: "text", text: "the end" } });
  return { file, db };
}

const ref = (db: Database, held: string) => opencodeV2MessageId(db, SES, held);

describe("the id OpenCode 2.x knows for an id codecast holds", () => {
  test("what codecast shows for this store is what the table below is about", () => {
    const { file, db } = upgraded();
    const held = parseTranscriptFor("opencode", assembleOpencodeSession(SES, file)!).map((m) => m.uuid);
    // the summary under its 1.x id, the failures as banners, and the message only 1.x holds
    expect(held).toEqual(expect.arrayContaining(["msg_u", "msg_f1", "msg_f1_failed", "msg_cs", "msg_rs", "msg_last", "msg_last_failed", "msg_only1"]));
    db.close();
  });

  test("an ordinary message: the same id", () => {
    const { db } = upgraded();
    expect(ref(db, "msg_u")).toEqual({ kind: "same", id: "msg_u" });
    expect(ref(db, "msg_f1")).toEqual({ kind: "same", id: "msg_f1" });
    db.close();
  });

  test("the summary of a successful compaction: the compaction message, which 2.x holds under the prompt's id", () => {
    const { db } = upgraded();
    expect(ref(db, "msg_cs")).toEqual({ kind: "compaction", id: "msg_cu" });
    db.close();
  });

  test("a compaction under its own id, as a file without the old tables holds it: the same id", () => {
    const { db } = upgraded(false);
    expect(ref(db, "msg_cu")).toEqual({ kind: "same", id: "msg_cu" });
    db.close();
  });

  test("a failed message's banner: the next message of the session, which a cut that keeps the failed message names", () => {
    const { db } = upgraded();
    // the idle message that repeats the failure follows msg_f1, and it is the next session_message
    expect(ref(db, "msg_f1_failed")).toEqual({ kind: "after-failed", id: "msg_idle" });
    db.close();
  });

  test("the banner of the last message has nothing after it: a full fork", () => {
    const { db } = upgraded();
    expect(ref(db, "msg_last_failed")).toEqual({ kind: "full" });
    db.close();
  });

  test("a reply to a retried compaction, marked as a summary in 1.x but kept as a message: the same id, not its prompt", () => {
    const { db } = upgraded();
    expect(ref(db, "msg_rs")).toEqual({ kind: "same", id: "msg_rs" });
    db.close();
  });

  test("a message typed only in 1.x: 2.x has none, said outright", () => {
    const { db } = upgraded();
    expect(ref(db, "msg_only1")).toEqual({ kind: "v1-only" });
    db.close();
  });

  test("the summary of a compaction 2.x dropped (it failed in 1.x): only 1.x holds it", () => {
    const { db } = upgraded();
    expect(ref(db, "msg_xs")).toEqual({ kind: "v1-only" });
    expect(ref(db, "msg_xu")).toEqual({ kind: "v1-only" });
    db.close();
  });

  test("a summary only 1.x holds whose parent is an ordinary 2.x message, not a compaction: only 1.x holds it, and it is not the compaction's summary", () => {
    const { db } = upgraded();
    // msg_p2 is a user message in 2.x. A summary built on it, typed in 1.x after the import, is no compaction's summary.
    v1Row(db, "msg_late", 8100, { role: "assistant", parentID: "msg_p2", summary: true }, "late reply");
    expect(ref(db, "msg_late")).toEqual({ kind: "v1-only" });
    // the same shape with a compaction for a parent is the folded summary
    expect(ref(db, "msg_cs")).toEqual({ kind: "compaction", id: "msg_cu" });
    db.close();
  });

  test("an id neither set holds, another session's id, and a banner of a message 2.x does not hold: unknown or v1-only, never a guess", () => {
    const { db } = upgraded();
    expect(ref(db, "msg_nope")).toEqual({ kind: "unknown" });
    expect(ref(db, "msg_nope_failed")).toEqual({ kind: "unknown" });
    expect(opencodeV2MessageId(db, "ses_other", "msg_u")).toEqual({ kind: "unknown" });
    expect(ref(db, "msg_only1_failed")).toEqual({ kind: "unknown" });
    db.close();
  });

  test("a store with only the old tables holds nothing in 2.x", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-opencode-v2-id-"));
    dirs.push(dir);
    const db = new Database(path.join(dir, "old.db"));
    createV1Store(db);
    addV1Message(db, { id: "msg_a", session: SES, role: "user", text: "x", at: 1 });
    expect(ref(db, "msg_a")).toEqual({ kind: "v1-only" });
    expect(ref(db, "msg_b")).toEqual({ kind: "unknown" });
    db.close();
  });

  test("a store with only 2.x tables knows its own ids", () => {
    const { db } = upgraded(false);
    expect(ref(db, "msg_u")).toEqual({ kind: "same", id: "msg_u" });
    expect(ref(db, "msg_only1")).toEqual({ kind: "unknown" });
    expect(ref(db, "msg_f1_failed")).toEqual({ kind: "after-failed", id: "msg_idle" });
    db.close();
  });
});
