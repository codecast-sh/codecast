// The card a gate asks while CI says the change edits CI records which CI files a Ship on it approves (lib/ciApproval.ts):
// the server's own record, so a later round's approval check never reads a file the change's author could write.
import { expect, test } from "bun:test";
import { pauseAtGateCore } from "./workflow_runs";
import { HOST, RUN, NOW, choices, seed } from "./workflow_runs.gate.testkit";

const HEAD = "a".repeat(40);
const ask = (ctx: any) => pauseAtGateCore(ctx, { userId: HOST }, { run_id: RUN as any, node_id: "decide__decide", prompt: "This change edits CI: merge it?", choices });

test("a gate stamps its card with the CI files the CI station recorded for this attempt", async () => {
  const { ctx, tables } = await seed();
  tables.workflow_runs[0].ci_verdict = { node_id: "ci", green: true, head_sha: HEAD, ci_changed: true, ci_files: [".github/workflows/ci.yml"], at: NOW, attempt: NOW };
  expect((await ask(ctx)).ok).toBe(true);
  expect(tables.session_decisions[0].ci_edit).toEqual({ head_sha: HEAD, files: [".github/workflows/ci.yml"] });
});

test("a CI verdict with no file list stamps the card without files; no CI edit, or one from an earlier attempt, stamps nothing", async () => {
  const unread = await seed();
  unread.tables.workflow_runs[0].ci_verdict = { node_id: "ci", green: true, head_sha: HEAD, ci_changed: true, at: NOW, attempt: NOW };
  await ask(unread.ctx);
  expect(unread.tables.session_decisions[0].ci_edit).toEqual({ head_sha: HEAD });

  const plain = await seed();
  plain.tables.workflow_runs[0].ci_verdict = { node_id: "ci", green: true, head_sha: HEAD, at: NOW, attempt: NOW };
  await ask(plain.ctx);
  expect(plain.tables.session_decisions[0].ci_edit).toBeUndefined();

  const stale = await seed();
  Object.assign(stale.tables.workflow_runs[0], { visits_reset_at: NOW + 5, ci_verdict: { node_id: "ci", green: true, head_sha: HEAD, ci_changed: true, ci_files: ["x"], at: NOW, attempt: NOW } });
  await ask(stale.ctx);
  expect(stale.tables.session_decisions[0].ci_edit).toBeUndefined();
});
