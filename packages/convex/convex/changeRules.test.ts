// The rules of code changes as one table (docs/architecture/changes.md CH6 to CH15): every way a change starts, followed
// by what people and runs do to it, through the real mutations. After each step the same few things must hold. Then the
// cases that broke the earlier designs, by the names their reviews gave them (R1.1 to R4.7).
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { SHA } from "./changeAuthority.testkit";
import { REPO } from "./codeChanges.testkit";
import { settleCardApproval } from "./lib/changeApprovalRows";
import { recordChangeLanded } from "./lib/codeChangeLanded";
import { changeForPull } from "./lib/codeChangePull";
import { changeOpen } from "./lib/codeChangeRead";
import { noteOnRun } from "./lib/runNotes";
import { startRoleRun } from "./orgLine";
import { buildPathRestampUpdate, checkConversationAccess } from "./privacy";
import { askLandingCore, checkMergeCore, clearForMergeCore, mergeProofCore } from "./orgLineMerge";
import { BRANCH, SOURCE, EVAL, NODES, EDGES, LIVE, TASK_ENDS, refused, setUp, type W } from "./changeRules.testkit";
import { LANDING_MARK_MS } from "./lib/changeGate";

// ── The table ────────────────────────────────────────────────────────────────

const STARTS: Record<string, (w: W) => Promise<void>> = {
  "cast flow run": async (w) => { w.s.run = (await w.cast()).run_id; },
  "the web": async (w) => { w.s.run = await w.as(w.ann).mutation(api.workflow_runs.create, { workflow_id: w.flow, task_id: w.taskId, project_path: "/work/app", existing_conversation_id: w.sessionId } as any); },
  "a role's sweep": async (w) => {
    w.s.run = await w.on(async (ctx) => {
      const role = await ctx.db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: w.team, host_user_id: w.ann, name: "App lead", handle: "app", scope: { project_ids: [], plan_ids: [] }, status: "active", created_by: w.ann, created_at: 1, updated_at: 1 });
      return (await startRoleRun(ctx, await ctx.db.get(role), { slug: "change", task: await ctx.db.get(w.taskId), goal: "Fix it", now: Date.now(), place: { device: "mac", project_path: "/work/app" } as any })).runId;
    });
  },
  "a pull request": async (w) => { w.s.pull = await w.pull(7, { head_ref: BRANCH }); await w.on(async (ctx) => changeForPull(ctx, await ctx.db.get(w.s.pull), w.ann)); },
  "an old cast": async (w) => { w.s.run = (await w.oldCast()).run_id; },
};

const running = async (w: W) => (w.s.run && LIVE.has((await w.get(w.s.run)).status) ? w.get(w.s.run) : null);
/** The change a person would act on: the newest run's, else the pull request's. */
const theChange = async (w: W) => (w.s.run && (await w.changeOf(w.s.run))) ?? (await w.changes()).at(-1) ?? null;

const ACTS: Record<string, (w: W) => Promise<unknown>> = {
  "report the branch": async (w) => { if (w.s.run) await w.report(w.s.run, { branch: BRANCH }); },
  "report a pull request": async (w) => {
    if (!(await running(w))) return;
    if ((await w.report(w.s.run)).ended) return;
    w.s.pull ??= await w.pull(7, { head_ref: BRANCH });
    await refused(w.t.mutation(api.orgLineMerge.recordRunPr, { api_token: w.tokenOf(w.ann), run_id: w.s.run, repository: REPO, number: 7, head_sha: SHA("b") }));
  },
  drop: async (w) => { const c = await theChange(w); if (c) await refused(w.drop(c.short_id)); },
  // Only what the doors let through reaches main.
  land: async (w) => { if ((await running(w)) && !(await w.report(w.s.run)).ended && !(await w.closed(w.s.run))) await w.landed(w.s.run, SHA("c")); },
  "close the pull request": async (w) => { if (w.s.pull) await w.onGitHub(w.s.pull, "closed"); },
  "reopen the pull request": async (w) => { if (w.s.pull) await w.onGitHub(w.s.pull, "open"); },
  "hide the session": (w) => w.show(false),
  "share the session": (w) => w.show(true),
  "hide the task": (w) => w.showTask(false),
  "share the task": (w) => w.showTask(true),
  "link the task": async (w) => { const c = await theChange(w); if (c) await w.link(c.short_id, w.taskRef); },
  "unlink the task": async (w) => { const c = await theChange(w); if (c) await w.link(c.short_id, null); },
  "switch off": (w) => w.switchTo("off"),
  "switch on": (w) => w.switchTo("on"),
  "start again": async (w) => { await refused(w.cast().then((r) => { w.s.run = r.run_id; })); },
  "stop and resume": async (w) => { if (await running(w)) await w.stop(w.s.run); if (w.s.run) await w.resume(w.s.run); },
};

/** What does not hold, in words. `born` and `was` remember what the walk's earlier steps left. */
async function broken(w: W, born: Map<string, string>, was: Map<string, string>): Promise<string[]> {
  const out: string[] = [];
  const [changes, runs, tasks, pulls] = [await w.changes(), await w.all("workflow_runs"), await w.all("tasks"), await w.all("pull_requests")];
  const changeRow = (id: any) => changes.find((c) => String(c._id) === String(id));

  // Rules 5, 7 and 8: no door opens but for the change's current run, on its branch, while it is open.
  for (const run of runs) {
    const change = run.change_id ? changeRow(run.change_id) : null;
    const holder = change ? null : changes.filter((c) => c.started_at && c.repository === run.repository && c.branch === run.branch).at(-1);
    const may = change
      ? changeOpen(change) && String(change.current_run) === String(run._id) && (!change.branch || change.branch === run.branch)
      : !holder || (!!holder.landed_at && holder.landed_at <= run.created_at);
    const door = await w.closed(run._id);
    if (!may && !door) out.push(`${run._id} may land, for ${change?.short_id ?? "no change"}`);
    if (door && !run.org_role_id && !(await w.allowed(run._id)).includes("so nothing authorizes the merge")) out.push(`a person's word lands ${run._id}, which the door refuses`);
  }
  // Rule 7: a change has one live run at most, the one it names, and none once dropped.
  for (const change of changes) {
    const live = runs.filter((r) => String(r.change_id) === String(change._id) && LIVE.has(r.status));
    if (live.length > 1 || live.some((r) => String(r._id) !== String(change.current_run))) out.push(`${change.short_id} has ${live.length} live runs`);
    if (change.closed_at && live.length) out.push(`${change.short_id} was dropped and still runs`);
  }
  // Rule 4: a branch has one open change that started.
  const held = changes.filter((c) => changeOpen(c) && c.started_at && c.branch).map((c) => `${c.repository} ${c.branch}`);
  if (new Set(held).size !== held.length) out.push("two open changes are on one branch");
  // Rule 14: a change and every row on it keep the readers it was made with.
  for (const change of changes) {
    const key = born.get(String(change._id)) ?? change.workspace;
    born.set(String(change._id), key);
    const rows = [change, ...runs, ...(await w.all("change_notes")), ...(await w.all("code_change_writers"))].filter((r) => r === change || String(r.change_id) === String(change._id));
    if (rows.some((r) => r.workspace !== key)) out.push(`${change.short_id} has other readers than at birth`);
  }
  // Rule 19: a task closes on a landing, with nothing of it left open or running.
  for (const task of tasks) {
    const before = was.get(String(task._id));
    was.set(String(task._id), task.status);
    if (task.carrier_of || task.status !== "done" || before === "done") continue;
    const own = changes.filter((c) => String(c.task_id) === String(task._id));
    const waits = (c: any) => changeOpen(c) && c.started_at && pulls.find((p) => p.number === c.pr_number)?.state !== "closed";
    if (!own.some((c) => c.landed_at && !c.reverted_at)) out.push(`${task.short_id} closed and nothing of it landed`);
    if (own.some(waits)) out.push(`${task.short_id} closed over an open change`);
    if (runs.some((r) => String(r.task_id) === String(task._id) && LIVE.has(r.status))) out.push(`${task.short_id} closed over a live run`);
  }
  // Rule 18: a carrier ends with its change.
  for (const task of tasks) if (task.carrier_of && !changeOpen(changeRow(task.carrier_of)) && !TASK_ENDS.has(task.status) && !runs.some((r) => String(r.task_id) === String(task._id) && LIVE.has(r.status))) out.push(`${task.short_id} outlived its change`);
  return out;
}

