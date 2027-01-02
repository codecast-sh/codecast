// Every merge codecast makes on GitHub asks whether the change may land, marks the run behind it while it goes, and takes
// the mark back when it does not go through (docs/architecture/changes.md CH10, rules 8 and 9).
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { BRANCH, SHA, world } from "./changeAuthority.testkit";
import { REPO } from "./codeChanges.testkit";
import { mergeAsked } from "./lib/mergeAsked";

const HEAD = SHA("a");

async function setUp() {
  const w = await world();
  const pull = await w.pull(7, { head_ref: BRANCH, head_sha: HEAD });
  const change = await w.change(1, { pr_number: 7 });
  const run = await w.runOn(2, { change_id: change, pr: { repository: REPO, number: 7, first_head_sha: HEAD, head_sha: HEAD, at: 1 } });
  const ref = await w.ref(change);
  const ctx = { runMutation: (fn: any, args: any) => w.t.mutation(fn, args) };
  let merges = 0;
  const merge = (answer: () => any = () => ({ merged: true, sha: SHA("f") }), pr_number = 7) => mergeAsked(ctx, { repository: REPO, pr_number, head_sha: HEAD }, async () => { merges++; return answer(); });
  const later = () => w.t.query(internal.changeMerges.mayMerge, { repository: REPO, pr_number: 7 });
  const mark = async (id = run) => (await w.get(id)).landing_asked_at;
  return { ...w, pullId: pull, change_id: change, runId: run, chg: ref, merge, later, mark, merges: () => merges };
}

describe("a merge codecast makes for a person, an agent or its app", () => {
  test("a dropped change's pull request is not merged, now or by auto-merge", async () => {
    const w = await setUp();
    await w.run((db) => db.patch(w.runId, { status: "failed" }));
    await w.drop(w.chg);
    expect(await w.merge()).toEqual({ merged: false, error: `not merged: ${w.chg} was dropped` });
    expect(await w.later()).toBe(`${w.chg} was dropped`);
    expect(w.merges()).toBe(0);
  });

  test("the run is marked while the merge goes, so a Drop waits, and the mark goes when it does not go through", async () => {
    const w = await setUp();
    const dropped = () => w.drop(w.chg).then(() => null, (e: any) => e.data?.message);
    let meanwhile = null as string | null;
    // GitHub's own refusal keeps its words.
    const blocked = mergeAsked({ runMutation: (fn: any, args: any) => w.t.mutation(fn, args) }, { repository: REPO, pr_number: 7, head_sha: HEAD }, async () => { meanwhile = await dropped(); throw new Error("Head branch was modified"); });
    await expect(blocked).rejects.toThrow("Head branch was modified");
    expect(meanwhile).toBe(`${w.chg} is going onto main now; try again in a minute`);
    expect(await w.mark()).toBeUndefined();
    expect(await w.merge(() => ({ merged: false }))).toEqual({ merged: false });
    expect(await w.mark()).toBeUndefined();
    expect(await w.merge()).toMatchObject({ merged: true });
    expect(await w.mark()).toBeGreaterThan(0);
  });

  test("a mark the run's own station set is moved, and neither of the two takes it away", async () => {
    const w = await setUp();
    await w.run((db) => db.patch(w.runId, { landing_asked_at: 5 }));
    expect(await w.merge(() => ({ merged: false }))).toEqual({ merged: false });
    expect(await w.mark()).toBeGreaterThan(5);
  });

  test("a run that waits on a person's answer to a card that offers Ship is not merged around it", async () => {
    const w = await setUp();
    const card = await w.run((db) => db.insert("session_decisions", { user_id: w.ann, conversation_id: w.sessionId, session_id: "s-card", question: "Ship it?", options: [{ label: "Ship" }, { label: "Drop" }], status: "pending", blocking: true, created_at: 3 }));
    await w.run((db) => db.patch(w.runId, { status: "paused", gate_decision_id: card }));
    for (const status of ["pending", "checking"]) {
      await w.run((db) => db.patch(card, { status }));
      expect((await w.merge()).error).toContain("answer that first");
      expect(await w.later()).toContain("waits on a person's answer");
    }
    expect(w.merges()).toBe(0);
    await w.run((db) => db.patch(card, { status: "answered", answer_index: 0 }));
    expect(await w.merge()).toMatchObject({ merged: true });
  });

  test("a run with no change merges while its card waits, as before changes: the merge itself takes the card back", async () => {
    const w = await setUp();
    await w.pull(8, { head_ref: "old-way", head_sha: HEAD });
    const card = await w.run((db) => db.insert("session_decisions", { user_id: w.ann, conversation_id: w.sessionId, session_id: "s-card", question: "Ship it?", options: [{ label: "Ship" }, { label: "Drop" }], status: "pending", blocking: true, created_at: 3 }));
    await w.runOn(4, { branch: "old-way", pr: { repository: REPO, number: 8, first_head_sha: HEAD, head_sha: HEAD, at: 1 }, status: "paused", gate_decision_id: card });
    expect(await w.t.query(internal.changeMerges.mayMerge, { repository: REPO, pr_number: 8 })).toBeNull();
    expect(await w.merge(undefined, 8)).toMatchObject({ merged: true });
  });

  test("a later run of the change holds the merge while it is live, and one that ended does not", async () => {
    const w = await setUp();
    await w.run((db) => db.patch(w.runId, { status: "failed" }));
    const next = await w.runOn(3, { change_id: w.change_id });
    expect((await w.merge()).error).toBe(`not merged: Another run ships ${w.chg} now`);
    await w.run((db) => db.patch(next, { status: "failed" }));
    expect(await w.merge()).toMatchObject({ merged: true });
    // Nothing is going on for a Drop to wait for.
    expect([await w.mark(), await w.mark(next)]).toEqual([undefined, undefined]);
  });

  test("a second pull request from the branch merges once the run on the closed first one has ended, and never after a Drop", async () => {
    const w = await setUp();
    await w.run(async (db) => { await db.patch(w.pullId, { state: "closed" }); await db.patch(w.change_id, { pr_number: 9 }); });
    await w.pull(9, { head_ref: BRANCH, head_sha: HEAD });
    expect((await w.merge(undefined, 9)).error).toBe(`not merged: ${w.chg} is pull request #9, and this run's is #7`);
    await w.run((db) => db.patch(w.runId, { status: "failed" }));
    expect(await w.merge(undefined, 9)).toMatchObject({ merged: true });
    await w.drop(w.chg);
    expect(await w.merge(undefined, 9)).toEqual({ merged: false, error: `not merged: ${w.chg} was dropped` });
  });

  test("a pull request with no change and no run merges as it always did", async () => {
    const w = await setUp();
    await w.pull(8, { head_ref: "dependabot/npm" });
    expect(await w.merge(undefined, 8)).toMatchObject({ merged: true });
  });
});

test("a Ship pressed in a tab an agent drives is no person's approval", async () => {
  const w = await setUp();
  await w.gate();
  const press = (agent_tab?: boolean) => w.t.withIdentity({ subject: `${w.ann}|session` }).mutation(api.changeApprovals.recordPress, { conversation_id: w.sessionId, files: ["a.ts"], ...(agent_tab ? { agent_tab } : {}) });
  const presses = async () => (await w.run((db) => db.query("change_approvals").collect())).length;
  await expect(press(true)).rejects.toThrow("Answer it in a tab of your own.");
  expect(await presses()).toBe(0);
  await press();
  expect(await presses()).toBe(1);
});
