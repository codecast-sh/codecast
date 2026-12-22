// The OpenCode readers over a 2.x store, a 1.x store, both (an upgraded file) and neither.
// Every database here is built by test-helpers/opencodeV2Store.ts: OpenCode's real 2.x schema with hand-written rows.
// They are not recorded sessions. Read that file's header before trusting any shape below.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpencodeStorageWatcher, assembleOpencodeSession, opencodeSessionLookup, queryOpencodeDelta, resolveOpencodeSessionCwd, sessionExistsInOpencodeDb, sessionMissingFromOpencodeDb } from "./opencodeStorage.js";
import type { OpencodeDelta } from "./opencodeStorageQuery.js";
import { OPENCODE_LIMIT_ERROR, opencodeStoreKind, readOpencodeSession, resetUnreadableOpencodeStoreWarnings, type OpencodeSql } from "./opencodeStorageQuery.js";
import { classifyApiErrorBanner } from "@codecast/shared/contracts";
import { classifyOpencodeTranscriptTail } from "./workers/ingestMetadata.js";
import { readOpencodeIngest } from "./workers/ingestDatabase.js";
import { parseTranscriptFor } from "./parser.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { clearPosition, setPosition } from "./positionTracker.js";
import { isolateCodecastDir, pointCodecastDir } from "./test-helpers/codecastDir.js";
import { buildBootGraph } from "./bench/bootGraph.js";
import { addV2Message, addV2Part, addV2Session, createEarlyV2Store, createV1Store, createV2Store } from "./test-helpers/opencodeV2Store.js";

const isolated = isolateCodecastDir("cast-test-opencode-v2-");
const dirs: string[] = [];
afterAll(() => {
  isolated.restore();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => resetUnreadableOpencodeStoreWarnings());

function tmpDb(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-oc2-"));
  dirs.push(dir);
  return { dir, file: path.join(dir, "opencode.db") };
}

/** queryOpencodeDelta that remembers what each poll saw, so a test waits for a poll and not for a clock. */
function countingQuery() {
  const deltas: OpencodeDelta[] = [];
  return { deltas, query: (dbPath: string, watermark: number) => { const delta = queryOpencodeDelta(dbPath, watermark); deltas.push(delta); return delta; } };
}

function open(file: string): Database {
  return new Database(file);
}

const model = { id: "big-pickle", providerID: "opencode" };
const completedTool = (id: string, name: string, input: Record<string, unknown>, text: string) => ({
  type: "tool", id, name, state: { status: "completed", input, content: [{ type: "text", text }] }, time: { created: 1 },
});

/** A 2.x session holding every message and part kind the transcript maps, plus kinds it skips. */
function seedFullV2(db: Database, session = "ses_full", blobDir?: string): void {
  addV2Session(db, { id: session, directory: "/work/proj", title: "Full session", parent_id: "ses_Parent", agent: "build", created: 1000, updated: 1900 });
  addV2Message(db, { id: "msg_u1", session, type: "user", seq: 0, data: { text: "hello", files: [{ mime: "image/png", data: "QUJD", name: "a.png", source: { type: "file" } }], time: { created: 1000 } } });
  addV2Message(db, { id: "msg_a1", session, type: "assistant", seq: 1, data: { agent: "build", model, content: [], time: { created: 1100, completed: 1200 } } });
  // ordinals deliberately inserted out of order: the reader sorts by ordinal
  addV2Part(db, { message: "msg_a1", session, ordinal: 2, data: completedTool("call_1", "bash", { command: "ls" }, "file.txt") });
  addV2Part(db, { message: "msg_a1", session, ordinal: 0, data: { type: "reasoning", text: "thinking" } });
  addV2Part(db, { message: "msg_a1", session, ordinal: 1, data: { type: "text", text: "answer" } });
  addV2Part(db, { message: "msg_a1", session, ordinal: 3, data: { type: "tool", id: "call_2", name: "read", state: { status: "error", input: { path: "/x" }, error: { type: "tool.execution", message: "no such file" } }, time: { created: 1 } } });
  addV2Part(db, { message: "msg_a1", session, ordinal: 4, data: { type: "tool", id: "call_3", name: "grep", state: { status: "running", input: { q: "x" }, metadata: {} }, time: { created: 1 } } });
  addV2Part(db, { message: "msg_a1", session, ordinal: 5, data: { type: "hologram", text: "unknown content type" } });
  addV2Message(db, { id: "msg_c1", session, type: "compaction", seq: 2, data: { status: "completed", reason: "auto", summary: "the summary", time: { created: 1300 } } });
  addV2Message(db, { id: "msg_s1", session, type: "agent-switched", seq: 3, data: { agent: "plan", time: { created: 1400 } } });
  addV2Message(db, { id: "msg_x1", session, type: "teleport", seq: 4, data: { time: { created: 1500 } } });
  const files = blobDir ? [{ mime: "image/png", uri: "media:" + HASH, name: "b.png" }] : [];
  addV2Message(db, { id: "msg_u2", session, type: "user", seq: 5, data: { text: "second", files, time: { created: 1600 } } });
}

const HASH = "ab".repeat(32);

describe("which store a database holds (point 1)", () => {
  test("by its tables, looked at on every open", () => {
    const { file } = tmpDb();
    const db = open(file);
    expect(opencodeStoreKind(db)).toBe("neither");
    createV1Store(db);
    expect(opencodeStoreKind(db)).toBe("v1");
    createV2Store(db);
    expect(opencodeStoreKind(db)).toBe("both");
    db.close();
    const only = tmpDb();
    const v2 = open(only.file);
    createV2Store(v2);
    expect(opencodeStoreKind(v2)).toBe("v2");
    v2.close();
  });

  test("an upgrade while the daemon runs is seen by the next poll, with no restart", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV1Store(db);
    db.query("INSERT INTO session (id, directory, time_created, time_updated) VALUES ('ses_old', '/o', 1000, 1000)").run();
    expect(queryOpencodeDelta(file, 0).sessionIds).toEqual(["ses_old"]);
    createV2Store(db);
    addV2Session(db, { id: "ses_new", created: 5000 });
    expect(queryOpencodeDelta(file, 1000).sessionIds).toEqual(["ses_new"]);
    db.close();
  });
});

