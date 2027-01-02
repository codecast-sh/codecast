import { describe, expect, test } from "bun:test";
import fs from "fs";
import os from "node:os";
import path from "path";
import { daemonBuildUnchanged } from "./daemonBuildGate.js";

// The build id is a VETO on a restart, never a trigger for one. Getting that
// backwards is the failure this guards: worktrees of this repo run the same
// CLI at different commits, so a build id that could START a restart would let
// a worktree bounce the main daemon into its own tree on every edit.
//
// The check is a source scan because the deciding code is inline in two module
// tails that cannot be imported without running the CLI.

const src = (rel: string) => fs.readFileSync(path.join(import.meta.dir, rel), "utf-8");

/** The body of `function <name>(...)`, by brace balance from its opening `{`. */
function functionBody(source: string, name: string): string {
  const at = source.indexOf(`function ${name}(`);
  expect(at, `${name} not found`).toBeGreaterThan(-1);
  const open = source.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error(`unbalanced body for ${name}`);
}

describe("daemonBuildUnchanged", () => {
  // The rule the three gates share: stand down only when both ids are known
  // and equal. An unknown id must never suppress a restart, or a daemon with no
  // stamp would sit on old code forever.
  test("equal and known is the only stand down", () => {
    expect(daemonBuildUnchanged("abc123abc123", "abc123abc123")).toBe(true);
    expect(daemonBuildUnchanged("abc123abc123", "def456def456")).toBe(false);
    expect(daemonBuildUnchanged(null, null)).toBe(false);
    expect(daemonBuildUnchanged(null, "abc123abc123")).toBe(false);
    expect(daemonBuildUnchanged("abc123abc123", null)).toBe(false);
    expect(daemonBuildUnchanged(undefined, undefined)).toBe(false);
    expect(daemonBuildUnchanged("", "")).toBe(false);
  });
});

