import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Command } from "commander";
import { makeFakeDb } from "../../convex/convex/testDb";
import { hashToken } from "../../convex/convex/apiTokens";
import { failTaskRun } from "../../convex/convex/agentTasks";
import { createConversation } from "../../convex/convex/conversations";
import { registerManagedSession } from "../../convex/convex/managedSessions";
import { performSessionSend, retryMessage } from "../../convex/convex/pendingMessages";
import * as spawnModule from "./delivery/spawnAgentTmux.js";
import { SwapHeldError } from "./herdTake.js";
import { sessionIdFromEnv } from "./sessionIdentity.js";
import { registerSessionSendCommand } from "./sessionSendCommand.js";
import { TaskScheduler } from "./taskScheduler.js";
import { awaitsRunTranscript, forgetTriggerRun, liveRunTasks } from "./triggerPane.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";
import { triggerRunRegistrar } from "./triggerRunRegister.js";
import { dir, installSchedulerHarness, spawnTask } from "./test-helpers/taskSchedulerHarness.js";

installSchedulerHarness();

const USER = "users_owner";
const TOKEN = "tok-owner";
const LEAD = "lead_conversation";

/** The real scheduler and the real server handlers. The pane is the one fake: opening it runs the agent's first act,
 *  `cast send` to its parent, before any transcript has synced. */
async function firing(opts: { config?: Record<string, unknown>; create?: (n: number) => void; task?: Record<string, unknown>; rows?: any[]; paneFails?: boolean; whileOpening?: (runRow: any) => void; waitMs?: number; unanswered?: number } = {}) {
  liveRunTasks.clear(); // the fake db hands out the same ids to every test
  const task: any = { ...spawnTask("agent_tasks_sweep", dir), _creationTime: 1, user_id: USER, short_id: "tr-14185", schedule_type: "event", status: "running", mode: "apply", created_by_conversation_id: LEAD, ...opts.task };
  const db = makeFakeDb({
    users: [{ _id: USER }],
    api_tokens: [{ _id: "at", user_id: USER, token_hash: await hashToken(TOKEN), last_used_at: Date.now() }],
    conversations: [{ _id: LEAD, short_id: "jx72wdc", session_id: "lead-session", user_id: USER, is_private: true, status: "active", owner_device_id: "device", updated_at: Date.now(), started_at: 1, message_count: 1 }, ...(opts.rows ?? [])],
    agent_tasks: [task], managed_sessions: [], pending_messages: [], messages: [], session_owners: [], team_memberships: [],
    directory_team_mappings: [], rate_limits: [], devices: [], deleted_sessions: [],
  });
  const ctx = { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } };
  let creates = 0;
  let registrations = 0;
  const syncService = {
    claimTask: async () => task,
    // Like the real one: no answer comes back as undefined, never as a throw.
    registerManagedSession: async (session_id: string, pid: number, tmux_session?: string) => {
      if (opts.unanswered && ++registrations <= opts.unanswered) return undefined;
      await (registerManagedSession as any)._handler(ctx, { session_id, pid, tmux_session, api_token: TOKEN });
      return {};
    },
    failTaskRun: (task_id: string, daemon_id: string, error: string, run_session_uuid?: string) =>
      (failTaskRun as any)._handler(ctx, { api_token: TOKEN, task_id, daemon_id, error, run_session_uuid }),
    renewTaskLease: async () => true,
    linkRunConversation: async () => ({ linked: false, retry: false }),
    createConversation: async (p: any) => {
      opts.create?.(++creates);
      return (createConversation as any)._handler(ctx, {
        user_id: p.userId, agent_type: p.agentType, session_id: p.sessionId, project_path: p.projectPath, title: p.title,
        started_at: p.startedAt, cli_flags: p.cliFlags, runs_in_parent: p.runsInParent, agent_task_id: p.agentTaskId, api_token: TOKEN,
      });
    },
  };
  const log: string[] = [];
  const config = { user_id: USER, ...opts.config } as any;
  const scheduler: any = new TaskScheduler({
    syncService: syncService as any, config, log: (m) => void log.push(m), runsFile: path.join(dir, "trigger-runs.json"),
    registerRun: triggerRunRegistrar({ syncService: syncService as any, config: () => config, gitInfo: async () => undefined, log: (m) => void log.push(m) }),
  });
  scheduler.retryDelaysMs = [1];
  scheduler.registerWaitMs = opts.waitMs ?? 30_000; // a loaded machine must not outlast it
  task.lease_holder = scheduler.daemonId;

  let sendError: unknown;
  let spawned = 0;
  const pane = spyOn(spawnModule, "spawnAgentTmux").mockImplementation(async (req: any) => {
    spawned++;
    const script = fs.readFileSync(req.command.replace(/^bash /, ""), "utf8");
    const uuid = /CODECAST_RUN_SESSION_UUID='([^']+)'/.exec(script)?.[1];
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => sessionIdFromEnv({ CLAUDE_CODE_SESSION_ID: uuid }),
      post: (_path, args) => performSessionSend(ctx as any, USER as any, args as any),
      print: () => {},
    });
    await program.parseAsync(["send", "jx72wdc", "one bug report"], { from: "user" }).catch((err) => { sendError = err; });
    opts.whileOpening?.(db._tables.conversations.find((c: any) => c._id !== LEAD));
    return opts.paneFails ? { ok: false, reason: "no pane" } : { ok: true } as any;
  });
  try {
    await scheduler.executeTask(task);
    await scheduler.resumedRunRegistered;
  } finally {
    pane.mockRestore();
    for (const ext of ["txt", "sh"]) fs.rmSync(`/tmp/codecast-task-_sweep.${ext}`, { force: true });
    scheduler.stop();
  }
  return { rows: () => db._tables.conversations.filter((c: any) => c._id !== LEAD), managed: db._tables.managed_sessions, sent: db._tables.pending_messages, sendError, spawned, task: () => db._tables.agent_tasks[0], creates: () => creates, log };
}