describe("reading a 2.x session into the transcript (point 3)", () => {
  test("maps every kind the 1.x reader maps, in seq and ordinal order, and skips what it does not know", () => {
    const { dir, file } = tmpDb();
    fs.mkdirSync(path.join(dir, "blobs"));
    fs.writeFileSync(path.join(dir, "blobs", HASH), Buffer.from("PNGBYTES"));
    const db = open(file);
    createV2Store(db);
    seedFullV2(db, "ses_full", dir);
    db.query("INSERT INTO blob_v2 (id, session_id, hash, mime, bytes, time_created, time_updated) VALUES ('blb_1', 'ses_full', ?, 'image/png', 8, 1, 1)").run(HASH);
    db.close();

    const content = assembleOpencodeSession("ses_full", file)!;
    const messages = parseTranscriptFor("opencode", content);
    expect(messages.map((m) => [m.uuid, m.role])).toEqual([["msg_u1", "user"], ["msg_a1", "assistant"], ["msg_c1", "assistant"], ["msg_u2", "user"]]);

    const [user, assistant, compaction, second] = messages;
    expect(user.content).toBe("hello");
    expect(user.images).toEqual([{ mediaType: "image/png", data: "QUJD" }]);
    expect(assistant.content).toBe("answer");
    expect(assistant.thinking).toBe("thinking");
    expect(assistant.model).toBe("big-pickle");
    expect(assistant.toolCalls).toEqual([
      { id: "call_1", name: "bash", input: { command: "ls" } },
      { id: "call_2", name: "read", input: { path: "/x" } },
      { id: "call_3", name: "grep", input: { q: "x" } },
    ]);
    // a finished tool carries its output, a failed one its error, a running one nothing yet
    expect(assistant.toolResults).toEqual([
      { toolUseId: "call_1", content: "file.txt" },
      { toolUseId: "call_2", content: "no such file", isError: true },
    ]);
    expect(compaction.content).toBe("the summary");
    // the blob store keeps the bytes in <data>/blobs/<hash>
    expect(second.images).toEqual([{ mediaType: "image/png", data: Buffer.from("PNGBYTES").toString("base64") }]);
  });

  test("title, directory, subagent parent and agent come from session_v2", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    seedFullV2(db);
    const read = readOpencodeSession(db, "ses_full", { dbPath: file })!;
    expect(read).toMatchObject({ source: "v2", directory: "/work/proj", title: "Full session", parentId: "ses_Parent", agent: "build" });
    expect(JSON.parse(read.content!).info).toMatchObject({ id: "ses_full", title: "Full session", directory: "/work/proj" });
    db.close();
    expect(resolveOpencodeSessionCwd("ses_full", file)).toBe("/work/proj");
  });

  test("a media ref whose blob is gone, or that is not an image, is skipped and the session still reads", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_m" });
    addV2Message(db, { id: "msg_m", session: "ses_m", type: "user", seq: 0, data: { text: "see", files: [{ mime: "image/png", uri: "media:" + HASH }, { mime: "application/pdf", uri: "media:" + "cd".repeat(32) }], time: { created: 1 } } });
    db.close();
    const [message] = parseTranscriptFor("opencode", assembleOpencodeSession("ses_m", file)!);
    expect(message.content).toBe("see");
    expect(message.images).toBeUndefined();
  });

  test("an older upload's bytes come from the blob table", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_l" });
    addV2Message(db, { id: "msg_l", session: "ses_l", type: "user", seq: 0, data: { text: "x", files: [{ mime: "image/png", uri: "media:" + HASH }], time: { created: 1 } } });
    db.query("INSERT INTO blob (hash, mime, bytes, data, time_created) VALUES (?, 'image/png', 3, ?, 1)").run(HASH, Buffer.from("old"));
    db.close();
    const [message] = parseTranscriptFor("opencode", assembleOpencodeSession("ses_l", file)!);
    expect(message.images).toEqual([{ mediaType: "image/png", data: Buffer.from("old").toString("base64") }]);
  });

  test("a row that is not JSON, or an unknown message type, never breaks the session", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_bad" });
    db.query("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_bad', 'ses_bad', 'user', 0, 1, 1, '{not json')").run();
    addV2Message(db, { id: "msg_ok", session: "ses_bad", type: "user", seq: 1, data: { text: "still here", time: { created: 2 } } });
    db.close();
    expect(parseTranscriptFor("opencode", assembleOpencodeSession("ses_bad", file)!).map((m) => m.content)).toEqual(["still here"]);
  });
});

