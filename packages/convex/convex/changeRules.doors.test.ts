// What the doors to the default branch hold to when a run asked nobody itself, when a merge is under way while the run
// moves on, and whose pull request a run may land (docs/architecture/changes.md CH10, rules 8, 9 and 12).
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { SHA } from "./changeAuthority.testkit";
import { BRANCH, refused, setUp, type W } from "./changeRules.testkit";
import { REPO } from "./codeChanges.testkit";
import { LANDING_MARK_MS } from "./lib/changeGate";
import { recordBranchHead } from "./lib/codeChangeLanded";
import { mergeAsked } from "./lib/mergeAsked";
import { askLandingCore, mergeProofCore } from "./orgLineMerge";

const [X, Y, Z] = [SHA("1"), SHA("2"), SHA("3")];
const [SHIP, REVISE] = [0, 1];
const UNDER_WAY = "going onto main";

/** A person's answer to the run's card, which showed `head`. */
const answer = async (w: W, run: any, head: string, n: number) => {
  const asked = await w.t.mutation(api.workflow_runs.pauseAtGate, { api_token: w.tokenOf(w.ann), run_id: run, node_id: "build", prompt: "Ship it?", head_sha: head, choices: ["Ship", "Revise", "Drop"].map((label) => ({ key: label[0]!, label: `[${label[0]}] ${label}`, target: "merge" })) }) as any;
  await w.run(async (db) => {
    await db.patch(asked.decision_id, { status: "answered", answer_index: n, answered_by: { kind: "user", id: w.ann }, resolved_at: Date.now() });
    await db.patch(run, { status: "running" });
  });
};
const ask = (w: W, run: any, head: string, more: Record<string, unknown> = {}, who: any = w.ann) => w.on((ctx) => askLandingCore(ctx, who, { run_id: String(run), head_sha: head, going: true, ...more }));
const runPr = (w: W, run: any, number: number, head: string) => w.t.mutation(api.orgLineMerge.recordRunPr, { api_token: w.tokenOf(w.ann), run_id: run, repository: REPO, number, head_sha: head } as any);
const door = async (w: W, head: string, more: Record<string, unknown> = {}) => (await w.t.mutation(internal.changeMerges.askMerge, { repository: REPO, pr_number: 7, head_sha: head, ...more })).refused;
const auto = (w: W) => w.t.query(internal.changeMerges.mayMerge, { repository: REPO, pr_number: 7 });
const passed = (w: W, run: any, head: string) => w.run((db) => db.patch(run, { review_verdict: { node_id: "review", verdict: "ship", head_sha: head, at: Date.now(), attempt: 0 } }));
const dropped = (w: W, change: any) => refused(w.drop(change.short_id));
const node = (id: string, over = {}) => ({ id, label: id, shape: "box", type: "command", ...over });
const edge = (from: string, to: string, condition?: string) => ({ from, to, ...(condition ? { condition } : {}) });
const withReviewer = (w: W) => w.run((db) => db.patch(w.flow, {
  nodes: [node("start", { type: "start" }), node("build"), node("review", { type: "agent", reviewer: true }), node("merge"), node("exit", { type: "exit" })],
  edges: [edge("start", "build"), edge("build", "review"), edge("review", "merge", "review_verdict = approve"), edge("merge", "exit")],
}));

/** A run whose pull request stands at X, answered `n` there, and a second run of the change that asked nobody. */
const answeredThenAgain = async (n: number) => {
  const w = await setUp(); await withReviewer(w);
  const { run_id: first } = await w.cast();
  await w.report(first);
  await w.pull(7, { head_ref: BRANCH, head_sha: X }); await runPr(w, first, 7, X);
  await answer(w, first, X, n);
  await w.stop(first);
  const { run_id: next } = await w.cast();
  await w.report(next);
  return { w, first, next };
};

