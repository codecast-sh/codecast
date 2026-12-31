import { expect, test } from "bun:test";
import { BRANCH, SHA, world } from "./changeAuthority.testkit";
import { askLandingCore, recordMergeCore } from "./orgLineMerge";

async function left() {
  const w = await world();
  const change = await w.change(1);
  const run = await w.runOn(2, { change_id: change });
  await w.run(async (db) => {
    for (const m of await db.query("team_memberships").collect()) if (m.user_id === w.ann) await db.delete(m._id);
  });
  const ask = (who: typeof w.ann, going = true) => w.on((ctx) => askLandingCore(ctx, who, { run_id: run, head_sha: SHA("a"), going }));
  return { ...w, changeId: change, runId: run, ask };
}
test("the former owner's observed merge leaves the change open", async () => {
  const w = await left();
  await expect(w.on((ctx) => recordMergeCore(ctx, w.ann, { run_id: w.runId, observed: true, sha: SHA("a"), into: "main", branch: BRANCH }))).rejects.toThrow("left the team");
  expect((await w.get(w.changeId)).landed_at).toBeUndefined();
  expect((await w.get(w.runId)).merge).toBeUndefined();
});
test("only a current teammate can still ask to land, the owner can take a mark back", async () => {
  const w = await left();
  await expect(w.ask(w.ann)).rejects.toThrow("left the team");
  expect((await w.ask(w.ann, false)).refused).toBeNull();
  expect((await w.ask(w.bob)).refused).toBeNull();
});
