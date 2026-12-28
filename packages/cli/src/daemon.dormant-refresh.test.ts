import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DORMANT_CLAIM_TTL_MS, HEARTBEAT_ALIVE_MS, STATUS_TRUST_TTL_MS, deriveLiveAt, type ProjectableInboxRow } from "@codecast/shared/contracts";
import { placeProjectableRow } from "@codecast/shared/contracts/inboxPlacement";
import { acquireSessionProcessOwnership, findSessionFile, paneReconcileTarget, primeSessionFileIndexAtBoot, reconciledStatusWithTasks, resetSessionFileIndexForTests, resolveTurnEndStatus } from "./daemon.js";
import { closeDaemonWorkers, configureDaemonWorkers } from "./workers/bridge.js";
import { writeThreadStatePulse } from "./threadStateStamp.js";

const START = 1_800_000_000_000;
const task = { id: "bjmsej5ia", kind: "background" as const };
const dormant = (openTasksAt: number, lastHeartbeat: number | null = openTasksAt): ProjectableInboxRow => ({
  _id: "dormant-background-wait",
  updated_at: START,
  message_count: 275,
  agent_status: "dormant",
  thread_state_status: "dormant",
  is_idle: true,
  open_tasks: [task],
  open_tasks_at: openTasksAt,
  last_heartbeat: lastHeartbeat,
});

describe("dormant background task refresh", () => {
  test("boot restores discovered dormant transcripts while the remaining scan is pending", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dormant-slow-scan-"));
    const priorHome = process.env.HOME;
    const priorConfig = process.env.CODECAST_DIR;
    const id = "dddddddd-0000-4000-8000-000000000089";
    const project = path.join(home, ".claude", "projects", "project");
    const file = path.join(project, `${id}.jsonl`);
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const original = fs.promises.readdir;
    const read = spyOn(fs.promises, "readdir").mockImplementation((async (dir: unknown, ...args: unknown[]) => {
      if (String(dir) === path.join(home, ".codex", "sessions")) { reached(); await held; }
      return (original as any)(dir, ...args);
    }) as any);
    let warm: Promise<void> | undefined;
    try {
      process.env.HOME = home;
      process.env.CODECAST_DIR = path.join(home, ".codecast");
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ type: "user", sessionId: id, timestamp: new Date(Date.now() - 60_000).toISOString(), message: { role: "user", content: "Wait for the machine" } }) + "\n");
      writeThreadStatePulse(id, "dormant");
      resetSessionFileIndexForTests();
      warm = primeSessionFileIndexAtBoot();
      await entered;
      expect(findSessionFile(id, { staleOk: true })?.path).toBe(file);
      expect(resolveTurnEndStatus(id)).toBe("dormant");
    } finally {
      release();
      await warm;
      read.mockRestore();
      process.env.HOME = priorHome;
      if (priorConfig === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = priorConfig;
      resetSessionFileIndexForTests();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("boot rediscovers a dormant wait despite unrelated transcript symlinks", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dormant-restart-"));
    const priorHome = process.env.HOME;
    const priorConfig = process.env.CODECAST_DIR;
    const id = "dddddddd-0000-4000-8000-000000000088";
    const project = path.join(home, ".claude", "projects", "project");
    const file = path.join(project, `${id}.jsonl`);
    try {
      process.env.HOME = home;
      process.env.CODECAST_DIR = path.join(home, ".codecast");
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(file, [
        { type: "user", sessionId: id, timestamp: new Date(Date.now() - 60_000).toISOString(), message: { role: "user", content: "Wait for the machine" } },
        { type: "user", sessionId: id, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "wait", content: "Command running in background with ID: live-wait. Output is being written to: /tmp/live-wait.output" }] } },
        { type: "assistant", sessionId: id, message: { role: "assistant", content: "The background job wakes me." } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      fs.symlinkSync("missing.jsonl", path.join(project, "unrelated.jsonl"));
      writeThreadStatePulse(id, "dormant");
      resetSessionFileIndexForTests();
      await configureDaemonWorkers(true, {}, { invocation: { command: process.execPath, args: [path.resolve(import.meta.dir, "main.ts"), "_worker", "scan"] } });
      await primeSessionFileIndexAtBoot();
      expect(findSessionFile(id, { staleOk: true })?.path).toBe(file);
      expect(resolveTurnEndStatus(id)).toBe("dormant");

      const codex = path.join(home, ".codex", "sessions");
      fs.mkdirSync(codex, { recursive: true });
      fs.symlinkSync(file, path.join(codex, `rollout-${id}.jsonl`));
      expect(await acquireSessionProcessOwnership(id)).toBe("unknown");
    } finally {
      closeDaemonWorkers();
      process.env.HOME = priorHome;
      if (priorConfig === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = priorConfig;
      resetSessionFileIndexForTests();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("a verified background wait stays dormant beyond the two-hour claim expiry while its daemon heartbeats", () => {
    const end = START + DORMANT_CLAIM_TTL_MS + 60 * 60_000;
    for (let now = START; now <= end; now += 90_000) {
      expect(paneReconcileTarget("idle", "dormant", false)).toBe("idle");
      expect(reconciledStatusWithTasks("dormant", "idle", true, "dormant")).toBeNull();
      // The report is never re-sent: the heartbeat alone keeps it standing.
      expect(placeProjectableRow(dormant(START, now - 30_000), false, now)).toEqual({ bucket: "dormant", work_state: "dormant" });
    }
  });

  test("a parked workflow's waiting survives a late maintenance pass (2026-10-03)", () => {
    // Quiet for 90 minutes (past the trust TTL), report 30 minutes old, daemon
    // heartbeating: the waiting is vouched for and the row stays dormant.
    const now = START + STATUS_TRUST_TTL_MS + 30 * 60_000;
    const row: ProjectableInboxRow = {
      ...dormant(now - 30 * 60_000, now - 30_000),
      agent_status: "waiting",
      thread_state_status: null,
      open_tasks: [{ id: "w301mlcjt", kind: "workflow" }],
    };
    const live = deriveLiveAt({
      ...row,
      thread_state_status: row.thread_state_status ?? null, thread_state_at: row.thread_state_at ?? null, last_turn_at: row.last_turn_at ?? null,
      pin_predates_user_message: row.pin_predates_user_message ?? null, settle_verdict: row.settle_verdict ?? null, settle_verdict_at: row.settle_verdict_at ?? null,
    }, now);
    expect(live.agent_status).toBe("waiting");
    expect(placeProjectableRow({ ...row, ...live }, false, now).work_state).toBe("dormant");
  });

  test("completed work and lost daemon reports still expire", () => {
    const now = START + DORMANT_CLAIM_TTL_MS;
    expect(placeProjectableRow({ ...dormant(now), open_tasks: [] }, false, now).work_state).toBe("needs_input");
    expect(placeProjectableRow(dormant(now, now - HEARTBEAT_ALIVE_MS), false, now).work_state).toBe("needs_input");
  });

  test("fresh wait evidence cannot conceal a question, error, or wake", () => {
    const now = START + DORMANT_CLAIM_TTL_MS;
    for (const block of [{ awaiting_input: true }, { pending_api_error: true }, { agent_status: "permission_blocked" }, { thread_state_status: "blocked", agent_status: "idle" }]) {
      expect(placeProjectableRow({ ...dormant(now), ...block }, true, now).work_state).toBe("needs_input");
    }
    expect(paneReconcileTarget("busy", "dormant", true)).toBe("working");
    expect(reconciledStatusWithTasks("dormant", "active", true)).toBe("working");
  });
});
