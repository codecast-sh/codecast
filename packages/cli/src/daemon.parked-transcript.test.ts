// A transcript whose passes failed and whose session has ended: nothing writes to
// it again, so only the sweeps bring it back. Both must still see it, and the next
// pass must go on from the saved window. Every value is made up.
import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { processSessionFile, shouldTreatClaudeFileAsStale, SYNC_ROWS_PER_PASS, TEST_SCRATCH_DIRNAME } from "./daemon.js";
import { getPosition } from "./positionTracker.js";
import { RetryQueue } from "./retryQueue.js";
import { findUnsyncedFiles, getSyncRecord } from "./syncLedger.js";
import type { SyncService } from "./syncService.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

const isolated = isolateCodecastDir("daemon-parked-");
const base = fs.mkdtempSync(path.join(os.tmpdir(), TEST_SCRATCH_DIRNAME + "-parked-"));
afterAll(() => { isolated.restore(); fs.rmSync(base, { recursive: true, force: true }); });

const DAY = 24 * 60 * 60 * 1000;

function fixture(name: string, sid: string) {
  const cwd = path.join(base, name);
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(cwd, `${sid}.jsonl`);
  const line = (i: number, content: unknown = [{ type: "text", text: `line ${i}` }]) => JSON.stringify({
    type: "user", cwd, sessionId: sid, uuid: `${name}-${i}`, parentUuid: i > 1 ? `${name}-${i - 1}` : null,
    timestamp: new Date(Date.UTC(2026, 11, 26, 10, 0, i)).toISOString(), message: { role: "user", content },
  }) + "\n";
  const sent: any[] = [];
  const server = { failAfter: Infinity };
  // Anything a pass asks beyond the two calls below is an enrichment and answers nothing.
  const service = new Proxy({
    createConversation: async () => "conv-" + name,
    addMessages: async ({ messages }: any) => {
      if (sent.length >= server.failAfter) throw new Error("ingest transaction deadline");
      sent.push(...messages.filter((m: any) => !sent.some((had) => had.messageUuid === m.messageUuid))); // the server drops a second copy
      return { inserted: messages.length, ids: messages.map((_: unknown, i: number) => String(i)) };
    },
  } as any, { get: (t, k) => k in t ? t[k] : k === "then" ? undefined : async () => null }) as SyncService;
  const queue = new RetryQueue({ persistPath: path.join(base, `${name}-queue.json`), droppedPath: path.join(base, `${name}-dropped.json`), persistDebounceMs: 0, initialDelayMs: 1, maxDelayMs: 5 });
  // The batch a pass could not send waits here, and the transcript waits for it.
  const drain = async () => {
    queue.setExecutor(async (op) => { await service.addMessages(op.params as any); return true; });
    queue.start();
    await pollUntil(() => queue.getPendingOperations().length === 0, "the retry queue");
  };
  const cache = { [sid]: "conv-" + name };
  const pass = () => processSessionFile(file, sid, "/nowhere/demo", service, "u", undefined, cache, queue, {}, {}, () => {});
  return { cwd, file, line, sent, server, pass, drain };
}

test("a parked transcript of an ended session is found again and completed", async () => {
  const t = fixture("parked", "7d0c3f2e-1111-4222-8333-94fb0c1d2e40");
  const rows = SYNC_ROWS_PER_PASS * 3;
  fs.writeFileSync(t.file, Array.from({ length: rows }, (_, i) => t.line(i + 1)).join(""));
  // The session ended two days ago: the file is older than every pass over it.
  const ended = new Date(Date.now() - 2 * DAY);
  fs.utimesSync(t.file, ended, ended);

  t.server.failAfter = SYNC_ROWS_PER_PASS; // the first window lands, the second does not
  await t.pass().catch(() => {});
  const saved = getPosition(t.file);
  expect(saved).toBeGreaterThan(0);
  expect(saved).toBeLessThan(fs.statSync(t.file).size);

  // The scan at a daemon's start, and the watchdog's every five minutes.
  expect(findUnsyncedFiles(t.cwd)).toEqual([t.file]);
  expect(shouldTreatClaudeFileAsStale(fs.statSync(t.file), getSyncRecord(t.file))).toBe(true);

  t.server.failAfter = Infinity;
  await t.drain();
  await t.pass();
  expect(t.sent.map((m) => m.messageUuid)).toEqual(Array.from({ length: rows }, (_, i) => `parked-${i + 1}`));
  expect(getPosition(t.file)).toBe(fs.statSync(t.file).size);
  expect(findUnsyncedFiles(t.cwd)).toEqual([]);
});

test("an image only the backup holds is recovered from a window after the first", async () => {
  const t = fixture("backup", "7d0c3f2e-1111-4222-8333-94fb0c1d2e41");
  const result = (content: unknown) => [{ type: "tool_result", tool_use_id: "shot-1", content }];
  const head = Array.from({ length: SYNC_ROWS_PER_PASS + 5 }, (_, i) => t.line(i + 1)).join("");
  const at = SYNC_ROWS_PER_PASS + 6;
  fs.writeFileSync(t.file, head + t.line(at, result("[result unavailable]")));
  fs.writeFileSync(t.file + ".bak", head + t.line(at, result([{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }])));
  await t.pass();
  expect(t.sent.length).toBe(at);
  expect(t.sent.at(-1).images?.map((i: any) => i.toolUseId)).toEqual(["shot-1"]);
});
