// How an OpencodeServer starts its child and what it does when the start fails. Fake children and fake fetch only:
// nothing here runs an opencode binary, and `readVersion` stands in for `opencode --version`.

import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpencodeServer } from "./opencodeServer.js";
import { readOpencodeVersion } from "./opencodeServerDialect.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

function fakeChild() {
  const child = new EventEmitter() as any;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signals = [] as string[];
  child.kill = (signal?: string) => {
    child.signals.push(signal ?? "SIGTERM");
    return true;
  };
  return child;
}

// Nothing here waits a fixed time. A start loads modules and runs a version call, so how long it takes depends on the
// machine: every wait is for the thing it needs (`until`), with a ceiling that stretches under load. A test that says
// something did NOT happen first waits for the thing that would have made it happen to have finished, then `settle`s:
// a macrotask only runs once every promise continuation already queued has, so what a continuation was going to do has
// been done by then.
const until = (check: () => boolean, what: string) => pollUntil(check, what, { ms: 15_000, every: 2 });
const settle = () => new Promise<void>((r) => setImmediate(r));
const never = (async () => { throw new Error("no request expected"); }) as unknown as typeof fetch;

/** A server whose spawns are recorded: each one hands back a fresh fake child and remembers the env it got. */
function rig(opts: { readVersion?: (b: string, e: NodeJS.ProcessEnv) => Promise<string | null>; loadDialect?: () => Promise<any>; fetchImpl?: typeof fetch; healthTimeoutMs?: number } = {}) {
  const spawned: { child: any; env: Record<string, string | undefined> }[] = [];
  const logs: string[] = [];
  const errors: Error[] = [];
  const server = new OpencodeServer({
    log: (m) => logs.push(m),
    spawnFn: ((_b: string, _a: string[], o: any) => {
      const child = fakeChild();
      spawned.push({ child, env: o.env });
      return child;
    }) as any,
    fetchImpl: never,
    healthTimeoutMs: 5000,
    idleTimeoutMs: 0,
    ...opts,
  });
  server.on("error", (e) => errors.push(e));
  return { server, spawned, logs, errors };
}

const announce = (child: any) => child.stdout.write("server listening on http://127.0.0.1:45999\n");