// tr-14185, 2026-12-21: the run's row existed only once the daemon synced its transcript, over four minutes in on a
// Mac at a load of hundreds, and every `cast send` before that was refused with "Sender session not found".
describe("a spawned trigger run messaging its parent", () => {
  it("reaches the parent from its first command, before its transcript has synced", async () => {
    const f = await firing();
    expect(f.sendError).toBeUndefined();
    expect(f.sent).toHaveLength(1);
    const [run] = f.rows();
    expect(f.sent[0]).toMatchObject({ conversation_id: LEAD, from_conversation_id: run._id });
    // Born as the transcript sync would have made it: this trigger's run, nested under the session that armed it.
    expect(run).toMatchObject({ agent_task_id: "agent_tasks_sweep", parent_conversation_id: LEAD, is_subagent: true, project_path: dir, cli_flags: "--dangerously-skip-permissions --print" });
  });

  it("asks again when the backend does not answer the first registration", async () => {
    const f = await firing({ create: (n) => { if (n === 1) throw new Error("timed out"); } });
    expect(f.sendError).toBeUndefined();
    expect(f.creates()).toBe(2);
  });

  it("still starts the run when registration cannot be answered", async () => {
    const f = await firing({ waitMs: 200, create: () => { throw new Error("timed out"); } });
    expect(f.spawned).toBe(1);
    expect(f.rows()).toEqual([]);
  });

  it("registers nothing for a folder the person keeps out of codecast", async () => {
    const f = await firing({ config: { excluded_paths: dir } });
    expect(f.spawned).toBe(1);
    expect(f.creates()).toBe(0);
  });

  it("leaves a parked run's own session as it is", async () => {
    const f = await firing({ task: { parked_run_session_uuid: "parked-uuid" } });
    expect(f.spawned).toBe(1);
    expect(f.creates()).toBe(0);
  });
});

// tr-2776, 2026-12-26: a run parked for five days was resumed after the server had retired its session's live row.
// Its heartbeats were refused for good, so it read idle while it worked (ct-118388).
describe("a run that resumes a parked session whose live row is gone", () => {
  const parked = () => ({ _id: "parked_conversation", session_id: "parked-uuid", user_id: USER, status: "active", started_at: 1, updated_at: 1, message_count: 3 });

  it("is registered again, in its own pane and on its own conversation", async () => {
    const f = await firing({ rows: [parked()], task: { parked_run_session_uuid: "parked-uuid" } });
    expect(f.managed).toHaveLength(1);
    expect(f.managed[0]).toMatchObject({ session_id: "parked-uuid", conversation_id: "parked_conversation", tmux_session: "ct-claude-_sweep" });
  });

  it("asks again when the backend does not answer", async () => {
    const f = await firing({ unanswered: 1, rows: [parked()], task: { parked_run_session_uuid: "parked-uuid" } });
    expect(f.managed).toHaveLength(1);
  });

  it("is not registered when its pane never opened", async () => {
    const f = await firing({ paneFails: true, rows: [parked()], task: { parked_run_session_uuid: "parked-uuid" } });
    expect(f.managed).toEqual([]);
  });
});

