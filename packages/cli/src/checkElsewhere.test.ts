/**
 * ct-112974: a change run's Check on a machine whose admission refuses a typecheck (no room for the program's learned
 * size, or still queued for memory when the wait ran out) checks it on a host with room and carries on with that
 * host's verdict; it stops for a person only when no machine had room, and then names each machine and why.
 * The machines are fakes; the verdict goes through the real summarize and the shipped Check segment's edges.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { checkProject, eventsPath, readWatchState, watchDir, watcherIdentity, writeWatchState, type WatchState } from "./check.js";
import { QUEUE_PLACE_MS } from "./checkCapacity.js";
import { CheckFailure, summarize, type GivenUp, type ProjectOutcome } from "./checkOutcome.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { checkElsewhere, checkRefusedElsewhere, ELSEWHERE_BUDGET_S, failureSaid, hostWords, HERE_BUDGET_MS, JOB_NEED_GB, noneOffered, noRoomWhy, realDeps, remoteCheckArgv, sendUnfit, stopGivenUp, waitHere, type ElsewhereDeps } from "./checkElsewhere.js";
import { parseRunArgs } from "./run/cli.js";
import { BUILTIN_JOBS } from "./run/client.js";
import type { CloudHost } from "./browser/cloudHost.js";
import type { HostRoom } from "./run/cli.js";
import type { HostInfoWire } from "./run/hostRunner.js";
import { evalCondition } from "./workflow/condition.js";
import { outputSummary } from "./workflow/runFailure.js";

const GB = 2 ** 30;
const info = (over: Partial<HostInfoWire> = {}): HostInfoWire => ({ host: "h", cpus: 4, memAvailGb: 12, memTotalGb: 16, diskFreeGb: 80, load1: 0.5, active: 0, queued: 0, slots: 2, ...over });

const registered = (id: string, over: Partial<CloudHost> = {}): CloudHost => ({ id, provider: "aws", region: "us-east-1", user: "ubuntu", keyPath: "/k", address: "192.0.2.1", ...over });

/** Fake machines: each host's room, and the exit its `cast check` gives. Records every run asked for. */
function machines(hosts: HostRoom[], exits: Record<string, number>, opts: { secondsPerRun?: number; said?: string } = {}) {
  const runs: Array<{ host: string; projects: string[] }> = [];
  const waits: number[] = [];
  const notes: string[] = [];
  const retired: string[] = [];
  let clock = 0;
  const deps: ElsewhereDeps = {
    hosts: async () => hosts,
    refusal: () => null,
    adopt: async () => ({}),
    run: async (host, projects, maxWaitS) => { runs.push({ host, projects }); waits.push(maxWaitS); clock += Math.min(maxWaitS, opts.secondsPerRun ?? 0); return { code: exits[host] ?? 70, ...(opts.said ? { said: opts.said } : {}) }; },
    note: (l) => notes.push(l),
    retire: async (p) => { retired.push(p); },
    elapsedS: () => clock,
  };
  return { deps, runs, waits, notes, retired };
}

const refusedHere = (project: string, kind: "no-room" | "busy" = "no-room"): ProjectOutcome => ({ project, failure: new CheckFailure(`this machine could not check ${project}`, kind) });

// The shipped Check segment's edges, as the admission floor test reads them.
const checkCast = fs.readFileSync(path.join(import.meta.dir, "workflow/templates/check.cast"), "utf-8");
const edge = (to: string) => new RegExp(`verify -> ${to} \\[condition="([^"]+)"\\]`).exec(checkCast)![1]!;
const route = (exit: number) => ["passed", "failed", "unjudged"].filter((to) => evalCondition(edge(to), { outcome: exit === 0 ? "success" : "failure", "verify.exit_code": String(exit), "line.commands.check": "cast ws check" }));

