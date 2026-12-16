// Main takes its tip's passed landing run as its own verdict (ct-112402): Land fast-forwards main to a sha only after
// the pool's landing run passed it, so the push lease for that sha is born done and passed, nothing waits for a host,
// and both deploy gates (the server's ciOf, the Deploy station's runnerVerdict) read the sha green. A red, infra or
// missing landing verdict, one made under another ci.toml, a commit under the push's head, or a head that comes
// without its before (a forced push) leaves main to run its own CI.
// Synthetic data only.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { ciOf, teamKey } from "./deployTargetsCi";
import { leaseStatusOf } from "./ciStatus";
import { runnerVerdict } from "../../cli/src/workflow/ciGate";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const RUNNER = "codecast-ci";
const BASE = "ab".repeat(20), C1 = "11".repeat(20), C2 = "22".repeat(20);

async function setup(lanes: Array<"linux" | "darwin"> = ["linux"]) {
  const t = convexTest(schema, allModules);
  const { host, team } = await t.run(async (ctx) => {
    const host = await ctx.db.insert("users", { name: "CI host", email: "ci@acme.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: host, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "acme", account_type: "Organization", team_id: team } as any);
    return { host, team };
  });
  const as = t.withIdentity({ subject: `${host}|session` });
  await as.mutation(api.ciLeases.registerPool, { repository: REPO, branch: "main", lanes, host: "codecast-ci-1", name: RUNNER });
  let n = 0;
  const pushMain = (commits: string[], extra: Record<string, unknown> = {}) => t.mutation(internal.githubWebhooks.storeWebhookEvent, {
    delivery_id: `d-${++n}`, event_type: "push",
    payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, sender: { login: "ana" }, ref: "refs/heads/main", before: BASE, after: commits[commits.length - 1], commits: commits.map((id) => ({ id, message: id.slice(0, 4), distinct: true })), ...extra }),
  });
  /**
   * Land's landing run of `sha` on a lane: requested, claimed, finished with `conclusion`, its verdict recorded unless
   * `record` is false, under the sha's own ci.toml unless `sameConfig` says otherwise.
   */
  const land = async (sha: string, conclusion: "success" | "failure" | "infra", o: { lane?: "linux" | "darwin"; record?: boolean; sameConfig?: boolean } = {}) => {
    const lane = o.lane ?? "linux";
    await as.mutation(api.ciLeases.request, { repository: REPO, sha, lane, landing: "codecast/land-1" });
    const lk = { repository: REPO, sha, lane, event: "pull_request" as const, host: "codecast-ci-2", run_id: `castci-${sha.slice(0, 4)}` };
    await as.mutation(api.ciLeases.claim, lk);
    if (o.record !== false) {
      await as.mutation(api.ciVerdicts.record, {
        repository: REPO, sha, name: lane === "linux" ? RUNNER : `${RUNNER}-${lane}`, run_kind: "landing", host: "codecast-ci-2", run_id: lk.run_id,
        started_at: Date.now() - 60_000, status: "completed", conclusion, same_config: o.sameConfig ?? true,
        jobs: [{ name: "verify", conclusion, counts: true, seconds: 1, failing: [] }],
      });
    }
    await as.mutation(api.ciLeases.finish, { ...lk, conclusion });
  };
  const pushLeases = () => t.run(async (ctx) => (await ctx.db.query("ci_leases").collect()).filter((r) => r.event === "push").map((r) => [r.sha, r.lane, r.status, r.conclusion ?? null]).sort());
  /** Both deploy gates on a sha: the server's (ciOf) and the Deploy station's (runnerVerdict over `cast ci show`). */
  const gates = async (sha: string) => {
    const server = (await t.run((ctx) => ciOf(ctx, teamKey(team), REPO, sha, `runner:${RUNNER}`))).state;
    const station = runnerVerdict((await as.query(api.ciVerdicts.show, { repository: REPO, sha })).runs, RUNNER).state;
    return { server, station };
  };
  const waiting = async () => (await t.query(internal.ciLeases.demand, {})).reduce((a: number, d: any) => a + d.waiting, 0);
  return { t, as, team, host, pushMain, land, pushLeases, gates, waiting };
}