describe("a failed turn (point 4)", () => {
  const goLimit = {
    type: "provider.go-limit", status: 429,
    message: "OpenCode Go weekly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.",
    response: { body: '{"error":{"type":"GoUsageLimitError","metadata":{"limitName":"weekly"}}}' },
  };

  function failedSession(extra: Record<string, unknown>): string {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_f" });
    addV2Message(db, { id: "msg_fu", session: "ses_f", type: "user", seq: 0, data: { text: "go", time: { created: 1 } } });
    addV2Message(db, { id: "msg_fa", session: "ses_f", type: "assistant", seq: 1, data: { agent: "build", model, content: [], time: { created: 2 }, ...extra } });
    db.close();
    return assembleOpencodeSession("ses_f", file)!;
  }

  test("keeps the banner of today and the error type for what comes after", () => {
    const content = failedSession({ error: goLimit });
    const failed = parseTranscriptFor("opencode", content)[1];
    expect(failed.content).toBe(`⚠ Turn stopped: ${goLimit.message}`);
    expect(classifyApiErrorBanner(failed.content)).toBe("error");
    const info = JSON.parse(content).messages[1].info;
    expect(info.error).toEqual({ name: "provider.go-limit", data: { message: goLimit.message, statusCode: 429, responseBody: goLimit.response.body } });
  });

  test("a turn that is still retrying is not a failed turn", () => {
    const content = failedSession({ retry: { attempt: 2, at: 99, error: goLimit } });
    expect(parseTranscriptFor("opencode", content).map((m) => m.uuid)).toEqual(["msg_fu"]);
    expect(classifyOpencodeTranscriptTail(content)).toBe("active");
    // and the same message that settles (retry cleared) is
    expect(parseTranscriptFor("opencode", failedSession({ error: goLimit, time: { created: 2, completed: 3 } })).map((m) => m.uuid)).toEqual(["msg_fu", "msg_fa"]);
  });

  test("a turn that failed before any assistant message shows its error once", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_i" });
    addV2Message(db, { id: "msg_iu", session: "ses_i", type: "user", seq: 0, data: { text: "go", time: { created: 1 } } });
    addV2Message(db, { id: "msg_ii", session: "ses_i", type: "idle", seq: 1, data: { outcome: "failed", error: { type: "provider.auth", message: "bad key" }, time: { created: 2 } } });
    // an idle that repeats the error an assistant message already carries adds nothing
    addV2Message(db, { id: "msg_ia", session: "ses_i", type: "assistant", seq: 2, data: { agent: "b", model, content: [], error: { type: "provider.auth", message: "bad key 2" }, time: { created: 3 } } });
    addV2Message(db, { id: "msg_ij", session: "ses_i", type: "idle", seq: 3, data: { outcome: "failed", error: { type: "provider.auth", message: "bad key 2" }, time: { created: 4 } } });
    db.close();
    expect(parseTranscriptFor("opencode", assembleOpencodeSession("ses_i", file)!).map((m) => [m.uuid, m.content])).toEqual([
      ["msg_iu", "go"], ["msg_ii", "⚠ Turn stopped: bad key"], ["msg_ia", "⚠ Turn stopped: bad key 2"],
    ]);
  });
});

