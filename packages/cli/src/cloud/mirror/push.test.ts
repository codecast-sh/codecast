import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sshBase, type RemoteHost } from "../../remote/session-move";
import { mirrorForPrepare } from "../prepare";
import type { MirrorStamp } from "./apply";
import { MIRROR_RECEIVER_CAPABILITIES, SAFE_RECEIVER_VERSION, unsafeReceiver } from "./receiver";
import { MIRROR_MAGIC, buildMirrorBundle, parseMirrorBundle, type BuiltBundle } from "./bundle";
import {
  BUILD_CACHE_CAP, buildCacheSize, MIRROR_APPLY_COMMAND, MIRROR_REFUSAL_RETRY_MS, MIRROR_RETRY_MS, MirrorSourceCache, NOT_LOGGED_IN_REASON, OLDER_HOST_REASON, buildHomeMirror, failureRetryDelayMs, hostKey, mirrorHomeToHost, pushMirrorToHostAsync, readRemoteMirrorStamp, resetBuildCache, runMirrorTick,
  type BuildHomeMirrorOptions, type MirrorDeps, type MirrorPushOutcome,
} from "./push";
import { readLocalStamps, writeLocalStamps, type LocalMirrorStamps } from "./laptopStamps";

let dir: string;
let savedEnv: NodeJS.ProcessEnv;
const host: RemoteHost = { address: "cloud-test.invalid", user: "ubuntu", keyPath: "/test key", remoteBaseDir: "/home/ubuntu/work", homeDir: "/home/ubuntu" };