describe("a refusal here goes to a machine with room, and its verdict carries the run on", () => {
  test("offload-2 refuses convex (6 GB learned): the host with room checks it, and Check passes", async () => {
    const outcomes: ProjectOutcome[] = [{ project: "cli", errors: 0 }, refusedHere("convex")];
    const { deps, runs } = machines([
      { id: "i-small", info: info({ memAvailGb: 5.7 }) },
      { id: "i-roomy", info: info({ memAvailGb: 11.5 }) },
    ], { "i-roomy": 0 });
    const nowhere = await checkRefusedElsewhere("/wt", outcomes, deps, (p) => (p === "convex" ? 6 * GB : null));
    expect(nowhere).toBeNull();
    // Only what was refused goes; cli already has its verdict here.
    expect(runs).toEqual([{ host: "i-roomy", projects: ["convex"] }]);
    expect(summarize(outcomes).exit).toBe(0);
    expect(route(0)).toEqual(["passed"]);
  });

  test("the other machine's type errors are the change's: Check fails, and the session fixes them", async () => {
    const outcomes: ProjectOutcome[] = [refusedHere("web", "busy")];
    const { deps } = machines([{ id: "i-roomy", info: info() }], { "i-roomy": 1 });
    expect(await checkRefusedElsewhere("/wt", outcomes, deps, () => null)).toBeNull();
    const exit = summarize(outcomes).exit;
    expect(exit).toBe(1);
    expect(route(exit)).toEqual(["failed"]);
  });

  test("a host that cannot hold it either is passed over for the next, least loaded first, then a stopped one", async () => {
    const { deps, runs } = machines([
      { id: "i-stopped", stopped: true },
      { id: "i-busy", info: info({ load1: 3.5 }) },
      { id: "i-idle", info: info({ load1: 0.1 }) },
    ], { "i-idle": 2, "i-busy": 75, "i-stopped": 0 });
    const r = await checkElsewhere(["convex"], 6, deps);
    expect(runs.map((x) => x.host)).toEqual(["i-idle", "i-busy", "i-stopped"]);
    expect(r).toEqual({ exit: 0, machine: "i-stopped", tried: [
      { machine: "i-idle", why: "could not hold the typecheck either (exit 2)", full: true },
      { machine: "i-busy", why: "its queue stayed full (exit 75)", full: true },
    ] });
  });

  test("a run with type errors here already has its verdict and goes nowhere", async () => {
    const outcomes: ProjectOutcome[] = [{ project: "cli", errors: 2 }, refusedHere("convex")];
    const { deps, runs } = machines([{ id: "i-roomy", info: info() }], { "i-roomy": 0 });
    expect(await checkRefusedElsewhere("/wt", outcomes, deps, () => null)).toBeNull();
    expect(runs).toEqual([]);
  });

  test("a watcher that died here is checked on a host; with none, 70 has flow-check ask once more here", async () => {
    for (const kind of ["heap", "died", "no-node"] as const) {
      const outcomes: ProjectOutcome[] = [{ project: "web", failure: new CheckFailure("died", kind) }];
      const { deps, runs, retired } = machines([{ id: "i-roomy", info: info() }], { "i-roomy": 0 });
      expect(await checkRefusedElsewhere("/wt", outcomes, deps, () => null)).toBeNull();
      expect(runs).toEqual([{ host: "i-roomy", projects: ["web"] }]);
      expect(retired).toEqual([]);
      const alone = await checkRefusedElsewhere("/wt", [{ project: "web", failure: new CheckFailure("died", kind) }], machines([], {}).deps, () => null);
      expect(alone!.exit).toBe(70);
      expect(alone!.words).not.toContain("Free memory");
    }
  });

  test("with no verdict anywhere, each kind keeps its own remedy beside the machines tried", async () => {
    const words = async (...outcomes: ProjectOutcome[]) => (await checkRefusedElsewhere("/wt", outcomes, machines([], {}).deps, () => null))!;
    const raise = "NODE_OPTIONS=--max-old-space-size=12288 cast check --fresh web";
    const heap: ProjectOutcome = { project: "web", failure: new CheckFailure("died", "heap", { command: raise }) };
    expect((await words(heap)).words).toMatch(/this one \(its typecheck watcher ran out of heap\); .*\. Raise tsc's heap and restart the watcher: /);
    expect((await words(heap)).words).toContain(raise);
    expect((await words({ project: "web", failure: new CheckFailure("x", "no-node") })).words).toMatch(/this one \(no node to run tsc\); .*\. Install Node/);
    expect((await words({ project: "web", failure: new CheckFailure("x", "died", { log: "/s/watch.log" }) })).words).toContain("if it dies again, read /s/watch.log");
    const unasked: ProjectOutcome = { project: "sim", failure: new CheckFailure("x", "wait-elapsed", { unasked: true }) };
    const both = await words(heap, unasked);
    expect(both.exit).toBe(75);
    expect(both.words).toContain("this one (web: its typecheck watcher ran out of heap, sim: its time ran out before the typecheck's turn)");
    expect(both.words).toContain("Free memory on one or add a host");
    expect(both.words).toContain(raise);
  });

  test("a failure of the tool itself (a held lock) is not sent anywhere", async () => {
    const outcomes: ProjectOutcome[] = [{ project: "cli", failure: new CheckFailure("held", "locked") }];
    const { deps, runs } = machines([{ id: "i-roomy", info: info() }], { "i-roomy": 0 });
    expect(await checkRefusedElsewhere("/wt", outcomes, deps, () => null)).toBeNull();
    expect(runs).toEqual([]);
  });
});

describe("a pass here that outlived the wait goes to a host, and the watcher here is stopped once it answers", () => {
  // Ashot Main Mac, Dec 21 (ct-113748): web and mobile passed, sim never finished in 58 min, and the hour ran out.
  const slowHere = (project: string): ProjectOutcome => ({ project, failure: new CheckFailure(`the ${project} typecheck is still running after 20 min; the machine is loaded`, "wait-elapsed", { gaveUp: { pid: 1, startedAt: 1, at: 1 } }) });

  test("sim outlives the wait: a host checks it, Check passes, and only sim's watcher here is stopped", async () => {
    const outcomes: ProjectOutcome[] = [{ project: "web", errors: 0 }, slowHere("sim"), refusedHere("convex")];
    const { deps, runs, retired } = machines([{ id: "i-roomy", info: info() }], { "i-roomy": 0 });
    expect(await checkRefusedElsewhere("/wt", outcomes, deps, () => null)).toBeNull();
    expect(runs).toEqual([{ host: "i-roomy", projects: ["sim", "convex"] }]);
    expect(summarize(outcomes).exit).toBe(0);
    // convex never started a watcher here (admission refused it); web's passed and stays.
    expect(retired).toEqual(["sim"]);
  });

  test("with no verdict anywhere the watcher here is left to finish, and 75 has flow-check ask again", async () => {
    const { deps, retired } = machines([{ id: "i-full", info: info({ active: 2, slots: 2 }) }], {});
    const r = await checkRefusedElsewhere("/wt", [slowHere("sim")], deps, () => null);
    expect(retired).toEqual([]);
    expect(r!.exit).toBe(75);
    expect(r!.words).toContain("no machine could check sim: this one (its typecheck pass outlived the wait); i-full (all 2 run slots busy)");
  });
});

describe("one ask leaves time for a host inside Verify's hour", () => {
  const min = 60_000;
  test("projects share this machine's time, and the ones it runs out for go to a host unasked, unless already checked", () => {
    expect(waitHere(0, false)).toBe(20 * min);
    expect(waitHere(20 * min, false)).toBe(5 * min);
    expect(waitHere(HERE_BUDGET_MS, false)).toBeNull();
    expect(waitHere(HERE_BUDGET_MS, true)).toBe(2 * min);
  });

  test("this machine's time and the hosts' fit flow-check's deadline, with room to ask again", () => {
    const deadline = Number(/FLOW_CHECK_WAIT_S:-(\d+)/.exec(fs.readFileSync(path.join(import.meta.dir, "../../../scripts/flow-check.sh"), "utf-8"))![1]);
    expect(HERE_BUDGET_MS / 1000 + ELSEWHERE_BUDGET_S).toBeLessThanOrEqual(deadline - 10 * 60);
  });
});

describe("stopping the watcher this ask gave up on, after the host's minutes", () => {
  let isolation: IsolatedCodecastDir;
  let watcher: ReturnType<typeof Bun.spawn>;
  const realIdentity = watcherIdentity.matches;
  const target = { name: "sim", tsconfig: "sim/tsconfig.json" };
  const dir = () => watchDir("/tree", "sim");

  beforeEach(() => {
    isolation = isolateCodecastDir("cast-check-given-up-");
    watcher = Bun.spawn(["sleep", "60"]);
    watcherIdentity.matches = (command, pid) => pid === watcher.pid || realIdentity(command, pid);
    writeWatchState(dir(), { pid: watcher.pid, project: "sim", tsconfig: target.tsconfig, root: "/tree", startedAt: 1, passStartedAt: 2, inProgress: true });
  });
  afterEach(() => {
    watcher.kill(9);
    watcherIdentity.matches = realIdentity;
    isolation.restore();
  });

  /** A real ask that runs out its wait on the stand-in, and the pass its failure names. */
  const giveUp = async (): Promise<GivenUp> => {
    const err = await checkProject(target, "/tree", { budgetMs: 50 }).catch((e) => e);
    expect(err.kind).toBe("wait-elapsed");
    return err.detail.gaveUp;
  };
  const minutesLater = () => Date.now() + 5 * 60_000;
  const change = (over: Partial<WatchState>) => writeWatchState(dir(), { ...readWatchState(dir())!, ...over });

  test("still in the same pass with nobody asking: stopped", async () => {
    expect(await stopGivenUp("/tree", "sim", await giveUp(), minutesLater)).toBe(true);
    await watcher.exited;
    expect(readWatchState(dir())).toBeNull();
    expect(fs.readFileSync(eventsPath(), "utf-8")).toContain("stop sim /tree another machine judged it");
  });

  const leftAlone: Array<[string, () => void, (() => number)?]> = [
    ["its pass finished meanwhile", () => change({ inProgress: false, finishedAt: Date.now(), errors: 0 })],
    ["it finished and began another pass", () => change({ passStartedAt: 3 })],
    ["another ask is waiting on it", () => change({ askedAt: Date.now() + 30_000 })],
    ["another watcher took its place", () => change({ startedAt: 9 })],
    ["the host answered before another ask's heartbeat could show", () => {}, Date.now],
  ];
  for (const [why, meanwhile, now] of leftAlone) {
    test(`${why}: left alone`, async () => {
      const gaveUp = await giveUp();
      meanwhile();
      expect(await stopGivenUp("/tree", "sim", gaveUp, now ?? minutesLater)).toBe(false);
      expect(watcher.exitCode).toBeNull();
      expect(readWatchState(dir())?.pid).toBe(watcher.pid);
    });
  }
});

describe("no machine has room: cast check names every machine tried", () => {
  test("each machine and why it gave no verdict, in the line the stop shows", async () => {
    const outcomes: ProjectOutcome[] = [refusedHere("convex")];
    const { deps, runs } = machines([
      { id: "i-dead", error: "no answer in 5s" },
      { id: "i-small", info: info({ memAvailGb: 5.7 }) },
      { id: "i-full", info: info({ active: 2, slots: 2 }) },
      { id: "i-roomy", info: info() },
    ], { "i-roomy": 2 });
    const words = await checkRefusedElsewhere("/wt", outcomes, deps, () => 6 * GB);
    expect(runs.map((x) => x.host)).toEqual(["i-roomy"]);
    expect(words!.words).toBe(
      "no machine could check convex: this one (no room for the typecheck); i-dead (did not answer (no answer in 5s)), i-small (5.7 GB free, needs 9.0 GB), " +
      "i-full (all 2 run slots busy), i-roomy (could not hold the typecheck either (exit 2)). Free memory on one or add a host (`cast run hosts`), then check again",
    );
    expect(words!.exit).toBe(2);
    // cast check exits 2 with these words as its last line: the stop is the machine's, and its summary is this line.
    expect(route(2)).toEqual(["unjudged"]);
    expect(outputSummary(`✗ convex: this machine could not check convex\ncast: hint: ${words!.words}\n`, undefined, 400)).toContain("no machine could check convex: this one");
  });

  test("with hosts registered but none known to be free, it says that, not that none is registered", async () => {
    const { deps } = machines([], {});
    const r = await checkRefusedElsewhere("/wt", [refusedHere("web")], { ...deps, noneOffered: () => noneOffered([registered("i-1")]), adopt: async () => ({ why: "your machines could not be listed" }) }, () => null);
    expect(r!.words).toContain("no registered host a typecheck can go to is known to be free for any work (`cast run hosts` says why), and none was added: your machines could not be listed");
    expect(r!.words).not.toContain("no other machine is registered");
  });

  test("a host cast never picks by itself is not the one it calls reserved or unknown", async () => {
    const mac = registered("mac-1", { provider: "scaleway-mac", platform: "darwin" });
    const alone = await noneOffered([mac]);
    expect(alone).toContain("no registered host takes a typecheck by itself: each is a Mac or has no address (`cast remote hosts` lists them)");
    expect(alone).not.toContain("free");
    expect(await noneOffered([registered("i-new", { address: "" })])).toBe(alone);
    // A free Mac beside a reserved Linux host: the sentence is about the one a typecheck can go to.
    expect(await noneOffered([mac, registered("i-1", { reservedFor: "Backup of the holds" })])).toContain("no registered host a typecheck can go to is known to be free");
    expect(await noneOffered([])).toContain("no other machine is registered");
  });

  test("with no other machine registered, it says so rather than naming none", async () => {
    const { deps } = machines([], {});
    const r = await checkRefusedElsewhere("/wt", [refusedHere("web")], deps, () => null);
    expect(r!.exit).toBe(2);
    expect(r!.words).toContain("no machine could check web: this one (no room for the typecheck); no other machine is registered to take it (`cast run hosts` lists none)");
  });

  test("with none registered, one is added and used; when none can be, the stop says why", async () => {
    const added = machines([{ id: "i-mine", info: info() }], { "i-mine": 0 });
    const registered = added.deps.hosts;
    let adopted = false;
    added.deps.hosts = async () => (adopted ? registered() : []);
    added.deps.adopt = async () => { adopted = true; return { adopted: { id: "i-mine" } }; };
    expect(await checkRefusedElsewhere("/wt", [refusedHere("web")], added.deps, () => null)).toBeNull();
    expect(added.runs).toEqual([{ host: "i-mine", projects: ["web"] }]);

    const none = machines([], {});
    none.deps.adopt = async () => ({ why: "this machine has no AWS access to add one (no credentials)" });
    const r = await checkRefusedElsewhere("/wt", [refusedHere("web")], none.deps, () => null);
    expect(r!.words).toContain("(`cast run hosts` lists none), and none was added: this machine has no AWS access to add one (no credentials). Free memory");
  });

  // th7fsm1d (ct-116045): f68a7744's one host had 6.6 GB free of the 9.0 it needed, and no other was looked for.
  test("when every host is full, one more is added at a time until one has room", async () => {
    const mine: HostRoom[] = [{ id: "i-full", info: info({ memAvailGb: 6.6 }) }];
    const m = machines(mine, { "i-c": 0 });
    const more: HostRoom[] = [{ id: "i-b", info: info({ active: 2, slots: 2 }) }, { id: "i-c", info: info() }, { id: "i-d", info: info() }];
    const asked: string[][] = [];
    m.deps.adopt = async (have) => { asked.push(have); const h = more.shift()!; mine.push(h); return { adopted: { id: h.id } }; };
    expect(await checkRefusedElsewhere("/wt", [refusedHere("web")], m.deps, () => null)).toBeNull();
    expect(m.runs).toEqual([{ host: "i-c", projects: ["web"] }]);
    // i-d is left alone: a key goes only where it is needed.
    expect(asked).toEqual([["i-full"], ["i-full", "i-b"]]);
  });

  test("a full queue on the host counts as full; a slow run or a failed one does not, and adds nothing", async () => {
    for (const [host, exit, adds] of [["i-queue", 75, 1], ["i-small", 2, 1], ["i-slow", 124, 0], ["i-broken", 70, 0]] as const) {
      const { deps } = machines([{ id: host, info: info() }], { [host]: exit });
      let asked = 0;
      deps.adopt = async () => { asked++; return { why: "none of your other machines is another running AWS host open to checks" }; };
      await checkRefusedElsewhere("/wt", [refusedHere("web")], deps, () => null);
      expect([host, asked]).toEqual([host, adds]);
    }
  });

  test("a host that does not answer has no room to offer: beside a full one, another is still added", async () => {
    const mine: HostRoom[] = [{ id: "i-dead", error: "no answer in 5s" }, { id: "i-full", info: info({ memAvailGb: 1 }) }];
    const m = machines(mine, { "i-new": 0 });
    m.deps.adopt = async () => { mine.push({ id: "i-new", info: info() }); return { adopted: { id: "i-new" } }; };
    expect(await checkRefusedElsewhere("/wt", [refusedHere("web")], m.deps, () => null)).toBeNull();
    expect(m.runs.map((x) => x.host)).toEqual(["i-new"]);
  });

  test("an added host that does not answer is named, and one offered again ends the search", async () => {
    const m = machines([{ id: "i-full", info: info({ memAvailGb: 1 }) }], {});
    m.deps.adopt = async () => ({ adopted: { id: "i-new" } });
    expect((await checkRefusedElsewhere("/wt", [refusedHere("web")], m.deps, () => null))!.words).toContain("i-new (did not answer)");
    const again = machines([{ id: "i-full", info: info({ memAvailGb: 1 }) }], {});
    again.deps.adopt = async () => ({ adopted: { id: "i-full" } });
    expect((await checkRefusedElsewhere("/wt", [refusedHere("web")], again.deps, () => null))!.exit).toBe(2);
  });

  test("where cloud hosts are turned off, nothing is added or sent, and the refusal is the reason, never type errors", async () => {
    const { deps, runs } = machines([], {});
    deps.refusal = () => "Cloud hosts are turned off by your team.\nAsk an admin.";
    deps.hosts = deps.adopt = async () => { throw new Error("asked"); };
    const outcomes = [refusedHere("web")];
    const r = await checkRefusedElsewhere("/wt", outcomes, deps, () => null);
    expect(r!.words).toContain("this one (no room for the typecheck); no other machine was asked: Cloud hosts are turned off by your team. Free memory");
    expect(r!.exit).toBe(2);
    expect(runs).toEqual([]);
    expect("failure" in outcomes[0]!).toBe(true);
  });

  test("a run that failed on the host is named with the reason it gave there", async () => {
    const { deps } = machines([{ id: "i-a", info: info() }], { "i-a": 70 }, { said: "host runner prep failed on i-a: exit 255" });
    const r = await checkRefusedElsewhere("/wt", [refusedHere("web")], deps, () => null);
    expect(r!.words).toContain("i-a (the run failed there (exit 70): host runner prep failed on i-a: exit 255)");

    expect(failureSaid("cast: picked i-a\ncast: host runner prep failed on i-a: exit 255\ncast: hint: check it\n")).toBe("host runner prep failed on i-a: exit 255");
    // The check's own reason beats what cast run said around it.
    expect(failureSaid("cast: picked i-a\n\x1b[31m✗\x1b[39m web: the watcher died.\ncast: unjudged: web\ncast: run r-1 ended\n")).toBe("web: the watcher died");
    // What the host's runner ended (127, 137) gives its reason in the hint alone, after progress: never the progress.
    const began = "cast: run r1 on local: snapshot 1a2b3c4d, 211 B to send, sent in 0.1s\ncast: running on box in slot 0, deps none\n";
    expect(failureSaid(`${began}cast: hint: nosuchcast is not installed on the host, or not on its PATH\n`)).toBe("nosuchcast is not installed on the host, or not on its PATH");
    expect(failureSaid(`${began}cast: hint: the command was killed by SIGKILL, not by cast; if it ran out of memory, set memory_gb for this job or pick a bigger host\n`)).toBe("the command was killed by SIGKILL, not by cast; if it ran out of memory, set memory_gb for this job or pick a bigger host");
    expect(failureSaid(`cast: no host answered; waking i-a\n${began}`)).toBeUndefined();
    // A setup failure's note comes last and is the reason.
    expect(failureSaid("cast: run r1 on local: snapshot 1a2b3c4d\ncast: bun install failed\ncast: hint: bun install failed\n")).toBe("bun install failed");
    expect(failureSaid("")).toBeUndefined();
    expect(failureSaid(`cast: ${"x".repeat(500)}`)!.length).toBe(200);
  });

  test("a queue that only stayed full keeps its 75, so flow-check asks once more here, where it may fit by then", async () => {
    const { deps } = machines([], {});
    const r = await checkRefusedElsewhere("/wt", [refusedHere("web", "busy")], deps, () => null);
    expect(r!.exit).toBe(75);
    expect(r!.words).toContain("no machine could check web: this one (its typecheck queue stayed full); no other machine is registered to take it (`cast run hosts` lists none)");
  });

  test("who held a full queue's watchers is a line of its own, never in the stop's words, which the hosts need", async () => {
    const { deps } = machines([], {});
    const notes: string[] = [];
    deps.note = (l) => notes.push(l);
    const full: ProjectOutcome = { project: "web", failure: new CheckFailure("queue full", "busy", { live: "21 live watchers in 5 trees" }) };
    const r = await checkRefusedElsewhere("/wt", [full], deps, () => null);
    expect(notes).toContain("typecheck queue held by 21 live watchers in 5 trees");
    expect(r!.words).toContain("this one (its typecheck queue stayed full); no other machine");
  });

  test("a host needs at least what its runner admits cast run's check job by, even for a small program", async () => {
    expect(JOB_NEED_GB).toBe(BUILTIN_JOBS.find((j) => j.name === "cast check")!.memoryGb!);
    const { deps, runs } = machines([{ id: "i-3gb", info: info({ memAvailGb: 3 }) }], {});
    const r = await checkRefusedElsewhere("/wt", [refusedHere("cli")], deps, () => 1.8 * GB);
    expect(runs).toEqual([]);
    expect(r!.words).toContain(`i-3gb (3.0 GB free, needs ${(JOB_NEED_GB + 1).toFixed(1)} GB)`);
    expect(noRoomWhy(info({ diskFreeGb: 3 }), 2)).toBe("3.0 GB disk free");
  });

  test("every host shares one budget inside Verify's hour: a host the time ran out for is named, never started", async () => {
    // Each roomy host runs out its whole wait: the first gets 1200 s at most, and nothing is left for the others.
    const { deps, runs, waits } = machines([
      { id: "i-a", info: info({ load1: 0.1 }) },
      { id: "i-b", info: info({ load1: 0.2 }) },
      { id: "i-c", info: info({ load1: 0.3 }) },
    ], { "i-a": 124, "i-b": 124, "i-c": 124 }, { secondsPerRun: 1500 });
    const r = await checkElsewhere(["convex"], 6, deps);
    expect(runs.map((x) => x.host)).toEqual(["i-a"]);
    expect(waits).toEqual([ELSEWHERE_BUDGET_S]);
    expect(r.exit).toBe(2);
    expect(r.tried.map((t) => t.machine + ": " + t.why)).toEqual([
      "i-a: the check outlived the wait (exit 124)",
      "i-b: not tried: the 20 min for checking elsewhere ran out",
      "i-c: not tried: the 20 min for checking elsewhere ran out",
    ]);
  });
});

describe("a program this machine could not hold with every watcher stopped goes to a host at once", () => {
  // f68a7744's numbers (th7fsm1d): empty it could hold cli, and that evening it could not.
  const squeezed = { needBytes: 5.1 * GB, roomBytes: 4.7 * GB, wholeBytes: 5.6 * GB };
  const never = { needBytes: 6.1 * GB, roomBytes: 4.7 * GB, wholeBytes: 5.6 * GB };
  const tooBig = (short = squeezed): ProjectOutcome[] => [{ project: "cli", failure: new CheckFailure("this machine cannot hold the cli typecheck", "no-room", { short }) }];
  const small = info({ memAvailGb: 6.6, memTotalGb: 7.6 });

  test("the host's verdict is its answer, and the ones checked here are waited on as usual meanwhile", async () => {
    const outcomes = tooBig();
    const { deps, runs } = machines([{ id: "i-roomy", info: info() }], { "i-roomy": 0 });
    const sent = sendUnfit("/wt", outcomes, deps, () => null);
    expect(await sent.orEnd(async () => "sim's answer")).toBe("sim's answer");
    expect(await sent.done).toBeNull();
    expect(runs).toEqual([{ host: "i-roomy", projects: ["cli"] }]);
    expect(outcomes).toEqual([{ project: "cli", errors: 0, machine: "i-roomy" }]);
    expect(await sent.orEnd(async () => "evals")).toBe("evals");
  });

  test("too big for every machine even when empty, it says needed against what each has and gives up the ones being checked here", async () => {
    const { deps } = machines([{ id: "i-a", info: small }], {});
    deps.adopt = async () => ({ why: "none", noOther: true });
    const sent = sendUnfit("/wt", tooBig(never), deps, () => null);
    const slow = sent.orEnd(() => new Promise(() => {})).catch((e) => e);
    const nowhere = await sent.done;
    expect(nowhere!.unfit).toBe(true);
    expect(nowhere!.words).toBe("no machine could check cli: this one (can hold 5.6 GB at most, needs 6.1 GB); i-a (7.6 GB in total, needs 9.0 GB). Add a bigger host (`cast run hosts`), then check again");
    expect(((await slow) as Error).message).toBe("not waited for, since no machine is big enough for cli");
    // None is started after that.
    let started = false;
    await sent.orEnd(async () => { started = true; }).catch(() => {});
    expect(started).toBe(false);
  });

  test("once its answer no longer matters, no further host is asked and none is added", async () => {
    const over = new AbortController();
    const { deps, runs } = machines([{ id: "i-a", info: info({ load1: 0 }) }, { id: "i-b", info: info({ load1: 3 }) }], { "i-b": 0 });
    const run = deps.run;
    deps.signal = over.signal;
    deps.run = async (...a) => { await run(...a); over.abort(); return { code: 2 }; };
    deps.adopt = async () => { throw new Error("asked to adopt"); };
    await sendUnfit("/wt", tooBig(), deps, () => null).done;
    expect(runs.map((r) => r.host)).toEqual(["i-a"]);
  });

  test("not having been able to look for another machine is no proof that none is big enough", async () => {
    for (const hosts of [[], [{ id: "i-small", info: small }]] as HostRoom[][]) {
      const { deps } = machines(hosts, {});
      deps.adopt = async () => ({ why: "your machines could not be listed" });
      expect((await sendUnfit("/wt", tooBig(never), deps, () => null).done)!.unfit).toBeUndefined();
      deps.adopt = async () => ({ why: "none", noOther: true });
      expect((await sendUnfit("/wt", tooBig(never), deps, () => null).done)!.unfit).toBe(true);
    }
  });

  test("a machine that could hold it once it is less busy, or whose size is unknown, is worth waiting for", async () => {
    const big: Array<[string, HostRoom, number]> = [
      ["large and busy", { id: "i-a", info: info({ memTotalGb: 128, memAvailGb: 6.6, active: 9, slots: 12 }) }, 0],
      ["its slots taken", { id: "i-a", info: info({ active: 2, slots: 2 }) }, 0],
      ["its queue full", { id: "i-a", info: info() }, 75],
      ["it could not hold it just now", { id: "i-a", info: info() }, 2],
      ["slow", { id: "i-a", info: info() }, 124],
      ["silent", { id: "i-a", error: "no answer in 5s" }, 0],
    ];
    for (const [why, host, exit] of big) {
      const { deps } = machines([host, { id: "i-small", info: small }], { "i-a": exit });
      deps.adopt = async () => ({ why: "none", noOther: true });
      expect([why, (await sendUnfit("/wt", tooBig(never), deps, () => null).done)!.unfit]).toEqual([why, undefined]);
    }
    // This machine itself, squeezed now but big enough when empty.
    const { deps } = machines([{ id: "i-small", info: small }], {});
    deps.adopt = async () => ({ why: "none", noOther: true });
    const nowhere = await sendUnfit("/wt", tooBig(), deps, () => null).done;
    expect(nowhere!.unfit).toBeUndefined();
    expect(nowhere!.words).toContain("this one (can free 4.7 GB now, needs 5.1 GB); i-small (7.6 GB in total, needs 9.0 GB). Free memory on one");
  });
});

test("with CAST_RUN_LOCAL_HOST standing in for every host, no real one is ever added", async () => {
  const before = process.env.CAST_RUN_LOCAL_HOST;
  process.env.CAST_RUN_LOCAL_HOST = "/tmp/none";
  try {
    expect(await realDeps("/wt", () => {}).adopt([])).toEqual({ why: "CAST_RUN_LOCAL_HOST stands in for every host" });
  } finally {
    if (before === undefined) delete process.env.CAST_RUN_LOCAL_HOST; else process.env.CAST_RUN_LOCAL_HOST = before;
  }
});

describe("flow-check stops asking inside its station's timeout", () => {
  test("its deadline is short of Verify's timeout, so the runner never kills a Check into a 124 that reads as failed", () => {
    const verifyTimeout = Number(/timeout=(\d+)/.exec(checkCast)![1]);
    const script = fs.readFileSync(path.join(import.meta.dir, "../../../scripts/flow-check.sh"), "utf-8");
    expect(Number(/FLOW_CHECK_WAIT_S:-(\d+)/.exec(script)![1])).toBeLessThan(verifyTimeout);
  });

  test("codecast's change flow lets it wait 3 hours, inside that Check's own timeout, and keep its place in the queue", () => {
    const change = fs.readFileSync(path.join(import.meta.dir, "../../../.codecast/flows/change.cast"), "utf-8");
    const [, timeout, wait] = /direct_typecheck \[[^\]]*?timeout=(\d+),\s*script="[^\n]*FLOW_CHECK_WAIT_S=(\d+) /.exec(change)!;
    expect(Number(timeout)).toBe(3 * 60 * 60);
    expect(Number(wait)).toBeLessThan(Number(timeout));
    expect(QUEUE_PLACE_MS).toBeGreaterThan(Number(timeout) * 1000);
  });
});

describe("the run sent to a host", () => {
  test("cast run reads it as that host and `cast check <projects>`, even for an id it has not registered", () => {
    // A bare `--host local` once ran `local` as the command on the stand-in host (exit 127).
    const [verb, ...args] = remoteCheckArgv("local", ["cli", "convex"], 900);
    expect(verb).toBe("run");
    const { flags, rest } = parseRunArgs(args, () => false);
    expect(flags.host).toBe("local");
    expect(flags.maxWaitS).toBe(900);
    expect(rest).toEqual(["cast", "check", "cli", "convex"]);
  });
});

test("a host's still running line goes on as a host's, however it is cut up, and never as why the host failed", () => {
  let out = "";
  const heard = hostWords((text) => { out += text; });
  for (const part of ["running on h in slot 1\ncast: still ru", "nning: cli web\ncast: unjudged: cli web\n", "last"]) heard.hear(part);
  expect(heard.end().left).toEqual(["cli", "web"]);
  expect(out).toBe("running on h in slot 1\ncast: still running on a host: cli web\ncast: unjudged: cli web\nlast");
  expect(failureSaid("cast: could not start\ncast: still running: cli\n")).toBe("could not start");
});
