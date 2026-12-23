import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

// A deploy target that stays behind main raises one event and tells its owner once, and clears when it catches up
// (ct-112966). Synthetic data only.

const REPO = "acme/app";
const MIN = 60_000;
const NOW = Date.now();
const sha = (n: number) => `${n.toString(16).padStart(2, "0")}cd`.repeat(10);

async function world(target: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const owner = await ctx.db.insert("users", { name: "Ana" });
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: owner, team_id: team, role: "member", joined_at: 1 });
    const ws = `team:${team}`;
    const id = await ctx.db.insert("deploy_targets", { workspace: ws, team_id: team, repository: REPO, name: "box", runs: "push", live: { kind: "json", url: "https://box.acme.dev/version", sha_field: "sha" }, policy: "press", paths: ["box/**"], deadline: 60 * MIN, publisher_user_id: owner, published_at: 1, updated_at: 1, ...target });
    return { owner, team, ws, id };
  });
  const insert = (table: string, row: Record<string, unknown>) => t.run((ctx: any) => ctx.db.insert(table, row));
  /** Commit `n` on main `ago` minutes ago, its CI ended the same minute. */
  const commit = async (n: number, file: string, ago: number, conclusion = "success", runner?: string) => {
    const at = NOW - ago * MIN;
    await insert("commits", { sha: sha(n), message: `change ${n}`, author_name: "Ana", author_email: "a@x", timestamp: at, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, team_id: ids.team, branch: "main", files: [{ filename: file, status: "modified", additions: 1, deletions: 0, changes: 1 }], main_at: at });
    await insert("commit_ci", { workspace: ids.ws, team_id: ids.team, repository: REPO, sha: sha(n), name: runner ?? "CI", kind: runner ? "runner" : "workflow", ...(runner ? { run_kind: "main" } : {}), status: "completed", conclusion, started_at: at, updated_at: at });
  };
  const live = (n: number, ago: number) => insert("deploys", { short_id: `dp-${n}`, workspace: ids.ws, team_id: ids.team, target: "box", status: "live", trigger: "outside", source: "m", event_ids: [], carries: [], repository: REPO, sha: sha(n), created_at: NOW - ago * MIN, live_at: NOW - ago * MIN, updated_at: NOW - ago * MIN });
  const pause = (lifted_at?: number) => insert("deploy_pauses", { workspace: ids.ws, team_id: ids.team, repository: REPO, by: { kind: "person", name: "Ana", user_id: ids.owner }, reason: "batches", created_at: NOW - 600 * MIN, ...(lifted_at ? { lifted_at } : {}) });
  const check = async () => (await t.action(internal.deployBehind.check, {})).map((r: any) => r.did);
  const events = () => t.run(async (ctx: any) => (await ctx.db.query("external_events").collect()).map((e: any) => [e.kind, e.title, e.workspace === ids.ws]));
  const notices = () => t.run(async (ctx: any) => (await ctx.db.query("notifications").collect()).filter((n: any) => n.type === "deploy_behind"));
  /** What the target's version endpoint answered, as the poll records it. */
  const read = (n: number) => t.mutation(internal.deployTargets.recordLiveRead, { target_id: ids.id, sha: sha(n) });
  const row = () => t.run((ctx: any) => ctx.db.get(ids.id)) as Promise<any>;
  return { t, ids, commit, live, pause, check, events, notices, read, row };
}

