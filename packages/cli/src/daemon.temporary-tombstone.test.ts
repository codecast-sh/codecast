// A session the server hard-deleted is not synced up again, however often the agent's files are re-scanned, and the
// tombstone holds after a daemon restart. A session it only expired is synced as ever: the server hides what arrives and
// revives the session on a write newer than the expiry. Driven through the passes every watcher, the watchdog and a retry use.

import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { restorePath } from "./test-helpers/noFileWriter.js"; // before ./daemon.js: see the file
import { processCodexSession, processSessionFile } from "./daemon.js";
import { getPosition } from "./positionTracker.js";
import type { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";
import { codecastPath } from "./codecastDir.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { strictStub } from "./test-helpers/strictStub.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";
import { applyServerTombstones, forgetTombstoneCache } from "./temporaryTombstones.js";
import { findUnsyncedFiles, getSyncRecord } from "./syncLedger.js";
import { runTemporaryCleanup } from "./temporaryCleanup.js";

const isolated = isolateCodecastDir("temporary-tombstone-daemon-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-tombstone-daemon-"));
const previousHome = process.env.HOME;
// What a pass still costs in CPU (parsing, the store) grows with the machine's load, so the limit follows it.
setDefaultTimeout(loadScaledMs(5_000));
beforeAll(() => { process.env.HOME = path.join(scratch, "home"); });
afterAll(() => {
  process.env.HOME = previousHome;
  restorePath();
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

/** One cleanup run against a server that lists these ids as expired, the way the real list does before its deleted part. */
async function cleanupListing(expired: string[], deleted: string[] = []): Promise<void> {
  await runTemporaryCleanup({
    signedIn: async () => true,
    fetchPage: async (cursor) => cursor && JSON.parse(cursor).source === "deleted"
      ? { expired: [], deleted: deleted.map((session_id) => ({ session_id })), next: null }
      : { expired: expired.map((session_id) => ({ session_id, delete_at: 1 })), deleted: [], next: JSON.stringify({ source: "deleted", cursor: null }) },
    files: { claudeConfigDirs: () => [path.join(scratch, "no-claude")], codexHome: () => path.join(scratch, "no-codex"), isRunning: () => false, isHeld: async () => false, opencodeRunning: async () => false },
    log: () => {},
  });
}

for (const [name, make] of [["Claude", claudeSession], ["Codex", codexSession]] as const) {
  test(`an expired ${name} session still syncs on a re-scan: the server hides it, and revives it on newer work`, async () => {
    const s = make();
    await cleanupListing([s.sessionId]);
    const { syncService, calls } = recordingServer();
    await s.pass(syncService);
    expect(calls).toContain("createConversation");
    expect(getPosition(s.file)).toBeGreaterThan(0);
  });

  test(`a deleted ${name} session is skipped on every re-scan, its file untouched and its position unmoved`, async () => {
    const s = make();
    applyServerTombstones({ deleted: [{ session_id: s.sessionId, deleted_at: 1 }] });
    const before = fs.readFileSync(s.file, "utf8");
    const { syncService, calls } = recordingServer();
    for (let rescan = 0; rescan < 3; rescan++) await s.pass(syncService);
    expect(calls).toEqual([]);
    expect(getPosition(s.file)).toBe(0);
    expect(fs.readFileSync(s.file, "utf8")).toBe(before);
  });

  test(`the tombstone of a ${name} session holds after a daemon restart`, async () => {
    const s = make();
    applyServerTombstones({ deleted: [{ session_id: s.sessionId }] });
    forgetTombstoneCache();
    const { syncService, calls } = recordingServer();
    await s.pass(syncService);
    expect(calls).toEqual([]);
  });
}

for (const [name, make] of [["Claude", claudeSession], ["Codex", codexSession]] as const) {
  test(`a ${name} session the server stopped listing syncs again: a complete read dropped its tombstone`, async () => {
    const s = make();
    applyServerTombstones({ deleted: [{ session_id: s.sessionId, deleted_at: 1 }] });
    const gated = recordingServer();
    await s.pass(gated.syncService);
    expect(gated.calls).toEqual([]);
    applyServerTombstones({ deleted: [] });
    const open = recordingServer();
    await s.pass(open.syncService);
    expect(open.calls).toContain("createConversation");
  });
}

test("an id the session held earlier is skipped too", async () => {
  const s = claudeSession();
  // The server lists the stub, the middle id and the current one as separate rows of one session.
  applyServerTombstones({ deleted: [{ session_id: "stub-id" }, { session_id: s.sessionId }, { session_id: "latest-id" }] });
  const { syncService, calls } = recordingServer();
  await s.pass(syncService);
  expect(calls).toEqual([]);
});

test("a tombstone on one session leaves another session's sync alone", async () => {
  const gone = claudeSession();
  const other = claudeSession();
  applyServerTombstones({ deleted: [{ session_id: gone.sessionId }] });
  const { syncService, calls } = recordingServer();
  await other.pass(syncService);
  expect(calls).toContain("createConversation");
});

for (const [name, make] of [["Claude", claudeSession], ["Codex", codexSession]] as const) {
  test(`a deleted ${name} session the person keeps using is not unsynced on every pass, and reads from where it was once the tombstone goes`, async () => {
    const s = make();
    applyServerTombstones({ deleted: [{ session_id: s.sessionId, deleted_at: 1 }] });
    const gated = recordingServer();
    await s.pass(gated.syncService);
    // The ledger the watchdog and `cast status` read says the file is synced to its size, so neither lists it, however often it is looked at.
    expect(getSyncRecord(s.file)?.lastSyncedPosition).toBe(fs.statSync(s.file).size);
    expect(findUnsyncedFiles(path.dirname(s.file), 7 * 24 * 3600_000)).not.toContain(s.file);
    // The agent writes more: the file shows again until the next pass, which quiets it again.
    fs.appendFileSync(s.file, "\n");
    expect(findUnsyncedFiles(path.dirname(s.file), 7 * 24 * 3600_000)).toContain(s.file);
    await s.pass(gated.syncService);
    expect(findUnsyncedFiles(path.dirname(s.file), 7 * 24 * 3600_000)).not.toContain(s.file);
    // Nothing was read or sent, and the read position is where it was.
    expect(gated.calls).toEqual([]);
    expect(getPosition(s.file)).toBe(0);
    // The server stops listing the session: the file is read from the start.
    applyServerTombstones({ deleted: [] });
    const open = recordingServer();
    await s.pass(open.syncService);
    expect(open.calls).toContain("createConversation");
    expect(getPosition(s.file)).toBeGreaterThan(0);
  });
}
