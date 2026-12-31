import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { startKnownValueRedaction, stopKnownValueRedaction, whenVaultSettled } from "./knownValueRedaction.js";
import { envFolders, errorOf } from "./test-helpers/envFolders.js";
import { TranscriptWaits } from "./queuedScope.js";
import { recordedFolders } from "./workers/ingestMetadata.js";

const MINUTE = 60_000;
const it = envFolders("waits");
afterAll(() => { stopKnownValueRedaction(); it.remove(); });

/** A clock the test moves. */
function manual() {
  let now = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    clock: {
      now: () => now,
      after: (ms: number, run: () => void) => { const timer = { at: now + ms, run }; timers.add(timer); return { stop: () => void timers.delete(timer) }; },
    },
    pass(ms: number) {
      now += ms;
      for (const timer of timers) if (timer.at <= now) { timers.delete(timer); timer.run(); }
    },
  };
}

describe("the lines of a wait", () => {
  let lines: string[];
  let time: ReturnType<typeof manual>;
  let waits: TranscriptWaits;
  beforeEach(() => { lines = []; time = manual(); waits = new TranscriptWaits((line) => lines.push(line), time.clock); });

  test("half a second gives none", () => {
    waits.begin("a");
    time.pass(500);
    waits.end("a");
    time.pass(5_000);
    expect(lines).toEqual([]);
  });

  for (const [ms, range] of [[1_000, "under 1 min"], [MINUTE - 1, "under 1 min"], [MINUTE, "1 to 10 min"], [10 * MINUTE - 1, "1 to 10 min"], [10 * MINUTE, "10 to 60 min"], [60 * MINUTE - 1, "10 to 60 min"], [60 * MINUTE, "over 1 hour"]] as const) {
    test(`${ms} ms is ${range}`, () => {
      waits.begin("a");
      time.pass(ms);
      waits.end("a");
      expect(lines).toEqual(["[SYNC-WAIT] transcript waits", `[SYNC-WAIT] transcript waited: ${range}`]);
    });
  }

  test("ten failed passes of two sessions in one folder give one line at each end of each wait", async () => {
    const { dir } = it.folder();
    let broken = true;
    const refuse = (p: string) => { if (p === dir && broken) throw errorOf("EINTR"); };
    it.intercept(fs, "readdirSync", refuse);
    it.intercept(fs.promises, "readdir", refuse);
    startKnownValueRedaction({ home: it.home, configDir: it.configDir, env: () => ({}), reads: { answerMs: 400, retryMs: 1, retryMaxMs: 1 } });
    await whenVaultSettled();
    for (let i = 0; i < 10; i++) {
      for (const session of ["a", "b"]) expect(await waits.foldersReady(session, [dir]).then(() => null, (e) => e.message)).toBe("folder not readable yet");
      time.pass(1_000);
      await Bun.sleep(3);
    }
    broken = false;
    for (const session of ["a", "b"]) { await waits.foldersReady(session, [dir]); waits.end(session); }
    expect(lines).toEqual([...Array(2).fill("[SYNC-WAIT] transcript waits"), ...Array(2).fill("[SYNC-WAIT] transcript waited: under 1 min")]);
  });
});

test("the daemon queues both lines for the server as warnings that name no session", async () => {
  const { logUploadForTests, transcriptWaits: waits } = await import("./daemon.js");
  await logUploadForTests.arm();
  waits.begin("made-up-session");
  await Bun.sleep(1_100);
  waits.end("made-up-session");
  const rows = logUploadForTests.queue().filter((row) => row.message.includes("[SYNC-WAIT]"));
  expect(rows.map((row) => [row.level, row.message])).toEqual([["warn", "[SYNC-WAIT] transcript waits"], ["warn", "[SYNC-WAIT] transcript waited: under 1 min"]]);
  expect(JSON.stringify(rows)).not.toContain("made-up-session");
  for (const row of rows) expect(row.metadata?.session_id).toBeUndefined();
});

test("the folders of a transcript are its lines' own, a tool's input aside", () => {
  const lines = [
    { cwd: "/w/one", message: { content: [{ input: { cwd: "/w/tool" } }] } },
    { type: "turn_context", payload: { cwd: "/w/two \"q\"" } },
    { cwd: "/w/one" },
  ].map((line) => JSON.stringify(line));
  expect(recordedFolders([...lines, '{"cwd":"/w/cut","mess'].join("\n"))).toEqual(["/w/one", '/w/two "q"']);
});
