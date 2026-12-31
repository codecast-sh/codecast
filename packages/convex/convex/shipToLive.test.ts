// The Ship-to-Live page's rows (ct-121649): a member reads one team's rows, by the workspace key and never by team_id,
// and no free text leaves. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { WINDOW_MAX_MS } from "./shipToLive";
import { runRepo, stopCause } from "./lib/shipToLiveRows";

setDefaultTimeout(120_000);

const NOW = Date.now();
const DAY = 86_400_000;
const SINCE = NOW - 20 * DAY;
const SECRET = "SECRET words a person typed";
const sha = (n: number) => n.toString(16).padStart(40, "0");
const TABLES = ["runs", "grants", "ciLeases", "deploys"] as const;

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = (name: string) => ctx.db.insert("users", { name, email: `${name}@acme.dev` } as any);
    const [both, one, none] = [await user("both"), await user("one"), await user("none")];
    const team = (name: string) => ctx.db.insert("teams", { name, invite_code: `${name}1234`, created_at: 1 } as any);
    const [a, b] = [await team("A"), await team("B")];
    for (const [user_id, team_id] of [[both, a], [both, b], [one, a]] as const) await ctx.db.insert("team_memberships", { user_id, team_id, role: "member", joined_at: 1 } as any);
    return { both, one, none, a, b };
  });
  const run = (o: Record<string, unknown> = {}) => ({
    user_id: ids.both, workspace: `team:${ids.a}`, team_id: ids.a, workflow_name: "change", status: "completed", project_path: "/home/x/code/codecast",
    node_statuses: [], created_at: NOW - DAY, updated_at: NOW - DAY, ...o,
  });
  const lease = (o: Record<string, unknown> = {}) => ({
    workspace: `team:${ids.a}`, team_id: ids.a, repository: "codecast-sh/codecast", sha: sha(1), lane: "linux", event: "push", status: "done", conclusion: "success",
    attempts: 1, queued_at: NOW - DAY, claimed_at: NOW - DAY + 5, updated_at: NOW - DAY + 9, ...o,
  });
  const grant = (o: Record<string, unknown> = {}) => ({
    workspace: `team:${ids.a}`, team_id: ids.a, repository: "codecast-sh/codecast", token: SECRET, holder: SECRET, holder_user_id: ids.both, run_id: "r1",
    asked_at: NOW - DAY, granted_at: NOW - DAY + 5, ...o,
  });
  const deploy = (o: Record<string, unknown> = {}) => ({
    short_id: "dp-1", workspace: `team:${ids.a}`, team_id: ids.a, target: "web", status: "live", trigger: "person", source: "cast ship mark", event_ids: [], carries: [],
    repository: "codecast-sh/codecast", created_at: NOW - DAY, updated_at: NOW - DAY + 9, ...o,
  });
  const as = (id: string) => t.withIdentity({ subject: `${id}|s` });
  const insert = (table: string, ...rows: any[]) => t.run(async (ctx) => { for (const r of rows) await ctx.db.insert(table as any, r); });
  /** Every page of one table, as `who` reads team `team_id`. */
  const read = async (who: any, table: (typeof TABLES)[number], team_id: string, since = SINCE) => {
    const rows: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const p: any = await who.query(api.shipToLive[table], { team_id, since, cursor });
      rows.push(...p.rows);
      cursor = p.cursor;
      pages++;
    } while (cursor);
    return { rows, pages };
  };
  return { t, ids, run, lease, grant, deploy, as, insert, read };
}

