import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RemoteHost } from "../remote/session-move.js";
import { CAST_UNREADABLE, SLOW_HOST_READ_MS, START_NEEDS_CAST, castForPrepare, hostCastPlatform, hostCastQuery, parseHostCastAnswer, readHostCastVersion } from "./updateHost.js";
import { WORK_UNKNOWN } from "./startRestart.js";
import { HostCastBehind, type CastRelease } from "./installRelease.js";

const host = { user: "ubuntu", address: "10.0.0.1", keyPath: "/k" } as RemoteHost;
const release = (version: string): CastRelease => ({ version, binaries: {} });

type Opts = {
  update?: () => any;
  release?: (v: string) => CastRelease;
  platform?: "linux" | "darwin" | "devbox";
  latest?: string | null;
  updates?: "on" | "off" | "unreadable";
  /** What holds a restart, on each ask: before the install, then after it. */
  held?: Array<string | null>;
  restart?: () => any;
  note?: () => void;
};

/** castForPrepare against a made-up host: `versions` are what it reports on each read. */
function run(laptop: string, versions: Array<string | null>, opts: Opts = {}) {
  const calls: Array<{ platform: string; restart: boolean; release?: string }> = [];
  const lines: string[] = [];
  const noted: string[] = [];
  const order: string[] = [];
  const reads = [...versions];
  const waits: number[] = [];
  const call = () => castForPrepare(host, opts.platform ?? "linux", (m) => lines.push(m), { hostId: "cloud-1", deviceId: "dev-1", session: "jx7test" }, {
    laptop: () => laptop,
    read: (_h, _p, timeoutMs = 30_000) => {
      waits.push(timeoutMs);
      return reads.length > 1 ? reads.shift()! : reads[0];
    },
    latest: () => (opts.latest === undefined ? "9.9.9" : opts.latest),
    release: opts.release ?? release,
    updates: () => opts.updates ?? "on",
    heldBy: async (_h, device) => { order.push(`held? ${device}`); return (opts.held ?? []).shift() ?? null; },
    note: (_h, line) => { opts.note?.(); order.push(`note ${line.split(":")[0]}`); noted.push(line); },
    restart: () => { order.push("restart"); return (opts.restart ?? (() => ({ pid: "42" })))(); },
    update: (_h, platform, o) => {
      order.push("install");
      calls.push({ platform, restart: o.restart, release: o.release?.version });
      return (opts.update ?? (() => ({ version: o.release!.version })))();
    },
  });
  return { call, calls, lines, waits, noted, order };
}

test("a host with automatic updates on gets exactly the laptop's release, proven by reading it back, and its idle daemon restarts", async () => {
  const r = run("1.1.213", ["1.1.200", "1.1.213"]);
  expect(await r.call()).toBe("host cast updated to 1.1.213 and its daemon restarted onto it");
  expect(r.calls).toEqual([{ platform: "linux", restart: false, release: "1.1.213" }]);
  expect(r.order).toEqual(["held? dev-1", "note host_start_update", "install", "held? dev-1", "note host_start_restart", "restart"]);
});

test("a host at or ahead of the laptop is left alone: never a downgrade", async () => {
  const same = run("1.1.213", ["1.1.213"]);
  expect(await same.call()).toBe("cast 1.1.213 on the host");
  const ahead = run("1.1.200", ["1.1.213"]);
  expect(await ahead.call()).toBe("cast 1.1.213 on the host, ahead of this laptop's 1.1.200");
  expect([...same.order, ...ahead.order]).toEqual([]);
});

test("a host with automatic updates off keeps its version and its daemon, and the start goes on", async () => {
  for (const updates of ["off", "unreadable"] as const) {
    const r = run("1.1.900", ["1.1.740"], { updates });
    expect(await r.call()).toContain("cast 1.1.740 on the host, behind this laptop's 1.1.900");
    expect(r.order).toEqual([]);
  }
  expect(await run("1.1.900", [START_NEEDS_CAST], { updates: "off" }).call()).toContain("its automatic updates are off, so it stays");
});

test("with automatic updates off, a host below what a start needs refuses it: the version there, the one needed, who can update", async () => {
  const cases: Array<[string | null, string]> = [["1.1.673", "1.1.673"], [null, "none"], [CAST_UNREADABLE, "that gives no version"]];
  for (const [version, shown] of cases) {
    const r = run("1.1.900", [version], { updates: "off" });
    const err = await r.call().then(() => null, (e) => e);
    expect(err).toBeInstanceOf(HostCastBehind);
    expect(err.message).toBe(
      `the host runs cast ${shown}, and starting work there needs ${START_NEEDS_CAST} or newer; its automatic updates are off, so nothing was installed or started. ` +
        "Whoever looks after that machine can update it: cast hosts update cloud-1 --confirm cloud-1",
    );
    expect(r.order).toEqual([]);
  }
});

