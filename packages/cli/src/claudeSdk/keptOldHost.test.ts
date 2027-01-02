// A Claude SDK host started before 1.1.766 deletes its spec and state when its session ends, hold or not, and it keeps
// running across an update. On a held machine the daemon that reattaches it gives those files second names in kept, and
// keeps the state the host wrote last. The host here is testing/oldHost.ts, which ends as those versions did.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { backends, makeBackend, useBackends, worlds } from "../test-helpers/sdkBackendWorld.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { keptDir } from "../workspace/recordHold.js";
import { treePolicyFile } from "../workspace/treePolicy.js";
import { codecastPath } from "../codecastDir.js";
import { hostProcessAlive, readHostState } from "./client.js";
import { sdkHostPaths } from "./paths.js";
import { fakeWorld, type FakeWorld } from "./testing/harness.js";

useBackends();

const OLD_HOST = [process.execPath, path.join(import.meta.dir, "testing", "oldHost.ts")];
let codecastDir: IsolatedCodecastDir;
/** Every old host a test started: one a failed test left with no daemon attached would otherwise outlive the run. */
const hosts: Array<{ pid: number; id: string; dir: string }> = [];
beforeEach(() => { codecastDir = isolateCodecastDir(); });
afterEach(async () => {
  for (const h of hosts.splice(0)) if (await hostProcessAlive(h.pid, h.id, h.dir)) try { process.kill(h.pid, "SIGKILL"); } catch {}
  codecastDir.restore();
});

const hold = () => fs.writeFileSync(treePolicyFile(), JSON.stringify({ hold: { host: "records are being kept" } }));
const kept = () => { try { return fs.readdirSync(keptDir("claude-sdk")).sort(); } catch { return []; } };
const read = (name: string) => fs.readFileSync(path.join(keptDir("claude-sdk"), name), "utf-8");
const T = 120_000;

/** A world whose hosts live in this codecast folder, as on a machine. */
function world(): FakeWorld {
  const w = { ...fakeWorld([]), hostDir: codecastPath("claude-sdk") };
  fs.mkdirSync(w.hostDir, { recursive: true });
  worlds.push(w);
  return w;
}

/** A daemon's backend over `w`, launching old hosts; `log` gathers its lines. */
const daemon = (w: FakeWorld, log: string[] = [], attachTimeoutMs?: number) => makeBackend(w, () => null, { log: (l) => log.push(l) }, OLD_HOST, 60_000, attachTimeoutMs);

/** A daemon starts an old host and exits; returns the host's files and pid. */
async function oldHostRunning(w: FakeWorld) {
  const first = daemon(w);
  await first.backend.start("conv1", w.spec());
  const paths = sdkHostPaths(w.spec().sessionId, w.hostDir);
  const pid = readHostState(w.spec().sessionId, w.hostDir)!.pid;
  hosts.push({ pid, id: w.spec().sessionId, dir: w.hostDir });
  first.backend.detachAll();
  backends.splice(backends.indexOf(first.backend), 1);
  return { paths, pid, spec: fs.readFileSync(paths.spec, "utf-8"), state: fs.readFileSync(paths.state, "utf-8") };
}

/** The daemon after an update: a backend over the same folder, reattaching what runs. */
async function restart(w: FakeWorld, log: string[] = []) {
  const d = daemon(w, log);
  expect(await d.backend.reattachAll()).toEqual(["conv1"]);
  return d;
}

const ended = (h: { paths: { spec: string }; pid: number }, w: FakeWorld) =>
  pollUntil(async () => !fs.existsSync(h.paths.spec) && !(await hostProcessAlive(h.pid, w.spec().sessionId, w.hostDir)), "the old host gone with its files", { ms: 60_000 });

/** The kept names of one of the host's files. */
const namesOf = (file: string) => kept().filter((n) => n.startsWith(`${path.basename(file)}.`));
const lastState = (file: string) => namesOf(file).map((n) => JSON.parse(read(n))).find((s) => s.exitReason);

