// A session an upgraded file holds in both table sets reads as one list: the 2.x messages, plus the 1.x messages made
// after the newest message the two copies share. The person may go on in either version, so neither copy is the answer
// alone. Rows are hand-built (see test-helpers/opencodeV2Store.ts and opencodeDual.ts), not recorded.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OPENCODE_LIMIT_ERROR, opencodeSessionDirectory, opencodeSessionSource, listOpencodeSessionIds, queryOpencodeDelta, queryOpencodeStoreDelta, readOpencodeSession, resetUnreadableOpencodeStoreWarnings, type OpencodeSql } from "./opencodeStorageQuery.js";
import { sessionExistsInOpencodeDb } from "./opencodeStorage.js";
import { parseTranscriptFor } from "./parser.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { DualSession } from "./test-helpers/opencodeDual.js";
import { addV1Message, addV2Message, addV2Session, addV2Text, createV1Store, createV2Store, importV1Session, type TextMessage } from "./test-helpers/opencodeV2Store.js";

const isolated = isolateCodecastDir("cast-test-opencode-merge-");
const dirs: string[] = [];
afterAll(() => {
  isolated.restore();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => resetUnreadableOpencodeStoreWarnings());

function fresh(): { file: string; db: Database } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-oc-merge-"));
  dirs.push(dir);
  const file = path.join(dir, "opencode.db");
  return { file, db: new Database(file) };
}

/** The ids the transcript shows for a session, and the text of each. */
function shown(db: Database, file: string, id: string): { ids: string[]; text: Record<string, string> } {
  const content = readOpencodeSession(db, id, { dbPath: file })?.content;
  const parsed = content ? parseTranscriptFor("opencode", content) : [];
  return { ids: parsed.map((m) => m.uuid as string), text: Object.fromEntries(parsed.map((m) => [m.uuid as string, m.content])) };
}

function dual(id = "ses_merge", opts: { directory?: string; directoryIn2x?: string } = {}): { file: string; s: DualSession } {
  const { file, db } = fresh();
  return { file, s: new DualSession(db, id, opts) };
}

const ids = (messages: TextMessage[]) => messages.map((m) => m.id);

