// Forking through the serve sidecar keeps what the conversation shows, or is not made. The fake servers behave the way
// they were seen to on real OpenCode 1.18.35 and 2.6.6, and are driven by the same store the sidecar is checked against:
//   - a 1.x server asked to fork before a message it does not hold answers 200 and copies the WHOLE history, and a turn
//     typed only in 2.x is silently left out of what it copies
//   - a 2.x server answers 404 for a `before` it does not hold, and otherwise forks what 2.x holds: a turn typed only in
//     1.x after an upgrade is silently left out
// Nothing here ran against a real OpenCode: the fakes are answers written down, and the store is built by hand
// (test-helpers/opencodeV2Store.ts). A refused fork throws, which sends the daemon to rebuild from the conversation.

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";
import { OpencodeServer } from "./opencodeServer.js";
import { OpencodeForkRefusedError } from "./opencodeForkPlan.js";
import { DualSession } from "./test-helpers/opencodeDual.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { addV1Message, addV2Message, addV2Part, addV2Session, createV1Store, createV2Store } from "./test-helpers/opencodeV2Store.js";

const SES = "ses_p";
const limit = { name: "api", message: "rate limit", retryable: false };
const model = { id: "big-pickle", providerID: "opencode" };

/** An upgraded session. 2.x holds: u, f1 (failed, so it has a banner), idle, a compaction under its prompt's id (cu), p2, rs,
 *  and last (failed). 1.x holds u, f1, cu and its summary cs (which 2.x folded into the compaction), p2, rs, and a message
 *  typed in 1.x after the import (only1) when asked for. */
function upgraded(opts: { only1x?: boolean } = {}): Database {
  const db = new Database(":memory:");
  createV1Store(db);
  db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/i', 't', 1000, 9000)").run(SES);
  const v1 = (id: string, at: number, info: Record<string, unknown>, part: Record<string, unknown>) => {
    db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)").run(id, SES, at, at, JSON.stringify({ time: { created: at, completed: at }, ...info }));
    db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)").run(`prt_${id}`, id, SES, at, at, JSON.stringify(part));
  };
  addV1Message(db, { id: "msg_u", session: SES, role: "user", text: "go", at: 1000 });
  v1("msg_f1", 1100, { role: "assistant" }, { type: "text", text: "half an answ" });
  v1("msg_cu", 1300, { role: "user" }, { type: "compaction", auto: true });
  v1("msg_cs", 1310, { role: "assistant", parentID: "msg_cu", summary: true }, { type: "text", text: "the summary" });
  addV1Message(db, { id: "msg_p2", session: SES, role: "user", text: "again", at: 1500 });
  addV1Message(db, { id: "msg_rs", session: SES, role: "assistant", text: "the reply", at: 1510 });
  if (opts.only1x) addV1Message(db, { id: "msg_only1", session: SES, role: "user", text: "typed in 1.x", at: 8000 });
  createV2Store(db);
  addV2Session(db, { id: SES, directory: "/i", title: "t", created: 1000, updated: 9000 });
  addV2Message(db, { id: "msg_u", session: SES, type: "user", seq: 0, created: 1000, data: { text: "go", time: { created: 1000 } } });
  addV2Message(db, { id: "msg_f1", session: SES, type: "assistant", seq: 1, created: 1100, updated: 1200, data: { agent: "build", model, content: [], error: limit, time: { created: 1100, completed: 1200 } } });
  addV2Part(db, { message: "msg_f1", session: SES, ordinal: 0, updated: 1200, data: { type: "text", text: "half an answ" } });
  addV2Message(db, { id: "msg_idle", session: SES, type: "idle", seq: 2, created: 1250, data: { outcome: "failed", error: limit, time: { created: 1250 } } });
  addV2Message(db, { id: "msg_cu", session: SES, type: "compaction", seq: 3, created: 1300, updated: 1310, data: { status: "completed", reason: "auto", summary: "the summary", time: { created: 1300 } } });
  addV2Message(db, { id: "msg_p2", session: SES, type: "user", seq: 4, created: 1500, data: { text: "again", time: { created: 1500 } } });
  addV2Message(db, { id: "msg_rs", session: SES, type: "assistant", seq: 5, created: 1510, data: { agent: "build", model, content: [], time: { created: 1510, completed: 1510 } } });
  addV2Part(db, { message: "msg_rs", session: SES, ordinal: 0, updated: 1510, data: { type: "text", text: "the reply" } });
  addV2Message(db, { id: "msg_last", session: SES, type: "assistant", seq: 6, created: 2000, data: { agent: "build", model, content: [], error: limit, time: { created: 2000, completed: 2100 } } });
  addV2Part(db, { message: "msg_last", session: SES, ordinal: 0, updated: 2100, data: { type: "text", text: "the end" } });
  return db;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const emptyStream = (): Response => new Response(new ReadableStream({ start: (c) => c.close() }), { status: 200, headers: { "content-type": "text/event-stream" } });