describe("a file that holds both generations (point 2)", () => {
  /** A 1.x session with a compaction, and the 2.x rows the import makes of it (ids and times kept). */
  function upgradedStore() {
    const { file } = tmpDb();
    const db = open(file);
    createV1Store(db);
    db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES ('ses_up', '/u', 'old', 1000, 1500)").run();
    db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES ('ses_only1', '/o', 'only', 1000, 1100)").run();
    const v1 = (id: string, session: string, data: object, t: number) => db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)").run(id, session, t, t, JSON.stringify(data));
    const v1p = (id: string, message: string, session: string, data: object, t: number) => db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)").run(id, message, session, t, t, JSON.stringify(data));
    v1("msg_u", "ses_up", { role: "user", time: { created: 1000 } }, 1000);
    v1p("prt_u", "msg_u", "ses_up", { type: "text", text: "hello" }, 1000);
    v1("msg_a", "ses_up", { role: "assistant", modelID: "big-pickle", time: { created: 1100, completed: 1200 } }, 1200);
    v1p("prt_a", "msg_a", "ses_up", { type: "text", text: "hi" }, 1200);
    v1("msg_cu", "ses_up", { role: "user", time: { created: 1300 } }, 1300);
    v1p("prt_cu", "msg_cu", "ses_up", { type: "compaction", auto: true }, 1300);
    v1("msg_cs", "ses_up", { role: "assistant", parentID: "msg_cu", summary: true, time: { created: 1310, completed: 1500 } }, 1500);
    v1p("prt_cs", "msg_cs", "ses_up", { type: "text", text: "the summary" }, 1500);
    v1("msg_o", "ses_only1", { role: "user", time: { created: 1000 } }, 1100);
    v1p("prt_o", "msg_o", "ses_only1", { type: "text", text: "only in the old tables" }, 1100);
    const beforeUpgrade = queryOpencodeDelta(file, 0);

    createV2Store(db);
    addV2Session(db, { id: "ses_up", directory: "/u", title: "old", created: 1000, updated: 1500 });
    addV2Message(db, { id: "msg_u", session: "ses_up", type: "user", seq: 0, created: 1000, updated: 1000, data: { text: "hello", time: { created: 1000 } } });
    addV2Message(db, { id: "msg_a", session: "ses_up", type: "assistant", seq: 1, created: 1100, updated: 1200, data: { agent: "build", model, content: [], time: { created: 1100, completed: 1200 } } });
    addV2Part(db, { message: "msg_a", session: "ses_up", ordinal: 0, updated: 1200, data: { type: "text", text: "hi" } });
    // the import keeps the compaction under the id of the prompt that started it and drops the summary message
    addV2Message(db, { id: "msg_cu", session: "ses_up", type: "compaction", seq: 2, created: 1300, updated: 1500, data: { status: "completed", reason: "auto", summary: "the summary", time: { created: 1300 } } });
    return { file, db, beforeUpgrade };
  }

  test("an upgrade does not make an imported session look changed", () => {
    const { file, db, beforeUpgrade } = upgradedStore();
    expect(beforeUpgrade.sessionIds.sort()).toEqual(["ses_only1", "ses_up"]);
    const afterUpgrade = queryOpencodeDelta(file, beforeUpgrade.globalMax);
    expect(afterUpgrade).toEqual({ globalMax: beforeUpgrade.globalMax, sessionIds: [] });
    db.close();
  });

  test("with no watermark every session comes once, a session in both from both sets with the 2.x row for its title", () => {
    const { file, db } = upgradedStore();
    db.query("UPDATE session_v2 SET title = 'from v2' WHERE id = 'ses_up'").run();
    expect(queryOpencodeDelta(file, 0).sessionIds.sort()).toEqual(["ses_only1", "ses_up"]);
    const read = readOpencodeSession(db, "ses_up", { dbPath: file })!;
    expect(read).toMatchObject({ source: "both", title: "from v2" });
    expect(readOpencodeSession(db, "ses_only1", { dbPath: file })).toMatchObject({ source: "v1", directory: "/o" });
    db.close();
    expect(parseTranscriptFor("opencode", assembleOpencodeSession("ses_only1", file)!)[0].content).toBe("only in the old tables");
  });

  test("the transcript keeps the message ids a synced conversation already holds, so nothing is sent twice", () => {
    const { file, db } = upgradedStore();
    const after = parseTranscriptFor("opencode", assembleOpencodeSession("ses_up", file)!);
    // before the upgrade (1.x reader, same rows): the prompt that started the compaction has no body and is dropped,
    // the summary shows under the summary message's id
    db.query("DELETE FROM session_v2").run();
    const before = parseTranscriptFor("opencode", assembleOpencodeSession("ses_up", file)!);
    db.close();
    expect(before.map((m) => [m.uuid, m.content])).toEqual([["msg_u", "hello"], ["msg_a", "hi"], ["msg_cs", "the summary"]]);
    expect(after.map((m) => [m.uuid, m.content])).toEqual(before.map((m) => [m.uuid, m.content]));
  });

  test("a file without the old tables names the summary after the compaction message, the id 2.x holds", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_c" });
    addV2Message(db, { id: "msg_cu", session: "ses_c", type: "compaction", seq: 0, data: { status: "completed", reason: "auto", summary: "s", time: { created: 1 } } });
    db.close();
    expect(parseTranscriptFor("opencode", assembleOpencodeSession("ses_c", file)!).map((m) => m.uuid)).toEqual(["msg_cu"]);
  });

  test("the watcher, resumed from its saved watermark across an upgrade, emits only what changed after it", async () => {
    const { file, db, beforeUpgrade } = upgradedStore();
    db.close();
    clearPosition(file);
    const { setPosition } = await import("./positionTracker.js");
    setPosition(file, beforeUpgrade.globalMax);
    const polls = countingQuery();
    const watcher = new OpencodeStorageWatcher(file, 20, { queryDelta: polls.query });
    const emitted: string[] = [];
    watcher.on("session", (event) => emitted.push(event.sessionId));
    const seen = new Promise<void>((resolve) => watcher.on("session", (event) => { if (event.sessionId === "ses_up") resolve(); }));
    watcher.start();
    // the first poll runs on its own: the upgraded file has nothing past the watermark
    await pollUntil(() => polls.deltas.length >= 1, "first poll");
    await new Promise((resolve) => setImmediate(resolve));
    expect(polls.deltas[0].sessionIds).toEqual([]);
    expect(emitted).toEqual([]);
    const writer = open(file);
    writer.query("UPDATE session_message SET time_updated = ? WHERE id = 'msg_a'").run(beforeUpgrade.globalMax + 1);
    writer.close();
    await seen;
    expect(emitted).toEqual(["ses_up"]);
    watcher.stop();
    clearPosition(file);
  });
});

