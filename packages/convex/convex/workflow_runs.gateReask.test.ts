// ct-109650: a gate that asks again what a person already answered names that answer and what the run went through
// since, so the card does not read as the line forgetting it (Jason, cl-280: "do you want to approve this merge
// again? And I'm like, yes, I already approved it").
import { describe, expect, test } from "bun:test";
import { answerCore, askCore } from "./sessionDecisions";
import { pauseAtGateCore } from "./workflow_runs";
import { classifyStaleCards } from "@codecast/shared/contracts/staleCards";
import { reaskNote } from "./lib/gateReask";
import { HOST, MATE, RUN, TASK, TEAM, NOW, seed, pause } from "./workflow_runs.gate.testkit";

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

  test("a card a presenting station posted (the fix flow's Decide) gets the note once when its gate adopts it", async () => {
    const { ctx, tables } = await seed();
    tables.conversations.push({ _id: "conversations_card", session_id: "sess-card", user_id: HOST, team_id: TEAM, message_count: 40 });
    const gateChoices = [{ key: "S", label: "[S] Ship", target: "ship" }, { key: "R", label: "[R] Revise", target: "build" }];
    const present = async (question: string) => {
      await askCore(ctx, { userId: HOST }, { session_id: "sess-card", question, context_md: "The change and its proof.", options: [{ label: "Ship" }, { label: "Revise" }], blocking: true });
      return pauseAtGateCore(ctx, { userId: HOST }, { run_id: RUN as any, node_id: "decide", prompt: "Ship it?", choices: gateChoices, asker_session_id: "sess-card", reask_since: ["The prompt review asked for a revision"] });
    };
    await present("Phone a contact whose call is on Teams?");
    const first = tables.session_decisions[0];
    expect(first.context_md).toBe("The change and its proof.");
    await answerCore(ctx, { userId: HOST }, { decision_id: String(first._id), answer_index: 0 });

    tables.workflow_runs[0].status = "running";
    tables.workflow_runs[0].node_statuses = [];
    await present("Contacts whose call is on Teams: do we phone them?");
    const again = tables.session_decisions[1];
    const expected = `The change and its proof.\n\nPrevious decision · Host answered "Ship" on ${first.short_id}.`;
    expect(again.context_md).toBe(expected);
    const prior = { id: "first", short_id: first.short_id, status: "answered" as const, question: first.question, group: "task", created_at: 1, resolved_at: 2, answer_label: "Ship", resolved_by_person: true };
    const next = { id: "again", status: "pending" as const, question: again.question, group: "task", created_at: 3, resolved_by_person: false, context_md: again.context_md, reask: again.reask };
    expect(classifyStaleCards([prior, next], 4).map(c => c.kind)).toEqual(["reasked"]);
    const resume = async (reason: string) => {
      tables.workflow_runs[0].status = "running";
      await pauseAtGateCore(ctx, { userId: HOST }, { run_id: RUN as any, node_id: "decide", prompt: "Ship it?", choices: gateChoices, asker_session_id: "sess-card", reask_since: [reason] });
      return tables.session_decisions[1];
    };
    expect((await resume("The prompt review asked for a revision")).context_md).toBe(expected);
    tables.session_decisions[1].context_md = "Revised proof.";
    const revised = await resume("The reviewer asked for changes");
    expect(revised.context_md).toBe(expected.replace("The change and its proof.", "Revised proof."));
    expect(revised.reask.since).toEqual(["The reviewer asked for changes"]);
    expect(classifyStaleCards([prior, { ...next, context_md: revised.context_md, reask: revised.reask }], 4)).toEqual([]);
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
