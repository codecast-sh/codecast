// The pool controller's look at main (ciPool.ts watchMain), driven through its tick with every host stopped: a push
// whose webhook never came is queued and wakes a host in the same pass, by the webhook's own rules; a quiet minute
// queues nothing; GitHub failing never keeps hosts from waking. GitHub and EC2 are stubs. Synthetic data only.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { CI_POOL_REPOSITORY } from "./ciPool";

setDefaultTimeout(120_000);

const s = (c: string) => c.repeat(40);
const HOST = "<item><instanceId>i-00000001</instanceId><instanceState><code>80</code><name>stopped</name></instanceState><launchTime>2026-12-26T00:00:00.000Z</launchTime><spot/><instanceLifecycle>spot</instanceLifecycle><tagSet><item><key>Name</key><value>codecast-ci-1</value></item><item><key>codecast-role</key><value>ci-pool</value></item></tagSet></item>";
const ENV = { CI_POOL_ENABLED: "1", CAST_MACHINES_AWS_ACCESS_KEY_ID: "test", CAST_MACHINES_AWS_SECRET_ACCESS_KEY: "test" };
const realFetch = globalThis.fetch;
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of Object.keys(ENV)) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
});

/** A pool with every host stopped, on a main whose first-parent history is `history`, oldest first. */
async function setup(history: string[]) {
  const main = { history, down: false };
  const calls = { list: 0, unchanged: 0, started: 0 };
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url);
    if (u.startsWith("https://api.github.com/")) {
      if (u.includes("/statuses/")) return Response.json({});
      if (main.down) return new Response("unavailable", { status: 503 });
      const tip = main.history.at(-1)!;
      if (u.endsWith("/commits/main")) {
        if (init.headers["If-None-Match"] === `"${tip}"`) { calls.unchanged++; return new Response(null, { status: 304 }); }
        return new Response(tip);
      }
      if (u.includes(`/commits?sha=${tip}&`)) {
        calls.list++;
        return Response.json(main.history.map((sha, i) => ({ sha, parents: i ? [{ sha: main.history[i - 1] }] : [] })).reverse().slice(0, 50));
      }
    } else if (u.includes("amazonaws.com")) {
      if (`${u} ${init?.body ?? ""}`.includes("StartInstances")) calls.started++;
      return new Response(`<r>${HOST}</r>`);
    }
    throw new Error(`unexpected request: ${u}`);
  }) as any;
  const t = convexTest(schema, allModules);
  const { user } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "CI host", email: "ci@acme.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "codecast-sh", account_type: "Organization", repository_selection: "all", team_id: team } as any);
    await ctx.db.insert("github_installation_tokens", { installation_id: 1, token: "test-token", expires_at: Date.now() + 3_600_000 } as any);
    return { user };
  });
  const as = t.withIdentity({ subject: `${user}|session` });
  await as.mutation(api.ciLeases.registerPool, { repository: CI_POOL_REPOSITORY, branch: "main", lanes: ["linux"], host: "codecast-ci-1", name: "codecast-ci" });
  let n = 0;
  const deliver = (before: string, commits: string[]) => t.mutation(internal.githubWebhooks.storeWebhookEvent, {
    delivery_id: `d-${++n}`, event_type: "push",
    payload: JSON.stringify({ repository: { full_name: CI_POOL_REPOSITORY, default_branch: "main" }, sender: { login: "ana" }, ref: "refs/heads/main", before, after: commits.at(-1), commits: commits.map((id) => ({ id, message: "m", distinct: true })) }),
  });
  /** One tick, and the one a queued commit schedules with it. */
  const tick = async () => {
    const result = await t.action(internal.ciPool.tick, {});
    await new Promise((done) => setTimeout(done, 5));
    await t.finishInProgressScheduledFunctions();
    return result;
  };
  const leases = () => t.run(async (ctx) => (await ctx.db.query("ci_leases").collect()).filter((r) => r.event === "push").map((r) => [r.sha[0], r.status, r.before?.[0] ?? null, r.conclusion ?? null]).sort());
  const pool = () => t.run(async (ctx) => (await ctx.db.query("ci_pools").first())!);
  return { t, as, main, calls, deliver, tick, leases, pool };
}

test("a push whose webhook never came is queued with its base, and wakes a host in the same tick", async () => {
  const w = await setup([s("1")]);
  await w.deliver(s("a"), [s("1")]);
  await w.tick();
  await w.as.mutation(api.ciLeases.claim, { repository: CI_POOL_REPOSITORY, sha: s("1"), lane: "linux", host: "h", run_id: "r" });
  await w.as.mutation(api.ciLeases.finish, { repository: CI_POOL_REPOSITORY, sha: s("1"), lane: "linux", host: "h", run_id: "r", conclusion: "success" });
  w.calls.started = 0;
  w.main.history = [s("1"), s("2"), s("3")];
  expect(await w.tick()).toMatchObject({ queued: 1 });
  expect(await w.leases()).toEqual([["1", "done", "a", "success"], ["2", "queued", "1", null], ["3", "queued", "2", null]]);
  expect(w.calls.started).toBeGreaterThan(0);
  expect((await w.pool()).seen_head).toBe(s("3"));
});