async function walk(start: string, acts: string[]): Promise<void> {
  const w = await setUp();
  const [born, was] = [new Map<string, string>(), new Map<string, string>()];
  const done: string[] = [];
  for (const [name, act] of [[start, STARTS[start]!], ...acts.map((a) => [a, ACTS[a]!] as const)] as const) {
    await act(w);
    await w.drain();
    done.push(name);
    expect([done.join(", "), await broken(w, born, was)]).toEqual([done.join(", "), []]);
  }
}

const names = Object.keys(ACTS);
describe("every start, and what follows it", () => {
  // A start by hand says everything at once, so each pair of acts is walked from it.
  test.each(names)("cast flow run, %s, then each act", async (first) => {
    for (const then of names) await walk("cast flow run", [first, then]);
  }, 120_000);
  // The others learn their branch late or have no run or no change, so they are walked through the acts that decide the rest.
  const LEADS = [[], ["report the branch"], ["report the branch", "drop"], ["report the branch", "land"], ["start again"], ["hide the session"]];
  test.each(Object.keys(STARTS).slice(1).flatMap((start) => LEADS.map((lead) => [start, lead.join(", ") || "nothing", lead] as const)))("%s, %s, then each act", async (start, _said, lead) => {
    for (const then of names) await walk(start, [...lead, then]);
  }, 120_000);
});

// ── What broke before ────────────────────────────────────────────────────────

describe("a run has its change from its start or never", () => {
  test("R1.1, R2.6: a refused start makes no run and takes no press", async () => {
    const w = await setUp();
    const first = await w.cast();
    const press = await w.press(0, { created_at: Date.now() });
    expect(await refused(w.cast())).toContain("chg-1 already has a live run");
    expect([(await w.all("workflow_runs")).length, (await w.get(press)).workflow_run_id, (await w.get(first.run_id)).status]).toEqual([1, undefined, "pending"]);
  });

  test("R1.2: a pull request that comes back gives a run that ships without a change none", async () => {
    const w = await setUp();
    const { run_id } = await w.oldCast();
    const pull = await w.pull(7, { head_ref: BRANCH });
    for (const state of ["open", "closed", "open"] as const) await w.onGitHub(pull, state);
    expect([(await w.get(run_id)).change_id, await w.changes(), await w.closed(run_id)]).toEqual([undefined, [], null]);
  });

  test("R3.1: an older run of the task does not become the next change's", async () => {
    const w = await setUp();
    const { run_id: old } = await w.oldCast({ branch: undefined });
    await w.report(old);
    const other = await w.task(w.ann);
    const { change } = await w.cast({ task_id: await w.ref(other) });
    expect(await w.report(old, { branch: BRANCH })).toMatchObject({ ended: { status: "failed" } });
    expect([(await w.get(old)).change_id, (await w.get(change.change_id)).current_run === old]).toEqual([undefined, false]);
  });

  test("R3.9: a flow that only evaluates gets no change, and is not stopped on a change's branch", async () => {
    const w = await setUp();
    await w.cast();
    const evals = await w.run((db) => db.insert("workflows", { user_id: w.ann, team_id: w.team, name: "evals", slug: "evals", source: EVAL, nodes: NODES, edges: EDGES, created_at: 1, updated_at: 1 }));
    const { run_id, change } = await w.cast({ workflow_id: evals, workflow_name: "evals", task_id: await w.ref(await w.task(w.ann)) });
    expect(change ?? null).toBeNull();
    expect((await w.report(run_id, { branch: BRANCH })).ended).toBeUndefined();
    expect((await w.changes())[0].current_run).not.toBe(run_id);
  });
});

