// A daemon restart keeps beating the sessions the last daemon parked. Without
// it a parked Ship subject stopped beating, its run wake lapsed, and the inbox
// filed it under Needs You while the run was still live (ct-102132).
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detachParkLedgerForTests, herdTakeForTests, publishHookStatus, readAgentStatusFiles, restoreHibernationParks, runHeartbeatFlush,
  sessionParkStateForTests, setSyncServiceForTests, trackSessionPaneForTests,
} from "./daemon.js";
import { appendStatusSpool, drainAllStatusSpools } from "./statusSpool.js";
import type { SyncService } from "./syncService.js";
import { cutDaemon } from "./test-helpers/cutDaemon.js";
import { buildHeartbeatPatch } from "../../convex/convex/managedSessions.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "park-restore-"));
const file = path.join(dir, "parked-sessions.json");
afterEach(() => {
  for (const id of ["restore-parked", "restore-live"]) {
    trackSessionPaneForTests(id, null);
    herdTakeForTests.lastHookStatus.delete(id);
  }
  setSyncServiceForTests(null);
  // Later test files in this process must not write to this ledger.
  detachParkLedgerForTests();
  fs.rmSync(file, { force: true });
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

test("a session parked before the restart beats as hibernated after it", () => {
  fs.writeFileSync(file, JSON.stringify(["restore-parked"]));
  expect(sessionParkStateForTests("restore-parked").beating).toBe(false);

  expect(restoreHibernationParks(file)).toEqual(["restore-parked"]);
  expect(sessionParkStateForTests("restore-parked")).toEqual({ parked: true, beating: true, paneTracked: false, status: "hibernated" });
});

test("a session that already has a pane again is not restored as parked", () => {
  trackSessionPaneForTests("restore-live", "cc-resume-live", { status: "idle" });
  fs.writeFileSync(file, JSON.stringify(["restore-live"]));

  expect(restoreHibernationParks(file)).toEqual([]);
  expect(sessionParkStateForTests("restore-live")).toMatchObject({ parked: false, status: "idle" });
});

// The boot then replays every status the hooks left on disk, and one older than the park says nothing new: read as
// news, it put the hand's old "dormant" over the park it had just restored, and a run took the hand's old pin for its
// answer (ct-120442, 2026-12-28).
describe("a restart replays the statuses left on disk", () => {
  const id = "restore-parked";
  const HOUR = 3_600_000;
  const seconds = (ms: number) => Math.floor(ms / 1000);

  /** A parked session with its ledger on disk, and main()'s own replay: the spools, then the status files. */
  async function world(ledger: unknown, ledgerAt?: number) {
    const statusDir = fs.mkdtempSync(path.join(dir, "agent-status-"));
    fs.writeFileSync(file, JSON.stringify(ledger));
    if (ledgerAt !== undefined) fs.utimesSync(file, ledgerAt / 1000, ledgerAt / 1000);
    const writes: string[] = [];
    const completed: string[] = [];
    const claims: string[] = [];
    const sync = {
      updateSessionAgentStatus: async (_conv: string, status: string) => { writes.push(status); return true; },
      markSessionCompleted: async (conv: string) => { completed.push(conv); },
      cancelPendingPermissions: async () => 0,
    } as unknown as SyncService;
    const none = () => undefined;
    const reached: string[] = [];
    const logged: string[] = [];
    const { handleStatusData } = await cutDaemon(["handleStatusData"], {
      publishHookStatus: (...args: Parameters<typeof publishHookStatus>) => { reached.push(args[3].status); return publishHookStatus(...args); },
      syncService: sync,
      conversationCache: { [id]: "conv-parked" },
      lastHookStatus: herdTakeForTests.lastHookStatus,
      lastSentAgentStatus: new Map(),
      turnClaims: () => ({ apply: (_s: string, _c: string, status: string) => { claims.push(status); } }),
      admitHookPost: () => true,
      hookTranscriptFor: (sessionId: string) => path.join(dir, `${sessionId}.jsonl`),
      primeOpenTaskScan: async () => {},
      readFileTailAsync: async () => "",
      resolveTurnEndStatus: () => "dormant",
      claudeTranscriptFor: none, findSessionFile: none, learnSessionFile: none, noteCompactionStatus: none, persistHookStatus: none,
      requestPromptSnapshot: none, requestTurnSnapshot: none, markTurnCompleted: none, log: (line: string) => { logged.push(line); },
      classifyBypassBlock: () => ({ suppress: false }),
      observedDeadPanes: new Set(), preAskUserQuestionStatus: new Map(), awaitingAskUserQuestion: new Map(), openPermissionDialogs: new Map(),
      idleTimers: new Map(), recentCompactionTs: new Map(), recentSessionInjections: new Map(), postCompactionRecoveryTimers: new Map(),
      permissionRecordPending: new Set(), permissionRecordIds: new Map(), permissionSettling: new Set(), permissionHookWaiters: { releaseSession: none },
    });
    return {
      writes, completed, claims, sync, reached, logged,
      statusFile: (record: object) => fs.writeFileSync(path.join(statusDir, `${id}.json`), JSON.stringify(record)),
      spool: (record: object) => appendStatusSpool(statusDir, id, record),
      boot: async () => {
        restoreHibernationParks(file);
        for (const { sessionId, records } of await drainAllStatusSpools<any>(statusDir)) for (const r of records) handleStatusData(sessionId, r);
        for (const f of await readAgentStatusFiles(statusDir)) if (f.data) handleStatusData(f.sessionId, f.data, f.filePath);
        // The idle settle re-enters after it has read the transcript's tail.
        await Bun.sleep(20);
      },
    };
  }
  const parkedAt = (at: number) => [id, { parked_at: { [id]: at } }];

  for (const status of ["dormant", "idle", "working", "stopped"]) {
    test(`an old "${status}" status file leaves the parked session parked, and its bookkeeping still runs`, async () => {
      const w = await world(parkedAt(Date.now() - HOUR));
      w.statusFile({ status, ts: seconds(Date.now() - 2 * HOUR) });
      await w.boot();
      expect(sessionParkStateForTests(id)).toMatchObject({ parked: true, status: "hibernated" });
      expect(w.writes).toEqual([]);
      expect(w.completed).toEqual([]);
      const settled = status === "idle" ? "dormant" : status;
      expect(w.claims).toContain(status);
      expect(w.reached).toEqual([settled]);
      expect(w.logged.filter((l) => l.startsWith("Hook status:"))).toEqual([]);
      expect(herdTakeForTests.lastHookStatus.get(id)?.status).toBe(settled as any);
    });
  }

  test("old spooled statuses leave it parked", async () => {
    const w = await world(parkedAt(Date.now() - HOUR));
    await w.spool({ status: "thinking", ts: seconds(Date.now() - 3 * HOUR) });
    await w.spool({ status: "idle", ts: seconds(Date.now() - 2 * HOUR) });
    await w.boot();
    expect(sessionParkStateForTests(id)).toMatchObject({ parked: true, status: "hibernated" });
    expect(w.writes).toEqual([]);
    expect(w.reached).toEqual(["thinking", "dormant"]);
  });

  test("a ledger from before parks had a time counts from when it was last written", async () => {
    const w = await world([id], Date.now() - HOUR);
    w.statusFile({ status: "dormant", ts: seconds(Date.now() - 2 * HOUR) });
    await w.boot();
    expect(sessionParkStateForTests(id).status).toBe("hibernated");
    expect(w.writes).toEqual([]);
  });

  test("with such a ledger, a status newer than its last write wakes the session", async () => {
    const w = await world([id], Date.now() - 2 * HOUR);
    w.statusFile({ status: "working", ts: seconds(Date.now() - HOUR) });
    await w.boot();
    expect(w.logged.filter((l) => l.startsWith("Hook status:")).length).toBe(1);
    expect(sessionParkStateForTests(id).status).toBe("working");
  });

  test("a status newer than the park wakes it, also one that says the same as the old one", async () => {
    const w = await world(parkedAt(Date.now() - 2 * HOUR));
    await w.spool({ status: "dormant", ts: seconds(Date.now() - 3 * HOUR) });
    w.statusFile({ status: "dormant", ts: seconds(Date.now() - HOUR) });
    await w.boot();
    await Bun.sleep(5);
    expect(sessionParkStateForTests(id).status).toBe("dormant");
    expect(w.writes).toEqual(["dormant"]);
  });

  test("a parked session the last boot reported dormant beats as hibernated again, and the server writes it", async () => {
    const reportedAt = Date.now() - 60_000;
    const w = await world([id], reportedAt);
    w.statusFile({ status: "dormant", ts: seconds(Date.now() - 2 * HOUR) });
    await w.boot();
    const beats: any[] = [];
    setSyncServiceForTests({ ...w.sync, heartbeatManagedSessionsBatch: async (p: any[]) => { beats.push(...p); return { updated: p.length, unknown: [] }; } } as unknown as SyncService);
    await runHeartbeatFlush();
    const beat = beats.find((b) => b.session_id === id);
    expect(beat.agent_status).toBe("hibernated");
    const row = { agent_status: "dormant", agent_status_updated_at: reportedAt, agent_status_write_at: reportedAt, last_heartbeat: reportedAt };
    expect(buildHeartbeatPatch(row, beat.agent_status, beat.client_ts, Date.now())).toMatchObject({ agent_status: "hibernated" });
  });
});