describe("rule 12: what a person answered holds for the next run, which asked nobody", () => {
  test("the commit a person sent back lands nowhere, reviewed again or rebased", async () => {
    const { w, next } = await answeredThenAgain(REVISE);
    expect((await ask(w, next, X)).refused).toContain("answered Revise on");
    expect((await w.on((ctx) => mergeProofCore(ctx, w.ann, String(next), X))).ship.refused).toContain("Revise");
    await passed(w, next, X);
    expect((await ask(w, next, X)).refused).toContain("Revise");
    await runPr(w, next, 7, X);
    expect(await door(w, X)).toContain("Revise");
    await w.t.mutation(api.orgLineMerge.recordStationRebase, { api_token: w.tokenOf(w.ann), run_id: next, from: X, to: Y });
    expect((await ask(w, next, Y)).refused).toContain("Revise");
    // Their own press on Merge is their newest word.
    expect(await door(w, X, { pressed: true })).toBeNull();
  });

  test("their own Ship press since the Revise is their newer word; an older, a revoked or another person's press is not", async () => {
    const pressed = async (over: (w: W) => Record<string, unknown>) => {
      const { w, next } = await answeredThenAgain(REVISE);
      await runPr(w, next, 7, X);
      const { change_id } = await w.get(next);
      await w.run((db) => db.insert("change_approvals", { repository: REPO, files: [], user_id: w.ann, source: "ship_press", change_id, created_at: Date.now() + 1000, ...over(w) } as any));
      return [(await ask(w, next, X)).refused, await door(w, X)];
    };
    expect(await pressed(() => ({}))).toEqual([null, null]);
    for (const over of [() => ({ created_at: 1 }), () => ({ revoked_at: 2 }), (w: W) => ({ user_id: w.bob })]) {
      for (const no of await pressed(over)) expect(no).toContain("Revise");
    }
  });

  test("new work after a Revise lands directly, and through its pull request once its review passed it", async () => {
    const { w, next } = await answeredThenAgain(REVISE);
    expect((await ask(w, next, Z)).refused).toBeNull();
    await runPr(w, next, 7, Z);
    expect(await door(w, Z)).toContain("Revise");
    await passed(w, next, Z);
    expect(await door(w, Z)).toBeNull();
  });

  test("a run that stopped before its review leaves the pull request held to the answer, now and for auto-merge", async () => {
    for (const n of [REVISE, SHIP]) {
      const { w, next } = await answeredThenAgain(n);
      await w.stop(next);
      expect(await door(w, n === SHIP ? Y : X)).toContain(n === SHIP ? "the Ship on" : "Revise");
      // Auto-merge asks about the pull request's own head.
      if (n === SHIP) expect(await auto(w)).toBeNull(); else expect(await auto(w)).toContain("Revise");
    }
  });

  test("a Ship covers no later commit while the flow's reviewer is silent, wherever the run stands", async () => {
    for (const at of ["build", "merge"]) {
      const w = await setUp(); await withReviewer(w);
      const { run_id: run } = await w.cast();
      await w.report(run);
      await w.pull(7, { head_ref: BRANCH, head_sha: X }); await runPr(w, run, 7, X);
      await answer(w, run, X, SHIP);
      await w.report(run, { current_node_id: at, node_id: at });
      expect(await door(w, Y)).toContain("the Ship on");
      expect((await ask(w, run, Y)).refused).toContain("the Ship on");
      expect((await ask(w, run, X)).refused).toBeNull();
    }
  });
});

describe("rule 9: a Drop waits for a merge under way whatever the run does meanwhile", () => {
  test("a merge on GitHub, while the run's station ends", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run);
    await w.pull(7, { head_ref: BRANCH, head_sha: X }); await runPr(w, run, 7, X);
    const ctx = { runMutation: (fn: any, args: any) => w.t.mutation(fn, args) };
    const merge = (answers: () => any) => mergeAsked(ctx, { repository: REPO, pr_number: 7, head_sha: X }, async () => {
      await w.report(run, { node_status: "completed" });
      expect(await dropped(w, change)).toContain(UNDER_WAY);
      return answers();
    });
    expect((await merge(() => ({ merged: true, sha: SHA("f") }))).merged).toBe(true);
    // One that did not go through holds nothing.
    await w.run((db) => db.patch(run, { landing_asked_at: undefined, landing_carried: undefined }));
    expect((await merge(() => ({ merged: false }))).merged).toBe(false);
    expect(await dropped(w, change)).toBeNull();
  });

  test("a teammate's line merge, while the run's own station ends", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run);
    const { mark } = await ask(w, run, X, {}, w.bob);
    // The run's own station asks as well, and ends.
    await ask(w, run, X);
    await w.report(run, { node_status: "completed" });
    expect(mark).toBeGreaterThan(0);
    expect(await dropped(w, change)).toContain(UNDER_WAY);
  });

  test("a teammate's own merge of the run takes back no mark but its own, whoever asked first", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run);
    await answer(w, run, X, SHIP);
    // Its reviewer passed that commit and no later one, so the Ship covers no more.
    await passed(w, run, X);
    const marked = async () => (await w.get(run)).landing_asked_at;
    const station = await ask(w, run, X, { going: true }, w.ann);
    // A commit the Ship does not cover, and a take-back that names no mark or another one.
    const no = await ask(w, run, Z, { going: true }, w.bob);
    expect([no.refused === null, no.mark]).toEqual([false, undefined]);
    await ask(w, run, Z, { going: false }, w.bob);
    await ask(w, run, X, { going: false, mark: station.mark! - 1 }, w.bob);
    expect(await marked()).toBe(station.mark);
    expect(await dropped(w, change)).toContain(UNDER_WAY);
    // Two landings at once: neither's end is the other's.
    const second = await ask(w, run, X, { going: true }, w.bob);
    expect([second.refused, second.mark]).toEqual([null, undefined]);
    await ask(w, run, X, { going: false, mark: second.mark }, w.bob);
    await ask(w, run, X, { going: false, mark: station.mark }, w.ann);
    expect(await dropped(w, change)).toContain(UNDER_WAY);
    // The station's end says nothing of the teammate's push, which holds a Drop for ten minutes after its yes.
    await w.report(run, { node_status: "completed" });
    expect(await dropped(w, change)).toContain(UNDER_WAY);
    const asked = (await marked())!;
    await w.run((db) => db.patch(run, { landing_asked_at: asked - LANDING_MARK_MS }));
    expect(await dropped(w, change)).toBeNull();
  });

  test("the run's own ask ends with its station", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run);
    await ask(w, run, X);
    expect(await dropped(w, change)).toContain(UNDER_WAY);
    await w.report(run, { node_status: "completed" });
    expect(await dropped(w, change)).toBeNull();
  });

  test("a run stopped during its push and resumed, until ten minutes after the yes", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run, { current_node_id: "merge", node_id: "merge" });
    await ask(w, run, X);
    await w.as(w.ann).mutation((api.workflow_runs as any).cancel, { id: run });
    expect(await dropped(w, change)).toContain(UNDER_WAY);
    expect(await w.resume(run, "merge")).toBeNull();
    await w.report(run, { current_node_id: "merge", node_id: "merge", node_status: "completed" });
    expect(await dropped(w, change)).toContain(UNDER_WAY);
    await w.run(async (db) => db.patch(run, { landing_asked_at: Date.now() - LANDING_MARK_MS }));
    expect(await dropped(w, change)).toBeNull();
  });
});