function installFakeSsh(): void {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "ssh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const command = args.at(-1);
const wire = fs.readFileSync(0);
const input = wire.length ? require("node:zlib").gunzipSync(wire) : wire;
fs.writeFileSync(process.env.PUSH_TEST_ARGV, JSON.stringify(args));
fs.writeFileSync(process.env.PUSH_TEST_ARGV + ".pid", String(process.pid));
fs.writeFileSync(process.env.PUSH_TEST_STDIN, input);
if (process.env.PUSH_TEST_MODE === "decode") { const r=require("node:child_process").spawnSync("/bin/sh",["-c",command],{input:wire}); fs.writeSync(1,r.stdout); fs.writeSync(2,r.stderr); process.exit(r.status ?? 1); }
else if (process.env.PUSH_TEST_MODE === "hang") { setTimeout(() => {}, 600000); }
else if (process.env.PUSH_TEST_MODE === "inherited-pipes") { const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: ["ignore", 1, 2] }); fs.writeFileSync(process.env.PUSH_TEST_ARGV + ".child", String(child.pid)); setTimeout(() => {}, 600000); }
else if (process.env.PUSH_TEST_MODE === "refuse") { fs.writeSync(1, '{"hash":"h","applied":[],"unchanged":0,"host_edited":[],"pruned":[],"errors":[],"refused":"other_device"}\\n'); process.exit(3); }
else if (process.env.PUSH_TEST_MODE === "kept") { fs.writeSync(1, JSON.stringify({ hash: "h", applied: [], unchanged: 3, host_edited: [".claude/projects/p/memory/MEMORY.md"], pruned: [], errors: [] }) + "\\n"); process.exit(1); }
else if (process.env.PUSH_TEST_MODE === "verify") { fs.writeSync(1, process.env.PUSH_TEST_REPLY || ""); fs.writeSync(2, process.env.PUSH_TEST_STDERR || ""); process.exit(Number(process.env.PUSH_TEST_CODE || 0)); }
else if (process.env.PUSH_TEST_MODE === "old") { fs.writeSync(2, "error: unknown command 'mirror-apply'\\n"); process.exit(1); }
else if (process.env.PUSH_TEST_MODE === "nocast") { fs.writeSync(2, "bash: line 1: cast: command not found\\n"); process.exit(127); }
else if (process.env.PUSH_TEST_MODE === "fail") { fs.writeSync(1, "SECRET_STDOUT"); fs.writeSync(2, "boom: SECRET_STDERR_LINE\\n"); process.exit(7); }
else { fs.writeSync(1, "install noise\\n" + JSON.stringify({ hash: process.env.PUSH_TEST_HASH || "h", applied: ["a"], unchanged: 1, host_edited: [], pruned: [], errors: [] }) + "\\n"); process.exit(0); }
`, { mode: 0o700 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.PUSH_TEST_ARGV = path.join(dir, "argv.json");
  process.env.PUSH_TEST_STDIN = path.join(dir, "stdin.bin");
}

beforeEach(() => {
  savedEnv = { ...process.env };
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mirror-push-")));
  installFakeSsh();
  resetBuildCache();
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  fs.rmSync(dir, { recursive: true, force: true });
});

const bundle = Buffer.concat([Buffer.from(MIRROR_MAGIC), Buffer.from("payload-bytes-that-must-not-leak")]);

test("an unused dangling local command does not block the mirror, but a required command does", async () => {
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
  fs.symlinkSync("/missing-fig-command", path.join(home, ".local/bin/fig"));
  const opts = { home, hostHome: "/home/ubuntu", config: null, deviceId: "test-device", gitEnv: {} };
  const mirror = await buildHomeMirror(opts);
  expect(mirror.summary.warnings).toContain("omitted unavailable local command .local/bin/fig");
  expect(mirror.summary.files.some((file) => file.path === ".local/bin/fig")).toBe(false);
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude/settings.json"), JSON.stringify({ statusLine: { type: "command", command: "~/.local/bin/fig" } }));
  await expect(buildHomeMirror(opts)).rejects.toThrow(/missing active context reference/);
});

describe("pushMirrorToHostAsync", () => {
  test("runs ssh with sshBase args and the exact remote command, streams the bundle, parses the last JSON line", async () => {
    const r = await pushMirrorToHostAsync(host, bundle);
    expect(r.pushed).toBe(true);
    expect(r.result?.applied).toEqual(["a"]);
    const argv = JSON.parse(fs.readFileSync(process.env.PUSH_TEST_ARGV!, "utf-8"));
    expect(argv).toEqual([...sshBase(host), "ubuntu@cloud-test.invalid", `gzip -dc | ( ${MIRROR_APPLY_COMMAND} )`]);
    expect(MIRROR_APPLY_COMMAND).toBe('export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; cast cloud mirror-apply --stdin');
    expect(fs.readFileSync(process.env.PUSH_TEST_STDIN!).equals(bundle)).toBe(true);
  });

  test("a host that kept its own edit answers exit 1 with a reply naming the file: a conflict, not a transport failure", async () => {
    process.env.PUSH_TEST_MODE = "kept";
    expect(await pushMirrorToHostAsync(host, bundle)).toMatchObject({ pushed: false, hash: "h", reason: ".claude/projects/p/memory/MEMORY.md: remote edit conflict" });
  });

  test("exit 3 → the refused reason; unknown command → the older-host reason", async () => {
    process.env.PUSH_TEST_MODE = "refuse";
    expect(await pushMirrorToHostAsync(host, bundle)).toMatchObject({ pushed: false, reason: "other_device" });
    process.env.PUSH_TEST_MODE = "old";
    expect(await pushMirrorToHostAsync(host, bundle)).toMatchObject({ pushed: false, reason: OLDER_HOST_REASON });
    // No cast on the host's PATH at all (exit 127): the same cure, provisioning.
    process.env.PUSH_TEST_MODE = "nocast";
    expect(await pushMirrorToHostAsync(host, bundle)).toMatchObject({ pushed: false, reason: OLDER_HOST_REASON });
  });

  test("a transport failure throws without the bundle or the host's stdout; a hang is killed after the timeout", async () => {
    process.env.PUSH_TEST_MODE = "fail";
    let message = "";
    try { await pushMirrorToHostAsync(host, bundle); } catch (err) { message = (err as Error).message; }
    expect(message).toMatch(/mirror push failed \(exit 7\)/);
    expect(message).not.toContain("SECRET_STDOUT");
    expect(message).not.toContain("payload-bytes");
    process.env.PUSH_TEST_MODE = "hang";
    await expect(pushMirrorToHostAsync(host, bundle, { timeoutMs: 300 })).rejects.toThrow("mirror push timed out");
  });
});

describe("local stamps", () => {
  test("round-trip through a 0600 file", () => {
    const file = path.join(dir, "browser", "mirror-pushes.json");
    expect(readLocalStamps(file)).toEqual({});
    writeLocalStamps({ "ubuntu@h": { hash: "abc", at: "t" } }, file);
    expect(readLocalStamps(file)).toEqual({ "ubuntu@h": { hash: "abc", at: "t" } });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

/** What a current host that was never mirrored answers. */
const NEVER_MIRRORED: MirrorStamp = { version: 1, complete: false, hash: "", source_device_id: "", source_user_id: "", applied_at: "", files: {}, managed_roots: [], capabilities: [...MIRROR_RECEIVER_CAPABILITIES] };

function fakeBuild(hash: string): BuiltBundle {
  const built = buildMirrorBundle([{ path: ".claude/CLAUDE.md", kind: "claude-md", mode: "0600", bytes: Buffer.from(hash) }], {
    source: { device_id: "d", user_id: "u", home: "/Users/a", platform: "darwin", cast_version: "1" }, target_home: "/home/ubuntu", managed_roots: [".claude"],
  });
  return { ...built, hash };
}

describe("mirrorHomeToHost", () => {
  function deps(stamps: LocalMirrorStamps, pushes: string[], outcome: MirrorPushOutcome = { pushed: true, hash: "H1", result: { hash: "H1", applied: ["x", "y"], unchanged: 0, host_edited: [], pruned: [], errors: [] } }, stampReads: string[] = [], remoteHash: string | null = null): Partial<MirrorDeps> {
    return {
      build: async () => fakeBuild("H1"),
      readLocalStamps: () => stamps,
      writeLocalStamps: (s) => { Object.assign(stamps, s); },
      push: async (h) => { pushes.push(hostKey(h)); return outcome; },
      readStamp: async (h) => { stampReads.push(hostKey(h)); return remoteHash ? { version: 1, complete: true, hash: remoteHash, source_device_id: "d", source_user_id: "u", applied_at: "", files: {}, managed_roots: [], capabilities: [...MIRROR_RECEIVER_CAPABILITIES] } : NEVER_MIRRORED; },
      readConfig: () => ({ user_id: "u" }),
      now: () => new Date("2026-09-06T00:00:00Z"),
    };
  }

  test("a worktree target removed on the host is retired and the push goes again at once, so the placement does not fail on it", async () => {
    const pushes: string[] = [];
    const retired: string[][] = [];
    let registered = [{ host: "ubuntu@cloud-test.invalid", sourceRoot: "/Users/a/src/app", targetRoot: "/home/ubuntu/work/app/.codecast/worktrees/gone", hostId: "i-1" }];
    const missing = { hash: "", applied: [], unchanged: 0, host_edited: [], pruned: [], errors: [{ path: "work/app/.codecast/worktrees/gone", error: "registered project target is missing or unsafe; retire or repair its registration" }], retired_projects: ["work/app/.codecast/worktrees/gone"] };
    const ok = { hash: "H1", applied: ["x"], unchanged: 0, host_edited: [], pruned: [], errors: [] };
    const r = await mirrorHomeToHost(host, { deps: {
      ...deps({}, pushes),
      readProjects: () => registered,
      retireProjects: async (_h, roots) => { retired.push(roots); registered = []; },
      push: async (h) => { pushes.push(hostKey(h)); return pushes.length === 1 ? { pushed: false, hash: "H1", result: missing } : { pushed: true, hash: "H1", result: ok }; },
    } });
    expect(retired).toEqual([["/home/ubuntu/work/app/.codecast/worktrees/gone"]]);
    expect(pushes).toHaveLength(2);
    expect(r).toMatchObject({ pushed: true, changed: 1 });
    expect("retiredTargets" in r).toBe(false);
  });

  test("skips ssh when the local stamp holds the hash; pushes otherwise; force overrides; failures are recorded", async () => {
    const stamps: LocalMirrorStamps = { "ubuntu@cloud-test.invalid": { hash: "H1", at: "earlier" } };
    const pushes: string[] = [];
    const r = await mirrorHomeToHost(host, { onlyIfChanged: true, deps: deps(stamps, pushes) });
    expect(r).toMatchObject({ pushed: false, skipped: "in step", hash: "H1", changed: 0 });
    expect(pushes).toEqual([]);

    const forced = await mirrorHomeToHost(host, { force: true, deps: deps(stamps, pushes) });
    expect(forced).toMatchObject({ pushed: true, changed: 2 });
    expect(pushes).toEqual(["ubuntu@cloud-test.invalid"]);
    expect(stamps["ubuntu@cloud-test.invalid"]).toEqual({ hash: "H1", at: "2026-09-06T00:00:00.000Z" });

    const stale: LocalMirrorStamps = { "ubuntu@cloud-test.invalid": { hash: "OLD", at: "earlier" } };
    await mirrorHomeToHost(host, { deps: deps(stale, pushes) });
    expect(pushes).toHaveLength(2);

    const refusing: LocalMirrorStamps = {};
    const r2 = await mirrorHomeToHost(host, { deps: deps(refusing, pushes, { pushed: false, reason: "unprovisioned" }) });
    expect(r2).toMatchObject({ pushed: false, reason: "unprovisioned" });
    expect(refusing["ubuntu@cloud-test.invalid"]!.last_failure).toMatchObject({ reason: "unprovisioned", hash: "H1" });

    const throwing: LocalMirrorStamps = {};
    await expect(mirrorHomeToHost(host, { deps: { ...deps(throwing, pushes), push: async () => { throw new Error("ssh exploded"); } } })).rejects.toThrow("ssh exploded");
    expect(throwing["ubuntu@cloud-test.invalid"]!.last_failure?.reason).toBe("ssh exploded");
  });

  test("ownership refusal remains retryable on prepare and force", async () => {
    const pushes: string[] = [];
    const stamps: LocalMirrorStamps = {};
    const refusing = deps(stamps, pushes, { pushed: false, reason: "other_device" });
    await mirrorHomeToHost(host, { deps: refusing });
    expect(pushes).toHaveLength(1);
    const again = await mirrorHomeToHost(host, { onlyIfChanged: true, deps: refusing });
    expect(again).toMatchObject({ pushed: false, reason: "other_device", skipped: "refused earlier" });
    expect(pushes).toHaveLength(1);
    await mirrorHomeToHost(host, { force: true, deps: refusing });
    expect(pushes).toHaveLength(2);
    const changed = { ...refusing, build: async () => fakeBuild("H2") };
    await mirrorHomeToHost(host, { deps: changed });
    expect(pushes).toHaveLength(3);
    // A transport failure is not a refusal: the next prepare retries it.
    const flaky: LocalMirrorStamps = { "ubuntu@cloud-test.invalid": { hash: "", at: "t", last_failure: { reason: "ssh exploded", at: "t", hash: "H1" } } };
    await mirrorHomeToHost(host, { deps: deps(flaky, pushes) });
    expect(pushes).toHaveLength(4);
  });

  test("a host edit conflict is not retried by the fast tick until the laptop copy changes; the verify tick retries it", async () => {
    const pushes: string[] = [];
    const stamps: LocalMirrorStamps = {};
    let now = new Date("2026-09-06T00:00:00Z");
    const edited = { ...deps(stamps, pushes, { pushed: true, hash: "H1", result: { hash: "H1", applied: ["a"], unchanged: 0, host_edited: [".claude/projects/p/memory/MEMORY.md"], pruned: [], errors: [] } }), now: () => now };
    const first = await mirrorHomeToHost(host, { deps: edited });
    expect(first).toMatchObject({ pushed: false, reason: ".claude/projects/p/memory/MEMORY.md: remote edit conflict" });
    expect(stamps["ubuntu@cloud-test.invalid"]!.last_failure).toMatchObject({ hash: "H1" });
    now = new Date(now.getTime() + 6 * 60 * 60_000);
    expect(await mirrorHomeToHost(host, { onlyIfChanged: true, deps: edited })).toMatchObject({ pushed: false, skipped: "refused earlier" });
    expect(pushes).toHaveLength(1);
    await mirrorHomeToHost(host, { deps: edited });
    expect(pushes).toHaveLength(2);
    await mirrorHomeToHost(host, { onlyIfChanged: true, deps: { ...edited, build: async () => fakeBuild("H2") } });
    expect(pushes).toHaveLength(3);
  });

  test("a failure reason that cannot clear on its own is not retried by the fast tick", () => {
    expect(failureRetryDelayMs("ssh exploded")).toBe(MIRROR_RETRY_MS);
    expect(failureRetryDelayMs("other_device")).toBe(MIRROR_REFUSAL_RETRY_MS);
    expect(failureRetryDelayMs("x: remote edit conflict")).toBe(Number.POSITIVE_INFINITY);
  });

  test("no local memory of the host (a new address after a wake): the host's own stamp is read first, and an in-step host costs no upload", async () => {
    const pushes: string[] = [];
    const reads: string[] = [];
    const stamps: LocalMirrorStamps = {};
    const r = await mirrorHomeToHost(host, { deps: deps(stamps, pushes, undefined, reads, "H1") });
    expect(r).toMatchObject({ pushed: false, skipped: "in step", hash: "H1" });
    expect(reads).toEqual(["ubuntu@cloud-test.invalid"]);
    expect(pushes).toEqual([]);
    expect(stamps["ubuntu@cloud-test.invalid"]).toMatchObject({ hash: "H1" });
    // A host with a different (or no) stamp gets the push.
    const fresh: LocalMirrorStamps = {};
    const r2 = await mirrorHomeToHost(host, { deps: deps(fresh, pushes, undefined, reads, "OLD") });
    expect(r2.pushed).toBe(true);
    expect(pushes).toHaveLength(1);
    // With a local entry the remote stamp is not consulted.
    await mirrorHomeToHost(host, { deps: deps({ "ubuntu@cloud-test.invalid": { hash: "OLD", at: "t" } }, pushes, undefined, reads, "H1") });
    expect(reads).toHaveLength(3);
    expect(pushes).toHaveLength(1);
  });

  test("a laptop that is not logged in ships nothing and says so, before any ssh", async () => {
    const pushes: string[] = [];
    const reads: string[] = [];
    const stamps: LocalMirrorStamps = {};
    const r = await mirrorHomeToHost(host, { deps: { ...deps(stamps, pushes, undefined, reads), readConfig: () => ({}) } });
    expect(r).toMatchObject({ pushed: false, reason: NOT_LOGGED_IN_REASON, changed: 0 });
    expect(pushes).toEqual([]);
    expect(reads).toEqual([]);
    expect(stamps).toEqual({});
  });
});

describe("runMirrorTick", () => {
  const hostA: RemoteHost = { ...host, address: "a.invalid" };
  const hostB: RemoteHost = { ...host, address: "b.invalid" };

  function tickDeps(opts: { hash?: string; stamps?: LocalMirrorStamps; remote?: Record<string, string | null>; outcome?: (h: RemoteHost) => MirrorPushOutcome; hosts?: RemoteHost[] } = {}) {
    const stamps: LocalMirrorStamps = opts.stamps ?? {};
    const pushes: string[] = [];
    const stampReads: string[] = [];
    const logs: string[] = [];
    const deps: Partial<MirrorDeps> = {
      listHosts: async () => opts.hosts ?? [hostA, hostB],
      readStamp: async (h) => { stampReads.push(hostKey(h)); const r = opts.remote?.[hostKey(h)]; return r ? { version: 1, complete: true, hash: r, source_device_id: "d", source_user_id: "u", applied_at: "", files: {}, managed_roots: [], capabilities: [...MIRROR_RECEIVER_CAPABILITIES] } : NEVER_MIRRORED; },
      push: async (h) => { pushes.push(hostKey(h)); return opts.outcome ? opts.outcome(h) : { pushed: true, hash: opts.hash ?? "H1", result: { hash: opts.hash ?? "H1", applied: ["a"], unchanged: 0, host_edited: [], pruned: [], errors: [] } }; },
      build: async () => fakeBuild(opts.hash ?? "H1"),
      readLocalStamps: () => stamps,
      writeLocalStamps: (s) => { Object.assign(stamps, s); },
      readConfig: () => ({ user_id: "u" }),
      log: (m) => logs.push(m),
      now: () => new Date("2026-09-06T00:00:00Z"),
      loggedFailures: new Set(),
    };
    return { deps, stamps, pushes, stampReads, logs };
  }

  test("onlyIfChanged: no ssh when every host's stamp equals the local hash; pushes only to the ones that differ", async () => {
    const t = tickDeps({ stamps: { "ubuntu@a.invalid": { hash: "H1", at: "t" }, "ubuntu@b.invalid": { hash: "H1", at: "t" } } });
    const r = await runMirrorTick({ reason: "mirror_changed", onlyIfChanged: true }, t.deps);
    expect(r).toEqual({ pushed: [], skipped: ["ubuntu@a.invalid", "ubuntu@b.invalid"], failed: [] });
    expect(t.pushes).toEqual([]);
    expect(t.stampReads).toEqual([]);

    const t2 = tickDeps({ stamps: { "ubuntu@a.invalid": { hash: "H1", at: "t" }, "ubuntu@b.invalid": { hash: "OLD", at: "t" } } });
    const r2 = await runMirrorTick({ reason: "mirror_changed", onlyIfChanged: true }, t2.deps);
    expect(r2.pushed).toEqual(["ubuntu@b.invalid"]);
    expect(t2.pushes).toEqual(["ubuntu@b.invalid"]);
    expect(t2.stamps["ubuntu@b.invalid"]!.hash).toBe("H1");
    expect(t2.logs).toEqual(["mirrored 1 changed config file(s) to ubuntu@b.invalid (mirror_changed, H1)"]);
  });

  test("verifyRemote: reads the remote stamp and pushes on mismatch (a re-provisioned host has none)", async () => {
    const t = tickDeps({ stamps: { "ubuntu@a.invalid": { hash: "H1", at: "t" }, "ubuntu@b.invalid": { hash: "H1", at: "t" } }, remote: { "ubuntu@a.invalid": "H1", "ubuntu@b.invalid": null } });
    const r = await runMirrorTick({ reason: "periodic", verifyRemote: true }, t.deps);
    expect(t.stampReads.sort()).toEqual(["ubuntu@a.invalid", "ubuntu@b.invalid"]);
    expect(r.pushed).toEqual(["ubuntu@b.invalid"]);
    expect(r.skipped).toEqual(["ubuntu@a.invalid"]);
  });

  test("a failed host is skipped on the fast tick until the local hash changes, retried on the periodic tick; failures log once per reason", async () => {
    const t = tickDeps({ outcome: () => ({ pushed: false, reason: "unprovisioned" }), hosts: [hostA] });
    await runMirrorTick({ reason: "daemon start" }, t.deps);
    expect(t.stamps["ubuntu@a.invalid"]!.last_failure).toMatchObject({ reason: "unprovisioned", hash: "H1" });
    expect(t.logs).toEqual(["mirror to ubuntu@a.invalid skipped (daemon start): unprovisioned — cast hosts provision <id>"]);
    const fast = await runMirrorTick({ reason: "mirror_changed", onlyIfChanged: true }, t.deps);
    expect(fast.skipped).toEqual(["ubuntu@a.invalid"]);
    expect(t.pushes).toHaveLength(1);
    // A refusal is final for this bundle: the periodic tick does not re-upload it either.
    const periodic = await runMirrorTick({ reason: "periodic", verifyRemote: true }, t.deps);
    expect(periodic.failed).toEqual(["ubuntu@a.invalid"]);
    expect(t.pushes).toHaveLength(2);
    // The one stamp read is the first contact's (an unknown host is asked before an upload), none since.
    expect(t.stampReads).toEqual(["ubuntu@a.invalid", "ubuntu@a.invalid"]);
    expect(t.logs).toHaveLength(1);
    // A new local hash retries on the fast tick.
    t.deps.build = async () => fakeBuild("H2");
    const changed = await runMirrorTick({ reason: "mirror_changed", onlyIfChanged: true }, t.deps);
    expect(changed.failed).toEqual(["ubuntu@a.invalid"]);
    expect(t.pushes).toHaveLength(3);

    // A transport failure (not a refusal) IS retried on the periodic tick.
    const flaky = tickDeps({ outcome: () => ({ pushed: true, hash: "H1", result: { hash: "H1", applied: [], unchanged: 1, host_edited: [], pruned: [], errors: [] } }), hosts: [hostA], stamps: { "ubuntu@a.invalid": { hash: "", at: "t", last_failure: { reason: "connection reset", at: "t", hash: "H1" } } } });
    const retried = await runMirrorTick({ reason: "periodic", verifyRemote: true }, flaky.deps);
    expect(retried.pushed).toEqual(["ubuntu@a.invalid"]);
  });

  test("a host the local stamps do not know (new address after a wake) has its stamp read before any upload, even on the fast tick", async () => {
    const t = tickDeps({ hosts: [hostA], remote: { "ubuntu@a.invalid": "H1" } });
    const r = await runMirrorTick({ reason: "mirror_changed", onlyIfChanged: true }, t.deps);
    expect(r.skipped).toEqual(["ubuntu@a.invalid"]);
    expect(t.stampReads).toEqual(["ubuntu@a.invalid"]);
    expect(t.pushes).toEqual([]);
    expect(t.stamps["ubuntu@a.invalid"]).toMatchObject({ hash: "H1" });
    const t2 = tickDeps({ hosts: [hostA], remote: { "ubuntu@a.invalid": null } });
    const r2 = await runMirrorTick({ reason: "daemon start" }, t2.deps);
    expect(r2.pushed).toEqual(["ubuntu@a.invalid"]);
  });

  test("a logged-out laptop pushes to nobody and logs the reason once per host", async () => {
    const t = tickDeps({ hosts: [hostA, hostB] });
    t.deps.readConfig = () => ({});
    const r = await runMirrorTick({ reason: "daemon start" }, t.deps);
    expect(r.skipped).toEqual(["ubuntu@a.invalid", "ubuntu@b.invalid"]);
    expect(t.pushes).toEqual([]);
    await runMirrorTick({ reason: "periodic", verifyRemote: true }, t.deps);
    expect(t.logs).toEqual([
      `mirror to ubuntu@a.invalid skipped (daemon start): ${NOT_LOGGED_IN_REASON}`,
      `mirror to ubuntu@b.invalid skipped (daemon start): ${NOT_LOGGED_IN_REASON}`,
    ]);
  });

  test("a throwing push is a recorded failure, not an exception; unreachable hosts are never listed", async () => {
    const t = tickDeps({ hosts: [hostA] });
    t.deps.push = async () => { throw new Error("connection reset"); };
    const r = await runMirrorTick({ reason: "daemon start" }, t.deps);
    expect(r.failed).toEqual(["ubuntu@a.invalid"]);
    expect(t.stamps["ubuntu@a.invalid"]!.last_failure?.reason).toBe("connection reset");
    expect(t.logs[0]).toContain("connection reset");
    const none = tickDeps({ hosts: [] });
    expect(await runMirrorTick({ reason: "daemon start" }, none.deps)).toEqual({ pushed: [], skipped: [], failed: [] });
  });
});

describe("the change ledger between ticks", () => {
  const hostA: RemoteHost = { ...host, address: "a.invalid" };
  const hostB: RemoteHost = { ...host, address: "b.invalid", user: "codecast", homeDir: "/Users/codecast", remoteBaseDir: "/Users/codecast/work" };
  const gitEnv = { GIT_CONFIG_GLOBAL: "/nonexistent/gitconfig", GIT_CONFIG_NOSYSTEM: "1" };
  const later = (file: string) => { const t = new Date(Date.now() + 5_000); fs.utimesSync(file, t, t); };

  function realDeps(home: string) {
    const stamps: LocalMirrorStamps = {};
    const pushes: string[] = [];
    const builds: BuildHomeMirrorOptions[] = [];
    let lastHash = "";
    const deps: Partial<MirrorDeps> = {
      listHosts: async () => [hostA, hostB],
      build: async (o) => { builds.push(o); const b = await buildHomeMirror({ ...o, home, deviceId: "d", gitEnv }); lastHash = b.hash; return b; },
      push: async (h) => { pushes.push(hostKey(h)); return { pushed: true, hash: lastHash, result: { hash: lastHash, applied: ["a"], unchanged: 0, host_edited: [], pruned: [], errors: [] } }; },
      readStamp: async () => ({ ...NEVER_MIRRORED, capabilities: [], cast_version: SAFE_RECEIVER_VERSION }),
      readLocalStamps: () => stamps,
      writeLocalStamps: (s) => { Object.assign(stamps, s); },
      readConfig: () => ({ user_id: "u" }),
      log: () => {},
      now: () => new Date(),
      loggedFailures: new Set(),
    };
    return { deps, stamps, pushes, builds };
  }

  test("a memory the pull just wrote is in the bundle that push carries, though the tick had already read the home", async () => {
    const home = path.join(dir, "home");
    const claude = path.join(home, ".claude/CLAUDE.md");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(claude, "rules v1\n");
    const t = realDeps(home);
    t.deps.listHosts = async () => [hostA];
    let pulls = 0;
    t.deps.pullMemory = async () => {
      if (pulls++) return { written: 0, reconciled: [] } as any;
      fs.writeFileSync(claude, "rules the host wrote\n");
      return { written: 1, reconciled: [] } as any;
    };
    expect(await runMirrorTick({ reason: "periodic", verifyRemote: true }, t.deps)).toMatchObject({ pushed: ["ubuntu@a.invalid"], failed: [] });
    expect(t.builds).toHaveLength(2);
    const fresh = await buildHomeMirror({ ...t.builds[1]!, sources: undefined, home, deviceId: "d", gitEnv });
    expect(t.stamps["ubuntu@a.invalid"]!.hash).toBe(fresh.hash);
  });

  test("remembered builds are capped: a host whose project set keeps changing does not grow the cache", async () => {
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude/CLAUDE.md"), "rules\n");
    const t = realDeps(home);
    resetBuildCache();
    for (let i = 0; i < BUILD_CACHE_CAP + 5; i++) {
      await mirrorHomeToHost(hostA, { deps: t.deps, config: { user_id: "u", cloud_mirror_exclude: `never-${i}` } as any });
    }
    expect(buildCacheSize()).toBe(BUILD_CACHE_CAP);
  });

  test("an unchanged home answers a tick from the last hash without a build; an edit or a new file builds and ships again", async () => {
    const home = path.join(dir, "home");
    const claude = path.join(home, ".claude/CLAUDE.md");
    fs.mkdirSync(path.join(home, ".claude/skills/one"), { recursive: true });
    fs.writeFileSync(claude, "rules v1\n");
    fs.writeFileSync(path.join(home, ".claude/skills/one/SKILL.md"), "skill\n");
    const t = realDeps(home);
    const tick = () => runMirrorTick({ reason: "mirror_changed", onlyIfChanged: true }, t.deps);

    expect(await tick()).toMatchObject({ pushed: ["ubuntu@a.invalid", "codecast@b.invalid"], failed: [] });
    expect(t.builds).toHaveLength(2);
    expect(t.pushes).toHaveLength(2);
    // Both hosts of one tick share one collection.
    expect(t.builds[0]!.sources).toBeInstanceOf(MirrorSourceCache);
    expect(t.builds[1]!.sources).toBe(t.builds[0]!.sources);
    expect(t.builds[0]!.sources!.inventories.size).toBe(1);

    // Nothing changed: the hash is answered from the ledger, so no build, no push, and the hosts are in step.
    expect(await tick()).toEqual({ pushed: [], skipped: ["ubuntu@a.invalid", "codecast@b.invalid"], failed: [] });
    expect(t.builds).toHaveLength(2);
    expect(t.pushes).toHaveLength(2);

    fs.writeFileSync(claude, "rules v2\n");
    later(claude);
    expect(await tick()).toMatchObject({ pushed: ["ubuntu@a.invalid", "codecast@b.invalid"] });
    expect(t.builds).toHaveLength(4);
    expect(t.pushes).toHaveLength(4);

    fs.mkdirSync(path.join(home, ".claude/skills/two"));
    fs.writeFileSync(path.join(home, ".claude/skills/two/SKILL.md"), "another\n");
    later(path.join(home, ".claude/skills"));
    expect(await tick()).toMatchObject({ pushed: ["ubuntu@a.invalid", "codecast@b.invalid"] });
    expect(t.builds).toHaveLength(6);

    // A verify tick always builds, so an edit the ledger missed still ships within the period.
    expect(await runMirrorTick({ reason: "periodic", verifyRemote: true }, t.deps)).toMatchObject({ failed: [] });
    expect(t.builds).toHaveLength(8);
  });

  test("force rebuilds past the ledger, and a build that throws forgets the cached hash", async () => {
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude/CLAUDE.md"), "rules\n");
    const t = realDeps(home);
    await mirrorHomeToHost(hostA, { onlyIfChanged: true, deps: t.deps });
    expect(t.builds).toHaveLength(1);
    await mirrorHomeToHost(hostA, { force: true, deps: t.deps });
    expect(t.builds).toHaveLength(2);
    expect(t.pushes).toHaveLength(2);

    fs.writeFileSync(path.join(home, ".claude/settings.json"), "{ not json");
    later(path.join(home, ".claude"));
    await expect(mirrorHomeToHost(hostA, { onlyIfChanged: true, deps: t.deps })).rejects.toThrow();
    expect(t.stamps["ubuntu@a.invalid"]!.last_failure).toBeDefined();
    fs.writeFileSync(path.join(home, ".claude/settings.json"), "{}");
    later(path.join(home, ".claude/settings.json"));
    await mirrorHomeToHost(hostA, { onlyIfChanged: true, deps: t.deps });
    expect(t.builds).toHaveLength(4);
    expect(t.pushes).toHaveLength(3);
  });
});

describe("mirrorForPrepare", () => {
  test("disabled mirror attempts nothing; a throwing push or a failed write blocks prepare and logs; host edits do not", async () => {
    const calls: string[] = [];
    const lines: string[] = [];
    const mirror = (async () => { calls.push("push"); throw new Error("ssh down"); }) as any;
    for (const config of [{ cloud_mirror_enabled: false }, { cloud_mirror_enabled: "false" as any }]) {
      const line = await mirrorForPrepare(host, "i-1", (m) => lines.push(m), { config, mirror });
      expect(line).toBe("config mirror disabled");
    }
    expect(calls).toEqual([]);
    await expect(mirrorForPrepare(host, "i-1", (m) => lines.push(m), { config: { user_id: "u" }, mirror })).rejects.toThrow("config mirror failed: ssh down");
    expect(lines).toEqual(["config mirror failed: ssh down"]);
    // A file the host edited is newer there: the host keeps it and the session starts; a file that failed to write stops it.
    const hostEdited = (async () => ({ pushed: false, hash: "abcdef0123", changed: 0, reason: "h: remote edit conflict", result: { hash: "", applied: ["a"], unchanged: 0, host_edited: ["h"], pruned: [], errors: [] } })) as any;
    expect(await mirrorForPrepare(host, "i-1", () => {}, { config: { user_id: "u" }, mirror: hostEdited })).toContain("1 host-edited kept (h)");
    const failed = (async () => ({ pushed: false, hash: "abcdef0123", changed: 0, reason: "e: EACCES", result: { hash: "", applied: [], unchanged: 0, host_edited: ["h"], pruned: [], errors: [{ path: "e", error: "EACCES" }] } })) as any;
    await expect(mirrorForPrepare(host, "i-1", () => {}, { config: { user_id: "u" }, mirror: failed })).rejects.toThrow("e: EACCES");
    const unprov = (async () => ({ pushed: false, reason: "unprovisioned", changed: 0 })) as any;
    await expect(mirrorForPrepare(host, "i-1", () => {}, { config: { user_id: "u" }, mirror: unprov })).rejects.toThrow("cast hosts provision i-1");
    // Another machine of the person's set this host's settings, or a pause holds them: they stay, and the session starts.
    const other = (async () => ({ pushed: false, reason: "other_device", changed: 0 })) as any;
    expect(await mirrorForPrepare(host, "i-1", () => {}, { config: { user_id: "u" }, mirror: other })).toContain("agent settings kept as they are on i-1");
    const stranger = (async () => ({ pushed: false, reason: "other_user", changed: 0 })) as any;
    await expect(mirrorForPrepare(host, "i-1", () => {}, { config: { user_id: "u" }, mirror: stranger })).rejects.toThrow("other_user");
    const inStep = (async () => ({ pushed: false, skipped: "in step", changed: 0, hash: "abcdef0123" })) as any;
    expect(await mirrorForPrepare(host, "i-1", () => {}, { config: { user_id: "u" }, mirror: inStep })).toBe("config mirror in step (abcdef01)");
  });
});

describe("the wire bundle the tick builds parses", () => {
  test("fakeBuild output is a valid bundle", async () => {
    const parsed = await parseMirrorBundle(fakeBuild("x").bytes);
    expect(parsed.files).toHaveLength(1);
  });
});

test("canceling a mirror push settles only after the SSH process exits", async () => {
  process.env.PUSH_TEST_MODE = "hang";
  const controller = new AbortController();
  const pending = pushMirrorToHostAsync(host, bundle, { signal: controller.signal });
  const outcome = pending.catch((error) => error);
  const pidFile = process.env.PUSH_TEST_ARGV! + ".pid";
  try {
    for (let n = 0; n < 200 && !fs.existsSync(pidFile); n++) await new Promise((r) => setTimeout(r, 10));
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    controller.abort();
    expect((await outcome).message).toBe("mirror operation aborted");
    let code: string | undefined;
    try { process.kill(pid, 0); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
    expect(code).toBe("ESRCH");
  } finally {
    controller.abort();
    await outcome;
  }
});

test("canceling a mirror push settles when a descendant still holds SSH output pipes", async () => {
  process.env.PUSH_TEST_MODE = "inherited-pipes";
  const controller = new AbortController();
  const pending = pushMirrorToHostAsync(host, bundle, { signal: controller.signal }).catch((error) => error);
  const childFile = process.env.PUSH_TEST_ARGV! + ".child";
  try {
    for (let n = 0; n < 200 && !fs.existsSync(childFile); n++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fs.existsSync(childFile)).toBe(true);
    controller.abort();
    expect((await pending).message).toBe("mirror operation aborted");
    const pid = Number(fs.readFileSync(process.env.PUSH_TEST_ARGV! + ".pid", "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    controller.abort();
    if (fs.existsSync(childFile)) process.kill(Number(fs.readFileSync(childFile, "utf8")), "SIGKILL");
    await pending;
  }
});

test("partial results and false hashes never make a local stamp current; source failures clear prior success", async () => {
  let stamps: LocalMirrorStamps = { [hostKey(host)]: { hash: "H1", at: "earlier" } };
  const base: Partial<MirrorDeps> = {
    readConfig: () => ({ user_id: "u" }),
    readProjects: () => [],
    readLocalStamps: () => structuredClone(stamps),
    writeLocalStamps: (next) => { stamps = next; },
    build: async () => fakeBuild("H1"),
    readStamp: async () => NEVER_MIRRORED,
  };
  for (const result of [
    { hash: "H1", applied: [], unchanged: 0, host_edited: [], pruned: [], errors: [{ path: "x", error: "blocked" }] },
    { hash: "H1", applied: [], unchanged: 0, host_edited: ["x"], pruned: [], errors: [] },
    { hash: "wrong", applied: [], unchanged: 0, host_edited: [], pruned: [], errors: [] },
  ]) {
    const r = await mirrorHomeToHost(host, { deps: { ...base, push: async () => ({ pushed: true, hash: result.hash, result }) } });
    expect(r.pushed).toBe(false);
    expect(stamps[hostKey(host)]!.hash).toBe("");
    expect(stamps[hostKey(host)]!.last_failure).toBeDefined();
  }
  await expect(mirrorHomeToHost(host, { deps: { ...base, build: async () => { throw new Error("unreadable input"); } } })).rejects.toThrow("unreadable input");
  expect(stamps[hostKey(host)]!.last_failure?.reason).toBe("unreadable input");
});

// ct-117974: the receiver is what protects the host's files, so the laptop sends only to one that has the protection.
test("a push goes only to a host whose cast keeps tracked files and uncommitted work", async () => {
  const stamp = { version: 1 as const, hash: "old", source_device_id: "d", source_user_id: "u", applied_at: "", files: {}, managed_roots: [], capabilities: ["keeps-tracked"] };
  const cases: Array<[MirrorStamp | null, boolean]> = [
    [{ ...stamp, cast_version: "1.1.633" }, false],
    [{ ...stamp, cast_version: "1.1.673" }, false],
    [{ ...stamp, cast_version: "1.1.674" }, true],
    [{ ...stamp, cast_version: "1.2.0" }, true],
    [stamp, false],
    [null, false],
    // A cast run from source without release tags reports the frozen package version.
    [{ ...stamp, cast_version: "1.1.541", capabilities: [...MIRROR_RECEIVER_CAPABILITIES] }, true],
  ];
  for (const [answer, sends] of cases) for (const force of [false, true]) {
    resetBuildCache();
    let stamps: LocalMirrorStamps = {};
    const calls: string[] = [];
    const r = await mirrorHomeToHost(host, { force, deps: {
      readConfig: () => ({ user_id: "u" }), readProjects: () => [], build: async () => fakeBuild("H1"), readStamp: async () => answer,
      readLocalStamps: () => structuredClone(stamps), writeLocalStamps: (next) => { stamps = next; },
      pullMemory: async () => { calls.push("memory"); return { written: 0, reconciled: [] }; },
      push: async () => { calls.push("push"); return { pushed: true, hash: "H1", result: { hash: "H1", applied: [], unchanged: 0, host_edited: [], pruned: [], errors: [] } }; },
    } });
    expect([answer?.cast_version, r.pushed, calls]).toEqual([answer?.cast_version, sends, sends ? ["memory", "push"] : []]);
    if (!sends) expect(stamps[hostKey(host)]).toMatchObject({ hash: "", last_failure: { reason: r.reason!, hash: "H1" } });
  }
  expect(unsafeReceiver({ ...stamp, cast_version: "1.1.633" })).toBe("host cast older than 1.1.674 (1.1.633) can delete or overwrite work there, so nothing was sent — cast hosts provision");
});

test("an old host is named once in the log, and gets its push once it is updated", async () => {
  let now = new Date("2026-12-24T00:00:00Z");
  let version = "1.1.633";
  let stamps: LocalMirrorStamps = {};
  const logs: string[] = [];
  let pushes = 0;
  const deps: Partial<MirrorDeps> = {
    readConfig: () => ({ user_id: "u" }), listHosts: async () => [host], readProjects: () => [], loggedFailures: new Set(), log: (m) => { logs.push(m); }, now: () => now,
    readLocalStamps: () => structuredClone(stamps), writeLocalStamps: (next) => { stamps = next; }, build: async () => fakeBuild("H1"),
    readStamp: async () => ({ ...NEVER_MIRRORED, capabilities: ["keeps-tracked"], cast_version: version }),
    push: async () => { pushes++; return { pushed: true, hash: "H1", result: { hash: "H1", applied: [], unchanged: 0, host_edited: [], pruned: [], errors: [] } }; },
  };
  for (let i = 0; i < 3; i++) { await runMirrorTick({ reason: "tick", onlyIfChanged: true }, deps); now = new Date(now.getTime() + 60_001); }
  expect(pushes).toBe(0);
  expect(logs.filter((l) => l.includes("nothing was sent"))).toHaveLength(1);
  version = "1.1.674";
  expect((await runMirrorTick({ reason: "tick", onlyIfChanged: true }, deps)).pushed).toEqual([hostKey(host)]);
  expect(pushes).toBe(1);
});

test("the read before a push asks the installed cast for its version, and noise before the reply is not taken for one", async () => {
  process.env.PUSH_TEST_MODE = "verify";
  const reply = JSON.stringify(NEVER_MIRRORED) + "\n";
  process.env.PUSH_TEST_REPLY = "1.1.674\n" + reply;
  expect(await readRemoteMirrorStamp(host)).toEqual({ ...NEVER_MIRRORED, cast_version: "1.1.674" });
  expect(JSON.parse(fs.readFileSync(process.env.PUSH_TEST_ARGV!, "utf8")).at(-1)).toEndWith("; cast --version; cast cloud mirror-apply --verify");
  process.env.PUSH_TEST_REPLY = "Welcome to Ubuntu 24.04.1\n1.1.633\n" + reply;
  expect((await readRemoteMirrorStamp(host))?.cast_version).toBe("1.1.633");
  process.env.PUSH_TEST_REPLY = reply;
  expect((await readRemoteMirrorStamp(host))?.cast_version).toBeUndefined();
});

test("a read that failed keeps its own error and is not taken for an old cast; a missing or too old cast is", async () => {
  process.env.PUSH_TEST_MODE = "verify";
  let stamps: LocalMirrorStamps = {};
  let pushes = 0;
  const logs: string[] = [];
  const deps: Partial<MirrorDeps> = {
    readConfig: () => ({ user_id: "u" }), listHosts: async () => [host], readProjects: () => [], loggedFailures: new Set(), log: (m) => { logs.push(m); },
    readLocalStamps: () => structuredClone(stamps), writeLocalStamps: (next) => { stamps = next; }, build: async () => fakeBuild("H1"),
    push: async () => { pushes++; return { pushed: true, hash: "H1" }; },
  };
  const denied = "nobody@cloud-test.invalid: Permission denied (publickey).";
  const cases: Array<[code: string, stdout: string, stderr: string, expected: string]> = [
    ["255", "", denied, `reading the host's mirror stamp failed (exit 255): ${denied}`],
    ["255", "", "ssh: Could not resolve hostname x: Name or service not found", "reading the host's mirror stamp failed (exit 255): ssh: Could not resolve hostname x: Name or service not found"],
    ["1", "1.1.674\n", "mirror lock is held", "reading the host's mirror stamp failed (exit 1): mirror lock is held"],
    ["127", "", "bash: cast: command not found", "host cast older than 1.1.674 (it did not say its version)"],
    ["1", "1.1.200\n", "error: unknown command 'mirror-apply'", "host cast older than 1.1.674"],
  ];
  for (const [code, stdout, stderr, expected] of cases) {
    Object.assign(process.env, { PUSH_TEST_CODE: code, PUSH_TEST_REPLY: stdout, PUSH_TEST_STDERR: stderr });
    stamps = {}; logs.length = 0; deps.loggedFailures!.clear(); resetBuildCache();
    expect((await runMirrorTick({ reason: "tick" }, deps)).failed).toEqual([hostKey(host)]);
    expect(stamps[hostKey(host)]!.last_failure!.reason).toStartWith(expected);
    expect(logs.filter((l) => l.includes(expected))).toHaveLength(1);
    await expect(mirrorForPrepare(host, "i-1", () => {}, { config: { user_id: "u" }, mirror: (h, o) => mirrorHomeToHost(h, { ...o, deps }) })).rejects.toThrow(expected);
  }
  expect(pushes).toBe(0);
});