describe("a branch is one change's until it lands", () => {
  test("R1.3, R2.1, R3.11, R4.1: a Drop keeps the branch and every run of it out, whoever starts next", async () => {
    const w = await setUp();
    const { run_id, change } = await w.cast();
    await w.report(run_id);
    await w.drop(change.short_id);
    const said = `${BRANCH} was chg-1's, which was dropped, so nothing ships from it again. Start from a new branch: git switch -c <new-name>`;
    expect(await refused(w.cast({ task_id: await w.ref(await w.task(w.ann)) }))).toBe(said);
    // A new change on a new branch leaves the old run where it is.
    const next = await w.cast({ branch: "codecast/two" });
    expect([next.change.short_id, (await w.get(change.change_id)).branch]).toEqual(["chg-2", BRANCH]);
    expect(await w.resume(run_id)).toBe("chg-1 was dropped, so this run is not resumed");
    expect(await w.closed(run_id)).toBe("chg-1 was dropped");
  });

  test("R3.2: the pull request stays with the dropped change, and none is made for it", async () => {
    const w = await setUp();
    const { run_id, change } = await w.cast();
    const pull = await w.pull(7, { head_ref: BRANCH });
    await w.report(run_id);
    await w.onGitHub(pull, "open");
    await w.drop(change.short_id);
    for (const state of ["closed", "open"] as const) await w.onGitHub(pull, state);
    expect((await w.changes()).map((c) => [c.short_id, c.pr_number])).toEqual([["chg-1", 7]]);
  });

  test("R2.3, R3.10: a private change holds its branch for everyone, and there is no second record of it", async () => {
    const w = await setUp();
    const own = await w.session(w.ann, { is_private: true, team_visibility: "private" });
    const mine = await w.cast({ task_id: undefined, spawner_session: own }, { conversation_id: own, task_id: undefined, task_named: undefined });
    expect((await w.get(mine.change.change_id)).workspace).toBe(`user:${w.ann}`);
    const theirs = refused(w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.bob), source: "branch", branch: BRANCH, repository: REPO, conversation_id: await w.session(w.bob) } as any));
    expect(await theirs).toBe(`The branch ${BRANCH} is taken by another change. Ship from another branch: git switch -c <new-name>`);
    const pull = await w.pull(7, { head_ref: BRANCH });
    await w.on(async (ctx) => changeForPull(ctx, await ctx.db.get(pull), w.bob));
    expect(await w.changes()).toHaveLength(1);
  });

  test("R3.13: a closed pull request frees no branch, so later work on it is the same change", async () => {
    const w = await setUp();
    const { run_id } = await w.cast();
    await w.report(run_id);
    const pull = await w.pull(7, { head_ref: BRANCH });
    await w.onGitHub(pull, "open");
    await w.onGitHub(pull, "closed");
    await w.stop(run_id);
    expect((await w.cast()).change.short_id).toBe("chg-1");
  });

  test("R3.3, R4.2: after a landing its run goes on only past Land, and an older run without a change is out", async () => {
    const w = await setUp();
    const { run_id: old } = await w.oldCast({ branch: undefined, task_id: await w.ref(await w.task(w.ann)) });
    await w.run((db) => db.patch(old, { created_at: Date.now() - 1000 }));
    const { run_id } = await w.cast();
    await w.report(run_id);
    await w.landed(run_id, SHA("a"), false);
    expect((await w.changes())[0]).toMatchObject({ landed_sha: SHA("a") });
    await w.stop(run_id, "deploy");
    for (const at of ["build", "merge"]) expect(await w.resume(run_id, at, { check: true })).toBe("chg-1 has landed, so this run is not resumed");
    expect(await w.resume(run_id, "deploy", { check: true })).toBeNull();
    expect((await w.report(old, { branch: BRANCH })).ended.reason).toBe(`${BRANCH} was chg-1's, which has landed since this run was made. Start again`);
  });

  test("rule 4: a run says a fork's branch by its bare name, and the change keeps the fork's", async () => {
    const w = await setUp();
    await w.onGitHub(await w.pull(8, { head_ref: "feature", head_repository: "someone/app" }), "open");
    const start = (branch: string) => w.create({ change_id: "chg-1", branch, repository: REPO });
    expect(await refused(start("another"))).toBe("chg-1 is on someone:feature, not another");
    const { run_id } = await start("feature");
    await w.report(run_id, { branch: "feature" });
    expect([(await w.changes()).map((c) => [c.short_id, c.branch]), await w.closed(run_id)]).toEqual([[["chg-1", "someone:feature"]], null]);
  });

  test("rule 5: two runs may share a branch only while no change is recorded and none had it", async () => {
    const w = await setUp();
    const another = async () => ({ task_id: await w.ref(await w.task(w.ann)) });
    const busy = `The branch ${BRANCH} is already being shipped. Wait for it to land or stop, or ship from another branch.`;
    await w.switchTo("off");
    await w.cast();
    expect(await refused(w.cast(await another()))).toBeNull();
    await w.switchTo("on");
    expect(await refused(w.oldCast(await another()))).toBe(busy);
    // A change on the branch keeps a second run out, whatever is recorded since.
    await w.cast({ branch: "codecast/two", ...(await another()) });
    await w.switchTo("off");
    expect(await refused(w.oldCast({ branch: "codecast/two", ...(await another()) }))).toBe(busy.replace(BRANCH, "codecast/two"));
  });

  test("R2.4: the approval status of a dropped change's pull request stays pending and says why", async () => {
    const w = await setUp();
    const { run_id, change } = await w.cast();
    await w.pull(7, { head_ref: BRANCH, head_sha: SHA("c") });
    await w.report(run_id);
    await w.run((db) => db.patch(change.change_id, { pr_number: 7 }));
    await w.drop(change.short_id);
    await w.gate();
    expect(await w.status({ pr_number: 7 })).toMatchObject({ state: "pending", description: expect.stringContaining("chg-1 was dropped") });
  });

  test("an approval given on a pull request before any run holds for a run of its change, on the same diff", async () => {
    const w = await setUp();
    await STARTS["a pull request"]!(w);
    const [change] = await w.changes();
    const card = await w.run((db) => db.insert("session_decisions", { user_id: w.bob, conversation_id: w.sessionId, session_id: "s-card", question: "Approve?", options: [{ label: "Approve merge" }, { label: "Revise" }], status: "answered", answer_index: 0, blocking: true, created_at: 3 }));
    const approval = { repository: REPO, pr_number: 7, judged_key: "whole:whole", files: ["a.ts"], asked: [w.bob] };
    await w.on((ctx) => settleCardApproval(ctx, { _id: card, options: [{ label: "Approve merge" }, { label: "Revise" }], conversation_id: w.sessionId, approval, approval_card: true } as any, { status: "answered", answer_index: 0 }, { kind: "user", user_id: w.bob }, 4));
    expect((await w.all("change_approvals")).map((a) => a.change_id)).toEqual([change._id]);
    const { run_id } = await w.cast();
    expect((await w.get(run_id)).change_id).toBe(change._id);
    await w.report(run_id);
    await w.run((db) => db.patch(run_id, { pr: { repository: REPO, number: 7, first_head_sha: SHA("c"), head_sha: SHA("c"), at: 1 } }));
    // Its review gave no mechanism answer, so only a yes to the whole diff approves it.
    await w.stop(run_id);
    await w.gate();
    expect((await w.status({ pr_number: 7 })).state).toBe("success");
  });
});

describe("a change has one current run", () => {
  test("--force starts no second run, and an older run is over once a newer one began", async () => {
    const w = await setUp();
    const { run_id: first } = await w.cast();
    await w.report(first);
    expect(await refused(w.cast({ force: true }))).toContain("chg-1 already has a live run");
    await w.stop(first);
    const { run_id: second } = await w.cast();
    expect(await w.resume(first)).toBe("Another run ships chg-1 now, so this run is not resumed");
    await w.stop(second);
    // The newer one ended too, and the older one is over all the same.
    expect(await w.resume(first)).toBe("Another run ships chg-1 now, so this run is not resumed");
    expect(await w.closed(first)).toBe("Another run ships chg-1 now");
  });

  test("a Drop is refused while its run was told it may push", async () => {
    const w = await setUp();
    const { run_id, change } = await w.cast();
    await w.report(run_id);
    await w.run((db) => db.patch(run_id, { landing_asked_at: Date.now() }));
    expect(await refused(w.drop(change.short_id))).toBe("chg-1 is going onto main now; try again in a minute");
    expect([(await w.changes())[0].closed_at, (await w.get(run_id)).status]).toEqual([undefined, "running"]);
  });
});

