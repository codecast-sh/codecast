// What a transcript says reaches the server with the .env values of its
// session's folders hidden. No test names a folder to the store itself.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable } from "node:stream";
import * as daemon from "./daemon.js";
import { type KnownValueStore, redactKnownValues, startKnownValueRedaction, stopKnownValueRedaction, whenVaultSettled } from "./knownValueRedaction.js";
import { opencodeDbPath } from "./opencodeStorage.js";
import { setPosition } from "./positionTracker.js";
import { forgetPassesForTests, notePassScope, passScope, TranscriptWaits } from "./queuedScope.js";
import { RetryQueue } from "./retryQueue.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { envFolders, errorOf, hiddenAs, recordingServer } from "./test-helpers/envFolders.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const it = envFolders("daemon-folders");
const HIDDEN = hiddenAs("SERVICE_PASSWORD");
const AT = "2026-12-26T10:00:00.000Z";
const realHome = process.env.HOME;
const queues: RetryQueue[] = [];
let store: KnownValueStore;
let state: ReturnType<typeof isolateCodecastDir> | undefined; // of a test that records a position itself

async function boot(): Promise<void> {
  stopKnownValueRedaction();
  store = startKnownValueRedaction({ home: it.home, configDir: it.configDir, env: () => ({}), reads: { answerMs: 400, retryMs: 50, retryMaxMs: 100 } } as Parameters<typeof startKnownValueRedaction>[0]);
  await whenVaultSettled();
}
const pause = () => { (store as any).syncReadsBlockedUntil = Date.now() + 60_000; };

beforeEach(async () => {
  process.env.HOME = it.home;
  fs.rmSync(it.configDir, { recursive: true, force: true });
  for (const dir of [it.home, it.configDir]) fs.mkdirSync(dir, { recursive: true });
  await boot();
});
afterEach(() => { it.restoreReads(); state?.restore(); state = undefined; for (const queue of queues.splice(0)) queue.stop(); });
afterAll(() => {
  stopKnownValueRedaction();
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  it.remove();
});

