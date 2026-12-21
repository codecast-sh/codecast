import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CodexAppServer } from "./codexAppServer.js";
import { CodexProfileServerError, CodexProfileServers, forwardCodexEvents, profileServerLog, reconcileProfileServers, selectCodexServer, wireProfileServer, type RetireReason } from "./codexProfileServers.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";
import { fetchRateLimitsViaAppServer } from "./codexUsage.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CodexProfileUnavailableError, type ResolvedCodexProfile } from "./codexProfileLaunch.js";
import { UndeliverableMessageError } from "./terminalHold.js";

class FakeServer extends EventEmitter {
  running = false;
  binaryMissing = false;
  starts = 0;
  stops = 0;
  constructor(readonly home: string | undefined, private readonly comesUp: boolean) { super(); }
  start(): void {
    this.starts++;
    if (this.comesUp) queueMicrotask(() => { this.running = true; this.emit("ready"); });
  }
  stop(): void { this.stops++; this.running = false; }
  async rateLimitsRead(): Promise<unknown> { return { readFrom: this.home }; }
  /** Turns in flight: drainTurns waits for finishTurns(), or rejects as a stuck turn does. */
  turns = 0;
  drainFails = false;
  private idle: Array<() => void> = [];
  drainTurns(): Promise<void> {
    if (!this.turns) return Promise.resolve();
    return new Promise((resolve, reject) => { this.idle.push(this.drainFails ? () => reject(new Error("still running")) : resolve); });
  }
  finishTurns(): void { this.turns = 0; for (const done of this.idle.splice(0)) done(); }
}

type Retired = { ids: string[]; reason: RetireReason; profile: string; stops: number };

function pool(comesUp = true, live: string[] | null = null, probeWaitMs?: number, onStart?: () => void) {
  const made: FakeServer[] = [];
  const retired: Retired[] = [];
  let clock = 1_000_000;
  const servers = new CodexProfileServers(({ home }) => {
    const server = new FakeServer(home, comesUp);
    if (onStart) { const start = server.start.bind(server); server.start = () => { onStart(); start(); }; }
    made.push(server);
    return server as unknown as CodexAppServer;
  }, {
    ...(live ? { live: (id: string) => live.includes(id) } : {}),
    // What the daemon sees: the retire call comes before the server is stopped.
    retire: (ids, reason, profile) => { retired.push({ ids, reason, profile, stops: made.reduce((sum, m) => sum + m.stops, 0) }); },
    now: () => clock,
    ...(probeWaitMs !== undefined ? { probeWaitMs } : {}),
  });
  return { servers, made, retired, tick: (ms: number) => { clock += ms; } };
}

const work: ResolvedCodexProfile = { id: "work", home: "/homes/work", homeKind: "profile" };
const home: ResolvedCodexProfile = { id: "home", home: "/machine/.codex", homeKind: "machine" };

