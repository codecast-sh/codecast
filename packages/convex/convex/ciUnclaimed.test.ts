// A landing whose CI no pool host picks up alerts @infra and @release once (ct-117789), under convex-test: at five
// minutes and not before, not again while the outage stands, once more when a host claims; never for a landing in line
// behind a live run, and still for one behind a run whose host died. Synthetic data only.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { WAITING_READ } from "./lib/ciWaiting";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { benchDeaf, LEASE_TTL_MS } from "./ciLeases";
import { poolSettings, recordLook } from "./ciPool";
import { HANDOFF_MS, UNCLAIMED_ALERT_MS } from "./ciUnclaimed";

setDefaultTimeout(120_000);

const REPO = "codecast-sh/codecast";
const T0 = Date.parse("2026-12-23T22:32:00Z");
const MIN = 60_000;
/** What December may use, as the pool reads it (ciPool.ts). */
const DEC_HOURS = poolSettings({}, 0, "2026-12").onDemandHours;
const sha = (c: string) => c.repeat(40);
const ENV = ["CI_POOL_ENABLED", "CI_POOL_ON_DEMAND_HOURS", "CAST_MACHINES_AWS_ACCESS_KEY_ID", "CAST_MACHINES_AWS_SECRET_ACCESS_KEY"] as const;
const was = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;

beforeEach(() => { for (const k of ENV) delete process.env[k]; setSystemTime(new Date(T0)); });
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  for (const k of ENV) if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k];
});

async function world(roles: string[] = ["infra", "release"]) {
  const t = convexTest(schema, allModules);
  const { user, team, convs } = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Ana" });
    const team = await ctx.db.insert("teams", { name: "Acme", features: { org: true }, invite_code: "ACME1234", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
    await ctx.db.insert("github_app_installations", { installation_id: 1, account_login: "codecast-sh", account_type: "Organization", team_id: team });
    await ctx.db.insert("ci_pools", { workspace: `team:${team}`, team_id: team, repository: REPO, branch: "main", lanes: ["linux"], last_host: "codecast-ci-4", registered_at: 1, updated_at: 1 });
    const convs: Record<string, string> = {};
    for (const handle of roles) {
      const role = await ctx.db.insert("org_roles", { name: handle, handle, host_user_id: user, team_id: team, scope: { project_ids: [], plan_ids: [] }, status: "active", created_at: 1, updated_at: 1 });
      const conv = await ctx.db.insert("conversations", { user_id: user, team_id: team, session_id: `sess-${handle}`, agent_type: "claude_code", status: "active", message_count: 1, started_at: 1, updated_at: 1 });
      const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: team, bot_user_id: user, host_user_id: user, conversation_id: conv, name: handle, status: "active", org_role_id: role, created_at: 1 });
      await ctx.db.patch(role, { anchor_id: anchor });
      convs[conv] = handle;
    }
    return { user, team, convs };
  });
  const lease = (c: string, queued_at: number, over: Record<string, unknown> = {}): Promise<Id<"ci_leases">> => t.run(async (ctx: any) => ctx.db.insert("ci_leases", {
    workspace: `team:${team}`, team_id: team, repository: REPO, sha: sha(c), lane: "linux", event: "pull_request", landing: `land/${c}`, status: "queued", attempts: 0, queued_at, updated_at: queued_at, ...over,
  }));
  const running = (host: string, claimed_at: number, heartbeat_at: number) => ({ status: "running", host, run_id: `run-${host}`, attempts: 1, claimed_at, heartbeat_at, updated_at: heartbeat_at });
  const check = async (ms: number) => { setSystemTime(new Date(ms)); return (await t.mutation(internal.ciUnclaimed.check, {}))[0]; };
  const told = (): Promise<Array<readonly [string, string]>> => t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).map((m: any) => [convs[m.conversation_id], m.content as string] as const));
  const claim = async (c: string, ms: number, host = "codecast-ci-4") => {
    setSystemTime(new Date(ms));
    return await t.withIdentity({ subject: `${user}|s` }).mutation(api.ciLeases.claim, { repository: REPO, sha: sha(c), lane: "linux", event: "pull_request", host, run_id: `run-${c}` });
  };
  return { t, team, lease, running, check, told, claim };
}