test("work on the host before the install: nothing is installed, the start runs on the host's version, and output and log say why", async () => {
  for (const platform of ["linux", "devbox", "darwin"] as const) {
    const r = run("1.1.900", ["1.1.740"], { platform, held: ["a flow run on it"] });
    const line = "cast 1.1.740 on the host, behind this laptop's 1.1.900; an update would restart its daemon under running work (a flow run on it), so it stays until a start finds the host quiet";
    expect(await r.call()).toBe(line);
    expect(r.lines).toEqual([line]);
    expect(r.calls).toEqual([]);
    expect(r.order).toEqual(["held? dev-1", "note host_start_update_held"]);
    expect(r.noted[0]).toMatch(/1\.1\.900 not installed: a flow run on it; by .+, session jx7test$/);
  }
});

test("work on a host below what a start needs refuses the start with the reason", async () => {
  const r = run("1.1.900", ["1.1.673"], { held: ["a flow run on it"] });
  const err = await r.call().then(() => null, (e) => e);
  expect(err).toBeInstanceOf(HostCastBehind);
  expect(err.message).toContain(`the host runs cast 1.1.673, and starting work there needs ${START_NEEDS_CAST} or newer; an update would restart its daemon under running work (a flow run on it), so nothing was installed or started`);
  expect(r.calls).toEqual([]);
  const unsure = await run("1.1.900", ["1.1.673"], { held: [`${WORK_UNKNOWN} (ssh: timeout)`] }).call().then(() => null, (e) => e);
  expect(unsure.message).toContain(`; ${WORK_UNKNOWN} (ssh: timeout), and an update would restart its daemon, so nothing was installed or started`);
});

test("work that began during the install: this start restarts nothing, and says the daemon moves over soon by itself", async () => {
  const unsure = await run("1.1.213", ["1.1.200", "1.1.213"], { held: [null, `${WORK_UNKNOWN} (ssh: timeout)`] }).call();
  expect(unsure).toContain(`; ${WORK_UNKNOWN} (ssh: timeout), so this start did not restart its daemon`);
  const r = run("1.1.213", ["1.1.200", "1.1.213"], { held: [null, "a landing on it"] });
  expect(await r.call()).toBe("host cast updated to 1.1.213; work began there meanwhile (a landing on it), so this start did not restart its daemon, which moves over by itself soon, at the next cast command there");
  expect(r.order).toEqual(["held? dev-1", "note host_start_update", "install", "held? dev-1", "note host_start_update"]);
});

test("the host's log names the machine and the session before the install; a log that cannot be written stops the install", async () => {
  const r = run("1.1.213", ["1.1.200", "1.1.213"]);
  await r.call();
  expect(r.noted).toHaveLength(2);
  expect(r.noted[0]).toMatch(/^host_start_update: installing cast 1\.1\.213 over 1\.1\.200, which restarts the daemon; by .+ \(device .+\), session jx7test$/);
  expect(r.noted[1]).toMatch(/^host_start_restart: daemon restarted onto cast 1\.1\.213; by .+, session jx7test$/);
  const mute = run("1.1.213", ["1.1.200", "1.1.213"], { note: () => { throw new Error("disk full"); } });
  await expect(mute.call()).rejects.toThrow("its log could not be written, so nothing was installed: disk full");
  expect(mute.calls).toEqual([]);
});

test("a host that cannot be brought to the laptop's version stops everything, loudly", async () => {
  const unfetchable = run("1.1.213", ["1.1.200"], { release: () => { throw new Error("no published release objects"); } });
  await expect(unfetchable.call()).rejects.toThrow("cast 1.1.213 could not be fetched: no published release objects");
  await expect(unfetchable.call()).rejects.toBeInstanceOf(HostCastBehind);
  expect(unfetchable.calls).toEqual([]);
  await expect(run("1.1.213", ["1.1.200"], { update: () => { throw new Error("scp failed"); } }).call()).rejects.toThrow("installing 1.1.213 failed: scp failed");
  // Installed, but the host still answers with another version.
  const stuck = run("1.1.213", ["1.1.200", "1.1.200"]);
  await expect(stuck.call()).rejects.toThrow("after installing 1.1.213 it reports 1.1.200");
  expect(stuck.order).not.toContain("restart");
  await expect(run("1.1.213", [null]).call()).rejects.toThrow("the host runs cast none, behind this laptop's 1.1.213");
});

