// A session the server expired or deleted is not synced up again, however often the agent's files are re-scanned,
// and the tombstone holds after a daemon restart. Driven through the passes every watcher, the watchdog and a retry use.

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { processCodexSession, processSessionFile } from "./daemon.js";
import { getPosition } from "./positionTracker.js";
import type { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";
import { codecastPath } from "./codecastDir.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { strictStub } from "./test-helpers/strictStub.js";
import { applyServerTombstones, forgetTombstoneCache } from "./temporaryTombstones.js";

const isolated = isolateCodecastDir("temporary-tombstone-daemon-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-tombstone-daemon-"));
const previousHome = process.env.HOME;
beforeAll(() => { process.env.HOME = path.join(scratch, "home"); });
afterAll(() => {
  process.env.HOME = previousHome;
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(codecastPath("temporary-tombstones.json"), { force: true });
  forgetTombstoneCache();
});

const AT = "2026-12-21T12:00:00.000Z";
const CWD = "/work/app";

function recordingServer(): { syncService: SyncService; calls: string[] } {
  const calls: string[] = [];
  const syncService = new Proxy({} as SyncService, {
    get: (_target, method) => typeof method === "symbol" || method === "then" ? undefined : async () => {
      calls.push(method);
      return method === "createConversation" ? "conversation-created" : undefined;
    },
  });
  return { syncService, calls };
}

const queue = strictStub<RetryQueue>("RetryQueue", {
  getPendingOperations: () => [],
  hasPendingConversation: () => false,
  add: () => "queued",
});

function write(file: string, rows: unknown[]): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return file;
}

function claudeSession() {
  const sessionId = randomUUID();
  const file = write(path.join(scratch, "claude", "proj", `${sessionId}.jsonl`), [
    { parentUuid: null, type: "user", cwd: CWD, sessionId, message: { role: "user", content: "One quick question." }, uuid: "u1", timestamp: AT },
    { parentUuid: "u1", type: "assistant", cwd: CWD, sessionId, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "An answer." }] }, uuid: "u2", timestamp: AT },
  ]);
  const pass = (server: SyncService) => processSessionFile(file, sessionId, CWD, server, "user", undefined, {}, queue, {}, {}, () => {});
  return { sessionId, file, pass };
}

function codexSession() {
  const sessionId = randomUUID();
  const file = write(path.join(scratch, "codex", `rollout-${sessionId}.jsonl`), [
    { type: "session_meta", timestamp: AT, payload: { id: sessionId, cwd: CWD, source: "cli" } },
    { type: "response_item", timestamp: AT, payload: { type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "One quick question." }] } },
  ]);
  const pass = (server: SyncService) => processCodexSession(file, sessionId, server, "user", undefined, {}, queue, {}, {}, () => {});
  return { sessionId, file, pass };
}

test("a session nobody tombstoned syncs as before", async () => {
  const s = claudeSession();
  const { syncService, calls } = recordingServer();
  await s.pass(syncService);
  expect(calls).toContain("createConversation");
});

for (const [name, make] of [["Claude", claudeSession], ["Codex", codexSession]] as const) {
  test(`an expired ${name} session is skipped on every re-scan, its file untouched and its position unmoved`, async () => {
    const s = make();
    applyServerTombstones({ expired: [{ session_id: s.sessionId, delete_at: 1 }], deleted: [] });
    const before = fs.readFileSync(s.file, "utf8");
    const { syncService, calls } = recordingServer();
    for (let rescan = 0; rescan < 3; rescan++) await s.pass(syncService);
    expect(calls).toEqual([]);
    expect(getPosition(s.file)).toBe(0);
    expect(fs.readFileSync(s.file, "utf8")).toBe(before);
  });

  test(`the tombstone of a ${name} session holds after a daemon restart`, async () => {
    const s = make();
    applyServerTombstones({ expired: [], deleted: [{ session_id: s.sessionId }] });
    forgetTombstoneCache();
    const { syncService, calls } = recordingServer();
    await s.pass(syncService);
    expect(calls).toEqual([]);
  });
}

test("an id the session held earlier is skipped too", async () => {
  const s = claudeSession();
  // The server lists the stub, the middle id and the current one as separate rows of one session.
  applyServerTombstones({ expired: [{ session_id: "stub-id" }, { session_id: s.sessionId }, { session_id: "latest-id" }], deleted: [] });
  const { syncService, calls } = recordingServer();
  await s.pass(syncService);
  expect(calls).toEqual([]);
});

test("a session kept during its grace day syncs again once its tombstone is gone", async () => {
  const s = claudeSession();
  applyServerTombstones({ expired: [{ session_id: s.sessionId }], deleted: [] }, 1_000);
  applyServerTombstones({ expired: [], deleted: [] }, 2_000);
  applyServerTombstones({ expired: [], deleted: [] }, 2_000 + 7 * 60 * 60 * 1000);
  const { syncService, calls } = recordingServer();
  await s.pass(syncService);
  expect(calls).toContain("createConversation");
});

test("a tombstone on one session leaves another session's sync alone", async () => {
  const gone = claudeSession();
  const other = claudeSession();
  applyServerTombstones({ expired: [{ session_id: gone.sessionId }], deleted: [] });
  const { syncService, calls } = recordingServer();
  await other.pass(syncService);
  expect(calls).toContain("createConversation");
});