function queueIn(name: string): RetryQueue {
  const queue = new RetryQueue({ persistPath: path.join(it.root, `${name}.json`), droppedPath: path.join(it.root, `${name}-dropped.json`), initialDelayMs: 1, maxDelayMs: 5, maxAttempts: 3, persistDebounceMs: 0 });
  queues.push(queue);
  return queue;
}
function write(rel: string, rows: unknown[]): string {
  const file = path.join(it.home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return file;
}
const user = (sid: string, cwd: string | undefined, content: string) => ({ type: "user", sessionId: sid, cwd, uuid: randomUUID(), timestamp: AT, message: { role: "user", content } });

/** A Claude session, and its passes. The slug names no folder on this machine. */
function claude(...lines: Array<[cwd: string | undefined, text: string]>) {
  const sid = randomUUID();
  const file = write(`.claude/projects/-demo/${sid}.jsonl`, lines.map(([cwd, text]) => user(sid, cwd, text)));
  const server = recordingServer();
  const cache: Record<string, string> = {};
  const queue = queueIn(sid);
  const deps = { config: { user_id: "u" }, syncService: server.service, conversationCache: cache, retryQueue: queue, pendingMessages: {}, titleCache: {}, updateState: () => {} } as any;
  return { sid, file, deps, ...server, pass: (projectPath = "") => daemon.syncClaudeTranscript(deps, file, sid, projectPath) };
}
const failure = (work: Promise<unknown>) => work.then(() => null, (e) => e?.message);

const clients: Record<string, (cwd: string, text: string, server: ReturnType<typeof recordingServer>) => Promise<void>> = {
  Codex: (cwd, text, { service }) => {
    const sid = randomUUID();
    const file = write(`.codex/sessions/2026/12/26/rollout-2026-12-26T10-00-00-${sid}.jsonl`, [
      { timestamp: AT, type: "session_meta", payload: { id: sid, cwd, originator: "codex_cli_rs", timestamp: AT } },
      { timestamp: AT, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
    ]);
    return daemon.processCodexSession(file, sid, service, "u", undefined, {}, queueIn(sid), {}, {}, () => {});
  },
  OpenCode: (cwd, text, { service }) => {
    const id = "ses_0123456789abcdef0123456789abcdef";
    const file = opencodeDbPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.run("CREATE TABLE session(id TEXT,directory TEXT,title TEXT,version TEXT,project_id TEXT,slug TEXT,time_created INTEGER,time_updated INTEGER,parent_id TEXT,agent TEXT)");
    db.run("CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT)");
    db.run("CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT)");
    db.run("INSERT INTO session VALUES(?,?,?,?,?,?,?,?,?,?)", [id, cwd, "demo", "1", "project", "slug", 1, 1, null, null]);
    db.run("INSERT INTO message VALUES(?,?,?,?,?)", ["m1", id, 1, 1, JSON.stringify({ id: "m1", sessionID: id, role: "user", time: { created: 1 } })]);
    db.run("INSERT INTO part VALUES(?,?,?,?,?,?)", ["p1", "m1", id, 1, 1, JSON.stringify({ id: "p1", messageID: "m1", sessionID: id, type: "text", text })]);
    db.close();
    return daemon.processOpencodeSession(id, service, "u", undefined, {}, queueIn("opencode"), {}, {}, () => {});
  },
  pi: (cwd, text, { service }) => {
    const sid = randomUUID();
    const file = write(`.pi/agent/sessions/--demo--/2026-12-26_${sid}.jsonl`, [
      { type: "session", version: 3, id: sid, timestamp: AT, cwd },
      { type: "message", id: "m1", parentId: null, timestamp: AT, message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } },
    ]);
    return daemon.processTranscriptDeltaSession("pi", file, sid, service, "u", undefined, {}, queueIn(sid), {}, () => {});
  },
  Gemini: (cwd, text, { service }) => {
    const sid = randomUUID();
    const file = path.join(it.home, ".gemini/tmp/demo/chats", `session-${sid}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(it.home, ".gemini/tmp/demo/.project_root"), cwd);
    fs.writeFileSync(file, JSON.stringify({ sessionId: sid, startTime: AT, lastUpdated: AT, messages: [{ id: "m1", type: "user", timestamp: AT, content: text }] }));
    return daemon.processGeminiSession(file, sid, "demo", service, "u", undefined, {}, queueIn(sid), {}, {}, () => {});
  },
};

describe("the first message of a session in a folder nobody named", () => {
  for (const [client, sync] of Object.entries(clients)) {
    test(`${client}: arrives with the value hidden`, async () => {
      const { dir, value } = it.folder();
      const server = recordingServer();
      await sync(dir, `use ${value}`, server);
      expect(server.sent()).toEqual([`use ${HIDDEN}`]);
    });
  }

  test("Claude: the values of both folders its lines name are hidden", async () => {
    const [one, two] = [it.folder(), it.folder()];
    const session = claude([one.dir, `first ${one.value}`], [two.dir, `then ${two.value} and ${one.value}`]);
    await session.pass();
    expect(session.sent()).toEqual([`first ${HIDDEN}`, `then ${HIDDEN} and ${HIDDEN}`]);
  });
});

const cursorStorage = () => path.join(it.home, process.platform === "darwin" ? "Library/Application Support/Cursor/User/workspaceStorage" : ".config/Cursor/User/workspaceStorage");
/** Cursor's workspace database, which names `dir` as the folder of `sid`. */
function cursorWorkspace(sid: string, dir: string): void {
  const workspace = path.join(cursorStorage(), sid);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "workspace.json"), JSON.stringify({ folder: `file://${dir}` }));
  const db = new Database(path.join(workspace, "state.vscdb"));
  db.run("CREATE TABLE ItemTable(key TEXT,value TEXT)");
  db.run("INSERT INTO ItemTable VALUES(?,?)", ["composer.composerData", JSON.stringify({ allComposers: [{ composerId: sid }] })]);
  db.close();
}

test("Cursor: the value of a folder that its workspace database names is hidden", async () => {
  const { dir, value } = it.folder();
  const sid = randomUUID();
  const file = write(`.cursor/projects/demo/agent-transcripts/${sid}/${sid}.jsonl`, [{ role: "user", message: { content: [{ type: "text", text: `<user_query>\nuse ${value}\n</user_query>` }] } }]);
  cursorWorkspace(sid, dir);
  const server = recordingServer();
  await daemon.processTranscriptDeltaSession("cursor", file, sid, server.service, "u", undefined, {}, queueIn(sid), {}, () => {});
  expect(server.sent()).toEqual([`use ${HIDDEN}`]);
  expect(JSON.stringify(server.calls)).not.toContain(value);
});

test("Cursor: a pass whose lookup of the folder fails sends nothing, and the next one asks again and hides the value", async () => {
  const { dir, value } = it.folder();
  const sid = randomUUID();
  const file = path.join(it.home, ".cursor/projects/demo/agent-transcripts", `${sid}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `user:\nuse ${value}\n\nassistant:\ndone\n`);
  const storage = cursorStorage();
  fs.rmSync(storage, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(storage), { recursive: true });
  fs.writeFileSync(storage, "a file where a directory belongs");
  const server = recordingServer();
  const cache = {};
  const queue = queueIn(sid);
  const pass = () => daemon.processCursorTranscriptFile(file, sid, server.service, "u", undefined, cache, queue, {}, () => {});
  expect(await failure(pass())).toContain("ENOTDIR");
  expect(server.calls).toEqual([]);

  fs.rmSync(storage);
  cursorWorkspace(sid, dir);
  await pass();
  expect(server.sent()[0]).toBe(`use ${HIDDEN}`);
  expect(JSON.stringify(server.calls)).not.toContain(value);
});

describe("a folder that is read off the loop", () => {
  test("in a pause the messages go out once, with the value hidden", async () => {
    pause();
    const { dir, value } = it.folder();
    const session = claude([dir, `use ${value}`]);
    await session.pass();
    await session.pass();
    expect(session.sent()).toEqual([`use ${HIDDEN}`]);
  });

  test("after an interrupted listing nothing is sent, and the next pass sends once with the value hidden", async () => {
    const { dir, value } = it.folder();
    let broken = true;
    const refuse = (p: string) => { if (p === dir && broken) throw errorOf("EINTR"); };
    it.intercept(fs, "readdirSync", refuse);
    it.intercept(fs.promises, "readdir", refuse);
    const session = claude([dir, `use ${value}`]);
    expect(await failure(session.pass())).toBe("folder not readable yet");
    expect(session.calls).toEqual([]);
    broken = false;
    await Bun.sleep(150);
    await session.pass();
    await session.pass();
    expect(session.sent()).toEqual([`use ${HIDDEN}`]);
  });

  test("a transcript that names no folder waits for its project's, and goes out once with the value hidden", async () => {
    pause();
    const { dir, value } = it.folder();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    it.intercept(fs.promises, "readdir", (p) => (p === dir ? answered : undefined));
    const session = claude([undefined, `use ${value}`]);
    expect(await failure(session.pass(dir))).toBe("folder not readable yet");
    expect(session.calls).toEqual([]);
    answer();
    await Bun.sleep(150);
    await session.pass(dir);
    await session.pass(dir);
    expect(session.sent()).toEqual([`use ${HIDDEN}`]);
  });

  test("one that never answers leaves another session alone", async () => {
    pause();
    const [stuck, other] = [it.folder(), it.folder()];
    it.intercept(fs.promises, "readdir", (p) => (p === stuck.dir ? new Promise(() => {}) : undefined));
    const [held, free] = [claude([stuck.dir, `use ${stuck.value}`]), claude([other.dir, `use ${other.value}`])];
    const waiting = failure(held.pass());
    await free.pass();
    expect(free.sent()).toEqual([`use ${HIDDEN}`]);
    expect(await waiting).toBe("folder not readable yet");
    expect(held.calls).toEqual([]);
  });

  test("a list of folders that cannot be written holds no message", async () => {
    fs.mkdirSync(path.join(it.configDir, "env-folders.json"));
    const { dir, value } = it.folder();
    const session = claude([dir, `use ${value}`]);
    await session.pass();
    await session.pass();
    expect(session.sent()).toEqual([`use ${HIDDEN}`]);
  });
});

test("an import with a folder that could not be read stays pending, and the next one sends the file", async () => {
  const config = path.join(path.dirname(daemon.logUploadForTests.queueFile), "config.json");
  const before = fs.existsSync(config) ? fs.readFileSync(config, "utf8") : null;
  const pending = () => JSON.parse(fs.readFileSync(config, "utf8")).history_import_pending;
  fs.writeFileSync(config, JSON.stringify({ user_id: "u", auth_token: "made-up-token", convex_url: "https://b.test", history_import_pending: true }));
  try {
    const { dir, value } = it.folder();
    let broken = true;
    const refuse = (p: string) => { if (p === dir && broken) throw errorOf("EINTR"); };
    it.intercept(fs, "readdirSync", refuse);
    it.intercept(fs.promises, "readdir", refuse);
    const session = claude([dir, `use ${value}`]);
    let sweeps = 0;
    const sweep = (_reason: string, opts: { onFolderUnread: () => void }) => (sweeps++,
      daemon.runBounded([session.file], 1, (file) => daemon.sweepClaudeTranscript(session.deps, opts.onFolderUnread, file, session.sid, "")));
    await daemon.runHistoryImport(sweep);
    expect(sweeps).toBe(1);
    expect(pending()).toBe(true);
    expect(session.calls).toEqual([]);
    broken = false;
    await Bun.sleep(150);
    await daemon.runHistoryImport(sweep);
    expect(pending()).toBeUndefined();
    expect(session.sent()).toEqual([`use ${HIDDEN}`]);
  } finally {
    if (before === null) fs.rmSync(config, { force: true });
    else fs.writeFileSync(config, before);
  }
});

test("queued messages sent after a restart, with no transcript read, have the value hidden", async () => {
  const { dir, value } = it.folder();
  const session = claude([dir, "hello"]);
  await session.pass();
  const queue = queueIn("left");
  queue.add("addMessages", { conversationId: "conv1", messages: [{ messageUuid: "q1", role: "user", content: `use ${value}`, timestamp: 1 }] }, "offline");
  queue.persistNow({ sync: true });
  queue.stop();
  await boot();
  const { service, sent } = recordingServer();
  const again = queueIn("left");
  void daemon.startRetriesOnceSettled(again, (op) => daemon.executeRetryOperation(op, { syncService: service, conversationCache: {}, pendingMessages: {}, retryQueue: again, updateState: () => {} } as any));
  await pollUntil(() => sent().length > 0, "the queued message is sent");
  expect(sent()).toEqual([`use ${HIDDEN}`]);
});

describe("queued messages after a restart, while a folder the last start knew cannot be read", () => {
  /** A write queued before the restart, by a session that worked in `dirs`. Without them it says nothing about its folder. */
  function leave(name: string, writes: Array<{ conversationId: string; content: string; dirs?: string[] }>): void {
    const queue = queueIn(name);
    for (const { conversationId, content, dirs } of writes) {
      const scope = dirs && { folder: dirs[0]!, launched: false, folders: dirs, complete: true };
      queue.add("addMessages", { conversationId, messages: [{ messageUuid: `${conversationId}-1`, role: "user", content, timestamp: 1 }], ...(scope ? { scope } : {}) }, "offline");
    }
    queue.persistNow({ sync: true });
    queue.stop();
  }
  function resume(name: string) {
    const server = recordingServer();
    const queue = queueIn(name);
    const started = daemon.startRetriesOnceSettled(queue, (op) => daemon.executeRetryOperation(op, { syncService: server.service, conversationCache: {}, pendingMessages: {}, retryQueue: queue, updateState: () => {} } as any));
    return { ...server, queue, started };
  }
  const attempts = (queue: RetryQueue) => queue.getPendingOperations().map((op) => op.attempts);

  const failures = {
    "never answers": () => { let open = () => {}; const gate = new Promise<void>((resolve) => { open = resolve; }); return { meet: () => gate, open: () => open() }; },
    "fails for a while": () => { let broken = true; return { meet: () => { if (broken) throw errorOf("EIO"); }, open: () => { broken = false; } }; },
  };
  for (const [how, make] of Object.entries(failures)) {
    for (const named of [true, false]) {
      test(`a read that ${how} holds the ones ${named ? "of its session" : "that name no folder"}, uses up no try, and they go out once with the value hidden`, async () => {
        const [bad, good] = [it.folder(), it.folder()];
        for (const { dir } of [bad, good]) await store.folderReady(dir);
        const name = `held-${how.length}-${named}`;
        leave(name, [
          { conversationId: "conv-bad", content: `use ${bad.value}`, dirs: named ? [good.dir, bad.dir] : undefined },
          { conversationId: "conv-good", content: `use ${good.value}`, dirs: [good.dir] },
        ]);
        stopKnownValueRedaction();
        const { meet, open } = make();
        const refuse = (p: string) => (p === bad.file ? meet() : undefined);
        it.intercept(fs.promises, "stat", refuse);
        it.intercept(fs.promises, "readFile", refuse);
        it.intercept(fs, "readFileSync", (p) => { if (p === bad.file) throw errorOf("EIO"); });
        await boot();
        const { queue, sent, calls, started } = resume(name);
        await started;
        await pollUntil(() => sent().length > 0, "the other session's message is sent");
        await Bun.sleep(300); // many more tries than the 3 it has
        expect(sent()).toEqual([`use ${HIDDEN}`]);
        expect(attempts(queue)).toEqual([0]);
        expect(queue.getDroppedOperations()).toEqual([]);
        open();
        await pollUntil(() => sent().length > 1, "the held message is sent");
        await Bun.sleep(50);
        expect(sent()).toEqual([`use ${HIDDEN}`, `use ${HIDDEN}`]);
        expect(JSON.stringify(calls)).not.toContain(bad.value);
        expect(queue.getQueueSize()).toBe(0);
      });
    }
  }

  test("nothing goes in the first moment of a start, before any file was read, nor while the values cannot be put in force", async () => {
    const { dir, value } = it.folder();
    await store.folderReady(dir);
    const op = () => ({ id: "one", type: "addMessages", params: { conversationId: "conv1", messages: [{ messageUuid: "q1", role: "user", content: `use ${value}`, timestamp: 1 }] }, attempts: 0, nextRetryAt: 0, createdAt: Date.now() }) as any;
    const { service, calls, sent } = recordingServer();
    const send = () => daemon.executeRetryOperation(op(), { syncService: service, conversationCache: {}, pendingMessages: {}, updateState: () => {} } as any);
    stopKnownValueRedaction();
    const booted = boot();
    expect(await failure(send())).toBe("folder not readable yet");
    await booted;
    await store.whenRecalled();
    const collect = (store as any).collect;
    (store as any).collect = () => { throw new Error("no"); };
    await store.rebuildSoon();
    expect(await failure(send())).toBe("folder not readable yet");
    expect(calls).toEqual([]);
    (store as any).collect = collect;
    await store.rebuildSoon();
    await pollUntil(async () => (await failure(send())) === null, "the values are in force");
    expect(sent()).toEqual([`use ${HIDDEN}`]);
  });

  test("a write is queued with every folder its session named, and keeps them when two are merged", async () => {
    const [one, two, three] = [it.folder(), it.folder(), it.folder()];
    const session = claude([one.dir, "first"], [two.dir, "then"]);
    await session.pass();
    expect(passScope(session.sid)!.folders!.sort()).toEqual([one.dir, two.dir].sort());
    const queue = queueIn("merged");
    for (const [i, folders] of [[one.dir, two.dir], [three.dir]].entries()) queue.add("addMessages", { conversationId: "conv1", messages: [{ messageUuid: `m${i}`, role: "user", content: "x", timestamp: i }], scope: { folder: folders[0]!, launched: false, folders, complete: true } }, "offline");
    const [merged, ...rest] = queue.getPendingOperations();
    expect(rest).toEqual([]);
    expect((merged!.params.scope as any).folders.sort()).toEqual([one.dir, two.dir, three.dir].sort());
    expect((merged!.params.scope as any).complete).toBe(true);
    // One that says nothing about its folders: the merged write keeps those it knows, and does not count as complete.
    queue.add("addMessages", { conversationId: "conv1", messages: [{ messageUuid: "m2", role: "user", content: "x", timestamp: 2 }] }, "offline");
    const [part] = queue.getPendingOperations().map((op) => op.params.scope as any);
    expect(part.folders.sort()).toEqual([one.dir, two.dir, three.dir].sort());
    expect(part.complete).toBeUndefined();
  });
});

describe("a queued write that does not name all its folders", () => {
  /** A Codex rollout that starts in the first folder and has a turn in each of the others. */
  function rollout(dirs: string[], text: string) {
    const sid = randomUUID();
    const meta = { timestamp: AT, type: "session_meta", payload: { id: sid, cwd: dirs[0], originator: "codex_cli_rs", timestamp: AT } };
    const turns = dirs.slice(1).map((cwd) => ({ timestamp: AT, type: "turn_context", payload: { cwd, model: "m" } }));
    const say = (line: string) => ({ timestamp: AT, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: line }] } });
    const file = write(`.codex/sessions/2026/12/26/rollout-2026-12-26T10-00-00-${sid}.jsonl`, [meta, ...turns, say(text)]);
    const more = (line: string) => fs.appendFileSync(file, `${JSON.stringify(say(line))}\n`);
    const pass = (server: ReturnType<typeof recordingServer>) => daemon.processCodexSession(file, sid, server.service, "u", undefined, {}, queueIn(sid), {}, {}, () => {});
    return { sid, file, more, pass };
  }
  /** The daemon starts again, and `file` cannot be read. */
  async function restartWithout(file: string): Promise<void> {
    stopKnownValueRedaction();
    const refuse = (p: string) => { if (p === file) throw errorOf("EIO"); };
    it.intercept(fs.promises, "stat", refuse);
    it.intercept(fs.promises, "readFile", refuse);
    it.intercept(fs, "readFileSync", refuse);
    await boot();
    await store.whenRecalled();
  }
  const op = (content: string, scope?: object, type = "addMessages") => ({ id: "one", type, params: { conversationId: "conv1", messages: [{ messageUuid: "q1", role: "user", content, timestamp: 1 }], ...(scope ? { scope } : {}) }, attempts: 0, nextRetryAt: 0, createdAt: Date.now() }) as any;
  async function send(queued: ReturnType<typeof op>) {
    const server = recordingServer();
    const error = await failure(daemon.executeRetryOperation(queued, { syncService: server.service, conversationCache: {}, pendingMessages: {}, retryQueue: queueIn("send"), updateState: () => {} } as any));
    return { error, calls: server.calls.length };
  }
  const HELD = { error: "folder not readable yet", calls: 0 };

  test("Codex: the first pass of a process gives its writes both folders, and they wait for the second", async () => {
    const [one, two] = [it.folder(), it.folder()];
    const session = rollout([one.dir, two.dir], `use ${two.value}`);
    const server = recordingServer();
    await session.pass(server);
    expect(server.sent()).toEqual([`use ${HIDDEN}`]);
    const scope = passScope(session.sid)!;
    expect([...scope.folders!].sort()).toEqual([one.dir, two.dir].sort());
    await restartWithout(two.file);
    expect(await send(op(`use ${two.value}`, scope))).toEqual(HELD);
  });

  test("a scope with one folder and no word on the others waits for each folder the last start knew", async () => {
    const [one, two] = [it.folder(), it.folder()];
    for (const { dir } of [one, two]) await store.folderReady(dir);
    await restartWithout(two.file);
    expect(await send(op(`use ${two.value}`, { folder: one.dir, launched: false }))).toEqual(HELD);
    expect(await send(op("hello", { folder: one.dir, launched: false, folders: [one.dir], complete: true }))).toEqual({ error: null, calls: 1 });
  });

  test("one that names a folder the last start did not know waits for that one too", async () => {
    const fresh = it.folder();
    await restartWithout(fresh.file);
    expect(await send(op(`use ${fresh.value}`, { folder: null, launched: false, folders: [fresh.dir] }))).toEqual(HELD);
  });

  test("a write that is queued again keeps its own folders, whatever its session was read in since", () => {
    const queue = new RetryQueue({ persistPath: path.join(it.root, "again.json"), droppedPath: path.join(it.root, "again-dropped.json"), scopeOf: () => ({ folder: "/work/now", launched: true, folders: ["/work/now"], complete: true }) });
    queues.push(queue);
    const add = (conversationId: string, scope: object) => queue.add("addMessages", { conversationId, messages: [{ messageUuid: conversationId, role: "user", content: "x", timestamp: 1 }], scope }, "again");
    add("conv-whole", { folder: "/work/one", launched: false, folders: ["/work/one", "/work/two"], complete: true });
    add("conv-part", { folder: "/work/one", launched: false });
    const [whole, part] = queue.getPendingOperations().map((queued) => queued.params.scope as any);
    expect(whole).toMatchObject({ folder: "/work/now", launched: true, complete: true });
    expect(whole.folders).toEqual(expect.arrayContaining(["/work/one", "/work/two"]));
    expect(part.folders).toContain("/work/one");
    expect(part.complete).toBeUndefined();
  });

  test("a conversation's write has the folders of each of its sessions", async () => {
    const [one, two] = [it.folder(), it.folder()];
    const [first, second] = [claude([one.dir, "first"]), claude([two.dir, "then"])];
    for (const session of [first, second]) await session.pass();
    const cache = { [first.sid]: "conv1", [second.sid]: "conv1", other: "conv2" };
    const scope = passScope([daemon.findCachedSessionIdForConversation(cache, "conv1"), ...daemon.cachedSessionIdsOf(cache, "conv1")])!;
    expect([...scope.folders!].sort()).toEqual([one.dir, two.dir].sort());
    expect(scope.complete).toBe(true);
    expect(fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8")).toMatch(/scopeOf: .*cachedSessionIdsOf\(conversationCache/);
  });

  test("a session read on from its middle does not count as complete, nor one an app server runs", async () => {
    const { dir } = it.folder();
    const waits = new TranscriptWaits(() => {});
    const file = write(".claude/projects/-demo/middle.jsonl", [user("middle", dir, "one"), user("middle", dir, "two")]);
    const start = fs.readFileSync(file, "utf8").indexOf("\n") + 1;
    notePassScope("middle", dir, false);
    await waits.read({ client: "claude", file, sessionId: "middle", offset: start });
    expect(passScope("middle")).toEqual({ folder: dir, launched: false, folders: [dir] });
    await waits.read({ client: "claude", file, sessionId: "middle", offset: 0 });
    expect(passScope("middle")!.complete).toBe(true);
    expect(passScope("middle", "/work/thread")).toEqual({ folder: dir, launched: false, folders: [dir, "/work/thread"] });
  });

  test("a session read whole that names no folder does not count as complete, alone or with another of its conversation", async () => {
    const { dir } = it.folder();
    const none = claude([undefined, "hello"]);
    const one = claude([dir, "hello"]);
    for (const session of [none, one]) await session.pass();
    expect(passScope(one.sid)!.complete).toBe(true);
    expect(passScope(none.sid)!.complete).toBeUndefined();
    expect(passScope([one.sid, none.sid])!.complete).toBeUndefined();
  });

  test("a session whose record made room for others does not count as complete when it is read on", async () => {
    const { dir } = it.folder();
    const waits = new TranscriptWaits(() => {});
    notePassScope("early", dir, false);
    await waits.foldersReady("early", [dir]);
    for (let i = 0; i < 5_001; i++) { notePassScope(`many-${i}`, null, false); await waits.foldersReady(`many-${i}`, ["/"]); }
    notePassScope("early", dir, false);
    expect(passScope("early")!.complete).toBeUndefined();
  });

  test("the id of a session goes out while a folder it does not name cannot be read", async () => {
    const [one, two] = [it.folder(), it.folder()];
    for (const { dir } of [one, two]) await store.folderReady(dir);
    await restartWithout(two.file);
    const server = recordingServer();
    const binding = { ...op("", undefined, "updateSessionId"), params: { conversationId: "conv1", sessionId: "bound", projectPath: one.dir } };
    expect(await failure(daemon.executeRetryOperation(binding, { syncService: server.service, conversationCache: { bound: "conv1" }, pendingMessages: {}, retryQueue: queueIn("bind"), updateState: () => {} } as any))).toBeNull();
    expect(server.calls).toHaveLength(1);
  });

  describe("and a live pass", () => {
    test("that names no folder waits for each folder the last start knew, and goes out once with the value hidden", async () => {
      const { dir, file, value } = it.folder();
      await store.folderReady(dir);
      await restartWithout(file);
      const session = claude([undefined, `use ${value}`]);
      expect(await failure(session.pass())).toBe("folder not readable yet");
      expect(session.calls).toEqual([]);
      it.restoreReads();
      await Bun.sleep(150);
      await pollUntil(async () => (await failure(session.pass())) === null, "the pass gets through");
      expect(session.sent()).toEqual([`use ${HIDDEN}`]);
    });

    test("that names one leaves the others alone", async () => {
      const [one, two] = [it.folder(), it.folder()];
      await store.folderReady(two.dir);
      await restartWithout(two.file);
      const server = recordingServer();
      await clients.pi!(one.dir, `use ${one.value}`, server);
      expect(server.sent()).toEqual([`use ${HIDDEN}`]);
    });

    test("Codex: a window that begins inside a turn waits for that turn's folder", async () => {
      const [one, two] = [it.folder(), it.folder()];
      const session = rollout([one.dir, two.dir], "hello");
      await store.folderReady(two.dir);
      state = isolateCodecastDir();
      setPosition(session.file, fs.statSync(session.file).size); // read to here by the process before
      session.more(`use ${two.value}`);
      await restartWithout(two.file);
      const server = recordingServer();
      expect(await failure(session.pass(server))).toBe("folder not readable yet");
      expect(server.sent()).toEqual([]);
    });

    test("that reads on after a restart waits until the last start's files were read", async () => {
      const [one, two] = [it.folder(), it.folder()];
      const session = claude([one.dir, "first"], [two.dir, "then"]);
      await session.pass();
      fs.appendFileSync(session.file, `${JSON.stringify(user(session.sid, one.dir, `use ${two.value}`))}\n`);
      stopKnownValueRedaction();
      forgetPassesForTests();
      it.intercept(fs.promises, "stat", (p) => (p === two.file ? Bun.sleep(100) : undefined));
      await boot();
      await session.pass();
      expect(session.sent().at(-1)).toBe(`use ${HIDDEN}`);
    });
  });
});

/** Reads of `file` fail while `broken`, on the loop and off it. */
function breakable(file: string) {
  const state = { broken: true };
  const refuse = (p: string) => { if (p === file && state.broken) throw errorOf("EIO"); };
  it.intercept(fs.promises, "stat", refuse);
  it.intercept(fs.promises, "readFile", refuse);
  it.intercept(fs, "readFileSync", refuse);
  return state;
}

describe("a session read on after a restart, while a folder the last start knew cannot be read", () => {
  /** A session with a pass in each folder, and one more line said in the last of them. The daemon starts again without `lost`. */
  async function readOn(folders: Array<{ dir: string }>, lost: { file: string }, text: string) {
    const session = claude(...folders.map(({ dir }): [string, string] => [dir, "hello"]));
    await session.pass();
    fs.appendFileSync(session.file, `${JSON.stringify(user(session.sid, folders.at(-1)!.dir, text))}\n`);
    stopKnownValueRedaction();
    forgetPassesForTests();
    const reads = breakable(lost.file);
    await boot();
    await store.whenRecalled();
    const before = session.sent().length;
    return { ...session, reads, since: () => session.sent().slice(before) };
  }

  test("an earlier folder of its own holds it in every pass, and the line goes out once with the value hidden", async () => {
    const [one, two] = [it.folder(), it.folder()];
    const session = await readOn([one, two, one], two, `use ${two.value}`); // a read always names the first
    for (let i = 0; i < 3; i++) {
      expect(await failure(session.pass())).toBe("folder not readable yet");
      await Bun.sleep(60);
    }
    expect(session.since()).toEqual([]);
    session.reads.broken = false;
    await pollUntil(async () => (await failure(session.pass())) === null, "the pass gets through");
    await session.pass();
    expect(session.since()).toEqual([`use ${HIDDEN}`]);
    expect(JSON.stringify(session.calls)).not.toContain(two.value);
  });

  test("a folder that only other sessions named does not hold it", async () => {
    const [mine, other] = [it.folder(), it.folder()];
    await store.folderReady(other.dir);
    const session = await readOn([mine], other, `use ${mine.value}`);
    await session.pass();
    expect(session.since()).toEqual([`use ${HIDDEN}`]);
  });
});

describe("a value that is replaced while its file cannot be read", () => {
  async function replaced() {
    const folder = it.folder();
    await store.folderReady(folder.dir);
    const value = `${folder.value}-replaced`;
    const reads = breakable(folder.file);
    fs.writeFileSync(folder.file, `SERVICE_PASSWORD=${value}\n`);
    await store.rebuildSoon();
    expect(redactKnownValues(folder.value)).toBe(HIDDEN); // the old one stays hidden meanwhile
    return { ...folder, value, reads };
  }

  test("a live line waits, and goes out once with the new value hidden", async () => {
    const { dir, value, reads } = await replaced();
    const session = claude([dir, `use ${value}`]);
    expect(await failure(session.pass())).toBe("folder not readable yet");
    expect(session.calls).toEqual([]);
    reads.broken = false;
    await pollUntil(async () => (await failure(session.pass())) === null, "the pass gets through");
    await session.pass();
    expect(session.sent()).toEqual([`use ${HIDDEN}`]);
  });

  for (const named of [true, false]) {
    test(`a queued write that ${named ? "names the folder" : "says nothing of its folders"} waits, and goes out once with the new value hidden`, async () => {
      if (!named) { // a folder the last start knew, and read by this one
        const known = it.folder();
        await store.folderReady(known.dir);
        await boot();
        await store.whenRecalled();
        expect((store as any).inForce(null)).toBe(true);
        const reads = breakable(known.file);
        const value = `${known.value}-replaced`;
        fs.writeFileSync(known.file, `SERVICE_PASSWORD=${value}\n`);
        await store.rebuildSoon();
        return await sends(value, reads, undefined);
      }
      const { dir, value, reads } = await replaced();
      await sends(value, reads, { folder: dir, launched: false, folders: [dir], complete: true });
    });
  }
  async function sends(value: string, reads: { broken: boolean }, scope: object | undefined): Promise<void> {
    const server = recordingServer();
    const op = { id: "one", type: "addMessages", params: { conversationId: "conv1", messages: [{ messageUuid: "q1", role: "user", content: `use ${value}`, timestamp: 1 }], ...(scope ? { scope } : {}) }, attempts: 0, nextRetryAt: 0, createdAt: Date.now() } as any;
    const send = () => failure(daemon.executeRetryOperation(op, { syncService: server.service, conversationCache: {}, pendingMessages: {}, retryQueue: queueIn("replaced"), updateState: () => {} } as any));
    expect(await send()).toBe("folder not readable yet");
    expect(server.calls).toEqual([]);
    reads.broken = false;
    await pollUntil(async () => (await send()) === null, "the write goes out");
    expect(server.sent()).toEqual([`use ${HIDDEN}`]);
  }
});

describe("a folder is named to the store", () => {
  test("when a session is started or found again", () => {
    const { dir, value } = it.folder();
    daemon.noteStartedSession("conv-started", { tmuxSession: "demo", projectPath: dir, startedAt: Date.now(), agentType: "claude" });
    expect(redactKnownValues(value)).toBe(HIDDEN);
    expect(fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8").match(/startedSessionTmux\.set\(/g)).toHaveLength(1);
  });

  test("when an app server conversation is registered", () => {
    const { dir, value } = it.folder();
    daemon.registerAppServerConversation("conv-thread", "thread-1", { cwd: dir });
    expect(redactKnownValues(value)).toBe(HIDDEN);
  });

  test("when a permission hook brings a call", async () => {
    const { dir, value } = it.folder();
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: randomUUID(), tool_name: "Bash", tool_input: { command: "ls" }, cwd: dir }))]), { method: "POST", url: "/hook/permission", headers: {} });
    let asked = false;
    daemon.handleHookIngressHttp(req as any, { writeHead: () => {}, end: () => {} } as any, { admit: () => ({ ok: true }), refuse: () => {}, permission: () => { asked = true; } } as any);
    await pollUntil(() => asked, "the hook is handed on");
    expect(redactKnownValues(value)).toBe(HIDDEN);
  });
});