describe("a database with neither set of tables (point 5)", () => {
  test("is not an empty store: the poll says so, a lookup says unknown, nothing is deleted or relaunched on it", () => {
    const { file } = tmpDb();
    const db = open(file);
    db.run("CREATE TABLE something_else (id TEXT)");
    db.close();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(queryOpencodeDelta(file, 0)).toEqual({ globalMax: 0, sessionIds: [], unreadable: true });
    expect(opencodeSessionLookup("ses_any", file)).toBe("unknown");
    expect(opencodeSessionLookup("ses_any", file)).toBe("unknown");
    expect(sessionExistsInOpencodeDb("ses_any", file)).toBe(false);
    expect(sessionMissingFromOpencodeDb("ses_any", file)).toBe(false);
    expect(assembleOpencodeSession("ses_any", file)).toBeNull();
    // said once for the file, however many readers ask
    expect(warn.mock.calls.filter((call) => String(call[0]).includes("cannot be read")).length).toBe(1);
    warn.mockRestore();
  });

  test("a store that is read and lacks the session is absent, a missing file has no sessions", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_here" });
    db.close();
    expect(opencodeSessionLookup("ses_here", file)).toBe("present");
    expect(opencodeSessionLookup("ses_gone", file)).toBe("absent");
    expect(sessionMissingFromOpencodeDb("ses_gone", file)).toBe(true);
    expect(opencodeSessionLookup("ses_gone", path.join(path.dirname(file), "nope.db"))).toBe("absent");
  });

  test("the ingest read fails on it, so the caller never prunes what it synced", async () => {
    const { file } = tmpDb();
    const db = open(file);
    db.run("CREATE TABLE something_else (id TEXT)");
    db.close();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    await expect(readOpencodeIngest(file, "ses_any")).rejects.toThrow("neither");
    warn.mockRestore();
  });

  test("the watcher advances nothing and says so once", async () => {
    const { file } = tmpDb();
    const db = open(file);
    db.run("CREATE TABLE something_else (id TEXT)");
    db.close();
    clearPosition(file);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const polls = countingQuery();
    const watcher = new OpencodeStorageWatcher(file, 20, { queryDelta: polls.query });
    const errors: Error[] = [];
    watcher.on("error", (error) => errors.push(error));
    const emitted: string[] = [];
    watcher.on("session", (event) => emitted.push(event.sessionId));
    watcher.start();
    await pollUntil(() => polls.deltas.length >= 1, "first poll");
    await new Promise((resolve) => setImmediate(resolve));
    watcher.stop();
    expect(polls.deltas[0].unreadable).toBe(true);
    expect(emitted).toEqual([]);
    expect(errors).toEqual([]);
    expect(warn.mock.calls.filter((call) => String(call[0]).includes("cannot be read")).length).toBe(1);
    warn.mockRestore();
    clearPosition(file);
  });
});

describe("change detection while a turn streams (point 6)", () => {
  // 2.x writes a part row with time_updated = event.created for every part it adds or changes, tool parts included,
  // and updates the message row (drizzle's $onUpdate stamps time_updated) when its envelope changes:
  // packages/core/src/session/projector.ts appendAssistantPart / updateAssistantPart / updateMessage.
  function streaming() {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_s", created: 1000 });
    addV2Message(db, { id: "msg_su", session: "ses_s", type: "user", seq: 0, created: 1000, data: { text: "go", time: { created: 1000 } } });
    addV2Message(db, { id: "msg_sa", session: "ses_s", type: "assistant", seq: 1, created: 1100, data: { agent: "b", model, content: [], time: { created: 1100 } } });
    addV2Part(db, { message: "msg_sa", session: "ses_s", ordinal: 0, updated: 1100, data: { type: "tool", id: "call_1", name: "bash", state: { status: "running", input: { c: "ls" }, metadata: {} }, time: { created: 1 } } });
    return { file, db, mark: queryOpencodeDelta(file, 0).globalMax };
  }

  test("a tool part that finishes is seen, though nothing else moved", () => {
    const { file, db, mark } = streaming();
    db.query("UPDATE session_part SET time_updated = 1500, data = ? WHERE message_id = 'msg_sa' AND ordinal = 0").run(JSON.stringify(completedTool("call_1", "bash", { c: "ls" }, "done")));
    expect(queryOpencodeDelta(file, mark)).toEqual({ globalMax: 1500, sessionIds: ["ses_s"] });
    db.close();
  });

  test("a new part, a changed message envelope and a new message are each seen", () => {
    const { file, db, mark } = streaming();
    addV2Part(db, { message: "msg_sa", session: "ses_s", ordinal: 1, updated: 1200, data: { type: "text", text: "partial" } });
    expect(queryOpencodeDelta(file, mark).sessionIds).toEqual(["ses_s"]);
    db.query("UPDATE session_part SET time_updated = 1100 WHERE ordinal = 1").run();
    expect(queryOpencodeDelta(file, mark).sessionIds).toEqual([]);
    db.query("UPDATE session_message SET time_updated = 1300, data = ? WHERE id = 'msg_sa'").run(JSON.stringify({ agent: "b", model, content: [], time: { created: 1100, completed: 1300 } }));
    expect(queryOpencodeDelta(file, mark).sessionIds).toEqual(["ses_s"]);
    addV2Message(db, { id: "msg_sn", session: "ses_s", type: "user", seq: 2, created: 1400, data: { text: "next", time: { created: 1400 } } });
    expect(queryOpencodeDelta(file, 1300).sessionIds).toEqual(["ses_s"]);
    db.close();
  });

  test("a row written without a new time_updated is not seen: the poll relies on the stamp 2.x writes", () => {
    const { file, db, mark } = streaming();
    db.query("UPDATE session_part SET data = ? WHERE ordinal = 0").run(JSON.stringify(completedTool("call_1", "bash", {}, "silent")));
    expect(queryOpencodeDelta(file, mark).sessionIds).toEqual([]);
    db.close();
  });

  test("a read of one session and the existence check use an index on every table", () => {
    const { file, db } = streaming();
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
    readOpencodeSession(recording, "ses_s", { dbPath: file, limits: { rows: 1000, bytes: 1_000_000 } });
    const sessionQueries = seen.filter(({ sql }) => /session_(v2|message|part)/.test(sql) && !/sqlite_master|PRAGMA/.test(sql));
    expect(sessionQueries.length).toBeGreaterThanOrEqual(5);
    for (const { sql, params } of sessionQueries) {
      const plan = (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as any[])) as { detail: string }[]).map((row) => row.detail);
      for (const detail of plan) {
        expect({ sql, detail }).toEqual({ sql, detail: expect.not.stringMatching(/^SCAN session_(v2|message|part)\b/) });
        expect({ sql, detail }).toEqual({ sql, detail: expect.not.stringContaining("TEMP B-TREE") });
      }
      expect(plan.some((detail) => /USING (COVERING )?INDEX|USING INTEGER PRIMARY KEY|PRIMARY KEY/.test(detail))).toBe(true);
    }
    db.close();
  });
});