describe("a landing no host picks up", () => {
  test("alerts for a repository with machines of its own too, with no word of codecast's pool controller", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => { const pool = await ctx.db.query("ci_pools").first(); await ctx.db.patch(pool._id, { repository: "acme/shop", last_host: "line-3" }); });
    await w.lease("a", T0, { repository: "acme/shop" });
    expect(await w.check(T0 + UNCLAIMED_ALERT_MS)).toBe("raised");
    const [[, text]] = (await w.told()) as any;
    expect(text).toContain("No CI host has picked up a acme/shop landing");
    expect(text).toContain("line-3");
    expect(text).not.toContain("On-demand hours");
  });

  test("a repository that reports its own queue: requests its runner leaves unserved are no outage, one its queue waits on is", async () => {
    const w = await world();
    const report = (at: number, queue: Record<string, unknown>) => w.t.run(async (ctx: any) => { const pool = await ctx.db.query("ci_pools").first(); await ctx.db.patch(pool._id, { queue: { machines: 4, busy: 0, ...queue, at } }); });
    await w.lease("a", T0 - 5 * 24 * 60 * MIN);
    await report(T0, { waiting: 0 });
    expect(await w.check(T0)).toBeNull();
    await w.lease("b", T0 + 2 * MIN);
    await report(T0 + 6 * MIN, { waiting: 1, oldest_at: T0 });
    expect(await w.check(T0 + 6 * MIN)).toBeNull();
    await report(T0 + 7 * MIN, { waiting: 1, oldest_at: T0 });
    expect(await w.check(T0 + 7 * MIN)).toBe("raised");
    const [[, text]] = (await w.told()) as any;
    expect(text).toContain(`${"b".repeat(10)} (land/b), asked for 5 minutes ago. 1 landing waiting`);
    // However many it leaves unserved, and for one a host gave back as for a new one.
    for (const over of [{}, { queued_at: T0 - 5 * 24 * 60 * MIN, attempts: 1 }]) {
      const many = await world();
      await many.t.run(async (ctx: any) => {
        const pool = await ctx.db.query("ci_pools").first();
        await ctx.db.patch(pool._id, { queue: { waiting: 1, oldest_at: T0, machines: 4, busy: 0, at: T0 + 7 * MIN } });
      });
      const id = await many.lease("b", T0 + MIN, { updated_at: T0 + MIN, ...over });
      await many.t.run(async (ctx: any) => {
        const { _id, _creationTime, ...row } = await ctx.db.get(id);
        for (let n = 0; n <= WAITING_READ; n++) await ctx.db.insert("ci_leases", { ...row, sha: String(n).padStart(40, "c"), landing: `land/old-${n}`, attempts: 0, queued_at: T0 - 9 * 24 * 60 * MIN + n, updated_at: T0 - 9 * 24 * 60 * MIN + n });
      });
      expect(await many.check(T0 + 7 * MIN)).toBe("raised");
      expect((await many.told())[0]![1]).toContain("(land/b)");
    }
    // The runner itself went silent: every request counts.
    const silent = await world();
    await silent.lease("a", T0 - 60 * MIN);
    await silent.t.run(async (ctx: any) => { const pool = await ctx.db.query("ci_pools").first(); await ctx.db.patch(pool._id, { queue: { waiting: 0, machines: 4, busy: 0, at: T0 - 6 * MIN } }); });
    expect(await silent.check(T0)).toBe("raised");
  });

  test("alerts both roles at five minutes, once for the outage however many wait, and once more when a host claims", async () => {
    const w = await world();
    await w.lease("a", T0);
    await w.lease("b", T0 + MIN);
    expect(await w.check(T0 + UNCLAIMED_ALERT_MS - 1)).toBeNull();
    expect(await w.told()).toEqual([]);

    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("ci_pool_usage", { repository: REPO, month: "2026-12", on_demand_seconds: 40.24 * 3600, updated_at: T0 });
      const pool = await ctx.db.query("ci_pools").first();
      await ctx.db.patch(pool._id, { last_pass: { saw: "codecast-ci-4 refused to start (InsufficientInstanceCapacity)", at: T0 + 4 * MIN } });
    });
    expect(await w.check(T0 + UNCLAIMED_ALERT_MS)).toBe("raised");
    const first = await w.told();
    expect(first.map(([to]) => to).sort()).toEqual(["infra", "release"]);
    for (const [, text] of first) {
      expect(text).toContain(`${"a".repeat(10)} (land/a), asked for 5 minutes ago. 2 landings waiting`);
      expect(text).toContain("last pass, 1 minute ago: codecast-ci-4 refused to start (InsufficientInstanceCapacity)");
      expect(text).toContain(`40.24 used of ${DEC_HOURS} approved`);
    }

    // The outage goes on, and another landing joins it: nobody is told again.
    await w.lease("c", T0 + 6 * MIN);
    for (const m of [6, 7, 20, 40]) expect(await w.check(T0 + m * MIN)).toBeNull();
    expect(await w.told()).toHaveLength(2);

    // A host is back and takes one: one note, though the others still wait behind it.
    expect((await w.claim("a", T0 + 41 * MIN)).claimed).toBe(true);
    expect(await w.check(T0 + 41 * MIN + 1000)).toBe("cleared");
    const after = (await w.told()).slice(2);
    expect(after.map(([to]) => to).sort()).toEqual(["infra", "release"]);
    expect(after[0]![1]).toContain(`codecast-ci-4 took ${"a".repeat(10)} (land/a), 36 minutes after the alert`);
    expect(await w.check(T0 + 42 * MIN)).toBeNull();
    expect(await w.told()).toHaveLength(4);
  });

  test("a claimed or finished request, and a main push, never alert", async () => {
    const w = await world();
    await w.lease("a", T0, { status: "done", conclusion: "success", host: "codecast-ci-4", run_id: "r", attempts: 1, claimed_at: T0 + MIN, updated_at: T0 + 8 * MIN });
    await w.lease("b", T0, { event: "push", landing: undefined });
    expect(await w.check(T0 + 30 * MIN)).toBeNull();
    await w.lease("c", T0, w.running("codecast-ci-4", T0 + MIN, T0 + 30 * MIN));
    expect(await w.check(T0 + 30 * MIN)).toBeNull();
    expect(await w.told()).toEqual([]);
  });

  test("a landing in line behind a live run waits its turn, through the moment between two runs; one whose host died does not hold the alert", async () => {
    const w = await world();
    const run = await w.lease("a", T0 - 5 * MIN, w.running("codecast-ci-4", T0 - 4 * MIN, T0 + 6 * MIN));
    await w.lease("b", T0);
    expect(await w.check(T0 + 6 * MIN)).toBeNull();
    // It ended: the host is about to take the next one.
    await w.t.run((ctx: any) => ctx.db.patch(run, { status: "done", conclusion: "success", updated_at: T0 + 7 * MIN }));
    expect(await w.check(T0 + 7 * MIN + HANDOFF_MS - 1)).toBeNull();
    expect(await w.check(T0 + 7 * MIN + HANDOFF_MS)).toBe("raised");

    const dead = await world();
    await dead.lease("a", T0 - 5 * MIN, dead.running("codecast-ci-4", T0 - 4 * MIN, T0 + 4 * MIN));
    await dead.lease("b", T0);
    expect(await dead.check(T0 + 4 * MIN + LEASE_TTL_MS)).toBeNull();
    expect(await dead.check(T0 + 4 * MIN + LEASE_TTL_MS + 1)).toBe("raised");
  });

  test("another repository's or lane's running hosts do not hold the alert", async () => {
    const w = await world();
    await w.lease("a", T0);
    await w.lease("b", T0, { ...w.running("union-line-6", T0, T0 + 5 * MIN), repository: "union-ai/union-mobile" });
    await w.lease("c", T0, { ...w.running("some-mac", T0, T0 + 5 * MIN), lane: "darwin" });
    expect(await w.check(T0 + 5 * MIN)).toBe("raised");
  });

  test("a run whose host was taken away waits from then, and with nothing else queued still alerts when nobody requeues it", async () => {
    const w = await world();
    await w.lease("a", T0, w.running("codecast-ci-4", T0 + MIN, T0 + 10 * MIN));
    expect(await w.check(T0 + 14 * MIN)).toBeNull();
    expect(await w.check(T0 + 15 * MIN)).toBe("raised");

    const back = await world();
    await back.lease("a", T0, { ...back.running("codecast-ci-4", T0 + MIN, T0 + 10 * MIN) });
    setSystemTime(new Date(T0 + 10 * MIN));
    await back.t.mutation(internal.ciLeases.requeueHostLeases, { repository: REPO, hosts: ["codecast-ci-4"] });
    expect(await back.check(T0 + 14 * MIN)).toBeNull();
    expect(await back.check(T0 + 15 * MIN)).toBe("raised");
    // The claim before the alert is not the host coming back.
    expect(await back.check(T0 + 16 * MIN)).toBeNull();
  });

  test("fires with no pass on record, saying so; a role that cannot be reached is no excuse for the other, and none reached is tried again", async () => {
    const w = await world(["release"]);
    await w.lease("a", T0);
    expect(await w.check(T0 + 5 * MIN)).toBe("raised");
    expect((await w.told()).map(([to]) => to)).toEqual(["release"]);
    expect((await w.told())[0]![1]).toContain("has recorded none yet: it is off, or stops before it can record");
    expect((await w.told())[0]![1]).toContain(`0 used of ${DEC_HOURS} approved`);

    const nobody = await world([]);
    await nobody.lease("a", T0);
    expect(await nobody.check(T0 + 5 * MIN)).toBeNull();
    expect(await nobody.t.run(async (ctx: any) => !!(await ctx.db.query("ci_pools").first()).unclaimed)).toBe(false);
  });

  test("the every-minute metrics poll runs the check, so it does not hang on the pool's own tick", async () => {
    const w = await world();
    await w.t.mutation(internal.metrics.pollDue, {});
    const names = await w.t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).map((f: any) => f.name));
    expect(names.filter((n: string) => n.includes("ciUnclaimed")).map((n: string) => n.split(":")[1]).sort()).toEqual(["check", "checkLooks"]);
  });
});

