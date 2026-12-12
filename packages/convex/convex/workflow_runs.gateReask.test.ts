// ct-109650: a gate that asks again what a person already answered names that answer and what the run went through
// since, so the card does not read as the line forgetting it (Jason, cl-280: "do you want to approve this merge
// again? And I'm like, yes, I already approved it").
import { describe, expect, test } from "bun:test";
import { answerCore } from "./sessionDecisions";
import { reaskNote } from "./lib/gateReask";
import { HOST, MATE, RUN, TASK, NOW, seed, pause } from "./workflow_runs.gate.testkit";

describe("a re-asked gate card names the answer it follows (ct-109650)", () => {
  test("the first ask of a gate carries no note", async () => {
    const { ctx, tables } = await seed();
    await pause(ctx);
    expect(tables.session_decisions[0].context_md).toBe("The reviewer approved with two notes.");
  });

  test("asked again on the same run: who answered what, on which card, and the stops the runner reported", async () => {
    const { ctx, tables } = await seed();
    await pause(ctx);
    await answerCore(ctx, { userId: HOST }, { decision_id: "sd-1", answer_index: 0 });
    tables.workflow_runs[0].status = "running";

    const since = ["conflict: ct-7-branch does not rebase onto origin/main, which changed live-call.md", "conflict: ct-7-branch does not rebase onto origin/main, which changed live-call.md"];
    const r: any = await pause(ctx, { reask_since: since });
    expect(r.ok).toBe(true);
    const again = tables.session_decisions[1];
    expect(again.question).toBe("Ship the branch?");
    expect(again.context_md).toBe(
      '**Asked again.** Host answered "Approve" on sd-1, and the run came back to this question. Since then:\n' +
        "- conflict: ct-7-branch does not rebase onto origin/main, which changed live-call.md\n\n" +
        "The reviewer approved with two notes.",
    );
  });

  test("a card answered in an earlier run of the same task is named as such", async () => {
    const { ctx, tables } = await seed();
    tables.session_decisions.push({
      _id: "session_decisions_old", short_id: "sd-40", conversation_id: "conversations_spawner", session_id: "sess-spawner", user_id: HOST,
      question: "Ship the branch?", options: [{ label: "Approve" }, { label: "Revise" }], blocking: true, status: "answered", answer_index: 0,
      answered_by: { id: MATE, kind: "user" }, resolved_by: MATE, resolved_at: NOW - 1000, created_at: NOW - 5000,
      task_id: TASK, workflow_run_id: "workflow_runs_earlier", gate_node_id: "review",
    });
    tables.workflow_runs.push({ _id: "workflow_runs_earlier", user_id: HOST, workflow_id: "workflows_line", task_id: TASK, status: "failed", node_statuses: [], created_at: NOW - 9000, updated_at: NOW - 1000 });
    await pause(ctx);
    const row = tables.session_decisions.find((d) => d.workflow_run_id === RUN);
    expect(row.context_md).toStartWith('**Asked again.** Mate answered "Approve" on sd-40 in an earlier run, and the run came back to this question.\n\n');
  });

  test("a same-named gate in another flow's run of the task is not this gate's", async () => {
    const { ctx, tables } = await seed();
    tables.workflow_runs.push({ _id: "workflow_runs_other", user_id: HOST, workflow_id: "workflows_other", task_id: TASK, status: "completed", node_statuses: [], created_at: NOW - 9000, updated_at: NOW - 1000 });
    tables.session_decisions.push({
      _id: "session_decisions_other", short_id: "sd-41", conversation_id: "conversations_spawner", session_id: "sess-spawner", user_id: HOST,
      question: "Review it?", options: [{ label: "Approve" }], blocking: true, status: "answered", answer_index: 0, resolved_at: NOW - 1000, created_at: NOW - 5000,
      task_id: TASK, workflow_run_id: "workflow_runs_other", gate_node_id: "review",
    });
    await pause(ctx);
    expect(tables.session_decisions.find((d) => d.workflow_run_id === RUN).context_md).toBe("The reviewer approved with two notes.");
  });

  test("an answer to another gate of the run is not this gate's", async () => {
    const { ctx, tables } = await seed();
    await pause(ctx, { node_id: "ci_decide" });
    await answerCore(ctx, { userId: HOST }, { decision_id: "sd-1", answer_index: 0 });
    tables.workflow_runs[0].status = "running";
    await pause(ctx);
    expect(tables.session_decisions[1].context_md).toBe("The reviewer approved with two notes.");
  });

  test("the note keeps the last three distinct stops, each on one line and cut to fit", () => {
    const long = "x".repeat(400);
    const note = reaskNote({ short_id: "sd-9", options: [{ label: "Approve merge" }], answer_index: 0, workflow_run_id: RUN as any }, {
      runId: RUN as any,
      who: "Jason Benn",
      since: ["one", "two\nlines", "three", long],
    })!;
    const lines = note.split("\n");
    expect(lines[0]).toBe('**Asked again.** Jason Benn answered "Approve merge" on sd-9, and the run came back to this question. Since then:');
    expect(lines.slice(1, 3)).toEqual(["- two lines", "- three"]);
    expect(lines[3].length).toBe(2 + 240);
    expect(reaskNote(null, { runId: RUN as any, who: "x" })).toBeNull();
  });
});
