import { describe, expect, test } from "bun:test";
import { poolFields } from "../browser/poolHost.js";
import { launchArgs } from "./autoscale.js";
import { checkoutHere, growPoolHere, growthRoom, type GrowDeps, type PoolRow } from "./grow.js";
import { hostActionArgs } from "./hostReports.js";

const pool = { team: "t1", name: "Acme Worker" };
const like = { id: "i-a", deviceId: "dev-a", provider: "aws", region: "r", user: "ubuntu", keyPath: "/k" } as any;
const ask = { like, pool, repository: "github.com/acme/app" };
const template = (over: object = {}): PoolRow => ({ device_id: "dev-a", routing_pool: pool, cloud_autoscale: { enabled: true, max_extra: 1, size: "t3.2xlarge" }, cloud_host: { instance_id: "i-a", state: "running" }, ...over });

function world(over: Partial<GrowDeps> = {}, hosts: any[] = [like], rows: PoolRow[] = [template()]) {
  const did: string[] = [];
  // What `cast hosts create` does first: the machine is in the registry before its setup starts.
  const register = (p: any) => { const h = { ...like, id: "i-new", deviceId: undefined, setupUnfinished: true, ...poolFields({ autoscaled: true, poolTeam: p?.team, poolName: p?.name }) }; hosts.push(h); return h; };
  const deps: GrowDeps = {
    rows: async () => rows,
    gone: () => false,
    hosts: () => hosts,
    patch: (id, p) => { did.push(`done ${id}`); Object.assign(hosts.find((h) => h.id === id), p); },
    launch: async (_l, size, _log, p) => { const h = register(p); did.push(`launch ${size}`); h.setupUnfinished = undefined; return h; },
    provision: async (id) => { did.push(`provision ${id}`); hosts.find((h) => h.id === id).setupUnfinished = undefined; return { code: 0 }; },
    checkoutOf: () => "/src/app",
    ready: async (h) => { did.push(`ready ${h.id}`); return "dev-new"; },
    file: async (d, p) => { did.push(`file ${d} ${p.name}`); },
    ...over,
  };
  return { did, hosts, rows, register, run: (o = {}) => growPoolHere({ ...ask, ...o }, () => {}, deps, deps) };
}

describe("growPoolHere", () => {
  test("adds the size the policy names now, readies the machine, and files it last", async () => {
    const w = world();
    await w.run();
    expect(w.did).toEqual(["launch t3.2xlarge", "ready i-new", "file dev-new Acme Worker", "done i-new"]);
  });
  test("pays for nothing when another placement took the last place, or the policy was switched off, since the server asked", async () => {
    const taken = world({}, [like, { ...like, id: "i-b", deviceId: "dev-b", autoscaled: true }], [template(), { device_id: "dev-b", routing_pool: pool, cloud_host: { instance_id: "i-b", autoscaled: true, state: "running" } }]);
    await expect(taken.run()).rejects.toThrow("already added 1 of 1");
    // Launched a moment ago, so the server lists nothing of it yet.
    const unlisted = world({}, [like, { ...like, id: "i-b", deviceId: undefined, autoscaled: true }]);
    await expect(unlisted.run()).rejects.toThrow("already added 1 of 1");
    const off = world({}, [like], [template({ cloud_autoscale: { enabled: false, max_extra: 1, size: "t3.2xlarge" } })]);
    await expect(off.run()).rejects.toThrow("may not add machines any more");
    expect([...taken.did, ...unlisted.did, ...off.did]).toEqual([]);
  });
  test("a launch cut off during setup is finished by the next try, never bought again", async () => {
    const w = world({ launch: async (_l, _s, _log, p) => { w.register(p); throw new Error("killed during setup"); } });
    await expect(w.run()).rejects.toThrow("killed during setup");
    await w.run({ finishOnly: true });
    expect(w.did).toEqual(["provision i-new", "ready i-new", "file dev-new Acme Worker", "done i-new"]);
  });
  test("pays for nothing without a checkout to ready it from, or when only asked to finish", async () => {
    const bare = world({ checkoutOf: () => undefined });
    await expect(bare.run()).rejects.toThrow("no checkout");
    const none = world();
    await expect(none.run({ finishOnly: true })).rejects.toThrow("at its limit");
    expect([...bare.did, ...none.did]).toEqual([]);
  });
});

test("another pool's additions and ones that are gone leave the cap alone", () => {
  const extra = (id: string) => ({ ...like, id, deviceId: undefined, autoscaled: true });
  const rows = [template(), { device_id: "dev-o", routing_pool: { team: "t2", name: "Other" }, cloud_host: { instance_id: "i-o", autoscaled: true, state: "running" } }];
  expect(growthRoom(like, pool, rows, [like, extra("i-o"), extra("i-gone")], (h) => h.id === "i-gone")).toEqual({ size: "t3.2xlarge" });
  expect(growthRoom(like, pool, rows, [{ ...extra("i-g"), growing: { team: "t2", name: "Other" } }], () => false)).toEqual({ size: "t3.2xlarge" });
});

test("a launch for a pool starts from plain Ubuntu, on the login and disk made for it, and names the pool from its first registry entry", () => {
  expect(launchArgs(like, "t3.2xlarge", pool).slice(-9)).toEqual(["--clean", "--profile", "codecast-grow", "--disk", "300", "--pool-team", "t1", "--pool-name", "Acme Worker"]);
  expect(launchArgs(like, "t3.2xlarge")).toEqual(["hosts", "create", "linux", "--like", "i-a", "--type", "t3.2xlarge", "--autoscaled"]);
  expect(poolFields({ autoscaled: true, poolTeam: "t1", poolName: "Acme Worker" })).toEqual({ autoscaled: true, growing: pool });
  expect(poolFields({})).toEqual({});
});

test("the checkout is one this computer mirrors, matched by repository whatever the remote's form", () => {
  const row = (sourceRoot: string, over = {}) => ({ host: "u@h", sourceRoot, targetRoot: "/x", ...over }) as any;
  const origins: Record<string, string> = { "/tmp": "https://github.com/acme/app.git", "/usr": "git@github.com:acme/other.git" };
  expect(checkoutHere("github.com/acme/app", [row("/usr"), row("/tmp"), row("/gone")], (r) => origins[r])).toBe("/tmp");
  expect(checkoutHere("github.com/acme/app", [row("/tmp", { retired: true })], (r) => origins[r])).toBeUndefined();
});

test("the server's ask becomes one command, and an incomplete one is refused", () => {
  expect(hostActionArgs("grow", "i-a", undefined, undefined, { pool, repository: "github.com/acme/app", finish_only: true })).toEqual(["hosts", "grow", "i-a", "--team", "t1", "--pool", "Acme Worker", "--repo", "github.com/acme/app", "--finish-only"]);
  expect(() => hostActionArgs("grow", "i-a", undefined, undefined, { pool })).toThrow("grow needs");
});