describe("a press is for the change it names", () => {
  test("R1.4, R2.5, R3.4: a run takes only a press that names its change, once, and none is aimed again", async () => {
    const w = await setUp();
    const now = Date.now();
    const other = await w.change(0, { branch: "codecast/other", task_id: undefined });
    const [unnamed, elsewhere] = [await w.press(0, { created_at: now }), await w.press(0, { created_at: now, change_id: other })];
    const { run_id, change } = await w.cast();
    const taken = async (id: any) => (await w.get(id)).workflow_run_id;
    expect([await taken(unnamed), await taken(elsewhere)]).toEqual([undefined, undefined]);
    await w.stop(run_id);
    const named = await w.press(0, { created_at: now, change_id: change.change_id });
    const { run_id: next } = await w.cast();
    expect([await taken(named), await taken(unnamed), await taken(elsewhere)]).toEqual([next, undefined, undefined]);
    await w.stop(next);
    await w.cast();
    expect(await taken(named)).toBe(next);
  });
});

describe("a change's readers are set when it is made", () => {
  test("R2.2: hiding its session or its task after a Drop moves neither the change nor what was said on it", async () => {
    const w = await setUp();
    const { change } = await w.cast();
    await w.drop(change.short_id);
    await w.show(false);
    await w.showTask(false);
    await w.drain();
    expect(await w.get(change.change_id)).toMatchObject({ workspace: w.teamKey, closed_by: w.ann });
  });

  test("R1.6, R1.8, R2.10, R3.7, R4.3: one made privately is its owner's for good, whatever is shared since", async () => {
    const w = await setUp();
    const own = await w.session(w.ann, { is_private: true, team_visibility: "private" });
    const { change, run_id } = await w.cast({ task_id: undefined, spawner_session: own }, { conversation_id: own, task_id: undefined, task_named: undefined });
    await w.on(async (ctx) => noteOnRun(ctx, await ctx.db.get(run_id), { kind: "blocker", author: "line", text: "The key is in the wrong place" }));
    await w.show(true, own);
    await w.t.mutation(api.codeChanges.dropFromCli, { api_token: w.tokenOf(w.ann), change: change.short_id, note: "For a customer" });
    await w.drain();
    const said = (await w.all("change_notes")).filter((n) => String(n.change_id) === String(change.change_id));
    expect([...new Set([(await w.get(change.change_id)).workspace, (await w.get(run_id)).workspace, ...said.map((n) => n.workspace)])]).toEqual([`user:${w.ann}`]);
    expect(await w.as(w.bob).query(api.codeChanges.list, { team_id: w.team } as any)).toEqual([]);
    // Nor can a task of the team's be put on it.
    expect(await w.link(change.short_id, w.taskRef)).toContain("is in another workspace than chg-1");
  });

  test("R3.8, R2.9, R3.5: no session and no task takes a change from its team or from its owner", async () => {
    const w = await setUp();
    const { change } = await w.cast();
    const theirs = await w.session(w.bob, { is_private: true, team_visibility: "private" });
    await refused(w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.bob), source: "named", change: change.short_id, conversation_id: theirs } as any));
    await w.showTask(false);
    for (const who of [w.ann, w.bob]) expect((await w.as(who).query(api.codeChanges.list, { team_id: w.team } as any)).map((c: any) => c.short_id)).toEqual(["chg-1"]);
  });

  test("R4.5: a private change's log is private from its first line", async () => {
    const w = await setUp();
    const own = await w.session(w.ann, { is_private: true, team_visibility: "private" });
    const { run_id } = await w.cast({ task_id: undefined, spawner_session: own }, { conversation_id: own, task_id: undefined, task_named: undefined });
    expect((await w.get((await w.get(run_id)).primary_conversation_id)).is_private).toBe(true);
  });

  // ct-122747: a run whose repository records no changes took the folder's sharing, and its driver was the team's to read.
  test("a run out of private work keeps its log and its stations private from their first line, change or none; its starter reads them", async () => {
    const w = await setUp();
    await w.run((db) => db.insert("directory_team_mappings", { user_id: w.ann, path_prefix: "/work/app", team_id: w.team, auto_share: true, created_at: 0 }));
    await w.switchTo("off");
    const hidden = { is_private: true, team_visibility: "private" };
    const runOf = async (more: Record<string, unknown>) => {
      const { run_id } = await w.oldCast({ project_path: "/work/app", branch: undefined, ...more });
      const run = await w.get(run_id), log = await w.get(run.primary_conversation_id);
      const hand = await w.t.mutation(api.spawn.createSessionFromCli, { api_token: w.tokenOf(w.ann), prompt: "Review it", project_path: "/work/app", parent_session: String(log._id), workflow_station: true } as any) as any;
      const station = await w.get(hand.conversation_id);
      const reads = (who: any) => w.on(async (ctx) => Promise.all([log, station].map((c) => checkConversationAccess(ctx, who, c).then((level) => level !== "denied"))));
      return { run, sessions: [log, station], mine: await reads(w.ann), team: await reads(w.bob) };
    };
    const task = async (session?: any) => { const id = await w.task(w.ann); if (session) await w.run((db) => db.patch(session, { active_task_id: id })); return { id, ref: await w.ref(id) }; };

    const open = await w.session(w.ann, { is_private: false, team_visibility: "full" }), own = await w.session(w.ann, hidden);
    const shared = await runOf({ task_id: (await task()).ref, spawner_session: open });
    expect([shared.run.change_id, shared.mine, shared.team]).toEqual([undefined, [true, true], [true, true]]);

    const handedOff = await task();
    await w.run((db) => db.insert("task_comments", { task_id: handedOff.id, author: "agent", text: "Handoff: done\nReady", comment_type: "review", conversation_id: own, created_at: 1 } as any));
    const starts = {
      "from a private session": { task_id: (await task()).ref, spawner_session: own },
      "on no task": { task_id: undefined, spawner_session: own },
      "on a task a private session is bound to": { task_id: (await task(await w.session(w.ann, hidden))).ref, spawner_session: open },
      "on a task a private session handed off": { task_id: handedOff.ref, spawner_session: open },
    };
    for (const [how, start] of Object.entries(starts)) {
      const got = await runOf(start);
      expect([how, got.mine, got.team]).toEqual([how, [true, true], [false, false]]);
      for (const c of got.sessions) {
        expect(c).toMatchObject(hidden);
        // The folder's rule, asked again once the path is known, opens neither.
        expect(buildPathRestampUpdate(c, [{ path_prefix: "/work/app", team_id: w.team, auto_share: true } as any], "/work/app")).toBeNull();
      }
      // A run on a task is read where the task is; one on none is its starter's alone.
      expect(got.run.workspace).toBe(start.task_id ? w.teamKey : `user:${w.ann}`);
    }
  });

  test("R4.4, rule 15: a bound task with other readers refuses the start once, in who would read it; its title goes nowhere", async () => {
    const w = await setUp();
    const secret = await w.task(w.ann, { title: "Settle with the customer", workspace: `user:${w.ann}`, team_id: undefined });
    const ref = await w.ref(secret);
    const said = await refused(w.cast({ task_id: undefined }, { task_id: ref, task_named: undefined }));
    expect(said).toBe(`${ref} is read by you alone, and this change would be read by everyone in Acme. Say which you mean: --task ${ref} makes the change where the task is, --task none leaves the task out, and --change chg-N takes a change there is`);
    expect([await w.changes(), await w.all("workflow_runs")]).toEqual([[], []]);
    const { change } = await w.cast({ task_id: undefined }, { task_id: undefined, task_named: undefined });
    expect([(await w.get(change.change_id)).title.includes("Settle"), (await w.get(change.change_id)).task_id]).toEqual([false, undefined]);
  });
});

