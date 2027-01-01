import { describe, expect, test } from "bun:test";
import { applyPlan, BUSY_STALE_MS, DEAF_MS, withLeaseDemand, demandFromRows, IDLE_MS, MAX_AWAKE, ON_DEMAND_HOURS, parsePoolHosts, planCiPool, poolSettings, QUEUE_WINDOW_MS, type PoolHost } from "./ciPool";
import { Ec2Error } from "./lib/castMachineAws";

const now = Date.parse("2026-11-28T21:00:00Z");
const host = (name: string, over: Partial<PoolHost> = {}): PoolHost =>
  ({ id: `i-${name.replace(/\D/g, "").padStart(8, "0")}`, name, market: "spot", state: "stopped", startedAt: now - 3 * 3600_000, ...over });
const none = { queued: 0, busy: [], lastActivity: {} };

// Shaped like a real DescribeInstances answer for the pool (codecast-ci-1, 2026-11-28), trimmed.
function instanceXml(o: { id: string; name: string; state: string; code: number; spot: boolean; launch: string; role?: string }) {
  return `<item><instanceId>${o.id}</instanceId><imageId>ami-0fcb94efd00764cf7</imageId><instanceState><code>${o.code}</code><name>${o.state}</name></instanceState>`
    + `<instanceType>c7i.4xlarge</instanceType><launchTime>${o.launch}</launchTime>${o.spot ? "<instanceLifecycle>spot</instanceLifecycle><spotInstanceRequestId>sir-c5983rpk</spotInstanceRequestId>" : ""}`
    + `<tagSet><item><key>aws:ec2launchtemplate:version</key><value>1</value></item><item><key>Name</key><value>${o.name}</value></item>`
    + `<item><key>codecast-role</key><value>${o.role ?? "ci-pool"}</value></item></tagSet>`
    + `<networkInterfaceSet><item><networkInterfaceId>eni-0380b098e4cab522c</networkInterfaceId><attachment><instanceOwnerId>045275879943</instanceOwnerId></attachment></item></networkInterfaceSet></item>`;
}
const describeXml = (...items: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r</requestId><reservationSet><item><reservationId>r-1</reservationId><instancesSet>${items.join("")}</instancesSet></item></reservationSet></DescribeInstancesResponse>`;

describe("parsePoolHosts", () => {
  test("reads each instance's own name, market, state and start, and skips anything without the pool tag", () => {
    const xml = describeXml(
      instanceXml({ id: "i-0cd8f718dbabbba52", name: "codecast-ci-1", state: "running", code: 16, spot: true, launch: "2026-11-28T20:33:21.000Z" }),
      instanceXml({ id: "i-0aaaaaaaaaaaaaaa1", name: "codecast-ci-od-1", state: "stopped", code: 80, spot: false, launch: "2026-11-27T10:00:00.000Z" }),
      instanceXml({ id: "i-0bbbbbbbbbbbbbbb2", name: "convex-prod", state: "running", code: 16, spot: false, launch: "2026-11-01T00:00:00.000Z", role: "prod" }),
    );
    expect(parsePoolHosts(xml)).toEqual([
      { id: "i-0cd8f718dbabbba52", name: "codecast-ci-1", market: "spot", type: "c7i.4xlarge", state: "running", startedAt: Date.parse("2026-11-28T20:33:21Z") },
      { id: "i-0aaaaaaaaaaaaaaa1", name: "codecast-ci-od-1", market: "on-demand", type: "c7i.4xlarge", state: "stopped", startedAt: Date.parse("2026-11-27T10:00:00Z") },
    ]);
  });

  test("reads EC2's own indented XML", () => {
    const xml = describeXml(instanceXml({ id: "i-09b1486610133bd7a", name: "codecast-ci-2", state: "running", code: 16, spot: true, launch: "2026-11-29T03:12:37.000Z" }))
      .replace(/></g, ">\n                    <");
    expect(parsePoolHosts(xml)).toEqual([{ id: "i-09b1486610133bd7a", name: "codecast-ci-2", market: "spot", type: "c7i.4xlarge", state: "running", startedAt: Date.parse("2026-11-29T03:12:37Z") }]);
  });
});

describe("demandFromRows", () => {
  test("a sha with an Actions row and no runner row is queued; a runner row in progress keeps its host busy", () => {
    const d = demandFromRows([
      { sha: "a", kind: "workflow", status: "queued", updated_at: now - 60_000 },
      { sha: "b", kind: "workflow", status: "in_progress", updated_at: now - 60_000 },
      { sha: "b", kind: "runner", status: "in_progress", host: "codecast-ci-1", updated_at: now - 120_000 },
      { sha: "c", kind: "workflow", status: "completed", updated_at: now - QUEUE_WINDOW_MS - 1 },
      { sha: "d", kind: "runner", status: "in_progress", host: "codecast-ci-2", updated_at: now - BUSY_STALE_MS - 1 },
    ], now);
    expect(d.queued).toBe(1);
    expect(d.busy).toEqual(["codecast-ci-1"]);
    expect(d.lastActivity).toEqual({ "codecast-ci-1": now - 120_000, "codecast-ci-2": now - BUSY_STALE_MS - 1 });
  });
});

describe("planCiPool", () => {
  test("nothing queued and nothing awake: nothing to do", () => {
    expect(planCiPool([host("codecast-ci-1"), host("codecast-ci-2")], none, now)).toEqual({ candidates: [], want: 0, stop: [] });
  });

  test("queued work with no free host wakes one, spot before on-demand", () => {
    const od = host("codecast-ci-9", { market: "on-demand" });
    const plan = planCiPool([od, host("codecast-ci-2"), host("codecast-ci-1")], { ...none, queued: 1 }, now);
    expect(plan.want).toBe(1);
    expect(plan.candidates).toEqual([host("codecast-ci-1").id, host("codecast-ci-2").id, od.id]);
  });

  test("within a market the fastest type wakes first, whatever the hosts are named", () => {
    // ct-112575: od-2 (c6id) answered while od-1 (c8id) had capacity only by name order; the type decides now.
    const slow = host("codecast-ci-od-1", { market: "on-demand", type: "c6id.16xlarge" });
    const fast = host("codecast-ci-od-2", { market: "on-demand", type: "c8id.16xlarge" });
    const spot = host("codecast-ci-3", { type: "c7i.16xlarge" });
    expect(planCiPool([slow, fast, spot], { ...none, queued: 1 }, now).candidates).toEqual([spot.id, fast.id, slow.id]);
    // 2027-01-01: each landing woke the generation 5 host for its name, and waited 2 minutes longer than on the next one.
    const [five, six, eight, unnamed] = [["5", "m5d"], ["6", "r6id"], ["7", "c8id"], ["1", ""]].map(([n, t]) => host(`codecast-ci-${n}`, { type: t ? `${t}.16xlarge` : undefined }));
    expect(planCiPool([unnamed, five, six, eight], { ...none, queued: 1 }, now).candidates).toEqual([eight.id, six.id, five.id, unnamed.id]);
  });

  test("a free awake host takes the queued work: nothing starts, and it is not stopped", () => {
    const up = host("codecast-ci-1", { state: "running", startedAt: now - 2 * IDLE_MS });
    expect(planCiPool([up, host("codecast-ci-2")], { ...none, queued: 1 }, now)).toEqual({ candidates: [], want: 0, stop: [] });
  });

  test("a benched host is no free one: another wakes for the queue, and it stops unless a run of it is still going", () => {
    const stuck = host("codecast-ci-od-1", { market: "on-demand", state: "running", startedAt: now });
    const asleep = host("codecast-ci-2"), benchedAsleep = host("codecast-ci-4");
    const benched = ["codecast-ci-od-1", "codecast-ci-4"];
    expect(planCiPool([stuck, asleep, benchedAsleep], { ...none, queued: 1, benched }, now)).toMatchObject({ candidates: [asleep.id], want: 1, stop: [stuck.id] });
    expect(planCiPool([stuck, asleep], { ...none, queued: 1, busy: ["codecast-ci-od-1"], benched }, now)).toMatchObject({ candidates: [asleep.id], stop: [] });
  });

  test("a host up on no run while a landing waits is deaf: it stops and another starts, and a healthy one is left alone", () => {
    const up = host("codecast-ci-4", { state: "running" }), asleep = host("codecast-ci-6");
    const waits = { ...none, queued: 1, landingSince: now - DEAF_MS };
    expect(planCiPool([up, asleep], waits, now)).toEqual({ candidates: [asleep.id], want: 1, stop: [up.id], deaf: [up.name] });
    const left = { candidates: [], want: 0, stop: [] };
    expect(planCiPool([up, asleep], { ...waits, landingSince: now - DEAF_MS + 1 }, now)).toEqual(left);
    expect(planCiPool([{ ...up, startedAt: now - DEAF_MS + 1 }, asleep], waits, now)).toEqual(left);
    expect(planCiPool([up, asleep], { ...waits, lastActivity: { [up.name]: now - 30_000 } }, now)).toEqual(left);
    expect(planCiPool([up, asleep], { ...none, queued: 1 }, now)).toEqual(left);
    expect(planCiPool([up, asleep], { ...waits, busy: [up.name] }, now)).toMatchObject({ want: 1, stop: [] });
  });

  test("a host benched before, with no run shown since, starts only after every other, on-demand ones too", () => {
    const silent = host("codecast-ci-4"), spot = host("codecast-ci-6"), od = host("codecast-ci-od-1", { market: "on-demand" });
    const wakes = { ...none, queued: 1 };
    expect(planCiPool([silent, spot, od], wakes, now).candidates).toEqual([silent.id, spot.id, od.id]);
    expect(planCiPool([silent, spot, od], { ...wakes, doubted: [silent.name] }, now).candidates).toEqual([spot.id, od.id, silent.id]);
    expect(planCiPool([silent], { ...wakes, doubted: [silent.name] }, now)).toMatchObject({ candidates: [silent.id], want: 1 });
  });

  test("a busy host does not count as free", () => {
    const up = host("codecast-ci-1", { state: "running" });
    expect(planCiPool([up, host("codecast-ci-2")], { queued: 1, busy: ["codecast-ci-1"], lastActivity: {} }, now).want).toBe(1);
  });

  test("never more than MAX_AWAKE awake", () => {
    const hosts = Array.from({ length: MAX_AWAKE + 2 }, (_, i) => host(`codecast-ci-${i + 1}`, i < MAX_AWAKE - 1 ? { state: "running" } : {}));
    const busy = hosts.filter((h) => h.state === "running").map((h) => h.name);
    expect(planCiPool(hosts, { queued: 10, busy, lastActivity: {} }, now).want).toBe(1);
  });

  test("a host idle past IDLE_MS is stopped; one that just started or just ran is kept", () => {
    const idle = host("codecast-ci-1", { state: "running", startedAt: now - IDLE_MS - 1 });
    const fresh = host("codecast-ci-2", { state: "running", startedAt: now - 60_000 });
    const ran = host("codecast-ci-3", { state: "running", startedAt: now - 3 * IDLE_MS });
    const plan = planCiPool([idle, fresh, ran], { queued: 0, busy: [], lastActivity: { "codecast-ci-3": now - 60_000 } }, now);
    expect(plan.stop).toEqual([idle.id]);
  });

  test("a busy host is never stopped, however long since its start", () => {
    const up = host("codecast-ci-1", { state: "running", startedAt: now - 10 * IDLE_MS });
    expect(planCiPool([up], { queued: 0, busy: ["codecast-ci-1"], lastActivity: {} }, now).stop).toEqual([]);
  });
});

describe("applyPlan", () => {
  test("a spot host that refuses to start falls through to the next, on-demand last", async () => {
    const calls: string[] = [];
    const call = async (p: Record<string, string>) => {
      calls.push(`${p.Action} ${p["InstanceId.1"]}`);
      if (p["InstanceId.1"] === "i-spot1") throw new Ec2Error("InsufficientInstanceCapacity");
      if (p["InstanceId.1"] === "i-spot2") throw new Ec2Error("IncorrectSpotRequestState");
      return "<ok/>";
    };
    const out = await applyPlan({ candidates: ["i-spot1", "i-spot2", "i-od1", "i-od2"], want: 1, stop: ["i-idle"] }, call, () => {});
    expect(out).toEqual({ started: ["i-od1"], stopped: ["i-idle"] });
    expect(calls).toEqual(["StopInstances i-idle", "StartInstances i-spot1", "StartInstances i-spot2", "StartInstances i-od1"]);
  });

  test("a spot host still settling after a stop is waited for, not replaced by on-demand; a capacity refusal is", async () => {
    const calls: string[] = [];
    const refuse: Record<string, string> = { "i-spot1": "InsufficientInstanceCapacity", "i-spot2": "IncorrectSpotRequestState" };
    const call = async (p: Record<string, string>) => {
      calls.push(p["InstanceId.1"]!);
      if (refuse[p["InstanceId.1"]!]) throw new Ec2Error(refuse[p["InstanceId.1"]!]!);
      return "<ok/>";
    };
    const plan = { candidates: ["i-spot1", "i-spot2", "i-od1"], want: 1, stop: [], onDemand: ["i-od1"] };
    expect(await applyPlan(plan, call, () => {})).toEqual({ started: [], stopped: [] });
    expect(calls).toEqual(["i-spot1", "i-spot2"]);
    calls.length = 0;
    expect(await applyPlan({ ...plan, candidates: ["i-spot1", "i-od1"] }, call, () => {})).toEqual({ started: ["i-od1"], stopped: [] });
  });

  test("the plan names its on-demand candidates", () => {
    const od = host("codecast-ci-od-9", { market: "on-demand" });
    expect(planCiPool([od, host("codecast-ci-2")], { ...none, queued: 1 }, now).onDemand).toEqual([od.id]);
  });

  test("any other AWS error stops the pass", async () => {
    const call = async () => { throw new Ec2Error("UnauthorizedOperation"); };
    await expect(applyPlan({ candidates: ["i-1"], want: 1, stop: [] }, call, () => {})).rejects.toThrow("UnauthorizedOperation");
  });
});

describe("withLeaseDemand", () => {
  const base = { queued: 3, busy: ["codecast-ci-1"], lastActivity: { "codecast-ci-1": now } };
  test("the lease queue replaces commit_ci's stand-in, and its busy hosts add to the runner rows'", () => {
    const lanes = [
      { repository: "codecast-sh/codecast", lane: "darwin", waiting: 9, running: 0, busy_hosts: ["intern-box-m4pro"] },
      { repository: "codecast-sh/codecast", lane: "linux", waiting: 1, running: 1, busy_hosts: ["codecast-ci-2"] },
    ];
    expect(withLeaseDemand(base, lanes)).toEqual({ queued: 1, busy: ["codecast-ci-1", "codecast-ci-2"], lastActivity: base.lastActivity });
  });
  test("no lease module, or no linux lane for the pool: commit_ci decides", () => {
    expect(withLeaseDemand(base, null)).toBe(base);
    expect(withLeaseDemand(base, [{ repository: "acme/app", lane: "linux", waiting: 5, running: 0, busy_hosts: [] }])).toBe(base);
  });
});

describe("demand (convex-test)", () => {
  test("reads only the pool repository's recent commit_ci rows", async () => {
    const { convexTest } = await import("convex-test");
    const schema = (await import("./schema")).default;
    const { allModules } = await import("./testModules.testkit");
    const { internal } = await import("./_generated/api");
    const t = convexTest(schema, allModules);
    const at = Date.now();
    await t.run(async (ctx: any) => {
      const row = (repository: string, sha: string, kind: string, status: string, updated_at: number, host?: string) =>
        ctx.db.insert("commit_ci", { workspace: "user:x", repository, sha, name: "CI", kind, status, started_at: updated_at, updated_at, ...(host ? { host } : {}) });
      await row("codecast-sh/codecast", "a".repeat(40), "workflow", "in_progress", at - 60_000);
      await row("codecast-sh/codecast", "b".repeat(40), "workflow", "in_progress", at - 60_000);
      await row("codecast-sh/codecast", "b".repeat(40), "runner", "in_progress", at - 30_000, "codecast-ci-1");
      await row("codecast-sh/codecast", "c".repeat(40), "workflow", "queued", at - 3 * 3600_000);
      await row("acme/app", "d".repeat(40), "workflow", "queued", at - 60_000);
    });
    const d = await t.query(internal.ciPool.demand, {});
    expect(d.queued).toBe(1);
    expect(d.busy).toEqual(["codecast-ci-1"]);
  });
});

describe("tick (convex-test)", () => {
  test("a pool registration that throws (no team routes the repository) is logged and the tick goes on", async () => {
    const { convexTest } = await import("convex-test");
    const { setSystemTime } = await import("bun:test");
    const schema = (await import("./schema")).default;
    const { allModules } = await import("./testModules.testkit");
    const { internal } = await import("./_generated/api");
    const env = { CI_POOL_ENABLED: process.env.CI_POOL_ENABLED, ID: process.env.CAST_MACHINES_AWS_ACCESS_KEY_ID, SECRET: process.env.CAST_MACHINES_AWS_SECRET_ACCESS_KEY };
    const realFetch = globalThis.fetch;
    const warn = console.warn;
    const warned: string[] = [];
    process.env.CI_POOL_ENABLED = "1";
    process.env.CAST_MACHINES_AWS_ACCESS_KEY_ID = "AKIATEST";
    process.env.CAST_MACHINES_AWS_SECRET_ACCESS_KEY = "secret";
    globalThis.fetch = (async () => new Response(describeXml(instanceXml({ id: "i-0000000000000001", name: "codecast-ci-1", state: "stopped", code: 80, spot: true, launch: "2026-11-28T18:00:00.000Z" })))) as unknown as typeof fetch;
    console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(" ")); };
    // Minute 0 is when the tick registers the pool; no team has the GitHub App on the repository, so it throws.
    setSystemTime(new Date("2026-11-28T22:00:10Z"));
    try {
      const t = convexTest(schema, allModules);
      const out = await t.action(internal.ciPool.tick, {});
      expect(out).toMatchObject({ hosts: 1, queued: 0 });
      expect(warned.some((w) => w.includes("registering codecast-sh/codecast failed") && w.includes("No codecast team"))).toBe(true);
    } finally {
      setSystemTime();
      globalThis.fetch = realFetch;
      console.warn = warn;
      for (const [k, v] of [["CI_POOL_ENABLED", env.CI_POOL_ENABLED], ["CAST_MACHINES_AWS_ACCESS_KEY_ID", env.ID], ["CAST_MACHINES_AWS_SECRET_ACCESS_KEY", env.SECRET]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});

describe("idle window and on-demand cap", () => {
  const running = (name: string, over: Partial<PoolHost> = {}) => host(name, { state: "running", startedAt: now - 60 * 60_000, ...over });
  const quiet = (names: string[], ago: number) => ({ ...none, lastActivity: Object.fromEntries(names.map((n) => [n, now - ago])) });

  test("settings come from the environment, with defaults for absent or bad values", () => {
    expect(poolSettings({}, 0, "2026-11")).toEqual({ idleMs: IDLE_MS, onDemand: true, onDemandHours: ON_DEMAND_HOURS });
    expect(poolSettings({ CI_POOL_IDLE_MINUTES: "2", CI_POOL_ON_DEMAND_HOURS: "10" }, 10 * 3600, "2026-11")).toEqual({ idleMs: 120_000, onDemand: false, onDemandHours: 10 });
    expect(poolSettings({ CI_POOL_IDLE_MINUTES: "soon", CI_POOL_ON_DEMAND_HOURS: "-1" }, 0, "2026-11")).toMatchObject({ idleMs: IDLE_MS, onDemandHours: ON_DEMAND_HOURS });
  });

  test("December 2026 has 95 on-demand hours, January is back at the default, and the environment wins in both", () => {
    const used = 40.24 * 3600;
    expect(poolSettings({}, used, "2026-12")).toMatchObject({ onDemand: true, onDemandHours: 95 });
    expect(poolSettings({}, 95 * 3600, "2026-12").onDemand).toBe(false);
    expect(poolSettings({}, used, "2027-01")).toMatchObject({ onDemand: false, onDemandHours: ON_DEMAND_HOURS });
    for (const month of ["2026-12", "2027-01"]) expect(poolSettings({ CI_POOL_ON_DEMAND_HOURS: "10" }, used, month)).toMatchObject({ onDemand: false, onDemandHours: 10 });
  });

  test("a spot host stops at the configured window, an on-demand host after a minute", () => {
    const spot = running("codecast-ci-1");
    const od = running("codecast-ci-od-9", { market: "on-demand" });
    const s = { idleMs: 10 * 60_000, onDemand: true };
    expect(planCiPool([spot, od], quiet([spot.name, od.name], 2 * 60_000), now, s).stop).toEqual([od.id]);
    expect(planCiPool([spot, od], quiet([spot.name, od.name], 10 * 60_000), now, s).stop).toEqual([od.id, spot.id]);
  });

  test("queued work keeps a free host; the on-demand one goes first when there are more free hosts than work", () => {
    const spot = running("codecast-ci-1");
    const od = running("codecast-ci-od-9", { market: "on-demand" });
    expect(planCiPool([spot, od], { ...quiet([spot.name, od.name], IDLE_MS), queued: 1 }, now).stop).toEqual([od.id]);
  });

  test("once the month's on-demand hours are spent: no on-demand start, and a free one stops even with work queued", () => {
    const od = host("codecast-ci-od-9", { market: "on-demand" });
    const off = { idleMs: IDLE_MS, onDemand: false };
    expect(planCiPool([od, host("codecast-ci-1")], { ...none, queued: 1 }, now, off)).toEqual({ candidates: [host("codecast-ci-1").id], want: 1, stop: [] });
    expect(planCiPool([od], { ...none, queued: 1 }, now, off)).toEqual({ candidates: [], want: 0, stop: [], none: 1 });
    const up = running("codecast-ci-od-9", { market: "on-demand", startedAt: now - 30_000 });
    expect(planCiPool([up], { ...none, queued: 2 }, now, off).stop).toEqual([up.id]);
    // A run in progress on it finishes first.
    expect(planCiPool([up], { queued: 2, busy: [up.name], lastActivity: {} }, now, off).stop).toEqual([]);
  });
});