// ct-56327: what a receiver can do is what the receiver installed now says.
test("the bundle narrows only on the --verify read before the push, and keeps_tracked follows the receiver's last answer", async () => {
  let stamps: LocalMirrorStamps = {};
  let capabilities: string[] | undefined = ["keeps-tracked"];
  let reply: "answer" | "throw" = "answer";
  const builds: boolean[] = [];
  const deps: Partial<MirrorDeps> = {
    readConfig: () => ({ user_id: "u" }), readProjects: () => [],
    readLocalStamps: () => structuredClone(stamps), writeLocalStamps: (next) => { stamps = next; },
    build: async (opts) => { builds.push(!!opts.narrowProjects); return fakeBuild(opts.narrowProjects ? "narrow" : "wide"); },
    readStamp: async () => ({ version: 1, complete: true, hash: "old", source_device_id: "d", source_user_id: "u", applied_at: "", files: {}, managed_roots: [], cast_version: SAFE_RECEIVER_VERSION, ...(capabilities ? { capabilities } : {}) }),
    push: async (_h, bytes) => {
      if (reply === "throw") throw new Error("ssh dropped");
      const hash = (await parseMirrorBundle(bytes)).files[0]!.bytes.toString();
      return { pushed: true, hash, result: { hash, applied: [], unchanged: 0, host_edited: [], pruned: [], errors: [], ...(capabilities ? { capabilities } : {}) } };
    },
  };
  const keeps = () => stamps[hostKey(host)]?.keeps_tracked;
  // Nothing remembered: the read says keeps-tracked, so the first push is already narrow.
  expect((await mirrorHomeToHost(host, { deps })).hash).toBe("narrow");
  expect(builds).toEqual([false, true]);
  expect(keeps()).toBe(true);
  // The host is back on an older receiver: the remembered answer is overruled by the read.
  capabilities = undefined;
  resetBuildCache(); builds.length = 0;
  expect((await mirrorHomeToHost(host, { deps })).hash).toBe("wide");
  expect(builds).toEqual([true, false]);
  expect(keeps()).toBeUndefined();
  // A push that gets no answer keeps the last one.
  capabilities = ["keeps-tracked"];
  resetBuildCache();
  await mirrorHomeToHost(host, { deps });
  expect(keeps()).toBe(true);
  reply = "throw";
  resetBuildCache();
  stamps[hostKey(host)]!.hash = "";
  await expect(mirrorHomeToHost(host, { deps })).rejects.toThrow("ssh dropped");
  expect(keeps()).toBe(true);
});

