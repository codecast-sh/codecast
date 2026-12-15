import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { triggerLifecycleInstructions } from "@codecast/shared/contracts";
import { claimTask, completeTaskRun, dispatchCloudTriggers, getDueTasks, matchTaskTriggers } from "./agentTasks";
import { hashToken } from "./apiTokens";
import crons from "./crons";
import { makeFakeDb } from "./testDb";

const NOW = 1_800_000_000_000;
const USER = "users_cloud";
const CONV = "conversations_cloud";
const DEVICE = "cloud-box";
const TOKEN = "cloud-trigger-test-token";
const HOST = { ownerUserId: USER, deviceId: DEVICE, instanceId: "i-0123456789abcdef0", region: "us-east-1" };
let previousHosts: string | undefined;
let time: ReturnType<typeof spyOn>;
let log: ReturnType<typeof spyOn>;

beforeEach(() => {
  previousHosts = process.env.CAST_CLOUD_WAKE_HOSTS;
  process.env.CAST_CLOUD_WAKE_HOSTS = JSON.stringify([HOST]);
  time = spyOn(Date, "now").mockReturnValue(NOW);
  log = spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  if (previousHosts === undefined) delete process.env.CAST_CLOUD_WAKE_HOSTS;
  else process.env.CAST_CLOUD_WAKE_HOSTS = previousHosts;
  time.mockRestore();
  log.mockRestore();
});

function task(overrides: Record<string, any> = {}) {
  return {
    _id: "agent_tasks_cloud",
    _creationTime: 1,
    user_id: USER,
    originating_conversation_id: CONV,
    title: 'Check "release"',
    prompt: "Check the release and report its status.",
    schedule_type: "once",
    status: "scheduled",
    run_at: NOW - 1,
    run_count: 0,
    retry_count: 2,
    last_run_failed: true,
    last_run_needs_attention: true,
    mode: "apply",
    created_at: 1,
    ...overrides,
  };
}

async function world(overrides: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    teams: [{ _id: "teams_cloud", features: { org: true } }],
    team_memberships: [{ _id: "memberships_cloud", user_id: USER, team_id: "teams_cloud" }],
    agent_tasks: [task()],
    conversations: [{ _id: CONV, user_id: USER, owner_device_id: DEVICE, session_id: "cloud-session", status: "active", armed_trigger_kind: "once" }],
    devices: [{ _id: "devices_cloud", user_id: USER, device_id: DEVICE, is_remote: true, last_seen: NOW - 600_000 }],
    api_tokens: [{ _id: "api_tokens_cloud", user_id: USER, token_hash: await hashToken(TOKEN) }],
    pending_messages: [],
    ...overrides,
  };
  const db = makeFakeDb(tables);
  const query = db.query.bind(db);
  const pages: Array<{ cursor: string | null; numItems: number }> = [];
  const indexes: string[] = [];
  const cursorRanges = new Map<string, string>();
  db.query = (table: string) => {
    const builder = query(table);
    if (table !== "agent_tasks") return builder;
    const withIndex = builder.withIndex.bind(builder);
    // Convex ties a cursor to the exact query that issued it: the same range
    // read with a different bound refuses the cursor with InvalidCursor.
    let range = "";
    builder.withIndex = (name: string, fn: any) => {
      indexes.push(name);
      const bounds: unknown[] = [];
      const recorder: any = new Proxy({}, { get: (_t, op) => (...args: unknown[]) => { bounds.push([op, ...args]); return recorder; } });
      fn(recorder);
      range = JSON.stringify([name, bounds]);
      return withIndex(name, fn);
    };
    const key = (row: any): [number, number] => [row.run_at, row._creationTime];
    const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1];
    builder.paginate = async (opts: { cursor: string | null; numItems: number }) => {
      pages.push(opts);
      if (opts.cursor && cursorRanges.get(opts.cursor) !== range) {
        throw new Error("InvalidCursor: Tried to run a query starting from a cursor, but it looks like this cursor is from a different query.");
      }
      const after = opts.cursor ? JSON.parse(opts.cursor) : null;
      const rows = (await builder.collect())
        .sort((a: any, b: any) => compare(key(a), key(b)))
        .filter((row: any) => !after || compare(key(row), after) > 0);
      const page = rows.slice(0, opts.numItems);
      const continueCursor = page.length ? JSON.stringify(key(page[page.length - 1])) : opts.cursor;
      if (continueCursor) cursorRanges.set(continueCursor, range);
      return { page, isDone: page.length === rows.length, continueCursor };
    };
    return builder;
  };
  const scheduled: Array<{ delay: number; name: string; args: any }> = [];
  const ctx = { db, scheduler: { runAfter: async (delay: number, ref: any, args: any) => {
    scheduled.push({ delay, name: getFunctionName(ref), args });
  } } };
  return { ctx, tables, pages, indexes, scheduled };
}

