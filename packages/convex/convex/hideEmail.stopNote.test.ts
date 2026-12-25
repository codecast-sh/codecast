// #602: the note a run keeps when a person stops it names them, and their name can be their address (sign-in fills it in).
// The run, its task, its deploy, the question it withdraws and the session that started it all get the same words. A new note
// leaves such a name out, and one written before the person hid their address loses it when it is read.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { readStopNote, stoppedByNote, withStopNotes } from "./lib/personNaming";
import { projectAction } from "./syncLog";

const OLD = `Cancelled by user (${MIA})`;
const MARKER = /mia\.cole/i;

/** A run of Mia's on a task of the team, with the deploy it carries and the session that started it. `note`: the run as a stop
 *  left it before this change, with the note on everything the stop wrote. Then she hides her address through the setting. */
async function world(opts: { note?: string; name?: string } = {}) {
  const w = await hideWorld(false);
  const ids = await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.mia, { name: opts.name ?? MIA });
    const workspace = `team:${w.team}`;
    const common = { user_id: w.mia, team_id: w.team, workspace, created_at: 1, updated_at: Date.now() };
    const spawner = await ctx.db.insert("conversations", { ...common, agent_type: "claude_code", session_id: "spawner", short_id: "jxspawn", status: "active", started_at: 1, message_count: 1, is_private: false, team_visibility: "full" });
    const plan = await ctx.db.insert("plans", { ...common, short_id: "pl-1", title: "Plan", status: "active", source: "human" });
    const task = await ctx.db.insert("tasks", { ...common, short_id: "ct-1", title: "Fix it", status: "in_progress", priority: "medium", task_type: "task", source: "human", plan_id: plan, ...(opts.note ? { execution_status: "blocked", execution_concerns: opts.note } : {}) });
    await ctx.db.patch(plan, { task_ids: [task] });
    const run = await ctx.db.insert("workflow_runs", {
      ...common, task_id: task, plan_id: plan, workflow_name: "deploy", goal_override: "dp-1", share_token: "run-share-token-0001", node_statuses: [],
      status: opts.note ? "failed" : "running", spawner_conversation_id: spawner, ...(opts.note ? { fail_reason: opts.note } : {}),
    });
    await ctx.db.patch(task, { workflow_run_id: run });
    const deploy = await ctx.db.insert("deploys", {
      ...common, short_id: "dp-1", target: "web", source: "line", sha: "a".repeat(40), run_id: String(run), event_ids: [], carries: [], trigger: "person", status: opts.note ? "cancelled" : "running",
      ...(opts.note ? { note: `its deploy run was stopped: ${opts.note}` } : {}),
    });
    return { spawner, plan, task, run, deploy };
  });
  const hide = () => w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  return { ...w, ...ids, hide };
}

describe("a note written before she hid her address", () => {
  test("the run, the task and the shared run page read without it, for a teammate, herself and a visitor signed out", async () => {
    const w = await world({ note: OLD });
    await w.hide();
    for (const reader of [w.max, w.mia]) {
      const as = w.as(reader);
      const run: any = await as.query(api.workflow_runs.get, { id: w.run });
      expect(run.fail_reason).toBe("Cancelled by user");
      const [listed]: any[] = await as.query(api.workflow_runs.listRuns, { team_id: w.team, task_id: "ct-1" });
      expect(listed.fail_reason).toBe("Cancelled by user");
      const [healed]: any[] = await as.query(api.workflow_runs.byIds, { ids: [String(w.run)] });
      expect(healed.fail_reason).toBe("Cancelled by user");

      const reads: Record<string, any> = {
        webGet: await as.query(api.tasks.webGet, { short_id: "ct-1" }),
        detail: await as.query(api.taskMining.webGetTaskDetail, { id: "ct-1" }),
        byIds: ((await as.query(api.tasks.webGetByIds, { ids: [String(w.task)] })) as any).items[0],
        list: ((await as.query(api.tasks.webList, { workspace: "team", team_id: w.team })) as any).items[0],
        page: ((await as.query(api.tasks.webListPaginated, { workspace: "team", team_id: w.team, paginationOpts: { numItems: 10, cursor: null } })) as any).page[0],
        team: ((await as.query(api.tasks.webTeamList, { team_id: w.team })) as any)[0],
        plan: ((await as.query(api.plans.webGet, { id: String(w.plan) })) as any).tasks[0],
      };
      for (const [name, task] of Object.entries(reads)) expect({ name, says: task?.execution_concerns }).toEqual({ name, says: "Cancelled by user" });
    }
    const shared: any = await w.t.query(api.publicShare.getSharedRun, { share_token: "run-share-token-0001" });
    expect(shared.fail_reason).toBe("Cancelled by user");
    expect(JSON.stringify(shared)).not.toMatch(MARKER);
  });

  test("the task's row in the sync log reads without it", () => {
    const row = { position: 1, entity_type: "tasks", entity_id: "t", op: "upsert", access_owner: "u", access_key: "user:u", patch: { execution_status: "blocked", execution_concerns: OLD } };
    expect(projectAction(row, { userId: "u", heldKeys: new Set() }).patch).toEqual({ execution_status: "blocked", execution_concerns: "Cancelled by user" });
  });

  test("the deploy the stopped run closed reads without it", async () => {
    const w = await world({ note: OLD });
    await w.hide();
    const shown: any = await w.as(w.max).query(api.deploys.get, { ref: "dp-1" });
    expect(shown.note).toBe("its deploy run was stopped: Cancelled by user");
    expect(JSON.stringify(shown)).not.toMatch(MARKER);
  });

  test("the stored rows are left as they were, so a finished deploy still finds the task its run blocked", async () => {
    const w = await world({ note: OLD });
    await w.hide();
    await w.as(w.max).query(api.tasks.webGet, { short_id: "ct-1" });
    const [task, run] = await w.t.run(async (ctx: any) => [await ctx.db.get(w.task), await ctx.db.get(w.run)]);
    expect(task.execution_concerns).toBe(OLD);
    expect(run.fail_reason).toBe(OLD);
  });
});

