// `cast ci failures` reads every runner verdict on a repository since a time (ct-113778): a page at a time, only the
// caller's team's runner rows, each landing run with the branch it landed. Synthetic data only.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { teamKey } from "./deployTargetsCi";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const NOW = 1_800_000_000_000;
const sha = (n: number) => n.toString(16).padStart(40, "0");

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev" } as any);
    const out = await ctx.db.insert("users", { name: "Oz", email: "oz@other.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    const other = await ctx.db.insert("teams", { name: "Other", invite_code: "OTHR1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: out, team_id: other, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team } as any);
    return { me, out, team, other };
  });
  const row = (n: number, o: Record<string, unknown> = {}) => ({
    workspace: teamKey(ids.team), team_id: ids.team, repository: REPO, sha: sha(n), name: "codecast-ci", kind: "runner", run_kind: "main",
    host: "ci-1", run_id: `run-${n}`, status: "completed", conclusion: "success", started_at: NOW + n * 1000, updated_at: NOW + n * 1000 + 500,
    jobs: [{ name: "test-web.1-4", conclusion: "failure", counts: true, seconds: 3, note: "timed out in: Unit tests (web package)", failing: [{ job: "test-web.1-4", test: "t", assertion: null, file: "a.test.ts", line: 1, excerpt: "head " + "x".repeat(1200) + " tail" }] }],
    ...o,
  });
  return { t, ids, row, me: t.withIdentity({ subject: `${ids.me}|s` }), oz: t.withIdentity({ subject: `${ids.out}|s` }) };
}

describe("ciFailures.runs", () => {
  test("pages through the team's runner verdicts since the time asked, and names a landing run's branch", async () => {
    const { t, ids, row, me } = await setup();
    await t.run(async (ctx) => {
      for (let n = 1; n <= 130; n++) await ctx.db.insert("commit_ci", row(n) as any);
      // Before the window, GitHub's own runs, and another team's verdict on the same repository: none is read.
      await ctx.db.insert("commit_ci", row(0, { started_at: NOW - 10_000, updated_at: NOW - 9_000 }) as any);
      await ctx.db.insert("commit_ci", row(200, { kind: "workflow", name: "CI", run_kind: undefined, jobs: undefined }) as any);
      await ctx.db.insert("commit_ci", row(201, { workspace: teamKey(ids.other), team_id: ids.other }) as any);
      await ctx.db.insert("commit_ci", row(300, { run_kind: "landing", main_verdict_at: NOW + 400_000 }) as any);
      await ctx.db.insert("ci_leases", { workspace: teamKey(ids.team), team_id: ids.team, repository: REPO, sha: sha(300), lane: "linux", event: "pull_request", landing: "codecast/fix-1", status: "done", conclusion: "success", attempts: 1, queued_at: NOW, updated_at: NOW } as any);
      // A run that ended without a verdict, one before the window, and another team's: only the first is read.
      await ctx.db.insert("ci_leases", { workspace: teamKey(ids.team), team_id: ids.team, repository: REPO, sha: sha(400), lane: "linux", event: "push", status: "done", conclusion: "infra", host: "ci-2", attempts: 1, queued_at: NOW + 5, claimed_at: NOW + 6, updated_at: NOW + 7 } as any);
      await ctx.db.insert("ci_leases", { workspace: teamKey(ids.team), team_id: ids.team, repository: REPO, sha: sha(401), lane: "linux", event: "push", status: "done", conclusion: "infra", attempts: 1, queued_at: NOW - 5, updated_at: NOW } as any);
      await ctx.db.insert("ci_leases", { workspace: teamKey(ids.other), team_id: ids.other, repository: REPO, sha: sha(402), lane: "linux", event: "push", status: "done", conclusion: "infra", attempts: 1, queued_at: NOW + 5, updated_at: NOW + 7 } as any);
    });
    const got: any[] = [];
    const leases: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const r: any = await me.query(api.ciFailures.runs, { repository: REPO, since: NOW, cursor });
      got.push(...r.runs);
      leases.push(...r.leases);
      pages++;
      if (r.done) break;
      cursor = r.cursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(got.map((r) => r.sha).sort()).toEqual([...Array.from({ length: 130 }, (_, i) => sha(i + 1)), sha(300)].sort());
    const landing = got.find((r) => r.sha === sha(300));
    expect(landing).toMatchObject({ run_kind: "landing", landing: "codecast/fix-1", main_verdict_at: NOW + 400_000 });
    expect(got.find((r) => r.sha === sha(1))).toMatchObject({ run_kind: "main", landing: null, host: "ci-1", conclusion: "success" });
    expect(got.find((r) => r.sha === sha(1)).main_verdict_at).toBeNull();
    // A job's note (a timeout names itself there) comes back, and an excerpt whole, head and tail, as the runner stored it.
    expect(got[0].jobs[0].note).toBe("timed out in: Unit tests (web package)");
    expect(got[0].jobs[0].failing[0].excerpt).toBe("head " + "x".repeat(1200) + " tail");
    // The pool's finished leases since the time asked, the team's own, with the first page only.
    expect(leases.map((l) => [l.sha, l.event, l.conclusion]).sort()).toEqual([[sha(300), "pull_request", "success"], [sha(400), "push", "infra"]]);
    expect(leases.find((l) => l.sha === sha(400))).toMatchObject({ host: "ci-2", claimed_at: NOW + 6, landing: null });
  });

  test("someone outside the repository's team is refused, even naming the team", async () => {
    const { oz, ids } = await setup();
    await expect(oz.query(api.ciFailures.runs, { repository: REPO, since: NOW })).rejects.toThrow(/None of your teams/);
    await expect(oz.query(api.ciFailures.runs, { repository: REPO, since: NOW, team_id: ids.team })).rejects.toThrow(/Not a member/);
  });
});