const dispatch = (ctx: any, args = {}) => (dispatchCloudTriggers as any)._handler(ctx, args);
const due = (ctx: any, limit = 5) => (getDueTasks as any)._handler(ctx, { api_token: TOKEN, limit });
const claim = (ctx: any, taskId = "agent_tasks_cloud") => (claimTask as any)._handler(ctx, {
  api_token: TOKEN, task_id: taskId, daemon_id: "laptop-daemon",
});

describe("dispatchCloudTriggers", () => {
  for (const route of ["inline", "role", "role-fallback"]) {
    test.each([7200, 8100])(`${route} delivers the complete %i-character mandate and lifecycle through its final wrapper`, async (length) => {
      const sentinel = "FINAL MANDATE: remain active until explicitly ended; do not exceed read-only authority.";
      const prompt = "Check the release. ".repeat(Math.ceil(length / 19)).slice(0, length - sentinel.length) + sentinel;
      const { ctx, tables } = await world({
        users: [{ _id: USER, name: "Ashot" }],
        org_roles: [{ _id: "role_cloud", short_id: "or-1", status: route === "role-fallback" ? "retired" : "active",
          anchor_id: "anchors_cloud", scope_type: "personal", scope_user_id: USER, host_user_id: USER,
          name: "Release checker", handle: "release-checker", scope: { project_ids: [], plan_ids: [] },
          reports_to: { kind: "user", user_id: USER } }],
        anchors: [{ _id: "anchors_cloud", conversation_id: CONV, status: "active" }],
        agent_tasks: [task({ short_id: "tr-42", mode: "propose", schedule_type: "recurring", interval_ms: 60_000, prompt })],
      });
      if (route !== "inline") tables.conversations[0].standing_role_id = "role_cloud";
      const lifecycle = triggerLifecycleInstructions(tables.agent_tasks[0]);
      expect(prompt).toHaveLength(length);
      await dispatch(ctx);
      // A routine on a role's standing session is the same plain message every session gets.
      expect(tables.pending_messages).toHaveLength(1);
      const delivered = tables.pending_messages[0].content;
      expect(delivered).toStartWith("<scheduled-task ");
      expect(delivered).toContain(`${prompt}\n\n${lifecycle}`);
      expect(delivered).toContain(sentinel);
      expect(delivered).toContain("if cancellation is outside this run's authority");
      expect(tables.agent_tasks[0]).toMatchObject({ prompt, mode: "propose", status: "scheduled" });
    });
  }

  test("a role routine receives the same lifecycle defaults without changing its mandate or mode", async () => {
    const { ctx, tables } = await world({
      org_roles: [{ _id: "role_cloud", status: "paused", anchor_id: CONV, scope_type: "personal", scope_user_id: USER, host_user_id: USER }],
      agent_tasks: [task({ short_id: "tr-42", mode: "propose", schedule_type: "recurring", interval_ms: 60_000,
        prompt: "Ongoing mandate: keep checking until explicitly ended." })],
    });
    tables.conversations[0].standing_role_id = "role_cloud";
    const original = tables.agent_tasks[0].prompt;
    await dispatch(ctx);
    expect(tables.pending_messages).toHaveLength(1);
    const cause = tables.pending_messages[0].content;
    expect(cause).toContain(original);
    expect(cause).toContain("cast trigger complete tr-42 --summary");
    expect(cause).toContain("save the outcome first, then cancel only this trigger with cast trigger cancel tr-42");
    expect(cause).toContain("A spawned run is its parent session's worker, never an independent inbox thread");
    expect(cause).toContain("--needs-attention claims the human's eyes, so pass it only when they themselves must act");
    expect(cause).toContain("Ongoing mandates remain active until explicitly ended");
    expect(cause).toContain("Preserve safe-mode restrictions");
    expect(tables.agent_tasks[0]).toMatchObject({ prompt: original, mode: "propose", status: "scheduled" });
  });

  test("queues a once trigger on the existing rail and completes it with audit evidence", async () => {
    const { ctx, tables, pages, indexes, scheduled } = await world();
    expect(await dispatch(ctx)).toEqual({ scanned: 1, dispatched: 1, done: true });
    const [pending] = tables.pending_messages;
    expect(pending).toMatchObject({
      conversation_id: CONV, owner_user_id: USER, from_user_id: USER,
      origin: "scheduler", status: "pending", client_id: "cloud-trigger:agent_tasks_cloud:0",
    });
    expect(pending.content).toStartWith('<scheduled-task title="Check &quot;release&quot;" task-id="agent_tasks_cloud">Check the release and report its status.');
    expect(pending.content).toContain("bounded trigger and its terminal condition is verified complete");
    expect(pending.content).toContain("Completing one recurring run alone does not retire its trigger");
    expect(pending.content).toContain("A spawned run is its parent session's worker, never an independent inbox thread");
    expect(pending.content).toContain("--needs-attention claims the human's eyes, so pass it only when they themselves must act");
    expect(pending.content).toContain("Ongoing mandates remain active until explicitly ended");
    expect(pending.content).toContain("pending deadlines are NOT proof of completion");
    expect(pending.content).toContain("subordinate to this trigger's prompt");
    expect(pending.content).toContain("Preserve safe-mode restrictions");
    expect(tables.agent_tasks[0]).toMatchObject({
      status: "completed", run_count: 1, last_run_at: NOW, last_run_conversation_id: CONV,
      last_run_failed: false, last_run_needs_attention: false, retry_count: 0,
    });
    expect(tables.conversations[0]).toMatchObject({ has_pending_messages: true, armed_trigger_kind: "none" });
    expect(tables.devices[0].wake_requested_at).toBe(NOW);
    expect(tables.devices[0].cloud_wake).toMatchObject({ request_at: NOW, status: "pending", attempt: 0 });
    expect(scheduled).toContainEqual({
      delay: 0, name: "cloudWake:wake", args: { ownerUserId: USER, deviceId: DEVICE, requestAt: NOW },
    });
    expect(tables.daemon_commands ?? []).toHaveLength(0);
    expect(pages).toEqual([{ cursor: null, numItems: 50 }]);
    expect(indexes[0]).toBe("by_status_run_at");
    expect(log.mock.calls).toEqual([["cloud_trigger_dispatched", {
      task_id: "agent_tasks_cloud", conversation_id: CONV,
      pending_message_id: pending._id, client_id: pending.client_id, run_count: 1,
    }]]);
  });

  test("recurring injection advances once, clears stale run fields, and stays armed", async () => {
    const { ctx, tables } = await world({ agent_tasks: [task({
      schedule_type: "recurring", interval_ms: 60_000, run_count: 7,
      lease_holder: "old-daemon", lease_expires_at: NOW - 1,
      last_run_summary: "old summary", last_run_session_uuid: "old-session",
    })] });
    await dispatch(ctx);
    // Re-armed one interval after its slot (NOW - 1), not after the dispatch.
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", run_count: 8, run_at: NOW - 1 + 60_000, retry_count: 0 });
    for (const field of ["lease_holder", "lease_expires_at", "last_run_summary", "last_run_session_uuid"]) {
      expect(tables.agent_tasks[0][field]).toBeUndefined();
    }
    expect(tables.conversations[0].armed_trigger_kind).toBe("standing");
    expect(tables.pending_messages[0].client_id).toBe("cloud-trigger:agent_tasks_cloud:7");
    expect((await dispatch(ctx)).dispatched).toBe(0);
    time.mockReturnValue(NOW + 60_000);
    expect((await dispatch(ctx)).dispatched).toBe(1);
    expect(tables.pending_messages.map((row) => row.client_id)).toEqual([
      "cloud-trigger:agent_tasks_cloud:7", "cloud-trigger:agent_tasks_cloud:8",
    ]);
  });

  test("an event arms through the existing matcher and waits for another event after dispatch", async () => {
    const { ctx, tables } = await world({ agent_tasks: [task({
      schedule_type: "event", run_at: undefined, event_filter: { event_type: "pr_merged" },
    })] });
    expect((await dispatch(ctx)).dispatched).toBe(0);
    expect(await (matchTaskTriggers as any)._handler(ctx, { event_type: "pr_merged" })).toBe(1);
    expect((await dispatch(ctx)).dispatched).toBe(1);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", run_count: 1 });
    expect(tables.agent_tasks[0].run_at).toBeUndefined();
    expect(tables.conversations[0].armed_trigger_kind).toBe("standing");
    expect((await dispatch(ctx)).dispatched).toBe(0);
    expect(await due(ctx)).toEqual([]);
    expect(await claim(ctx)).toBeNull();
  });

  test.each(["paused", "completed", "failed", "running"])("does not dispatch a %s trigger", async (status) => {
    const { ctx, tables } = await world({ agent_tasks: [task({ status, canceled_on_kill_at: NOW - 10 })] });
    expect(await dispatch(ctx)).toEqual({ scanned: 0, dispatched: 0, done: true });
    expect(tables.pending_messages).toHaveLength(0);
    expect(tables.agent_tasks[0].run_count).toBe(0);
    expect(await claim(ctx)).toBeNull();
  });

  test.each([undefined, 0, -1, NOW + 1])("ignores a trigger whose run_at is %s", async (run_at) => {
    const { ctx, tables } = await world({ agent_tasks: [task({ run_at })] });
    expect(await dispatch(ctx)).toEqual({ scanned: 0, dispatched: 0, done: true });
    expect(tables.pending_messages).toHaveLength(0);
  });

  test("repeated dispatch does not enqueue or count the same one-shot run twice", async () => {
    const { ctx, tables } = await world();
    await dispatch(ctx);
    expect((await dispatch(ctx)).dispatched).toBe(0);
    expect(tables.pending_messages).toHaveLength(1);
    expect(tables.agent_tasks[0].run_count).toBe(1);
    expect(log.mock.calls).toHaveLength(1);
  });

  test.each(["pending", "delivered"])("reuses an existing %s row with the stable client id", async (status) => {
    const { ctx, tables } = await world({ pending_messages: [{
      _id: "pending_messages_existing", conversation_id: CONV,
      client_id: "cloud-trigger:agent_tasks_cloud:0", status, content: "original",
    }] });
    await dispatch(ctx);
    expect(tables.pending_messages).toHaveLength(1);
    expect(tables.pending_messages[0].content).toBe("original");
    expect(tables.agent_tasks[0].run_count).toBe(1);
    expect(log.mock.calls[0][1].pending_message_id).toBe("pending_messages_existing");
  });

  test.each([false, true])("matches the scheduler filing note and rail semantics for hidden=%s", async (hidden) => {
    const { ctx, tables } = await world();
    Object.assign(tables.conversations[0], { inbox_stashed_at: 100, inbox_stash_hidden: hidden });
    await dispatch(ctx);
    expect(tables.pending_messages[0].content).toEndWith(
      "\n\nThis session is STASHED: the user will not see this run or its output. End your turn with cast state --status done|dormant to stay quietly out of their inbox; declare --status blocked only if the work cannot go on until a human acts — that returns the session to their inbox.</scheduled-task>",
    );
    expect(tables.conversations[0].inbox_stashed_at).toBe(hidden ? 100 : undefined);
  });

  test("killed filing takes precedence over stale stash when building the prompt", async () => {
    const { ctx, tables } = await world();
    Object.assign(tables.conversations[0], { inbox_stashed_at: 100, inbox_killed_at: 200 });
    await dispatch(ctx);
    expect(tables.pending_messages[0].content).not.toContain("STASHED");
  });

  test("continues past a full page of noncloud triggers", async () => {
    const local = Array.from({ length: 50 }, (_, i) => task({
      _id: `agent_tasks_local_${i}`, _creationTime: i + 1, originating_conversation_id: undefined,
    }));
    const { ctx, tables, scheduled, pages } = await world({ agent_tasks: [...local, task({ _creationTime: 51 })] });
    expect(await dispatch(ctx)).toEqual({ scanned: 50, dispatched: 0, done: false });
    const continuation = scheduled.find((call) => call.name === "agentTasks:dispatchCloudTriggers")!;
    expect(continuation).toMatchObject({ delay: 0, args: { cursor: JSON.stringify([NOW - 1, 50]), due_before: NOW } });
    // The continuation runs later than the page that scheduled it, and still
    // reads the same range, so its cursor stays valid.
    time.mockReturnValue(NOW + 5_000);
    expect(await dispatch(ctx, continuation.args)).toEqual({ scanned: 1, dispatched: 1, done: true });
    expect(pages).toHaveLength(2);
    expect(tables.pending_messages).toHaveLength(1);
    expect(local.every((row) => row.status === "scheduled")).toBe(true);
  });

  test("drains multiple cloud pages even as completed rows leave the due index", async () => {
    const tasks = Array.from({ length: 101 }, (_, i) => task({ _id: `agent_tasks_${i}`, _creationTime: i + 1 }));
    const { ctx, tables, scheduled } = await world({ agent_tasks: tasks });
    expect(await dispatch(ctx)).toEqual({ scanned: 50, dispatched: 50, done: false });
    const next = () => scheduled.filter((call) => call.name === "agentTasks:dispatchCloudTriggers").at(-1)!.args;
    expect(await dispatch(ctx, next())).toEqual({ scanned: 50, dispatched: 50, done: false });
    expect(await dispatch(ctx, next())).toEqual({ scanned: 1, dispatched: 1, done: true });
    expect(tables.pending_messages).toHaveLength(101);
    expect(new Set(tables.pending_messages.map((row) => row.client_id)).size).toBe(101);
    expect(tables.conversations[0].armed_trigger_kind).toBe("none");
  });

  test("an enqueue failure does not advance the trigger", async () => {
    const { ctx, tables } = await world();
    tables.conversations[0].execution_protocol_state = "fenced";
    await expect(dispatch(ctx)).rejects.toThrow("EXECUTION_PROTOCOL_INVARIANT");
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", run_count: 0, run_at: NOW - 1 });
    expect(tables.pending_messages).toHaveLength(0);
  });

  test("the cron invokes the internal mutation every 60 seconds", () => {
    const job = (crons as any).crons["dispatch due cloud triggers"];
    expect(job.schedule).toEqual({ type: "interval", seconds: 60 });
    expect(job.name).toBe("agentTasks:dispatchCloudTriggers");
    expect((dispatchCloudTriggers as any).isInternal).toBe(true);
  });
});

