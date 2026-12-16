// An idle compaction writes its summary into a parked session as a user-role
// line that nobody delivered. Neither of the daemon's turn-start readers may
// count it, or the session's dormant or done pin reads as an earlier turn's and
// the session files under Needs You with no ask (ct-102518).
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { declaredSettleVerdict, latestTurnStartTs, markTurnStarted, readFileTailSync, resolveTurnEndStatus, transcriptTailTurnStartTs } from "./daemon.js";
import { noteCompactionStatus } from "./idleCompactionVerdict.js";
import { transcriptTurnStartTs } from "./transcriptTurnStart.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.";
const NOTICE = "Compacted while idle, before the prompt cache expired";

describe("an idle compaction starts no turn", () => {
  test("in a synced batch: the pin before it still speaks", () => {
    const sid = "idle-compaction-keeps-pin";
    const now = Date.now();
    markTurnStarted(sid, now - 600_000);
    const pin = { at: now - 300_000, status: "dormant" as const };
    const batch = [
      { role: "user", timestamp: now - 60_000, content: `${SUMMARY}\n\nSummary: …` },
      { role: "system", timestamp: now - 58_000, content: NOTICE },
    ];
    expect(latestTurnStartTs(batch)).toBeNull();
    expect(declaredSettleVerdict(sid, now, undefined, pin)).toBe("dormant");
  });

  test("in a transcript tail read after a restart: the turn before it is still the newest", () => {
    const line = (o: object) => JSON.stringify(o) + "\n";
    const T1 = "2026-08-31T10:00:00.000Z";
    const T2 = "2026-08-31T11:00:00.000Z";
    const tail =
      line({ type: "user", sessionId: "s1", timestamp: T1, message: { role: "user", content: "ship it" } }) +
      line({ type: "system", subtype: "compact_boundary", sessionId: "s1", timestamp: T2, content: "Conversation compacted" }) +
      line({ type: "user", isCompactSummary: true, sessionId: "s1", timestamp: T2, message: { role: "user", content: SUMMARY } }) +
      line({ type: "system", subtype: "informational", sessionId: "s1", timestamp: T2, content: NOTICE });
    expect(transcriptTailTurnStartTs(tail, "s1")).toBe(Date.parse(T1));
  });
});

