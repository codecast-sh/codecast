// A dynamic run (the Workflow tool, called mid-conversation) hosts in the
// person's own session. That session gets the run POINTER so its card can say
// "workflow running", but never is_workflow_primary: the flag means "this
// session is the run's log", and claiming it took the composer away for a
// RunLogEndedBar as soon as the run ended.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { ingestSnapshot, unmarkRunHosts } from "./workflow_runs";
import { hashToken } from "./apiTokens";
import { ingestSnapshotArgs } from "./lib/workflowGraphValidators";

const HOST = "users_host" as any;
const TOKEN = "dynamic-host-token";
const NOW = 1_800_000_000_000;

async function seed(extra: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    users: [{ _id: HOST, name: "Host" }],
    teams: [],
    team_memberships: [],
    api_tokens: [{ _id: "token_host", user_id: HOST, token_hash: await hashToken(TOKEN) }],
    directory_team_mappings: [],
    conversations: [
      // A person's own session, mid-conversation, that called the Workflow tool.
      { _id: "conversations_host", session_id: "sess-host", user_id: HOST, message_count: 40 },
    ],
    workflow_runs: [],
    messages: [],
    ...extra,
  };
  const db = makeFakeDb(tables);
  const ctx = { db, scheduler: { runAfter: async () => null }, async runMutation() { return null; } } as any;
  return { ctx, tables };
}

const snapshot = (ctx: any, status: string, external_run_id = "wf_c6c86999-01a") =>
  (ingestSnapshot as any)._handler(ctx, {
    api_token: TOKEN,
    external_run_id,
    session_id: "sess-host",
    workflow_name: "huddles-deep-review",
    status,
    phases: [{ title: "Review" }],
    agents: [{ agent_id: "a1", label: "verify:the ring race", state: "done" }],
  });

describe("a dynamic run's host session is not the run's log", () => {
  test("a live snapshot stamps the pointer and leaves the flag unset", async () => {
    const { ctx, tables } = await seed();
    const r = await snapshot(ctx, "running");
    expect(r.ok).toBe(true);
    const conv = tables.conversations.find((c) => c._id === "conversations_host")!;
    expect(conv.workflow_run_id).toBe(r.run_id);
    expect(conv.is_workflow_primary).toBeFalsy();
  });

  test("the flag stays unset once the run ends, so the composer survives", async () => {
    const { ctx, tables } = await seed();
    await snapshot(ctx, "running");
    await snapshot(ctx, "completed");
    const conv = tables.conversations.find((c) => c._id === "conversations_host")!;
    expect(conv.is_workflow_primary).toBeFalsy();
  });
});

// A session can run several workflows at once. Each progress post used to
// claim the pointer, so it flapped between runs and every flip re-pushed the
// whole inbox list to every open window.
describe("concurrent runs in one session", () => {
  test("the newest live run holds the pointer while an older one keeps posting", async () => {
    const { ctx, tables } = await seed();
    const older = await snapshot(ctx, "running", "wf_older");
    await ctx.db.patch(older.run_id, { created_at: Date.now() - 60_000 });
    const newer = await snapshot(ctx, "running", "wf_newer");
    const conv = () => tables.conversations.find((c) => c._id === "conversations_host")!;
    expect(conv().workflow_run_id).toBe(newer.run_id);
    await snapshot(ctx, "running", "wf_older");
    await snapshot(ctx, "running", "wf_older");
    expect(conv().workflow_run_id).toBe(newer.run_id);
  });

  test("once the holder finishes, the next live run takes the pointer", async () => {
    const { ctx, tables } = await seed();
    const older = await snapshot(ctx, "running", "wf_older");
    await ctx.db.patch(older.run_id, { created_at: Date.now() - 60_000 });
    const newer = await snapshot(ctx, "running", "wf_newer");
    await snapshot(ctx, "completed", "wf_newer");
    await snapshot(ctx, "running", "wf_older");
    expect(tables.conversations.find((c) => c._id === "conversations_host")!.workflow_run_id).toBe(older.run_id);
    expect(newer.run_id).toBeTruthy();
  });
});

