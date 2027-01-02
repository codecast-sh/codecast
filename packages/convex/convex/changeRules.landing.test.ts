// Rules 8, 9, 11 and 12 through the real functions (docs/architecture/changes.md CH10): nothing lands without the yes it needs, and no Drop meets a push under way.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { REPO } from "./codeChanges.testkit";
import { SHA } from "./changeAuthority.testkit";
import { askLandingCore, checkMergeCore, clearForMergeCore, mergeProofCore } from "./orgLineMerge";
import { cancelCore } from "./workflow_runs";
import { BRANCH, refused, setUp, type W } from "./changeRules.testkit";

const [X, Y, Z] = [SHA("1"), SHA("2"), SHA("3")];
const asks = async (w: W, run: any, head: string, answer: number) => {
  const asked = await w.t.mutation(api.workflow_runs.pauseAtGate, { api_token: w.tokenOf(w.ann), run_id: run, node_id: "build", prompt: "Ship it?", head_sha: head, choices: ["Ship", "Revise", "Drop"].map((label) => ({ key: label[0]!, label: `[${label[0]}] ${label}`, target: "merge" })) }) as any;
  await w.run(async (db) => {
    await db.patch(asked.decision_id, { status: "answered", answer_index: answer, answered_by: { kind: "user", id: w.ann }, resolved_at: Date.now() });
    await db.patch(run, { status: "running" });
  });
  return w.get(asked.decision_id);
};
const ask = (w: W, run: any, head: string, more: Record<string, unknown> = {}, who: any = w.ann) => w.on((ctx) => askLandingCore(ctx, who, { run_id: String(run), head_sha: head, going: true, ...more }));
const start = async (w: W, more: Record<string, unknown> = {}) => { const s = await w.cast(more); await w.report(s.run_id); return s; };
const node = (id: string, over = {}) => ({ id, label: id, shape: "box", type: "command", ...over });
const edge = (from: string, to: string, condition?: string) => ({ from, to, ...(condition ? { condition } : {}) });
/** start, review, ci, merge, exit: every landing needs the reviewer's verdict on what lands. */
const reviewed = async (w: W) => w.run((db) => db.patch(w.flow, {
  nodes: [node("start", { type: "start" }), node("review", { type: "agent", reviewer: true }), node("revise"), node("build"), node("merge"), node("exit", { type: "exit" })],
  edges: [edge("start", "review"), edge("review", "build", "review_verdict = approve"), edge("review", "revise", "review_verdict = changes"), edge("revise", "review"), edge("build", "merge"), edge("merge", "exit")],
}));

describe("a commit pushed after a person's Ship", () => {
  test("in a flow whose reviewer never spoke, the asking run may not land another commit", async () => {
    const w = await setUp(); await reviewed(w);
    const { run_id: run } = await start(w);
    await asks(w, run, X, 0);
    const said = { ask: (await ask(w, run, Y)).refused, allowed: await w.allowed(run, Y), proof: await w.on(async (ctx) => { const p = await mergeProofCore(ctx, w.ann, String(run), Y); return [p.closed, p.ship.refused, p.review_required, p.unreviewed]; }) };
    expect(said.ask).not.toBeNull();
  });
  test("with a review of the shown commit alone, the asking run may not land another", async () => {
    const w = await setUp(); await reviewed(w);
    const { run_id: run } = await start(w);
    await w.run((db) => db.patch(run, { review_verdict: { node_id: "review", verdict: "ship", head_sha: X, at: Date.now(), attempt: 0 } }));
    await asks(w, run, X, 0);
    expect((await ask(w, run, Y)).refused).not.toBeNull();
  });
  test("an old cast names no commit: a run that moved on is not authorized by the Ship on the old one", async () => {
    const w = await setUp(); await reviewed(w);
    const { run_id: run } = await start(w);
    await w.run((db) => db.patch(run, { review_verdict: { node_id: "review", verdict: "ship", head_sha: X, at: 5, attempt: 0 } }));
    await asks(w, run, X, 0);
    await w.run((db) => db.patch(run, { ci_verdict: { node_id: "build", green: true, head_sha: Y, at: Date.now(), attempt: 0 } }));
    const said = await w.on((ctx) => checkMergeCore(ctx, w.ann, String(run))).then((r: any) => r.authorized?.why ?? "allowed", (e) => `refused ${e.message}`);
    expect(said).toStartWith("refused");
  });
});

