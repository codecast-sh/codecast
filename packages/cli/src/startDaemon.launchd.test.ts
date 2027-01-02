import { functionBlock } from "./test-helpers/sourceRegion.js";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { stopOutdatedPids, type RestartDeps } from "./daemonRestart.js";
import { updatesOffReason, type AutomaticUpdates } from "./config/automaticUpdates.js";
import { howToUpdate } from "./update.js";
import { versionStampPredates } from "./daemonPid.js";
import { buildWatchdogShellScript, WATCHDOG_HEARTBEAT_STALE_MS } from "./supervision.js";

// `cast start` on a machine with the LaunchAgent installed must make launchd
// actually spawn the daemon, and must not claim success when it did not.
//
// launchd bootstrap is a no-op on a job it already has loaded, and it holds a
// loaded KeepAlive job whose recent runs all crashed in a pended state instead
// of respawning it. With bootstrap alone, `cast start` did nothing and then
// printed "Daemon started" after its 5s poll timed out — the daemon stayed dead
// for 90 minutes on 2026-09-15 until someone ran kickstart by hand.
//
// A source scan, because startDaemon is inline in the CLI module tail and
// cannot be imported without running the CLI.

const source = fs.readFileSync(path.join(import.meta.dir, "index.ts"), "utf-8");

/** The body of `function <name>(...)`, by brace balance from its opening `{`
 *  (searched after the parameter list, which may hold an object type). */
function functionBody(name: string): string {
  const at = source.indexOf(`function ${name}(`);
  expect(at, `${name} not found`).toBeGreaterThan(-1);
  const open = source.indexOf("{", source.indexOf(")", at));
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error(`unbalanced body for ${name}`);
}

describe("startDaemon under launchd", () => {
  const body = functionBody("startDaemon");

  test("kickstarts a loaded job instead of relying on bootstrap", () => {
    expect(body).toContain("kickstartManagedDaemon()");
    expect(functionBody("kickstartManagedDaemon")).toContain('"kickstart"');
  });

  test("reports success only after the launchd pid is observed", () => {
    // One print inside the poll loop (pid seen) plus one on the spawn path;
    // none after the launchd poll gives up.
    const launchdBranch = body.slice(body.indexOf("managedPlistPath && launchdUid"), body.indexOf("let child"));
    expect(launchdBranch.match(/console\.log\("Daemon started"\)/g)?.length).toBe(1);
    expect(launchdBranch).toContain("process.exitCode = 1");
  });
});

describe("_watchdog pass", () => {
  test("exits the process explicitly after the pass", () => {
    // daemon.js arms module-level timers at import, so without an explicit
    // exit the shell watchdog loop waits on a finished pass forever.
    const at = source.indexOf('.command("_watchdog"');
    expect(at).toBeGreaterThan(-1);
    const action = source.slice(at, source.indexOf("\nprogram", at));
    expect(action).toContain("process.exit(code)");
    expect(action).toContain("code = 1");
  });

  test("lets an auto-update in flight finish before it exits, but not a hung manifest check", () => {
    // The pass is done in under a second and a download is not: exiting under
    // it would start the same download again on every pass. The manifest fetch
    // before it has no timeout, so only an install in progress is waited out.
    const at = source.indexOf('.command("_watchdog"');
    const action = source.slice(at, source.indexOf("\nprogram", at));
    const waitAt = action.indexOf("if (autoUpdateInstalling) await settled");
    expect(waitAt).toBeGreaterThan(-1);
    expect(action.indexOf("Promise.race([settled")).toBeGreaterThan(-1);
    expect(waitAt).toBeLessThan(action.indexOf("process.exit(code)"));
    expect(source).toContain("autoUpdateSettled = checkForUpdates()");
    expect(source.indexOf("autoUpdateInstalling = true")).toBeLessThan(source.indexOf('await performUpdate("automatic");', source.indexOf("autoUpdateInstalling = true")));
  });
});

describe("cast start --wait", () => {
  test("a daemon the health wait saw come up clears startDaemon's failed exit code", () => {
    const ok = functionBody("finishWithHealthWait");
    expect(ok.indexOf("process.exitCode = 0")).toBeGreaterThan(-1);
    expect(ok.indexOf("process.exitCode = 0")).toBeLessThan(ok.indexOf("process.exit(1)"));
  });
});

