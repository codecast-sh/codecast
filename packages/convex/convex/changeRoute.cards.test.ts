import { expect, test } from "bun:test";
import { BRANCH, SHA, world } from "./changeAuthority.testkit";
import { shipAsked } from "./orgLineMerge";
import { REPO } from "./codeChanges.testkit";
import { landingShipRefusal } from "./lib/changeApprovalRows";

const head = SHA("a");
async function answered(route: string, index = 0) {
  const w = await world();
  const change = await w.change(1, { pr_number: 7 });
  const run = await w.runOn(2, { change_id: change, pr: { repository: REPO, number: 7, head_sha: head, first_head_sha: head, at: 2 } });
  const by = { kind: "user", id: route === "outside" ? w.bob : w.ann,
    ...(route === "relay" ? { via: w.sessionId } : route === "agent" ? { agent_tab: true } : route === "token" ? { by_token: true } : {}) };
  await w.run((db) => db.insert("session_decisions", {
    user_id: w.ann, conversation_id: w.sessionId, session_id: "s", question: "Ship?", options: [{ label: "Ship" }, { label: "Revise" }],
    status: "answered", answer_index: index, answered_by: by, blocking: true, created_at: 3, resolved_at: 4,
    workflow_run_id: run, change_id: change, shown_head: head,
  }));
  return { ...w, changeId: change, runId: run, ask: () => w.on(async (ctx) => shipAsked(ctx, await ctx.db.get(run), head)) };
}

for (const route of ["token", "agent", "relay", "old"]) {
  test(route + " Ship on an earlier run of the same change", async () => {
    const w = await answered(route);
    await w.run((db) => db.patch(w.runId, { status: "failed" }));
    const next = await w.runOn(5, { change_id: w.changeId });
    expect((await w.allowed(next, head)).includes("ship on earlier run")).toBe(route === "old");
  });
}
for (const route of ["token", "agent", "relay", "outside"]) {
  test(route + " Ship alone cannot clear the final question", async () => {
    const w = await answered(route);
    expect((await w.ask()).refused).toBeTruthy();
  });
}
test("a relayed Revise still stops the run", async () => {
  const w = await answered("relay", 1);
  expect((await w.ask()).refused).toContain("Revise");
});

test("a change with no presenter still requires a personal Ship", async () => {
  const w = await world();
  const change_id = await w.change(1);
  await w.runOn(2, { change_id });
  const answer = (more: object) => w.on((ctx) => landingShipRefusal(ctx, { change_id, options: [{ label: "Ship" }] },
    { kind: "user", user_id: w.ann, ...more }, { status: "answered", answer_index: 0 }));
  expect(await answer({})).toContain("signed in");
  expect(await answer({ signed_in: true })).toBeNull();
});