describe("the pull request door", () => {
  const world = async () => {
    const w = await setUp();
    const { run_id: run, change } = await start(w);
    await w.pull(7, { head_ref: BRANCH, head_sha: X });
    await w.t.mutation(api.orgLineMerge.recordRunPr, { api_token: w.tokenOf(w.ann), run_id: run, repository: REPO, number: 7, head_sha: X } as any);
    return { w, run, change };
  };
  const merge = (w: W, head: string) => w.t.mutation(internal.changeMerges.askMerge, { repository: REPO, pr_number: 7, head_sha: head });
  test("after a person's Revise the pull request may not merge", async () => {
    const { w, run } = await world();
    await asks(w, run, X, 1);
    expect((await ask(w, run, X)).refused).toContain("Revise");
    expect((await merge(w, X)).refused).not.toBeNull();
  });
  test("after a person's Drop answer on the card", async () => {
    const { w, run } = await world();
    await asks(w, run, X, 2);
    expect((await merge(w, X)).refused).not.toBeNull();
  });
  test("a commit the Ship did not show may not merge, once the review stood on the shown one", async () => {
    const { w, run } = await world();
    await w.run((db) => db.patch(run, { review_verdict: { node_id: "build", verdict: "ship", head_sha: X, at: Date.now(), attempt: 0 } }));
    await asks(w, run, X, 0);
    expect((await ask(w, run, Y)).refused).not.toBeNull();
    expect((await merge(w, Y)).refused).not.toBeNull();
  });
  test("a dropped change's pull request may not merge", async () => {
    const { w, change } = await world();
    await w.drop(change.short_id);
    expect((await merge(w, X)).refused).toContain("dropped");
  });
});

describe("a stale clearance", () => {
  test("a run cleared on one commit is not authorized for the next", async () => {
    const w = await setUp(); await reviewed(w);
    const { run_id: run } = await start(w);
    await w.report(run, { current_node_id: "merge", node_id: "merge" });
    const row = await w.get(run); const attempt = row.visits_reset_at ?? row.created_at;
    await w.run((db) => db.patch(run, { ci_verdict: { node_id: "build", green: true, head_sha: X, at: Date.now(), attempt }, review_verdict: { node_id: "review", verdict: "ship", head_sha: X, at: Date.now(), attempt } }));
    await w.on((ctx) => clearForMergeCore(ctx, w.ann, { run_id: String(run), why: "ci and review", head_sha: X }));
    expect(await w.allowed(run, X)).toContain("cleared by");
    expect(await w.allowed(run, Y)).toContain("nothing authorizes");
  });
});

describe("a Drop during a landing", () => {
  test("a run cancelled after its push was allowed still holds off a Drop", async () => {
    const w = await setUp();
    const { run_id: run, change } = await start(w);
    expect((await ask(w, run, X)).refused).toBeNull();
    expect(await refused(w.drop(change.short_id))).toContain("going onto main");
    await w.on(async (ctx) => cancelCore(ctx, await ctx.db.get(run)));
    expect(await refused(w.drop(change.short_id))).toContain("going onto main");
  });
  test("and through its public door, `cast workflow cancel`", async () => {
    const w = await setUp();
    const { run_id: run, change } = await start(w);
    await ask(w, run, X);
    const c = await refused(w.as(w.ann).mutation((api.workflow_runs as any).cancel, { id: run }));
    const d = await refused(w.drop(change.short_id));
    await w.t.mutation(api.orgLineMerge.record, { api_token: w.tokenOf(w.ann), run_id: run, sha: X, branch: BRANCH, into: "main", observed: true } as any);
    const ch = (await w.changes())[0];
    expect(d).not.toBeNull();
  });
  test("a run cancelled during its push does not let a second run of the change land beside it", async () => {
    const w = await setUp();
    const { run_id: a } = await start(w);
    expect((await ask(w, a, X)).refused).toBeNull();
    await w.as(w.ann).mutation((api.workflow_runs as any).cancel, { id: a });
    const second = await w.cast().then(async (r) => { await w.report(r.run_id); return (await ask(w, r.run_id, Y)).refused ?? "allowed"; }, (e) => `start refused: ${e.data?.message ?? e.message}`);
    expect(second).not.toBe("allowed");
  });
  test("a second landing call is answered, gets no mark, and cannot end the first", async () => {
    const w = await setUp();
    const { run_id: run, change } = await start(w);
    const one = await ask(w, run, X), two = await ask(w, run, X);
    expect(one.mark).toBeDefined(); expect(two.mark).toBeUndefined();
    await ask(w, run, X, { going: false, mark: one.mark });
    expect(await refused(w.drop(change.short_id))).toContain("going onto main");
  });
  test("record told twice counts one landing", async () => {
    const w = await setUp();
    const { run_id: run } = await start(w);
    await w.landed(run, X, false); const a = (await w.changes())[0];
    await w.landed(run, X, false); const b = (await w.changes())[0];
    expect([b.landed_at, b.landed_shas]).toEqual([a.landed_at, a.landed_shas]);
  });
});

describe("who asks", () => {
  test("a stranger may not ask to land", async () => {
    const w = await setUp();
    const { run_id: run } = await start(w);
    await expect(ask(w, run, X, {}, w.eve)).rejects.toThrow();
  });
  test("an older run whose change went to another run lands nothing", async () => {
    const w = await setUp();
    const { run_id: a } = await start(w);
    await asks(w, a, X, 0);
    await w.stop(a);
    const { run_id: b } = await start(w);
    await w.run((db) => db.patch(a, { status: "running" }));
    expect((await ask(w, a, X)).refused).toContain("Another run");
    expect((await ask(w, b, X)).refused).toBeNull();
  });
});