describe("who reads what", () => {
  test("a member of both teams reads each on its own; a member of one, only that one; anyone else and signed out, nothing", async () => {
    const { t, ids, run, lease, grant, deploy, as, insert, read } = await setup();
    const inB = { workspace: `team:${ids.b}`, team_id: ids.b };
    await insert("workflow_runs", run(), run(inB));
    await insert("repo_lease_grants", grant(), grant(inB));
    await insert("ci_leases", lease(), lease(inB));
    await insert("deploys", deploy(), deploy({ ...inB, short_id: "dp-2" }));
    for (const table of TABLES) {
      const a = await read(as(ids.both), table, ids.a);
      const b = await read(as(ids.both), table, ids.b);
      expect([a.rows.length, b.rows.length]).toEqual([1, 1]);
      expect(a.rows[0]._id).not.toBe(b.rows[0]._id);
      expect((await read(as(ids.one), table, ids.a)).rows).toEqual(a.rows);
      await expect(read(as(ids.one), table, ids.b)).rejects.toThrow("team membership required");
      for (const team of [ids.a, ids.b]) {
        await expect(read(as(ids.none), table, team)).rejects.toThrow("team membership required");
        await expect(read(t, table, team)).rejects.toThrow("Unauthorized");
      }
    }
  });

  test("a person's private rows stay out although they are routed to the team, the caller's own too", async () => {
    const { ids, run, lease, grant, deploy, as, insert, read } = await setup();
    const mine = { workspace: `user:${ids.both}` };
    await insert("workflow_runs", run(mine));
    await insert("repo_lease_grants", grant(mine));
    await insert("ci_leases", lease(mine));
    await insert("deploys", deploy(mine));
    for (const table of TABLES) for (const who of [ids.both, ids.one]) expect((await read(as(who), table, ids.a)).rows).toEqual([]);
  });

  test("a row keyed to the team is read whatever team it is routed to", async () => {
    const { ids, run, as, insert, read } = await setup();
    await insert("workflow_runs", run({ team_id: ids.b }));
    expect((await read(as(ids.one), "runs", ids.a)).rows.length).toBe(1);
    expect((await read(as(ids.both), "runs", ids.b)).rows).toEqual([]);
  });

  test("a deleted team is refused, not read as the caller's own workspace", async () => {
    const { t, ids, run, as, insert, read } = await setup();
    await insert("workflow_runs", run({ workspace: `user:${ids.both}` }));
    await t.run(async (ctx) => { await ctx.db.patch(ids.a, { deleted_at: 1 } as any); });
    for (const table of TABLES) await expect(read(as(ids.both), table, ids.a)).rejects.toThrow("No such team");
  });

  test("a run without a workspace key changes nothing in anyone's answer", async () => {
    const { ids, run, as, insert } = await setup();
    await insert("workflow_runs", run());
    const answers = () => Promise.all([[ids.both, ids.a], [ids.both, ids.b], [ids.one, ids.a]].map(([who, team_id]) =>
      as(who!).query(api.shipToLive.runs, { team_id: team_id as any, since: SINCE, cursor: null })));
    const before = await answers();
    expect(before.map((p) => [Object.keys(p).sort(), p.rows.length])).toEqual([1, 0, 1].map((n) => [["cursor", "rows"], n]));
    await insert("workflow_runs", run({ workspace: undefined }), run({ workspace: undefined, user_id: ids.none, team_id: undefined, workflow_name: "private" }));
    expect(await answers()).toEqual(before);
  });
});

