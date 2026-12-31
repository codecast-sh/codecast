// The CI pool's daemon tick against a real bare mirror whose origin moves: it queues each first-parent commit main
// gained, claims queued shas only into free slots, starts `cast ci run --lease`, and frees a slot when its run's
// process is gone. The lease rules themselves (one winner, takeover after 2 minutes) are ciLeases.test.ts's.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { entryArgv } from "./bunIsolation.js";
import path from "node:path";
import { castArgv, readPoolMarker, tickCiPool, type PoolMarker } from "./ciPoolHost.js";
import { sh } from "./ciRun/executor.js";
import { markAvoid, type HostReadings } from "./ciRun/host.js";

// Every test drives real git against a real mirror: 1-4s each on a loaded Mac, 7s at worst, where bun's 5s default
// stops a test whose body then keeps running and fails the next one.
setDefaultTimeout(30_000);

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

  test("logs how many wait when more do than it was shown, once, and when all are shown again; an older server says nothing", async () => {
    const dir = mkdtempSync(path.join(tmp, "more-"));
    const marker: PoolMarker = { role: "ci", pool: "p", repo: "o/r", host: "codecast-ci-1", slots: 1, mirror: path.join(dir, "none.git"), lanes: ["darwin"] };
    let waiting: unknown;
    const post = async (route: string) => (route.endsWith("/pending") ? { leases: [], ...(waiting ? { waiting } : {}) } : {});
    const lines: string[] = [];
    const tick = async (w?: unknown) => { waiting = w; lines.length = 0; await tickCiPool({ marker, post, log: (l) => lines.push(l), spawnRun: () => null }); return lines.filter((l) => l.includes("shown")); };
    const kinds = { landing: { count: 500, at_least: true }, main: { count: 1, at_least: false } };
    expect(await tick()).toEqual([]);
    expect(await tick({ ...kinds, more: true })).toEqual(["ci pool: o/r darwin: at least 500 landing(s) and 1 main run(s) wait, 0 shown"]);
    expect(await tick({ ...kinds, more: true })).toEqual([]);
    expect(await tick({ ...kinds, more: false })).toEqual(["ci pool: o/r darwin: everything waiting is shown again"]);
    expect(await tick({ ...kinds, more: false })).toEqual([]);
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
    const released: unknown[] = [];
    const post = async (route: string, body: any) => {
      if (route.endsWith("/enqueue") || route.endsWith("/register-pool")) return {};
      if (route.endsWith("/pending")) return { leases: [{ sha: elsewhere, event: "push" }, { sha: onMain, event: "push" }, { sha: onMain, event: "pull_request" }] };
      if (route.endsWith("/claim")) return { claimed: true };
      if (route.endsWith("/finish")) { finished.push({ sha: body.sha, conclusion: body.conclusion }); return { finished: true }; }
      if (route.endsWith("/release")) { released.push([body.sha, body.unstarted]); return { released: true }; }
      throw new Error(`unexpected ${route}`);
    };
    const marker: PoolMarker = { role: "ci", pool: "p", repo: "o/r", host: "codecast-ci-1", slots: 50, mirror, lanes: ["linux"] };
    const started: string[][] = [];
    await withHome(path.join(dir, "home"), () => tickCiPool({ marker, post, log: () => {}, spawnRun: (argv) => { started.push(argv); return null; } }));
    expect(finished).toEqual([{ sha: elsewhere, conclusion: "refused" }]);
    expect(started.map((a) => a[a.indexOf("run") + 1])).toEqual([onMain]);
    // A run that could not start is said to be one, and no other sha is tried on this host now.
    expect(released).toEqual([[onMain, true]]);
  });

  test("a host claims only the runs ci.toml lets it start at once, leaving the rest queued for another host", async () => {
    const w = hostWorld("runs-per-host", "runs_per_host = 1\n");
    const second = "cd".repeat(20);
    const claims: string[] = [];
    const post = async (route: string, body: any) => {
      if (route.endsWith("/claim")) claims.push(body.sha);
      if (route.endsWith("/pending")) return { leases: [{ sha: w.sha, event: "push" }, { sha: second, event: "push" }] };
      return w.post(route, body);
    };
    const started: string[][] = [];
    await withHome(w.home, () => tickCiPool({ marker: { ...w.marker, slots: 5 }, post, log: () => {}, spawnRun: (a) => { started.push(a); return process.pid; }, readings: () => idle }));
    // Five sandboxes, but runs_per_host defaults to 1: the second sha stays unclaimed.
    expect(claims).toEqual([w.sha]);
    expect(started).toHaveLength(1);
  });

  test("a host that cannot fetch main hands its one claim back as unstarted, and claims no more", async () => {
    const w = hostWorld("no-origin", "runs_per_host = 2\n");
    sh("git", ["-C", w.marker.mirror!, "remote", "set-url", "origin", path.join(tmp, "nowhere")]);
    const claims: string[] = [], released: unknown[] = [], started: string[][] = [];
    const unknown = ["ab".repeat(20), "cd".repeat(20)];
    const post = async (route: string, body: any) => {
      if (route.endsWith("/claim")) claims.push(body.sha);
      if (route.endsWith("/release")) { released.push([body.sha, body.unstarted]); return { released: true }; }
      if (route.endsWith("/pending")) return { leases: unknown.map((sha) => ({ sha, event: "push" })) };
      return w.post(route, body);
    };
    await withHome(w.home, () => tickCiPool({ marker: { ...w.marker, slots: 5 }, post, log: () => {}, spawnRun: (x) => { started.push(x); return process.pid; }, readings: () => idle }));
    expect(claims).toEqual([unknown[0]!]);
    expect(released).toEqual([[unknown[0], true]]);
    expect(started).toEqual([]);
  });

  test("a cleared fork's lease starts its run with the pull request it came from", async () => {
    const w = hostWorld("fork-pr", "runs_per_host = 1\n");
    const lease = { sha: "ef".repeat(20), event: "pull_request", landing: "fix", fork_pr: 7 };
    const post = async (route: string, body: any) => (route.endsWith("/pending") ? { leases: [lease] } : w.post(route, body));
    const started: string[][] = [];
    await withHome(w.home, () => tickCiPool({ marker: w.marker, post, log: () => {}, spawnRun: (a) => { started.push(a); return process.pid; }, readings: () => idle }));
    expect(started).toHaveLength(1);
    expect(started[0]!.join(" ")).toContain("--event pull_request --landing fix --fork-pr 7");
  });

  test("a mirror older than the head the host last saw is fetched before a queued push is refused as not on main", async () => {
    const dir = mkdtempSync(path.join(tmp, "stale-"));
    const origin = path.join(dir, "origin");
    mkdirSync(origin);
    g(origin, "init", "-q", "-b", "main");
    const commit = (m: string) => { writeFileSync(path.join(origin, `${m}.txt`), m); g(origin, "add", "."); g(origin, "commit", "-qm", m); return g(origin, "rev-parse", "HEAD"); };
    commit("one");
    const mirror = path.join(dir, "mirror.git");
    sh("git", ["clone", "-q", "--bare", origin, mirror]);
    const landed = commit("landed");
    // The host saw main at `landed` before a stop; its mirror came back from the image without it.
    const home = path.join(dir, "home");
    mkdirSync(path.join(home, ".codecast", "ci-pool"), { recursive: true });
    writeFileSync(path.join(home, ".codecast", "ci-pool", "state.json"), JSON.stringify({ lastHead: landed, runs: [], registeredAt: Date.now() }));
    const finished: string[] = [];
    const post = async (route: string, body: any) => {
      if (route.endsWith("/pending")) return { leases: [{ sha: landed, event: "push" }] };
      if (route.endsWith("/claim")) return { claimed: true };
      if (route.endsWith("/finish")) { finished.push(body.conclusion); return {}; }
      return {};
    };
    const started: string[][] = [];
    const marker: PoolMarker = { role: "ci", pool: "p", repo: "o/r", host: "codecast-ci-2", slots: 1, mirror, lanes: ["linux"] };
    await withHome(home, () => tickCiPool({ marker, post, log: () => {}, spawnRun: (a) => { started.push(a); return process.pid; }, readings: () => idle }));
    expect(finished).toEqual([]);
    expect(started.map((a) => a[a.indexOf("run") + 1])).toEqual([landed]);
  });

  test("a post that throws after a run started still records that run, so the next tick counts its slot", async () => {
    const dir = mkdtempSync(path.join(tmp, "throw-"));
    const origin = path.join(dir, "origin");
    mkdirSync(origin);
    g(origin, "init", "-q", "-b", "main");
    // Two runs at once, so the tick claims both shas.
    mkdirSync(path.join(origin, ".codecast"));
    writeFileSync(path.join(origin, ".codecast", "ci.toml"), "runs_per_host = 2\n");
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

  /** A repository whose main carries `ci.toml`, mirrored, with one commit queued; HOME is the test's own. */
  function hostWorld(name: string, ciToml: string, running: Array<{ sha: string; host: string; status: string }> = []) {
    const dir = mkdtempSync(path.join(tmp, `${name}-`));
    const origin = path.join(dir, "origin");
    mkdirSync(path.join(origin, ".codecast"), { recursive: true });
    g(origin, "init", "-q", "-b", "main");
    writeFileSync(path.join(origin, ".codecast", "ci.toml"), ciToml);
    g(origin, "add", ".");
    g(origin, "commit", "-qm", "ci.toml");
    const sha = g(origin, "rev-parse", "HEAD");
    const mirror = path.join(dir, "mirror.git");
    sh("git", ["clone", "-q", "--bare", origin, mirror]);
    const calls: string[] = [];
    const post = async (route: string, body: any) => {
      calls.push(route.split("/").pop()!);
      if (route.endsWith("/enqueue") || route.endsWith("/register-pool")) return {};
      if (route.endsWith("/pending")) return { leases: [{ sha, event: "push" }], running };
      if (route.endsWith("/claim")) return { claimed: true, lease: { sha: body.sha, attempts: 2 } };
      throw new Error(`unexpected ${route}`);
    };
    const marker: PoolMarker = { role: "ci", pool: "p", repo: "o/r", host: "line-2", slots: 1, mirror, lanes: ["linux"] };
    return { dir, sha, post, calls, marker, home: path.join(dir, "home") };
  }

  async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
    const prev = process.env.HOME;
    process.env.HOME = home;
    try { return await fn(); } finally { process.env.HOME = prev; }
  }

  const busy: HostReadings = { memAvailableGiB: 12.4, cpuSomeAvg60: 31, memoryFullAvg60: 0.2, ioFullAvg60: 0, load1: 48 };
  const idle: HostReadings = { memAvailableGiB: 70, cpuSomeAvg60: 2, memoryFullAvg60: 0, ioFullAvg60: 0, load1: 4 };
  const ADMIT = "[host]\nmin_mem_available_gib = 26\nmax_memory_full_avg60 = 5\nmax_cpu_some_avg60 = 20\n";

  test("a host below ci.toml's admission claims nothing and leaves the lease queued, saying why once", async () => {
    const w = hostWorld("admit", ADMIT);
    const logs: string[] = [];
    const started: string[][] = [];
    await withHome(w.home, async () => {
      for (let i = 0; i < 2; i++) await tickCiPool({ marker: w.marker, post: w.post, log: (l) => logs.push(l), spawnRun: (a) => { started.push(a); return process.pid; }, readings: () => busy });
      expect(w.calls).not.toContain("claim");
      expect(w.calls).not.toContain("pending");
      expect(started).toEqual([]);
      expect(logs.filter((l) => l.includes("takes no run"))).toEqual(["ci pool: line-2 takes no run now: 12.4 GiB free < 26 (12.4 GiB free, cpu 31%, mem 0.2%, io 0%, load 48); queued shas wait for another host"]);

      // The host frees up: it claims, and tells the run which claim of the lease it is.
      await tickCiPool({ marker: w.marker, post: w.post, log: (l) => logs.push(l), spawnRun: (a) => { started.push(a); return process.pid; }, readings: () => idle });
      expect(logs).toContain("ci pool: line-2 admits runs again");
      expect(started).toHaveLength(1);
      expect(started[0]!.slice(started[0]!.indexOf("--attempt"), started[0]!.indexOf("--attempt") + 2)).toEqual(["--attempt", "2"]);
    });
  });

  test("the pool registers with ci.toml's runner name, and a refused name still registers the pool and lets it run", async () => {
    const w = hostWorld("named", 'name = "Union CI"\n');
    const registered: Array<string | null> = [];
    const logs: string[] = [];
    const started: string[][] = [];
    const post = async (route: string, body: any) => {
      if (route.endsWith("/register-pool")) {
        registered.push(body.name ?? null);
        if (body.name) throw new Error("not a runner name");
        return {};
      }
      return w.post(route, body);
    };
    await withHome(w.home, () => tickCiPool({ marker: w.marker, post, log: (l) => logs.push(l), spawnRun: (a) => { started.push(a); return process.pid; }, readings: () => idle }));
    // The hourly registration (no name read yet), then the name ci.toml gave, refused, then the pool without it.
    expect(registered).toEqual([null, "Union CI", null]);
    expect(logs.some((l) => l.includes("registering o/r with runner name Union CI failed"))).toBe(true);
    expect(started).toHaveLength(1);
  }, 30_000);

  test("with shared_ci_slot, a CI slot held by another runner (Union's own-ci) keeps the host from claiming", async () => {
    const state = mkdtempSync(path.join(tmp, "state-"));
    const w = hostWorld("slot", `[host]\nshared_ci_slot = true\nstate = "${state}"\n`);
    mkdirSync(path.join(state, "ci-slot"));
    const holder = Bun.spawn(["sleep", "60"]);
    writeFileSync(path.join(state, "ci-slot", "slot-0"), String(holder.pid));
    const started: string[][] = [];
    const logs: string[] = [];
    try {
      await withHome(w.home, () => tickCiPool({ marker: w.marker, post: w.post, log: (l) => logs.push(l), spawnRun: (a) => { started.push(a); return process.pid; } }));
      expect(w.calls).not.toContain("claim");
      expect(logs.some((l) => l.includes(`its CI slot (${path.join(state, "ci-slot")}) is held by another CI run`))).toBe(true);
    } finally {
      holder.kill();
      await holder.exited;
    }
    await withHome(w.home, () => tickCiPool({ marker: w.marker, post: w.post, log: () => {}, spawnRun: (a) => { started.push(a); return process.pid; } }));
    expect(started).toHaveLength(1);
  });

  test("a sha this host gave back after an infra run is left for another host awake on the lane", async () => {
    const w = hostWorld("avoid", "", [{ sha: "c".repeat(40), host: "line-3", status: "running" }]);
    const started: string[][] = [];
    await withHome(w.home, async () => {
      markAvoid(w.sha, "linux");
      await tickCiPool({ marker: w.marker, post: w.post, log: () => {}, spawnRun: (a) => { started.push(a); return process.pid; } });
      expect(w.calls).toContain("pending");
      expect(w.calls).not.toContain("claim");
      expect(started).toEqual([]);
    });
  });

  test("with no other host awake on the lane, a sha this host gave back is taken at once, not after AVOID_MS", async () => {
    for (const running of [[], [{ sha: "c".repeat(40), host: "line-2", status: "running" }]]) {
      const w = hostWorld("alone", "", running);
      const started: string[][] = [];
      await withHome(w.home, async () => {
        markAvoid(w.sha, "linux");
        await tickCiPool({ marker: w.marker, post: w.post, log: () => {}, spawnRun: (a) => { started.push(a); return process.pid; } });
        expect(w.calls).toContain("claim");
        expect(started).toHaveLength(1);
      });
    }
  });

  test("a wrong ci.toml on main stops the host taking runs, and says so", async () => {
    const w = hostWorld("wrong", "[host]\nmin_mem_available_gib = \"lots\"\n");
    const logs: string[] = [];
    await withHome(w.home, () => tickCiPool({ marker: w.marker, post: w.post, log: (l) => logs.push(l), spawnRun: () => process.pid }));
    expect(w.calls).not.toContain("claim");
    expect(logs.some((l) => l.includes("host.min_mem_available_gib must be a number"))).toBe(true);
  });

  test("a machine without the role marker is not in a pool; a daemon run from source starts the CLI's entry", () => {
    expect(readPoolMarker(path.join(tmp, "nope.json"))).toBeNull();
    const f = path.join(tmp, "pool.json");
    writeFileSync(f, JSON.stringify({ role: "ci", pool: "codecast-ci", repo: "codecast-sh/codecast", host: "codecast-ci-1", slots: 1 }));
    expect(readPoolMarker(f)).toMatchObject({ repo: "codecast-sh/codecast", host: "codecast-ci-1", slots: 1 });
    expect(castArgv("/usr/local/bin/cast", "/whatever")).toEqual(["/usr/local/bin/cast"]);
    expect(castArgv("/x/bun", path.join(import.meta.dir, "daemon.ts"))).toEqual(entryArgv("/x/bun", path.join(import.meta.dir, "index.ts")));
  });
});