// The row exists before the transcript syncs, so the parent can answer a run the daemon has no session for yet.
// Delivery would find nothing to resume and start a blank agent beside the run, giving it the message.
describe("a reply to a run whose transcript has not synced", () => {
  const none = () => false;
  const onDisk = () => true;

  it("waits while the run is live, its pane still opening included, and until its transcript syncs", async () => {
    let opening: boolean | undefined;
    const f = await firing({ whileOpening: (row) => { opening = awaitsRunTranscript(row._id, none); } });
    const [run] = f.rows();
    expect(opening).toBe(true);
    // The scheduler has stopped: the run is no longer live here.
    expect(awaitsRunTranscript(run._id, onDisk)).toBe(true);
    expect(awaitsRunTranscript(run._id, none)).toBe(false);
    expect(awaitsRunTranscript(LEAD, onDisk)).toBe(false);
    // A restarted daemon reads the same answer from disk.
    forgetTriggerRun(run.session_id);
    expect(awaitsRunTranscript(run._id, onDisk)).toBe(false);
    new TaskScheduler({ syncService: {} as any, config: {}, log: () => {}, runsFile: path.join(dir, "trigger-runs.json") });
    expect(awaitsRunTranscript(run._id, onDisk)).toBe(true);
    forgetTriggerRun(run.session_id);
  });

  it("does not wait for a run whose pane never opened", async () => {
    const f = await firing({ paneFails: true });
    expect(awaitsRunTranscript(f.rows()[0]._id, none)).toBe(false);
  });

  const daemon = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
  const deliver = functionBlock(daemon, "deliverMessageIntoSession").text;

  it("delivery asks before anything that could start an agent", () => {
    const hold = deliver.indexOf("awaitsRunTranscript(conversationId");
    expect(hold).toBeGreaterThan(-1);
    for (const start of ["startFreshSessionForDelivery(", "materializeSession("]) expect(hold).toBeLessThan(deliver.indexOf(start));
  });

  // However long the transcript takes, the reply spends no retry and its sender reads why it waits.
  it("holds the reply with a reason and spends no retry", async () => {
    const line = deliver.split("\n").find((l) => l.includes("awaitsRunTranscript(conversationId"))!;
    const ask = new Function("sessionId", "conversationId", "awaitsRunTranscript", "findSessionFile", "SwapHeldError", line);
    let held: any;
    try { ask(undefined, "run", () => true, none, SwapHeldError); } catch (err) { held = err; }
    expect(held).toBeInstanceOf(SwapHeldError);
    expect(held.recheckMs).toBe(5_000);
    expect(() => ask("synced-uuid", "run", () => true, none, SwapHeldError)).not.toThrow();

    // The delivery loop hands a hold's reason and pace to the retry timer, which re-pends the row with them.
    const branch = daemon.slice(daemon.indexOf("err instanceof CloudAgentHoldError || err instanceof SwapHeldError"));
    expect(branch.slice(0, branch.indexOf("} else if"))).toContain("msg.content, err.holdReason, err.recheckMs");

    const db = makeFakeDb({
      conversations: [{ _id: "run", user_id: USER, owner_device_id: "device", status: "active", updated_at: 1 }],
      pending_messages: [{ _id: "reply", conversation_id: "run", from_user_id: USER, owner_user_id: USER, content: "hi", status: "injected", retry_count: 0, created_at: 1 }],
    });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: `${USER}|session` }) }, scheduler: { runAfter: async () => null } };
    for (let i = 0; i < 5; i++) {
      await (retryMessage as any)._handler(ctx, { message_id: "reply", device_id: "device", hold_reason: held.holdReason });
      expect(db._tables.pending_messages[0]).toMatchObject({ status: "pending", retry_count: 0, delivery_disposition_reason: held.holdReason });
      db._tables.pending_messages[0].status = "injected";
    }
  });
});

describe("a run whose pane fails to open", () => {
  it("counts a retry when it was resuming a run parked at a usage limit", async () => {
    const parked = { _id: "parked_conversation", session_id: "parked-uuid", user_id: USER, status: "active", pending_api_error_kind: "limit", started_at: 1, updated_at: 1, message_count: 3 };
    const f = await firing({ paneFails: true, rows: [parked], task: { parked_run_session_uuid: "parked-uuid", retry_count: 0, max_retries: 3 } });
    expect(f.task()).toMatchObject({ status: "scheduled", retry_count: 1, last_run_summary: "Failed: Failed to spawn tmux session: no pane" });
  });
});
