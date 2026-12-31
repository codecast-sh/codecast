// Rule 4 through the real functions (docs/architecture/changes.md CH7): a branch is one change's until it lands, and a dropped one's for good.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { REPO } from "./codeChanges.testkit";
import { SHA } from "./changeAuthority.testkit";
import { holderOf } from "./lib/changeGate";
import { askLandingCore } from "./orgLineMerge";
import { refused, setUp, type W } from "./changeRules.testkit";

const X = "codecast/x";
const holder = (w: W, branch = X) => w.on(async (ctx) => (await holderOf(ctx, REPO, branch))?.short_id ?? null);

describe("rule 4", () => {
  // chg-1 starts on its own branch, chg-2 takes X and lands, chg-1's run then reports X (free again).
  const older = async () => {
    const w = await setUp();
    const { run_id: a, change: A } = await w.cast({ branch: "codecast/a" });
    await w.report(a);
    const t2 = await w.ref(await w.task(w.ann));
    const { run_id: b, change: B } = await w.cast({ branch: X, task_id: t2 });
    await w.report(b);
    await w.t.mutation(api.orgLineMerge.record, { api_token: w.tokenOf(w.ann), run_id: b, sha: SHA("b"), branch: X, into: "main", observed: true } as any);
    await w.report(b, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
    await w.report(a, { branch: X });
    return { w, a, A, B };
  };

  test("a run that moves to a freed branch", async () => {
    const { w, A } = await older();
  });

  // A change made for a branchless session start, whose branch is only known later.
  const late = async () => {
    const w = await setUp();
    const { run_id: a, change: A } = await w.cast({ branch: undefined }, { source: "session", branch: undefined });
    await w.report(a);
    const t2 = await w.ref(await w.task(w.ann));
    const { run_id: b, change: B } = await w.cast({ branch: X, task_id: t2 });
    await w.report(b);
    await w.t.mutation(api.orgLineMerge.record, { api_token: w.tokenOf(w.ann), run_id: b, sha: SHA("b"), branch: X, into: "main", observed: true } as any);
    await w.report(b, { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" });
    const said = await w.report(a, { branch: X });
    return { w, a, A, B };
  };

  test("an older change that takes a freed branch holds it while open", async () => {
    const { w, a, A } = await late();
    await w.stop(a);
    const t3 = await w.ref(await w.task(w.ann));
    const third = await w.cast({ branch: X, task_id: t3 }).then((r) => r.change.short_id, (e) => `refused: ${e.data?.message}`);
    const open = (await w.changes()).filter((c) => c.branch === X && !c.landed_at && !c.closed_at).map((c) => c.short_id);
    expect(open).toEqual([A.short_id]);
  });

  test("an older change that took a freed branch and was dropped holds it for good", async () => {
    const { w, A } = await late();
    await w.drop(A.short_id);
    const t3 = await w.ref(await w.task(w.ann));
    const said = await w.cast({ branch: X, task_id: t3 }).then(async (r) => { await w.report(r.run_id); return { made: r.change.short_id, land: (await w.on((ctx) => askLandingCore(ctx, w.ann, { run_id: String(r.run_id), head_sha: SHA("d"), going: true }))).refused ?? "allowed" }; }, (e) => e.data?.message ?? String(e));
    expect(said).toBeString();
  });

  test("a branch reused after landing gets a new change, and its old landed run lands nothing more", async () => {
    const w = await setUp();
    const { run_id: a } = await w.cast();
    await w.report(a);
    await w.landed(a, SHA("a"));
    const two = await w.cast();
    expect(two.change.short_id).toBe("chg-2");
    expect(await w.closed(a)).toContain("landed");
    expect(await w.closed(two.run_id)).toBeNull();
  });

  test("two starts on one branch: the older run may land nothing", async () => {
    const w = await setUp();
    const { run_id: a } = await w.cast();
    await w.report(a);
    const second = await w.cast().then((r) => r.run_id, (e) => `refused: ${e.data?.message ?? e.message}`);
    const open = (await w.changes()).filter((c) => !c.landed_at && !c.closed_at);
    expect(open).toHaveLength(1);
  });
});