test("a refused daemon restart is reported, not thrown: the host's cast is right, its daemon moves by itself", async () => {
  const r = run("1.1.213", ["1.1.200", "1.1.213"], { restart: () => ({ refused: "sessions" }) });
  expect(await r.call()).toContain("this start could not restart its daemon (sessions), which moves over by itself soon");
});

test("a quiet Mac host is updated, and this start does not restart its daemon", async () => {
  const r = run("2.0.0", ["1.0.0", "2.0.0"], { platform: "darwin" });
  expect(await r.call()).toBe("host cast updated to 2.0.0; its daemon moves over by itself soon, at the next cast command there");
  expect(r.order).toEqual(["held? dev-1", "note host_start_update", "install"]);
  expect(hostCastPlatform({ provider: "scaleway-mac" })).toBe("darwin");
  expect(hostCastPlatform({ platform: "darwin" })).toBe("darwin");
  expect(hostCastPlatform({ provider: "aws" })).toBe("linux");
});

test("a cast that gives no version is asked again with longer to answer before anything is installed", async () => {
  const r = run("1.1.425", [CAST_UNREADABLE, "1.1.428"]);
  expect(await r.call()).toBe("cast 1.1.428 on the host, ahead of this laptop's 1.1.425");
  expect(r.waits).toEqual([30_000, SLOW_HOST_READ_MS]);
  expect(r.calls).toEqual([]);
});

test("a host whose cast still gives no version gets the newest release, never an older laptop's own", async () => {
  const older = run("1.1.425", [CAST_UNREADABLE, CAST_UNREADABLE, "1.1.428"], { latest: "1.1.428" });
  expect(await older.call()).toBe("host cast updated to 1.1.428 and its daemon restarted onto it");
  expect(older.calls).toEqual([{ platform: "linux", restart: false, release: "1.1.428" }]);
  expect(older.lines[0]).toBe("host cast gives no version; installing 1.1.428…");
  // A laptop ahead of the newest release (a source build) installs its own, as for a host behind it.
  const ahead = run("1.1.430", [CAST_UNREADABLE, CAST_UNREADABLE, "1.1.430"], { latest: "1.1.428" });
  await ahead.call();
  expect(ahead.calls.map((c) => c.release)).toEqual(["1.1.430"]);
  const unread = run("1.1.425", [CAST_UNREADABLE], { latest: null });
  await expect(unread.call()).rejects.toBeInstanceOf(HostCastBehind);
  await expect(unread.call()).rejects.toThrow("the host runs cast that gives no version, behind this laptop's 1.1.425, and the newest release could not be read");
  expect(unread.calls).toEqual([]);
});

test("a cast that runs as bare Bun gives no version, where --version took it for a cast ahead of every laptop", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "host-cast-read-"));
  try {
    const bin = path.join(home, ".local/bin");
    fs.mkdirSync(bin, { recursive: true });
    const shell = (command: string, _h?: RemoteHost, timeoutMs = 30_000) =>
      execFileSync("bash", ["-c", command], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] }).trim();
    const exec = (h: RemoteHost, command: string, timeoutMs?: number) => shell(command, h, timeoutMs);
    // The Bun runtime this test runs on, in cast's place: a cast binary that lost its bundle runs exactly so.
    fs.symlinkSync(process.execPath, path.join(bin, "cast"));
    expect(shell('export PATH="$HOME/.local/bin:$PATH"; cast --version')).toBe(Bun.version);
    expect(readHostCastVersion(host, "linux", 30_000, exec)).toBe(CAST_UNREADABLE);
    fs.rmSync(path.join(bin, "cast"));
    fs.writeFileSync(path.join(bin, "cast"), '#!/bin/sh\n[ "$1" = -V ] && [ "$CODECAST_NO_AUTO_UPDATE" = 1 ] && echo 1.1.428\n', { mode: 0o755 });
    expect(readHostCastVersion(host, "linux", 30_000, exec)).toBe("1.1.428");
    fs.rmSync(path.join(bin, "cast"));
    expect(parseHostCastAnswer(shell(hostCastQuery('export PATH="$HOME/.local/bin:/usr/bin:/bin"')))).toBeNull();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
