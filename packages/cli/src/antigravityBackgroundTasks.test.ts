import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { sessionActivity } from "@codecast/shared/contracts/sessionActivity";
import {
  antigravityPaneBackgroundWork,
  antigravityTranscriptTailCanceled,
  openAntigravityBackgroundTasks,
  primeAntigravityOpenTaskScan,
  readAntigravityDbStateAsync,
  reconcileAntigravityOpenTasks,
  resetAntigravityOpenTaskCacheForTests,
  scanAntigravityOpenTasks,
  verifiedAntigravityOpenTasks,
} from "./antigravityBackgroundTasks.js";
import { resolveTurnEndStatus, toOpenTaskReports } from "./daemon.js";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  resetAntigravityOpenTaskCacheForTests();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function row(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function makeAgyFixtureDir(sessionId: string): { dataDir: string; dbFile: string; transcriptPath: string } {
  const root = tempDir("agy-bg-");
  const dataDir = path.join(root, ".gemini", "antigravity-cli");
  const logsDir = path.join(dataDir, "brain", sessionId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  return {
    dataDir,
    dbFile: path.join(dataDir, "conversation_summaries.db"),
    transcriptPath: path.join(logsDir, "transcript_full.jsonl"),
  };
}

function createSummariesDb(
  dbFile: string,
  entries: Array<{
    id: string;
    status: string;
    notFullyIdle?: number;
    killed?: number;
    parentId?: string;
    spawnerId?: string;
    agentName?: string;
    title?: string;
  }>,
  opts?: { walWithoutShm?: boolean },
): void {
  const db = new Database(dbFile);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      spawner_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      killed NUMERIC NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL DEFAULT '2026-12-24 16:00:00+00:00',
      last_user_input_time DATETIME NOT NULL DEFAULT '2026-12-24 16:00:00+00:00'
    );
  `);
  if (opts?.walWithoutShm) db.exec("PRAGMA journal_mode = WAL;");
  const stmt = db.query(`
    INSERT INTO conversation_summaries
      (conversation_id, title, status, not_fully_idle, killed, parent_conversation_id, spawner_conversation_id, agent_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const e of entries) {
    stmt.run(
      e.id,
      e.title ?? "",
      e.status,
      e.notFullyIdle ?? 0,
      e.killed ?? 0,
      e.parentId ?? "",
      e.spawnerId ?? "",
      e.agentName ?? "",
    );
  }
  db.close();
  if (opts?.walWithoutShm) {
    fs.rmSync(`${dbFile}-shm`, { force: true });
  }
}

describe("scanAntigravityOpenTasks", () => {
  test("tracks invoke_subagent launch with Role description and closes on subagent message", () => {
    const childId = "d3f378e3-60cb-4e6d-86a0-02319279df89";
    const launched = [
      row({
        step_index: 236,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T16:25:03Z",
        tool_calls: [
          { name: "read_file", args: { Path: "/repo/a.ts" } },
          { name: "invoke_subagent", args: { Role: "Gen 2 Visual and UX Critic", TypeName: "research", Prompt: "Review Gen 1" } },
        ],
      }),
      row({ step_index: 237, type: "GENERIC", status: "DONE", created_at: "2026-12-24T16:25:19Z", content: "Showing lines 1-10" }),
      row({
        step_index: 238,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-24T16:25:25Z",
        content: `Created At: 2026-12-24T11:25:25-05:00\nCompleted At: 2026-12-24T11:25:26-05:00\nCreated the following subagent:\n{\n  "conversationId":  "${childId}",\n  "logAbsoluteUri":  "file:///tmp/t.jsonl"\n}\nThe subagent will send you a message when it has completed its task.`,
      }),
      row({
        step_index: 245,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T16:25:46Z",
        content: "Waiting on the Gen 2 visual & UX critic subagent's review before implementing Generation 2.",
      }),
    ].join("\n");

    const open = scanAntigravityOpenTasks(launched);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      id: childId,
      kind: "agent",
      description: "Gen 2 Visual and UX Critic",
      tool_use_id: "agy-t236-1",
    });

    // Verify the shared sessionActivity contract places this open_tasks report in Working!
    const now = Date.parse("2026-12-24T16:27:00Z");
    const act = sessionActivity({
      row: {
        updated_at: now - 60_000,
        last_heartbeat: now - 5_000,
        open_tasks: toOpenTaskReports(open),
        open_tasks_at: now - 60_000,
      },
      triggers: [],
      now,
    });
    expect(act).toMatchObject({ state: "working", kind: "subagents", count: 1, words: "1 subagent · reviewing" });

    // Once the subagent replies via SYSTEM_MESSAGE, the open task closes.
    const completed = `${launched}\n${row({
      step_index: 246,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-24T16:28:58Z",
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T16:28:57Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=# Generation 1 Critique\n</SYSTEM_MESSAGE>`,
    })}`;
    expect(scanAntigravityOpenTasks(completed)).toEqual([]);
  });

  test("re-opens a known subagent on send_message and closes on manage_subagents kill/kill_all", () => {
    const childA = "11111111-1111-1111-1111-111111111111";
    const childB = "22222222-2222-2222-2222-222222222222";
    const lines = [
      row({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T16:00:00Z",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: "UI Auditor", TypeName: "research" } },
          { name: "invoke_subagent", args: { Role: "Code Reviewer", TypeName: "research" } },
        ],
      }),
      row({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-24T16:00:01Z", content: `Created the following subagent:\n{"conversationId":"${childA}"}` }),
      row({ step_index: 3, type: "GENERIC", status: "DONE", created_at: "2026-12-24T16:00:02Z", content: `Created the following subagent:\n{"conversationId":"${childB}"}` }),
      row({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-24T16:01:00Z", content: `[Message] timestamp=2026-12-24T16:01:00Z sender=${childA} priority=MESSAGE_PRIORITY_HIGH content=Done` }),
      // Re-wake childA via send_message
      row({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T16:01:05Z", tool_calls: [{ name: "send_message", args: { Recipient: childA, Message: "Check mobile too" } }] }),
      row({ step_index: 6, type: "GENERIC", status: "DONE", created_at: "2026-12-24T16:01:06Z", content: "Message sent" }),
    ];
    expect(scanAntigravityOpenTasks(lines.join("\n")).map((t) => t.id).sort()).toEqual([childA, childB]);

    // Kill only childA
    lines.push(
      row({ step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T16:02:00Z", tool_calls: [{ name: "manage_subagents", args: { Action: "kill", ConversationIds: [childA] } }] }),
      row({ step_index: 8, type: "GENERIC", status: "DONE", created_at: "2026-12-24T16:02:01Z", content: "Killed" }),
    );
    expect(scanAntigravityOpenTasks(lines.join("\n")).map((t) => t.id)).toEqual([childB]);

    // kill_all clears remaining subagents
    lines.push(
      row({ step_index: 9, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T16:03:00Z", tool_calls: [{ name: "manage_subagents", args: { Action: "kill_all" } }] }),
      row({ step_index: 10, type: "GENERIC", status: "DONE", created_at: "2026-12-24T16:03:01Z", content: "Killed all" }),
    );
    expect(scanAntigravityOpenTasks(lines.join("\n"))).toEqual([]);
  });

  test("tracks background run_command and run_workflow tasks, ignores IsDaemon, keeps interim notifications open", () => {
    const taskId = "30820f22-4dd3-4c0b-a665-9a5ae24dc21f/task-337";
    const daemonId = "30820f22-4dd3-4c0b-a665-9a5ae24dc21f/task-338";
    const wfId = "30820f22-4dd3-4c0b-a665-9a5ae24dc21f/task-339";
    const lines = [
      row({
        step_index: 335,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T16:28:35Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "cast flow run", toolSummary: "Ship via change flow" } },
          { name: "run_command", args: { CommandLine: "bun run dev", toolSummary: "Dev server", IsDaemon: true } },
          { name: "run_workflow", args: { Description: "Fan out audit", Script: "pass" } },
        ],
      }),
      row({
        step_index: 337,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-24T16:28:46Z",
        content: `Created At: 2026-12-24T11:28:46-05:00\nTool is running as a background task with task id: ${taskId}\nTask Description: cast flow run\nTask logs are available at: file:///tmp/task-337.log`,
      }),
      row({
        step_index: 338,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-24T16:28:47Z",
        content: `Created At: 2026-12-24T11:28:47-05:00\nTool is running as a background task with task id: ${daemonId}\nTask Description: bun run dev`,
      }),
      row({
        step_index: 339,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-24T16:28:48Z",
        content: `Created At: 2026-12-24T11:28:48-05:00\nTool is running as a background task with task id: ${wfId}\nTask Description: Fan out audit`,
      }),
    ];

    const open = scanAntigravityOpenTasks(lines.join("\n"));
    expect(open.map((t) => ({ id: t.id, kind: t.kind, description: t.description, command: t.command }))).toEqual([
      { id: taskId, kind: "background", description: "Ship via change flow", command: "cast flow run" },
      { id: wfId, kind: "workflow", description: "Fan out audit", command: undefined },
    ]);

    // Interim NotificationTimeoutSeconds alert ("still running") must NOT close the task.
    lines.push(
      row({
        step_index: 340,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-24T16:29:00Z",
        content: `[Message] timestamp=2026-12-24T16:29:00Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" is still running after 60s`,
      }),
    );
    expect(scanAntigravityOpenTasks(lines.join("\n")).map((t) => t.id)).toEqual([taskId, wfId]);

    // Terminal finish notice closes taskId; manage_task kill closes wfId.
    lines.push(
      row({
        step_index: 341,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-24T16:30:00Z",
        content: `[Message] timestamp=2026-12-24T16:30:00Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:\nOK`,
      }),
      row({
        step_index: 342,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T16:30:05Z",
        tool_calls: [{ name: "manage_task", args: { Action: "kill", TaskId: wfId } }],
      }),
      row({ step_index: 343, type: "GENERIC", status: "DONE", created_at: "2026-12-24T16:30:06Z", content: "Task killed" }),
    );
    expect(scanAntigravityOpenTasks(lines.join("\n"))).toEqual([]);
  });

  test("global stop notice clears all open subagents and background tasks", () => {
    const childId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const taskId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/task-2";
    const content = [
      row({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "invoke_subagent", args: { Role: "Researcher" } }, { name: "run_command", args: { CommandLine: "sleep 60" } }] }),
      row({ step_index: 2, type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${childId}"}` }),
      row({ step_index: 3, type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${taskId}\nTask Description: sleep 60` }),
      row({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] timestamp=2026-12-24T16:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped` }),
    ].join("\n");
    expect(scanAntigravityOpenTasks(content)).toEqual([]);
  });
});