test("a push the webhook queued stays as it is, and the webhook coming late after the look adds nothing", async () => {
  const w = await setup([s("1")]);
  await w.tick();
  w.main.history = [s("1"), s("2")];
  await w.deliver(s("1"), [s("2")]);
  const before = await w.leases();
  await w.tick();
  expect(await w.leases()).toEqual(before);
  w.main.history = [s("1"), s("2"), s("3")];
  await w.tick();
  const looked = await w.leases();
  await w.deliver(s("2"), [s("3")]);
  expect(await w.leases()).toEqual(looked);
  expect(looked).toHaveLength(3);
});

test("a lost push under one that arrived is queued too", async () => {
  const w = await setup([s("1")]);
  await w.tick();
  w.main.history = [s("1"), s("2"), s("3")];
  await w.deliver(s("2"), [s("3")]);
  await w.tick();
  expect((await w.leases()).map((l) => [l[0], l[2]])).toEqual([["1", null], ["2", "1"], ["3", "2"]]);
});

/** Main at 1, judged; then `tip` passes a landing run. */
async function landed(tip: string) {
  const w = await setup([s("1")]);
  await w.tick();
  const run = { repository: CI_POOL_REPOSITORY, sha: s("1"), lane: "linux" as const, host: "h", run_id: "r1" };
  await w.as.mutation(api.ciLeases.claim, run);
  await w.as.mutation(api.ciLeases.finish, { ...run, conclusion: "success" });
  await w.as.mutation(api.ciLeases.request, { repository: CI_POOL_REPOSITORY, sha: tip, landing: "codecast/land-1" });
  const lk = { repository: CI_POOL_REPOSITORY, sha: tip, lane: "linux" as const, event: "pull_request" as const, host: "h", run_id: "r2" };
  await w.as.mutation(api.ciLeases.claim, lk);
  await w.as.mutation(api.ciVerdicts.record, { repository: CI_POOL_REPOSITORY, sha: tip, name: "codecast-ci", run_kind: "landing", host: "h", run_id: "r2", started_at: Date.now(), status: "completed", conclusion: "success", same_config: true, jobs: [{ name: "verify", conclusion: "success", counts: true, seconds: 1, failing: [] }] });
  await w.as.mutation(api.ciLeases.finish, { ...lk, conclusion: "success" });
  w.calls.started = 0;
  return w;
}

test("a lost push whose tip passed its landing run takes that verdict, and no host wakes for it", async () => {
  const w = await landed(s("2"));
  w.main.history = [s("1"), s("2")];
  await w.tick();
  expect((await w.leases()).at(-1)).toEqual(["2", "done", null, "success"]);
  expect(w.calls.started).toBe(0);
});

test("two lost pushes, the newer with its landing run passed: the older one still gets a run of its own", async () => {
  const w = await landed(s("3"));
  w.main.history = [s("1"), s("2"), s("3")];
  await w.tick();
  expect((await w.leases()).slice(1)).toEqual([["2", "queued", "1", null], ["3", "done", null, "success"]]);
  expect(w.calls.started).toBeGreaterThan(0);
  expect((await w.as.query(api.ciLeases.pending, { repository: CI_POOL_REPOSITORY, lane: "linux" })).leases.map((l: any) => l.sha)).toEqual([s("2")]);
});

test("a rewritten main queues its tip alone, with no base", async () => {
  const w = await setup([s("1"), s("2")]);
  await w.tick();
  w.main.history = [s("1"), s("7"), s("8")];
  await w.tick();
  expect((await w.leases()).map((l) => [l[0], l[2]])).toEqual([["2", null], ["8", null]]);
});

test("a quiet minute asks once, conditionally, and queues nothing", async () => {
  const w = await setup([s("1")]);
  await w.tick();
  const calls = { ...w.calls };
  const leases = await w.leases();
  await w.tick();
  expect([w.calls.unchanged - calls.unchanged, w.calls.list - calls.list]).toEqual([1, 0]);
  expect(await w.leases()).toEqual(leases);
});

test("GitHub failing still wakes a host for queued work, and the next look catches up", async () => {
  const w = await setup([s("1")]);
  await w.tick();
  w.calls.started = 0;
  w.main.history = [s("1"), s("2")];
  w.main.down = true;
  await w.tick();
  expect(w.calls.started).toBeGreaterThan(0);
  expect(await w.leases()).toHaveLength(1);
  w.main.down = false;
  await w.tick();
  expect((await w.leases()).at(-1)).toEqual(["2", "queued", "1", null]);
});