describe("what a row holds", () => {
  test("no title, prompt, output, error, branch, holder, person or machine leaves", async () => {
    const { ids, run, lease, grant, deploy, as, insert, read } = await setup();
    const union = "union-ai/union-mobile";
    await insert("workflow_runs", run({
      project_path: "/Users/x/union-mobile", goal_override: SECRET, gate_prompt: SECRET, branch: SECRET, runner_device: SECRET, fail_reason: `Stopped: ${SECRET}`,
      current_node_id: "land__merge", visits_reset_at: 7,
      merge: { sha: sha(2), branch: SECRET, into: "main", at: NOW, pr_url: SECRET },
      landing: { repository: union, first_sha: sha(4), sha: sha(5), at: NOW },
      pr: { repository: union, number: 1, first_head_sha: sha(6), head_sha: sha(7), at: NOW },
      station_rebases: [{ from: sha(8), to: sha(9), at: NOW, attempt: 1 }],
      node_statuses: [
        { node_id: "land__merge", status: "completed", started_at: 1, completed_at: 2, visits: 3, label: SECRET, activity: SECRET, session_id: SECRET, outcome: SECRET, result_preview: `${SECRET} {"sha":"${sha(3)}"}` },
        { node_id: "deploy__wait", status: "completed", result_preview: `${SECRET} Live: abc on cli dp-11, web dp-12` },
      ],
    }));
    await insert("repo_lease_grants", grant({ ended_at: NOW, end: "lapsed" }));
    await insert("ci_leases", lease({ landing: SECRET, host: SECRET, conclusion: "superseded by abc", mark_error: SECRET }), lease({ conclusion: SECRET, queued_at: NOW - DAY + 1 }));
    await insert("deploys", deploy({ repository: union, target: "production", sha: sha(3), note: SECRET, output_tail: SECRET, machine: SECRET, commits: [{ sha: sha(3), subject: SECRET, author: SECRET }] }), deploy({ short_id: "dp-2", created_at: NOW, commits: [{ sha: sha(3), subject: SECRET }] }));
    const got: Record<string, any[]> = {};
    for (const table of TABLES) got[table] = (await read(as(ids.one), table, ids.a)).rows.map(({ _id, ...r }) => r);
    expect(JSON.stringify(got)).not.toContain("SECRET");
    // The whole answer: a field added to a row shows here.
    expect(got).toEqual({
      runs: [{
        repo: "union", change: true, status: "completed", current_node_id: "land__merge", stop_cause: "stopped", created_at: NOW - DAY, visits_reset_at: 7,
        node_statuses: [{ node_id: "land__merge", status: "completed", started_at: 1, completed_at: 2, visits: 3 }, { node_id: "deploy__wait", status: "completed" }],
        merge: { sha: sha(2), at: NOW, outside: false }, landed_sha: sha(3), waited_deploys: ["dp-11", "dp-12"],
        landing: { sha: sha(5), first_sha: sha(4) }, pr: { head_sha: sha(7), first_head_sha: sha(6) }, station_rebases: [{ from: sha(8), to: sha(9) }],
      }],
      grants: [{ run_id: "r1", asked_at: NOW - DAY, granted_at: NOW - DAY + 5, ended_at: NOW, end: "lapsed" }],
      ciLeases: ["superseded", "other"].map((conclusion, i) => ({
        repository: "codecast-sh/codecast", sha: sha(1), event: "push", status: "done", conclusion, attempts: 1, queued_at: NOW - DAY + i, claimed_at: NOW - DAY + 5, updated_at: NOW - DAY + 9,
      })),
      deploys: [
        { short_id: "dp-1", repository: union, target: "production", status: "live", sha: sha(3), commits: [{ sha: sha(3) }], created_at: NOW - DAY, updated_at: NOW - DAY + 9 },
        { short_id: "dp-2", repository: "codecast-sh/codecast", target: "web", status: "live", created_at: NOW, updated_at: NOW - DAY + 9 },
      ],
    });
  });

  test("only the two measured repositories, and of other flows only what landed on Union's main", async () => {
    const { ids, run, lease, grant, deploy, as, insert, read } = await setup();
    const other = { repository: "acme/other" };
    const landed = [{ node_id: "drive__merged", status: "completed", completed_at: 5 }, { node_id: "build", status: "completed" }];
    await insert("workflow_runs", run({ project_path: "/home/x/code/other" }), run({ workflow_name: "review" }), run({ workflow_name: "build", project_path: "/x/union-mobile" }),
      run({ workflow_name: "build", project_path: "/x/union-mobile", node_statuses: landed }));
    await insert("repo_lease_grants", grant(other));
    await insert("ci_leases", lease(other));
    await insert("deploys", deploy(other), deploy({ repository: undefined, short_id: "dp-2" }));
    const { rows } = await read(as(ids.one), "runs", ids.a);
    expect(rows).toMatchObject([{ change: false, repo: "union", node_statuses: [{ node_id: "drive__merged" }] }]);
    expect(rows[0].node_statuses.length).toBe(1);
    for (const table of ["grants", "ciLeases", "deploys"] as const) expect((await read(as(ids.one), table, ids.a)).rows).toEqual([]);
  });

  test("a stop is a code, the first that fits; a path names its repository", () => {
    expect(stopCause("came from no session, waiting for the lease")).toBe("no_session");
    expect(stopCause("max_visits=5 exceeded on land__retest")).toBe("retest_cap");
    expect(stopCause("It said Stopped")).toBeNull();
    expect(stopCause(undefined)).toBeNull();
    expect([runRepo("/a/codecast/.codecast/worktrees/x"), runRepo("/a/union-mobile"), runRepo("/a/other"), runRepo(undefined)]).toEqual(["codecast", "union", null, null]);
  });
});

test("pages cover the window once each and never go past 31 days", async () => {
  const { ids, run, grant, as, insert, read } = await setup();
  await insert("workflow_runs", ...Array.from({ length: 650 }, (_, i) => run({ updated_at: NOW - DAY + i })),
    run({ created_at: NOW - 25 * DAY, updated_at: NOW }), run({ created_at: NOW - WINDOW_MAX_MS - DAY, updated_at: NOW }));
  const got = await read(as(ids.one), "runs", ids.a);
  expect(got.pages).toBe(3);
  expect(new Set(got.rows.map((r) => r._id)).size).toBe(650);
  expect((await read(as(ids.one), "runs", ids.a, 0)).rows.length).toBe(651);
  await insert("repo_lease_grants", grant({ granted_at: NOW - WINDOW_MAX_MS - DAY }));
  expect((await read(as(ids.one), "grants", ids.a, 0)).rows).toEqual([]);
});