describe("antigravityPaneBackgroundWork", () => {
  test("reads live subagent and background task counts from the agy footer only", () => {
    const subagentPane = [
      "  Generation 2 is visually verified. Waiting on the Gen 3 edge-case & polish critic subagent.",
      "",
      " How's the CLI experience so far? Help us improve:",
      " [1] Good  [2] Fine  [3] Bad  [0] Skip",
      "",
      "? for shortcuts                                         auto · Gemini Neon · high · 1 subagent · /agents",
    ].join("\n");
    expect(antigravityPaneBackgroundWork(subagentPane)).toEqual({ subagents: 1, tasks: 0 });

    const taskPane = [
      "  Started cast flow run. Waiting for the flow to report back.",
      "────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────",
      "  ● [11:28:46] cast flow run running",
      "────────────────────────────────────────────────────────────────────",
      "? for shortcuts                                         auto · Gemini Neon · high · 1 task(s) · /tasks",
    ].join("\n");
    expect(antigravityPaneBackgroundWork(taskPane)).toEqual({ subagents: 0, tasks: 1 });

    const bothPane = [
      "────────────────────────────────────────────────────────────────────",
      "? for shortcuts                   auto · Gemini Neon · high · 2 subagents · /agents · 3 task(s) · /tasks",
    ].join("\n");
    expect(antigravityPaneBackgroundWork(bothPane)).toEqual({ subagents: 2, tasks: 3 });

    // Prose quoting the footer above the box separator must not match.
    const proseOnlyPane = [
      "  The footer used to say · 1 subagent · /agents and · 2 task(s) · /tasks.",
      "────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────",
      "? for shortcuts                                                      auto · Gemini Neon · high",
    ].join("\n");
    expect(antigravityPaneBackgroundWork(proseOnlyPane)).toEqual({ subagents: 0, tasks: 0 });
  });
});

