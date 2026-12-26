// The daemon's real sync pass (processOpencodeSession) over an OpenCode store on disk, with a server that accepts
// everything and records what it is sent. Shared by the tests that run a store through an upgrade or a fork.
import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { processOpencodeSession, setActiveConfigForTests } from "../daemon.js";
import { opencodeDbPath } from "../opencodeStorage.js";
import type { RetryQueue } from "../retryQueue.js";
import type { SyncService } from "../syncService.js";
import { isolateCodecastDir } from "./codecastDir.js";
import { strictStub } from "./strictStub.js";

const queue = strictStub<RetryQueue>("RetryQueue", {
  getPendingOperations: () => [],
  hasPendingConversation: () => false,
  add: () => "queued",
});

/** Call at the top of a test file: points HOME and the codecast dir at scratch space for the file's tests. */
export function opencodePassHarness(prefix: string) {
  const isolated = isolateCodecastDir(prefix);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

  /** A server that accepts everything and records the uuids of each batch it is sent. */
  function server(): { syncService: SyncService; batches: string[][]; /** the newest content the server holds per uuid, as its upsert leaves it */ stored: Map<string, string> } {
    const batches: string[][] = [];
    const stored = new Map<string, string>();
    const syncService = new Proxy({} as SyncService, {
      get: (_target, method) => {
        if (typeof method === "symbol" || method === "then") return undefined;
        if (method === "addMessages") return async (params: { messages: { messageUuid?: string; content?: string }[] }) => {
          batches.push(params.messages.map((m) => m.messageUuid ?? ""));
          for (const m of params.messages) stored.set(m.messageUuid ?? "", m.content ?? "");
        };
        return async () => (method === "createConversation" ? `conv-${seq}` : undefined);
      },
    });
    return { syncService, batches, stored };
  }

  async function pass(sessionId: string, syncService: SyncService, cache: Record<string, string>): Promise<void> {
    await processOpencodeSession(sessionId, syncService, "user", undefined, cache, queue, {}, {}, () => {}, opencodeDbPath());
    await new Promise((resolve) => setImmediate(resolve));
  }

  /** A new, empty machine OpenCode database under the harness's HOME, opened for writing. */
  function openStore(): Database {
    const file = opencodeDbPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
    return new Database(file);
  }

  return { server, pass, openStore, nextId: (stem: string) => `ses_${stem}${++seq}` };
}
