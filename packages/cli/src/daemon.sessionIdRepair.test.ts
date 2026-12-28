// A conversation whose session id was overwritten on the server gets it back from the first message its session writes
// after a daemon start: nobody has to touch production for it (ct-120169).
import { afterAll, afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { processSessionFile, setSyncServiceForTests, TEST_SCRATCH_DIRNAME } from "./daemon.js";
import type { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { strictStub } from "./test-helpers/strictStub.js";

const isolated = isolateCodecastDir("session-id-repair-");
const base = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_SCRATCH_DIRNAME}-session-id-repair-`));
afterEach(() => setSyncServiceForTests(null));
afterAll(() => {
  isolated.restore();
  fs.rmSync(base, { recursive: true, force: true });
});

test("the first new message of a known session writes its own id to its conversation, once per daemon run", async () => {
  const [sessionId, conversation] = ["44444444-0000-4000-8000-000000000001", "convRepair"];
  const file = path.join(base, `${sessionId}.jsonl`);
  const say = (n: number) => fs.appendFileSync(file, JSON.stringify({ type: "user", uuid: `55555555-0000-4000-8000-00000000000${n}`, sessionId, cwd: base, timestamp: new Date().toISOString(), message: { role: "user", content: `line ${n}` } }) + "\n");
  const bound: Array<[string, string]> = [];
  const sync = strictStub<SyncService>("SyncService", {
    updateSessionId: async (conversationId: string, id: string) => { bound.push([conversationId, id]); },
    offloadImages: async () => {},
    noteFolderDrift: () => {},
    markInteractive: async () => {},
    updateAgentTitle: async () => {},
    addMessages: (async (p: { messages: unknown[] }) => ({ inserted: p.messages.length, ids: [] })) as unknown as SyncService["addMessages"],
  });
  setSyncServiceForTests(sync);
  const queue = strictStub<RetryQueue>("RetryQueue", { getPendingOperations: () => [], hasPendingConversation: () => false, add: (() => "op") as RetryQueue["add"] });
  for (const n of [1, 2]) {
    say(n);
    await processSessionFile(file, sessionId, base, sync, "user123", undefined, { [sessionId]: conversation }, queue, {}, { [sessionId]: "Title" }, () => {});
  }
  expect(bound).toEqual([[conversation, sessionId]]);
});