describe("daemon restart gating", () => {
  const index = src("index.ts");

  test.each(["headers", "body"])("command polling bounds stalled %s, coalesces ticks, then recovers", async (stall) => {
    let healthy = false;
    let requests = 0;
    let failures = 0;
    let successes = 0;
    let delivered = 0;
    let finishCommand: (() => void) | undefined;
    let holdCommand = false;
    const timeouts: number[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests++;
        if (healthy) return Response.json({ commands: [{ id: "recovered", command: "test" }] });
        if (stall === "headers") return new Promise<Response>(() => {});
        return new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode('{"commands":')) }));
      },
    });
    const deps = {
      readConfig: () => ({ auth_token: "test", convex_url: `http://127.0.0.1:${server.port}` }),
      fetch, AbortSignal: { timeout: (ms: number) => { timeouts.push(ms); return AbortSignal.timeout(healthy ? 5_000 : 300); } },
      daemonVersion: "test", platform: "test", process: { pid: 1 },
      isAutostartEnabled: () => false, hasTmux: () => false, deviceId: () => "test", deviceLabel: () => "test",
      BOOT_ID: "test", syncHealthFields: () => ({}),
      backendOutage: { markFailure: () => { failures++; }, markSuccess: () => { successes++; return 0; } },
      lookupOutage: { markSuccess: () => 0 },
      // A free variable of the lifted function: in daemon.ts it marks the
      // outage and logs at most once a minute, so the harness counts the mark.
      notePollFailure: () => { failures++; },
      log: () => {}, executeCommandBatch: async () => { delivered++; if (holdCommand) await new Promise<void>((resolve) => { finishCommand = resolve; }); },
    };
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(`let daemonCommandPollInFlight = false; async function poll() ${functionBody(src("daemon.ts"), "pollDaemonCommands")}`);
    const poll = new Function(...Object.keys(deps), `${code}\nreturn poll;`)(...Object.values(deps));
    try {
      const first = poll();
      const overlapping = [poll(), poll()];
      expect(await Promise.race([Promise.all([first, ...overlapping]).then(() => true), Bun.sleep(3_000).then(() => false)])).toBe(true);
      expect({ requests, failures, successes, delivered }).toEqual({ requests: 1, failures: 1, successes: 0, delivered: 0 });
      healthy = true;
      await poll();
      expect({ requests, failures, successes, delivered }).toEqual({ requests: 2, failures: 1, successes: 1, delivered: 1 });
      expect(timeouts).toEqual([15_000, 15_000]);
      holdCommand = true;
      const slowCommand = poll();
      for (let i = 0; i < 100 && !finishCommand; i++) await Bun.sleep(10);
      expect(finishCommand).toBeDefined();
      holdCommand = false;
      await poll();
      expect(requests).toBe(4);
      expect(delivered).toBe(3);
      finishCommand?.();
      await slowCommand;
    } finally {
      finishCommand?.();
      server.stop(true);
    }
  });

  // `boot` is the hash a source daemon booted on; a compiled daemon has none.
  test.each([
    { version: "1.1.125", boot: "abc123abc123", build: "def456def456", restarts: 1 },
    { version: "1.1.124", boot: "abc123abc123", build: "def456def456", restarts: 0 },
    { version: "1.1.125", boot: "abc123abc123", build: "abc123abc123", restarts: 0 },
    { version: "1.1.125", boot: "abc123abc123", build: null, restarts: 1 },
    { version: "1.1.125", boot: null, build: "abc123abc123", restarts: 1 },
    { version: "invalid", boot: "abc123abc123", build: null, restarts: 0 },
    // A deploy's Send running here holds the restart onto the new binary until it ends (lineDeploySend.ts, dp-6075).
    { version: "1.1.125", boot: null, build: "abc123abc123", restarts: 0, sending: true },
  ])("disk update poll uses the installed package version: %j", async ({ version, boot, build, restarts, sending }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cast-disk-version-"));
    const moduleDir = path.join(root, "src");
    const restarted: string[] = [];
    try {
      fs.mkdirSync(moduleDir);
      fs.writeFileSync(path.join(moduleDir, "update.ts"), src("update.ts"));
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@codecast/cli", version }));
      const deps = {
        fs, path, fixtureModuleDir: moduleDir, daemonVersion: "1.1.124", RUNS_FROM_SOURCE: false,
        daemonBuildUnchanged, sourceRestartState: boot ? { bootId: boot } : null,
        sourceBuildIdOnDisk: async () => build, vetoedDiskVersion: null,
        log: () => {}, logLifecycle: () => {}, flushRemoteLogs: async () => {},
        plannedRestart: (reason: string) => restarted.push(reason),
        restartWaitsForSends: () => !!sending,
      };
      const code = new Bun.Transpiler({ loader: "ts", define: { __dirname: "fixtureModuleDir" } }).transformSync(`async function diskPoll() ${functionBody(src("daemon.ts"), "checkDiskVersionMismatch")}`);
      const poll = new Function(...Object.keys(deps), `${code}\nreturn diskPoll();`);
      await poll(...Object.values(deps));
      expect(restarted).toHaveLength(restarts);
      if (restarts) expect(restarted).toEqual(["disk version mismatch"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("ensureDaemonRunning consults the build id only where the CLI is newer", () => {
    const body = functionBody(index, "ensureDaemonRunning");
    const versionBranch = body.indexOf("if (cliIsNewer)");
    const buildCheck = body.indexOf("daemonBuildUnchanged(");
    expect(versionBranch).toBeGreaterThan(-1);
    expect(buildCheck).toBeGreaterThan(versionBranch);
  });

  // A source CLI has no id to compare, and bouncing would restart its daemon
  // on every version bump; the daemon's own disk check carries the veto there.
  test("a CLI run from source leaves the version bounce to its daemon", () => {
    const body = functionBody(index, "ensureDaemonRunning");
    const sourceReturn = body.indexOf("if (!DAEMON_BUILD_ID) return;");
    expect(sourceReturn).toBeGreaterThan(body.indexOf("if (cliIsNewer)"));
    expect(sourceReturn).toBeLessThan(body.indexOf("process.kill(pid"));
  });

  // One predicate, three gates. Inlining the rule again in any of them is how
  // the three drifted apart before it existed.
  test("every gate asks the shared predicate", () => {
    const daemon = src("daemon.ts");
    expect(functionBody(index, "ensureDaemonRunning")).toContain("daemonBuildUnchanged(");
    expect(functionBody(index, "bounceDaemonIfBuildChanged")).toContain("daemonBuildUnchanged(");
    expect(functionBody(daemon, "checkDiskVersionMismatch")).toContain("daemonBuildUnchanged(");
  });

  test("bounceDaemonIfBuildChanged restarts unless the ids match", () => {
    const body = functionBody(index, "bounceDaemonIfBuildChanged");
    expect(body).toContain("if (daemonBuildUnchanged(runningBuild, installedBuild)) return false;");
    expect(body).toContain("stopOutdatedDaemon(previous, installedAt);");
    expect(body).toContain("startDaemon({ afterStop: true });");
  });

  test("ordinary CLI use and automatic updates both respect the configured installation", () => {
    expect(functionBody(index, "ensureDaemonRunning")).toContain("ownsDaemonInstallation()");
    expect(functionBody(index, "bounceDaemonIfBuildChanged")).toContain("ownsDaemonInstallation()");
    expect(functionBody(index, "bounceDaemonIfBuildChanged")).toContain("if (!ownsInstallation) return false;");
    expect(functionBody(index, "ownsDaemonInstallation")).toContain("daemonLauncherMatchesCommand(");
  });

  test("the update paths no longer stop the daemon before performUpdate", () => {
    // performUpdate renames the executable and the running daemon holds the old
    // inode. The stop that used to run before the update bought nothing and
    // left the machine with no daemon whenever the update failed.
    const updateAction = index.slice(index.indexOf('.command("update")'));
    const performAt = updateAction.indexOf('await performUpdate("command")');
    expect(performAt).toBeGreaterThan(-1);
    expect(updateAction.slice(0, performAt)).not.toContain("stopDaemon()");
  });

  test("the split brain sweeps match off the process table, not pgrep", () => {
    const daemon = src("daemon.ts");
    expect(functionBody(index, "stopDaemon")).toContain("ownDaemonPids(snapshotProcessTable(");
    expect(functionBody(daemon, "sweepOrphanDaemons")).toContain("findOtherDaemonRows(await snapshotProcessTableAsync(");
    for (const source of [index, daemon]) {
      expect(source).not.toContain("pgrep -f 'daemon");
    }
  });

  // acquireLock decides whether this process may run at all, and it runs before
  // the listener binds. A `ps` there put seconds back into the boot blackout,
  // and matching the live pid file holder made the newcomer kill the very
  // daemon it was supposed to defer to.
  test("acquireLock consults the pid file only", () => {
    const body = functionBody(src("daemon.ts"), "acquireLock");
    expect(body).not.toContain("snapshotProcessTable");
    expect(body).not.toContain("findOtherDaemonPids");
    expect(body).toContain("tryAcquirePidFileLock(PID_FILE, process.pid)");
  });

  test("the orphan sweep spares a live pid file holder and terminates before it kills", () => {
    const body = functionBody(src("daemon.ts"), "sweepOrphanDaemons");
    expect(body).toContain("readPidFile(PID_FILE)");
    expect(body).toContain("pid !== protectedPid");
    // killProcessTree is SIGTERM, wait, then SIGKILL, so the victim flushes.
    // The wait is the budget `cast stop` uses, because the victim runs the same
    // shutdown: a shorter one kills it mid retry flush, which is the one case
    // the flush exists for.
    expect(body).toContain("killProcessTree(daemons, DAEMON_STOP_SIGKILL_MS)");
    expect(body).not.toContain('"SIGKILL"');
  });

  // A throw here used to reach the signal handler's catch, which exits(1)
  // before the pid file release and the stop lifecycle line.
  test("the shutdown flush and the claim release are each guarded", () => {
    const daemon = src("daemon.ts");
    const flushAt = daemon.indexOf("Flushing ${pendingOps} pending retry operation(s) before exit");
    expect(flushAt).toBeGreaterThan(-1);
    const around = daemon.slice(flushAt - 600, flushAt + 1400);
    expect(around).toContain("Retry flush failed:");
    expect(around).toContain("releaseHeldCommandClaims(");
    expect(around).toContain("Command claim release failed:");
  });

  // A second daemon taking SIGTERM used to unlink the live daemon's
  // daemon.version and daemon.build, and an absent build id turns the veto off.
  // The guard cannot be "do I own the pid file": `cast stop` unlinks it before
  // the daemon gets here, so that would leave the stamps behind after a stop.
  test("the version and build stamps survive a stop by a daemon that does not hold the lock", () => {
    const daemon = src("daemon.ts");
    const body = functionBody(daemon, "clearDaemonStampsIfUnheld");
    expect(body).toContain("if (stampHolder && stampHolder !== process.pid && isProcessRunning(stampHolder)) return;");
    expect(body).toContain("fs.unlinkSync(VERSION_FILE)");
    expect(body).toContain("fs.unlinkSync(BUILD_FILE)");
    // Both exit paths use it. The hard exit timer used to unlink the two files
    // outright, so a second daemon that timed out on the way out erased the
    // live daemon's stamps and turned the veto off for every later gate.
    expect(daemon.split("clearDaemonStampsIfUnheld();").length - 1).toBe(2);
    const hardExit = daemon.slice(daemon.indexOf("Hard exit after shutdown timeout"));
    expect(hardExit.slice(0, 400)).toContain("clearDaemonStampsIfUnheld();");
    // And nowhere else may unlink them.
    expect(daemon.split("fs.unlinkSync(BUILD_FILE)").length - 1).toBe(1);
  });

  // The lease is per device. An untargeted command (kill_session, an admin
  // restart) is inserted for the whole fleet, so a claim that omitted the
  // device would let one machine swallow every broadcast.
  test("the claim carries the device and the lease is given back on the way out", () => {
    const daemon = src("daemon.ts");
    const at = daemon.indexOf("async function requestCommandClaim(");
    expect(at).toBeGreaterThan(-1);
    const body = daemon.slice(at, daemon.indexOf("\n}\n", at));
    expect(body).toContain("device_id: deviceId()");
    // The boot id is overridable: a release for the previous daemon's leases
    // has to carry ITS id, because only the holder may let go.
    expect(body).toContain("boot_id: opts.bootId ?? BOOT_ID");
    expect(body).toContain("AbortSignal.timeout(");
    expect(functionBody(daemon, "releaseHeldCommandClaims")).toContain("release: true");
  });

  // The claim runs after all three delivery paths have already marked the
  // command as handled here. Skipping without undoing that marking loses the
  // command outright when the winner dies before executing: the lease lapses,
  // the poll re-offers it, and the dedup check drops it forever.
  test("a refused claim is bounded, narrow, and forgets the command it skipped", () => {
    // Read a window around the claim, not a balanced body: executeRemoteCommand
    // is thousands of lines of command handlers with braces inside strings.
    const daemon = src("daemon.ts");
    const claimAt = daemon.indexOf("const claim = await takePrimedClaim(");
    expect(claimAt).toBeGreaterThan(-1);
    const claimBlock = daemon.slice(claimAt, claimAt + 1200);
    expect(claimBlock).toContain('claim.reason === "held_by_other"');
    expect(claimBlock).toContain('claim.reason === "already_executed"');
    expect(claimBlock).toContain("forgetProcessedCommand(commandId)");
  });

  // The three delivery paths (the subscription, the 10s poll, the heartbeat
  // response) used to carry three copies of the same dedup-and-execute loop, so
  // the claim ran inside the executor and a batch of N paid N round trips
  // before the first command ran.
  test("all three delivery paths run one batch executor that claims up front", () => {
    const daemon = src("daemon.ts");
    for (const source of ["SUBSCRIPTION", "POLL", "HEARTBEAT"]) {
      expect(daemon).toContain(`executeCommandBatch(`);
      expect(daemon).toContain(`, config, "${source}");`);
    }
    const at = daemon.indexOf("async function executeCommandBatch(");
    expect(at).toBeGreaterThan(-1);
    const body = daemon.slice(at, daemon.indexOf("\n}\n", at));
    expect(body).toContain("processedCommandIds.has(c.id)");
    expect(body).toContain("processedPollCommandIds.has(c.id)");
    // The claim goes out for the whole batch before the serial execute loop.
    const primeAt = body.indexOf("primeCommandClaims(");
    const executeAt = body.indexOf("executeRemoteCommand(");
    expect(primeAt).toBeGreaterThan(-1);
    expect(executeAt).toBeGreaterThan(primeAt);
    // Serial: every command waits for the one before it, except the few that
    // wait minutes on a provider and report their own result.
    expect(body).toContain("if (DETACHED_COMMANDS.has(cmd.command)) void run.catch(");
    expect(body).toContain("else await run;");
    // The bypass is pinned by name. A command added here runs unordered with
    // the rest of its batch, so a state change (restart, kill, escape) must
    // never join it without a reviewed edit to this list.
    const detached = /const DETACHED_COMMANDS: ReadonlySet<string> = new Set\((\[[^\]]*\])\);/.exec(daemon);
    expect(detached, "DETACHED_COMMANDS is one Set literal").not.toBeNull();
    expect(JSON.parse(detached![1])).toEqual(["cloud_agent_action", "switch_claude_backend", "export_folder", "export_session", "peer_browser_exec", "browse_folders"]);
    // And the old per-path loops are gone: one call site, inside the batch.
    expect(daemon.split(/(?<!function )executeRemoteCommand\(/).length - 1).toBe(1);
  });

  // Priming ahead of the owner guard is safe only because the guard hands the
  // lease back when it defers the command to the device that owns the session.
  test("the owner guard gives back a lease it primed", () => {
    const daemon = src("daemon.ts");
    const at = daemon.indexOf("leave the rest of the command for the owner device");
    expect(at).toBeGreaterThan(-1);
    expect(daemon.slice(at - 400, at)).toContain("discardPrimedClaim(commandId, siteUrl, config.auth_token);");
  });

  // Most restarts never reach the graceful shutdown: launchd kickstart kills
  // us, the self heal exits at once, the watchdog sends SIGKILL. The held set
  // is on disk so the NEXT daemon gives those leases back, which the shutdown
  // release alone cannot do.
  test("held leases are written to disk and released by the next daemon at boot", () => {
    const daemon = src("daemon.ts");
    expect(functionBody(daemon, "holdClaim")).toContain("persistHeldClaims()");
    expect(functionBody(daemon, "dropClaim")).toContain("persistHeldClaims()");
    expect(functionBody(daemon, "persistHeldClaims")).toContain("heldClaimsFile(BOOT_ID)");
    expect(functionBody(daemon, "releaseHeldCommandClaims")).toContain("persistHeldClaims()");
    // Boot releases them after the port answers, off the boot path.
    expect(daemon).toContain("void releaseStrandedCommandClaims(config)");
    // The raw set is touched only inside those helpers, so no write can skip
    // the disk mirror.
    expect(daemon.split("heldClaimIds.add(").length - 1).toBe(1);
    expect(daemon.split("heldClaimIds.delete(").length - 1).toBe(1);
  });

  // The boot closes a frozen daemon's commands instead of handing them back
  // (daemonCommandLease.test.ts). It can tell which dead daemon froze only if
  // the record names its pid and the boot keeps the hang marker it consumed.
  test("the boot can tell a frozen daemon's leases from a restarted one's", () => {
    const daemon = src("daemon.ts");
    expect(functionBody(daemon, "persistHeldClaims")).toContain("pid: process.pid");
    expect(functionBody(daemon, "startLoopFreezeProbe")).toContain("(hangMarkerAtBoot = consumeHangMarker(CONFIG_DIR))");
    expect(daemon).toContain("  frozen: HangMarker | null = hangMarkerAtBoot,\n): Promise<number> {\n  const work = takeStrandedClaims(dir, currentBootId, frozen);");
    expect(daemon.indexOf("startEventLoopMonitor();")).toBeLessThan(daemon.indexOf("void releaseStrandedCommandClaims(config)"));
  });

  test("forgetProcessedCommand clears both dedup sets", () => {
    const body = functionBody(src("daemon.ts"), "forgetProcessedCommand");
    expect(body).toContain("processedPollCommandIds.delete(commandId)");
    expect(body).toContain("processedCommandIds.delete(commandId)");
  });

  test("checkDiskVersionMismatch keeps restarting when the disk build id is unknown", () => {
    const body = functionBody(src("daemon.ts"), "checkDiskVersionMismatch");
    // The only early return is the case where the ids match. A null id falls
    // through and still restarts.
    expect(body).toContain("if (daemonBuildUnchanged(bootBuildId, diskBuildId)) {");
    expect(body).toContain("plannedRestart(\"disk version mismatch\")");
  });

  // The veto is a steady state and this check runs every five minutes, so the
  // stand down line has to be said once per disk version. Otherwise it repeats
  // forever in the file operators read for freeze and delivery evidence.
  test("the build id veto logs once per disk version", () => {
    const body = functionBody(src("daemon.ts"), "checkDiskVersionMismatch");
    const guardAt = body.indexOf("if (vetoedDiskVersion !== diskVersion) {");
    const logAt = body.indexOf("but the daemon build id is unchanged");
    expect(guardAt).toBeGreaterThan(-1);
    expect(logAt).toBeGreaterThan(guardAt);
  });
});