describe("unmarkRunHosts repairs the sessions already stamped", () => {
  test("clears the flag on a real host and reports it", async () => {
    const { ctx, tables } = await seed();
    const r = await snapshot(ctx, "completed");
    // The old stamp, as the rows in the wild carry it.
    await ctx.db.patch("conversations_host", { is_workflow_primary: true });

    const dry = await (unmarkRunHosts as any)._handler(ctx, { dry_run: true });
    expect(dry.cleared).toEqual(["sess-host"]);
    expect(tables.conversations.find((c) => c._id === "conversations_host")!.is_workflow_primary).toBe(true);

    await (unmarkRunHosts as any)._handler(ctx, { dry_run: false });
    expect(tables.conversations.find((c) => c._id === "conversations_host")!.is_workflow_primary).toBe(false);
    expect(r.run_id).toBeTruthy();
  });

  test("clears the flag on a session a run was launched from (started before its run)", async () => {
    const RUN = "workflow_runs_takeover";
    const { ctx, tables } = await seed({
      conversations: [
        { _id: "conversations_mine", session_id: "sess-mine", user_id: HOST, message_count: 30, workflow_run_id: RUN, is_workflow_primary: true, started_at: NOW - 60_000 },
      ],
      workflow_runs: [{
        _id: RUN, user_id: HOST, status: "completed", node_statuses: [],
        primary_conversation_id: "conversations_mine", created_at: NOW, updated_at: NOW,
      }],
    });
    const out = await (unmarkRunHosts as any)._handler(ctx, { dry_run: false });
    expect(out.cleared).toEqual(["sess-mine"]);
    expect(tables.conversations.find((c) => c._id === "conversations_mine")!.is_workflow_primary).toBe(false);
  });

  test("leaves a log the daemon rebound to a real session id alone (born with its run)", async () => {
    const RUN = "workflow_runs_rebound";
    const { ctx, tables } = await seed({
      conversations: [
        { _id: "conversations_rebound", session_id: "7222ec51-real", user_id: HOST, message_count: 9, workflow_run_id: RUN, is_workflow_primary: true, started_at: NOW },
      ],
      workflow_runs: [{
        _id: RUN, user_id: HOST, status: "completed", node_statuses: [],
        primary_conversation_id: "conversations_rebound", created_at: NOW, updated_at: NOW,
      }],
    });
    const out = await (unmarkRunHosts as any)._handler(ctx, { dry_run: false });
    expect(out.cleared).toEqual([]);
    expect(tables.conversations.find((c) => c._id === "conversations_rebound")!.is_workflow_primary).toBe(true);
  });

  test("leaves a log the line opened for its run alone", async () => {
    const RUN = "workflow_runs_line";
    const { ctx, tables } = await seed({
      conversations: [
        { _id: "conversations_log", session_id: `wf-${RUN}`, user_id: HOST, message_count: 1, workflow_run_id: RUN, is_workflow_primary: true },
      ],
      workflow_runs: [{
        _id: RUN, user_id: HOST, status: "completed", node_statuses: [], external_run_id: "wf_line-01",
        primary_conversation_id: "conversations_log", created_at: NOW, updated_at: NOW,
      }],
    });
    const out = await (unmarkRunHosts as any)._handler(ctx, { dry_run: false });
    expect(out.cleared).toEqual([]);
    expect(tables.conversations.find((c) => c._id === "conversations_log")!.is_workflow_primary).toBe(true);
  });
});

// The Workflow runtime's meta.phases gained a per-phase `model`; daemons that
// forward phases whole had every snapshot refused by the args validator
// ("extra field `model`"), so the run never reached the dashboard.
describe("a phase carrying fields the runtime added", () => {
  test("the args accept the phase's model", () => {
    const phase = (ingestSnapshotArgs.phases as any).element;
    expect(Object.keys(phase.fields)).toContain("model");
    expect(phase.fields.model.isOptional).toBe("optional");
  });

  test("the run stores only the phase's title and detail", async () => {
    const { ctx, tables } = await seed();
    const r = await (ingestSnapshot as any)._handler(ctx, {
      api_token: TOKEN,
      external_run_id: "wf_phase_model",
      session_id: "sess-host",
      workflow_name: "release-plan",
      status: "running",
      phases: [{ title: "Plan", detail: "what is deployed", model: "opus" }, { title: "Check", model: "sonnet" }],
      agents: [],
    });
    expect(r.ok).toBe(true);
    const run = tables.workflow_runs.find((w) => w._id === r.run_id)!;
    expect(run.phases).toEqual([{ title: "Plan", detail: "what is deployed" }, { title: "Check" }]);
  });
});