describe("main takes its tip's passed landing run", () => {
  test("the push lease is born passed, nothing waits for a host, no host may claim it, and both gates read green", async () => {
    const w = await setup();
    await w.land(C1, "success");
    // Before main moves, the landing run says nothing about main.
    expect(await w.gates(C1)).toEqual({ server: "none", station: "none" });
    await w.pushMain([C1]);
    expect(await w.pushLeases()).toEqual([[C1, "linux", "done", "success"]]);
    expect(await w.waiting()).toBe(0);
    expect((await w.as.query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases).toEqual([]);
    expect(await w.as.mutation(api.ciLeases.claim, { repository: REPO, sha: C1, lane: "linux", host: "codecast-ci-1", run_id: "again" })).toMatchObject({ claimed: false, reason: "done" });
    expect(await w.gates(C1)).toEqual({ server: "passed", station: "passed" });
    // The tick's later enqueue of the same push, and a redelivery, change nothing.
    expect(await w.as.mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: C1, before: BASE }] })).toEqual({ added: 0 });
    expect(await w.pushLeases()).toEqual([[C1, "linux", "done", "success"]]);
  });

  test("the GitHub status says the pass came from the landing run, and the lease and row name what main took", async () => {
    const w = await setup();
    await w.land(C1, "success");
    await w.pushMain([C1]);
    const { lease, landing, row } = await w.t.run(async (ctx) => {
      const leases = await ctx.db.query("ci_leases").collect();
      return {
        lease: leases.find((r) => r.event === "push")!,
        landing: leases.find((r) => r.event === "pull_request")!,
        row: (await ctx.db.query("commit_ci").collect()).find((r) => r.run_kind === "landing")!,
      };
    });
    expect(lease).toMatchObject({ verdict_from: landing._id, host: "codecast-ci-2", run_id: landing.run_id, attempts: 0 });
    expect(row.main_verdict_at).toEqual(expect.any(Number));
    expect(leaseStatusOf(lease, RUNNER)).toEqual({ state: "success", description: "codecast-ci passed on its landing run", context: "codecast/codecast-ci" });
  });

  test("the hosts' tick finds the same pass when GitHub's push delivery never came", async () => {
    const w = await setup();
    await w.land(C1, "success");
    expect(await w.as.mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: C1, before: BASE }] })).toEqual({ added: 0 });
    expect(await w.pushLeases()).toEqual([[C1, "linux", "done", "success"]]);
    expect(await w.gates(C1)).toEqual({ server: "passed", station: "passed" });
  });

  test("a deploy target that waits on the runner is checked as soon as main takes the pass", async () => {
    const w = await setup();
    await w.t.run((ctx) => ctx.db.insert("deploy_targets", { workspace: teamKey(w.team), team_id: w.team, repository: REPO, name: "cli", policy: "auto", ci_workflow: `runner:${RUNNER}` } as any));
    await w.land(C1, "success");
    const kicks = () => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name === "deployTargets:autoDeployTargets").length);
    const before = await kicks();
    await w.pushMain([C1]);
    expect(await kicks()).toBeGreaterThan(before);
  });

  test("a lane takes only its own landing run: a darwin lane with no darwin landing run runs main's CI", async () => {
    const w = await setup(["linux", "darwin"]);
    await w.land(C1, "success");
    await w.pushMain([C1]);
    expect(await w.pushLeases()).toEqual([[C1, "darwin", "queued", null], [C1, "linux", "done", "success"]]);
  });
});

describe("main runs its own CI when the landing verdict is no pass it can take", () => {
  const cases: Array<[string, (w: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, string[], { server: string; station: string }]> = [
    ["the landing run failed", (w) => w.land(C1, "failure"), [C1], { server: "none", station: "none" }],
    ["the runner broke on the landing run", (w) => w.land(C1, "infra"), [C1], { server: "none", station: "none" }],
    ["there was no landing run", async () => {}, [C1], { server: "none", station: "none" }],
    ["the landing lease passed but its verdict was never recorded", (w) => w.land(C1, "success", { record: false }), [C1], { server: "none", station: "none" }],
    // The landing run read ci.toml from its base, and the tip changes it: the pass was made under another config.
    ["the tip changes ci.toml, so the landing run ran under its base's", (w) => w.land(C1, "success", { sameConfig: false }), [C1], { server: "none", station: "none" }],
  ];
  for (const [why, before, commits, gates] of cases) {
    test(`${why}: the push is queued for a host and neither gate reads a pass`, async () => {
      const w = await setup();
      await before(w);
      await w.pushMain(commits);
      expect(await w.pushLeases()).toEqual([[C1, "linux", "queued", null]]);
      expect(await w.waiting()).toBe(1);
      expect(await w.gates(C1)).toEqual(gates);
    });
  }

  test("a commit under the push's head is not its tip: its landing pass proves nothing about main", async () => {
    const w = await setup();
    await w.land(C1, "success");
    await w.pushMain([C1, C2]);
    expect(await w.pushLeases()).toEqual([[C1, "linux", "queued", null], [C2, "linux", "queued", null]]);
    expect(await w.gates(C1)).toEqual({ server: "none", station: "none" });
  });

  test("a push of several commits whose tip took its landing pass finishes the commits under it, so no host runs one", async () => {
    const w = await setup();
    await w.land(C2, "success");
    await w.pushMain([C1, C2]);
    expect(await w.pushLeases()).toEqual([[C1, "linux", "done", `superseded by ${C2.slice(0, 10)}`], [C2, "linux", "done", "success"]]);
    expect(await w.waiting()).toBe(0);
    expect((await w.as.query(api.ciLeases.pending, { repository: REPO, lane: "linux" })).leases).toEqual([]);
    expect(await w.gates(C2)).toEqual({ server: "passed", station: "passed" });
  });

  test("a forced push's head runs, landing pass or not", async () => {
    const w = await setup();
    await w.land(C1, "success");
    await w.pushMain([C1], { forced: true });
    expect(await w.pushLeases()).toEqual([[C1, "linux", "queued", null]]);
  });

  test("the hosts' tick sends a forced push, or a head it sees first, without its before: that head runs too", async () => {
    const w = await setup();
    await w.land(C1, "success");
    expect(await w.as.mutation(api.ciLeases.enqueue, { repository: REPO, lane: "linux", commits: [{ sha: C1 }] })).toEqual({ added: 1 });
    expect(await w.pushLeases()).toEqual([[C1, "linux", "queued", null]]);
  });

  test("a main run asked for again after main took the pass runs, and its verdict speaks from then on", async () => {
    const w = await setup();
    await w.land(C1, "success");
    await w.pushMain([C1]);
    expect(await w.as.mutation(api.ciLeases.request, { repository: REPO, sha: C1, again: true })).toMatchObject({ requested: true, status: "requested" });
    await w.as.mutation(api.ciVerdicts.record, {
      repository: REPO, sha: C1, name: RUNNER, run_kind: "main", host: "codecast-ci-1", run_id: "castci-main", started_at: Date.now(), status: "completed", conclusion: "failure",
      jobs: [{ name: "verify", conclusion: "failure", counts: true, seconds: 1, failing: [] }],
    });
    expect(await w.gates(C1)).toEqual({ server: "failed", station: "failed" });
  });
});
