// The feed row of an issue event is deduped by a key. An id that two workspaces can hold at once (Jira's) puts the workspace in it,
// so each workspace gets its own row, and a provider whose ids belong to one workspace keeps the key it always had.
import { afterEach, describe, expect, test } from "bun:test";
import { recordFeedEvent } from "./lib/issueSyncDelegation";
import { issue } from "./lib/issueProviders/jira.testkit";
import { settle } from "./jira.settle.testkit";
import { jt, world } from "./jira.world.testkit";

afterEach(settle);

const keys = async (w: any) => (await w.scheduled()).map((s: any) => s.args?.[0]?.dedupe_key).filter(Boolean) as string[];

describe("the dedupe key of an issue event", () => {
  test("two workspaces that hold the same Jira issue each get their own feed row", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const b = await w.mk("beta");
    const at = Date.now();
    const raw = issue({}, { summary: "Same issue", updated: jt(at) });
    await w.apply(a.source, raw, [], undefined, { event_kind: "issue_edited" });
    await w.apply(b.source, raw, [], undefined, { event_kind: "issue_edited" });
    const found = await keys(w);
    expect(found).toHaveLength(2);
    expect(new Set(found).size).toBe(2);
    expect(found.every((k) => k.startsWith("jira:team:"))).toBe(true);
    // The rows the scheduled writes made: one per workspace, and a delivery repeated to both adds none.
    await settle();
    await w.apply(a.source, raw, [], undefined, { event_kind: "issue_edited" });
    await w.apply(b.source, raw, [], undefined, { event_kind: "issue_edited" });
    await settle();
    const rows = (await w.t.run(async (ctx: any) => await ctx.db.query("external_events").collect())) as any[];
    expect(rows.map((r) => String(r.team_id)).sort()).toEqual([String(a.team), String(b.team)].sort());
    expect(new Set(rows.map((r) => r.dedupe_key)).size).toBe(2);
  });

  test("a provider whose ids belong to one workspace keeps the key without a workspace", async () => {
    const calls: any[] = [];
    const ctx = { scheduler: { runAfter: async (_d: number, _f: unknown, args: any) => { calls.push(args); } } };
    for (const provider of ["linear", "kaneo", "github"]) {
      await recordFeedEvent(ctx, null, { _id: "t1", team_id: "team_1", workspace: "team:team_1" }, { provider, id: "L-1", identifier: "L-1", title: "x", remote_updated_at: 5 } as any, "issue_edited", 9);
    }
    expect(calls.map((c) => c.dedupe_key)).toEqual(["linear:L-1:issue_edited:5", "kaneo:L-1:issue_edited:5", "github:L-1:issue_edited:5"]);
  });
});