describe("a task hears of its change and closes by it", () => {
  test("R1.5, R2.7, R3.6: a run's words reach the task only while it is the change's and has its readers", async () => {
    const w = await setUp();
    const { run_id, change } = await w.cast();
    const say = (text: string) => w.on(async (ctx) => noteOnRun(ctx, await ctx.db.get(run_id), { kind: "blocker", author: "line", text }));
    await say("while linked");
    await w.link(change.short_id, null);
    await say("once unlinked");
    await w.link(change.short_id, w.taskRef);
    await w.showTask(false);
    await say("while hidden");
    const heard = (await w.all("task_comments")).filter((c) => c.comment_type === "blocker").map((c) => c.text);
    expect(heard).toEqual(["while linked"]);
    expect((await w.all("change_notes")).filter((n) => n.kind === "blocker").map((n) => n.text)).toEqual(["while linked", "once unlinked", "while hidden"]);
  });

  test("R1.7, R2.8: the task that carries a run holds no word of the change and stays where the change is", async () => {
    const w = await setUp();
    await w.run((db) => db.patch(w.flow, { source: SOURCE.replace("change,branch", "task,branch") }));
    const { run_id, change } = await w.cast({ task_id: undefined }, { task_id: undefined, task_named: undefined, title: "Rotate the leaked key" });
    await w.show(false);
    await w.drain();
    expect(await w.get((await w.get(run_id)).task_id)).toMatchObject({ title: "Run of chg-1", description: "", workspace: w.teamKey, carrier_of: change.change_id });
  });

  test("R2.11, R3.12, R4.6, R4.7: it waits for every open change, whatever the switch says, and a closed pull request holds nothing", async () => {
    const w = await setUp();
    const [one, two] = [await w.cast(), await w.cast({ branch: "codecast/two" })];
    await w.report(two.run_id);
    const pull = await w.pull(8, { head_ref: "codecast/two" });
    await w.onGitHub(pull, "open");
    await w.report(one.run_id);
    await w.switchTo("off");
    await w.landed(one.run_id, SHA("a"));
    await w.drain();
    // The other change is still running, and closing this one's run did not stop it.
    expect([(await w.get(w.taskId)).status, (await w.get(two.run_id)).status]).toEqual(["in_progress", "running"]);
    await w.stop(two.run_id);
    await w.drain();
    expect((await w.get(w.taskId)).status).not.toBe("done");
    await w.onGitHub(pull, "closed");
    await w.drain();
    await w.drain();
    expect((await w.get(w.taskId)).status).toBe("done");
  });
});