describe("cloud trigger authorization and daemon exclusion", () => {
  // Without a host the dispatcher reads only hosted routines (hosted_home):
  // hosted conversations (agent_type "codecast") take their routines from the
  // server on every deployment. A daemon conversation's routine is not even
  // read, and keeps legacy scheduling.
  test.each([undefined, "", "[]", "malformed-json"])("missing, empty or invalid server configuration (%s) dispatches nothing to a daemon conversation and keeps legacy scheduling", async (config) => {
    if (config === undefined) delete process.env.CAST_CLOUD_WAKE_HOSTS;
    else process.env.CAST_CLOUD_WAKE_HOSTS = config;
    const { ctx, tables } = await world();
    expect(await dispatch(ctx)).toEqual({ scanned: 0, dispatched: 0, done: true });
    expect(tables.pending_messages).toHaveLength(0);
    expect(await due(ctx)).toHaveLength(1);
    expect((await claim(ctx)).status).toBe("running");
  });

  test.each([
    "unapproved-device", "unapproved-user", "cross-owner", "local-device", "missing-device",
    "wrong-device-owner", "missing-conversation", "missing-owner-device", "spawn",
  ])("denies server dispatch for %s and retains legacy scheduling", async (reason) => {
    const { ctx, tables } = await world();
    if (reason === "unapproved-device") process.env.CAST_CLOUD_WAKE_HOSTS = JSON.stringify([{ ...HOST, deviceId: "other-cloud" }]);
    if (reason === "unapproved-user") process.env.CAST_CLOUD_WAKE_HOSTS = JSON.stringify([{ ...HOST, ownerUserId: "users_other" }]);
    if (reason === "cross-owner") {
      tables.conversations[0].user_id = "users_other";
      tables.devices[0].user_id = "users_other";
      process.env.CAST_CLOUD_WAKE_HOSTS = JSON.stringify([{ ...HOST, ownerUserId: "users_other" }]);
    }
    if (reason === "local-device") tables.devices[0].is_remote = false;
    if (reason === "missing-device") tables.devices.length = 0;
    if (reason === "wrong-device-owner") tables.devices[0].user_id = "users_other";
    if (reason === "missing-conversation") tables.conversations.length = 0;
    if (reason === "missing-owner-device") delete tables.conversations[0].owner_device_id;
    if (reason === "spawn") {
      delete tables.agent_tasks[0].originating_conversation_id;
      tables.agent_tasks[0].created_by_conversation_id = CONV;
    }
    expect((await dispatch(ctx)).dispatched).toBe(0);
    expect(tables.pending_messages).toHaveLength(0);
    expect(tables.agent_tasks[0].run_count).toBe(0);
    expect(await due(ctx)).toHaveLength(1);
    expect((await claim(ctx)).status).toBe("running");
  });

  test("getDueTasks excludes server-owned triggers before applying the limit; claimTask blocks stale laptop reads", async () => {
    const { ctx, tables } = await world({ agent_tasks: [task(), task({
      _id: "agent_tasks_spawn", originating_conversation_id: undefined,
    })] });
    expect((await due(ctx, 1)).map((row: any) => row._id)).toEqual(["agent_tasks_spawn"]);
    expect(await claim(ctx)).toBeNull();
    expect(tables.agent_tasks[0].status).toBe("scheduled");
    expect((await claim(ctx, "agent_tasks_spawn")).status).toBe("running");
    expect((await dispatch(ctx)).dispatched).toBe(1);
  });

  test("a once trigger accepts a late agent summary without another run or rearming", async () => {
    const { ctx, tables } = await world();
    await dispatch(ctx);
    expect(await (completeTaskRun as any)._handler(ctx, {
      api_token: TOKEN, task_id: "agent_tasks_cloud", summary: "Release verified", conversation_id: CONV,
    })).toBe(true);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "completed", run_count: 1, last_run_summary: "Release verified" });
    expect(tables.conversations[0].armed_trigger_kind).toBe("none");
    expect(tables.pending_messages).toHaveLength(1);
  });
});

