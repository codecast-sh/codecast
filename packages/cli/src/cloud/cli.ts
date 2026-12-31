/**
 * `cast cloud start <conversation>` — the daemon's child for a web "run in
 * the cloud". The browser cannot SSH, so createQuickSession parks the row
 * (cloud_placement=pending) and hands a local daemon a cloud_spawn command;
 * that daemon runs this in a child process (a multi-minute SSH job must not
 * block its event loop) and this places the row exactly as `cast spawn
 * --cloud` would have.
 */

import { spawnSync } from "../proc.js";
import * as fs from "node:fs";
import { writeStdout } from "../agentContext.js";
import { addCloudMirrorExcludes } from "../config/readLocalConfig.js";
import { findContextTooLarge } from "./mirror/discovery.js";
import type { Command } from "commander";
import { hostForDevice, readHosts } from "../browser/cloudHost.js";
import { convexClient } from "../remote/cli.js";
import { deviceId as localDeviceId } from "../remote/device.js";
import { hostDeviceIds, placementRefusal } from "../remote/holdCheck.js";
import { CLOUD_LEAVE_OUT_MAX, normalizeCloudWorkspace, type CloudStartFrom, type CloudWorkspaceMode } from "@codecast/shared/contracts";
import {
  acquireRemoteRootCheckout,
  acquireRemoteWorkspace,
  freshWorktreeName,
  parseStartFrom,
  prepareCloudHost,
  refreshCloudCheckout,
  resolveSeedRoots,
  sameGitOrigin,
  seedForHost,
  waitForDeviceOnline,
  wakeCloudHost,
  type CloudSeed,
} from "./prepare.js";
import { releaseLine, releaseRemoteWorkspace } from "./releaseRemote.js";
import { commandGroup } from "../commandGroupLookup.js";
import { hostAccessPath, repoOrigin } from "./hostGit.js";
import { registerCloudEnvAction } from "./env/command.js";

/**
 * The argv the daemon's cloud_spawn handler runs, from the command's args
 * JSON: `cast cloud start <id> [--device <id>] [--workspace <mode>] [--from
 * <checkout|origin-main>]`. The placement token is NOT an argv (the child
 * reads it from placementTarget); a workspace or start_from value that is
 * neither option is dropped (the child defaults to the row's stamp).
 */
export function cloudStartArgs(args: { conversation_id: string; cloud_device_id?: string | null; workspace?: string | null; start_from?: string | null; leave_out?: string[] | null }): string[] {
  return [
    "cloud", "start", args.conversation_id,
    ...(args.cloud_device_id ? ["--device", args.cloud_device_id] : []),
    ...(args.workspace === "shared" || args.workspace === "isolated" ? ["--workspace", args.workspace] : []),
    ...(args.start_from === "checkout" ? ["--from", "checkout"] : args.start_from === "origin_main" ? ["--from", "origin-main"] : []),
    ...(args.leave_out?.length ? ["--leave-out", args.leave_out.join(",")] : []),
  ];
}

/**
 * Why a placement stays on the host it was given, or undefined when it may go
 * to another. A machine someone named is binding, and one the server says
 * nothing about counts as named. A default may move, but uncommitted changes
 * go only to a machine somebody chose: that one, or any in the pool they picked.
 */
export function placementStays(machineDefault: boolean, startFrom: CloudStartFrom, seedCwd: string, poolPicked = false): "named" | "changes" | undefined {
  if (!machineDefault) return "named";
  return !poolPicked && startFrom === "checkout" && hasUncommittedChanges(seedCwd) ? "changes" : undefined;
}

/** Whether a checkout holds changes no commit has. One git cannot read counts as changed: nothing moves on a guess. */
export function hasUncommittedChanges(cwd: string): boolean {
  const status = spawnSync("git", ["-C", cwd, "status", "--porcelain"], { encoding: "utf-8", stdio: "pipe", maxBuffer: 64 * 1024 * 1024 });
  return !!status.error || status.status !== 0 || status.stdout.trim() !== "";
}