describe("rule 8: a run lands its change's own pull request", () => {
  test("not another branch's, also before the change has one", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast();
    await w.report(run);
    await w.pull(9, { head_ref: "someone-else", head_sha: Y });
    await runPr(w, run, 9, Y).catch(() => null);
    expect((await ask(w, run, Y)).refused).toBe(`${change.short_id} is on ${BRANCH}, and pull request #9 is from someone-else`);
    expect(await w.closed(run)).toContain("#9");
    expect((await w.changeOf(run)).landed_at).toBeUndefined();
  });
});

describe("a start", () => {
  test("an older push heard after it does not move back the head it said", async () => {
    const w = await setUp();
    await w.run((db) => db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", account_id: 1, team_id: w.team, repository_selection: "all", created_at: 1, updated_at: 1 }));
    const { change } = await w.cast({}, { head_sha: Y });
    const push = (after: string, at: number) => w.on((ctx) => recordBranchHead(ctx, { ref: `refs/heads/${BRANCH}`, after, commits: 1, repository: REPO, at }));
    await push(X, Date.now() - 60_000);
    expect((await w.get(change.change_id)).head_sha).toBe(Y);
    await push(Z, Date.now() + 1);
    expect((await w.get(change.change_id)).head_sha).toBe(Z);
  });

  test("with recording on for its repository alone, one that names what is not its own is refused as anywhere", async () => {
    const w = await setUp();
    const start = async () => refused(w.create({ task_id: w.taskRef, repository: REPO, find: { source: "session", conversation_id: await w.session(w.bob) } }));
    const everywhere = await start();
    expect(everywhere).not.toBeNull();
    await w.switchTo(REPO);
    expect(await start()).toBe(everywhere);
    await w.switchTo("other/place");
    expect(await start()).toBeNull();
  });
});

describe("rule 14: why a private session's run stopped", () => {
  const stop = async (w: W, run: any, fail_reason: string) => { await w.report(run); await w.report(run, { node_status: "failed", run_status: "failed", session_id: "s-review", result_preview: "SECRET", fail_reason }); };
  const reads = async (w: W, who: any, change: any) => {
    const page = await w.as(who).query(api.codeChanges.get, { ref: change.short_id }) as any;
    const lists = await Promise.all([["list", { workspace: w.teamKey }], ["standing", { workspace: w.teamKey }], ["forTask", { task: w.taskRef }], ["forConversation", { conversation_id: String(w.sessionId) }]].map(([name, args]) => w.as(who).query((api.codeChanges as any)[name as string], args as any)));
    return { reason: page.runs[0].fail_reason, secret: JSON.stringify([page, lists]).includes("SECRET") };
  };
  test("its own person reads the words, a teammate only what codecast says of the stop", async () => {
    const w = await setUp(); await w.show(false);
    const { run_id: run, change } = await w.cast();
    await stop(w, run, "Stopped: The reviewer rejected the change. SECRET");
    expect(await reads(w, w.ann, change)).toMatchObject({ secret: true });
    expect(await reads(w, w.bob, change)).toEqual({ reason: undefined, secret: false });
    await w.run((db) => db.patch(run, { fail_reason: "Cancelled by user (session jx7abcd): SECRET" }));
    expect(await reads(w, w.bob, change)).toEqual({ reason: "Cancelled by user (session)", secret: false });
  });
});