test("disabled mirror skips all work and unchanged bundles recover from an older host after bounded backoff", async () => {
  let attempts = 0;
  let now = new Date("2026-09-06T00:00:00Z");
  let stamps: LocalMirrorStamps = {};
  const deps: Partial<MirrorDeps> = {
    readConfig: () => ({ user_id: "u" }), listHosts: async () => [host], readProjects: () => [],
    readLocalStamps: () => structuredClone(stamps), writeLocalStamps: (s) => { stamps = s; },
    build: async () => fakeBuild("H1"), now: () => now, readStamp: async () => NEVER_MIRRORED,
    push: async () => { attempts++; return attempts === 1 ? { pushed: false, reason: OLDER_HOST_REASON } : { pushed: true, hash: "H1", result: { hash: "H1", applied: [], unchanged: 0, host_edited: [], pruned: [], errors: [] } }; },
  };
  const disabled = { ...deps, readConfig: () => ({ user_id: "u", cloud_mirror_enabled: false }) };
  expect(await runMirrorTick({ reason: "disabled" }, disabled)).toEqual({ pushed: [], failed: [], skipped: [] });
  expect((await mirrorHomeToHost(host, { deps: disabled })).reason).toBe("config mirror disabled");
  expect(attempts).toBe(0);
  expect((await runMirrorTick({ reason: "start" }, deps)).failed).toHaveLength(1);
  expect((await runMirrorTick({ reason: "fast", onlyIfChanged: true }, deps)).skipped).toHaveLength(1);
  now = new Date(now.getTime() + 60_001);
  expect((await runMirrorTick({ reason: "retry", onlyIfChanged: true }, deps)).pushed).toHaveLength(1);
  expect(attempts).toBe(2);
});