describe("one list from both copies", () => {
  test("an untouched import reads as its 1.x list, from both sets", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    expect(opencodeSessionSource(s.db, s.id)).toBe("both");
    expect(shown(s.db, file, s.id).ids).toEqual(ids(s.v1));
    expect(shown(s.db, file, s.id).ids).toEqual(s.expected());
  });

  test("1.x turns: a prompt typed in 1.x, then one in 2.x, with nothing read in between, are both there", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    const in1x = s.typeIn1x();
    const in2x = s.typeIn2x();
    expect(shown(s.db, file, s.id).ids).toEqual([...ids(s.v2.slice(0, 2)), ...ids(in1x), ...ids(in2x)]);
  });

  test("2.x turns: the other way round, 2.x first and then 1.x", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    const in2x = s.typeIn2x();
    const in1x = s.typeIn1x();
    expect(shown(s.db, file, s.id).ids).toEqual([...ids(s.v1.slice(0, 2)), ...ids(in2x), ...ids(in1x)]);
  });

  test("a session used 1.x, 2.x, 1.x, 2.x, 1.x holds every turn, in the order they were made", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    const made = [s.typeIn1x(), s.typeIn2x(), s.typeIn1x(), s.typeIn2x(), s.typeIn1x()].flat();
    expect(shown(s.db, file, s.id).ids).toEqual([...ids(s.v1.slice(0, 2)), ...ids(made)]);
    expect(shown(s.db, file, s.id).ids).toEqual(s.expected());
  });

  test("a message both copies hold reads from 2.x, whatever the 1.x copy says", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    s.db.query("UPDATE part SET data = ? WHERE message_id = ?").run(JSON.stringify({ type: "text", text: "edited in 1.x" }), s.v1[1].id);
    s.db.query("UPDATE session_part SET data = ? WHERE message_id = ?").run(JSON.stringify({ type: "text", text: "the 2.x wording" }), s.v1[1].id);
    s.typeIn1x();
    const read = shown(s.db, file, s.id);
    expect(read.text[s.v1[1].id]).toBe("the 2.x wording");
    expect(read.ids).toHaveLength(4);
  });

  test("no message shared at all: the 2.x list and every 1.x message, since nothing says 2.x removed them", () => {
    // 2.x holds a session of the same id with messages of its own (the import dropped every 1.x message) and the 1.x
    // copy went on. Hiding the 1.x ones would lose turns typed in 1.x, and showing them re-lists nothing the person
    // has not seen: it was all shown in 1.x before the upgrade.
    const { file, db } = fresh();
    createV1Store(db);
    createV2Store(db);
    db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES ('ses_ns', '/o', 't', 1000, 1000)").run();
    addV2Session(db, { id: "ses_ns", directory: "/n" });
    addV1Message(db, { id: "msg_a", session: "ses_ns", role: "user", text: "typed in 1.x", at: 1100 });
    addV2Text(db, "ses_ns", { id: "msg_b", role: "user", text: "typed in 2.x", at: 1200 }, 0);
    addV1Message(db, { id: "msg_c", session: "ses_ns", role: "user", text: "typed in 1.x again", at: 1300 });
    expect(shown(db, file, "ses_ns").ids).toEqual(["msg_a", "msg_b", "msg_c"]);
  });

  test("a 1.x message that sorts with a 2.x one at the same time keeps one order: 2.x first, then 1.x by id", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    const at = s.v1[1].at + 100;
    addV2Text(s.db, s.id, { id: "msg_2x", role: "user", text: "2.x", at }, 9);
    addV1Message(s.db, { id: "msg_1b", session: s.id, role: "user", text: "1.x b", at });
    addV1Message(s.db, { id: "msg_1a", session: s.id, role: "user", text: "1.x a", at });
    const first = shown(s.db, file, s.id).ids;
    expect(first).toEqual([...ids(s.v1), "msg_2x", "msg_1a", "msg_1b"]);
    expect(shown(s.db, file, s.id).ids).toEqual(first);
  });

  test("a 1.x summary the import folded into its compaction is not shown again, and a compaction made in 1.x afterwards is", () => {
    const { file, s } = dual();
    s.typeIn1x();
    const prompt = (id: string, at: number) => {
      s.db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)").run(id, s.id, at, at, JSON.stringify({ role: "user", time: { created: at } }));
      s.db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)").run(`prt_${id}`, id, s.id, at, at, JSON.stringify({ type: "compaction", auto: true }));
    };
    const summary = (id: string, parent: string, at: number, text: string) => {
      s.db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)").run(id, s.id, at, at, JSON.stringify({ role: "assistant", parentID: parent, summary: true, time: { created: at, completed: at } }));
      s.db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)").run(`prt_${id}`, id, s.id, at, at, JSON.stringify({ type: "text", text }));
    };
    prompt("msg_cu", 5000);
    summary("msg_cs", "msg_cu", 5010, "the summary");
    s.upgrade();
    // the import: the prompt becomes the compaction message, the summary is dropped
    addV2Message(s.db, { id: "msg_cu", session: s.id, type: "compaction", seq: 50, created: 5000, updated: 5010, data: { status: "completed", reason: "auto", summary: "the summary", time: { created: 5000 } } });
    expect(shown(s.db, file, s.id).ids).toEqual([...ids(s.v1), "msg_cs"]);
    expect(shown(s.db, file, s.id).text["msg_cs"]).toBe("the summary");
    // a compaction made in 1.x after going back to it is not in 2.x at all: its summary shows, under its own id
    prompt("msg_cu2", 6000);
    summary("msg_cs2", "msg_cu2", 6010, "a later summary");
    expect(shown(s.db, file, s.id).ids).toEqual([...ids(s.v1), "msg_cs", "msg_cs2"]);
  });

  test("a 1.x summary made after the switch on an ordinary 2.x message, not on a compaction, is shown", () => {
    // Only a summary built on a compaction message 2.x holds is folded into it. One built on a prompt is a reply.
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    const [prompt] = s.typeIn2x("user");
    addV1Message(s.db, { id: "msg_zz", session: s.id, role: "assistant", text: "a reply", at: prompt.at + 5 });
    s.db.query("UPDATE message SET data = ? WHERE id = 'msg_zz'").run(JSON.stringify({ role: "assistant", parentID: prompt.id, summary: true, time: { created: prompt.at + 5, completed: prompt.at + 5 } }));
    expect(shown(s.db, file, s.id).ids).toEqual([...ids(s.v2), "msg_zz"]);
  });

  test("an undo in 1.x after the switch removes what 1.x removed, and a message 1.x dropped from the shared part stays in 2.x", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    s.typeIn1x();
    s.undoIn1x(1);
    expect(shown(s.db, file, s.id).ids).toEqual(s.expected());
    expect(shown(s.db, file, s.id).ids).toEqual([...ids(s.v2), s.v1[s.v1.length - 1].id]);
    // undone down into the shared part: 2.x still holds those, so they stay
    s.undoIn1x(10);
    expect(shown(s.db, file, s.id).ids).toEqual(ids(s.v2));
  });

  test("an undo in 2.x: what it removed from before the newest shared message stays removed", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.typeIn1x();
    s.upgrade();
    // 2.x undoes the middle of its own list (a revert to an earlier message, then new work), so its list lost 2 and 3
    for (const m of s.v2.slice(1, 3)) {
      s.db.query("DELETE FROM session_part WHERE message_id = ?").run(m.id);
      s.db.query("DELETE FROM session_message WHERE id = ?").run(m.id);
    }
    s.v2 = [s.v2[0], s.v2[3]];
    expect(shown(s.db, file, s.id).ids).toEqual(ids(s.v2));
  });

  test("an undo in 2.x of the end of its list, with nothing shared after it, brings that end back from the 1.x copy", () => {
    // What holds exactly: the 1.x copy is the only other record, and a message there after the newest shared one cannot
    // be told from one typed in 1.x. It is the same message the conversation already holds if it was ever synced.
    const { file, s } = dual();
    s.typeIn1x();
    s.typeIn1x();
    s.upgrade();
    s.undoIn2x(2);
    s.typeIn2x();
    expect(shown(s.db, file, s.id).ids).toEqual(s.expected());
    expect(shown(s.db, file, s.id).ids).toEqual([...ids(s.v1.slice(0, 2)), ...ids(s.v1.slice(2)), ...ids(s.v2.slice(2))]);
  });
});