describe("a Ship covers what its card showed", () => {
  const [X, Y, Z] = [SHA("1"), SHA("2"), SHA("3")];
  /** The run asks a person at a gate that shows `head`, and they answer. */
  const asks = async (w: W, run: any, head: string, answer: number) => {
    const asked = await w.t.mutation(api.workflow_runs.pauseAtGate, { api_token: w.tokenOf(w.ann), run_id: run, node_id: "build", prompt: "Ship it?", head_sha: head, choices: ["Ship", "Revise", "Drop"].map((label) => ({ key: label[0]!, label: `[${label[0]}] ${label}`, target: "merge" })) }) as any;
    await w.run(async (db) => {
      await db.patch(asked.decision_id, { status: "answered", answer_index: answer, answered_by: { kind: "user", id: w.ann }, resolved_at: Date.now() });
      await db.patch(run, { status: "running" });
    });
    return w.get(asked.decision_id);
  };
  const rebased = (w: W, run: any, from: string, to: string) => w.run((db) => db.patch(run, { station_rebases: [{ from, to, at: Date.now(), attempt: 1 }] }));
  const reviewed = (w: W, run: any, head: string, verdict = "ship") => w.run((db) => db.patch(run, { review_verdict: { node_id: "build", verdict, head_sha: head, at: Date.now(), attempt: 1 } }));
  /** What a direct landing of a commit is told about the person it asked. */
  const ship = (w: W, run: any, head: string) => w.on(async (ctx) => (await mergeProofCore(ctx, w.ann, String(run), head)).ship);

  /** A role behind the run: its standing authority, not a person's word, lands it. */
  const byRole = (w: W, run: any) => w.run(async (db) => db.patch(run, { org_role_id: await db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: w.team, host_user_id: w.ann, name: "App lead", handle: "app", scope: { project_ids: [], plan_ids: [] }, status: "active", created_by: w.ann, created_at: 1, updated_at: 1 }) }));

  /** Observed on main as `sha`, with no review of any run. */
  const lands = async (w: W, run: any, sha: string) => {
    await w.t.mutation(api.orgLineMerge.record, { api_token: w.tokenOf(w.ann), run_id: run, sha, branch: BRANCH, into: "main", observed: true });
    await w.report(run, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
    await w.drain();
    return (await w.get(w.taskId)).status;
  };
  test("rule 19: a person's Ship that covers the landed commit closes the task, and with no such word it goes to review", async () => {
    for (const [ship, sha, status] of [[true, X, "done"], [true, Y, "done"], [true, Z, "in_review"], [false, X, "in_review"]] as const) {
      const w = await setUp();
      const { run_id: run } = await w.cast();
      await w.report(run);
      if (ship) await asks(w, run, X, 0);
      await rebased(w, run, X, Y);
      expect([sha, await lands(w, run, sha)]).toEqual([sha, status]);
    }
  });

  test("a flow that reviews once lands what its session fixed, and closes the task; one that reviews again needs a verdict on the commit", async () => {
    const node = (id: string, over = {}) => ({ id, label: id, shape: "box", type: "command", ...over });
    const edge = (from: string, to: string, condition?: string) => ({ from, to, ...(condition ? { condition } : {}) });
    const nodes = [node("start", { type: "start" }), node("review", { type: "agent", reviewer: true }), node("revise"), node("merge"), node("exit", { type: "exit" })];
    for (const [back, status] of [["merge", "done"], ["review", "in_review"]] as const) {
      const w = await setUp();
      const edges = [edge("start", "review"), edge("review", "merge", "review_verdict = approve"), edge("review", "revise", "review_verdict = changes"), edge("revise", back), edge("merge", "exit")];
      await w.run((db) => db.patch(w.flow, { nodes, edges }));
      const { run_id: run } = await w.cast();
      await w.report(run, { current_node_id: "merge", node_id: "merge" });
      const proof = () => w.on(async (ctx) => { const { review_required, unreviewed } = await mergeProofCore(ctx, w.ann, String(run)); return [review_required, unreviewed]; });
      expect(await proof()).toEqual([true, "no review verdict is recorded on this run"]);
      const said = (verdict: string) => w.run((db) => db.patch(run, { review_verdict: { node_id: "review", verdict, head_sha: Y, at: Date.now(), attempt: 0 } }));
      await said("reject");
      expect((await proof())[0]).toBe(true);
      await said("changes");
      expect(await proof()).toEqual(back === "merge" ? [false, null] : [true, `the reviewer said changes on ${Y.slice(0, 10)}`]);
      await w.t.mutation(api.orgLineMerge.record, { api_token: w.tokenOf(w.ann), run_id: run, sha: X, branch: BRANCH, into: "main", observed: true });
      await w.report(run, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
      await w.drain();
      expect((await w.get(w.taskId)).status).toBe(status);
    }
  });

  test("rule 12: another run of the change lands only the commit the card showed, or a recorded rebase of it", async () => {
    const w = await setUp();
    const { run_id: first } = await w.cast();
    await w.report(first);
    const card = await asks(w, first, X, 0);
    expect(card.shown_head).toBe(X);
    await w.stop(first);
    const { run_id: next } = await w.cast();
    await w.report(next);
    expect(await w.allowed(next, X)).toBe(`ship on earlier run's card ${card.short_id}`);
    expect(await w.allowed(next, Y)).toBe(`No role started this run, its graph did not clear it to land, and the Ship on ${card.short_id} showed ${X.slice(0, 10)}, not ${Y.slice(0, 10)}, so nothing authorizes the merge`);
    await rebased(w, next, X, Y);
    expect(await w.allowed(next, Y)).toBe(`ship on earlier run's card ${card.short_id}`);
    // It asked nobody itself, so a direct landing stands on its own check and review.
    expect(await ship(w, next, Z)).toEqual({ refused: null, shown: null });
  });

  test("rule 12: the run that asked lands what its own review passed after the Ship, and nothing else", async () => {
    const w = await setUp();
    const { run_id: run } = await w.cast();
    await w.report(run);
    const card = await asks(w, run, X, 0);
    await reviewed(w, run, Y);
    expect([await w.allowed(run, Y), await ship(w, run, Y)]).toEqual([`ship on card ${card.short_id}`, { refused: null, shown: null }]);
    await rebased(w, run, Y, Z);
    // The rebase is the runner's word, so git confirms it from the commit the review passed.
    const chain = { refused: null, shown: { head_sha: Y, rebases: [{ from: Y, to: Z }] } };
    expect(await ship(w, run, Z)).toEqual(chain);
    const ask = (more: Record<string, unknown> = {}) => w.on((ctx) => askLandingCore(ctx, w.ann, { run_id: String(run), head_sha: Z, going: true, ...more })).then(({ refused, shown }) => ({ refused, shown }));
    expect(await ask()).toEqual(chain);
    // A role behind the run authorizes the merge and names no card: the last question says it all the same.
    await byRole(w, run);
    expect(await ask()).toEqual(chain);
    expect(await ask({ going: false })).toEqual({ refused: null, shown: null });
    await rebased(w, run, X, Z);
    // Reached from the commit the card showed alone: Land checks that rebase in git.
    expect(await ship(w, run, Z)).toEqual({ refused: null, shown: { head_sha: X, rebases: [{ from: X, to: Z }] } });
    expect((await ship(w, run, SHA("4"))).refused).toBe(`the Ship on ${card.short_id} showed ${X.slice(0, 10)}, not ${SHA("4").slice(0, 10)}`);
  });

  test("rule 12: a card still with its readers holds the landing as a waiting one does, beside an earlier Ship and for a role's run", async () => {
    const w = await setUp();
    const { run_id: first } = await w.cast();
    await w.report(first);
    await asks(w, first, X, 0);
    await w.stop(first);
    const { run_id: next } = await w.cast();
    await w.report(next);
    expect(await w.allowed(next, X)).toContain("ship on earlier run's card");
    const card = await asks(w, next, X, 0);
    await w.run(async (db) => {
      await db.patch(card._id, { status: "checking", answer_index: undefined, answered_by: undefined, resolved_at: undefined });
      await db.patch(next, { status: "paused" });
    });
    const waits = `its card ${card.short_id} is still waiting on a person`;
    expect(await w.allowed(next, X)).toBe(`No role started this run and ${waits}, so nothing authorizes the merge`);
    await byRole(w, next);
    expect(await w.on((ctx) => askLandingCore(ctx, w.ann, { run_id: String(next), head_sha: X, going: true }))).toEqual({ refused: waits, shown: null });
    expect((await w.get(next)).landing_asked_at).toBeUndefined();
  });

  test("rule 12: a later Revise or Drop from a person ends an earlier Ship, for the run that asked and any other", async () => {
    for (const [answer, word] of [[1, "Revise"], [2, "Drop"]] as const) {
      const w = await setUp();
      const { run_id: run } = await w.cast();
      await w.report(run);
      await asks(w, run, X, 0);
      await new Promise((done) => setTimeout(done, 2));
      const no = await asks(w, run, X, answer);
      expect((await ship(w, run, X)).refused).toBe(`a person answered ${word} on ${no.short_id}`);
      expect(await w.allowed(run, X)).toContain("so nothing authorizes the merge");
      await w.stop(run);
      const { run_id: next } = await w.cast();
      await w.report(next);
      expect(await w.allowed(next, X)).toContain(`a person answered ${word} on ${no.short_id}, the change's newest verdict`);
    }
  });

  test("rule 12: a role's Ship on a later card ends neither a person's Revise nor what their Ship showed", async () => {
    for (const [answer, no] of [[1, "a person answered Revise on"], [0, "the Ship on"]] as const) {
      const w = await setUp();
      const { run_id: run } = await w.cast();
      await w.report(run);
      const person = await asks(w, run, X, answer);
      await reviewed(w, run, X);
      await new Promise((done) => setTimeout(done, 2));
      const later = await asks(w, run, Y, 0);
      await w.run((db) => db.patch(later._id, { answered_by: { kind: "role", id: "or-1" } }));
      const refusal = (await ship(w, run, Y)).refused;
      expect(refusal).toStartWith(`${no} ${person.short_id}`);
      expect(await w.on((ctx) => askLandingCore(ctx, w.ann, { run_id: String(run), head_sha: Y, going: true }))).toEqual({ refused: refusal, shown: null });
      // What the run's own review passed after the person's Ship is covered by it, and by no Revise.
      await reviewed(w, run, Y);
      expect((await ship(w, run, Y)).refused).toBe(answer ? refusal : null);
    }
  });

  test("rule 9: the last question marks the run as landing until its station ends, and a dropped change gets no", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run);
    const ask = (going: boolean, who = w.ann, mark?: number) => w.on((ctx) => askLandingCore(ctx, who, { run_id: String(run), head_sha: X, going, mark }));
    const yes = await ask(true);
    expect(yes).toEqual({ refused: null, shown: null, mark: (await w.get(run)).landing_asked_at });
    expect(await refused(w.drop(change.short_id))).toBe("chg-1 is going onto main now; try again in a minute");
    // The push did not go through.
    await ask(false, w.ann, yes.mark);
    expect((await w.get(run)).landing_asked_at).toBeUndefined();
    await ask(true);
    await w.report(run, { node_status: "completed" });
    expect((await w.get(run)).landing_asked_at).toBeUndefined();
    await w.drop(change.short_id);
    expect(await ask(true)).toEqual({ refused: "chg-1 was dropped", shown: null });
    await expect(ask(true, w.eve)).rejects.toThrow("the landing that carries it");
  });

  test("rule 9: a teammate's own merge of the run takes back no mark but its own, whoever asked first", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run);
    await asks(w, run, X, 0);
    // Its reviewer passed that commit and no later one, so the Ship covers no more.
    await reviewed(w, run, X);
    const ask = (who: any, head_sha: string, going: boolean, mark?: number) => w.on((ctx) => askLandingCore(ctx, who, { run_id: String(run), head_sha, going, mark }));
    const marked = async () => (await w.get(run)).landing_asked_at;
    const landing = "chg-1 is going onto main now; try again in a minute";
    const station = await ask(w.ann, X, true);
    // A commit the Ship does not cover, and a take-back that names no mark or another one.
    const no = await ask(w.bob, Z, true);
    expect([no.refused === null, no.mark]).toEqual([false, undefined]);
    await ask(w.bob, Z, false);
    await ask(w.bob, X, false, station.mark! - 1);
    expect(await marked()).toBe(station.mark);
    expect(await refused(w.drop(change.short_id))).toBe(landing);
    // Two landings at once: neither's end is the other's.
    const second = await ask(w.bob, X, true);
    expect([second.refused, second.mark]).toEqual([null, undefined]);
    await ask(w.bob, X, false, second.mark);
    await ask(w.ann, X, false, station.mark);
    expect(await refused(w.drop(change.short_id))).toBe(landing);
    await w.report(run, { node_status: "completed" });
    expect(await marked()).toBeUndefined();
  });

  test("rule 8: whoever may merge a run asks for it whole, its owner or not, with a change or without one", async () => {
    const w = await setUp();
    const ask = (run: any, who: any, going = true, mark?: number) => w.on((ctx) => askLandingCore(ctx, who, { run_id: String(run), head_sha: X, going, mark }));
    await w.switchTo("off");
    const { run_id: plain } = await w.cast();
    await w.report(plain);
    expect([await ask(plain, w.bob), (await w.get(plain)).landing_asked_at]).toEqual([{ refused: null, shown: null }, undefined]);
    await w.stop(plain);
    await w.switchTo("on");
    const { run_id: run, change } = await w.cast({ branch: "codecast/two" });
    await w.report(run);
    // One nobody else reads, for a role: who may use the role merges for it.
    await w.run(async (db) => {
      await db.patch(run, { workspace: `user:${w.ann}` });
      await db.patch(w.sessionId, { org_role_id: await db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: w.team, host_user_id: w.ann, name: "App lead", handle: "app", scope: { project_ids: [], plan_ids: [] }, status: "active", created_by: w.ann, created_at: 1, updated_at: 1 }) });
    });
    const yes = await ask(run, w.bob);
    expect(yes).toEqual({ refused: null, shown: null, mark: (await w.get(run)).landing_asked_at });
    await ask(run, w.bob, false, yes.mark);
    await w.drop(change.short_id);
    expect(await ask(run, w.bob)).toEqual({ refused: `${change.short_id} was dropped`, shown: null });
    await expect(ask(run, w.eve)).rejects.toThrow("Only whoever may merge the run");
  });

  test("rule 10: a run at Merge goes on from its own pull request a person merged, and from nothing else that landed", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run, { current_node_id: "merge", node_id: "merge" });
    const { created_at: attempt } = await w.get(run);
    const pr = (number: number) => ({ repository: REPO, number, first_head_sha: X, head_sha: X, at: 1 });
    await w.run(async (db) => {
      await db.patch(run, { pr: pr(7), ci_verdict: { node_id: "build", green: true, head_sha: X, at: 1, attempt }, review_verdict: { node_id: "build", verdict: "ship", head_sha: X, at: 1, attempt } });
      await db.patch(change.change_id, { pr_number: 7 });
    });
    const clear = (merged_sha?: string) => w.on((ctx) => clearForMergeCore(ctx, w.ann, { run_id: String(run), why: "CI green", head_sha: X, merged_sha })).then(() => null, (error: Error) => error.message);
    await w.on((ctx) => recordChangeLanded(ctx, { repository: REPO, sha: Y, at: Date.now(), team_id: w.team, pr_number: 7, into: "main" }));
    expect(await clear()).toBe("chg-1 has landed, so nothing authorizes the merge");
    expect(await clear(Y)).toBeNull();
    // GitHub names a commit the server has not heard of yet.
    expect(await clear(Z)).toBeNull();
    expect(await w.on((ctx) => checkMergeCore(ctx, w.ann, String(run), X, Y))).toMatchObject({ allowed: true, authorized: { why: expect.stringContaining("cleared by the run's own graph") } });
    // Nothing more of it is pushed.
    expect((await w.on((ctx) => askLandingCore(ctx, w.ann, { run_id: String(run), head_sha: X, going: true }))).refused).toBe("chg-1 has landed");
    await w.t.mutation(api.orgLineMerge.record, { api_token: w.tokenOf(w.ann), run_id: run, sha: Y, branch: BRANCH, into: "main" });
    expect((await w.get(run)).merge).toMatchObject({ sha: Y, into: "main" });
    expect((await w.report(run, { current_node_id: "deploy", node_id: "deploy" })).ended).toBeFalsy();
    await w.report(run, { current_node_id: "merge", node_id: "merge" });
    await w.run((db) => db.patch(run, { pr: pr(8) }));
    expect(await clear(Z)).toBe("chg-1 has landed, so nothing authorizes the merge");
  });

  test("rule 9: a batch's holder asks for each run that waits in its line, and reads nothing of the change", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run);
    const line = (more: Record<string, unknown> = {}) => w.run((db) => db.insert("repo_leases", { workspace: w.teamKey, repository: REPO, token: "t", holder: "the landing of x", holder_user_id: w.eve, holder_run_id: "theirs", acquired_at: Date.now(), expires_at: Date.now() + 60_000, waiters: [{ token: "u", holder: "the landing of y", since: 1, seen_at: 1, run_id: String(run) }], ...more }));
    const ask = () => w.on((ctx) => askLandingCore(ctx, w.eve, { run_id: String(run), head_sha: X, going: true }));
    const lapsed = await line({ expires_at: 1 });
    await expect(ask()).rejects.toThrow("the landing that carries it");
    await w.run((db) => db.delete(lapsed));
    await line();
    expect(await ask()).toEqual({ refused: null, shown: null, mark: (await w.get(run)).landing_asked_at });
    // The holder's steps outlast the run's own visit to its station, so only the holder or time ends that mark.
    await w.report(run, { node_status: "completed" });
    expect(await refused(w.drop(change.short_id))).toBe("chg-1 is going onto main now; try again in a minute");
    await w.run((db) => db.patch(run, { landing_asked_at: Date.now() - LANDING_MARK_MS }));
    await w.drop(change.short_id);
    expect(await ask()).toEqual({ refused: "its change may not land now", shown: null });
  });

  test("rule 9: a landing that asks again renews its own mark, and can still take it back", async () => {
    const w = await setUp();
    const { run_id: run } = await w.cast();
    await w.report(run);
    const ask = (going: boolean, mark?: number) => w.on((ctx) => askLandingCore(ctx, w.ann, { run_id: String(run), head_sha: X, going, mark }));
    const first = await ask(true);
    const again = await ask(true, first.mark);
    expect(again.mark).toBeGreaterThan(first.mark!);
    await ask(false, first.mark);
    expect((await w.get(run)).landing_asked_at).toBe(again.mark);
    await ask(false, again.mark);
    expect((await w.get(run)).landing_asked_at).toBeUndefined();
  });
});

