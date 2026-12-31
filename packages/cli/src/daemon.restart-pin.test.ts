// A daemon restart forgets the status it last sent each session. The boot then
// replays the status file the hook left on disk, often a stale `working` (a
// PreToolUse that reached no daemon), or reports `connected`. Read as a flip
// from nothing, that counted as a new turn, the done pin read as an older
// turn's, and the pane reconcile settled the session `idle`: on 2026-12-12/13
// six restarts spent the pins of 15 finished workers, which then filed under
// Needs You once their lead was dismissed.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { publishHookStatus, resolveTurnEndStatus } from "./daemon.js";
import { SyncService } from "./syncService.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const line = (o: object) => JSON.stringify(o) + "\n";
const sync = { updateSessionAgentStatus: async () => true } as unknown as SyncService;

function world(sid: string, pin: { status: string; minutesAgo: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restart-pin-"));
  const prior = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  const now = Date.now();
  fs.mkdirSync(path.join(dir, "thread-state"), { recursive: true });
  fs.writeFileSync(path.join(dir, "thread-state", `${sid}.json`), JSON.stringify({ at: now - pin.minutesAgo * 60_000, status: pin.status }));
  // The brief that started the worker's turn, an hour before its pin.
  const brief = new Date(now - (pin.minutesAgo + 60) * 60_000).toISOString();
  const file = path.join(dir, `${sid}.jsonl`);
  const tail =
    line({ type: "user", sessionId: sid, timestamp: brief, message: { role: "user", content: "LENS: the screens, web and phone." } }) +
    line({ type: "assistant", sessionId: sid, timestamp: brief, message: { role: "assistant", content: "Review sent to the lead." } });
  fs.writeFileSync(file, tail);
  return {
    replay: (status: "working" | "connected") =>
      publishHookStatus(sync, `conv-${sid}`, sid, { status, ts: Math.floor(now / 1000) - 3600 } as any, true),
    settle: () => resolveTurnEndStatus(sid, { path: file, agentType: "claude" }, tail),
    restore: () => {
      if (prior === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = prior;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("a restart's replayed status keeps the pin", () => {
  for (const status of ["working", "connected"] as const) {
    test(`a replayed ${status} over a done pin settles done`, () => {
      const w = world(`restart-pin-${status}`, { status: "done", minutesAgo: 20 * 60 });
      try {
        w.replay(status);
        expect(w.settle()).toBe("done");
      } finally {
        w.restore();
      }
    });
  }

  test("a dormant pin holds the same way", () => {
    const w = world("restart-pin-dormant", { status: "dormant", minutesAgo: 30 });
    try {
      w.replay("working");
      expect(w.settle()).toBe("dormant");
    } finally {
      w.restore();
    }
  });

  test("with no declared pin, the first active status after a restart is still a turn start", () => {
    const w = world("restart-pin-blocked", { status: "blocked", minutesAgo: 30 });
    try {
      w.replay("working");
      expect(w.settle()).toBe("idle");
    } finally {
      w.restore();
    }
  });
});

test("a copy that ends names itself, so the server can tell an older one from the one that runs now", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const real = new SyncService({ convexUrl: "http://localhost:0", userId: "u", authToken: "t" });
  (real as any).mutate = async (fn: string, args: Record<string, unknown>) => { calls.push([fn, args]); return { applied: true }; };
  const sid = `ended-${process.pid}`;
  publishHookStatus(real, "conv-ended", sid, { status: "stopped", ts: Date.now() / 1000 } as any, true);
  const sent = (fn: string) => calls.find(([name]) => name === fn)?.[1];
  await pollUntil(() => !!sent("conversations:markSessionCompleted") && !!sent("managedSessions:updateAgentStatus"), "both writes of the end");
  expect(sent("conversations:markSessionCompleted")).toMatchObject({ conversation_id: "conv-ended", session_id: sid });
  expect(sent("managedSessions:updateAgentStatus")).toMatchObject({ agent_status: "stopped", session_id: sid });
});
