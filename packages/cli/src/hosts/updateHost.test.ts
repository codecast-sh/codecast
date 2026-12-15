import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RemoteHost } from "../remote/session-move.js";
import { CAST_UNREADABLE, SLOW_HOST_READ_MS, castForPrepare, hostCastPlatform, hostCastQuery, parseHostCastAnswer, readHostCastVersion } from "./updateHost.js";
import { HostCastBehind, type CastRelease } from "./installRelease.js";

const host = { user: "ubuntu", address: "10.0.0.1", keyPath: "/k" } as RemoteHost;
const release = (version: string): CastRelease => ({ version, binaries: {} });

/** castForPrepare against a fake host: `versions` are what it reports on each read. */
function run(laptop: string, versions: Array<string | null>, opts: { update?: () => any; release?: (v: string) => CastRelease; platform?: "linux" | "darwin"; latest?: string | null } = {}) {
  const calls: Array<{ platform: string; restart: boolean; release?: string }> = [];
  const lines: string[] = [];
  const reads = [...versions];
  const waits: number[] = [];
  const call = () => castForPrepare(host, opts.platform ?? "linux", (m) => lines.push(m), {
    laptop: () => laptop,
    read: (_h, _p, timeoutMs = 30_000) => {
      waits.push(timeoutMs);
      return reads.length > 1 ? reads.shift()! : reads[0];
    },
    latest: () => (opts.latest === undefined ? "9.9.9" : opts.latest),
    release: opts.release ?? release,
    update: (_h, platform, o) => {
      calls.push({ platform, restart: o.restart, release: o.release?.version });
      return (opts.update ?? (() => ({ version: o.release!.version, restart: { pid: "42" } })))();
    },
  });
  return { call, calls, lines, waits };
}

test("a host behind this laptop gets exactly the laptop's release, proven by reading it back", () => {
  const r = run("1.1.213", ["1.1.200", "1.1.213"]);
  expect(r.call()).toBe("host cast updated to 1.1.213 and its daemon restarted onto it");
  expect(r.calls).toEqual([{ platform: "linux", restart: true, release: "1.1.213" }]);
});

test("a host at or ahead of the laptop is left alone: never a downgrade", () => {
  const same = run("1.1.213", ["1.1.213"]);
  expect(same.call()).toBe("cast 1.1.213 on the host");
  const ahead = run("1.1.200", ["1.1.213"]);
  expect(ahead.call()).toBe("cast 1.1.213 on the host, ahead of this laptop's 1.1.200");
  expect([...same.calls, ...ahead.calls]).toEqual([]);
});

test("a host that cannot be brought to the laptop's version stops everything, loudly", () => {
  const unfetchable = run("1.1.213", ["1.1.200"], { release: () => { throw new Error("no published release objects"); } });
  expect(unfetchable.call).toThrow(HostCastBehind);
  expect(unfetchable.call).toThrow("cast 1.1.213 could not be fetched: no published release objects");
  expect(unfetchable.calls).toEqual([]);
  expect(run("1.1.213", ["1.1.200"], { update: () => { throw new Error("scp failed"); } }).call).toThrow("installing 1.1.213 failed: scp failed");
  // Installed, but the host still answers with another version.
  expect(run("1.1.213", ["1.1.200", "1.1.200"]).call).toThrow("after installing 1.1.213 it reports 1.1.200");
  expect(run("1.1.213", [null]).call).toThrow("the host runs cast none, behind this laptop's 1.1.213");
});

test("a refused daemon restart is reported, not thrown: the host's cast is right, its daemon moves later", () => {
  const r = run("1.1.213", ["1.1.200", "1.1.213"], { update: () => ({ version: "1.1.213", restart: { refused: "sessions" } }) });
  expect(r.call()).toContain("keeps the old build until its sessions can stop");
});

test("a Mac host is updated without a restart, which would end its sessions", () => {
  const r = run("2.0.0", ["1.0.0", "2.0.0"], { platform: "darwin", update: () => ({ version: "2.0.0" }) });
  r.call();
  expect(r.calls).toEqual([{ platform: "darwin", restart: false, release: "2.0.0" }]);
  expect(hostCastPlatform({ provider: "scaleway-mac" })).toBe("darwin");
  expect(hostCastPlatform({ platform: "darwin" })).toBe("darwin");
  expect(hostCastPlatform({ provider: "aws" })).toBe("linux");
});

test("a cast that gives no version is asked again with longer to answer before anything is installed", () => {
  const r = run("1.1.425", [CAST_UNREADABLE, "1.1.428"]);
  expect(r.call()).toBe("cast 1.1.428 on the host, ahead of this laptop's 1.1.425");
  expect(r.waits).toEqual([30_000, SLOW_HOST_READ_MS]);
  expect(r.calls).toEqual([]);
});

test("a host whose cast still gives no version gets the newest release, never an older laptop's own", () => {
  const older = run("1.1.425", [CAST_UNREADABLE, CAST_UNREADABLE, "1.1.428"], { latest: "1.1.428" });
  expect(older.call()).toBe("host cast updated to 1.1.428 and its daemon restarted onto it");
  expect(older.calls).toEqual([{ platform: "linux", restart: true, release: "1.1.428" }]);
  expect(older.lines[0]).toBe("host cast gives no version; installing 1.1.428…");
  // A laptop ahead of the newest release (a source build) installs its own, as for a host behind it.
  const ahead = run("1.1.430", [CAST_UNREADABLE, CAST_UNREADABLE, "1.1.430"], { latest: "1.1.428" });
  ahead.call();
  expect(ahead.calls.map((c) => c.release)).toEqual(["1.1.430"]);
  const unread = run("1.1.425", [CAST_UNREADABLE], { latest: null });
  expect(unread.call).toThrow(HostCastBehind);
  expect(unread.call).toThrow("the host runs cast that gives no version, behind this laptop's 1.1.425, and the newest release could not be read");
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