describe("the size and row limits (point 7)", () => {
  test("rows past the cap, and bytes past the cap counting media a message refers to, refuse the session", () => {
    const { dir, file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_big" });
    for (let i = 0; i < 3; i++) addV2Message(db, { id: `msg_b${i}`, session: "ses_big", type: "user", seq: i, data: { text: "x", time: { created: 1 } } });
    expect(() => readOpencodeSession(db, "ses_big", { dbPath: file, limits: { rows: 2, bytes: 1_000_000 } })).toThrow(OPENCODE_LIMIT_ERROR);
    expect(readOpencodeSession(db, "ses_big", { dbPath: file, limits: { rows: 3, bytes: 1_000_000 } })).not.toBeNull();

    addV2Message(db, { id: "msg_img", session: "ses_big", type: "user", seq: 3, data: { text: "pic", files: [{ mime: "image/png", uri: "media:" + HASH }], time: { created: 1 } } });
    fs.mkdirSync(path.join(dir, "blobs"));
    fs.writeFileSync(path.join(dir, "blobs", HASH), Buffer.alloc(5000));
    db.query("INSERT INTO blob_v2 (id, session_id, hash, mime, bytes, time_created, time_updated) VALUES ('blb_1', 'ses_big', ?, 'image/png', 5000, 1, 1)").run(HASH);
    expect(() => readOpencodeSession(db, "ses_big", { dbPath: file, limits: { rows: 100, bytes: 2000 } })).toThrow(OPENCODE_LIMIT_ERROR);
    expect(readOpencodeSession(db, "ses_big", { dbPath: file, limits: { rows: 100, bytes: 20_000 } })).not.toBeNull();
    db.close();
  });

  test("the ingest worker's read applies them to a 2.x session", async () => {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    seedFullV2(db);
    db.close();
    const result = await readOpencodeIngest(file, "ses_full");
    expect(result).toMatchObject({ sessionExists: true, cwd: "/work/proj", agentName: "build" });
    expect(parseTranscriptFor("opencode", result.content!).length).toBeGreaterThan(0);
    expect(await readOpencodeIngest(file, "ses_missing")).toEqual({ content: "", sessionExists: false });
  });
});

describe("an early 2.x store, before session_part existed", () => {
  // session_v2 and session_message came with migration 20260804233008, session_part with 20261029002625. Between the
  // two the assistant content is inline in session_message.data.
  function earlyStore() {
    const { file } = tmpDb();
    const db = open(file);
    createEarlyV2Store(db);
    addV2Session(db, { id: "ses_early", directory: "/work/early", created: 1000 });
    addV2Message(db, { id: "msg_eu", session: "ses_early", type: "user", seq: 0, data: { text: "hi", time: { created: 1000 } } });
    addV2Message(db, { id: "msg_ea", session: "ses_early", type: "assistant", seq: 1, data: { agent: "b", model, time: { created: 1100, completed: 1200 }, content: [{ type: "text", text: "inline answer" }, completedTool("call_e", "bash", { c: "ls" }, "out")] } });
    return { file, db };
  }

  test("the poll, the existence check and the read work without the part table", () => {
    const { file, db } = earlyStore();
    expect(opencodeStoreKind(db)).toBe("v2");
    expect(queryOpencodeDelta(file, 0)).toEqual({ globalMax: 1001, sessionIds: ["ses_early"] });
    expect(queryOpencodeDelta(file, 1001).sessionIds).toEqual([]);
    db.query("UPDATE session_message SET time_updated = 1500 WHERE id = 'msg_ea'").run();
    expect(queryOpencodeDelta(file, 1001)).toEqual({ globalMax: 1500, sessionIds: ["ses_early"] });
    db.close();
    expect(opencodeSessionLookup("ses_early", file)).toBe("present");
    const messages = parseTranscriptFor("opencode", assembleOpencodeSession("ses_early", file)!);
    expect(messages.map((m) => [m.uuid, m.content])).toEqual([["msg_eu", "hi"], ["msg_ea", "inline answer"]]);
    expect(messages[1].toolResults).toEqual([{ toolUseId: "call_e", content: "out" }]);
  });

  test("the ingest read, with its limits, works too, and a store without the lineage columns reads", async () => {
    const { file, db } = earlyStore();
    db.close();
    const result = await readOpencodeIngest(file, "ses_early");
    expect(result).toMatchObject({ sessionExists: true, storeSource: "v2", cwd: "/work/early" });
    expect(parseTranscriptFor("opencode", result.content!).length).toBe(2);
    // a pre-lineage session_v2 (no parent_id, no agent) still reads, with no parent
    const old = tmpDb();
    const odb = open(old.file);
    odb.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, title TEXT, version TEXT, slug TEXT, time_created INTEGER, time_updated INTEGER)");
    odb.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)");
    odb.run("INSERT INTO session_v2 VALUES ('ses_nl', 'p', '/w', 't', '2', 's', 1, 1)");
    odb.query("INSERT INTO session_message VALUES ('msg_nl', 'ses_nl', 'user', 0, 1, 1, ?)").run(JSON.stringify({ text: "x", time: { created: 1 } }));
    expect(readOpencodeSession(odb, "ses_nl", { dbPath: old.file })).toMatchObject({ source: "v2", parentId: undefined, agent: undefined });
    odb.close();
  });
});

