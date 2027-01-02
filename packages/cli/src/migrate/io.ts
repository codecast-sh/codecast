/**
 * The runner's real world: Convex over the CLI's api token, the cloud-host
 * registry + SSH transport the single-session move already uses, and git.
 * Everything runner.ts sequences goes through here; nothing here decides
 * order.
 */

import { hooklessAdd, writeNewTreeStarters } from "../workspace/starter.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "../proc.js";
import { isWriteConflict } from "../cliHttp.js";
import { type CloudHost } from "../browser/cloudHost.js";
import { deviceId as localDeviceId } from "../remote/device.js";
import {
  convexClient,
  describeBackSync,
  describeVerification,
  FOLDER_COPY_VERIFICATION,
  moveNotice,
  readMoves,
  sendMoveNotice,
  writeMoves,
} from "../remote/cli.js";
import {
  ensureRemoteClaudeReady,
  gitEnv,
  gitSshUrl,
  gitRootOf,
  isHomeFolder,
  isWorktree,
  pullSession,
  pushSession,
  refreshRemoteCredential,
  remoteHome,
  shq,
  ssh,
  type MoveResult,
  type RemoteHost,
} from "../remote/session-move.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import type { BeginResult, RunnerIo, Say, TransferResult } from "./runner.js";
import { sessionFootprint, type Footprint } from "./footprint.js";
import { withReservation } from "../remote/recordsHost.js";
import { makeWorktreesDir } from "../workspace/worktreesDir.js";
import { hostLoginGap, hostResolver, hostRoom } from "./hosts.js";
import { rehearsalNotice, rehearseMove } from "./rehearse.js";
import { HostCastBehind } from "../hosts/installRelease.js";

type Facts = Extract<BeginResult, { ok: true }>;

function stamp(): string {
  return new Date().toISOString().slice(11, 19);
}

/** The move a pull home undoes: where the session is now, with what the move out recorded about the files. */
export function moveHome(now: Pick<MoveResult, "sessionId" | "localCwd" | "remoteCwd" | "remoteRoot" | "remoteProjectDir">, recorded: MoveResult | undefined): MoveResult {
  return {
    ...now,
    pushedHead: recorded?.pushedHead ?? recorded?.verification?.remoteHead ?? undefined,
    ...(recorded?.brought ? { brought: recorded.brought } : {}),
    // Files that never left: the pull must not delete them for being absent there.
    ...(recorded?.left ? { left: recorded.left } : {}),
  };
}

/** What a move left on this machine, for the batch row; empty when nothing. */
function leftNote(move: MoveResult): string {
  const left = [...(move.left ?? []), ...(move.brought ?? []).flatMap((b) => b.left ?? [])];
  return left.length ? `left on the source machine: ${left.join(", ")}` : "";
}