describe("CodexProfileServers", () => {
  test("starts a server under the profile's home once and reuses it", async () => {
    const { servers, made } = pool();
    const first = await servers.ensure(work);
    const second = await servers.ensure(work);
    expect(first).toBe(second as any);
    expect(made).toHaveLength(1);
    expect(made[0].home).toBe("/homes/work");
    expect(made[0].starts).toBe(1);
  });

  test("a profile's server starts only after a usage probe in its home has ended, and another profile's does not wait", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-race-"));
    try {
      // A stand-in for `codex app-server` that never answers: the probe lives until its own timeout kills it.
      const binary = path.join(dir, "codex");
      fs.writeFileSync(binary, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
      const { servers, made } = pool();
      const probe = fetchRateLimitsViaAppServer({ codexBinary: binary, codexHome: "/homes/work", timeoutMs: 600 });
      let probeResolved = false;
      void probe.then(() => { probeResolved = true; });
      const waiting = servers.ensure(work);
      const other = await servers.ensure({ id: "other", home: "/homes/other" });
      expect(other).not.toBeNull();
      expect(probeResolved).toBe(false);
      expect(made.find((m) => m.home === "/homes/work")?.starts).toBe(0);
      await waiting;
      expect(probeResolved).toBe(true);
      expect(made.find((m) => m.home === "/homes/work")?.starts).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a probe that outlives the wait and ignores SIGTERM is killed before the profile's server starts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-stuck-"));
    try {
      // A stand-in for a hung `codex app-server`: it ignores SIGTERM, so the probe's own timeout cannot end it.
      const binary = path.join(dir, "codex");
      const pidFile = path.join(dir, "pid");
      fs.writeFileSync(binary, `#!/bin/sh\ntrap '' TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
      const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
      let pid = 0;
      let aliveAtStart: boolean | undefined;
      const { servers } = pool(true, null, 300, () => { aliveAtStart = alive(pid); });
      // The probe gives up with a SIGTERM; the stand-in must reach its trap first. A new script can take well over
      // 100ms to start on a loaded machine or a Mac checking a fresh executable, and a SIGTERM before the trap ends it
      // with no pid written (jb-m5-max, ct-114893).
      const probe = fetchRateLimitsViaAppServer({ codexBinary: binary, codexHome: "/homes/work", timeoutMs: loadScaledMs(1500) });
      await pollUntil(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() !== "", "the probe wrote its pid");
      pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await probe;
      expect(alive(pid)).toBe(true); // the probe gave up on it, SIGTERM did not end it
      await servers.ensure(work);
      expect(aliveAtStart).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("two profiles run two servers", async () => {
    const { servers, made } = pool();
    await servers.ensure(work);
    await servers.ensure({ id: "other", home: "/homes/other" });
    expect(made.map((m) => m.home)).toEqual(["/homes/work", "/homes/other"]);
    expect(servers.all()).toHaveLength(2);
  });

  test("a server that never comes up is null", async () => {
    const { servers } = pool(false);
    const started = servers.ensure(work);
    const server = servers.all()[0] as unknown as FakeServer;
    server.binaryMissing = true;
    server.emit("binaryNotFound", "codex");
    expect(await started).toBeNull();
  });

  test("a binding names the live server of a conversation and clears with null", async () => {
    const { servers } = pool();
    const server = await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "profile" });
    expect(servers.serverOf("c1")).toBe(server as any);
    expect(servers.pinOf("c1")).toEqual({ id: "work", home: "profile" });
    servers.bind("c1", null);
    expect(servers.serverOf("c1")).toBeUndefined();
    expect(servers.pinOf("c1")).toBeUndefined();
  });

  test("a conversation bound to the machine's home has a pin and no server of its own", async () => {
    const { servers } = pool();
    await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "machine" });
    expect(servers.serverOf("c1")).toBeUndefined();
    expect(servers.profileOf("c1")).toBe("work");
  });
});

describe("a profile server that is replaced or removed", () => {
  test("a profile whose home moved gets a new server, and the old server's threads are retired before it stops", async () => {
    const { servers, made, retired } = pool(true, ["c1", "c2"]);
    await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "profile" });
    servers.bind("c2", { id: "work", home: "profile" });
    servers.bind("c3", { id: "work", home: "profile" }); // no live thread: nothing to retire
    servers.bind("c4", { id: "work", home: "machine" }); // runs in the machine's server: not this one's
    await servers.ensure({ id: "work", home: "/machine/.codex" });
    expect(made).toHaveLength(2);
    expect(made[0].stops).toBe(1);
    expect(made[1].home).toBe("/machine/.codex");
    expect(retired).toEqual([{ ids: ["c1", "c2"], reason: "moved", profile: "work", stops: 0 }]);
    // Nothing is left bound to the server that went: serverOf never answers with a dead one.
    expect(servers.serverOf("c1")).toBeUndefined();
    expect(servers.pinOf("c1")).toBeUndefined();
    expect(servers.pinOf("c4")).toEqual({ id: "work", home: "machine" });
  });

  test("a server whose profile is gone is stopped and its live threads retired", async () => {
    const { servers, made, retired } = pool(true, ["c1"]);
    await servers.ensure(work);
    await servers.ensure({ id: "kept", home: "/homes/kept" });
    servers.bind("c1", { id: "work", home: "profile" });
    await servers.reconcile([{ id: "kept", home: "/homes/kept" }]);
    expect(made[0].stops).toBe(1);
    expect(made[1].stops).toBe(0);
    expect(retired).toEqual([{ ids: ["c1"], reason: "gone", profile: "work", stops: 0 }]);
    expect(servers.all()).toHaveLength(1);
  });

  test("a server whose home moved is stopped by the inventory refresh", async () => {
    const { servers, made, retired } = pool(true, ["c1"]);
    await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "profile" });
    await servers.reconcile([{ id: "work", home: "/machine/.codex" }]);
    expect(made[0].stops).toBe(1);
    expect(retired.map((r) => r.reason)).toEqual(["moved"]);
  });

  test("an idle server with no live thread is stopped, one with a live thread or a recent use is kept", async () => {
    const live = ["c1"];
    const { servers, made, retired, tick } = pool(true, live);
    const found = [{ id: "work", home: "/homes/work" }, { id: "busy", home: "/homes/busy" }];
    await servers.ensure(work);
    await servers.ensure({ id: "busy", home: "/homes/busy" });
    servers.bind("c1", { id: "busy", home: "profile" });
    servers.bind("c9", { id: "work", home: "profile" }); // bound, but its thread ended
    await servers.reconcile(found);
    expect(made.map((m) => m.stops)).toEqual([0, 0]);
    tick(11 * 60_000);
    await servers.reconcile(found);
    expect(made.map((m) => m.stops)).toEqual([1, 0]);
    expect(retired).toEqual([]);
    expect(servers.all()).toHaveLength(1);
  });
});

describe("stopping a profile server for a home that moved", () => {
  test("waits for its live turn, so an unrelated reconcile does not cut it", async () => {
    const { servers, made, retired } = pool(true, ["c1"]);
    await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "profile" });
    made[0].turns = 1;
    let done = false;
    const pass = servers.reconcile([{ id: "work", home: "/machine/.codex" }]).then(() => { done = true; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(made[0].stops).toBe(0);
    expect(done).toBe(false);
    expect(retired).toEqual([]);
    made[0].finishTurns();
    await pass;
    expect(made[0].stops).toBe(1);
    expect(retired.map((r) => r.reason)).toEqual(["moved"]);
  });

  test("a turn that never finishes is cut after the wait, because one account must not run in two homes", async () => {
    const { servers, made } = pool(true, ["c1"]);
    await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "profile" });
    made[0].turns = 1;
    made[0].drainFails = true;
    const pass = servers.reconcile([{ id: "work", home: "/machine/.codex" }]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    made[0].finishTurns();
    await pass;
    expect(made[0].stops).toBe(1);
  });

  test("a server asked for another home is replaced after its turn", async () => {
    const { servers, made } = pool(true, ["c1"]);
    await servers.ensure(work);
    made[0].turns = 1;
    const again = servers.ensure({ id: "work", home: "/homes/work-2" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(made).toHaveLength(1);
    made[0].finishTurns();
    expect((await again as unknown as FakeServer).home).toBe("/homes/work-2");
    expect(made[0].stops).toBe(1);
  });

  test("two reconciles over the same server stop it once", async () => {
    const { servers, made } = pool(true, ["c1"]);
    await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "profile" });
    made[0].turns = 1;
    const found = [{ id: "work", home: "/machine/.codex" }];
    const both = Promise.all([servers.reconcile(found), servers.reconcile(found)]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    made[0].finishTurns();
    await both;
    expect(made[0].stops).toBe(1);
  });
});

describe("a profile server on its way out", () => {
  const moved = [{ id: "work", home: "/machine/.codex" }];
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

  test("drainOf names the drain of a conversation's profile server, and only while it lasts", async () => {
    const { servers, made } = pool(true, ["c1"]);
    await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "profile" });
    servers.bind("c2", { id: "work", home: "machine" });
    expect(servers.drainOf("c1")).toBeUndefined();
    made[0].turns = 1;
    const pass = servers.reconcile(moved);
    expect(servers.drainOf("c1")).toBeDefined();
    expect(servers.drainOf("c2")).toBeUndefined();
    expect(servers.drainOf("nobody")).toBeUndefined();
    made[0].finishTurns();
    await pass;
    expect(servers.drainOf("c1")).toBeUndefined();
  });

  test("ensure waits for the stop of a retiring server and starts the next one, so no turn lands on the draining one", async () => {
    const { servers, made } = pool(true, ["c1"]);
    await servers.ensure(work);
    made[0].turns = 1;
    const pass = servers.reconcile(moved);
    const next = servers.ensure(work);
    await pause();
    expect(made).toHaveLength(1);
    made[0].finishTurns();
    await pass;
    const server = await next as unknown as FakeServer;
    expect(server).toBe(made[1]);
    expect(made[0].stops).toBe(1);
    expect(servers.all()).toEqual([made[1] as unknown as CodexAppServer]);
  });

  test("a failing drain still ends in the stop and leaves the entry usable", async () => {
    const { servers, made } = pool();
    await servers.ensure(work);
    made[0].drainTurns = () => { throw new Error("boom"); };
    await servers.stopWhenIdle("work", "idle");
    expect(made[0].stops).toBe(1);
    expect(servers.all()).toHaveLength(0);
  });

  test("a gone server is stopped at once, not behind another server's drain", async () => {
    const { servers, made } = pool(true, ["c1"]);
    await servers.ensure(work);
    await servers.ensure({ id: "gone", home: "/homes/gone" });
    servers.bind("c1", { id: "work", home: "profile" });
    made[0].turns = 1;
    const pass = servers.reconcile([{ id: "work", home: "/machine/.codex" }]);
    expect(made[1].stops).toBe(1);
    expect(made[0].stops).toBe(0);
    made[0].finishTurns();
    await pass;
    expect(made[0].stops).toBe(1);
  });

  test("two servers draining are waited for side by side", async () => {
    const { servers, made } = pool(true, ["c1", "c2"]);
    await servers.ensure(work);
    await servers.ensure({ id: "other", home: "/homes/other" });
    servers.bind("c1", { id: "work", home: "profile" });
    servers.bind("c2", { id: "other", home: "profile" });
    made[0].turns = 1;
    made[1].turns = 1;
    const pass = servers.reconcile([{ id: "work", home: "/m/a" }, { id: "other", home: "/m/b" }]);
    made[1].finishTurns();
    await pause();
    // The second server is stopped while the first is still running its turn.
    expect(made.map((m) => m.stops)).toEqual([0, 1]);
    made[0].finishTurns();
    await pass;
    expect(made.map((m) => m.stops)).toEqual([1, 1]);
  });
});

describe("rateLimitReader", () => {
  test("a profile with a server in the pool is read through that server, one without has no reader", async () => {
    const { servers, made } = pool();
    expect(servers.rateLimitReader("work")).toBeUndefined();
    await servers.ensure(work);
    expect(await servers.rateLimitReader("work")!()).toEqual({ readFrom: "/homes/work" });
    expect(servers.rateLimitReader("home")).toBeUndefined();
    expect(made).toHaveLength(1); // reading starts nothing
  });

  test("a server that is not up reads as null, and a stopped one has no reader", async () => {
    const { servers, made } = pool();
    await servers.ensure(work);
    made[0].running = false;
    expect(await servers.rateLimitReader("work")!()).toBeNull();
    servers.stop("work", "idle");
    expect(servers.rateLimitReader("work")).toBeUndefined();
  });

  test("a server on its way out is still the profile's only process, so it is read, not probed", async () => {
    const { servers, made } = pool();
    await servers.ensure(work);
    made[0].turns = 1;
    const stopping = servers.stopWhenIdle("work", "idle");
    expect(await servers.rateLimitReader("work")!()).toEqual({ readFrom: "/homes/work" });
    made[0].finishTurns();
    await stopping;
    expect(servers.rateLimitReader("work")).toBeUndefined();
  });
});

describe("reconcileProfileServers", () => {
  const found = async () => [{ profile: { id: "work", models: [] }, home: "/machine/.codex", kind: "machine" as const }];

  test("a pool with no running server reads no profile home", async () => {
    const { servers } = pool();
    let reads = 0;
    const collect = async () => { reads++; return []; };
    await reconcileProfileServers(servers, () => {}, collect);
    await reconcileProfileServers(null, () => {}, collect);
    expect(reads).toBe(0);
  });

  test("an unreadable profile index leaves every server running and live session alone", async () => {
    const { servers, made, retired } = pool(true, ["c1"]);
    await servers.ensure(work);
    servers.bind("c1", { id: "work", home: "profile" });
    const lines: string[] = [];
    await reconcileProfileServers(servers, (line) => lines.push(line), async () => { throw new Error("index unreadable"); });
    expect(made[0].stops).toBe(0);
    expect(retired).toEqual([]);
    expect(servers.pinOf("c1")).toEqual({ id: "work", home: "profile" });
    expect(lines).toEqual(["[codex-app-server] profile reconcile skipped: index unreadable"]);
  });

  test("never throws, even when the stop itself fails", async () => {
    const { servers } = pool(true, ["c1"]);
    await servers.ensure(work);
    (servers.all()[0] as unknown as FakeServer).drainTurns = () => { throw new Error("boom"); };
    await expect(reconcileProfileServers(servers, () => {}, found)).resolves.toBeUndefined();
  });

  test("a home that moved is reconciled", async () => {
    const { servers, made } = pool();
    await servers.ensure(work);
    await reconcileProfileServers(servers, () => {}, found);
    expect(made[0].stops).toBe(1);
  });
});

function selection(opts: { live?: string[]; resolved?: ResolvedCodexProfile | null; comesUp?: boolean } = {}) {
  const { servers, made, retired } = pool(opts.comesUp ?? true);
  const main = new FakeServer(undefined, true) as unknown as CodexAppServer;
  const resolves: string[] = [];
  const deps = {
    pool: servers,
    main: () => main,
    live: (id: string) => (opts.live ?? []).includes(id),
    resolve: async (id: string) => { resolves.push(id); return opts.resolved ?? null; },
  };
  return { servers, made, retired, main, resolves, deps, select: (c?: string, p?: ResolvedCodexProfile | null) => selectCodexServer(deps, c, p) };
}

describe("selectCodexServer", () => {
  test("a conversation with no profile gets the machine's own server", async () => {
    const t = selection();
    expect(await t.select("c1")).toBe(t.main);
    expect(await t.select(undefined)).toBe(t.main);
    expect(t.made).toHaveLength(0);
  });

  test("a start under a profile gets that profile's server, binds the conversation to its home", async () => {
    const t = selection();
    const server = await t.select("c1", work);
    expect(server).not.toBe(t.main);
    expect((server as unknown as FakeServer).home).toBe("/homes/work");
    expect(t.servers.profileOf("c1")).toBe("work");
    expect(t.servers.pinOf("c1")).toEqual({ id: "work", home: "profile" });
  });

  test("a start that names no profile clears an earlier binding", async () => {
    const t = selection();
    await t.select("c1", work);
    expect(await t.select("c1", null)).toBe(t.main);
    expect(t.servers.profileOf("c1")).toBeUndefined();
  });

  test("a live profile thread stays on its server and asks nobody", async () => {
    const t = selection({ live: ["c1"], resolved: null });
    const server = await t.select("c1", work);
    expect(await t.select("c1")).toBe(server);
    expect(t.resolves).toEqual([]);
  });

  test("a live thread whose server is draining takes no turn there: the selection waits for the stop and resolves where its profile runs now", async () => {
    const live = ["c1"];
    const t = selection({ live, resolved: { id: "work", home: "/machine/.codex", homeKind: "machine" } });
    const own = await t.select("c1", work) as unknown as FakeServer;
    own.turns = 1;
    const drain = t.servers.reconcile([{ id: "work", home: "/machine/.codex" }]);
    let picked: unknown = null;
    const next = t.select("c1").then((server) => { picked = server; return server; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(picked).toBeNull();
    expect(own.stops).toBe(0);
    // The stop retires the thread, as the daemon's retire does.
    live.splice(0);
    own.finishTurns();
    await drain;
    expect(await next).toBe(t.main);
    expect(t.resolves).toEqual(["c1"]);
    expect(t.servers.pinOf("c1")).toEqual({ id: "work", home: "machine" });
  });

  test("a live thread on a server that is not draining asks nobody and waits for nothing", async () => {
    const t = selection({ live: ["c1"] });
    const own = await t.select("c1", work);
    expect(t.servers.drainOf("c1")).toBeUndefined();
    expect(await t.select("c1")).toBe(own);
    expect(t.resolves).toEqual([]);
  });

  test("a live thread with no binding is the machine's own", async () => {
    const t = selection({ live: ["c1"] });
    expect(await t.select("c1")).toBe(t.main);
    expect(t.resolves).toEqual([]);
  });

  test("a profile that is the machine's signed-in account shares the machine's own server and pins the machine's home", async () => {
    const t = selection();
    expect(await t.select("c1", home)).toBe(t.main);
    expect(t.made).toHaveLength(0);
    expect(t.servers.pinOf("c1")).toEqual({ id: "home", home: "machine" });
  });

  test("routing an account to the machine's home stops the server it had of its own first, so the two never run at once", async () => {
    const t = selection({ live: ["c9"] });
    const own = await t.select("c9", { id: "home", home: "/homes/home", homeKind: "profile" }) as unknown as FakeServer;
    expect(own.running).toBe(true);
    expect(await t.select("c1", home)).toBe(t.main);
    expect(own.stops).toBe(1);
    expect(t.servers.all()).toHaveLength(0);
    expect(t.servers.pinOf("c9")).toBeUndefined();
  });

  test("routing an account to the machine's home waits for the turn its own server is running", async () => {
    const t = selection({ live: ["c9"] });
    const own = await t.select("c9", { id: "home", home: "/homes/home", homeKind: "profile" }) as unknown as FakeServer;
    own.turns = 1;
    let routed = false;
    const routing = t.select("c1", home).then(() => { routed = true; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(routed).toBe(false);
    expect(own.stops).toBe(0);
    own.finishTurns();
    await routing;
    expect(own.stops).toBe(1);
  });

  test("a profile that is about to get a server of its own first lets the machine's server drop a login it no longer holds", async () => {
    const t = selection();
    const order: string[] = [];
    const deps = { ...t.deps, settleMain: async () => { order.push(`settled with ${t.made.length} server(s) made`); } };
    await selectCodexServer(deps, "c1", work);
    expect(order).toEqual(["settled with 0 server(s) made"]);
  });

  test("an account routed to the machine's home is served only after its own server stopped and the machine's server settled its login", async () => {
    const t = selection({ live: ["c9"] });
    const own = await t.select("c9", { id: "home", home: "/homes/home", homeKind: "profile" }) as unknown as FakeServer;
    const order: string[] = [];
    const deps = { ...t.deps, settleMain: async () => { order.push(`settled with ${own.stops} stop(s)`); } };
    expect(await selectCodexServer(deps, "c1", home)).toBe(t.main);
    expect(order).toEqual(["settled with 1 stop(s)"]);
  });

  test("a conversation with no live thread resolves its profile where a process starts", async () => {
    const t = selection({ resolved: work });
    const server = await t.select("c1");
    expect(t.resolves).toEqual(["c1"]);
    expect((server as unknown as FakeServer).home).toBe("/homes/work");
  });

  test("a profile that is not here is an error and never the machine's own server", async () => {
    const t = selection();
    const missing = selectCodexServer({ ...t.deps, live: () => false, resolve: async () => { throw new CodexProfileUnavailableError("gone"); } }, "c1");
    await expect(missing).rejects.toBeInstanceOf(CodexProfileUnavailableError);
  });

  test("a profile whose server will not start is an error that is not terminal for the message", async () => {
    const t = selection({ resolved: work, comesUp: false });
    const attempt = t.select("c1");
    await pollUntil(() => t.servers.all().length === 1, "the profile server to be made");
    (t.servers.all()[0] as unknown as FakeServer).emit("binaryNotFound", "codex");
    const err = await attempt.catch((e) => e);
    expect(err).toBeInstanceOf(CodexProfileServerError);
    expect(err).not.toBeInstanceOf(UndeliverableMessageError);
    expect(err.message).toBe('Codex profile "work" could not be started on this machine. Check that codex runs under it, then try again.');
  });
});

describe("wiring a profile's server to the daemon", () => {
  test("its thread events reach the machine server's handlers and its process events stay with it", () => {
    const main = new FakeServer(undefined, true);
    const profile = new FakeServer("/homes/work", true);
    forwardCodexEvents(profile as unknown as CodexAppServer, main as unknown as CodexAppServer);
    const seen: unknown[][] = [];
    main.on("turnCompleted", (...args) => seen.push(args));
    main.on("exited", () => seen.push(["exited"]));
    profile.emit("turnCompleted", "thread", "turn", [], "completed");
    profile.emit("exited", 0, null);
    expect(seen).toEqual([["thread", "turn", [], "completed"]]);
  });

  test("an exit retires that server's threads, a ready server wakes recovery, and a failure is logged under the profile id", () => {
    const main = new FakeServer(undefined, true);
    const profile = new FakeServer("/homes/work", true);
    const calls: string[] = [];
    wireProfileServer(profile as unknown as CodexAppServer, { id: "work", home: "/homes/work" }, {
      main: () => main as unknown as CodexAppServer,
      onReady: () => calls.push("ready"),
      retireThreadsOf: (server) => calls.push(server === (profile as unknown) ? "retire work" : "retire other"),
      log: (line) => calls.push(line),
    });
    profile.emit("ready");
    profile.emit("error", new Error("spawn failed"));
    profile.emit("exited", 1, null);
    expect(calls).toEqual(["ready", "[codex-app-server:work] error: spawn failed", "retire work"]);
    // The machine's own exit is none of its business.
    main.emit("exited", 1, null);
    expect(calls).toHaveLength(3);
  });

  test("an error that quotes the profile's home is logged without it", () => {
    const profile = new FakeServer("/homes/work", true);
    const lines: string[] = [];
    wireProfileServer(profile as unknown as CodexAppServer, { id: "work", home: "/homes/work" }, {
      main: () => null,
      onReady: () => {},
      retireThreadsOf: () => {},
      log: (line) => lines.push(line),
    });
    profile.emit("error", new Error("cannot read /homes/work/auth.json"));
    expect(lines).toEqual(["[codex-app-server:work] error: cannot read <home>/auth.json"]);
  });

  test("a home reached through a symlink is scrubbed under its resolved path too, and a missing home does not throw", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scrub-home-"));
    try {
      const real = path.join(dir, "real");
      const link = path.join(dir, "link");
      fs.mkdirSync(real);
      fs.symlinkSync(real, link);
      const resolved = fs.realpathSync(link);
      const lines: string[] = [];
      profileServerLog((line) => lines.push(line), { id: "work", home: link })(`[codex-app-server] cannot read ${resolved}/auth.json, not ${link}/auth.json`);
      expect(lines).toEqual(["[codex-app-server:work] cannot read <home>/auth.json, not <home>/auth.json"]);
      const gone: string[] = [];
      profileServerLog((line) => gone.push(line), { id: "work", home: path.join(dir, "missing") })(`[codex-app-server] cannot read ${path.join(dir, "missing")}/auth.json`);
      expect(gone).toEqual(["[codex-app-server:work] cannot read <home>/auth.json"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("log lines carry the profile id and never the home path", () => {
    const lines: string[] = [];
    const log = profileServerLog((line) => lines.push(line), { id: "work", home: "/homes/work" });
    log("[codex-app-server] spawning: codex app-server");
    log("[codex-app-server] cannot read /homes/work/auth.json");
    expect(lines).toEqual(["[codex-app-server:work] spawning: codex app-server", "[codex-app-server:work] cannot read <home>/auth.json"]);
  });
});