describe("a !command the person ran (shell message)", () => {
  function shellSession(rows: Record<string, unknown>[]) {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_sh" });
    rows.forEach((data, seq) => addV2Message(db, { id: `msg_sh${seq}`, session: "ses_sh", type: "shell", seq, data: { time: { created: 1000 + seq, completed: 1001 + seq }, ...data } }));
    db.close();
    return parseTranscriptFor("opencode", assembleOpencodeSession("ses_sh", file)!);
  }

  test("shows as a bash tool call with its output, a running one without, a failed one as an error", () => {
    const messages = shellSession([
      { shellID: "sh_1", command: "ls", status: "exited", exit: 0, output: { output: "a.txt\n", cursor: 6, size: 6, truncated: false } },
      { shellID: "sh_2", command: "sleep 99", status: "running", time: { created: 1002 } },
      { shellID: "sh_3", command: "false", status: "exited", exit: 2, output: { output: "boom", cursor: 4, size: 4, truncated: false } },
      { shellID: "sh_4", command: "slow", status: "timeout", output: { output: "", cursor: 0, size: 0, truncated: false } },
    ]);
    expect(messages.map((m) => [m.uuid, m.role, m.toolCalls])).toEqual([
      ["msg_sh0", "assistant", [{ id: "sh_1", name: "bash", input: { command: "ls" } }]],
      ["msg_sh1", "assistant", [{ id: "sh_2", name: "bash", input: { command: "sleep 99" } }]],
      ["msg_sh2", "assistant", [{ id: "sh_3", name: "bash", input: { command: "false" } }]],
      ["msg_sh3", "assistant", [{ id: "sh_4", name: "bash", input: { command: "slow" } }]],
    ]);
    expect(messages.map((m) => m.toolResults)).toEqual([
      [{ toolUseId: "sh_1", content: "a.txt\n" }],
      undefined,
      [{ toolUseId: "sh_3", content: "boom\n[exit 2]", isError: true }],
      [{ toolUseId: "sh_4", content: "[timed out]", isError: true }],
    ]);
  });
});

describe("which failures show, and how often", () => {
  const limit = { type: "provider.go-limit", status: 429, message: "weekly limit reached" };
  const assistant = (seq: number, data: Record<string, unknown>) => ({ id: `msg_f${seq}`, type: "assistant", seq, data: { agent: "b", model, content: [], time: { created: 1000 + seq }, ...data } });

  function turn(rows: { id: string; type: string; seq: number; data: Record<string, unknown> }[], parts: [string, string][] = []): string[] {
    const { file } = tmpDb();
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_t" });
    addV2Message(db, { id: "msg_tu", session: "ses_t", type: "user", seq: 0, data: { text: "go", time: { created: 1 } } });
    for (const row of rows) addV2Message(db, { ...row, session: "ses_t", seq: row.seq + 1 });
    for (const [message, text] of parts) addV2Part(db, { message, session: "ses_t", ordinal: 0, data: { type: "text", text } });
    db.close();
    return parseTranscriptFor("opencode", assembleOpencodeSession("ses_t", file)!).map((m) => `${m.uuid}:${m.content}`);
  }
  const shown = (text: string) => `⚠ Turn stopped: ${text}`;

  test("an errored message that another assistant message follows was retried: no banner", () => {
    const sent = turn([assistant(1, { error: limit }), assistant(2, {}), { id: "msg_fi", type: "idle", seq: 3, data: { outcome: "succeeded", time: { created: 5 } } }], [["msg_f2", "done"]]);
    expect(sent).toEqual(["msg_tu:go", "msg_f2:done"]);
  });

  test("the last errored message of a turn shows once, with the idle that repeats it", () => {
    const sent = turn([assistant(1, { error: limit }), assistant(2, { error: limit }), { id: "msg_fi", type: "idle", seq: 3, data: { outcome: "failed", error: limit, time: { created: 5 } } }]);
    expect(sent).toEqual(["msg_tu:go", `msg_f2:${shown(limit.message)}`]);
  });

  test("a failed auto-compaction shows its banner once, not again for the idle after it", () => {
    const sent = turn([
      { id: "msg_fc", type: "compaction", seq: 1, data: { status: "failed", reason: "auto", error: limit, time: { created: 2 } } },
      { id: "msg_fi", type: "idle", seq: 2, data: { outcome: "failed", error: limit, time: { created: 3 } } },
    ]);
    expect(sent).toEqual(["msg_tu:go", `msg_fc:${shown(limit.message)}`]);
  });

  test("a limit hit after partial output keeps the output and shows the failure once", () => {
    const sent = turn([assistant(1, { error: limit }), { id: "msg_fi", type: "idle", seq: 2, data: { outcome: "failed", error: limit, time: { created: 5 } } }], [["msg_f1", "half an answ"]]);
    expect(sent).toEqual(["msg_tu:go", "msg_f1:half an answ", `msg_f1_failed:${shown(limit.message)}`]);
  });

  test("a turn the person stopped keeps its output and shows no failure", () => {
    const stopped = { type: "aborted", message: "Step interrupted" };
    const sent = turn([assistant(1, { error: stopped }), { id: "msg_fi", type: "idle", seq: 2, data: { outcome: "interrupted", time: { created: 5 } } }], [["msg_f1", "half an answ"]]);
    expect(sent).toEqual(["msg_tu:go", "msg_f1:half an answ"]);
  });

  test("partial output that is retried afterwards shows no failure", () => {
    const sent = turn([assistant(1, { error: limit }), assistant(2, {})], [["msg_f1", "half"], ["msg_f2", "whole"]]);
    expect(sent).toEqual(["msg_tu:go", "msg_f1:half", "msg_f2:whole"]);
  });
});

