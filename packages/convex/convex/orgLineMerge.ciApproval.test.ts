// Jason, 2026-12-13: an approval carries through every change that is not substantial, and no CI fix changes what was
// approved. A person's Ship on a CI-edit card of the task holds across rounds and runs (lib/ciApproval.ts), read by the
// Verdicts station through the merge proof and by the Merge station's clearance.
import { describe, expect, test } from "bun:test";
import { clearForMergeCore, mergeProofCore, recordCiVerdictCore } from "./orgLineMerge";
import { DAY, HEAD, HOST, NOW, card, solo } from "./orgLineMerge.testkit";

const WORKFLOW = ".github/workflows/ci.yml";
const clear = (ctx: any) => clearForMergeCore(ctx, HOST as any, { run_id: "workflow_runs_1", why: "CI green and the review said ship", head_sha: HEAD }, NOW + 1);
// Run 0 of the task asked the CI card (stamped at the answer with the CI files it edited) and a person shipped it.
// Run 1 is a new run of the same task, whose CI verdict in this attempt names the CI files it edits now.
function approved(files: string[] = [WORKFLOW], stamp: Record<string, any> = { head_sha: "9".repeat(40), files: [WORKFLOW] }) {
  const s = solo();
  s.tables.workflow_runs.push({ _id: "workflow_runs_0", user_id: HOST, task_id: "tasks_1", workflow_id: "workflows_change", status: "failed", created_at: NOW - 2 * DAY, node_statuses: [] });
  s.tables.session_decisions.push(card("sd_1", { workflow_run_id: "workflow_runs_0", resolved_at: NOW - DAY, ci_edit: stamp }));
  Object.assign(s.run().ci_verdict, { ci_changed: true, ci_files: files });
  return s;
}
const held = async (s: ReturnType<typeof solo>) => (await mergeProofCore(s.ctx, HOST as any, "workflow_runs_1")).ci_held;
const refusal = "this change edits CI; a person must answer Ship on this run's card";