/** Two origins name the same repository: ignore protocol, user, .git and case. */
export function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (s: string) =>
    s
      .trim()
      .replace(/^[a-z+]+:\/\//i, "")
      .replace(/^[^@/]+@/, "")
      .replace(/:(?=[^/])/, "/")
      .replace(/\.git\/?$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();
  if (!a || !b) return false;
  return norm(a) === norm(b);
}

/**
 * Where a session coming back from the cloud lands on this machine.
 *
 *  1. The path it left from, when this machine pushed it (remote-moves.json).
 *  2. Else a local checkout of the same repository — matched by origin URL,
 *     then by directory name — with the session's worktree under it:
 *       <root>/.codecast/worktrees/<name>   (a codecast worktree)
 *       <root>                              (the session ran in the main checkout)
 *
 * A session that ran in a subfolder of its repository (`remoteRoot` is the
 * repository's top) lands in the same subfolder here. Among checkouts with the
 * same origin, the one with the repository's own folder name is preferred.
 *
 * A host folder that is in no git repository (`remoteRoot` unset: a few
 * loose files the config mirror left, say) names no repository to match, so it
 * lands in the folder at the same place under this machine's home when one
 * exists. The host's home folder itself lands in this machine's home.
 *
 * Returns the path and, when it must be created, the local repo root to
 * create it in. Pure over its inputs so the rule is testable.
 */
export function resolveLocalDestination(opts: {
  sessionId: string;
  remoteCwd: string;
  remoteRoot?: string;
  remoteOrigin: string | null;
  worktreeName: string | null;
  recordedLocalCwd: string | null;
  localRoots: string[];
  /** A git call per folder, and ~/src can hold hundreds: asked of the folder with the repository's own name first, of the rest only when that is not it. */
  originOf: (root: string) => string | null;
  exists: (p: string) => boolean;
  homes?: { remote: string; local: string };
}): { localCwd: string; worktree?: string; createIn?: string } {
  if (opts.recordedLocalCwd && opts.exists(opts.recordedLocalCwd)) return { localCwd: opts.recordedLocalCwd };
  // A session that ran in the host's home folder itself (a role session with no
  // repository) runs in this machine's home: the folder names no repository.
  if (!opts.remoteRoot && opts.homes && isHomeFolder(opts.remoteCwd, opts.homes.remote)) return { localCwd: opts.homes.local };
  if (!opts.remoteRoot && opts.homes && opts.remoteCwd.startsWith(`${opts.homes.remote}/`)) {
    const same = path.join(opts.homes.local, opts.remoteCwd.slice(opts.homes.remote.length + 1));
    if (opts.exists(same)) return { localCwd: same };
  }
  const top = opts.remoteRoot && opts.remoteCwd.startsWith(`${opts.remoteRoot}/`) ? opts.remoteRoot : opts.remoteCwd;
  const sub = top === opts.remoteCwd ? "" : opts.remoteCwd.slice(top.length + 1);
  const remoteBase = path.posix.basename(top);
  const wtMatch = /^(.*)\/\.codecast\/worktrees\/([^/]+)$/.exec(top);
  const remoteRepoBase = wtMatch ? path.posix.basename(wtMatch[1]) : remoteBase;
  const named = (r: string) => path.basename(r) === remoteRepoBase;
  const byName = opts.localRoots.filter(named);
  const byOrigin = opts.remoteOrigin
    ? [...byName, ...opts.localRoots.filter((r) => !named(r))].find((r) => sameOrigin(opts.originOf(r), opts.remoteOrigin))
    : undefined;
  const root = byOrigin ?? byName[0];
  if (!root) {
    throw new Error(
      `no local checkout of ${opts.remoteOrigin ?? remoteRepoBase} on this machine — clone it into a synced project root, then retry`,
    );
  }
  // The session ran in the main checkout on the host (a repo pushed whole by
  // `cast remote move`, or a cloud session placed on the host's main clone).
  if (!wtMatch && path.basename(root) === remoteBase) return { localCwd: path.join(root, sub) };
  const name = opts.worktreeName || (wtMatch ? wtMatch[2] : remoteBase);
  const worktree = path.join(root, ".codecast", "worktrees", name);
  return opts.exists(worktree) ? { localCwd: path.join(worktree, sub) } : { localCwd: path.join(worktree, sub), ...(sub ? { worktree } : {}), createIn: root };
}

/**
 * The connection dropped before an answer came back (a laptop's wifi blinking,
 * a socket reset mid-request). Whether the write landed is unknown, so only an
 * idempotent call may be sent again.
 */
function isTransientNetworkError(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string }; message?: string } | null;
  const code = e?.cause?.code ?? e?.code;
  if (code && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ConnectionClosed|ConnectionRefused)$/.test(code)) return true;
  return /ECONNRESET|socket connection was closed unexpectedly|fetch failed|network (?:error|connection was lost)/i.test(e?.message ?? String(err));
}

