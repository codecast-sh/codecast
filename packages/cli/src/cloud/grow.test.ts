import { describe, expect, test } from "bun:test";
import { checkoutHere, growPoolHere, type GrowDeps } from "./grow.js";
import { hostActionArgs } from "./hostReports.js";

const pool = { team: "t1", name: "Acme Worker" };
const like = { id: "i-a", provider: "aws", region: "r", user: "ubuntu", keyPath: "/k" } as any;
const ask = { like, size: "t3.2xlarge", pool, repository: "github.com/acme/app" };

function world(over: Partial<GrowDeps> = {}, hosts: any[] = [like]) {
  const did: string[] = [];
  const deps: GrowDeps = {
    hosts: () => hosts,
    patch: (id, p) => { did.push(`patch ${id} ${p.growing ? "growing" : "done"}`); Object.assign(hosts.find((h) => h.id === id), p); },
    launch: async (_l, size, _log, o) => { const h = { ...like, id: "i-new", autoscaled: true }; hosts.push(h); did.push(`launch ${size} ${o?.clean ? "clean" : "copy"}`); o?.onRegistered?.(h.id); return h; },
    provision: async (id) => { did.push(`provision ${id}`); return { code: 0 }; },
    checkoutOf: () => "/src/app",
    ready: async (h) => { did.push(`ready ${h.id}`); return "dev-new"; },
    file: async (d, p) => { did.push(`file ${d} ${p.name}`); },
    ...over,
  };
  return { did, hosts, run: (o = {}) => growPoolHere({ ...ask, ...o }, () => {}, deps.file, deps) };
}

describe("growPoolHere", () => {
  test("launches from a clean image, readies the machine, and files it last", async () => {
    const w = world();
    await w.run();
    expect(w.did).toEqual(["launch t3.2xlarge clean", "patch i-new growing", "ready i-new", "file dev-new Acme Worker", "patch i-new done"]);
  });
  test("finishes a machine an earlier try left, and launches no second one", async () => {
    let fail = true;
    const w = world({ ready: async () => { if (fail) throw new Error("no push yet"); return "dev-new"; } });
    await expect(w.run()).rejects.toThrow("no push yet");
    fail = false;
    w.hosts.find((h) => h.id === "i-new").setupUnfinished = true;
    w.did.length = 0;
    await w.run({ finishOnly: true });
    expect(w.did).toEqual(["provision i-new", "file dev-new Acme Worker", "patch i-new done"]);
  });
  test("pays for nothing without a checkout to ready it from, or when only asked to finish", async () => {
    const bare = world({ checkoutOf: () => undefined });
    await expect(bare.run()).rejects.toThrow("no checkout");
    const none = world();
    await expect(none.run({ finishOnly: true })).rejects.toThrow("at its limit");
    expect([...bare.did, ...none.did]).toEqual([]);
  });
});

test("the checkout is one this computer mirrors, matched by repository whatever the remote's form", () => {
  const row = (sourceRoot: string, over = {}) => ({ host: "u@h", sourceRoot, targetRoot: "/x", ...over }) as any;
  const origins: Record<string, string> = { "/tmp": "https://github.com/acme/app.git", "/usr": "git@github.com:acme/other.git" };
  expect(checkoutHere("github.com/acme/app", [row("/usr"), row("/tmp"), row("/gone")], (r) => origins[r])).toBe("/tmp");
  expect(checkoutHere("github.com/acme/app", [row("/tmp", { retired: true })], (r) => origins[r])).toBeUndefined();
});

test("the server's ask becomes one command, and an incomplete one is refused", () => {
  expect(hostActionArgs("grow", "i-a", undefined, "t3.2xlarge", { pool, repository: "github.com/acme/app", finish_only: true })).toEqual(["hosts", "grow", "i-a", "--type", "t3.2xlarge", "--team", "t1", "--pool", "Acme Worker", "--repo", "github.com/acme/app", "--finish-only"]);
  expect(() => hostActionArgs("grow", "i-a", undefined, "t3.2xlarge", { pool })).toThrow("grow needs");
});