describe("a run she stops", () => {
  for (const hidden of [false, true]) {
    test(`stores no address on the run, the task, the deploy or the message to the session that started it (${hidden ? "hidden" : "shown"})`, async () => {
      const w = await world();
      if (hidden) await w.hide();
      await w.as(w.mia).mutation(api.workflow_runs.cancel, { id: w.run });
      const [run, task, deploy] = await w.t.run(async (ctx: any) => [await ctx.db.get(w.run), await ctx.db.get(w.task), await ctx.db.get(w.deploy)]);
      const note = hidden ? "Cancelled by user (Teammate)" : "Cancelled by user";
      expect(run).toMatchObject({ status: "failed", fail_reason: note });
      expect(task).toMatchObject({ execution_status: "blocked", execution_concerns: note });
      expect(deploy).toMatchObject({ status: "cancelled", note: `its deploy run was stopped: ${note}` });
    });
  }

  test("a stop queued by the code before this one tells the session without the address", async () => {
    const w = await world({ note: OLD });
    await w.t.mutation(internal.runStopTell.tell, { run: w.run, reason: OLD });
    const sent = await w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).map((m: any) => m.content));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("stopped: Cancelled by user. Nothing more");
    expect(sent[0]).not.toMatch(MARKER);
  });

  test("a name that is no address still says who stopped it", async () => {
    const w = await world({ name: "Mia Cole" });
    await w.as(w.mia).mutation(api.workflow_runs.cancel, { id: w.run });
    const run: any = await w.as(w.max).query(api.workflow_runs.get, { id: w.run });
    expect(run.fail_reason).toBe("Cancelled by user (Mia Cole)");
  });
});

describe("which names a note loses", () => {
  test("an address in any writing and a login go, a name stays", () => {
    for (const name of [MIA, MIA.toUpperCase(), "mia.cole＠example.dev", "mia.cole @ example.dev", `Mia (${MIA})`, "mia.cole", "@mia.cole", "mia_cole", "mia2"]) {
      expect(readStopNote(`Cancelled by user (${name})`)).toBe("Cancelled by user");
      expect(readStopNote(`it stopped (Cancelled by user (${name})) before its gate`)).toBe("it stopped (Cancelled by user) before its gate");
    }
    for (const name of ["Mia", "mia", "Mia Cole", "Mia @ Acme", "Mia (she)", "session jx7abc2"]) {
      expect(readStopNote(`Cancelled by user (${name})`)).toBe(`Cancelled by user (${name})`);
    }
  });

  test("only this note is read again: a reason a person typed, and every other text, stay as written", () => {
    for (const text of [`Cancelled by user (session jx7abc2): ask ${MIA}`, `Cancelled by user: ask ${MIA}`, `Stopped: mail (${MIA}) bounced`, "", undefined, null]) expect(readStopNote(text)).toBe(text as any);
    const row = { fail_reason: "Stopped: HTTP 502", execution_concerns: undefined };
    expect(withStopNotes(row)).toBe(row);
  });

  test("a new note leaves out every name that spells an address of the person, the part before the @ alone included", () => {
    expect(stoppedByNote({ email: "mia@example.dev", name: "mia" })).toBe("Cancelled by user");
    expect(stoppedByNote({ email: MIA, name: "  Mia Cole " })).toBe("Cancelled by user (Mia Cole)");
    expect(stoppedByNote({ email: MIA })).toBe("Cancelled by user");
    expect(stoppedByNote(null)).toBe("Cancelled by user");
  });
});