/** The `seed` argument of cloud.placeConversation / the `cloud_seed` body field, from a CloudSeed. */
export function seedPlacementArg(seed: CloudSeed): { source: CloudStartFrom; base: string; branch?: string; dirty?: boolean; laptop_root?: string; device_id?: string; reason?: string; tree?: string } {
  return {
    source: seed.source,
    base: seed.base,
    ...(seed.branch ? { branch: seed.branch } : {}),
    ...(seed.dirty !== undefined ? { dirty: seed.dirty } : {}),
    ...(seed.laptopRoot ? { laptop_root: seed.laptopRoot } : {}),
    ...(seed.deviceId ? { device_id: seed.deviceId } : {}),
    ...(seed.reason ? { reason: seed.reason } : {}),
    ...(seed.tree ? { tree: seed.tree } : {}),
  };
}

/** The model option key the launch flags want, from the row's full id. */
export function launchModelKey(model: string | null | undefined, agentType: string | null | undefined): string | undefined {
  if (!model) return undefined;
  return agentType === "claude_code" && model.startsWith("claude-") ? model.slice("claude-".length) : model;
}

/**
 * Whether the row `cast cloud start` was handed is still waiting to be
 * placed. A row the user re-pointed at a laptop (or that another child
 * already placed) before this child ran is not ours to prepare: the daemon
 * treats exit 0 + `{placed:false}` as a clean outcome.
 */
export function parkedRowStillPending(target: { cloud_placement?: string | null }): boolean {
  return target.cloud_placement === "pending";
}

/**
 * Why `cast cloud start` has nothing to do for this row, or null to proceed:
 * `not_pending` (re-pointed or placed already) and `no_path` (parked before a
 * folder was picked — the folder pick re-parks and asks again). Both are
 * `{placed:false}` on exit 0, so the daemon logs them instead of stamping a
 * session_error on the row.
 */
export function cloudStartSkipReason(
  target: { cloud_placement?: string | null; project_path?: string | null; git_root?: string | null },
): "not_pending" | "no_path" | null {
  if (!parkedRowStillPending(target)) return "not_pending";
  if (!target.git_root && !target.project_path) return "no_path";
  return null;
}

/**
 * Which registered host `cast cloud start` prepares for a row owned by
 * `deviceId`: the explicit --host, else the host whose daemon is that device.
 * A device no registered host claims is refused, never handed to the default
 * host — another user's daemon on the same box is a different device, and
 * preparing the registered host for it placed the row on the wrong machine.
 * Only a host whose device id is still unlearned (added, not yet provisioned)
 * keeps the default fallback, since it may be that device.
 */
export function cloudStartHostArg(
  hosts: { id: string; deviceId?: string }[],
  opts: { host?: string; deviceId?: string },
): { hostArg?: string } | { error: string } {
  if (opts.host) return { hostArg: opts.host };
  if (!opts.deviceId) return {};
  const owner = hosts.find((h) => h.deviceId === opts.deviceId);
  if (owner) return { hostArg: owner.id };
  if (hosts.some((h) => !h.deviceId)) return {};
  return { error: `device ${opts.deviceId} is not a cloud host registered on this machine (cast hosts ls); start it there directly` };
}