const saved = process.env.OPENCODE_CONFIG_CONTENT;
afterEach(() => {
  if (saved === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
  else process.env.OPENCODE_CONFIG_CONTENT = saved;
});

describe("a start that fails is not left running", () => {
  test("a dialect module that fails to load emits an error and kills the child, which restarts like any other failed start", async () => {
    const { server, spawned, errors, logs } = rig({ loadDialect: async () => { throw new Error("cannot load module"); } });
    server.start();
    await until(() => spawned.length === 1, "the child to be spawned");
    announce(spawned[0].child);
    await until(() => errors.length > 0 && spawned[0].child.signals.length > 0, "the failed start to be reported and its child killed");
    expect(errors.map((e) => e.message)).toEqual(["cannot load module"]);
    expect(spawned[0].child.signals).toContain("SIGTERM");
    spawned[0].child.emit("close", null, "SIGTERM");
    expect(logs.some((l) => l.includes("restarting in"))).toBe(true);
    server.stop();
  });

  test("a probe that throws is handled the same way", async () => {
    const real = await import("./opencodeServerDialect.js");
    const { server, spawned, errors } = rig({ loadDialect: async () => ({ ...real, probeOpencodeDialect: async () => { throw new Error("probe blew up"); } }) });
    server.start();
    await until(() => spawned.length === 1, "the child to be spawned");
    announce(spawned[0].child);
    await until(() => errors.length > 0 && spawned[0].child.signals.length > 0, "the failed start to be reported and its child killed");
    expect(errors.map((e) => e.message)).toEqual(["probe blew up"]);
    expect(spawned[0].child.signals).toContain("SIGTERM");
    server.stop();
  });

  test("a late failure of an old start leaves the child of a new start alone", async () => {
    let rejectFirst!: (e: Error) => void;
    let calls = 0;
    const { server, spawned, errors } = rig({
      loadDialect: () => (++calls === 1 ? new Promise((_, rej) => { rejectFirst = rej; }) : new Promise(() => {})),
    });
    server.start();
    await until(() => spawned.length === 1, "the first child to be spawned");
    announce(spawned[0].child);
    await until(() => calls === 1, "the first start to be loading the dialect");
    server.stop();
    server.start();
    expect(spawned.length).toBe(2);
    announce(spawned[1].child);
    await until(() => calls === 2, "the second start to be loading the dialect");
    rejectFirst(new Error("old start failed"));
    await settle();
    expect(errors).toEqual([]);
    expect(spawned[1].child.signals).toEqual([]);
    server.stop();
  });
});

describe("the health budget", () => {
  test("starts once the dialect module is in, so a slow load on a busy machine is not held against the server", async () => {
    const real = await import("./opencodeServerDialect.js");
    const healthy = (async () => new Response(JSON.stringify({ healthy: true }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const slowLoad = async () => {
      await new Promise((r) => setTimeout(r, 300)); // a load that takes longer than the whole budget
      return real;
    };
    const { server, spawned, errors } = rig({ loadDialect: slowLoad, fetchImpl: healthy, healthTimeoutMs: 100 });
    const settled = new Promise<void>((resolve) => {
      server.once("ready", () => resolve());
      server.once("error", () => resolve());
    });
    server.start();
    await until(() => spawned.length === 1, "the child to be spawned");
    announce(spawned[0].child);
    await settled;
    expect(errors).toEqual([]);
    expect(server.running).toBe(true);
    server.stop();
  });
});

describe("the serve child starts with automations off on 2.x only", () => {
  const envOf = async (version: string | null, existing?: string) => {
    if (existing === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = existing;
    const r = rig({ readVersion: async () => version });
    r.server.start();
    await until(() => r.spawned.length === 1, "the child to be spawned");
    r.server.stop();
    return { ...r, env: r.spawned[0].env };
  };

  test("2.x gets automations false through OPENCODE_CONFIG_CONTENT", async () => {
    const { env } = await envOf("opencode v2.6.6\n");
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ automations: false });
  });

  test("1.x gets the env it always got, with or without a config of the person's own", async () => {
    expect((await envOf("1.4.2\n")).env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect((await envOf("1.4.2\n", '{"model":"a/b"}')).env.OPENCODE_CONFIG_CONTENT).toBe('{"model":"a/b"}');
  });

  test("what the person already has in the variable is kept and automations is set on top", async () => {
    const { env } = await envOf("2.5.1\n", '{"model":"a/b","automations":true}');
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ model: "a/b", automations: false });
  });

  test("a value that is not a JSON object is passed on exactly as it is, and the one log line does not quote it", async () => {
    const odd = "{env:SOMETHING_SECRET} // not json";
    const { env, logs } = await envOf("2.5.1\n", odd);
    expect(env.OPENCODE_CONFIG_CONTENT).toBe(odd);
    const notes = logs.filter((l) => l.includes("OPENCODE_CONFIG_CONTENT"));
    expect(notes.length).toBe(1);
    expect(notes[0]).not.toContain("SOMETHING_SECRET");
  });

  test("an unknown version starts the child without the key and says so", async () => {
    for (const out of [null, "", "warning: something about 2.6.6 here\n"]) {
      const { env, logs } = await envOf(out);
      expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
      expect(logs.some((l) => l.includes("could not read the OpenCode version"))).toBe(true);
    }
  });

  test("a version reader that throws is the same as an unknown version", async () => {
    delete process.env.OPENCODE_CONFIG_CONTENT;
    const r = rig({ readVersion: async () => { throw new Error("boom"); } });
    r.server.start();
    await until(() => r.spawned.length === 1, "the child to be spawned");
    expect(r.spawned[0].env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    r.server.stop();
  });
});

describe("the version is asked once, and never lets a start double up", () => {
  const gated = () => {
    let release!: (v: string) => void;
    let asked = 0;
    const gate = new Promise<string>((r) => { release = r; });
    return { readVersion: async () => { asked++; return gate; }, release, asked: () => asked };
  };

  test("start twice while it is being asked spawns one child", async () => {
    const g = gated();
    const { server, spawned } = rig({ readVersion: g.readVersion });
    server.start();
    server.start();
    expect(spawned.length).toBe(0);
    g.release("2.6.6");
    await until(() => spawned.length >= 1, "the child to be spawned");
    await settle(); // a second spawn would come from the same answer, in the same batch of continuations
    expect(spawned.length).toBe(1);
    server.stop();
  });

  test("stop while it is being asked spawns nothing", async () => {
    const g = gated();
    const { server, spawned } = rig({ readVersion: g.readVersion });
    server.start();
    server.stop();
    g.release("2.6.6");
    await until(() => (server as any).serveEnvExtra !== undefined, "the version answer to be taken in");
    await settle();
    expect(spawned.length).toBe(0);
  });

  test("stop then start while it is being asked spawns one child, with the answer to a single question", async () => {
    const g = gated();
    const { server, spawned } = rig({ readVersion: g.readVersion });
    server.start();
    server.stop();
    server.start();
    g.release("2.6.6");
    await until(() => spawned.length >= 1, "the child to be spawned");
    await settle();
    expect(spawned.length).toBe(1);
    expect(g.asked()).toBe(1);
    server.stop();
  });

  test("a later start or restart spawns at once, without asking again", async () => {
    let asked = 0;
    const { server, spawned } = rig({ readVersion: async () => { asked++; return "2.6.6"; } });
    server.start();
    await until(() => spawned.length === 1, "the first child to be spawned");
    server.stop();
    server.start();
    expect(spawned.length).toBe(2);
    expect(asked).toBe(1);
    server.stop();
  });
});

describe("the default version reader", () => {
  test("reads stdout of a stand-in script, and answers null for a binary that is not there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-version-"));
    try {
      const script = path.join(dir, "fake-opencode");
      fs.writeFileSync(script, "#!/bin/sh\necho opencode v2.6.6\n", { mode: 0o755 });
      expect((await readOpencodeVersion(script, { PATH: "/usr/bin:/bin" }))?.trim()).toBe("opencode v2.6.6");
      expect(await readOpencodeVersion(path.join(dir, "missing"), { PATH: "/usr/bin:/bin" })).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