describe("every reader asks the one place", () => {
  test("a session in one set reads from it, an unknown one from none, a session in both is both", () => {
    const { s } = dual();
    s.typeIn1x();
    s.upgrade();
    s.db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES ('ses_old_only', '/o', 't', 1, 1)").run();
    addV1Message(s.db, { id: "msg_o", session: "ses_old_only", role: "user", text: "x", at: 1 });
    importV1Session(s.db, { id: "ses_new_only" }, [{ id: "msg_n", role: "user", text: "x", at: 1 }]);
    expect(opencodeSessionSource(s.db, "ses_old_only")).toBe("v1");
    expect(opencodeSessionSource(s.db, "ses_new_only")).toBe("v2");
    expect(opencodeSessionSource(s.db, s.id)).toBe("both");
    expect(opencodeSessionSource(s.db, "ses_nowhere")).toBeNull();
  });

  test("a store with one set of tables answers from it", () => {
    const old = fresh().db;
    createV1Store(old);
    old.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES ('ses_x', '/d', 't', 1, 1)").run();
    expect(opencodeSessionSource(old, "ses_x")).toBe("v1");
    expect(opencodeSessionSource(old, "ses_other")).toBeNull();
    const next = fresh().db;
    createV2Store(next);
    importV1Session(next, { id: "ses_x" }, [{ id: "msg_1", role: "user", text: "x", at: 1 }]);
    expect(opencodeSessionSource(next, "ses_x")).toBe("v2");
  });

  test("directory, existence, list, read and the delta give one answer, before and after the person goes on in 1.x", () => {
    const { file, s } = dual("ses_same", { directory: "/in-1x", directoryIn2x: "/in-2x" });
    s.typeIn1x();
    s.upgrade();
    for (const moved of [false, true]) {
      if (moved) s.typeIn1x();
      // the session's own row is the 2.x one, the version that owns it from the upgrade on
      expect(opencodeSessionDirectory(s.db, s.id)).toBe("/in-2x");
      expect(readOpencodeSession(s.db, s.id, { dbPath: file })?.directory).toBe("/in-2x");
      expect(listOpencodeSessionIds(s.db, 10)).toContain(s.id);
      expect(sessionExistsInOpencodeDb(s.id, file)).toBe(true);
      expect(shown(s.db, file, s.id).ids).toEqual(s.expected());
    }
  });

  test("the poll reports the session when only its 1.x rows moved", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    const mark = queryOpencodeDelta(file, 0).globalMax;
    s.typeIn1x();
    expect(queryOpencodeDelta(file, mark).sessionIds).toEqual([s.id]);
  });
});