describe("a person's approval of a CI edit holds until the change merges", () => {
  test("(a) a new run of the task with the same CI edit merges with no card", async () => {
    const s = approved();
    expect(await held(s)).toEqual({ held: true, card: "sd-1", head_sha: "9".repeat(40), why: "A person let this task's edit to CI merge at sd-1, and the change edits no CI file it did not then." });
    expect(await clear(s.ctx)).toMatchObject({ node_id: "intent_gate" });
  });

  test("(b) a review fix that edits the same CI files differently, on a new head, still merges", async () => {
    // The approval was this run's own card, in this attempt; the fix round pushed another head over the same CI file.
    const s = approved();
    s.tables.session_decisions[0].workflow_run_id = "workflow_runs_1";
    s.run().ci_verdict.head_sha = HEAD;
    expect((await held(s)).held).toBe(true);
    expect(await clear(s.ctx)).toMatchObject({ node_id: "intent_gate" });
    // Editing fewer of the approved CI files is no new question either.
    const fewer = approved([WORKFLOW], { head_sha: "9".repeat(40), files: [WORKFLOW, ".codecast/deploy.toml"] });
    expect((await held(fewer)).held).toBe(true);
  });

  test("(c) a change that now edits a CI file the approved one did not asks again, naming it", async () => {
    const s = approved([WORKFLOW, ".github/workflows/release.yml"]);
    expect(await held(s)).toEqual({ held: false, card: "sd-1", head_sha: "9".repeat(40), grown: [".github/workflows/release.yml"],
      why: "The approval at sd-1 does not hold: the change now edits .github/workflows/release.yml, which the change it approved did not." });
    await expect(clear(s.ctx)).rejects.toThrow(refusal);
  });

  test("(d) a Revise on the task after the approval asks again; so does a Drop or a dismissal", async () => {
    const revised = approved();
    revised.tables.session_decisions.push(card("sd_2", { workflow_run_id: "workflow_runs_1", answer_index: 1, resolved_at: NOW - 10 }));
    expect(await held(revised)).toMatchObject({ held: false, card: "sd-1", why: "The approval at sd-1 does not hold: a person answered Revise on sd-2 after it." });
    await expect(clear(revised.ctx)).rejects.toThrow(refusal);
    const dropped = approved();
    dropped.tables.session_decisions.push(card("sd_2", { workflow_run_id: "workflow_runs_1", answer_index: 2, resolved_at: NOW - 10 }));
    expect((await held(dropped)).why).toContain("answered Drop on sd-2");
    const dismissed = approved();
    dismissed.tables.session_decisions.push(card("sd_2", { workflow_run_id: "workflow_runs_1", status: "dismissed", answer_index: undefined, answered_by: undefined, resolved_by: HOST, resolved_at: NOW - 10 }));
    expect((await held(dismissed)).why).toContain("a person dismissed sd-2 after it");
    // A Revise from before the approval is history the approval answered.
    const before = approved();
    before.tables.session_decisions.push(card("sd_0", { workflow_run_id: "workflow_runs_0", answer_index: 1, resolved_at: NOW - 2 * DAY }));
    expect((await held(before)).held).toBe(true);
    // A newer Ship on a later CI card is the approval read, with its own CI files.
    const again = approved([WORKFLOW, ".github/workflows/release.yml"]);
    again.tables.session_decisions.push(card("sd_3", { workflow_run_id: "workflow_runs_1", resolved_at: NOW - 5, ci_edit: { head_sha: HEAD, files: [WORKFLOW, ".github/workflows/release.yml"] } }));
    expect(await held(again)).toMatchObject({ held: true, card: "sd-3" });
  });

  test("(e) once a change of the task merged after the approval, a second change editing the same CI file asks again", async () => {
    const s = approved();
    s.tables.workflow_runs[1].merge = { sha: "m".repeat(40), branch: "codecast/ct-7", into: "main", at: NOW - DAY + 5 };
    expect(await held(s)).toMatchObject({ held: false, why: "The approval at sd-1 does not hold: a change of this task merged since, and an approval covers only the change it was given on." });
    await expect(clear(s.ctx)).rejects.toThrow(refusal);
    // A run whose Merged station completed counts the same, and a merge from before the approval does not.
    const landed = approved();
    landed.tables.workflow_runs[1].node_statuses = [{ node_id: "landed", status: "completed", completed_at: NOW - DAY + 5 }];
    expect((await held(landed)).held).toBe(false);
    const earlier = approved();
    earlier.tables.workflow_runs[1].merge = { sha: "m".repeat(40), branch: "codecast/ct-7", into: "main", at: NOW - 2 * DAY };
    expect((await held(earlier)).held).toBe(true);
  });

  test("(f) what the server cannot read asks: no CI file list on this head, an approval with no file list, no approval at all", async () => {
    const unlisted = approved();
    delete unlisted.run().ci_verdict.ci_files;
    expect(await held(unlisted)).toEqual({ held: false, why: "The server holds no list of the CI files this change edits, so no earlier approval can stand for it." });
    const stale = approved();
    stale.run().ci_verdict.attempt = NOW - 1;
    expect((await held(stale)).held).toBe(false);
    const unstamped = approved([WORKFLOW], { head_sha: "9".repeat(40) });
    expect(await held(unstamped)).toMatchObject({ held: false, why: "The approval at sd-1 does not hold: which CI files it approved could not be read." });
    await expect(clear(unstamped.ctx)).rejects.toThrow(refusal);
    // A Ship on a card no answer stamped as a CI edit is no approval of one; a role's Ship is no person's.
    const plain = approved();
    delete plain.tables.session_decisions[0].ci_edit;
    expect(await held(plain)).toEqual({ held: false, why: "No person has let a CI edit of this task merge." });
    const role = approved();
    role.tables.session_decisions[0].answered_by = { kind: "role", id: "or-1" };
    expect((await held(role)).held).toBe(false);
    // Nor is one from a person the card did not ask.
    const outside = approved();
    Object.assign(outside.tables.session_decisions[0], { answered_by: { kind: "user", id: "u_out" }, asked_user_ids: [HOST] });
    expect(await held(outside)).toEqual({ held: false, why: "No person has let a CI edit of this task merge." });
    await expect(clear(outside.ctx)).rejects.toThrow(refusal);
  });

  test("(g) for a change, another run's approval holds only for the code its card showed or a recorded rebase of it", async () => {
    const s = approved();
    for (const r of [...s.tables.workflow_runs, ...s.tables.session_decisions]) r.change_id = "code_changes_1";
    const shown = s.tables.session_decisions[0];
    shown.shown_head = HEAD;
    const same = await held(s);
    expect([same.held, "shown" in same]).toEqual([true, false]);
    shown.shown_head = "9".repeat(40);
    expect((await held(s)).why).toBe("The approval at sd-1 does not hold: another run asked it, and the code is no longer what its card showed.");
    s.run().station_rebases = [{ from: "9".repeat(40), to: HEAD, at: NOW, attempt: NOW }];
    // A recorded rebase is the runner's word: Merge is told which ones to confirm in git.
    expect(await held(s)).toMatchObject({ held: true, shown: { head_sha: "9".repeat(40), rebases: [{ from: "9".repeat(40), to: HEAD }] } });
    // The run that asked keeps its approval through its own later rounds.
    s.run().station_rebases = [];
    shown.workflow_run_id = "workflow_runs_1";
    expect((await held(s)).held).toBe(true);
  });

  test("the CI station's file list is kept only beside a CI edit, sorted and once each", async () => {
    const s = solo();
    Object.assign(s.run(), { current_node_id: "ci", node_statuses: [{ node_id: "ci", status: "running", started_at: NOW + 1 }] });
    await recordCiVerdictCore(s.ctx, HOST as any, { run_id: "workflow_runs_1", node_id: "ci", green: true, head_sha: HEAD, ci_changed: true, ci_files: ["b.yml", "a.yml", "b.yml"] }, NOW + 2);
    expect(s.run().ci_verdict).toMatchObject({ ci_changed: true, ci_files: ["a.yml", "b.yml"] });
    await recordCiVerdictCore(s.ctx, HOST as any, { run_id: "workflow_runs_1", node_id: "ci", green: true, head_sha: HEAD, ci_files: ["a.yml"] }, NOW + 3);
    expect(s.run().ci_verdict.ci_files).toBeUndefined();
  });
});