// The production watchdog loop runs each pass in the foreground, so a pass that
// never returns ends all supervision. Run the real script once against a scratch
// HOME, with the pass and curl replaced by stubs.
describe("binary watchdog loop, executed", () => {
  const runOnce = (passBody: string, setup?: (home: string) => void) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-bin-"));
    const bin = path.join(home, "bin");
    fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "pass"), `#!/bin/sh\n${passBody}\n`, { mode: 0o755 });
    // The failed-pass path asks for latest.json; failing it ends that path at once.
    fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\nexit 1\n`, { mode: 0o755 });
    setup?.(home);
    const script = buildWatchdogShellScript({ isBinary: true, watchdogCommand: path.join(bin, "pass") })
      .replace(/^PASS_TIMEOUT=.*$/m, "PASS_TIMEOUT=1")
      .replace(/^MAX_LOG_BYTES=.*$/m, "MAX_LOG_BYTES=10")
      // The resident loop would never return; run its body exactly once.
      .replace(/while :;[\s\S]*$/, "run_check\n");
    const scriptPath = path.join(home, "watchdog.sh");
    fs.writeFileSync(scriptPath, script);
    const started = Date.now();
    const r = spawnSync("sh", [scriptPath], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf-8", timeout: 20_000 });
    const read = (p: string) => { try { return fs.readFileSync(path.join(home, ".codecast", p), "utf-8"); } catch { return ""; } };
    const result = { status: r.status, ms: Date.now() - started, log: read("watchdog-shell.log"), read };
    return { ...result, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
  };

  test("a pass that never returns is killed at the deadline and the loop moves on", () => {
    // exec: a stub shell that forks sleep leaves it alive after the kill, holding
    // the script's stdout, and bun 1.4's spawnSync waits for that pipe to close.
    const r = runOnce("exec sleep 60");
    r.cleanup();
    expect(r.ms).toBeLessThan(10_000);
    expect(r.log).toContain("still running after 1s");
    expect(r.log).toContain("Watchdog failed (exit 137)");
  });

  test("the deadline ends a pass before the daemon reads the loop as wedged", () => {
    // The heartbeat is stamped once per cycle, so a pass plus the 60s sleep must
    // fit inside the stale threshold or the daemon kickstarts the watchdog first.
    const script = buildWatchdogShellScript({ isBinary: true, watchdogCommand: "pass" });
    const timeout = Number(script.match(/^PASS_TIMEOUT=(\d+)$/m)?.[1]);
    const interval = Number(script.match(/^WATCHDOG_INTERVAL=(\d+)$/m)?.[1]);
    expect(timeout).toBeGreaterThan(180);
    expect((timeout + interval) * 1000).toBeLessThan(WATCHDOG_HEARTBEAT_STALE_MS);
  });

  test("a healthy pass is left alone", () => {
    const r = runOnce("exit 0");
    r.cleanup();
    expect(r.status).toBe(0);
    expect(r.log).toBe("");
  });

  test("oversized daemon logs are rotated, as in the from-source form", () => {
    const r = runOnce("exit 0", (home) => fs.writeFileSync(path.join(home, ".codecast", "daemon.log"), "x".repeat(100)));
    const [live, rotated] = [r.read("daemon.log"), r.read("daemon.log.1")];
    r.cleanup();
    expect(live).toBe("");
    expect(rotated.length).toBe(100);
  });

  test.each<[string, string | null, boolean]>([
    ["no never-touch list", null, false],
    ["the list as codecast writes it with nothing held", `${JSON.stringify({ archive: { on: true, idle_days: 3 }, hold: { host: false, paths: [] } }, null, 2)}\n`, false],
    ["a held host", `${JSON.stringify({ archive: { on: false, idle_days: 3 }, hold: { host: "records are being kept", paths: [] } }, null, 2)}\n`, true],
    ["a held path", JSON.stringify({ archive: { on: false, idle_days: 3 }, hold: { host: false, paths: [{ path: "/x" }] } }), true],
    ["a list it cannot make out", "{ not json", true],
  ])("an earlier copy of a log is replaced only when nothing is held: %s", (_name, list, held) => {
    const r = runOnce("exit 0", (home) => {
      const at = (n: string) => path.join(home, ".codecast", n);
      if (list !== null) fs.writeFileSync(at("host-trees.json"), list);
      fs.writeFileSync(at("daemon.log.1"), "earlier");
      fs.writeFileSync(at("daemon.log"), "x".repeat(100));
    });
    const [live, one, two] = ["daemon.log", "daemon.log.1", "daemon.log.2"].map((n) => r.read(n));
    r.cleanup();
    expect(live).toBe("");
    expect([one, two]).toEqual(held ? ["earlier", "x".repeat(100)] : ["x".repeat(100), ""]);
  });
});

// The real `cast restart` action and the real bounce after an update, against
// one simulated launchd job. Each daemon remembers the code that was on disk
// when it started, which is what these paths must get right.
describe("a macOS restart ends on the new code", () => {
  const OLD = "111111111111";
  const NEW = "222222222222";
  type Daemon = { pid: number; code: string; startedAt: number };

  function machine(opts: { sandbox?: boolean; running?: boolean; messagingOnly?: boolean; kickstartFails?: boolean; pended?: boolean; psFails?: boolean; noUpdate?: boolean; bootMs?: number;
    automaticUpdates?: AutomaticUpdates; installs?: string[]; managed?: boolean;
    /** The old daemon stops responding during the download: SIGTERM does nothing and it saves no more state. */
    freezes?: boolean;
    /** A daemon started from now on boots but never reaches Convex, or never gets as far as saving state. */
    replacement?: "offline" | "stuck";
    duringDownload?: (m: { die(): void; start(): void }) => void; afterSwap?: (m: { die(): void; start(): void }) => void } = {}) {
    let now = 1_000_400;
    let published: { code: string; tick: number; connected: boolean } | null = null;
    let first: Daemon | null = null;
    let frozen = false;
    // A booting daemon publishes its build and first tick, then ticks on.
    const stamp = () => {
      if (!daemon || now < daemon.startedAt + (opts.bootMs ?? 1500)) return published;
      const old = daemon === first;
      if (old ? !frozen : opts.replacement !== "stuck") published = { code: daemon.code, tick: now, connected: old || !opts.replacement };
      return published;
    };
    const startedAt = (pid: number) => opts.psFails || daemon?.pid !== pid ? null : Math.floor(daemon.startedAt / 1000) * 1000;
    let disk = OLD;
    let loaded = true;
    let nextPid = 100;
    let daemon: Daemon | null = null;
    const starts: Daemon[] = [];
    const signals: number[] = [];
    const out: string[] = [];
    const start = () => { if (!daemon) starts.push(daemon = { pid: ++nextPid, code: disk, startedAt: now }); };
    const die = () => { daemon = null; };
    if (opts.running !== false) start();
    first = daemon;
    starts.length = 0;
    now += 60_000;
    stamp();
    const proc = { platform: "darwin", getuid: () => 501, env: {}, exitCode: 0, exit: (code: number) => { proc.exitCode = code; if (opts.sandbox) throw new Error("exit"); }, kill: (pid: number, signal?: string) => {
      signals.push(pid);
      if (daemon?.pid !== pid) return;
      if (frozen && daemon === first && signal !== "SIGKILL") return;
      if (signal !== "SIGKILL" && published) published = { ...stamp()!, connected: false }; // a clean stop says so
      die();
      if (loaded && !opts.pended && !opts.kickstartFails) start(); // KeepAlive
    } };
    const deps: Record<string, unknown> = {
      process: proc,
      Date: { now: () => now },
      console: { log: (line: string) => out.push(line), error: (line: string) => out.push(line) },
      program: { command: () => new Proxy({}, { get: (_t, key, self) => key === "action" ? (fn: unknown) => fn : () => self }) },
      getManagedDaemonPlistPath: () => "/fixture/daemon.plist",
      getMacLaunchdDaemonStatus: () => ({ configured: true, state: loaded ? (daemon ? "running" : "waiting") : null, pid: loaded ? daemon?.pid ?? null : null }),
      getLaunchdDaemonPid: () => loaded ? daemon?.pid ?? null : null,
      getDaemonPid: () => daemon?.pid ?? null,
      isDaemonRunning: () => daemon !== null,
      stopOutdatedPids: (previous: Set<number>, installedAt: number | null, given: RestartDeps) =>
        stopOutdatedPids(previous, installedAt, { ...given, kill: proc.kill, startedAt, now: () => now }),
      readDaemonState: () => ({ lastHeartbeatTick: stamp()?.tick, timestamp: stamp()?.tick, connected: stamp()?.connected }),
      versionStampPredates: (tick: number | undefined, pid: number) => versionStampPredates(tick, pid, startedAt),
      setTimeout: (fn: () => void, ms: number) => { now += ms; queueMicrotask(fn); },
      fmt: { success: String, error: String },
      printDaemonLogTail: () => {},
      waitForPidExit: (pid: number, ms: number) => { if (daemon?.pid === pid) now += ms; return daemon?.pid !== pid; },
      stopDaemon: () => { loaded = false; die(); },
      spawnSync: (file: string, args: string[]) => {
        now += 10;
        if (file === "sleep") now += 100;
        if (file === "cast") return { status: 0, stdout: disk };
        if (file !== "launchctl") return { status: 0 };
        if (args[0] === "bootstrap") loaded = true;
        if (args[0] === "kickstart") expect(args).not.toContain("-k");
        if (opts.kickstartFails) return { status: 1 };
        start();
        return { status: 0 };
      },
      CONFIG_FILE: "/fixture/config.json",
      automaticUpdates: () => opts.automaticUpdates ?? "on",
      updatesOffReason,
      howToUpdate: () => howToUpdate(false, !!opts.managed),
      performUpdate: async (cause: string) => {
        opts.installs?.push(cause);
        now += 1000;
        opts.duringDownload?.({ die, start });
        now += 1000;
        stamp();
        frozen = !!opts.freezes;
        disk = NEW;
        opts.afterSwap?.({ die, start });
        now += 100;
        return { success: true };
      },
      readConfig: () => ({ messaging_only: opts.messagingOnly }),
      readConfigToEdit: () => ({ messaging_only: opts.messagingOnly }),
      messagingOnly: (config: { messaging_only?: boolean }) => !!config.messaging_only,
      closedOff: () => opts.sandbox ? "network" : null,
      NO_NETWORK_SANDBOX: "sandbox",
      MESSAGING_ONLY_NO_DAEMON_MESSAGE: "messaging-only",
      readRunningBuildId: () => stamp()?.code ?? null,
      selfExecArgv: () => ["cast", "_build-id"],
      BUILD_ID_VALUE_RE: /^[a-f0-9]{12}$/,
      daemonBuildUnchanged: (a: string, b: string) => a === b,
      ownsDaemonInstallation: () => true,
      foreignService: () => null,
      DAEMON_STOP_SIGKILL_MS: 1000,
      CONFIG_DIR: "/fixture",
      UPDATE_IN_PROGRESS: "in progress",
      checkForUpdates: async () => opts.noUpdate ? null : "9.9.9",
      getVersion: () => "9.9.8",
      daemonSupportedOnPlatform: () => true,
      ensureTmux: () => true,
      userUnitRestarts: () => false,
      restartUserDaemonUnit: () => false,
      findSystemDaemonUnit: () => null,
      systemdDaemon: () => false,
      userUnit: () => false,
    };
    for (const name of ["recordLoginShellPath", "saveTelemetryEnvChoice", "refreshEnabledSnippets", "ensureAutostart", "ensureConfigDir"]) deps[name] = () => {};

    const functions = ["bounceDaemonIfBuildChanged", "daemonPids", "readInstalledBuildId", "stopOutdatedDaemon", "launchAgentStaysLoaded", "kickstartManagedDaemon", "startDaemon", "waitForDaemonHealthy", "finishWithHealthWait"]
      .map(name => functionBlock(source, name).text).join("\n");
    const at = source.indexOf('program\n  .command("restart")');
    const action = source.slice(at, source.indexOf("\n\nconst daemonCmd", at));
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(`${functions}\nconst restart = ${action}\nexport { restart, bounceDaemonIfBuildChanged };`)
      .replace(/export\s*{[^}]*};?/, "");
    const cli = new Function(...Object.keys(deps), `${code}; return { restart, bounce: bounceDaemonIfBuildChanged };`)(...Object.values(deps));
    return {
      out, signals, starts, exitCode: () => proc.exitCode, daemon: () => daemon,
      restart: (options = {}) => cli.restart(undefined, options),
      // What `cast update` and an automatic update do around the bounce.
      update: async (): Promise<boolean> => {
        const previous = new Set(daemon ? [daemon.pid] : []);
        await (deps.performUpdate as () => Promise<unknown>)();
        return cli.bounce(previous, now);
      },
    };
  }

  test.each(["restart", "update"] as const)("cast %s replaces the old daemon once", async (path) => {
    for (const pended of [false, true]) {
      const m = machine({ pended });
      await m[path]();
      expect(m.daemon()?.code).toBe(NEW);
      expect(m.starts).toHaveLength(1);
      expect(m.exitCode()).toBe(0);
    }
  });

  test.each(["restart", "update"] as const)("cast %s replaces a daemon that came up from the old binary during the download", async (path) => {
    for (const [running, psFails] of [[false, false], [true, false], [false, true], [true, true]]) {
      const m = machine({ running, psFails, duringDownload: ({ die, start }) => { die(); start(); } });
      await m[path]();
      expect(m.daemon()?.code).toBe(NEW);
      expect(m.starts.map(d => d.code)).toEqual([OLD, NEW]);
    }
  });

  test("cast restart with no update still replaces the running daemon, once", async () => {
    const m = machine({ noUpdate: true });
    const before = m.daemon()!.pid;
    await m.restart();
    expect(m.signals).toEqual([before]);
    expect(m.starts).toHaveLength(1);
    expect(m.daemon()?.pid).toBe(m.starts[0].pid);
  });

  test("cast restart with automatic updates off, or settings it cannot read, restarts the installed version and names the newer one", async () => {
    for (const automaticUpdates of ["off", "unreadable", "other-home"] as const) {
      const installs: string[] = [];
      const m = machine({ automaticUpdates, installs });
      await m.restart();
      expect(installs).toEqual([]);
      expect(m.starts.map(d => d.code)).toEqual([OLD]);
      const said = m.out.join("\n");
      expect(said).toContain("v9.9.9 is available; install it with: cast update");
      expect(said).toContain("restarting v9.9.8");
      expect(said).toContain({ off: "Automatic updates are off", unreadable: "/fixture/config.json could not be read", "other-home": "is not your home folder" }[automaticUpdates]);
      const current = machine({ automaticUpdates, noUpdate: true });
      await current.restart();
      expect(current.out.join("\n")).not.toContain("available");
      expect(current.starts).toHaveLength(1);
    }
    // An organization ships the versions itself: cast update refuses there, so it is not named.
    const managed = machine({ automaticUpdates: "off", managed: true });
    await managed.restart();
    expect(managed.out.join("\n")).toContain("updates when your MDM installs a newer Codecast.pkg");
    expect(managed.out.join("\n")).not.toContain("cast update");
    const installs: string[] = [];
    await machine({ installs }).restart();
    expect(installs).toEqual(["command"]);
  });

  // It starts between the swap and performUpdate's return, in one second with
  // it, so only the build it publishes says it is new. ps may not answer either.
  test.each(["restart", "update"] as const)("cast %s leaves a daemon that came up on the new binary alone", async (path) => {
    for (const psFails of [false, true]) for (const bootMs of [0, 1500, 20_000]) {
      const m = machine({ psFails, bootMs, afterSwap: ({ die, start }) => { die(); start(); } });
      await m[path]();
      expect(m.signals).toEqual([]);
      expect(m.starts.map(d => d.code)).toEqual([NEW]);
      expect(m.exitCode()).toBe(0);
    }
  });

  // The old daemon runs through the download and keeps saving "connected", so
  // only what the daemon running afterwards saved can answer --wait.
  test("cast restart --wait answers for the daemon that is running afterwards", async () => {
    const wait = { wait: true, timeout: "45" };
    for (const freezes of [true, false]) {
      for (const [replacement, said] of [["stuck", "waiting for first state write"], ["offline", "Convex not connected yet"]] as const) {
        const m = machine({ freezes, replacement });
        await m.restart(wait);
        expect(m.daemon()?.code).toBe(NEW);
        expect(m.out.at(-1)).toContain("not healthy after 45s");
        expect(m.out.at(-1)).toContain(said);
        expect(m.exitCode()).toBe(1);
      }
      const m = machine({ freezes });
      await m.restart(wait);
      expect(m.out.at(-1)).toContain(`running (pid ${m.daemon()!.pid}), Convex connected`);
      expect(m.exitCode()).toBe(0);
    }
    // It came up on the new code during the update and was left running.
    const kept = machine({ afterSwap: ({ die, start }) => { die(); start(); } });
    await kept.restart(wait);
    expect(kept.signals).toEqual([]);
    expect(kept.out.at(-1)).toContain("Convex connected");
    expect(kept.exitCode()).toBe(0);
  });

  test("a start launchd refuses is reported, not called a restart", async () => {
    const restarted = machine({ kickstartFails: true });
    await restarted.restart();
    expect(restarted.daemon()).toBeNull();
    expect(restarted.exitCode()).toBe(1);
    expect(restarted.out.join("\n")).toContain("Daemon did not start within 5s");
    expect(restarted.out.join("\n")).not.toMatch(/Daemon (re)?started/);

    const updated = machine({ kickstartFails: true });
    expect(await updated.update()).toBe(false);
    expect(updated.exitCode()).toBe(1);
  });

  test("cast restart in a sandbox without a network leaves the machine's daemon running", async () => {
    const m = machine({ sandbox: true });
    const before = m.daemon();
    await expect(m.restart()).rejects.toThrow("exit");
    expect(m.exitCode()).toBe(1);
    expect(m.daemon()).toBe(before);
    expect(m.signals).toEqual([]);
  });

  test("a messaging-only machine ends with no daemon", async () => {
    for (const path of ["restart", "update"] as const) {
      const m = machine({ messagingOnly: true });
      await m[path]();
      expect(m.daemon()).toBeNull();
      expect(m.starts).toEqual([]);
      expect(m.out).toContain("messaging-only");
    }
  });
});