describe("SQLite conversation_summaries.db verification + end-to-end resolveTurnEndStatus", () => {
  test("parent with running child subagent settles waiting, and drains to idle once DB reports fully idle", async () => {
    const parentId = randomUUID();
    const childId = randomUUID();
    const { dbFile, transcriptPath } = makeAgyFixtureDir(parentId);

    fs.writeFileSync(
      transcriptPath,
      [
        row({
          step_index: 10,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-24T16:25:03Z",
          tool_calls: [{ name: "invoke_subagent", args: { Role: "Gen 3 Polish Critic", TypeName: "research" } }],
        }),
        row({
          step_index: 11,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-24T16:25:05Z",
          content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}`,
        }),
        row({
          step_index: 12,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-24T16:25:10Z",
          content: "Waiting on the Gen 3 Polish Critic subagent.",
        }),
      ].join("\n") + "\n",
    );

    createSummariesDb(dbFile, [
      { id: parentId, status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1 },
      { id: childId, status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1, parentId, spawnerId: parentId, agentName: "research" },
    ]);

    await primeAntigravityOpenTaskScan(transcriptPath, parentId, { fresh: true });
    const tasks = verifiedAntigravityOpenTasks(transcriptPath, parentId);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: childId, kind: "agent", description: "Gen 3 Polish Critic" });
    expect(resolveTurnEndStatus(parentId, { path: transcriptPath, agentType: "antigravity" })).toBe("waiting");

    // Simulate child finishing in DB even if no SYSTEM_MESSAGE landed in transcript yet.
    const db = new Database(dbFile);
    db.run("UPDATE conversation_summaries SET not_fully_idle = 0 WHERE conversation_id = ?", [parentId]);
    db.run("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?", [childId]);
    db.close();

    await primeAntigravityOpenTaskScan(transcriptPath, parentId, { fresh: true });
    expect(verifiedAntigravityOpenTasks(transcriptPath, parentId)).toEqual([]);
    expect(resolveTurnEndStatus(parentId, { path: transcriptPath, agentType: "antigravity" })).toBe("idle");
  });

  test("WAL database without -shm falls back to async temp copy cleanly", async () => {
    const parentId = randomUUID();
    const { dbFile } = makeAgyFixtureDir(parentId);
    createSummariesDb(dbFile, [{ id: parentId, status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1 }], { walWithoutShm: true });

    const state = await readAntigravityDbStateAsync(dbFile, parentId);
    expect(state?.parentFound).toBe(true);
    expect(state?.notFullyIdle).toBe(true);
  });

  test("reconcileAntigravityOpenTasks honors DB active children, parent not_fully_idle fallback, and pane backstop", () => {
    const childId = randomUUID();
    const known = new Map([[childId, { id: childId, kind: "agent" as const, description: "Design Critic" }]]);

    // Child sent an interim message (transcript closed it) but DB still shows child RUNNING -> stays open with Role description.
    const stillActive = reconcileAntigravityOpenTasks(
      [],
      known,
      {
        at: Date.now(),
        parentFound: true,
        parentStatus: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: true,
        killed: false,
        children: new Map([[childId, { id: childId, active: true, killed: false, agentName: "research" }]]),
      },
    );
    expect(stillActive).toEqual([{ id: childId, kind: "agent", description: "Design Critic" }]);

    // While agy's Stop hook runs, conversation_summaries.db still shows parent
    // RUNNING / not_fully_idle=1 for ~100ms. An empty scan must NEVER invent
    // "agy-bg" while the parent itself is still RUNNING.
    const runningStopHook = reconcileAntigravityOpenTasks(
      [],
      new Map(),
      {
        at: Date.now(),
        parentFound: true,
        parentStatus: "CASCADE_RUN_STATUS_RUNNING",
        notFullyIdle: true,
        killed: false,
        children: new Map(),
      },
    );
    expect(runningStopHook).toEqual([]);

    // Parent IDLE + not_fully_idle=1 with no identified task -> fallback background task.
    const fallback = reconcileAntigravityOpenTasks(
      [],
      new Map(),
      {
        at: Date.now(),
        parentFound: true,
        parentStatus: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: true,
        killed: false,
        children: new Map(),
      },
    );
    expect(fallback).toEqual([{ id: "agy-bg", kind: "background", description: "background work" }]);

    // Live pane footer shows 1 subagent even when DB hasn't flushed yet -> backstop reports agent task.
    const fromPane = reconcileAntigravityOpenTasks([], new Map(), undefined, { subagents: 1, tasks: 0 });
    expect(fromPane).toEqual([{ id: "agy-pane-subagent", kind: "agent", description: "subagent" }]);

    // Killed parent never reports open background work even if not_fully_idle=1.
    const killedParent = reconcileAntigravityOpenTasks(
      [{ id: "t1", kind: "background", description: "running" }],
      new Map(),
      {
        at: Date.now(),
        parentFound: true,
        parentStatus: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: true,
        killed: true,
        children: new Map(),
      },
    );
    expect(killedParent).toEqual([]);

    // Missing not_fully_idle column (undefined) must NOT drain open transcript tasks.
    const unknownIdleCol = reconcileAntigravityOpenTasks(
      [{ id: "t1", kind: "background", description: "bun test" }],
      new Map(),
      {
        at: Date.now(),
        parentFound: true,
        parentStatus: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: undefined,
        killed: false,
        children: new Map(),
      },
    );
    expect(unknownIdleCol).toEqual([{ id: "t1", kind: "background", description: "bun test" }]);

    // Skipped IsDaemon tasks suppress both DB not_fully_idle and pane task fallbacks.
    const daemonOnly = reconcileAntigravityOpenTasks(
      [],
      new Map(),
      {
        at: Date.now(),
        parentFound: true,
        parentStatus: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: true,
        killed: false,
        children: new Map(),
      },
      { subagents: 0, tasks: 1 },
      1,
    );
    expect(daemonOnly).toEqual([]);
  });

  test("IsDaemon command alone stays idle even with not_fully_idle=1 and pane 1 task(s), and schema without not_fully_idle preserves open transcript tasks", async () => {
    const parentId = randomUUID();
    const daemonTaskId = `${parentId}/task-1`;
    const { dbFile, transcriptPath } = makeAgyFixtureDir(parentId);

    fs.writeFileSync(
      transcriptPath,
      [
        row({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun run dev", IsDaemon: true } }] }),
        row({ step_index: 2, type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${daemonTaskId}\nTask Description: bun run dev` }),
      ].join("\n") + "\n",
    );
    createSummariesDb(dbFile, [{ id: parentId, status: "CASCADE_RUN_STATUS_IDLE", notFullyIdle: 1 }]);

    const paneWithOneTask = [
      "────────────────────────────────────────────────────────────────────",
      "? for shortcuts                                         auto · Gemini Neon · high · 1 task(s) · /tasks",
    ].join("\n");

    await primeAntigravityOpenTaskScan(transcriptPath, parentId, { fresh: true });
    expect(verifiedAntigravityOpenTasks(transcriptPath, parentId, paneWithOneTask)).toEqual([]);
    expect(resolveTurnEndStatus(parentId, { path: transcriptPath, agentType: "antigravity" }, undefined, paneWithOneTask)).toBe("idle");

    // Older DB schema without not_fully_idle column: unknown is not treated as finished.
    const parentId2 = randomUUID();
    const realTaskId = `${parentId2}/task-7`;
    const f2 = makeAgyFixtureDir(parentId2);
    fs.writeFileSync(
      f2.transcriptPath,
      [
        row({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] }),
        row({ step_index: 2, type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${realTaskId}\nTask Description: bun test` }),
      ].join("\n") + "\n",
    );
    const db = new Database(f2.dbFile);
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT '');");
    db.query("INSERT INTO conversation_summaries (conversation_id, status) VALUES (?, ?)").run(parentId2, "CASCADE_RUN_STATUS_IDLE");
    db.close();

    await primeAntigravityOpenTaskScan(f2.transcriptPath, parentId2, { fresh: true });
    expect(verifiedAntigravityOpenTasks(f2.transcriptPath, parentId2).map((t) => t.id)).toEqual([realTaskId]);
  });

  test("Stop hook race (parent RUNNING/1 with no tools), fully_idle/user_canceled hints, canceled tail, and notBefore restart fence", async () => {
    // 1. Live agy 1.6.4 Stop hook race: ordinary turn with no tools while DB row is still RUNNING / not_fully_idle=1.
    const s1 = randomUUID();
    const f1 = makeAgyFixtureDir(s1);
    fs.writeFileSync(
      f1.transcriptPath,
      [
        row({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-24T17:00:00Z", content: "Reply ok." }),
        row({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T17:00:02Z", content: "ok" }),
      ].join("\n") + "\n",
    );
    createSummariesDb(f1.dbFile, [{ id: s1, status: "CASCADE_RUN_STATUS_RUNNING", notFullyIdle: 1 }]);
    await primeAntigravityOpenTaskScan(f1.transcriptPath, s1, { fresh: true });
    expect(verifiedAntigravityOpenTasks(f1.transcriptPath, s1)).toEqual([]);
    expect(resolveTurnEndStatus(s1, { path: f1.transcriptPath, agentType: "antigravity" })).toBe("idle");

    // 2. Restart fence (`notBefore`) drops tasks armed before the current agy process started,
    //    while keeping tasks armed after it (and active DB children still survive).
    const s2 = randomUUID();
    const oldTask = `${s2}/task-1`;
    const newTask = `${s2}/task-2`;
    const f2 = makeAgyFixtureDir(s2);
    fs.writeFileSync(
      f2.transcriptPath,
      [
        row({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T10:00:00Z", tool_calls: [{ name: "run_command", args: { CommandLine: "old-cmd" } }] }),
        row({ step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-24T10:00:01Z", content: `Tool is running as a background task with task id: ${oldTask}\nTask Description: old-cmd` }),
        row({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T17:05:00Z", tool_calls: [{ name: "run_command", args: { CommandLine: "new-cmd" } }] }),
        row({ step_index: 4, type: "GENERIC", status: "RUNNING", created_at: "2026-12-24T17:05:01Z", content: `Tool is running as a background task with task id: ${newTask}\nTask Description: new-cmd` }),
      ].join("\n") + "\n",
    );
    const restartedAt = Date.parse("2026-12-24T17:00:00Z");
    expect(openAntigravityBackgroundTasks(f2.transcriptPath, s2, restartedAt).map((t) => t.id)).toEqual([newTask]);

    // 3. Stop hook hints (fully_idle / user_canceled) and CANCELED transcript tail settle idle even with an open task.
    expect(resolveTurnEndStatus(s2, { path: f2.transcriptPath, agentType: "antigravity" }, undefined, undefined, "fully_idle")).toBe("idle");
    expect(resolveTurnEndStatus(s2, { path: f2.transcriptPath, agentType: "antigravity" }, undefined, undefined, "user_canceled")).toBe("idle");

    const canceledLine = row({ step_index: 5, type: "PLANNER_RESPONSE", status: "CANCELED", created_at: "2026-12-24T17:05:10Z", content: "" });
    expect(antigravityTranscriptTailCanceled(canceledLine)).toBe(true);
    expect(antigravityTranscriptTailCanceled(row({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "ok" }))).toBe(false);
    fs.appendFileSync(f2.transcriptPath, `${canceledLine}\n`);
    expect(resolveTurnEndStatus(s2, { path: f2.transcriptPath, agentType: "antigravity" })).toBe("idle");
  });

  test("incremental scan matches whole-file scan across appends and partial trailing line", async () => {
    const parentId = randomUUID();
    const taskId = `${parentId}/task-5`;
    const { transcriptPath } = makeAgyFixtureDir(parentId);

    const p1 = row({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }] });
    const p2 = row({ step_index: 2, type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${taskId}\nTask Description: bun test` });
    const p3 = row({ step_index: 3, type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] timestamp=2026-12-24T16:00:00Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result: ok` });

    // Write p1 + half of p2 (torn trailing line)
    fs.writeFileSync(transcriptPath, `${p1}\n${p2.slice(0, 40)}`);
    await primeAntigravityOpenTaskScan(transcriptPath, parentId);
    expect(openAntigravityBackgroundTasks(transcriptPath, parentId)).toEqual([]);

    // Finish p2
    fs.appendFileSync(transcriptPath, `${p2.slice(40)}\n`);
    expect(openAntigravityBackgroundTasks(transcriptPath, parentId).map((t) => t.id)).toEqual([taskId]);

    // Append completion p3
    fs.appendFileSync(transcriptPath, `${p3}\n`);
    expect(openAntigravityBackgroundTasks(transcriptPath, parentId)).toEqual([]);
  });
});