export function registerCloudCommand(program: Command): void {
  const cloud = program.command("cloud").description(commandGroup("cloud").description);
  registerCloudEnvAction(cloud);

  cloud
    .command("browser-sync <hostDeviceId>")
    .description("Carry this laptop's browser login into a cloud host's Chrome (the daemon runs this for a host's `cast browser sync`)")
    .option("--port <n>", "The host Chrome's loopback CDP port")
    .option("--origin <origin>", "The site origin to carry")
    .option("--all", "Carry every site")
    .option("--conversation <id>", "The requesting conversation (attribution only)")
    .action(async (hostDeviceId: string, o: { port?: string; origin?: string; all?: boolean; conversation?: string }) => {
      const { carryLoginsToHost, carrySummaryLine, parseBrowserSyncArgs } = await import("./browserSync.js");
      // The child validates exactly what the daemon validated: the same JSON
      // shape, the same parser. Nothing but the summary line goes to stdout,
      // and it holds counts — never a cookie.
      let outcome;
      try {
        const args = parseBrowserSyncArgs(JSON.stringify({
          host_device_id: hostDeviceId,
          cdp_port: o.port !== undefined ? Number(o.port) : undefined,
          origin: o.origin ?? null,
          all: !!o.all,
          ...(o.conversation ? { conversation_id: o.conversation } : {}),
        }));
        outcome = await carryLoginsToHost(args);
      } catch (err) {
        outcome = { ok: false as const, reason: (err as Error).message };
      }
      console.log(carrySummaryLine(outcome));
      process.exit(outcome.ok ? 0 : 1);
    });

  cloud
    .command("seed")
    .description("Show what a cloud session started from this checkout would carry to the host, and what it would leave behind")
    .option("--dry-run", "Report only; the default and only mode (a real seed travels with cast spawn --cloud)")
    .option("--json", "Machine-readable")
    .action(async (opts: { dryRun?: boolean; json?: boolean }) => {
      const path = await import("node:path");
      const { resolveSeedRoots } = await import("./prepare.js");
      const { planLaptopSeed, cloudCopyPlan } = await import("./transfer.js");
      const { manifestCopyEntries } = await import("../workspace/copyFiles.js");
      const { estimateUpload, fmtBytes } = await import("../run/client.js");
      const { seedCwd } = resolveSeedRoots(process.cwd());
      let seed: Awaited<ReturnType<typeof planLaptopSeed>>;
      try { seed = await planLaptopSeed(seedCwd); } catch (e) { console.error(`cast: ${(e as Error).message}`); process.exit(1); }
      if (!seed.snapshot) { console.error(`cast: ${seedCwd} has nothing to seed from`); process.exit(1); }
      const est = estimateUpload(seedCwd, seed.snapshot);
      const entries = manifestCopyEntries(seedCwd);
      const { files: copied, stays: left } = cloudCopyPlan(seedCwd, seed.skipped);
      const missing = entries.filter((e) => !/[*?[]/.test(e) && !fs.existsSync(path.join(seedCwd, e)));
      const report = { checkout: seedCwd, snapshot: seed.snapshot, base: seed.base, branch: seed.branch ?? null, dirty: !!seed.dirty, upload: est, copy: { files: copied, missing }, left_behind: left };
      if (opts.json) { console.log(JSON.stringify(report, null, 2)); return; }
      console.log(`checkout  ${seedCwd}${seed.branch ? ` on ${seed.branch}` : ""}`);
      console.log(`snapshot  ${seed.snapshot?.slice(0, 10)} on ${seed.base.slice(0, 10)}${seed.dirty ? ", with uncommitted work" : ", clean"}`);
      console.log(`upload    ${fmtBytes(est.bytes)} in ${est.objects} objects beyond origin`);
      for (const d of est.top) console.log(`          ${fmtBytes(d.bytes).padStart(9)}  ${d.dir}`);
      console.log(`copied    ${copied.length} setup file${copied.length === 1 ? "" : "s"} ([setup] copy and agent config)`);
      for (const f of copied.slice(0, 20)) console.log(`            ${f}`);
      if (copied.length > 20) console.log(`            and ${copied.length - 20} more`);
      if (missing.length) {
        console.log(`missing   ${missing.length} [setup] copy entr${missing.length === 1 ? "y" : "ies"} not on this machine, so the host will not have ${missing.length === 1 ? "it" : "them"}:`);
        for (const m of missing) console.log(`            ${m}`);
      }
      if (left.length) {
        console.log(`stays     ${left.length} path${left.length === 1 ? "" : "s"} left on this machine:`);
        for (const sk of left.slice(0, 15)) console.log(`            ${sk.path}  (${sk.reason}${sk.bytes ? `, ${fmtBytes(sk.bytes)}` : ""})`);
        if (left.length > 15) console.log(`            and ${left.length - 15} more`);
      }
    });

  cloud
    .command("wake <hostId>")
    .description("Boot a sleeping host (the daemon runs this when work is queued for it)")
    .action(async (hostId: string) => {
      const { ensureUp, resolveCloudHost, toRemoteHost } = await import("../browser/cloudHost.js");
      const { learnHostDeviceId } = await import("./prepare.js");
      const cloud = resolveCloudHost(hostId);
      const say = (m: string) => console.log(`  ${m}`);
      // One `::wake-phase` line per phase, read live by the daemon that runs
      // this (HostReports.run). Written synchronously: on macOS a pipe write
      // is async, and the blocking ssh probes that follow a phase would hold
      // its line back until they finish.
      const { writeSync } = await import("node:fs");
      const { wakePhaseLine } = await import("@codecast/shared/contracts");
      const phase = (p: Parameters<typeof wakePhaseLine>[0]) => { try { writeSync(1, `${wakePhaseLine(p)}\n`); } catch { /* stdout gone: nobody is watching */ } };
      const up = await ensureUp(cloud, say, phase);
      phase("daemon");
      const deviceId = await learnHostDeviceId(up, toRemoteHost(up));
      phase("home");
      // A freshly booted box gets the home steps too (each non-fatal): the
      // work queued for it may run before any laptop-side prepare happens.
      // Step 1 there is the agent logins push (remote/agentAuth.ts) and the
      // host tools check: this is the path daemon.wakeCloudDevice runs, so a
      // laptop-mediated wake refreshes the host's logins without a new
      // daemon command. Skipped when no daemon answered (unprovisioned box).
      // Tools are checked, not installed: the daemon caps this command at
      // six minutes, and installs belong to provisioning and `cast hosts tools`.
      const { readyHostHome } = await import("./prepare.js");
      const { summarizeHostTools } = await import("./hostTools.js");
      const home = await readyHostHome(toRemoteHost(up), { cloudId: up.id, onProgress: say, skipLogins: !deviceId, toolsInstall: false });
      // A host whose cast cannot take a session is reported here, not fatal: the wake
      // boots the box, and placements and moves refuse it themselves.
      console.log(JSON.stringify({
        host: up.id, address: up.address, device_id: deviceId ?? null,
        ...(home.castBehind ? { cast_behind: home.castBehind } : {}),
        logins_pushed: home.logins?.pushed ?? false,
        ...(home.logins && !home.logins.pushed && home.logins.reason ? { logins_reason: home.logins.reason } : {}),
        tools: home.tools ? summarizeHostTools(home.tools) : null,
      }));
    });

  cloud
    .command("mirror-run")
    .description("Run the local context mirror in a dedicated process")
    .action(async () => {
      const { runStandaloneMirror } = await import("./mirror/runner.js");
      await runStandaloneMirror();
    });

  // The receiving end of the home mirror (cloud/mirror): a laptop streams one
  // bundle over ssh stdin and this merges it into THIS home under the mirror
  // lock. `--into <dir>` is the workspace staging mode used by copyCloudFiles:
  // verbatim writes into the inputs dir, no lock, no stamp, no refresh.
  cloud
    .command("mirror-apply")
    .description("Apply a home-mirror bundle from stdin (run on the host by the laptop's push)")
    .option("--stdin", "Read the bundle from stdin (the only transport)")
    .option("--verify", "Verify the saved mirror against actual destination files")
    .option("--into <dir>", "Staging mode: write every file verbatim under this directory")
    .action(async (opts: { stdin?: boolean; into?: string; verify?: boolean }) => {
      const { parseMirrorBundle } = await import("./mirror/bundle.js");
      const { applyMirrorBundle, applyStagingBundle, readStamp, mirrorVerifyAnswer, withMirrorLock } = await import("./mirror/apply.js");
      const os = await import("node:os");
      if (opts.verify) {
        const stamp = await withMirrorLock(os.homedir(), async () => mirrorVerifyAnswer(os.homedir()));
        await writeStdout(JSON.stringify(stamp));
        return;
      }
      let bundle;
      try {
        bundle = await parseMirrorBundle(fs.createReadStream("", { fd: 0, autoClose: false }));
      } catch (err) {
        await writeStdout(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        process.exit(1);
      }
      if (opts.into) {
        const into = opts.into;
        if (!into.startsWith("/") || /[\x00-\x1f\x7f]/.test(into)) {
          await writeStdout(JSON.stringify({ error: "staging directory must be an absolute path" }));
          process.exit(1);
        }
        const r = applyStagingBundle(bundle, { into });
        await writeStdout(JSON.stringify(r));
        process.exit(r.errors.length ? 1 : 0);
      }
      const home = os.homedir();
      let configUserId: string | undefined;
      try {
        const cfg = JSON.parse(fs.readFileSync(`${home}/.codecast/config.json`, "utf-8"));
        configUserId = typeof cfg?.user_id === "string" && cfg.user_id ? cfg.user_id : undefined;
      } catch { /* unprovisioned */ }
      try {
        const result = await withMirrorLock(home, () =>
          applyMirrorBundle(bundle, { home, configUserId, previousStamp: readStamp(home) }),
        );
        await writeStdout(JSON.stringify(result));
        process.exit(result.refused ? 3 : result.errors.length || result.host_edited.length ? 1 : 0);
      } catch (err) {
        await writeStdout(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        process.exit(1);
      }
    });

  cloud
    .command("start <conversationId>")
    .description("Prepare the cloud host and place a parked conversation on it (run by the daemon for web spawns)")
    .option("--device <id>", "The host's codecast device id (default: the row's owner)")
    .option("--host <id>", "Registry host id (default: the one whose device id matches)")
    .option("--workspace <mode>", "isolated (own worktree on the host, default) or shared (the host's main checkout; claimed first, refused when in use or dirty)")
    .option("--from <source>", "What the worktree starts from: checkout (this machine's branch, HEAD and uncommitted changes; default) or origin-main")
    .option("--leave-out <paths>", "Comma-separated home-relative paths to add to cloud_mirror_exclude first (the answer to a context over the cap)")
    .action((conversationId: string, opts: { device?: string; host?: string; workspace?: string; from?: string; leaveOut?: string }) => reportContextTooLarge(async () => {
      if (opts.leaveOut) addCloudMirrorExcludes(opts.leaveOut.split(","));
      const refused = (await import("../servers/resolve.js")).refusalForOtherServer({ conversationId }, "cloud hosts");
      if (refused) { console.error(refused); process.exit(1); }
      const { client, token, api } = await convexClient();
      const target = await client.query(api.cloud.placementTarget, { api_token: token, conversation_id: conversationId });
      if (!target) {
        console.error(`conversation ${conversationId} not found`);
        process.exit(1);
      }
      const skip = cloudStartSkipReason(target);
      if (skip) {
        console.log(JSON.stringify({ placed: false, reason: skip }));
        process.exit(0);
      }
      const localPath = (target.git_root || target.project_path) as string;
      if (!fs.existsSync(localPath)) {
        console.error(`the conversation's project (${localPath}) is not on this machine — nothing to send to the host`);
        process.exit(1);
      }
      const { seedCwd, repoRoot } = resolveSeedRoots(localPath);
      const parkedDevice: string | undefined = opts.device ?? target.owner_device_id ?? undefined;
      // A device no registered host claims is refused, never handed to the
      // default host (cloudStartHostArg).
      const hostPick = cloudStartHostArg(readHosts(), { host: opts.host, deviceId: parkedDevice });
      if ("error" in hostPick) {
        console.error(hostPick.error);
        process.exit(1);
      }

      const { placementReporter, savePlacementTimings } = await import("./placementProgress.js");
      const progress = placementReporter(target.cloud_placement_token ?? undefined, (record) =>
        client.mutation(api.cloud.reportPlacementProgress, { api_token: token, conversation_id: conversationId, progress: record }), Date.now,
        (record) => savePlacementTimings(conversationId, record));
      const say = (m: string) => { console.log(`  ${m}`); progress.line(m); };
      const mode: CloudWorkspaceMode = normalizeCloudWorkspace(opts.workspace ?? target.cloud_workspace);
      // A shared checkout never seeds from a laptop tree: the host's main
      // checkout is moved to origin/main, whatever the row asked for.
      let startFrom: CloudStartFrom;
      try {
        startFrom = mode === "shared" ? "origin_main" : parseStartFrom(opts.from ?? target.cloud_start_from);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
      // Never seed a different repository than the row was created in: a
      // laptop whose checkout at that path points elsewhere sends nothing.
      const laptopOrigin = repoOrigin(repoRoot);
      // Every placement seeds the host from the repository's origin, so a
      // folder without one can never land: say so before waking the box.
      if (!laptopOrigin) {
        console.error(`${localPath} is not a git repository with an origin, and a cloud session starts from one: move this session to a laptop instead`);
        process.exit(1);
      }
      if (target.git_remote_url && laptopOrigin && !sameGitOrigin(target.git_remote_url, laptopOrigin)) {
        console.error(`the conversation's repo is ${target.git_remote_url} but ${repoRoot} points at ${laptopOrigin} — not seeding a different repository`);
        process.exit(1);
      }
      // A host out of memory would stall every step below until a timeout
      // fires minutes in: choose a host with room first. Only an isolated
      // worktree may go elsewhere; a shared placement is about that host's
      // checkout.
      const { chooseCloudHost, CloudHostFull, readRepoNeed } = await import("./hostHeadroom.js");
      const need = readRepoNeed(repoRoot);
      progress.step("host");
      const askedHost = hostPick.hostArg;
      progress.host(askedHost ?? "cloud host", parkedDevice);
      const stay = mode === "shared" ? undefined : placementStays(target.machine_default === true, startFrom, seedCwd, target.pool_picked === true);
      // A held machine (kept for its records, switched off) gives and takes no
      // session or checkout, this one included, so that is asked before a host is woken, once it is chosen
      // and once it is reached; the placement itself asks last.
      const refuseHeld = async (to: Array<string | undefined>) => {
        const why = await placementRefusal({ client, token, api }, conversationId, localDeviceId(), to);
        if (!why) return;
        progress.line(why);
        await progress.flush();
        console.error(`This session can't move: ${why}`);
        process.exit(1);
      };
      const devicesOf = (hostId: string) => hostDeviceIds({ client, token, api }, hostId, readHosts());
      await refuseHeld(askedHost ? await devicesOf(askedHost) : [parkedDevice]);
      // Autoscale (Settings > Machines) lets a full fleet wake or launch a
      // host; a shared checkout is about one host and never scales.
      // A backend from before pools names no members: every host stays open.
      const scopeOf = (t: any): PoolScope => ({ ...(t.eligible_hosts ? { eligible: new Set<string>(t.eligible_hosts) } : {}), otherPools: new Set<string>(t.other_pool_hosts ?? []) });
      const scope = scopeOf(target);
      const autoscale = mode === "shared" || stay ? undefined : await autoscalePlanFor(client, api, token, askedHost, scope);
      const pick = (within = scope, policy = autoscale) => chooseCloudHost(askedHost, say, {
        fallback: mode !== "shared", stay, autoscale: policy, need, ...within,
      });
      let chosen: ReturnType<typeof chooseCloudHost>;
      try {
        chosen = pick();
        if (chosen.launch) {
          const { withAutoscaleLock, launchAutoscaledHost } = await import("./autoscale.js");
          chosen = await withAutoscaleLock(async () => {
            // Another placement may have launched while this one waited: choose again.
            const live = await client.query(api.cloud.placementTarget, { api_token: token, conversation_id: conversationId });
            if (!live || live.cloud_placement_token !== target.cloud_placement_token ||
                live.routing_pool?.team !== target.routing_pool?.team || live.routing_pool?.name !== target.routing_pool?.name) {
              throw new Error("Placement changed while waiting for capacity");
            }
            const within = scopeOf(live);
            const policy = await autoscalePlanFor(client, api, token, askedHost, within);
            if (!policy) throw new Error("Autoscale is no longer available");
            const again = pick(within, policy);
            if (!again.launch) return again;
            progress.step("launch");
            progress.host(`new ${again.launch.size}`, undefined, { host_id: again.from!.id, ...(again.from!.deviceId ? { host_device_id: again.from!.deviceId } : {}), why: again.why ?? "no room" });
            const host = await launchAutoscaledHost(again.launch.like, again.launch.size, say);
            if (target.routing_pool) {
              if (!host.deviceId) throw new Error("New host has not registered yet");
              await client.mutation(api.cloud.setRoutingPool, { api_token: token, device_id: host.deviceId, pool: target.routing_pool });
            }
            return { host, moved: true, from: again.from, why: again.why };
          });
        }
      } catch (err) {
        if (err instanceof CloudHostFull) {
          progress.host(err.asked.id, err.asked.deviceId ?? parkedDevice);
          progress.noRoom(err.noRoom);
        }
        say(err instanceof Error ? err.message : String(err));
        await progress.flush();
        throw err;
      }
      if (chosen.small) say(`${chosen.host.id} is smaller than this repo needs (${chosen.small}): its typecheck and dev server will not run there`);
      const hostArg = chosen.host.id;
      // What was asked for and whether the start went elsewhere, so moves can be counted.
      const placedWhere = { asked: chosen.from?.id ?? askedHost ?? hostArg, moved: chosen.moved };
      const deviceId = chosen.moved ? chosen.host.deviceId : parkedDevice;
      progress.host(hostArg, chosen.host.deviceId, chosen.moved && chosen.from ? { host_id: chosen.from.id, ...(chosen.from.deviceId ? { host_device_id: chosen.from.deviceId } : {}), why: chosen.why ?? "no room" } : undefined);
      await refuseHeld([...await devicesOf(hostArg), chosen.host.deviceId]);
      // Which machine it is, by its own word, before anything is written there.
      const onReached = async (reached: string) => {
        if (deviceId && deviceId !== reached) {
          console.error(`the row is parked on device ${deviceId.slice(0, 8)} but host ${hostArg} is device ${reached.slice(0, 8)}`);
          process.exit(1);
        }
        await refuseHeld([...await devicesOf(hostArg), reached]);
      };
      // Every step below reports as it begins; a throw lands its message as
      // the last log line before the daemon records the failure.
      const onStep = (step: Parameters<typeof progress.step>[0]) => progress.step(step);
      try {
        const expectToken = target.cloud_placement_token ?? undefined;
        const launch = {
          model: launchModelKey(target.model, target.agent_type),
          effort: target.effort ?? undefined,
          cc_account: target.cc_account ?? undefined,
        };
        // `path` is the whole answer to "can this host push", because the key
        // is only one of the credentials that can: a host whose App token
        // answers pushes with read/write both false on the key.
        const gitAccess = (prepared: Awaited<ReturnType<typeof wakeCloudHost>>) => {
          const git = prepared.git;
          if (!git) return null;
          const { path } = hostAccessPath(git.access, git.app, prepared.cloud.forwardAgent === true);
          return {
            read: git.access.read,
            write: git.access.write,
            readonly: git.access.readonly === true,
            path,
            ...(git.app ? { app: { origin: git.app.origin, read: git.app.read, write: git.app.write } } : {}),
          };
        };

        if (mode === "shared") {
          // Claim BEFORE touching the checkout: the wake and the home steps
          // mutate nothing in the repo, so a refused claim (another session
          // holds the checkout; the row was re-parked) leaves the host as it
          // was. A throw here prints the server's message and exits 1 — the
          // daemon stamps it on the row as session_error, which by the
          // occupancy rule frees the checkout for the next claimant.
          const prepared = await wakeCloudHost({ hostArg, onReached, seedCwd, repoRoot, startFrom, onProgress: say, onStep, session: conversationId });
          await refuseHeld([prepared.deviceId]);
          const claim = await client.mutation(api.cloud.claimSharedCheckout, {
            api_token: token, conversation_id: conversationId, device_id: prepared.deviceId,
            project_path: prepared.repoPath, expect_token: expectToken,
          });
          if (claim.claimed === false) {
            console.log(JSON.stringify({ placed: false, reason: claim.reason, workspace: mode }));
            process.exit(0);
          }
          say(`claimed the host checkout ${prepared.repoPath} for this session`);
          onStep("checkout");
          refreshCloudCheckout(prepared, { moveHead: true }, say);
          await waitForDeviceOnline(client, api, token, prepared.deviceId, say);
          const branch = `codecast/${freshWorktreeName()}`;
          await refuseHeld([prepared.deviceId]);
          onStep("worktree");
          say(`preparing the host checkout on ${branch} (cast ws root: ports, secret files, install)`);
          const ws = await acquireRemoteRootCheckout(prepared.host, prepared.repoPath, prepared.seedCwd, branch, { onProgress: say });
          const seed = await seedForHost(prepared, { startFrom: "origin_main" });
          onStep("start");
          const r = await client.mutation(api.cloud.placeConversation, {
            api_token: token, conversation_id: conversationId, device_id: prepared.deviceId,
            project_path: ws.path, git_root: ws.path, worktree_branch: ws.branch,
            cloud_workspace: "shared", start: true, ...launch, expect_token: expectToken, seed: seedPlacementArg(seed),
          });
          if (r.placed === false) {
            // The root stays as prepared: nothing of this session's is in it yet.
            say(`the row was ${r.reason === "superseded" ? "re-parked" : "re-pointed"} while the host was being prepared — the checkout is left on ${ws.branch}`);
            console.log(JSON.stringify({ placed: false, reason: r.reason, workspace: mode, checkout: ws }));
            process.exit(0);
          }
          console.log(JSON.stringify({
            placed: true, device_id: prepared.deviceId, host: prepared.cloud.id, ...placedWhere, workspace: mode, checkout: ws, command_id: r.command_id ?? null,
            seed: seedPlacementArg(seed),
            git_access: gitAccess(prepared),
          }));
          return;
        }

        const prepared = await prepareCloudHost({ hostArg, onReached, seedCwd, repoRoot, startFrom, onProgress: say, onStep, session: conversationId });
        await waitForDeviceOnline(client, api, token, prepared.deviceId, say);
        await refuseHeld([prepared.deviceId]);
        onStep("seed");
        const seed = await seedForHost(prepared, { startFrom });
        if (seed.reason) say(`starting from origin/main: ${seed.reason}`);
        else say(seed.source === "checkout" ? `seeding from ${seed.branch ?? "detached HEAD"} @ ${seed.base.slice(0, 8)}${seed.dirty ? " with uncommitted changes" : ""}` : `starting from origin/main @ ${seed.base.slice(0, 8)}`);
        const name = target.worktree_name || freshWorktreeName();
        await refuseHeld([prepared.deviceId]);
        onStep("worktree");
        say(`acquiring worktree ${name} on the host (install runs there)`);
        const ws = await acquireRemoteWorkspace(prepared.host, prepared.repoPath, name, prepared.seedCwd, seed, { onProgress: say, moved: chosen.moved });
        onStep("start");
        const r = await client.mutation(api.cloud.placeConversation, {
          api_token: token,
          conversation_id: conversationId,
          device_id: prepared.deviceId,
          project_path: ws.path,
          git_root: ws.path,
          worktree_name: ws.name,
          worktree_branch: ws.branch,
          worktree_path: ws.path,
          cloud_workspace: "isolated",
          seed: seedPlacementArg(ws.seed),
          start: true,
          ...launch,
          // Fenced placement: the token the park stamped. A row re-pointed or
          // re-parked while the ssh ran is refused. The worktree goes only when
          // this start made it under a name it made up, and the host's own
          // destroy guard agrees (releaseRemoteWorkspace); otherwise it stays and
          // is named.
          expect_token: expectToken,
        });
        if (r.placed === false) {
          say(`the row was ${r.reason === "superseded" ? "re-parked" : "re-pointed"} while the host was being prepared`);
          const drop = releaseRemoteWorkspace(prepared.host, prepared.repoPath, ws, { nameMadeHere: !target.worktree_name });
          say(releaseLine(drop, ws, prepared.cloud.id));
          console.log(JSON.stringify({ placed: false, reason: r.reason, workspace: mode, worktree: ws.name, removed: drop.removed, ...(drop.kept ? { kept: drop.kept } : {}) }));
          process.exit(0);
        }
        console.log(JSON.stringify({
          placed: true, device_id: prepared.deviceId, host: prepared.cloud.id, ...placedWhere, workspace: mode, worktree: ws, command_id: r.command_id ?? null,
          seed: seedPlacementArg(ws.seed),
          // What the host's own key can do against the origin, so the daemon's
          // [CLOUD] placed line says whether pushes from there will work.
          git_access: gitAccess(prepared),
        }));
      } catch (err) {
        say(`failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      } finally {
        await progress.flush();
      }
    }));
}

/** The machines a session may be placed on, and those of pools it is not in (convex placementScope). */
type PoolScope = { eligible?: ReadonlySet<string>; otherPools: ReadonlySet<string> };

/**
 * The autoscale plan a placement runs under: the user's policy whose template
 * is the asked host, else any policy that is on. Its template must be a host
 * this laptop manages (its registry holds the key that launches a copy). An
 * older backend without the query means no autoscale.
 */
async function autoscalePlanFor(client: any, api: any, token: string, askedHost: string | undefined, scope: PoolScope): Promise<import("./hostHeadroom.js").AutoscalePlan | undefined> {
  let policies: Array<{ device_id: string; max_extra: number; size: string }> = [];
  try { policies = await client.query(api.cloud.autoscalePolicies, { api_token: token }); } catch { return undefined; }
  const { policiesInScope } = await import("./hostHeadroom.js");
  const plans = policiesInScope(policies, scope).flatMap((p) => {
    const template = hostForDevice(p.device_id);
    return template ? [{ template, maxExtra: p.max_extra, size: p.size }] : [];
  });
  return plans.find((p) => p.template.id === askedHost) ?? plans[0];
}

/**
 * A context over the cap is a question for the human, not a dead end: print
 * the files that would have to stay behind as one JSON line (the daemon hands
 * it to cloud.reportPlacementFailure, the session banner asks), then fail.
 * Past CLOUD_LEAVE_OUT_MAX files there is no offer to make: the error text
 * alone reaches the row.
 */
async function reportContextTooLarge(run: () => Promise<void>): Promise<void> {
  try { await run(); } catch (err) {
    const tooLarge = findContextTooLarge(err);
    if (tooLarge && tooLarge.files.length <= CLOUD_LEAVE_OUT_MAX) await writeStdout(JSON.stringify({ context_too_large: { total_bytes: tooLarge.totalBytes, cap_bytes: tooLarge.capBytes, files: tooLarge.files } }) + "\n");
    throw err;
  }
}