describe("rows and files the read must not trust", () => {
  test("one old message row that is not JSON does not block an upgraded session", () => {
    const { file } = tmpDb();
    const db = open(file);
    createV1Store(db);
    createV2Store(db);
    db.query("INSERT INTO session (id, directory, time_created, time_updated) VALUES ('ses_m', '/o', 1, 1)").run();
    db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_bad', 'ses_m', 1, 1, '{not json')").run();
    addV2Session(db, { id: "ses_m" });
    addV2Message(db, { id: "msg_m", session: "ses_m", type: "user", seq: 0, data: { text: "still readable", time: { created: 1 } } });
    expect(readOpencodeSession(db, "ses_m", { dbPath: file })?.source).toBe("both");
    db.close();
    expect(parseTranscriptFor("opencode", assembleOpencodeSession("ses_m", file)!).map((m) => m.content)).toEqual(["still readable"]);
  });

  test("a blob file that is a link is not read", () => {
    const { dir, file } = tmpDb();
    const outside = path.join(dir, "outside.bin");
    fs.writeFileSync(outside, "secret bytes");
    fs.mkdirSync(path.join(dir, "blobs"));
    fs.symlinkSync(outside, path.join(dir, "blobs", HASH));
    const db = open(file);
    createV2Store(db);
    addV2Session(db, { id: "ses_l" });
    addV2Message(db, { id: "msg_l", session: "ses_l", type: "user", seq: 0, data: { text: "x", files: [{ mime: "image/png", uri: "media:" + HASH }], time: { created: 1 } } });
    db.query("INSERT INTO blob_v2 (id, session_id, hash, mime, bytes, time_created, time_updated) VALUES ('blb_1', 'ses_l', ?, 'image/png', 12, 1, 1)").run(HASH);
    db.close();
    const [message] = parseTranscriptFor("opencode", assembleOpencodeSession("ses_l", file)!);
    expect(message.images).toBeUndefined();
  });
});

describe("the ingest worker's import graph", () => {
  test("loads under Node: no module it imports at load time holds a bun: import", () => {
    // The worker also runs under Node, which cannot load a `bun:` specifier. A Bun-only handle is opened inside the
    // function that needs it (openOpencodeDb) or with a dynamic import, as ingestDatabase.ts does.
    const graph = buildBootGraph(path.join(import.meta.dir, "workers", "ingestDatabase.ts"));
    expect([...graph.externals].filter((spec) => spec.startsWith("bun:"))).toEqual([]);
  });
});

describe("a machine upgraded while the 1.x reader had saved its mtimes", () => {
  test("a file whose mtime the 1.x reader saved is opened once, and sends only what is past the saved watermark", async () => {
    const { file } = tmpDb();
    const db = open(file);
    createV1Store(db);
    db.query("INSERT INTO session (id, directory, time_created, time_updated) VALUES ('ses_old', '/o', 1000, 1000)").run();
    createV2Store(db);
    addV2Session(db, { id: "ses_old", created: 1000, updated: 1000 });
    db.close();
    const watermark = queryOpencodeDelta(file, 0).globalMax;
    // a state directory of its own: the stores that hold the saved mtimes and watermark read their file once per path
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "cast-oc2-state-"));
    dirs.push(state);
    pointCodecastDir(state);
    setPosition(file, watermark);
    // what the daemon before this reader left behind: the file's mtime, under the old name
    const saved = Math.max(...[file, file + "-wal"].map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }));
    fs.writeFileSync(path.join(state, "opencode-poll-mtimes.json"), JSON.stringify({ [file]: saved }));
    const polls = countingQuery();
    const watcher = new OpencodeStorageWatcher(file, 20, { queryDelta: polls.query });
    const emitted: string[] = [];
    watcher.on("session", (event) => emitted.push(event.sessionId));
    watcher.start();
    await pollUntil(() => polls.deltas.length >= 1, "the upgraded file opened once", { ms: 3000 });
    await new Promise((resolve) => setImmediate(resolve));
    watcher.stop();
    expect(polls.deltas[0]).toEqual({ globalMax: watermark, sessionIds: [] });
    expect(emitted).toEqual([]);
    clearPosition(file);
    pointCodecastDir(isolated.dir);
  });
});
