// What a run reads and says about its change (docs/architecture/changes.md CH10, CH11).
import { describe, expect, test } from "bun:test";
import { headOf, heldVerdictOf, loadChangeContext, readVerdict, runRefVars, sayOnRun, type RunIdentity } from "./runChange";
import { noteCommand, stationRef } from "./runNoteCmd";

const HEAD = "a".repeat(40);
const run = (more: object = {}) => ({ _id: "r1", status: "running", ...more });
const verdict = (more: object = {}) => ({ verdict: "ship", head_sha: HEAD, at: 1_000_000, ...more });
const note = (more: object = {}) => ({ _id: "n1", kind: "review", text: "Reads well", created_at: 1_000_100, run_id: "r1", author: null, session: null, ...more });
const detail = (more: object = {}): any => ({ short_id: "chg-7", title: "New file", summary: "Adds the file", runs: [run({ review_verdict: verdict({ note_id: "n1" }) })], notes: [note()], ...more });
const server = (answers: Record<string, any>) => {
  const asked: Array<[string, any]> = [];
  return { asked, call: async (route: string, body: any) => { asked.push([route, body]); return answers[route] ?? null; } };
};
const BOTH: RunIdentity = { runId: "r1", changeId: "chg-7", taskId: "ct-9" };

describe("the verdict", () => {
  test("a run's own verdict reads in a task's words, with the note filed with it", () => {
    expect(heldVerdictOf(detail(), "r1")).toEqual({ verdict: "approve", at: 1_000_000, note: "Reads well" });
    const said = (v: string) => heldVerdictOf(detail({ runs: [run({ review_verdict: verdict({ verdict: v }) })], notes: [] }), "r1");
    expect([said("changes")?.verdict, said("rejected")?.verdict]).toEqual(["changes", "reject"]);
  });

  test("another run's verdict is none of this one's, and neither is one the reader may not see", () => {
    expect(heldVerdictOf(detail(), "r2")).toBeNull();
    expect(heldVerdictOf(detail({ runs: [{ private: true, live: true }] }), "r1")).toBeNull();
  });

  test("it is read from the run when it has a change, whatever its task holds, else from the task", async () => {
    const s = server({ "/cli/code-changes/get": detail(), "/cli/work/get": { review_verdict: { verdict: "changes", at: 5 } } });
    expect((await readVerdict(s.call, BOTH))?.review_verdict?.verdict).toBe("approve");
    expect((await readVerdict(s.call, { runId: "r1", changeId: "chg-7" }))?.review_verdict?.verdict).toBe("approve");
    expect((await readVerdict(s.call, { runId: "r1", taskId: "ct-9" }))?.review_verdict?.verdict).toBe("changes");
    expect(await readVerdict(server({}).call, BOTH)).toBeNull();
  });
});

describe("what a prompt names the run by", () => {
  test("a run with a change and no task: every name is the change's, and the reviewer files on the run at the pushed head", () => {
    expect(runRefVars({ runId: "r1", changeId: "chg-7" }, { "pr.json": JSON.stringify({ head_sha: HEAD }) }, "/")).toEqual({
      task_id: "", change_id: "chg-7", run_ref: "chg-7", work_command: "cast change show chg-7", work_ref: "change chg-7",
      verdict_verb: "cast flow review-verdict", verdict_command: `cast flow review-verdict --verdict approve|changes|reject --head ${HEAD} --note -`,
    });
  });

  test("one with both is read by its task and files on the run; one with a task alone keeps the command a task's review always ended on", () => {
    expect(runRefVars(BOTH, {}, "/")).toMatchObject({ run_ref: "chg-7", work_ref: "task ct-9", verdict_command: "cast flow review-verdict --verdict approve|changes|reject --head <the commit you read> --note -" });
    expect(runRefVars({ runId: "r1", taskId: "ct-9" }, {}, "/")).toMatchObject({ change_id: "", run_ref: "ct-9", work_command: "cast task context ct-9", verdict_verb: "cast task verdict", verdict_command: "cast task verdict ct-9 approve|changes|reject --note -" });
  });

  test("with no task, the task fields a prompt names are said by the change; with one they are left to the task", async () => {
    const s = server({ "/cli/code-changes/get": detail() });
    const alone: Record<string, string> = {};
    await loadChangeContext(s.call, { runId: "r1", changeId: "chg-7" }, alone);
    expect(alone).toMatchObject({ change_title: "New file", change_summary: "Adds the file", task_title: "New file", task_description: "Adds the file", acceptance_criteria: "", review_verdict: "approve", review_note: "Reads well" });
    const onTask: Record<string, string> = { task_title: "The task", task_description: "As filed" };
    await loadChangeContext(s.call, BOTH, onTask);
    expect(onTask).toMatchObject({ task_title: "The task", task_description: "As filed", change_title: "New file", change_summary: "Adds the file", review_verdict: "approve" });
  });
});