interface Fake {
  fetchImpl: typeof fetch;
  /** every fork the server was asked for: the body, and what the fork kept */
  forks: { body: Record<string, unknown>; kept: string[] }[];
}

function fakeServer(kind: "v1" | "v2", db: Database, sessionId = SES): Fake {
  const ids = (sql: string): string[] => db.query(sql).all(sessionId).map((r: any) => r.id);
  const fake: Fake = { forks: [], fetchImpl: undefined as never };
  fake.fetchImpl = (async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (kind === "v1") {
      if (p === "/global/health") return json({ healthy: true });
      if (p === "/event") return emptyStream();
      if (p === `/session/${sessionId}/fork`) {
        const held = ids("SELECT id FROM message WHERE session_id = ? ORDER BY time_created, id");
        const at = typeof body.messageID === "string" ? held.indexOf(body.messageID) : -1;
        // seen on 1.18.35: a message it does not hold is not an error, the whole history is copied
        // and it holds only its own table: a turn typed only in 2.x is not copied, and nothing says so
        const kept = at < 0 ? held : held.slice(0, at);
        fake.forks.push({ body, kept });
        return json({ id: "ses_fork", title: "t", directory: "/i" });
      }
    } else {
      if (p === "/global/health") return new Response("<!doctype html><title>OpenCode</title>", { status: 200, headers: { "content-type": "text/html" } });
      if (p === "/api/info") return json({ version: "2.6.6", pid: 1, urls: [], paths: { tmp: "/tmp" } });
      if (p === "/api/event") return emptyStream();
      if (p === `/api/session/${sessionId}/fork`) {
        const held = ids("SELECT id FROM session_message WHERE session_id = ? ORDER BY seq");
        const before = typeof body.before === "string" ? body.before : undefined;
        const at = before ? held.indexOf(before) : -1;
        if (before && at < 0) return json({ _tag: "MessageNotFoundError", message: "Message not found" }, 404);
        // 2.x holds only its own messages: a turn typed only in 1.x is not copied, and nothing says so
        const kept = before ? held.slice(0, at) : held;
        fake.forks.push({ body, kept });
        const boundary = before ? { type: "before", messageID: before } : { type: "through", messageID: held[held.length - 1] };
        return json({ data: { id: "ses_fork", projectID: "p", title: "t", location: { directory: "/i" }, fork: { sessionID: sessionId, boundary } } });
      }
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return fake;
}

const until = (check: () => boolean, what: string) => pollUntil(check, what, { ms: 15_000, every: 2 });
const servers: OpencodeServer[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.stop(); });

/** A started sidecar against `fake`, whose forks are checked against `db` (null: a store that cannot be read). */
async function started(kind: "v1" | "v2", db: Database | null, sessionId = SES) {
  const fake = fakeServer(kind, db ?? upgraded(), sessionId);
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => true;
  const server = new OpencodeServer({
    log: () => {},
    spawnFn: (() => child) as any,
    fetchImpl: fake.fetchImpl,
    healthTimeoutMs: 10_000,
    idleTimeoutMs: 0,
    // a handle with no close(): the fake server reads the same store, so the sidecar must not shut it
    openStore: async () => (db ? { query: (sql: string) => db.query(sql) } : null),
    readVersion: async () => null,
  });
  servers.push(server);
  server.on("error", () => {});
  server.start();
  await until(() => (server as any).process !== null, "the child to be spawned");
  child.stdout.write("server listening on http://127.0.0.1:45999\n");
  await until(() => server.running, "the server to be ready");
  expect(server.apiVersion).toBe(kind);
  return { server, fake };
}

const refused = async (p: Promise<unknown>): Promise<Error> => {
  const err = await p.then(() => null, (e) => e as Error);
  expect(err).toBeInstanceOf(OpencodeForkRefusedError);
  return err!;
};

describe("a 2.x fork cuts at the id OpenCode 2.x knows for the one codecast holds", () => {
  test("same: an ordinary message is the cut as it is", async () => {
    const { server, fake } = await started("v2", upgraded({ only1x: true }));
    await server.fork(SES, { messageID: "msg_p2" });
    expect(fake.forks).toEqual([{ body: { before: "msg_p2" }, kept: ["msg_u", "msg_f1", "msg_idle", "msg_cu"] }]);
  });

  test("compaction: the summary's old id is cut at the compaction message 2.x holds, not 404", async () => {
    const { server, fake } = await started("v2", upgraded({ only1x: true }));
    await server.fork(SES, { messageID: "msg_cs" });
    expect(fake.forks.map((f) => f.body)).toEqual([{ before: "msg_cu" }]);
    expect(fake.forks[0].kept).toEqual(["msg_u", "msg_f1", "msg_idle"]);
  });

  test("after-failed: a failed message's banner is cut before the message that follows the failed one", async () => {
    const { server, fake } = await started("v2", upgraded({ only1x: true }));
    await server.fork(SES, { messageID: "msg_f1_failed" });
    expect(fake.forks.map((f) => f.body)).toEqual([{ before: "msg_idle" }]);
    expect(fake.forks[0].kept).toEqual(["msg_u", "msg_f1"]);
  });

  test("full: the banner of the last message forks the whole session, with no `before`", async () => {
    const { server, fake } = await started("v2", upgraded());
    await server.fork(SES, { messageID: "msg_last_failed" });
    expect(fake.forks.map((f) => f.body)).toEqual([{}]);
    expect(fake.forks[0].kept).toHaveLength(7);
  });

  test("v1-only: a message only 1.x holds is not forked at, and the session is to be rebuilt", async () => {
    const { server, fake } = await started("v2", upgraded({ only1x: true }));
    const err = await refused(server.fork(SES, { messageID: "msg_only1" }));
    expect(err.message).toContain("OpenCode 2.x");
    expect(err.message).toContain("msg_only1");
    expect(fake.forks).toEqual([]);
  });

  test("unknown: an id neither store holds is not sent to the server (nor answered with a 404 to lean on)", async () => {
    const { server, fake } = await started("v2", upgraded());
    await refused(server.fork(SES, { messageID: "msg_nope" }));
    expect(fake.forks).toEqual([]);
  });

  test("a store that cannot be read is not guessed at", async () => {
    const { server, fake } = await started("v2", null);
    const err = await refused(server.fork(SES, { messageID: "msg_p2" }));
    expect(err.message).toContain("could not be checked");
    expect(fake.forks).toEqual([]);
  });
});

describe("a 2.x fork that would leave out a turn typed only in 1.x is not made", () => {
  /** upgraded, then A and B typed in 1.x, then C and D typed in 2.x: the conversation shows M, A, B, C, D */
  function mixed() {
    const db = new Database(":memory:");
    const s = new DualSession(db, SES);
    s.typeIn1x("user", "assistant");
    s.upgrade();
    const only1x = s.typeIn1x("user", "assistant");
    const in2x = s.typeIn2x("user", "assistant");
    return { db, only1x, in2x };
  }

  test("even for an id 2.x holds: a cut after the 1.x turns would leave them out", async () => {
    const { db, in2x } = mixed();
    const { server, fake } = await started("v2", db);
    const err = await refused(server.fork(SES, { messageID: in2x[1].id }));
    expect(err.message).toContain("typed in OpenCode 1.x");
    expect(fake.forks).toEqual([]);
  });

  test("and for a fork at the tip", async () => {
    const { db } = mixed();
    const { server, fake } = await started("v2", db);
    await refused(server.fork(SES));
    expect(fake.forks).toEqual([]);
  });

  test("a cut before the 1.x turns keeps all it should, so it is made", async () => {
    const { db } = mixed();
    const { server, fake } = await started("v2", db);
    // the first 2.x-typed message sits after the 1.x ones, so cut at the first imported assistant message instead
    const imported = (db.query("SELECT id FROM session_message WHERE session_id = ? ORDER BY seq").all(SES) as { id: string }[]).map((r) => r.id);
    await server.fork(SES, { messageID: imported[1] });
    expect(fake.forks.map((f) => f.body)).toEqual([{ before: imported[1] }]);
  });

  test("a tip fork with nothing typed only in 1.x is made, with no `before`", async () => {
    const db = new Database(":memory:");
    const s = new DualSession(db, SES);
    s.typeIn1x();
    s.upgrade();
    s.typeIn2x();
    const { server, fake } = await started("v2", db);
    await server.fork(SES);
    expect(fake.forks.map((f) => f.body)).toEqual([{}]);
  });
});

describe("a 1.x server is only asked to fork before a message it holds", () => {
  test("a message only 2.x holds is refused, where the 1.x server would answer 200 with the whole history", async () => {
    const db = new Database(":memory:");
    const s = new DualSession(db, SES);
    s.typeIn1x();
    s.upgrade();
    const [only2x] = s.typeIn2x("user", "assistant");
    const { server, fake } = await started("v1", db);
    const err = await refused(server.fork(SES, { messageID: only2x.id }));
    expect(err.message).toContain("OpenCode 1.x");
    expect(err.message).toContain(only2x.id);
    expect(fake.forks).toEqual([]);
  });

  test("a message 1.x holds is forked at as before", async () => {
    const db = new Database(":memory:");
    const s = new DualSession(db, SES);
    const [first, second] = s.typeIn1x("user", "assistant");
    const { server, fake } = await started("v1", db);
    await server.fork(SES, { messageID: second.id });
    expect(fake.forks).toEqual([{ body: { messageID: second.id }, kept: [first.id] }]);
  });

  test("a fork of the whole session is made as before", async () => {
    const db = new Database(":memory:");
    new DualSession(db, SES).typeIn1x();
    const { server, fake } = await started("v1", db);
    await server.fork(SES);
    expect(fake.forks.map((f) => f.body)).toEqual([{}]);
  });
});

describe("a 1.x fork that would leave out a turn typed only in 2.x is not made", () => {
  /** 1.x holds A, B. The session is upgraded, C and D are typed in 2.x (1.x never sees them), then E and F in 1.x again.
   *  The conversation shows A, B, C, D, E, F. */
  function mixed() {
    const db = new Database(":memory:");
    const s = new DualSession(db, SES);
    const first = s.typeIn1x("user", "assistant");
    s.upgrade();
    const in2x = s.typeIn2x("user", "assistant");
    const later = s.typeIn1x("user", "assistant");
    return { db, first, in2x, later };
  }

  test("a fork of the whole session is refused, and the message says how many turns", async () => {
    const { db } = mixed();
    const { server, fake } = await started("v1", db);
    const err = await refused(server.fork(SES));
    expect(err.message).toContain("OpenCode 1.x");
    expect(err.message).toContain("2 turns typed in OpenCode 2.x");
    expect(fake.forks).toEqual([]);
  });

  test("a message 1.x holds that comes after one of them is refused", async () => {
    const { db, later } = mixed();
    const { server, fake } = await started("v1", db);
    await refused(server.fork(SES, { messageID: later[1].id }));
    expect(fake.forks).toEqual([]);
  });

  test("a cut before all of them is made, and keeps what comes before it", async () => {
    const { db, first } = mixed();
    const { server, fake } = await started("v1", db);
    await server.fork(SES, { messageID: first[1].id });
    expect(fake.forks).toEqual([{ body: { messageID: first[1].id }, kept: [first[0].id] }]);
  });

  test("a plain migrated session, with a compaction and a model switch only 2.x has a row for, is still forked", async () => {
    const db = new Database(":memory:");
    const s = new DualSession(db, SES);
    const [first] = s.typeIn1x();
    // the compaction exists in both sets under one id (the 1.x summary message is folded into it), the model switch only in 2.x
    addV1Message(db, { id: "msg_cmp", session: SES, role: "assistant", text: "the summary", at: 1500 });
    s.v1.push({ id: "msg_cmp", role: "assistant", text: "the summary", at: 1500 });
    s.typeIn1x();
    s.upgrade();
    db.query("UPDATE session_message SET type = 'compaction', data = ? WHERE id = 'msg_cmp'").run(JSON.stringify({ status: "completed", reason: "auto", summary: "the summary", time: { created: 1500 } }));
    addV2Message(db, { id: "msg_switch", session: SES, type: "model-switched", seq: 50, created: 1600, data: { time: { created: 1600 } } });
    const { server, fake } = await started("v1", db);
    await server.fork(SES);
    await server.fork(SES, { messageID: first.id });
    expect(fake.forks.map((f) => f.body)).toEqual([{}, { messageID: first.id }]);
  });
});

// Every test above hands the sidecar its store. The daemon hands it none, and the check then rests on the default alone:
// were it missing, every fork would go through unchecked.
describe("a sidecar given no store, as the daemon starts it, checks forks against the machine's own", () => {
  const home = process.env.HOME;
  let dir = "";
  afterEach(() => {
    process.env.HOME = home;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A home of its own, holding `db` where OpenCode keeps its store (none: no store there), and a sidecar that really spawns a script. */
  async function onMachine(kind: "v1" | "v2", db: Database | null) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-machine-"));
    process.env.HOME = dir;
    const store = path.join(dir, ".local/share/opencode/opencode.db");
    fs.mkdirSync(path.dirname(store), { recursive: true });
    if (db) fs.writeFileSync(store, db.serialize());
    const script = path.join(dir, "fake-opencode");
    fs.writeFileSync(script, "#!/bin/sh\necho server listening on http://127.0.0.1:45999\nexec sleep 60\n", { mode: 0o755 });
    const fake = fakeServer(kind, db ?? upgraded());
    const server = new OpencodeServer({ log: () => {}, opencodeBinary: script, fetchImpl: fake.fetchImpl, healthTimeoutMs: 10_000, idleTimeoutMs: 0, readVersion: async () => null });
    servers.push(server);
    server.on("error", () => {});
    server.start();
    await until(() => server.running, "the server to be ready");
    return { server, fake };
  }

  test("2.x: an id is translated from that store, and a turn only 1.x holds refuses the fork", async () => {
    const { server, fake } = await onMachine("v2", upgraded({ only1x: true }));
    await server.fork(SES, { messageID: "msg_cs" });
    expect(fake.forks.map((f) => f.body)).toEqual([{ before: "msg_cu" }]);
    await refused(server.fork(SES, { messageID: "msg_only1" }));
    await refused(server.fork(SES));
    expect(fake.forks).toHaveLength(1);
  });

  test("1.x: an id that store does not hold is not sent", async () => {
    const { server, fake } = await onMachine("v1", upgraded());
    await refused(server.fork(SES, { messageID: "msg_nope" }));
    expect(fake.forks).toEqual([]);
  });

  test("no store there is a store that cannot be read, so nothing is forked", async () => {
    const { server, fake } = await onMachine("v2", null);
    const err = await refused(server.fork(SES, { messageID: "msg_p2" }));
    expect(err.message).toContain("could not be checked");
    expect(fake.forks).toEqual([]);
  });
});