/** A handle that records every statement with its parameters and how many rows it returned. */
function recording(db: Database): { sql: OpencodeSql; seen: { sql: string; params: unknown[]; rows: number }[] } {
  const seen: { sql: string; params: unknown[]; rows: number }[] = [];
  return {
    seen,
    sql: {
      query(sql) {
        const statement = db.query(sql);
        return {
          get: (...params) => { const row = statement.get(...params); seen.push({ sql, params, rows: row ? 1 : 0 }); return row; },
          all: (...params) => { const rows = statement.all(...params); seen.push({ sql, params, rows: rows.length }); return rows; },
        };
      },
    },
  };
}

describe("the size limit counts the 1.x rows added to the list", () => {
  /** An upgraded session whose 2.x tables are small, then `turns` more prompts and answers typed in 1.x. */
  function grown(turns: number) {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    for (let i = 0; i < turns; i++) s.typeIn1x();
    const v2Bytes = (s.db.query("SELECT (SELECT sum(length(data)) FROM session_message) + (SELECT sum(length(data)) FROM session_part) AS n").get() as { n: number }).n;
    return { file, s, v2Bytes };
  }
  const read = (file: string, s: DualSession, limits: { rows: number; bytes: number }) => readOpencodeSession(s.db, s.id, { dbPath: file, limits });

  test("added messages past the row cap refuse the session, though the 2.x tables alone fit", () => {
    const { file, s } = grown(3);
    // 2.x holds 2 messages and 1 part, 1.x added 6 messages and 6 parts
    expect(() => read(file, s, { rows: 5, bytes: 1_000_000 })).toThrow(OPENCODE_LIMIT_ERROR);
    expect(read(file, s, { rows: 6, bytes: 1_000_000 })).not.toBeNull();
  });

  test("added parts past the row cap refuse it, with the messages under it", () => {
    const { file, s } = grown(1);
    for (let i = 0; i < 6; i++) s.db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,1,1,?)").run(`prt_extra${i}`, s.v1[3].id, s.id, JSON.stringify({ type: "text", text: "more" }));
    // 2 added messages, 8 added parts
    expect(() => read(file, s, { rows: 7, bytes: 1_000_000 })).toThrow(OPENCODE_LIMIT_ERROR);
    expect(read(file, s, { rows: 8, bytes: 1_000_000 })).not.toBeNull();
  });

  test("added bytes past the byte cap refuse it, the 2.x tables counted in", () => {
    const { file, s, v2Bytes } = grown(1);
    const added = (s.db.query("SELECT (SELECT sum(length(data)) FROM message WHERE time_created > 1000 + 10 * 2) + (SELECT sum(length(data)) FROM part WHERE time_created > 1000 + 10 * 2) AS n").get() as { n: number }).n;
    expect(() => read(file, s, { rows: 100, bytes: v2Bytes + added - 1 })).toThrow(OPENCODE_LIMIT_ERROR);
    expect(read(file, s, { rows: 100, bytes: v2Bytes + added })).not.toBeNull();
  });
});