export function createRunnerIo(batchId: string, opts: { out?: (line: string) => void } = {}): RunnerIo & { ready(): Promise<void> } {
  const out = opts.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const log = (line: string) => out(`[${stamp()}] ${line}`);
  let client: any;
  let token = "";
  let api: any;
  const credentialRefreshed = new Set<string>();
  // The host-home steps (host setup, tools, logins, mirror, the host's cast) once per host and repo a batch moves into.
  const homeReady = new Set<string>();
  const myDeviceId = localDeviceId();

  const ready = async () => {
    const c = await convexClient();
    client = c.client;
    token = c.token;
    api = c.api;
  };

  const listDevices = async (): Promise<any[]> => client.query(api.devices.listDevices, { api_token: token });

  const resolveHost = hostResolver(log, (deviceId) => io.deviceOnline(deviceId));
  const hosts = new Map<string, { cloud: CloudHost; host: RemoteHost }>();
  const prepareHost = async (deviceId: string) => {
    const entry = await resolveHost(deviceId);
    hosts.set(deviceId, entry);
    return entry;
  };
  // Hosts whose cast was found able to take a session (hostCastGap) in this batch.
  const castReady = new Set<string>();
  // Each session's footprint, read once by the rehearsal and used again for the host's tools.
  const footprints = new Map<string, Footprint>();

  // Every runner write lands on rows the user's message traffic also writes
  // (the per-user sync head), and under a busy fleet Convex gives up on the
  // conflict. A conflicted write rolled back whole, so trying it again is safe;
  // failing the move for it left a transferred session stranded.
  const mutate = async (ref: any, args: Record<string, unknown>): Promise<any> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.mutation(ref, args);
      } catch (err) {
        const network = isTransientNetworkError(err);
        if (attempt >= 5 || !(network || isWriteConflict(err))) throw err;
        await new Promise((r) => setTimeout(r, (network ? 2_000 : 500) * 2 ** attempt));
      }
    }
  };

  const io: RunnerIo & { ready(): Promise<void> } = {
    ready,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
    deviceId: () => myDeviceId,

    loadBatch: () => client.query(api.sessionMigrations.runnerBatch, { api_token: token, batch_id: batchId, device_id: myDeviceId }),
    begin: (migrationId) => mutate(api.sessionMigrations.beginSession, { api_token: token, migration_id: migrationId, device_id: myDeviceId, rereads_wait: true }),
    facts: (migrationId) => client.query(api.sessionMigrations.sessionFacts, { api_token: token, migration_id: migrationId }),
    hold: async (migrationId) => (await client.query(api.sessionMigrations.sessionFacts, { api_token: token, migration_id: migrationId }))?.held ?? null,
    report: async (migrationId, patch) => {
      await mutate(api.sessionMigrations.reportSession, { api_token: token, migration_id: migrationId, ...patch });
    },
    enqueueQuiesce: (migrationId, mode) => mutate(api.sessionMigrations.enqueueQuiesce, { api_token: token, migration_id: migrationId, mode }),
    commandStatus: (commandId) => client.query(api.sessionMigrations.commandStatus, { api_token: token, command_id: commandId }),
    finish: (migrationId, args) => mutate(api.sessionMigrations.finishSession, { api_token: token, migration_id: migrationId, ...args }),
    resumeWithoutSource: (migrationId, reason) => mutate(api.sessionMigrationResume.resumeWithoutSource, { api_token: token, migration_id: migrationId, reason }),
    confirm: (migrationId, ok, detail) => mutate(api.sessionMigrations.confirmSession, { api_token: token, migration_id: migrationId, ok, ...(detail ?? {}) }),
    fail: async (migrationId, error, cancelled, restore) => {
      await mutate(api.sessionMigrations.failSession, { api_token: token, migration_id: migrationId, error, ...(cancelled ? { cancelled: true } : {}), ...(restore ? { restore: true } : {}) });
    },
    sendNotice: (conversationId, text) => sendMoveNotice(client, api, token, conversationId, text),
    deviceOnline: async (deviceId) => {
      const devices = await listDevices();
      return !!devices.find((d: any) => d.device_id === deviceId)?.online;
    },

    prepareHost: async (deviceId) => { await prepareHost(deviceId); },
    hostLoginGap: (deviceId) => hostLoginGap(async () => (await prepareHost(deviceId)).host),
    hostCastGap: async (deviceId, session) => {
      if (castReady.has(deviceId)) return null;
      const { cloud, host } = await prepareHost(deviceId);
      const { readyHostCast } = await import("../cloud/prepare.js");
      try {
        await readyHostCast(await withReservation(host), cloud.id, (m) => log(`  ${m}`), { session });
      } catch (err) {
        if (err instanceof HostCastBehind) return err.message;
        throw err;
      }
      castReady.add(deviceId);
      return null;
    },

    hostRoom: async (deviceId, facts) => hostRoom((await prepareHost(deviceId)).cloud, facts.git_root ?? facts.project_path ?? undefined),

    rehearse: async (facts: Facts, bring) => {
      const { cloud, host } = await prepareHost(facts.to_device_id);
      return rehearseMove(facts.session_id, {
        host, cloud, destinationId: facts.to_device_id, bring,
        footprint: (jsonl, root) => { const fp = sessionFootprint(jsonl, root); footprints.set(facts.session_id, fp); return fp; },
      });
    },

    transferToCloud: async (facts: Facts, o) => {
      const { cloud, host } = await prepareHost(facts.to_device_id);
      // The move merges into the host's checkout of the repository, beside
      // whatever sessions already work there (gitPushWorktree).
      const move = await pushSession(facts.session_id, host, { skipTree: o.skipTree, pushedHead: o.pushedHead, bring: o.bring });
      for (const b of move.brought ?? []) log(`  brought ${b.local} → ${b.remote}${b.error ? ` FAILED: ${b.error}` : ""}`);
      // Resuming on a tree that is not this session's (a stale checkout, a push
      // that never landed) hands over the conversation without its work.
      if (move.verification && !move.verification.headsMatch) {
        throw new Error(`the host checkout ${move.remoteCwd} is at ${move.verification.remoteHead?.slice(0, 8) ?? "an unknown commit"}, not this session's ${move.verification.localHead.slice(0, 8)}; nothing was handed over`);
      }
      await o.say?.("setting up tools and logins");
      ensureRemoteClaudeReady(host, move.remoteCwd);
      // A moved checkout must run its tools where it lands, not just hold the
      // files: the host's declared setup, then the checkout's own (install).
      let readiness: string | undefined;
      if (!o.skipTree) {
        // The host's home steps run for a folder moved as files too: its tools
        // and logins are what the session needs, whatever carried its files.
        const localRoot = gitRootOf(move.localCwd);
        const repoPath = move.remoteRoot ?? move.remoteCwd;
        const key = `${facts.to_device_id}:${repoPath}`;
        if (!homeReady.has(key)) {
          homeReady.add(key);
          try {
            const { readyHostHome } = await import("../cloud/prepare.js");
            const used = footprints.get(facts.session_id)?.tools ?? [];
            // The git step already ran in pushSession, with the moved repo in hand.
            await readyHostHome(host, {
              localGitRoot: localRoot, repoPath, cloudId: cloud.id, session: facts.session_id, skipGit: true, onProgress: (m) => log(`  ${m}`),
              extraTools: used.map((t) => ({ tool: t.tool, referenced_by: "this session ran it", ...(t.install ? { install: t.install } : {}) })),
            });
          } catch (err) {
            log(`  host home steps failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      if (move.remoteRoot && !o.skipTree) {
        const { readyMovedCheckout } = await import("../cloud/prepare.js");
        await o.say?.("installing the project's dependencies");
        readiness = readyMovedCheckout(host, move.remoteRoot);
        log(`  ${readiness}`);
      }
      if (!credentialRefreshed.has(facts.to_device_id)) {
        refreshRemoteCredential(await withReservation(host));
        credentialRefreshed.add(facts.to_device_id);
      }
      const moves = readMoves();
      moves[facts.session_id] = move;
      writeMoves(moves);
      return {
        pushedHead: move.pushedHead,
        destinationPath: move.remoteCwd,
        gitRoot: move.remoteRoot,
        sourcePath: `${move.localCwd}`,
        verification: [describeVerification(move.verification), readiness, leftNote(move)].filter(Boolean).join("; "),
        localCwd: move.localCwd,
        ...(move.brought ? { brought: move.brought } : {}),
      };
    },

    transferToLocal: async (facts: Facts, opts: { leaveFiles?: boolean; say?: Say } = {}) => {
      if (!facts.owner_device_id) throw new Error("the session has no owner device to pull from");
      const { host } = await prepareHost(facts.owner_device_id);
      // A path outside the host's home is not where the session runs there (a
      // stale copy of the transcript on this machine once rewrote it to this
      // folder); this machine's own record of where it put the session wins then.
      const recorded = readMoves()[facts.session_id]?.remoteCwd;
      const hostHome = remoteHome(host);
      const remoteCwd = (facts.project_path && isHomeFolder(facts.project_path, hostHome)) || facts.project_path?.startsWith(`${hostHome}/`) || !recorded ? facts.project_path : recorded;
      if (!remoteCwd || !remoteCwd.startsWith("/")) throw new Error(`the session's path on the host is unknown (${remoteCwd ?? "none"})`);
      const remoteProjectDir = path.posix.join(remoteHome(host), ".claude", "projects", claudeProjectDirName(remoteCwd));
      let remoteOrigin: string | null = null;
      let remoteBranch: string | null = null;
      let remoteRoot: string | undefined;
      let probedHost = false;
      try {
        remoteOrigin = ssh(host, `git -C ${shq(remoteCwd)} remote get-url origin 2>/dev/null || true`).trim() || null;
        remoteBranch = ssh(host, `git -C ${shq(remoteCwd)} rev-parse --abbrev-ref HEAD 2>/dev/null || true`).trim() || null;
        remoteRoot = ssh(host, `git -C ${shq(remoteCwd)} rev-parse --show-toplevel 2>/dev/null || true`).trim() || undefined;
        probedHost = true;
      } catch { /* not a repo on the host: rsync fallback below */ }
      const me = (await listDevices()).find((d: any) => d.device_id === myDeviceId);
      const roots: string[] = Array.isArray(me?.local_project_roots) ? me.local_project_roots : [];
      const dest = resolveLocalDestination({
        sessionId: facts.session_id,
        remoteCwd,
        remoteRoot,
        remoteOrigin,
        worktreeName: facts.worktree_name,
        recordedLocalCwd: readMoves()[facts.session_id]?.localCwd ?? null,
        localRoots: roots.filter((r) => fs.existsSync(r)),
        originOf: (root) => {
          try { return execFileSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf-8", stdio: "pipe" }).trim() || null; } catch { return null; }
        },
        exists: (p) => fs.existsSync(p),
        homes: { remote: remoteHome(host), local: os.homedir() },
      });
      if (dest.createIn) {
        if (!remoteBranch || remoteBranch === "HEAD") throw new Error("the session's worktree on the host is not on a branch; check it out there first");
        log(`  creating local worktree ${dest.localCwd} on ${remoteBranch} from the host`);
        const ref = `refs/codecast/migrate/${remoteBranch}`;
        execFileSync("git", ["-C", dest.createIn, "fetch", "--force", gitSshUrl(host, remoteRoot ?? remoteCwd), `+refs/heads/${remoteBranch}:${ref}`], { env: gitEnv(host), stdio: "pipe" });
        const worktree = dest.worktree ?? dest.localCwd;
        makeWorktreesDir(dest.createIn);
        const noHooks = hooklessAdd(dest.createIn, ref);
        try {
          execFileSync("git", ["-C", dest.createIn, ...noHooks, "worktree", "add", "-B", remoteBranch, worktree, ref], { stdio: "pipe" });
        } catch {
          // The branch is checked out elsewhere locally: detach at the same commit.
          execFileSync("git", ["-C", dest.createIn, ...noHooks, "worktree", "add", "--detach", worktree, ref], { stdio: "pipe" });
        }
        const report = writeNewTreeStarters(worktree, dest.createIn);
        const made = [...report.written, ...report.replaced];
        if (made.length) log(`  starter files written: ${made.join(", ")}`);
      }
      const move = moveHome({ sessionId: facts.session_id, localCwd: dest.localCwd, remoteCwd, remoteRoot, remoteProjectDir }, readMoves()[facts.session_id]);
      const { checkoutAloneProbe } = await import("../cloud/prepare.js");
      const pulled = await pullSession(facts.session_id, host, move, { leaveFiles: opts.leaveFiles, say: opts.say, hostFolderInRepo: probedHost ? !!remoteRoot : undefined, aloneInCheckout: checkoutAloneProbe(client, api, token, facts.owner_device_id, facts.conversation_id) });
      if (!pulled.ff) throw new Error(`CONFLICT: ${pulled.reason}`);
      let verification = FOLDER_COPY_VERIFICATION;
      let gitRoot: string | undefined;
      if (isWorktree(dest.localCwd)) {
        verification = describeBackSync(pulled);
        try { gitRoot = execFileSync("git", ["-C", dest.localCwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: "pipe" }).trim() || undefined; } catch { /* leave unset */ }
      }
      return { destinationPath: dest.localCwd, gitRoot, sourcePath: remoteCwd, verification };
    },

    notice: (facts: Facts, transfer: TransferResult, outsideOnSource, rehearsal) => {
      const entry = hosts.get(facts.direction === "to_cloud" ? facts.to_device_id : (facts.owner_device_id ?? ""));
      const hostName = entry ? `${entry.host.user}@${entry.host.address}` : null;
      return moveNotice({
        destination: facts.direction === "to_cloud" ? (hostName ?? facts.to_label ?? "the cloud host") : `${os.hostname()} (back on a local machine)`,
        newCwd: transfer.destinationPath,
        oldCwd: facts.direction === "to_cloud" ? `${transfer.sourcePath} on ${os.hostname()}` : `${transfer.sourcePath} on ${hostName ?? facts.owner_label ?? "the cloud host"}`,
        verification: transfer.verification,
        outsideOnSource,
        brought: transfer.brought,
        missingHere: rehearsal ? rehearsalNotice(rehearsal) : undefined,
      });
    },
  };
  return io;
}