describe("a firing its precheck gates", () => {
  // tr-13060 (Dec 14): once its session moved onto a cloud host, the server
  // fired it every hour while its gate exited 1 on that very box. Only a
  // machine runs a gate, so the firing is the daemon's.
  const gated = (overrides: Record<string, any> = {}) => task({ schedule_type: "recurring", interval_ms: 3_600_000, retry_count: 0, precheck: "exit 1", ...overrides });
  const wakesScheduled = (scheduled: Array<{ name: string }>) => scheduled.filter((s) => s.name === "cloudWake:wake");

  test("is left to the host's daemon, which claims it and runs the gate", async () => {
    const { ctx, tables, scheduled } = await world({ agent_tasks: [gated()] });
    tables.devices[0].last_seen = NOW - 1_000;
    expect(await dispatch(ctx)).toEqual({ scanned: 1, dispatched: 0, done: true });
    expect(tables.pending_messages).toHaveLength(0);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", run_count: 0 });
    expect(scheduled).toEqual([]);
    expect((await due(ctx)).map((row: any) => row._id)).toEqual(["agent_tasks_cloud"]);
    expect((await claim(ctx)).status).toBe("running");
  });

  test("wakes the host that runs the gate when it has powered itself off, once however often the dispatcher looks", async () => {
    const { ctx, tables, scheduled } = await world({ agent_tasks: [gated()] });
    await dispatch(ctx);
    await dispatch(ctx);
    expect(tables.pending_messages).toHaveLength(0);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", run_count: 0 });
    expect(tables.devices[0].wake_requested_at).toBeGreaterThan(tables.devices[0].last_seen);
    expect(wakesScheduled(scheduled)).toHaveLength(1);
  });

  test("made on a laptop, it waits for that laptop's daemon and wakes nothing", async () => {
    const { ctx, tables, scheduled } = await world({ agent_tasks: [gated({ created_device_id: "laptop" })] });
    tables.devices.push({ _id: "devices_laptop", user_id: USER, device_id: "laptop", is_remote: false, last_seen: NOW - 600_000 });
    expect((await dispatch(ctx)).dispatched).toBe(0);
    expect(scheduled).toEqual([]);
    expect(tables.devices.every((d: any) => d.wake_requested_at === undefined)).toBe(true);
  });

  test("on a hosted session, which has no machine to run it, is refused and recorded, never sent", async () => {
    // A gate that would pass is refused all the same: it never ran.
    // Daily: the Free plan pauses a hosted routine that repeats more often.
    const { ctx, tables, scheduled } = await world({ agent_tasks: [gated({ precheck: "exit 0", interval_ms: 86_400_000 })], agent_task_precheck_skips: [] });
    tables.conversations[0].agent_type = "codecast";
    expect((await dispatch(ctx)).dispatched).toBe(0);
    const reason = "precheck could not run: a hosted session has no machine to run it on";
    expect(tables.pending_messages).toHaveLength(0);
    expect(wakesScheduled(scheduled)).toHaveLength(0);
    expect(tables.agent_task_precheck_skips).toEqual([expect.objectContaining({ task_id: "agent_tasks_cloud", command: "exit 0", reason, source: "recurring" })]);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", run_at: NOW - 1 + 86_400_000, run_count: 0, last_precheck_skip_reason: reason, last_run_source: "recurring" });
    expect(await due(ctx)).toHaveLength(0);
  });

  test.each([
    ["a person's Run now", { requested_run_source: "manual" }],
    ["a blank precheck", { precheck: "  " }],
  ])("%s is not gated, and still fires from the server", async (_case, overrides) => {
    const { ctx, tables } = await world({ agent_tasks: [gated(overrides)] });
    expect((await dispatch(ctx)).dispatched).toBe(1);
    expect(tables.pending_messages).toHaveLength(1);
    expect(await due(ctx)).toHaveLength(0);
  });
});