describe("a host from before the update, on a held machine", () => {
  test("its spec, its last state and its log are kept when its session ends", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    await restart(w);
    process.kill(h.pid, "SIGUSR2");
    await ended(h, w);
    expect(namesOf(h.paths.spec).map(read)).toEqual([h.spec]);
    expect(lastState(h.paths.state)).toMatchObject({ sessionId: w.spec().sessionId, status: "stopped", exitReason: "claude exited" });
    expect(namesOf(h.paths.log).map(read).join("")).toContain("claude exited");
  }, T);

  test("an idle park keeps them too", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    const d = await restart(w);
    let parked = false;
    expect(await d.backend.park("conv1", { ready: () => true, parked: () => { parked = true; } })).toBe(true);
    await ended(h, w);
    expect(parked).toBe(true);
    expect(namesOf(h.paths.spec).map(read)).toEqual([h.spec]);
    expect(lastState(h.paths.state)).toMatchObject({ status: "stopped", exitReason: "stopped" });
  }, T);

  test("two more daemon restarts add no names for files that did not change, and a changed state gets one", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    const log: string[] = [];
    for (let i = 0; i < 3; i++) {
      const d = await restart(w, log);
      d.backend.detachAll();
      backends.splice(backends.indexOf(d.backend), 1);
    }
    expect([namesOf(h.paths.spec).length, namesOf(h.paths.state).length, namesOf(h.paths.log).length]).toEqual([1, 1, 1]);
    const d = await restart(w, log);
    await d.backend.deliver("conv1", "m1", "hello");
    await pollUntil(() => readHostState(w.spec().sessionId, w.hostDir)?.activity?.message === "turn 1", "the turn's end", { ms: 60_000 });
    d.backend.detachAll();
    backends.splice(backends.indexOf(d.backend), 1);
    await restart(w, log);
    expect([namesOf(h.paths.spec).length, namesOf(h.paths.state).length, namesOf(h.paths.log).length]).toEqual([1, 2, 1]);
    expect(log.filter((l) => /second name|could not be kept/.test(l))).toEqual([]);
  }, T);

  test("what kept holds already stays as it was", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    fs.mkdirSync(keptDir("claude-sdk"), { recursive: true });
    const earlier = { [`${path.basename(h.paths.spec)}.earlier`]: "an earlier spec", [`${path.basename(h.paths.state)}.earlier`]: "an earlier state" };
    for (const [n, text] of Object.entries(earlier)) fs.writeFileSync(path.join(keptDir("claude-sdk"), n), text);
    await restart(w);
    process.kill(h.pid, "SIGUSR2");
    await ended(h, w);
    for (const [n, text] of Object.entries(earlier)) expect(read(n)).toBe(text);
    expect(namesOf(h.paths.spec).map(read).sort()).toEqual([h.spec, "an earlier spec"].sort());
  }, T);

  test("a name that cannot be made is one line in the log, and the reattach goes on", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    fs.mkdirSync(path.dirname(keptDir("claude-sdk")), { recursive: true });
    fs.writeFileSync(keptDir("claude-sdk"), "not a folder");
    const log: string[] = [];
    const d = await restart(w, log);
    const lines = log.filter((l) => l.includes("second name"));
    expect(lines.length).toBe(1);
    for (const f of [h.paths.spec, h.paths.state, h.paths.log]) expect(lines[0]).toContain(path.basename(f));
    expect(lines[0]).not.toContain(h.spec);
    expect(await d.backend.deliver("conv1", "m1", "hello")).toBe("sent");
    expect(d.backend.isRunning("conv1")).toBe(true);
  }, T);

  test("a session that ends and is resumed under the same id keeps the earlier spec and state next to the new ones", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    const d = await restart(w);
    process.kill(h.pid, "SIGUSR2");
    await ended(h, w);
    const before = Object.fromEntries(kept().map((n) => [n, read(n)]));
    await d.backend.deliver("conv1", "m1", "hello");
    await pollUntil(() => fs.existsSync(h.paths.spec) && readHostState(w.spec().sessionId, w.hostDir)?.pid !== h.pid, "the new host", { ms: 60_000 });
    for (const [n, text] of Object.entries(before)) if (!n.startsWith(path.basename(h.paths.log))) expect(read(n)).toBe(text);
    const newer = [fs.statSync(h.paths.spec).ino, fs.statSync(h.paths.state).ino];
    expect(kept().filter((n) => newer.includes(fs.statSync(path.join(keptDir("claude-sdk"), n)).ino))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(h.paths.spec, "utf-8")).resume).toBe(true);
    expect(lastState(h.paths.state)).toMatchObject({ exitReason: "claude exited" });
  }, T);

  test("a session resumed after the daemon found its old host dead keeps the old host's spec and state", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    process.kill(h.pid, "SIGKILL");
    await pollUntil(async () => !(await hostProcessAlive(h.pid, w.spec().sessionId, w.hostDir)), "the old host dead", { ms: 60_000 });
    const d = daemon(w);
    expect(await d.backend.reattachAll()).toEqual([]);
    await d.backend.deliver("conv1", "m1", "hello");
    await pollUntil(() => readHostState(w.spec().sessionId, w.hostDir)?.pid !== h.pid && fs.existsSync(h.paths.spec), "the new host", { ms: 60_000 });
    expect(namesOf(h.paths.spec).map(read)).toContain(h.spec);
    expect(namesOf(h.paths.state).map(read)).toContain(h.state);
  }, T);
});