describe("no look at main works (ct-119290)", () => {
  const HOST = "<item><instanceId>i-0000000000000004</instanceId><instanceState><code>80</code><name>stopped</name></instanceState><launchTime>2026-12-23T18:00:00.000Z</launchTime><instanceLifecycle>spot</instanceLifecycle><tagSet><item><key>Name</key><value>codecast-ci-4</value></item><item><key>codecast-role</key><value>ci-pool</value></item></tagSet></item>";
  /** A world whose real tick looks at a stubbed GitHub; `minute` runs the tick and then the check at that minute. */
  async function looking(roles?: string[]) {
    process.env.CI_POOL_ENABLED = "1";
    process.env.CAST_MACHINES_AWS_ACCESS_KEY_ID = "AKIATEST";
    process.env.CAST_MACHINES_AWS_SECRET_ACCESS_KEY = "secret";
    const w = await world(roles);
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch((await ctx.db.query("github_app_installations").first())._id, { repository_selection: "all" });
      await ctx.db.insert("github_installation_tokens", { installation_id: 1, token: "test-token", expires_at: T0 + 24 * 60 * MIN });
      // The pool has seen main's tip already. A first look would queue it, and that schedules a second pass beside the test's own.
      await ctx.db.patch((await ctx.db.query("ci_pools").first())._id, { seen_head: sha("1") });
    });
    const gh = { down: false };
    const calls = { started: 0 };
    globalThis.fetch = (async (url: unknown, init?: any) => {
      if (String(url).startsWith("https://api.github.com/")) {
        if (gh.down) return new Response("unavailable", { status: 503 });
        if (init?.headers?.["If-None-Match"]) return new Response(null, { status: 304 });
        return String(url).endsWith("/commits/main") ? new Response(sha("1")) : Response.json([{ sha: sha("1"), parents: [] }]);
      }
      if (String(init?.body ?? url).includes("StartInstances")) calls.started++;
      return new Response(`<r>${HOST}</r>`);
    }) as unknown as typeof fetch;
    const tick = async (m: number) => { setSystemTime(new Date(T0 + m * MIN)); return w.t.action(internal.ciPool.tick, {}); };
    const checkLooks = async (m: number) => { setSystemTime(new Date(T0 + m * MIN)); return (await w.t.mutation(internal.ciUnclaimed.checkLooks, {}))[0]; };
    const minute = async (m: number) => { await tick(m); return checkLooks(m); };
    const look = () => w.t.run(async (ctx: any) => (await ctx.db.query("ci_pools").first()).look);
    const setRoles = (status: string) => w.t.run(async (ctx: any) => { for (const r of await ctx.db.query("org_roles").collect()) await ctx.db.patch(r._id, { status }); });
    return { ...w, gh, calls, tick, checkLooks, minute, look, setRoles };
  }

  test("tells each role once at five minutes, with the error and since when, and once more when a look works", async () => {
    const w = await looking();
    expect(await w.minute(0)).toBeNull();
    expect(await w.look()).toEqual({ from: T0, ok_at: T0 });
    w.gh.down = true;
    for (const m of [1, 2, 3, 4]) expect(await w.minute(m)).toBeNull();
    expect(await w.told()).toEqual([]);
    expect(await w.minute(5)).toBe("raised");
    for (const m of [6, 7, 30]) expect(await w.minute(m)).toBeNull();
    const first = await w.told();
    expect(first.map(([to]) => to).sort()).toEqual(["infra", "release"]);
    for (const [, text] of first) {
      expect(text).toContain("has not worked for 5 minutes, since 2026-12-23 22:32 UTC");
      expect(text).toContain("failed: GitHub answered 503: unavailable");
    }

    w.gh.down = false;
    expect(await w.minute(31)).toBe("cleared");
    expect(await w.minute(32)).toBeNull();
    const after = (await w.told()).slice(2);
    expect(after.map(([to]) => to).sort()).toEqual(["infra", "release"]);
    expect(after[0]![1]).toContain("works again, as of 2026-12-23 23:03 UTC. None had worked since 2026-12-23 22:32 UTC. If at most 50 commits landed in between, all of them are queued now. If more did, only the newest is");
    expect(await w.look()).toEqual({ from: T0, ok_at: T0 + 32 * MIN });

    // The next outage is its own.
    w.gh.down = true;
    for (const m of [33, 34, 35, 36]) expect(await w.minute(m)).toBeNull();
    expect(await w.minute(37)).toBe("raised");
    expect(await w.told()).toHaveLength(6);
  });

  test("a one-off failure, again and again with a look that works between, tells nobody", async () => {
    const w = await looking();
    for (let m = 0; m < 12; m++) {
      w.gh.down = m % 2 === 1;
      expect(await w.minute(m)).toBeNull();
    }
    expect((await w.look()).error.text).toContain("503");
    expect(await w.told()).toEqual([]);
  });

  test("a tick that stopped, or never recorded a look, alerts too and says so", async () => {
    const w = await looking();
    await w.minute(0);
    for (const m of [1, 4]) expect(await w.checkLooks(m)).toBeNull();
    expect(await w.checkLooks(5)).toBe("raised");
    expect((await w.told())[0]![1]).toContain("No look is being recorded at all");

    // A pool from before looks were recorded counts from the first check, so shipping this alerts nobody.
    const old = await looking();
    delete process.env.CI_POOL_ENABLED;
    for (const m of [0, 4]) expect(await old.minute(m)).toBeNull();
    expect(await old.minute(5)).toBe("raised");
  });

  test("a repository the GitHub App no longer covers is a failed look, and alerts", async () => {
    const w = await looking();
    await w.minute(0);
    await w.t.run(async (ctx: any) => ctx.db.delete((await ctx.db.query("github_app_installations").first())._id));
    for (const m of [1, 2, 3, 4]) expect(await w.minute(m)).toBeNull();
    expect(await w.minute(5)).toBe("raised");
    expect((await w.told())[0]![1]).toContain("no registered pool the GitHub App covers");
  });

  test("neither role reachable: the alert and the note are each tried again until one is", async () => {
    const w = await looking();
    await w.minute(0);
    w.gh.down = true;
    await w.setRoles("retired");
    for (const m of [1, 2, 3, 4, 5, 6]) expect(await w.minute(m)).toBeNull();
    expect((await w.look()).told).toBeUndefined();
    await w.setRoles("active");
    expect(await w.minute(7)).toBe("raised");
    expect((await w.told())[0]![1]).toContain("for 7 minutes, since 2026-12-23 22:32 UTC");

    w.gh.down = false;
    await w.setRoles("retired");
    expect(await w.minute(8)).toBeNull();
    await w.setRoles("active");
    expect(await w.minute(9)).toBe("cleared");
    expect(await w.told()).toHaveLength(4);

    const one = await looking(["release"]);
    expect(await one.checkLooks(0)).toBeNull();
    expect(await one.checkLooks(5)).toBe("raised");
    expect((await one.told()).map(([to]) => to)).toEqual(["release"]);
  });

  test("a look that cannot be recorded never keeps the tick from waking a host", async () => {
    const w = await looking();
    await w.lease("a", T0);
    const record = recordLook as any;
    const real = record._handler;
    record._handler = async () => { throw new Error("no write"); };
    try {
      expect(await w.tick(0)).toMatchObject({ started: ["i-0000000000000004"] });
    } finally {
      record._handler = real;
    }
    expect(w.calls.started).toBe(1);
    expect(await w.look()).toBeFalsy();
  });
});