describe("a target that stays behind main", () => {
  test("raises one event and tells its owner once, then clears when its reader moves", async () => {
    const w = await world();
    await w.commit(1, "box/a.ts", 600);
    await w.live(1, 590);
    await w.commit(2, "box/b.ts", 180);
    expect(await w.check()).toEqual(["raised"]);
    expect(await w.check()).toEqual([null]);
    expect(await w.events()).toEqual([["deploy_behind", `box is behind main: it runs ${sha(1).slice(0, 7)}, and ${sha(2).slice(0, 7)} passed CI 3 hours ago`, true]]);
    const told = await w.notices();
    expect(told.map((n: any) => n.recipient_user_id)).toEqual([w.ids.owner]);
    await w.live(2, 0);
    expect(await w.check()).toEqual(["cleared"]);
    expect(await w.check()).toEqual([null]);
    expect((await w.events()).map((e: any) => e[0])).toEqual(["deploy_behind", "deploy_caught_up"]);
    expect(await w.notices()).toHaveLength(1);
  });

  test("says nothing within the deadline, for red CI, or for commits that touch none of its paths", async () => {
    const w = await world();
    await w.commit(1, "box/a.ts", 600);
    await w.live(1, 590);
    await w.commit(2, "web/b.ts", 300);
    await w.commit(3, "box/c.ts", 200, "failure");
    await w.commit(4, "box/d.ts", 30);
    expect(await w.check()).toEqual([null]);
    expect(await w.events()).toEqual([]);
  });

  test("goes by what its reader says it runs, over a newer deploy record", async () => {
    const w = await world();
    await w.commit(1, "box/a.ts", 600);
    await w.commit(2, "box/b.ts", 180);
    // A box restarted on an old image: the endpoint names 1 again after it named 2.
    for (const n of [1, 2]) await w.read(n);
    expect(await w.check()).toEqual([null]);
    await w.read(1);
    expect(await w.check()).toEqual(["raised"]);
    expect((await w.events())[0][1]).toContain(`it runs ${sha(1).slice(0, 7)}`);
    await w.read(2);
    expect(await w.check()).toEqual(["cleared"]);
  });

  test("a reader that stops answering keeps its alert, and gives way to a deploy that went live after its last word", async () => {
    const w = await world();
    const down = () => w.t.mutation(internal.deployTargets.recordLiveRead, { target_id: w.ids.id, error: "answered 500" });
    await w.commit(1, "box/a.ts", 600);
    await w.commit(2, "box/b.ts", 180);
    for (const n of [1, 2, 1]) await w.read(n);
    expect(await w.check()).toEqual(["raised"]);
    await down();
    expect(await w.check()).toEqual([null]);
    // Sha 2 goes live again while the endpoint is down.
    await w.live(2, -1);
    expect(await w.check()).toEqual(["cleared"]);
  });

  test("a target back within its deadline with commits still waiting does not say it caught up", async () => {
    const w = await world();
    await w.commit(1, "box/a.ts", 600);
    await w.live(1, 590);
    await w.commit(2, "box/b.ts", 180);
    await w.commit(3, "box/c.ts", 20);
    expect(await w.check()).toEqual(["raised"]);
    await w.live(2, 0);
    expect(await w.check()).toEqual(["cleared"]);
    expect((await w.events())[1][1]).toBe(`box is back within its deadline behind main: it runs ${sha(2).slice(0, 7)}`);
  });

  test("a target that moves partway names what it still lacks, and its owner is not told again", async () => {
    const w = await world();
    await w.commit(1, "box/a.ts", 600);
    await w.live(1, 590);
    await w.commit(2, "box/b.ts", 300);
    await w.commit(3, "box/c.ts", 200);
    expect(await w.check()).toEqual(["raised"]);
    expect((await w.row()).behind.sha).toBe(sha(2));
    await w.live(2, 0);
    expect(await w.check()).toEqual([null]);
    expect((await w.row()).behind.sha).toBe(sha(3));
    expect(await w.notices()).toHaveLength(1);
  });

  test("a pause does not quiet a target that deploys itself on a push", async () => {
    const w = await world();
    await w.commit(1, "box/a.ts", 600);
    await w.live(1, 590);
    await w.commit(2, "box/b.ts", 180);
    await w.pause();
    expect(await w.check()).toEqual(["raised"]);
  });

  test("a pause quiets the target it holds, and a lift gives it its deadline again", async () => {
    for (const lifted of [undefined, NOW - 20 * MIN]) {
      const w = await world({ runs: "here", policy: "auto" });
      await w.commit(1, "box/a.ts", 600);
      await w.live(1, 590);
      await w.commit(2, "box/b.ts", 180);
      await w.pause(lifted);
      expect(await w.check()).toEqual([null]);
    }
    const w = await world({ runs: "here", policy: "auto" });
    await w.commit(1, "box/a.ts", 600);
    await w.live(1, 590);
    await w.commit(2, "box/b.ts", 180);
    await w.pause(NOW - 90 * MIN);
    expect(await w.check()).toEqual(["raised"]);
  });

  test("a runner's pass on a later commit vouches for a red one before it", async () => {
    const w = await world({ ci_workflow: "runner:acme-ci" });
    await w.commit(1, "box/a.ts", 600, "success", "acme-ci");
    await w.live(1, 590);
    await w.commit(2, "box/b.ts", 300, "failure", "acme-ci");
    await w.commit(3, "web/c.ts", 200, "success", "acme-ci");
    expect(await w.check()).toEqual(["raised"]);
    // Live at 2 it lacks nothing, though the commit that vouched is still ahead of it; the next stall is told anew.
    await w.live(2, 150);
    expect(await w.check()).toEqual(["cleared"]);
    await w.commit(4, "box/d.ts", 90, "success", "acme-ci");
    expect(await w.check()).toEqual(["raised"]);
    expect(await w.notices()).toHaveLength(2);
  });
});
