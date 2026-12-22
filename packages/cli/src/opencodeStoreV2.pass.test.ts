// The daemon's real sync pass (processOpencodeSession) over a store that is upgraded from OpenCode 1.x to 2.x while
// the daemon runs. Rows are hand-built from OpenCode's schema (see test-helpers/opencodeV2Store.ts), not recorded.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { processOpencodeSession, setActiveConfigForTests } from "./daemon.js";
import { opencodeDbPath } from "./opencodeStorage.js";
import type { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { strictStub } from "./test-helpers/strictStub.js";
import { addV1Message, addV2Message, addV2Part, addV2Session, createV1Store, createV2Store } from "./test-helpers/opencodeV2Store.js";

const isolated = isolateCodecastDir("oc-v2-pass-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "oc-v2-pass-"));
const previousHome = process.env.HOME;
let seq = 0;
beforeAll(() => { process.env.HOME = path.join(scratch, "home"); });
beforeEach(() => setActiveConfigForTests({ sync_mode: "all" }));
afterEach(() => setActiveConfigForTests(null));
afterAll(() => {
  process.env.HOME = previousHome;
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const queue = strictStub<RetryQueue>("RetryQueue", {
  getPendingOperations: () => [],
  hasPendingConversation: () => false,
  add: () => "queued",
});

/** A server that accepts everything and records the uuids of each batch it is sent. */
function server(): { syncService: SyncService; batches: string[][] } {
  const batches: string[][] = [];
  const syncService = new Proxy({} as SyncService, {
    get: (_target, method) => {
      if (typeof method === "symbol" || method === "then") return undefined;
      if (method === "addMessages") return async (params: { messages: { messageUuid?: string }[] }) => { batches.push(params.messages.map((m) => m.messageUuid ?? "")); };
      return async () => (method === "createConversation" ? `conv-${seq}` : undefined);
    },
  });
  return { syncService, batches };
}

async function pass(sessionId: string, syncService: SyncService, cache: Record<string, string>): Promise<void> {
  await processOpencodeSession(sessionId, syncService, "user", undefined, cache, queue, {}, {}, () => {}, opencodeDbPath());
  await new Promise((resolve) => setImmediate(resolve));
}

test("an upgrade that drops messages from the list does not make the next prompt go missing", async () => {
  const id = `ses_up${++seq}`;
  const file = opencodeDbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  createV1Store(db);
  db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/repo', 't', 1000, 1700)").run(id);
  // 1.x list: seven messages. Two of the user messages hold only synthetic text, which the 2.x import moves to
  // `synthetic` messages the transcript does not show.
  const old: [string, "user" | "assistant", string, boolean][] = [
    ["msg_1", "user", "first prompt", false], ["msg_2", "assistant", "first answer", false],
    ["msg_3", "user", "injected note", true], ["msg_4", "assistant", "second answer", false],
    ["msg_5", "user", "another note", true], ["msg_6", "assistant", "third answer", false],
    ["msg_7", "user", "last prompt before the upgrade", false],
  ];
  old.forEach(([mid, role, text, synthetic], i) => addV1Message(db, { id: mid, session: id, role, text, at: 1000 + i * 100, synthetic }));
  const s = server();
  const cache: Record<string, string> = {};
  await pass(id, s.syncService, cache);
  expect(s.batches.flat()).toEqual(old.map(([mid]) => mid));

  // The upgrade: OpenCode 2.x imports the session (ids and times kept, synthetic-only messages become another type),
  // nothing wakes the daemon, and the person goes on in the 2.x session.
  createV2Store(db);
  addV2Session(db, { id, directory: "/repo", title: "t", created: 1000, updated: 1700 });
  let seqNo = 0;
  for (const [mid, role, text, synthetic] of old) {
    const at = 1000 + seqNo * 100;
    if (synthetic) addV2Message(db, { id: `msg_syn${seqNo}`, session: id, type: "synthetic", seq: seqNo, created: at, data: { text, time: { created: at } } });
    else if (role === "user") addV2Message(db, { id: mid, session: id, type: "user", seq: seqNo, created: at, data: { text, time: { created: at } } });
    else {
      addV2Message(db, { id: mid, session: id, type: "assistant", seq: seqNo, created: at, data: { agent: "build", model: { id: "m", providerID: "p" }, content: [], time: { created: at, completed: at } } });
      addV2Part(db, { message: mid, session: id, ordinal: 0, updated: at, data: { type: "text", text } });
    }
    seqNo++;
  }
  addV2Message(db, { id: "msg_8", session: id, type: "user", seq: seqNo, created: 2000, data: { text: "prompt after the upgrade", time: { created: 2000 } } });
  addV2Message(db, { id: "msg_9", session: id, type: "assistant", seq: seqNo + 1, created: 2100, data: { agent: "build", model: { id: "m", providerID: "p" }, content: [], time: { created: 2100, completed: 2200 } } });
  addV2Part(db, { message: "msg_9", session: id, ordinal: 0, updated: 2200, data: { type: "text", text: "answer after the upgrade" } });
  db.close();

  s.batches.length = 0;
  await pass(id, s.syncService, cache);
  const sent = s.batches.flat();
  expect(sent).toContain("msg_8");
  expect(sent).toContain("msg_9");
});