describe("the alert says what the pool controller last saw", () => {
  const instance = (id: string, name: string, spot: boolean, state = "stopped") => `<item><instanceId>${id}</instanceId><instanceState><code>80</code><name>${state}</name></instanceState><instanceType>c8id.16xlarge</instanceType><launchTime>2026-12-23T18:00:00.000Z</launchTime>${spot ? "<instanceLifecycle>spot</instanceLifecycle>" : ""}<tagSet><item><key>Name</key><value>${name}</value></item><item><key>codecast-role</key><value>ci-pool</value></item></tagSet></item>`;
  const awsError = (code: string) => new Response(`<Response><Errors><Error><Code>${code}</Code><Message>none</Message></Error></Errors></Response>`, { status: 500 });
  /** The alert after the controller passed each minute up to it (or, `passes`, only that many times), and whether its passes threw. */
  const alertAfter = async (o: { instances: string; start?: string; list?: string; passes?: number }) => {
    process.env.CI_POOL_ENABLED = "1";
    process.env.CI_POOL_ON_DEMAND_HOURS = "0";
    process.env.CAST_MACHINES_AWS_ACCESS_KEY_ID = "AKIATEST";
    process.env.CAST_MACHINES_AWS_SECRET_ACCESS_KEY = "secret";
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => String(init?.body ?? _url).includes("StartInstances")
      ? awsError(o.start ?? "InsufficientInstanceCapacity")
      : o.list ? awsError(o.list) : new Response(`<DescribeInstancesResponse><instancesSet>${o.instances}</instancesSet></DescribeInstancesResponse>`)) as unknown as typeof fetch;
    const w = await world();
    await w.lease("a", T0);
    let threw = 0;
    for (let m = 0; m < (o.passes ?? 5); m++) {
      setSystemTime(new Date(T0 + m * MIN + 1000));
      await w.t.action(internal.ciPool.tick, {}).catch(() => { threw++; });
    }
    expect(await w.check(T0 + 5 * MIN)).toBe("raised");
    return { text: (await w.told())[0]![1], threw };
  };
  const SPOT = instance("i-0000000000000004", "codecast-ci-4", true);
  const ON_DEMAND = instance("i-0000000000000009", "codecast-ci-od-9", false);

  test("a spot host with no capacity, and on-demand hosts past the month's hours", async () => {
    const { text } = await alertAfter({ instances: SPOT + ON_DEMAND });
    expect(text).toContain("last pass, 1 minute ago: codecast-ci-4 refused to start (InsufficientInstanceCapacity)");
    expect(text).toContain("no stopped host would start");
    expect(text).toContain("on-demand off for 2026-12");
    expect((await alertAfter({ instances: ON_DEMAND })).text).toContain("none is stopped and allowed to start");
  });

  test("a host that is up and claims nothing is stopped and named, and the healthy controller is not blamed", async () => {
    const { text, threw } = await alertAfter({ instances: instance("i-0000000000000004", "codecast-ci-4", true, "running") });
    expect(threw).toBe(0);
    expect(text).toContain("last pass, 1 minute ago: stopped codecast-ci-4 (idle); wanted 1 more host(s)");
    expect(text).toContain("hosts it found: codecast-ci-4 (spot) running, on no run");
    expect(text).not.toContain("it is off");
  });

  // Found in review of ct-123187: the bench and the stop hit a host that claimed after the pool read the queue.
  for (const [name, claims] of [["one that claims as the pool finds it deaf keeps its run", true], ["with no claim both stop", false]] as const) test(`of two silent hosts, ${name}`, async () => {
    for (const [k, v] of Object.entries({ CI_POOL_ENABLED: "1", CI_POOL_ON_DEMAND_HOURS: "0", CAST_MACHINES_AWS_ACCESS_KEY_ID: "AKIATEST", CAST_MACHINES_AWS_SECRET_ACCESS_KEY: "secret" })) process.env[k] = v;
    const up = [4, 6].map((n) => instance(`i-000000000000000${n}`, `codecast-ci-${n}`, true, "running")).join("");
    const stopped: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (body.get("Action") === "StopInstances") stopped.push(body.get("InstanceId.1")!);
      return new Response(`<DescribeInstancesResponse><instancesSet>${up}</instancesSet></DescribeInstancesResponse>`);
    }) as unknown as typeof fetch;
    const w = await world();
    const lease = await w.lease("a", T0);
    setSystemTime(new Date(T0 + 4 * MIN));
    const bench = benchDeaf as any, real = bench._handler;
    bench._handler = async (ctx: any, args: unknown) => {
      if (claims) await ctx.db.patch(lease, w.running("codecast-ci-4", Date.now(), Date.now()));
      return await real(ctx, args);
    };
    try { await w.t.action(internal.ciPool.tick, {}); } finally { bench._handler = real; }
    const benched = await w.t.run(async (ctx: any) => (await ctx.db.query("ci_pools").first()).benched.map((b: any) => b.host));
    expect(benched).toEqual(claims ? ["codecast-ci-6"] : ["codecast-ci-4", "codecast-ci-6"]);
    expect(stopped).toEqual(claims ? ["i-0000000000000006"] : ["i-0000000000000004", "i-0000000000000006"]);
  });

  test("an AWS error that ends the pass is kept, with what the pass did first, and still thrown", async () => {
    const start = await alertAfter({ instances: SPOT, start: "UnauthorizedOperation" });
    expect(start.threw).toBe(5);
    expect(start.text).toContain("last pass, 1 minute ago: the pass failed: UnauthorizedOperation. hosts it found: codecast-ci-4 (spot) stopped");
    const list = await alertAfter({ instances: "", list: "AuthFailure" });
    expect(list.threw).toBe(5);
    expect(list.text).toContain("it could not list its hosts, the pass failed: AuthFailure");
  });

  test("a controller that stopped passing is said to have, with its last pass", async () => {
    const { text } = await alertAfter({ instances: SPOT, passes: 1 });
    expect(text).toContain("has recorded none for 5 minutes: it is off, or stops before it can record. Its last, 5 minutes ago: codecast-ci-4 refused");
  });
});
