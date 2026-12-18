import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { CodexAppServer } from "./codexAppServer.js";
import { CodexProfileServerError, CodexProfileServers, selectCodexServer } from "./codexProfileServers.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { CodexProfileUnavailableError, type ResolvedCodexProfile } from "./codexProfileLaunch.js";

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
}

function pool(comesUp = true) {
  const made: FakeServer[] = [];
  const servers = new CodexProfileServers(({ home }) => {
    const server = new FakeServer(home, comesUp);
    made.push(server);
    return server as unknown as CodexAppServer;
  });
  return { servers, made };
}

const work: ResolvedCodexProfile = { id: "work", home: "/homes/work" };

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

  test("two profiles run two servers", async () => {
    const { servers, made } = pool();
    await servers.ensure(work);
    await servers.ensure({ id: "home", home: "/homes/home" });
    expect(made.map((m) => m.home)).toEqual(["/homes/work", "/homes/home"]);
    expect(servers.all()).toHaveLength(2);
  });

  test("a profile whose home moved gets a new server and the old one stops", async () => {
    const { servers, made } = pool();
    await servers.ensure(work);
    await servers.ensure({ id: "work", home: "/machine/.codex" });
    expect(made).toHaveLength(2);
    expect(made[0].stops).toBe(1);
    expect(made[1].home).toBe("/machine/.codex");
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
    servers.bind("c1", "work");
    expect(servers.serverOf("c1")).toBe(server as any);
    servers.bind("c1", null);
    expect(servers.serverOf("c1")).toBeUndefined();
  });
});

function selection(opts: { live?: string[]; resolved?: ResolvedCodexProfile | null; comesUp?: boolean } = {}) {
  const { servers, made } = pool(opts.comesUp ?? true);
  const main = new FakeServer(undefined, true) as unknown as CodexAppServer;
  const resolves: string[] = [];
  const deps = {
    pool: servers,
    main: () => main,
    mainHome: "/machine/.codex",
    live: (id: string) => (opts.live ?? []).includes(id),
    resolve: async (id: string) => { resolves.push(id); return opts.resolved ?? null; },
  };
  return { servers, made, main, resolves, select: (c?: string, p?: ResolvedCodexProfile | null) => selectCodexServer(deps, c, p) };
}

describe("selectCodexServer", () => {
  test("a conversation with no profile gets the machine's own server", async () => {
    const t = selection();
    expect(await t.select("c1")).toBe(t.main);
    expect(await t.select(undefined)).toBe(t.main);
    expect(t.made).toHaveLength(0);
  });

  test("a start under a profile gets that profile's server and binds the conversation", async () => {
    const t = selection();
    const server = await t.select("c1", work);
    expect(server).not.toBe(t.main);
    expect((server as unknown as FakeServer).home).toBe("/homes/work");
    expect(t.servers.profileOf("c1")).toBe("work");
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

  test("a live thread with no binding is the machine's own", async () => {
    const t = selection({ live: ["c1"] });
    expect(await t.select("c1")).toBe(t.main);
    expect(t.resolves).toEqual([]);
  });

  test("a profile that is the machine's signed-in account shares the machine's own server", async () => {
    const t = selection();
    expect(await t.select("c1", { id: "home", home: "/machine/.codex/" })).toBe(t.main);
    expect(t.made).toHaveLength(0);
    expect(t.servers.profileOf("c1")).toBeUndefined();
  });

  test("a conversation with no live thread resolves its profile where a process starts", async () => {
    const t = selection({ resolved: work });
    const server = await t.select("c1");
    expect(t.resolves).toEqual(["c1"]);
    expect((server as unknown as FakeServer).home).toBe("/homes/work");
  });

  test("a profile that is not here is an error and never the machine's own server", async () => {
    const t = selection();
    const missing = selectCodexServer({ pool: t.servers, main: () => t.main, mainHome: "/machine/.codex", live: () => false, resolve: async () => { throw new CodexProfileUnavailableError("gone"); } }, "c1");
    await expect(missing).rejects.toBeInstanceOf(CodexProfileUnavailableError);
  });

  test("a profile whose server will not start is an error, not the machine's own server", async () => {
    const t = selection({ resolved: work, comesUp: false });
    const attempt = t.select("c1");
    await pollUntil(() => t.servers.all().length === 1, "the profile server to be made");
    (t.servers.all()[0] as unknown as FakeServer).emit("binaryNotFound", "codex");
    await expect(attempt).rejects.toBeInstanceOf(CodexProfileServerError);
  });
});