describe("what it costs", () => {
  test("an idle poll asks which tables there are and for the newest change, and reads no session", () => {
    const { s } = dual();
    s.typeIn1x();
    s.upgrade();
    const rec = recording(s.db);
    const mark = queryOpencodeStoreDelta(rec.sql, 0).globalMax;
    rec.seen.length = 0;
    expect(queryOpencodeStoreDelta(rec.sql, mark)).toEqual({ globalMax: mark, sessionIds: [] });
    expect(rec.seen).toHaveLength(3);
    for (const x of rec.seen) expect(x.sql).toMatch(/FROM sqlite_master|MAX\(time_updated\)/);
    expect(rec.seen.some((x) => /session_id|message_id/.test(x.sql))).toBe(false);
  });

  test("a read seeks: the same few statements however long the session is, and it takes from 1.x only what is after the cutoff", () => {
    const costs: { statements: number; oneXRows: number }[] = [];
    for (const turns of [3, 150]) {
      const { file, s } = dual(`ses_cost${turns}`);
      for (let i = 0; i < turns; i++) s.typeIn1x();
      s.upgrade();
      s.typeIn1x();
      s.typeIn2x();
      const rec = recording(s.db);
      const read = readOpencodeSession(rec.sql, s.id, { dbPath: file });
      expect(parseTranscriptFor("opencode", read!.content!).map((m) => m.uuid)).toEqual(s.expected());
      const oneX = rec.seen.filter((x) => /FROM (message|part)\b/.test(x.sql) && !/session_message|session_part/.test(x.sql.replace(/EXISTS \(SELECT 1 FROM session_message[^)]*\)/, "")));
      costs.push({ statements: rec.seen.length, oneXRows: oneX.reduce((n, x) => n + x.rows, 0) });
      expect(file).toBeTruthy();
    }
    expect(costs[1].statements).toBe(costs[0].statements);
    // the legacy summary lookup and the cutoff each name one row, the typed-in-1.x rows are the two messages and their parts
    expect(costs[1].oneXRows).toBe(costs[0].oneXRows);
  });

  test("the cutoff, the 1.x messages and their parts are index seeks, and 2.x is probed by its primary key", () => {
    const { file, s } = dual();
    s.typeIn1x();
    s.upgrade();
    s.typeIn1x();
    const rec = recording(s.db);
    readOpencodeSession(rec.sql, s.id, { dbPath: file });
    const plan = (like: RegExp) => {
      const found = rec.seen.filter((x) => like.test(x.sql));
      expect(found).toHaveLength(1);
      return (s.db.query(`EXPLAIN QUERY PLAN ${found[0].sql}`).all(...(found[0].params as any[])) as { detail: string }[]).map((row) => row.detail);
    };
    const cut = plan(/EXISTS \(SELECT 1 FROM session_message s/);
    expect(cut).toContain("SEARCH m USING COVERING INDEX message_session_time_created_id_idx (session_id=?)");
    expect(cut).toContain("SEARCH s EXISTS USING COVERING INDEX sqlite_autoindex_session_message_1 (id=?)");
    const after = plan(/FROM message WHERE session_id = \? AND \(time_created, id\) >/);
    expect(after).toEqual(["SEARCH message USING INDEX message_session_time_created_id_idx (session_id=? AND (time_created,id)>(?,?))"]);
    expect(plan(/FROM part WHERE message_id IN/)).toEqual(["SEARCH part USING INDEX part_message_id_id_idx (message_id=?)"]);
    for (const detail of [...cut, ...after]) expect(detail).not.toMatch(/^SCAN|TEMP B-TREE/);
  });
});