describe("a host from before the update that no daemon is attached to", () => {
  test("a stop by signal keeps its spec and its state as it was before the signal", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    const d = daemon(w);
    expect(d.backend.isRunning("conv1")).toBe(false);
    expect(await d.backend.stop("conv1", { forget: false })).toBe(true);
    await ended(h, w);
    expect(namesOf(h.paths.spec).map(read)).toEqual([h.spec]);
    expect(namesOf(h.paths.state).map(read)).toContain(h.state);
  }, T);

  test("a host that does not answer the reattach has its files kept, and keeps its spec when it ends by itself", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    fs.writeFileSync(`${h.paths.spec}.mute`, "");
    const d = daemon(w, [], 1_000);
    expect(await d.backend.reattachAll()).toEqual([]);
    expect(d.backend.isRunning("conv1")).toBe(false);
    expect(namesOf(h.paths.spec).map(read)).toEqual([h.spec]);
    expect(namesOf(h.paths.state).map(read)).toEqual([h.state]);
    expect(namesOf(h.paths.log).length).toBe(1);
    process.kill(h.pid, "SIGUSR2");
    await ended(h, w);
    expect(namesOf(h.paths.spec).map(read)).toEqual([h.spec]);
  }, T);

  test("stopping a host the server retired keeps its spec and state", async () => {
    hold();
    const w = world();
    const h = await oldHostRunning(w);
    const d = daemon(w);
    expect(await d.backend.stopRetiredHosts(async () => true, (c) => d.backend.stop(c, { forget: false }))).toEqual(["conv1"]);
    await ended(h, w);
    expect(namesOf(h.paths.spec).map(read)).toEqual([h.spec]);
    expect(namesOf(h.paths.state).map(read)).toContain(h.state);
  }, T);

  test("on a machine that is not held, a stop keeps nothing", async () => {
    const w = world();
    const h = await oldHostRunning(w);
    const d = daemon(w);
    expect(await d.backend.stop("conv1", { forget: false })).toBe(true);
    await ended(h, w);
    expect(fs.existsSync(keptDir())).toBe(false);
  }, T);
});

test("a hold set after the reattach keeps the spec, the last state and the log when the session ends", async () => {
  const w = world();
  const h = await oldHostRunning(w);
  await restart(w);
  expect(fs.existsSync(keptDir())).toBe(false);
  hold();
  process.kill(h.pid, "SIGUSR2");
  await ended(h, w);
  expect(namesOf(h.paths.spec).map(read)).toEqual([h.spec]);
  expect(lastState(h.paths.state)).toMatchObject({ status: "stopped", exitReason: "claude exited" });
  expect(namesOf(h.paths.log).map(read).join("")).toContain("claude exited");
}, T);

test("on a machine that is not held, nothing goes to kept", async () => {
  const w = world();
  const h = await oldHostRunning(w);
  await restart(w);
  process.kill(h.pid, "SIGUSR2");
  await ended(h, w);
  expect(fs.existsSync(keptDir())).toBe(false);
}, T);

describe("a daemon starting on a held machine with many bound sessions", () => {
  const BOUND = 400;
  const id = (i: number) => `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;

  /** Sessions that ended long ago: no host runs, and each left a log. `linked` of them were kept at an earlier start. */
  function endedSessions(w: FakeWorld, linked: number) {
    const bindings: Record<string, unknown> = {};
    fs.mkdirSync(keptDir("claude-sdk"), { recursive: true });
    for (let i = 0; i < BOUND; i++) {
      bindings[`conv-${i}`] = { sessionId: id(i), hostId: id(i), spec: { ...w.spec(), sessionId: id(i) }, sentAt: {} };
      const log = sdkHostPaths(id(i), w.hostDir).log;
      fs.writeFileSync(log, `log ${i}`);
      if (i < linked) fs.linkSync(log, path.join(keptDir("claude-sdk"), `${path.basename(log)}.20261227T132026.1.linked`));
    }
    fs.writeFileSync(path.join(w.hostDir, "conversations.json"), JSON.stringify(bindings));
  }

  test("what the daemon does next runs before any file is kept", async () => {
    hold();
    const w = world();
    endedSessions(w, 0);
    const d = daemon(w);
    let keptAtNext = -1;
    const done = d.backend.reattachAll();
    // What the daemon does next in the same turn is subscribe to its messages.
    expect(kept()).toEqual([]);
    queueMicrotask(() => { keptAtNext = kept().length; });
    await done;
    expect(keptAtNext).toBe(0);
    expect(kept()).toHaveLength(BOUND);
  }, T);

  test("the never-touch list and the kept folder are read once for all of them, and a kept file gets no second name", async () => {
    hold();
    const w = world();
    endedSessions(w, BOUND - 1);
    const d = daemon(w);
    const list = spyOn(fs, "readFileSync");
    const folder = spyOn(fs, "readdirSync");
    try {
      await d.backend.reattachAll();
      expect(list.mock.calls.filter(([file]) => file === treePolicyFile())).toHaveLength(1);
      expect(folder.mock.calls.filter(([dir]) => dir === keptDir("claude-sdk"))).toHaveLength(1);
    } finally {
      list.mockRestore();
      folder.mockRestore();
    }
    expect(kept()).toHaveLength(BOUND);
  }, T);
});
