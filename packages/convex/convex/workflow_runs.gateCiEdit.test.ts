// A person's answer to the card a run is paused on, while CI says the change edits CI, records which CI files a Ship on
// it approves (lib/ciApproval.ts): the server's own record, so a later round's approval check never reads a file the
// change's author could write.
import { expect, test } from "bun:test";
import { pauseAtGateCore } from "./workflow_runs";
import { answerCore } from "./sessionDecisions";
import { HOST, RUN, NOW, choices, seed } from "./workflow_runs.gate.testkit";

const HEAD = "a".repeat(40);
async function answered(verdict: Record<string, any> | undefined, over: Record<string, any> = {}) {
  const { ctx, tables } = await seed();
  Object.assign(tables.workflow_runs[0], { ci_verdict: verdict, ...over });
  await pauseAtGateCore(ctx, { userId: HOST }, { run_id: RUN as any, node_id: "decide__decide", prompt: "This change edits CI: merge it?", choices });
  await answerCore(ctx, { userId: HOST }, { decision_id: String(tables.session_decisions[0]._id), answer_index: 0 });
  return tables.session_decisions[0];
}

test("the answer stamps the card with the CI files the CI station recorded for this attempt", async () => {
  const card = await answered({ node_id: "ci", green: true, head_sha: HEAD, ci_changed: true, ci_files: [".github/workflows/ci.yml"], at: NOW, attempt: NOW });
  expect(card).toMatchObject({ status: "answered", ci_edit: { head_sha: HEAD, files: [".github/workflows/ci.yml"] } });
});

test("a CI verdict with no file list stamps no files; no CI edit, or one from an earlier attempt, stamps nothing", async () => {
  expect((await answered({ node_id: "ci", green: true, head_sha: HEAD, ci_changed: true, at: NOW, attempt: NOW })).ci_edit).toEqual({ head_sha: HEAD });
  expect((await answered({ node_id: "ci", green: true, head_sha: HEAD, at: NOW, attempt: NOW })).ci_edit).toBeUndefined();
  const stale = await answered({ node_id: "ci", green: true, head_sha: HEAD, ci_changed: true, ci_files: ["x"], at: NOW, attempt: NOW }, { visits_reset_at: NOW + 5 });
  expect(stale.ci_edit).toBeUndefined();
});