describe("a Drop, a note and a list answer for the change alone", () => {
  test("rule 11: a Drop names the open pull request for its caller to close, and a second one drops nothing more", async () => {
    const w = await setUp();
    const { change } = await w.cast();
    const pull = await w.pull(7, { head_ref: BRANCH });
    await w.run((db) => db.patch(change.change_id, { pr_number: 7 }));
    expect(await w.drop(change.short_id)).toEqual({ short_id: "chg-1", dropped: true, pull_request: { repository: REPO, number: 7 } });
    // Still open: closing it failed, or the person left it. It is named again, and the first Drop stands.
    const { closed_at } = await w.get(change.change_id);
    expect(await w.drop(change.short_id)).toEqual({ short_id: "chg-1", dropped: false, pull_request: { repository: REPO, number: 7 } });
    await w.onGitHub(pull, "closed");
    expect(await w.drop(change.short_id)).toEqual({ short_id: "chg-1", dropped: false, pull_request: null });
    expect((await w.get(change.change_id)).closed_at).toBe(closed_at);
  });

  test("rule 17: the server copies a note to the task, and the caller hears whether it did", async () => {
    const w = await setUp();
    const { run_id, change } = await w.cast();
    const say = async (more: Record<string, unknown>) => (await w.t.mutation(api.codeChanges.noteFromCli, { api_token: w.tokenOf(w.ann), change: change.short_id, ...more } as any)).on_task;
    const heard = async () => (await w.all("task_comments")).filter((c) => /^said/.test(c.text)).map((c) => c.text);
    expect(await say({ kind: "blocker", text: "said by its run", run_id })).toBe(true);
    expect(await say({ kind: "note", text: "said in passing", run_id })).toBe(false);
    expect(await say({ kind: "note", text: "said to its owner", run_id, to_owner: true })).toBe(true);
    expect(await say({ kind: "blocker", text: "said by a session", conversation_id: w.sessionId })).toBe(true);
    await w.link(change.short_id, null);
    expect(await say({ kind: "blocker", text: "said later", run_id })).toBe(false);
    expect(await heard()).toEqual(["said by its run", "said to its owner", "said by a session"]);
    expect((await w.all("change_notes")).filter((n) => /^said/.test(n.text))).toHaveLength(5);
  });

  test("rule 16: a summary its person emptied stays empty, whatever a later start or pull request says", async () => {
    const w = await setUp();
    const { change } = await w.cast({}, { summary: "Written by the start" });
    expect((await w.get(change.change_id)).summary).toBe("Written by the start");
    await w.t.mutation(api.codeChanges.updateFromCli, { api_token: w.tokenOf(w.ann), change: change.short_id, summary: "" });
    await w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), source: "branch", branch: BRANCH, repository: REPO, conversation_id: w.sessionId, summary: "Written again" });
    expect((await w.get(change.change_id)).summary).toBeUndefined();
  });

  test("the list page reads each open change's current run and how far a recent landing got, and only what its reader may", async () => {
    const w = await setUp();
    const { run_id: first } = await w.cast();
    await w.stop(first);
    const { run_id, change } = await w.cast();
    const two = await w.cast({ branch: "codecast/two" });
    await w.report(two.run_id);
    await w.landed(two.run_id, SHA("a"));
    const waiting = await w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), source: "named", title: "By hand", repository: REPO, project_path: "/work/app" });
    const read = (who: any) => w.as(who).query(api.codeChanges.standing, { workspace: w.teamKey });
    const rows = new Map((await read(w.bob)).map((r) => [r.change_id, r]));
    expect(rows.get(String(change.change_id))).toMatchObject({ run: { _id: run_id } });
    expect(rows.get(waiting.change_id)).toEqual({ change_id: waiting.change_id, run: null });
    // Started and with no run yet: who is on it, and no file.
    await w.run((db) => db.patch(waiting.change_id as any, { started_at: 1 }));
    await w.run(async (db) => db.insert("code_change_writers", { change_id: waiting.change_id as any, workspace: w.teamKey, conversation_id: await db.insert("conversations", { user_id: w.ann, team_id: w.team, agent_type: "claude_code", session_id: "hers", started_at: 1, updated_at: 1, message_count: 1, status: "active", is_private: true }), paths: ["a.ts"], path_count: 1, created_at: 1 } as any));
    const seenBy = async (who: any) => (await read(who)).find((r) => r.change_id === waiting.change_id)!.writers;
    expect(await seenBy(w.ann)).toMatchObject([{ state: "idle", paths: [], path_count: 1 }]);
    expect(await seenBy(w.bob)).toEqual([{ private: true }]);
    expect(Object.keys(rows.get(String(two.change.change_id))!)).toEqual(expect.arrayContaining(["reach", "reach_read"]));
    expect(await read(w.eve)).toEqual([]);
  });

  test("rule 1: with nothing recorded and none made, a start that would be refused for its place goes on without a change", async () => {
    const w = await setUp();
    await w.switchTo("off");
    for (const find of [{ source: "branch", branch: "main" }, { source: "pr", pr_number: 99, branch: undefined }, { source: "checkout", checkout_key: "nowhere" }]) {
      const { run_id } = await w.cast({ branch: `codecast/${find.source}`, task_id: await w.ref(await w.task(w.ann)) }, find);
      expect((await w.get(run_id)).change_id).toBeUndefined();
    }
    expect(await w.changes()).toEqual([]);
  });
});