describe("sayOnRun", () => {
  const NOTE = "/cli/code-changes/note";
  const said = async (answers: Record<string, any>, who: RunIdentity, more: object = {}) => {
    const s = server(answers);
    return { at: await sayOnRun(s.call, who, { kind: "blocker", text: "words", ...more }), asked: s.asked };
  };

  test("a run with a change says it once, on the change, and the server says whether its task heard", async () => {
    const both = await said({ [NOTE]: { note_id: "n", on_task: true } }, BOTH, { toOwner: true, from: "jx7a" });
    expect(both).toEqual({ at: "both", asked: [[NOTE, { change: "chg-7", kind: "blocker", text: "words", run_id: "r1", conversation_id: "jx7a", to_owner: true }]] });
    expect((await said({ [NOTE]: { note_id: "n", on_task: false } }, BOTH)).at).toBe("change");
  });

  test("a note the server does not take is said nowhere: the task may be another change's by now", async () => {
    const lost = await said({ "/cli/work/comment": { ok: true } }, BOTH);
    expect([lost.at, lost.asked.map(([route]) => route)]).toEqual([null, [NOTE]]);
  });

  test("a run with no change says it on its task", async () => {
    const task = await said({ "/cli/work/comment": { ok: true } }, { taskId: "ct-9" });
    expect([task.at, task.asked.map(([route]) => route)]).toEqual(["task", ["/cli/work/comment"]]);
  });

  test("a note for the owner alone posts plainly to a server that knows no such thing", async () => {
    const asked: any[] = [];
    const call = async (route: string, body: any) => { asked.push(body); return route.endsWith("/comment") && body.to_owner ? null : { ok: true }; };
    expect(await sayOnRun(call, { taskId: "ct-9" }, { kind: "note", text: "words", from: "jx7a", toOwner: true })).toBe("task");
    expect(asked.map((b) => b.to_owner)).toEqual([true, undefined]);
  });
});

test("a station names its work by its change, else its task, and says it with the command that takes that id", () => {
  expect(stationRef({ change_id: "chg-7", task_id: "ct-9" })).toBe("chg-7");
  expect(stationRef({ change_id: "", task_id: "ct-9" })).toBe("ct-9");
  expect(stationRef({})).toBeUndefined();
  expect(noteCommand("chg-7", "held", "blocker", {})).toEqual(["flow", "note", "held", "--on", "chg-7", "-t", "blocker"]);
  expect(noteCommand("ct-9", "held", "blocker")).toEqual(["task", "comment", "ct-9", "held", "-t", "blocker"]);
  // What decides who reads a station's words is the run that says them, so its own change always hears which run it was.
  const env = { change_id: "chg-7", run_id: "r1" };
  expect(noteCommand("chg-7", "held", "blocker", env)).toEqual(["flow", "note", "held", "--on", "chg-7", "-t", "blocker", "--run", "r1"]);
  expect(noteCommand("chg-8", "held", "blocker", env)).toEqual(["flow", "note", "held", "--on", "chg-8", "-t", "blocker"]);
});

describe("the commit a gate's card shows", () => {
  test("the pull request's head, else the branch's, else none", () => {
    expect(headOf({ "pr.json": JSON.stringify({ head_sha: HEAD }) }, "/")).toBe(HEAD);
    expect(headOf({}, "/")).toBeNull();
    expect(headOf({ branch: "no-such-branch" }, "/")).toBeNull();
  });
});
