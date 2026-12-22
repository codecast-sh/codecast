// The ids codecast holds for a 2.x session are not all ids the store has: a compaction summary keeps the id its 1.x
// summary message had, and a failed message's error banner is `<id>_failed`. opencodeV2MessageId answers the other way
// round, which id OpenCode 2.x knows for what codecast holds. Rows are hand-built (see test-helpers/opencodeV2Store.ts).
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

function store(withOldTables: boolean): { file: string; db: Database } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-opencode-v2-id-"));
  dirs.push(dir);
  const file = path.join(dir, "opencode.db");
  const db = new Database(file);
  if (withOldTables) {
    createV1Store(db);
    db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES ('ses_i', '/i', 'ids', 1000, 1500)").run();
    addV1Message(db, { id: "msg_cu", session: "ses_i", role: "user", text: "", at: 1300 });
    db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_cs', 'ses_i', 1310, 1500, ?)").run(JSON.stringify({ role: "assistant", parentID: "msg_cu", summary: true, time: { created: 1310, completed: 1500 } }));
  }
  createV2Store(db);
  addV2Session(db, { id: "ses_i", directory: "/i", title: "ids", created: 1000, updated: 1500 });
  addV2Message(db, { id: "msg_u", session: "ses_i", type: "user", seq: 0, created: 1000, updated: 1000, data: { text: "go", time: { created: 1000 } } });
  addV2Message(db, { id: "msg_f1", session: "ses_i", type: "assistant", seq: 1, created: 1100, updated: 1200, data: { agent: "build", model, content: [], error: limit, time: { created: 1100, completed: 1200 } } });
  addV2Part(db, { message: "msg_f1", session: "ses_i", ordinal: 0, updated: 1200, data: { type: "text", text: "half an answ" } });
  addV2Message(db, { id: "msg_cu", session: "ses_i", type: "compaction", seq: 2, created: 1300, updated: 1500, data: { status: "completed", reason: "auto", summary: "the summary", time: { created: 1300 } } });
  return { file, db };
}

function held(file: string): string[] {
  return parseTranscriptFor("opencode", assembleOpencodeSession("ses_i", file)!).map((m) => m.uuid as string);
}

describe("the id OpenCode 2.x knows for an id codecast holds", () => {
  test("a summary kept under its 1.x id and a failure banner map back to the store's own ids", () => {
    const { file, db } = store(true);
    const ids = held(file);
    expect(ids).toEqual(["msg_u", "msg_f1", "msg_f1_failed", "msg_cs"]);
    expect(ids.map((id) => opencodeV2MessageId(db, "ses_i", id))).toEqual(["msg_u", "msg_f1", "msg_f1", "msg_cu"]);
    const known = new Set(db.query("SELECT id FROM session_message WHERE session_id = 'ses_i'").all().map((r) => (r as { id: string }).id));
    for (const id of ids) expect(known.has(opencodeV2MessageId(db, "ses_i", id))).toBe(true);
    db.close();
  });

  test("a file without the old tables holds the compaction under its own id, which comes back unchanged", () => {
    const { file, db } = store(false);
    const ids = held(file);
    expect(ids).toEqual(["msg_u", "msg_f1", "msg_f1_failed", "msg_cu"]);
    expect(ids.map((id) => opencodeV2MessageId(db, "ses_i", id))).toEqual(["msg_u", "msg_f1", "msg_f1", "msg_cu"]);
    db.close();
  });

  test("an id the store does not know comes back as it is, and the summary id of another session does not leak in", () => {
    const { db } = store(true);
    expect(opencodeV2MessageId(db, "ses_i", "msg_nope")).toBe("msg_nope");
    expect(opencodeV2MessageId(db, "ses_other", "msg_cs")).toBe("msg_cs");
    db.close();
  });
});
