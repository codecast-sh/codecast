// Rule 20 through the real push handler (docs/architecture/changes.md CH9): reverts, repeated and out-of-order webhooks, and a branch used again after it landed.
import { describe, expect, test } from "bun:test";
import { internal } from "./_generated/api";
import { REPO } from "./codeChanges.testkit";
import { SHA } from "./changeAuthority.testkit";
import { setUp, type W } from "./changeRules.testkit";

const world = async () => {
  const w = await setUp();
  await w.run((db) => db.insert("github_app_installations", { team_id: w.team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", created_at: 1, updated_at: 1 }));
  return w;
};
let n = 0;
const push = async (w: W, branch: string, commits: Array<{ id: string; message: string }>, before = SHA("0"), pushed_at?: number) => {
  const id = await w.run((db) => db.insert("github_webhook_events", { delivery_id: `d${++n}`, event_type: "push", processed: false, created_at: Date.now(), payload: JSON.stringify({ ref: `refs/heads/${branch}`, before, after: commits.at(-1)!.id, repository: { full_name: REPO, default_branch: "main", pushed_at }, commits: commits.map((c) => ({ ...c, timestamp: new Date().toISOString(), author: { name: "a", email: "a@x" }, added: [], modified: ["a.ts"], removed: [] })) }) }));
  return w.t.mutation(internal.githubWebhooks.processPushEvent, { event_id: id });
};
const revert = (of: string, subject = "x") => `Revert "${subject}"\n\nThis reverts commit ${of}.`;
const [C, R1, R2, R3] = [SHA("c"), SHA("1"), SHA("2"), SHA("3")];
const mk = (w: W, more = {}) => w.change(1, { branch: "one", ...more });
const st = async (w: W, id: any) => { const c = await w.get(id); return { landed: !!c.landed_at, reverted: !!c.reverted_at, shas: c.landed_shas }; };

describe("reverts", () => {
  test("revert, revert of it, revert of that: off main reads reverted", async () => {
    const w = await world(); const id = await mk(w);
    await push(w, "one", [{ id: C, message: "x" }]);
    await push(w, "main", [{ id: C, message: "x" }]);
    expect((await st(w, id)).landed).toBe(true);
    await push(w, "main", [{ id: R1, message: revert(C) }], C); expect((await st(w, id)).reverted).toBe(true);
    await push(w, "main", [{ id: R2, message: revert(R1) }], R1); expect((await st(w, id)).reverted).toBe(false);
    await push(w, "main", [{ id: R3, message: revert(R2) }], R2);
    expect((await st(w, id)).reverted).toBe(true);
  });
  test("the revert's push is heard before the landing's", async () => {
    const w = await world(); const id = await mk(w);
    await push(w, "one", [{ id: C, message: "x" }]);
    await push(w, "main", [{ id: R1, message: revert(C) }], C);
    await push(w, "main", [{ id: C, message: "x" }]);
    await w.t.mutation(internal.codeChangesSweep.repair, {});
    expect(await st(w, id)).toMatchObject({ landed: true, reverted: true });
  });
  test("the revert of the revert is heard before the revert", async () => {
    const w = await world(); const id = await mk(w);
    await push(w, "one", [{ id: C, message: "x" }]); await push(w, "main", [{ id: C, message: "x" }]);
    await push(w, "main", [{ id: R2, message: revert(R1) }], R1);
    await push(w, "main", [{ id: R1, message: revert(C) }], C);
    await w.t.mutation(internal.codeChangesSweep.repair, {});
    expect((await st(w, id)).reverted).toBe(false);
  });
  test("a push with a landing and its revert together", async () => {
    const w = await world(); const id = await mk(w);
    await push(w, "one", [{ id: C, message: "x" }]);
    await push(w, "main", [{ id: C, message: "x" }, { id: R1, message: revert(C) }]);
    expect(await st(w, id)).toMatchObject({ landed: true, reverted: true });
  });
  test("a revert told again after it was undone stays undone", async () => {
    const w = await world(); const id = await mk(w);
    await push(w, "one", [{ id: C, message: "x" }]); await push(w, "main", [{ id: C, message: "x" }]);
    await push(w, "main", [{ id: R1, message: revert(C) }], C); await push(w, "main", [{ id: R2, message: revert(R1) }], R1);
    await push(w, "main", [{ id: R1, message: revert(C) }], C);
    expect((await st(w, id)).reverted).toBe(false);
  });
  test("a revert of one of two commits", async () => {
    const w = await world(); const id = await mk(w);
    const D = SHA("d");
    await push(w, "one", [{ id: C, message: "x" }, { id: D, message: "y" }]);
    await push(w, "main", [{ id: C, message: "x" }, { id: D, message: "y" }]);
    await push(w, "main", [{ id: R1, message: revert(C) }], D);
  });
  test("a reverted change whose fix lands from the same branch", async () => {
    const w = await world(); const id = await mk(w);
    await push(w, "one", [{ id: C, message: "x" }]); await push(w, "main", [{ id: C, message: "x" }]);
    const { run_id, change } = await w.cast({ branch: "one" });
    expect(change.change_id).not.toBe(String(id));
    await push(w, "one", [{ id: SHA("e"), message: "z" }]); await push(w, "main", [{ id: SHA("e"), message: "z" }], C);
    expect((await st(w, id)).shas).toEqual([C]);
    expect(await st(w, change.change_id)).toMatchObject({ landed: true, shas: [SHA("e")] });
    expect(run_id).toBeDefined();
  });
});
describe("webhooks", () => {
  test("the same push told twice changes nothing", async () => {
    const w = await world(); const id = await mk(w);
    await push(w, "one", [{ id: C, message: "x" }]); await push(w, "main", [{ id: C, message: "x" }]);
    const a = await w.get(id); await push(w, "main", [{ id: C, message: "x" }]); const b = await w.get(id);
    expect([b.landed_at, b.landed_shas, b.landed_base_sha]).toEqual([a.landed_at, a.landed_shas, a.landed_base_sha]);
  });
  test("main's push is heard before the branch's own", async () => {
    const w = await world(); const { run_id: run, change } = await w.cast({ branch: "one" }); await w.report(run);
    await push(w, "main", [{ id: C, message: "x" }]);
    await push(w, "one", [{ id: C, message: "x" }]);
    await w.t.mutation(internal.codeChangesSweep.repair, {});
    expect((await st(w, change.change_id)).landed).toBe(true);
  });
  test("an old branch push heard late does not move the head back, nor land a branch whose newest commit is not on main", async () => {
    const w = await world(); const id = await mk(w); const D = SHA("d");
    await push(w, "one", [{ id: D, message: "y" }], C, 200); // second push
    await push(w, "one", [{ id: C, message: "x" }], SHA("0"), 100); // first push, late
    await push(w, "main", [{ id: C, message: "x" }, { id: D, message: "y" }]);
    expect((await st(w, id)).landed).toBe(true);
    const w2 = await world(); const id2 = await mk(w2);
    await push(w2, "one", [{ id: D, message: "y" }], C, 200); await push(w2, "one", [{ id: C, message: "x" }], SHA("0"), 100);
    await push(w2, "main", [{ id: C, message: "x" }]); // only the first reached main
    expect((await st(w2, id2)).landed).toBe(false);
  });
});
