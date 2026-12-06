// The CI pool's daemon tick against a real bare mirror whose origin moves: it queues each first-parent commit main
// gained, claims queued shas only into free slots, starts `cast ci run --lease`, and frees a slot when its run's
// process is gone. The lease rules themselves (one winner, takeover after 2 minutes) are ciLeases.test.ts's.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { castArgv, readPoolMarker, tickCiPool, type PoolMarker } from "./ciPoolHost.js";
import { sh } from "./ciRun/executor.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "castci-pool-"));
const HOME = process.env.HOME;
beforeAll(() => { process.env.HOME = path.join(tmp, "home"); mkdirSync(process.env.HOME, { recursive: true }); });
afterAll(() => { process.env.HOME = HOME; rmSync(tmp, { recursive: true, force: true }); });

const g = (dir: string, ...a: string[]) => {
  const r = sh("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  if (r.code !== 0) throw new Error(r.err);
  return r.out;
};

function world() {
  const origin = path.join(tmp, "origin");
  mkdirSync(origin, { recursive: true });
  g(origin, "init", "-q", "-b", "main");
  const commit = (m: string) => { writeFileSync(path.join(origin, `${m}.txt`), m); g(origin, "add", "."); g(origin, "commit", "-qm", m); return g(origin, "rev-parse", "HEAD"); };
  const c1 = commit("one");
  const mirror = path.join(tmp, "mirror.git");
  sh("git", ["clone", "-q", "--bare", origin, mirror]);
  return { origin, mirror, commit, c1 };
}

/** A lease server's routes as the tick calls them, holding what a test needs to see. */
function fakeServer() {
  const queue: Array<{ sha: string; before?: string }> = [];
  const claimed: string[] = [];
  const calls: string[] = [];
  const post = async (route: string, body: any) => {
    calls.push(route);
    if (route.endsWith("/enqueue")) { for (const c of body.commits) if (!queue.some((q) => q.sha === c.sha)) queue.push(c); return { added: body.commits.length }; }
    if (route.endsWith("/pending")) return { leases: queue.filter((q) => !claimed.includes(q.sha)).map((q) => ({ ...q, event: "push", before: q.before ?? null })) };
    if (route.endsWith("/claim")) { claimed.push(body.sha); return { claimed: true }; }
    if (route.endsWith("/register-pool")) { calls.push(`register ${body.repository} ${body.lanes.join(",")}`); return { registered: true }; }
    throw new Error(`unexpected ${route}`);
  };
  return { queue, claimed, calls, post };
}

describe("the CI pool's daemon tick", () => {
  test("queues what main gained, oldest first, and claims into free slots only", async () => {
    const w = world();
    const marker: PoolMarker = { role: "ci", pool: "p", repo: "o/r", host: "codecast-ci-1", slots: 1, mirror: w.mirror, lanes: ["linux"] };
    const server = fakeServer();
    const started: string[][] = [];
    // A run's process that is still alive: this test's own pid.
    const spawnRun = (argv: string[]) => { started.push(argv); return process.pid; };
    await tickCiPool({ marker, post: server.post, log: () => {}, spawnRun });
    expect(server.queue.map((q) => q.sha)).toEqual([w.c1]);
    expect(server.calls).toContain("register o/r linux");
    expect(started).toHaveLength(1);
    const argv = started[0]!;
    expect(argv.slice(argv.indexOf("ci"), argv.indexOf("--lease"))).toEqual(["ci", "run", w.c1]);
    expect(argv.slice(argv.indexOf("--os"))).toEqual(["--os", "linux", "--repository", "o/r"]);
    expect(started[0]).toContain("--repository");
    expect(started[0]![started[0]!.indexOf("--lease") + 1]).toMatch(new RegExp(`^${w.c1.slice(0, 12)}-[0-9a-z]+$`));

    // Two pushes land; the one slot is busy, so they are queued and none is claimed.
    const c2 = w.commit("two");
    const c3 = w.commit("three");
    await tickCiPool({ marker, post: server.post, log: () => {}, spawnRun });
    expect(server.queue.map((q) => q.sha)).toEqual([w.c1, c2, c3]);
    expect(server.queue[2]).toEqual({ sha: c3, before: c2 });
    expect(started).toHaveLength(1);

    // The run's process is gone (a pid that cannot be alive): its slot frees, and the oldest waiting sha goes next.
    const dead = { ...marker };
    const state = path.join(process.env.HOME!, ".codecast", "ci-pool", "state.json");
    const s = JSON.parse(await Bun.file(state).text());
    s.runs[0].pid = 2 ** 22 + 12345;
    writeFileSync(state, JSON.stringify(s));
    await tickCiPool({ marker: dead, post: server.post, log: () => {}, spawnRun });
    expect(started).toHaveLength(2);
    expect(started[1]).toContain(c2);
    expect(started[1]!.slice(started[1]!.indexOf("--before"), started[1]!.indexOf("--before") + 2)).toEqual(["--before", w.c1]);
  });

  test("a queued push that is not on the pool's branch is refused, and a run that never started gives its lease back", async () => {
    const dir = mkdtempSync(path.join(tmp, "refuse-"));
    const origin = path.join(dir, "origin");
    mkdirSync(origin);
    g(origin, "init", "-q", "-b", "main");
    writeFileSync(path.join(origin, "a.txt"), "a");
    g(origin, "add", ".");
    g(origin, "commit", "-qm", "a");
    const onMain = g(origin, "rev-parse", "HEAD");
    const mirror = path.join(dir, "mirror.git");
    sh("git", ["clone", "-q", "--bare", origin, mirror]);
    // A sha that never landed on main (a fork's pull request head, say) sitting in the queue as a push.
    const elsewhere = "ab".repeat(20);
    const finished: Array<{ sha: string; conclusion: string }> = [];
    const released: string[] = [];
    const post = async (route: string, body: any) => {
      if (route.endsWith("/enqueue") || route.endsWith("/register-pool")) return {};
      if (route.endsWith("/pending")) return { leases: [{ sha: elsewhere, event: "push" }, { sha: onMain, event: "push" }] };
      if (route.endsWith("/claim")) return { claimed: true };
      if (route.endsWith("/finish")) { finished.push({ sha: body.sha, conclusion: body.conclusion }); return { finished: true }; }
      if (route.endsWith("/release")) { released.push(body.sha); return { released: true }; }
      throw new Error(`unexpected ${route}`);
    };
    const marker: PoolMarker = { role: "ci", pool: "p", repo: "o/r", host: "codecast-ci-1", slots: 50, mirror, lanes: ["linux"] };
    const started: string[][] = [];
    await tickCiPool({ marker, post, log: () => {}, spawnRun: (argv) => { started.push(argv); return null; } });
    expect(finished).toEqual([{ sha: elsewhere, conclusion: "refused" }]);
    expect(started.map((a) => a[a.indexOf("run") + 1])).toEqual([onMain]);
    expect(released).toEqual([onMain]);
  });

  test("a post that throws after a run started still records that run, so the next tick counts its slot", async () => {
    const dir = mkdtempSync(path.join(tmp, "throw-"));
    const origin = path.join(dir, "origin");
    mkdirSync(origin);
    g(origin, "init", "-q", "-b", "main");
    const shas: string[] = [];
    for (const m of ["a", "b"]) { writeFileSync(path.join(origin, `${m}.txt`), m); g(origin, "add", "."); g(origin, "commit", "-qm", m); shas.push(g(origin, "rev-parse", "HEAD")); }
    const mirror = path.join(dir, "mirror.git");
    sh("git", ["clone", "-q", "--bare", origin, mirror]);
    let claims = 0;
    const post = async (route: string) => {
      if (route.endsWith("/enqueue") || route.endsWith("/register-pool")) return {};
      if (route.endsWith("/pending")) return { leases: shas.map((sha) => ({ sha, event: "push" })) };
      if (route.endsWith("/claim")) { if (++claims > 1) throw new Error("network down"); return { claimed: true }; }
      throw new Error(`unexpected ${route}`);
    };
    const marker: PoolMarker = { role: "ci", pool: "p", repo: "o/r", host: "codecast-ci-1", slots: 50, mirror, lanes: ["linux"] };
    const prevHome = process.env.HOME;
    process.env.HOME = path.join(dir, "home");
    try {
      await expect(tickCiPool({ marker, post, log: () => {}, spawnRun: () => process.pid })).rejects.toThrow("network down");
      const state = JSON.parse(await Bun.file(path.join(process.env.HOME, ".codecast", "ci-pool", "state.json")).text());
      expect(state.runs.map((r: { sha: string }) => r.sha)).toEqual([shas[0]]);
    } finally {
      process.env.HOME = prevHome;
    }
  });

  test("a machine without the role marker is not in a pool; a daemon run from source starts the CLI's entry", () => {
    expect(readPoolMarker(path.join(tmp, "nope.json"))).toBeNull();
    const f = path.join(tmp, "pool.json");
    writeFileSync(f, JSON.stringify({ role: "ci", pool: "codecast-ci", repo: "codecast-sh/codecast", host: "codecast-ci-1", slots: 1 }));
    expect(readPoolMarker(f)).toMatchObject({ repo: "codecast-sh/codecast", host: "codecast-ci-1", slots: 1 });
    expect(castArgv("/usr/local/bin/cast", "/whatever")).toEqual(["/usr/local/bin/cast"]);
    expect(castArgv("/x/bun", path.join(import.meta.dir, "daemon.ts"))).toEqual(["/x/bun", path.join(import.meta.dir, "index.ts")]);
  });
});