test("concurrent targets retain each stamp and concurrent writes to one target serialize", async () => {
  let stamps: LocalMirrorStamps = {};
  const active = new Set<string>();
  const deps: Partial<MirrorDeps> = {
    readConfig: () => ({ user_id: "u" }), readProjects: () => [], build: async () => fakeBuild("H1"),
    readLocalStamps: () => structuredClone(stamps), writeLocalStamps: (next) => { stamps = next; }, readStamp: async () => NEVER_MIRRORED,
    push: async (target) => {
      expect(active.has(hostKey(target))).toBe(false);
      active.add(hostKey(target));
      await new Promise((r) => setTimeout(r, 20));
      active.delete(hostKey(target));
      return { pushed: true, hash: "H1", result: { hash: "H1", applied: [], unchanged: 1, host_edited: [], pruned: [], errors: [] } };
    },
  };
  await Promise.all([mirrorHomeToHost(host, { deps }), mirrorHomeToHost({ ...host, address: "second.invalid" }, { deps }), mirrorHomeToHost(host, { deps })]);
  expect(Object.keys(stamps).sort()).toEqual([hostKey(host), "ubuntu@second.invalid"].sort());
});


test("gzip transport feeds the unchanged validated protocol to an injected receiver command", async () => {
  process.env.PUSH_TEST_MODE = "decode";
  const receiver = path.join(dir, "receiver.ts");
  const parser = path.join(import.meta.dir, "bundle.ts");
  fs.writeFileSync(receiver, `import {parseMirrorBundle} from ${JSON.stringify(parser)}; const bundle=await parseMirrorBundle(process.stdin); console.log(JSON.stringify({hash:bundle.hash,applied:bundle.files.map(f=>f.path),unchanged:0,host_edited:[],pruned:[],errors:[]}));`);
  const built = fakeBuild("repeated context ".repeat(10000));
  const received = await pushMirrorToHostAsync(host, built.bytes, { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(receiver)}` });
  expect(received.pushed).toBe(true);
  expect(received.hash).toBe((await parseMirrorBundle(built.bytes)).hash);
  expect(received.result?.applied).toEqual([".claude/CLAUDE.md"]);
  expect(fs.readFileSync(process.env.PUSH_TEST_STDIN!).equals(built.bytes)).toBe(true);
});