// jx7etyd, 2026-11-28: pinned done at 16:06, the daemon restarted at 16:28,
// Claude Code compacted the idle session at 17:00. Daemon log: done,
// compacting, working, then [STATUS-PANE-RECONCILE] stored=working pane=idle
// -> idle. The restart had dropped the turn mark, and the summary alone filled
// the transcript tail, so the restart-proof reader dated the turn to the
// compaction and the pin read as an older turn's.
describe("an idle compaction after a daemon restart keeps the declared verdict", () => {
  const line = (o: object) => JSON.stringify(o) + "\n";

  function world(sid: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idle-compaction-"));
    const prior = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = dir;
    // The pin predates this daemon process, as a pin before a restart does.
    fs.mkdirSync(path.join(dir, "thread-state"), { recursive: true });
    fs.writeFileSync(path.join(dir, "thread-state", `${sid}.json`), JSON.stringify({ at: Date.now() - 3_600_000, status: "done" }));
    const at = new Date().toISOString();
    const file = path.join(dir, `${sid}.jsonl`);
    const tail =
      line({ type: "system", subtype: "compact_boundary", sessionId: sid, timestamp: at, content: "Conversation compacted" }) +
      line({ type: "user", isCompactSummary: true, sessionId: sid, timestamp: at, message: { role: "user", content: `${SUMMARY}\n\nSummary: …` } }) +
      line({ type: "system", subtype: "informational", sessionId: sid, timestamp: at, content: NOTICE });
    fs.writeFileSync(file, tail);
    const settle = () => resolveTurnEndStatus(sid, { path: file, agentType: "claude" }, tail);
    const restore = () => {
      if (prior === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = prior;
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { settle, restore };
  }

  test("the compaction's settle is the done it interrupted", () => {
    const sid = "idle-compaction-after-restart";
    const { settle, restore } = world(sid);
    try {
      // The stamp fence alone: the bug.
      expect(settle()).toBe("idle");
      noteCompactionStatus(sid, "compacting", "done");
      expect(settle()).toBe("done");
      // A resync of input older than the compaction is no new turn.
      markTurnStarted(sid, Date.now() - 1_800_000);
      expect(settle()).toBe("done");
    } finally {
      noteCompactionStatus(sid, "stopped", undefined);
      restore();
    }
  });

  test("a turn after the compaction speaks for itself", () => {
    const sid = "idle-compaction-then-turn";
    const { settle, restore } = world(sid);
    try {
      noteCompactionStatus(sid, "compacting", "done");
      markTurnStarted(sid, Date.now() + 1000);
      expect(settle()).toBe("idle");
      noteCompactionStatus(sid, "compacting", "done");
      noteCompactionStatus(sid, "thinking", "compacting");
      expect(settle()).toBe("idle");
    } finally {
      restore();
    }
  });

  // jx7ej8v, 2026-12-15: pinned dormant at 22:54, the daemon restarted at
  // 23:00 (no turn mark, and the compaction began from "connected", so
  // compactionVerdict held nothing), and at 23:48 an idle compaction wrote a
  // summary plus ~40 KB of attachments: the 64 KB tail held no turn start and
  // its oldest line was the compaction's. The settle reads further back.
  test("a compaction that fills the tail is read past to the turn the pin answered", async () => {
    const sid = "idle-compaction-fills-tail";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idle-compaction-"));
    const prior = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = dir;
    try {
      const now = Date.now();
      fs.mkdirSync(path.join(dir, "thread-state"), { recursive: true });
      fs.writeFileSync(path.join(dir, "thread-state", `${sid}.json`), JSON.stringify({ at: now - 3_600_000, status: "dormant" }));
      const iso = (ms: number) => new Date(ms).toISOString();
      const attachment = (i: number) => line({ type: "attachment", sessionId: sid, timestamp: iso(now - 1000 + i), attachment: { type: "hook_success", content: "x".repeat(2000) } });
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(file,
        line({ type: "user", sessionId: sid, timestamp: iso(now - 2 * 3_600_000), message: { role: "user", content: "Why is this classified as needs you?" } }) +
        line({ type: "assistant", sessionId: sid, timestamp: iso(now - 2 * 3_600_000 + 60_000), message: { role: "assistant", content: [{ type: "text", text: "Diagnosed." }], stop_reason: "end_turn" } }) +
        line({ type: "user", isCompactSummary: true, sessionId: sid, timestamp: iso(now - 2000), message: { role: "user", content: `${SUMMARY}\n\n${"s".repeat(30_000)}` } }) +
        Array.from({ length: 40 }, (_, i) => attachment(i)).join(""));
      const tail = readFileTailSync(file);
      // The 64 KB window alone dates the turn to the compaction: the bug.
      expect(transcriptTailTurnStartTs(tail, sid)).toBeGreaterThan(now - 3_600_000);
      // The first settle reads wide off the loop; the next one has its answer.
      expect(resolveTurnEndStatus(sid, { path: file, agentType: "claude" }, tail)).toBe("idle");
      await pollUntil(() => resolveTurnEndStatus(sid, { path: file, agentType: "claude" }, tail) === "dormant", "the wide read lands");
    } finally {
      if (prior === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = prior;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a compaction inside a turn, or from an undeclared settle, holds nothing", () => {
    const sid = "compaction-mid-turn";
    const { settle, restore } = world(sid);
    try {
      noteCompactionStatus(sid, "compacting", "working");
      expect(settle()).toBe("idle");
      noteCompactionStatus(sid, "compacting", "idle");
      expect(settle()).toBe("idle");
    } finally {
      restore();
    }
  });
});

describe("the wide turn-start read runs only when it can change the verdict", () => {
  const line = (o: object) => JSON.stringify(o) + "\n";
  const T0 = Date.parse("2026-12-15T20:00:00.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const tail = line({ type: "user", isCompactSummary: true, sessionId: "w", timestamp: iso(T0), message: { role: "user", content: SUMMARY } })
    + line({ type: "attachment", sessionId: "w", timestamp: iso(T0 + 1000), attachment: { type: "hook_success" } });
  const turn = line({ type: "user", sessionId: "w", timestamp: iso(T0 - 3_600_000), message: { role: "user", content: "ship it" } });
  const counted = () => {
    const c = { reads: 0, lands: 0, read: async () => { c.reads++; return turn + tail; }, landed: () => { c.lands++; } };
    return c;
  };

  test("no pin, or a pin the near window already covers: no wide read", async () => {
    const c = counted();
    expect(transcriptTurnStartTs("/t/a.jsonl", tail, "w", null, c.read, c.landed)).toBe(T0);
    expect(transcriptTurnStartTs("/t/a.jsonl", tail, "w", T0 + 500, c.read, c.landed)).toBe(T0);
    await Promise.resolve();
    expect(c.reads).toBe(0);
    expect(c.lands).toBe(0);
  });

  test("an older pin reads wide once, off the loop, until a turn starts in the window", async () => {
    const c = counted();
    const ask = (t = tail) => transcriptTurnStartTs("/t/b.jsonl", t, "w", T0 - 1_800_000, c.read, c.landed);
    expect(ask()).toBe(T0);
    expect(ask()).toBe(T0);
    await pollUntil(() => ask() === T0 - 3_600_000, "the wide read lands");
    // The settle that started the read is asked to run again once it lands.
    expect(c.reads).toBe(1);
    expect(c.lands).toBe(1);
    const T1 = T0 + 60_000;
    expect(ask(tail + line({ type: "user", sessionId: "w", timestamp: iso(T1), message: { role: "user", content: "next" } }))).toBe(T1);
    expect(ask()).toBe(T0);
    await pollUntil(() => c.reads === 2, "a fresh wide read");
  });
});
