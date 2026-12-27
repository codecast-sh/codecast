/**
 * `cast hosts` — the remote machines codecast can run on.
 *
 * The group started life under `cast browser` because a remote Chrome was the
 * first thing anyone put on a cloud box. It is no longer only that: the same
 * instance runs a codecast daemon, holds git worktrees and hosts sessions
 * moved there from a laptop. So the builder lives here and is mounted twice —
 * at the top level as `cast hosts`, and under `cast browser hosts`, which
 * keeps every documented command working. One implementation, two names.
 *
 * `ls` answers the question a person actually has when they think about these
 * machines: what is running on it, and what is it costing me. That means one
 * block per host with its state, its codecast device, its live sessions, its
 * worktrees and a price estimate. Each of those comes from a different system
 * (AWS, Convex, SSH), so every one of them is fetched behind its own guard:
 * a field that cannot be read prints "unknown (reason)" and the rest of the
 * block still prints. A sleeping host, a missing aws CLI and an expired token
 * are all ordinary states here, not failures.
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Option, type Command } from "commander";
import { fmt, icons } from "../colors.js";
import { formatAgeShort } from "../publishCommand.js";
import {
  connectedRemoteHost, dialRemoteHost, ensureUp, inspectHost, isEc2Host, patchHost, probedRemoteHost, readHosts, stopHost, toRemoteHost, upsertHost,
  type CloudHost, type HostState,
} from "../browser/cloudHost.js";
import { AGENT_BRIDGE_MIN_WATCHDOG } from "../cloud/agentBridge.js";
import { registerHostRmCommand } from "./rmCommand.js";
import { EC2_HOURLY_USD } from "./providers/aws.js";
import { displayRefusal, hostHasSystemd, hostProvider, isMacHost } from "./providers/registry.js";
import { normalizeReachFolder, reachHostRefusal, reachLine, readReachStatus, type ReachFolder, type ReachStatus } from "../cloud/reach.js";
import { ACCOUNT_KEY_URL, cwdGitRoot, deployKeyUrl, grantAccountKey, grantDeployKey, hostAccessPath, repoOrigin, type HostAccessPath, type HostGitState } from "../cloud/hostGit.js";
import { hostToolsDetailLines, parseHostToolsStamp, summarizeHostTools, type HostToolsReport } from "../cloud/hostTools.js";
import { parseHostMcpOverrides } from "../cloud/hostMcpOverrides.js";
import { deviceId } from "../remote/device.js";
import { ssh, sshDestination, sshIdentity, sshShell, type RemoteHost } from "../remote/session-move.js";
import { describeHostLogins, keptLoginNote } from "../remote/agentAuth.js";
import { withReservation, writesRefused } from "../remote/recordsHost.js";
import { syncChoice } from "./syncChoice.js";
import { ROOT_WORKSPACE_NAME, type AgentLoginsReport } from "../cloud/prepare.js";
import { DANGLING_SEED_REFS_SCRIPT } from "../cloud/transfer.js";
import { FIND_CAST_SH } from "../cloud/ghWrapper.js";
import { resolveCastInvocation } from "../castInvocation.js";
import { CLOUD_AUTOSCALE_DEFAULT_SIZE, CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES, CLOUD_HOST_OFFERED_SIZES, cliErrorMessage, cloudSeedLabel } from "@codecast/shared/contracts";
import { commandGroup } from "../commandGroupLookup.js";
import { commandTree, unknownCommandNextStep } from "../commandSuggestion.js";
import { registerHostKeepaliveCommand } from "../cloud/keepalive.js";
import { CONFIRM_FLAG, CONFIRM_HELP, provisionedLogin, updatesOffRefusal } from "./updateGuard.js";
import { checkIdleMinutes, provisionArgv, registerHostCreateCommand } from "./create.js";
import { hostRunLimit, runLimitText, type RunLimit } from "./namespaceCli.js";
import { registerHostResizeCommand } from "./resize.js";
import { registerHostTeamCommand } from "./team.js";
import { registerHostLoginsCommand } from "./logins.js";
import type { MacDesktop } from "./macLogin.js";
import type { MacDaemon } from "./provisionMac.js";
import { remoteExec } from "../browser/remote.js";
import { SHARED_HOST_MARKER } from "../remote/sharedHostGuard.js";

const OK = fmt.success(icons.check);

function die(msg: string, hint?: string): never {
  console.error(`${fmt.error(icons.cross)} ${msg}`);
  if (hint) console.error(`  ${fmt.muted(hint)}`);
  process.exit(1);
}

// --------------------------------------------------------------------------
// Cost
// --------------------------------------------------------------------------

/**
 * Report a host as soon as provisioning learns its device: the server prepares
 * (rather than plainly starts) launches only on a host some laptop reports on,
 * and the daemon's own pass may be 15 minutes away. Best effort; that pass
 * reports it anyway.
 */
async function reportHostNow(id: string): Promise<void> {
  const h = readHosts().find((entry) => entry.id === id);
  if (!h?.deviceId) return;
  try {
    const { buildCloudHostReport } = await import("../cloud/hostReports.js");
    const { client, api, token } = await (await import("../remote/cli.js")).convexClient();
    await client.mutation(api.cloud.reportCloudHost, { api_token: token, host_device_id: h.deviceId, report: buildCloudHostReport(h, deviceId()) });
  } catch { /* the daemon's next report covers it */ }
}

/** The provision summary's auto-stop line: what the host costs while it sits idle. */
export function idleStopLine(idleMinutes: number, namespace = false): string {
  if (namespace) return `idle auto-stop: ${idleMinutes > 0 ? `the host releases its task marker after ${idleMinutes}m idle` : "no task marker is held"}, then Namespace stops it (never sooner than 15m after the last ssh session)`;
  return idleMinutes > 0
    ? `idle auto-stop: ${idleMinutes}m — after that it powers itself off and costs only its disk`
    : "idle auto-stop: disabled — it stays up, billing its hourly rate, until you stop it (cast hosts sleep)";
}

/** gp3 storage, USD per GiB-month. This is the whole bill of a sleeping host. */
export const GP3_USD_PER_GIB_MONTH = 0.08;

export interface HostCost {
  hourlyUsd: number | null;
  diskMonthlyUsd: number | null;
  line: string;
}

/** Money, to the cent. */
function usd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** An hourly rate, which is cents-per-hour small: four places, no padding. */
function usdRate(n: number): string {
  return `$${n.toFixed(4).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")}`;
}

/**
 * What this machine costs, in the one sentence a person needs.
 *
 * A stopped instance bills only its disk, which is the entire argument for
 * Linux over a Mac, so the asleep line names that explicitly. A running one
 * shows both halves: the hourly rate it is burning now, and the disk it will
 * keep costing after it sleeps.
 */
export function estimateHostCost(input: {
  host?: CloudHost;
  instanceType?: string;
  volumeGiB?: number;
  state: HostState | string;
}): HostCost {
  if (/^mac\d|^mac-/.test(input.instanceType ?? "")) {
    return { hourlyUsd: null, diskMonthlyUsd: null, line: "Mac dedicated host billing continues while the instance is stopped; 24-hour minimum allocation. Release the dedicated host to end its charges. Storage is billed separately." };
  }
  const hourlyUsd = (input.instanceType && (input.host ? hostProvider(input.host).hourlyUsd?.(input.host, input.instanceType) : EC2_HOURLY_USD[input.instanceType])) || null;
  const diskMonthlyUsd = typeof input.volumeGiB === "number" ? input.volumeGiB * GP3_USD_PER_GIB_MONTH : null;
  const disk = diskMonthlyUsd === null ? "disk size unknown" : `about ${usd(diskMonthlyUsd)}/month disk`;

  if (input.state === "missing") return { hourlyUsd, diskMonthlyUsd, line: "gone: nothing left to bill" };

  if (input.state !== "running") {
    const line =
      diskMonthlyUsd === null
        ? "asleep: disk size unknown"
        : `asleep: about ${usd(diskMonthlyUsd)}/month (disk only)`;
    return { hourlyUsd, diskMonthlyUsd, line };
  }

  const rate =
    hourlyUsd === null
      ? `rate unknown for ${input.instanceType ?? "an unknown instance type"}`
      : `about ${usdRate(hourlyUsd)}/hour running`;
  return { hourlyUsd, diskMonthlyUsd, line: `awake: ${rate}, ${disk}` };
}

// --------------------------------------------------------------------------
// Worktrees, read from the host itself
// --------------------------------------------------------------------------

export interface RemoteWorktree {
  /** The checkout the worktree belongs to, e.g. "codecast". */
  repo: string;
  name: string;
  state: string;
  branch: string;
  path: string;
  /** Where the checkout is NOW, read with git on the host: `branch` above is only what it started on. */
  live?: WorktreeGitState;
}

export interface WorktreeGitState {
  /** The checked out branch, empty when HEAD is detached. */
  branch: string;
  /** Full HEAD commit, empty on an unborn branch. */
  head: string;
  /** Uncommitted changes, untracked files included. */
  dirty: boolean;
}

/**
 * Every repo checkout on the box that codecast manages worktrees for, asked
 * for its own `cast ws ls`. The host is the authority here: it allocated the
 * worktrees and their ports, so reading its answer beats inferring one from
 * session rows, which only know about worktrees that still have a session.
 */
// The trailing `exit 0` is load-bearing. With `[ -f … ] && (…)` as the loop
// body, a last directory that is not a codecast checkout makes the test the
// loop's final command, the loop exits 1, and ssh reports the whole listing as
// a failure. Seen live: one non-checkout directory on the box turned every
// worktree into "unknown".
//
// The same round trip reads each git worktree of the checkout (the main
// checkout first) as a `@@<TAB>path<TAB>branch<TAB>head<TAB>dirty` line, so
// the listing shows where every worktree is now, not where it started.
// A non-interactive ssh shell reads no profile, so `cast` is often off its
// PATH ("zsh:1: command not found: cast" once per checkout): FIND_CAST_SH
// looks in the places a host install puts it.
export const REMOTE_WORKSPACE_LIST_SCRIPT =
  `${FIND_CAST_SH.replace(/\n/g, "; ")}; ` +
  'for d in ~/work/*/; do [ -f "$d/.codecast/workspace.toml" ] || continue; ' +
  '(cd "$d" && echo "## $d" && { [ -n "$CAST" ] && "$CAST" ws ls; }); ' +
  'git -C "$d" worktree list --porcelain 2>/dev/null | sed -n "s/^worktree //p" | while IFS= read -r p; do ' +
  '[ -d "$p" ] || continue; ' +
  'b=$(git -C "$p" symbolic-ref --short -q HEAD 2>/dev/null); h=$(git -C "$p" rev-parse -q --verify HEAD 2>/dev/null); ' +
  's=$(git -C "$p" status --porcelain 2>/dev/null | head -c 1); ' +
  'printf "@@\\t%s\\t%s\\t%s\\t%s\\n" "$p" "$b" "$h" "${s:+dirty}"; done; done; exit 0';

/**
 * Parse the concatenated `cast ws ls` output. Each checkout is announced by a
 * `## <path>` line; then a NAME/STATE/BRANCH/PATH table, or "(no workspaces)".
 * Anything that is not four columns is dropped, which is how a shell warning
 * or a stray error line on stderr fails to become a phantom worktree.
 */
/**
 * Every checkout's seed refs (refs/codecast/cloud/<name>) that have no
 * workspace state dir: a `## <path>` header per checkout, one name per line.
 */
export const REMOTE_DANGLING_SEEDS_SCRIPT =
  'for d in ~/work/*/; do [ -d "$d/.git" ] || continue; ' +
  `(cd "$d" && echo "## $d" && ${DANGLING_SEED_REFS_SCRIPT}); done; exit 0`;

export function parseDanglingSeeds(out: string): Array<{ repo: string; name: string }> {
  const rows: Array<{ repo: string; name: string }> = [];
  let repo = "";
  for (const raw of out.split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim();
    const header = /^##\s+(.*)$/.exec(line);
    if (header) { repo = path.posix.basename(header[1].trim().replace(/\/+$/, "")); continue; }
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(line)) rows.push({ repo, name: line });
  }
  return rows;
}

export function parseRemoteWorkspaceList(out: string): RemoteWorktree[] {
  const rows: RemoteWorktree[] = [];
  const live = new Map<string, WorktreeGitState>();
  const checkouts: Array<{ repo: string; path: string }> = [];
  let repo = "";
  for (const raw of out.split("\n")) {
    const git = /^@@\t([^\t]+)\t([^\t]*)\t([0-9a-f]*)\t(dirty)?$/.exec(raw);
    if (git) {
      live.set(git[1].replace(/\/+$/, ""), { branch: git[2], head: git[3], dirty: !!git[4] });
      continue;
    }
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
    const header = /^##\s+(.*)$/.exec(line);
    if (header) {
      const checkout = header[1].trim().replace(/\/+$/, "");
      repo = path.posix.basename(checkout);
      checkouts.push({ repo, path: checkout });
      continue;
    }
    const t = line.trim();
    if (!t || t === "(no workspaces)" || t.startsWith("NAME ")) continue;
    const cells = t.split(/\s{2,}/);
    if (cells.length < 4) continue;
    const [name, state, branch, ...rest] = cells;
    rows.push({ repo, name, state, branch, path: rest.join("  ") });
  }
  // The main checkout is listed even when no `cast ws root` record names it.
  for (const c of checkouts) {
    if (live.has(c.path) && !rows.some((r) => r.path.replace(/\/+$/, "") === c.path)) {
      rows.push({ repo: c.repo, name: ROOT_WORKSPACE_NAME, state: "", branch: "", path: c.path });
    }
  }
  return rows.map((r) => {
    const state = live.get(r.path.replace(/\/+$/, ""));
    return state ? { ...r, live: state } : r;
  });
}

/** Every managed worktree on the host with its live git state: one ssh round trip. */
export function readRemoteWorktrees(host: RemoteHost, timeoutMs = 60_000): RemoteWorktree[] {
  return parseRemoteWorkspaceList(ssh(host, REMOTE_WORKSPACE_LIST_SCRIPT, timeoutMs, { quiet: true }));
}

/** `feat/x@abc1234, uncommitted changes`: where a host worktree is now. */
export function worktreeGitLabel(live: WorktreeGitState): string {
  if (!live.head) return `${live.branch || "detached HEAD"}, no commits`;
  const at = cloudSeedLabel({ source: "checkout", base: live.head, branch: live.branch, dirty: false });
  return live.dirty ? `${at}, uncommitted changes` : at;
}

// --------------------------------------------------------------------------
// The report behind `ls`
// --------------------------------------------------------------------------

export interface HostSession {
  conversation_id: string;
  short_id: string;
  title: string | null;
  status: string | null;
  work_state: string | null;
  worktree_name: string | null;
  worktree_branch: string | null;
  project_path: string | null;
  /** Own worktree (isolated / null) or the host's main checkout (shared). */
  cloud_workspace: "isolated" | "shared" | null;
  /** "pending" while a laptop is still preparing the host for this row. */
  cloud_placement: string | null;
  /** The main checkout a shared row claimed (the occupancy key). */
  cloud_checkout_path: string | null;
  /** The row carries a session_error (a failed preparation frees a pending shared claim). */
  session_error: boolean;
  /** What the worktree started from (cloud.placeConversation's stamp), or null before placement / on old rows. */
  cloud_seed?: { source: "checkout" | "origin_main"; base: string; branch: string | null; dirty: boolean | null; device_id: string | null; reason: string | null } | null;
  updated_at: number | null;
}

/** The worktrees a live session still occupies. */
export function sessionWorktreeNames(sessions: HostSession[]): Set<string> {
  return new Set(sessions.map((s) => s.worktree_name).filter((n): n is string => !!n));
}

/**
 * Tag each worktree with whether a session is still in it. An untagged one is
 * an orphan: a checkout and its ports held on the box by nothing, which is the
 * thing worth seeing in a listing, because it is what quietly fills the disk.
 * The `shared-checkout` record (`cast ws root`) has no worktree name on any
 * session; it is attributed by PATH to the session whose project_path or
 * claimed checkout equals it.
 */
export function markOrphanWorktrees(
  worktrees: RemoteWorktree[],
  sessions: HostSession[],
): Array<RemoteWorktree & { hasSession: boolean }> {
  const taken = sessionWorktreeNames(sessions);
  const paths = new Set(sessions.flatMap((s) => [s.project_path, s.cloud_checkout_path]).filter((p): p is string => !!p));
  return worktrees.map((w) => ({ ...w, hasSession: taken.has(w.name) || (!!w.path && paths.has(w.path)) }));
}

/**
 * The listing's note for a worktree nobody sits in. The `shared-checkout`
 * record is the repo's main checkout holding ports, not a leaked worktree:
 * free, never an orphan.
 */
export function worktreeNote(w: RemoteWorktree & { hasSession: boolean }): string {
  if (w.hasSession) return "";
  return w.name === ROOT_WORKSPACE_NAME ? "main checkout, free" : "no session (orphan)";
}

export interface HostReport {
  id: string;
  provider: string;
  region: string;
  state: HostState | "unknown";
  address: string | null;
  stateError?: string;
  device: {
    id: string | null;
    label: string | null;
    online: boolean | null;
    lastSeen: number | null;
    note?: string;
  };
  sessions: HostSession[];
  sessionsError?: string;
  worktrees: Array<RemoteWorktree & { hasSession: boolean }>;
  worktreesNote?: string;
  /** Seed refs (refs/codecast/cloud/<name>) in a host checkout with no workspace state behind them. */
  danglingSeeds?: Array<{ repo: string; name: string }>;
  cost: HostCost & { instanceType: string | null; volumeGiB: number | null };
  /** The host's home-mirror stamp (~/.codecast/mirror.json), when it is awake and has one. */
  mirror?: HostMirrorStamp | null;
  mirrorNote?: string;
  /** Git push access from the host, as the registry last recorded it (no ssh). */
  git: HostGitReport;
  /** Which of this laptop's logins travel to the host (`cast hosts logins`), in a few words. */
  logins: string;
  /** The host's last tools check (~/.codecast/host-tools.json), when it is awake and has one. */
  tools?: HostToolsReport | null;
  toolsNote?: string;
  /** The declared setup the host last applied (~/.codecast/host-setup.json) against what this repo declares now. */
  setup?: { applied: { hash: string; at: string } | null; want: string; declared: boolean };
  /** One line per laptop folder reached on this host, with the daemon's last word on it. */
  reach: string[];
  runLimit?: RunLimit;
}

/** One line for the host's declared setup: applied and current, pending, or nothing declared. */
export function hostSetupStatusLine(setup: NonNullable<HostReport["setup"]>): string {
  const what = setup.declared ? "[host] from workspace.toml and ~/.codecast/host.toml" : "nothing declared beyond the tools step";
  if (setup.applied?.hash === setup.want) return `in step: ${what} (applied ${setup.applied.at})`;
  return `${setup.applied ? "changed since it was applied" : "not applied yet"}: ${what}; the next wake applies it, or cast hosts setup`;
}

export interface HostGitReport {
  pubkey: string | null;
  /** null = never probed. */
  read: boolean | null;
  write: boolean | null;
  readonly?: boolean;
  origin?: string;
  checkedAt?: number;
  error?: string;
  forwardAgent: boolean;
  /** The GitHub App token path, as the last probe found it. */
  app?: { origin: string; read: boolean; write: boolean; error?: string };
  /** Which credential this host pushes with now. */
  path: HostAccessPath;
  /** Why none does, when path is "none". */
  pathReason?: string;
}

/** The registry's git facts for a host — what `ls` prints without waking it. */
export function hostGitReport(host: CloudHost): HostGitReport {
  const a = host.gitAccess;
  const app = host.gitAppAccess;
  const key = {
    read: a ? a.read : null,
    write: a ? a.write : null,
    ...(a?.readonly ? { readonly: true } : {}),
    ...(a?.error ? { error: a.error } : {}),
  };
  const { path, reason } = hostAccessPath(
    key,
    app ? { write: app.write, ...(app.error ? { error: app.error } : {}) } : undefined,
    host.forwardAgent === true,
  );
  return {
    pubkey: host.gitPubkey ?? null,
    ...key,
    ...(a?.origin ? { origin: a.origin } : {}),
    ...(a?.checkedAt ? { checkedAt: a.checkedAt } : {}),
    ...(app ? { app: { origin: app.origin, read: app.read, write: app.write, ...(app.error ? { error: app.error } : {}) } } : {}),
    forwardAgent: host.forwardAgent === true,
    path,
    ...(reason ? { pathReason: reason } : {}),
  };
}

/**
 * The `git` line of a host block: which of the four access paths is live, and
 * what to do when none is. A read-only deploy key (GitHub's default) fetches
 * fine and fails every push, so it keeps its own sentence with the fix.
 */
export function gitStatusLine(git: HostGitReport, hostId: string, now = Date.now()): string {
  const bridge = git.forwardAgent && git.path !== "agent-bridge" ? "  agent bridge on" : "";
  const age = git.checkedAt ? `, checked ${formatAgeShort(now - git.checkedAt)} ago` : "";
  if (git.path === "app-token") return `app-token: pushes ${git.app!.origin} with a codecast GitHub App token — no key needed${age}${bridge}`;
  if (git.path === "device-key") return `device-key: push access to ${git.origin}${age}${bridge}`;
  if (git.path === "agent-bridge") return `agent-bridge: pushes through your laptop's ssh agent while the bridge is up — cast hosts key ${hostId} for a standing key`;
  if (git.write === null || !git.origin) return `none: unknown until a session is placed — cast hosts key ${hostId}${bridge}`;
  if (git.readonly) return `none: read-only key for ${git.origin} — re-add it with write access: cast hosts key ${hostId}${bridge}`;
  return `none: needs access to ${git.origin}${git.pathReason ? ` (${git.pathReason})` : ""} — cast hosts key ${hostId}${bridge}`;
}

/** Why `cast hosts forward-agent` must refuse to enable the bridge, or null. */
export function forwardAgentRefusal(host: CloudHost): string | null {
  if ((host.watchdogVersion ?? 0) >= AGENT_BRIDGE_MIN_WATCHDOG) return null;
  return `run \`cast hosts provision ${host.id}\` first so the idle watchdog ignores the bridge (its watchdog is version ${host.watchdogVersion ?? 1}, the bridge needs ${AGENT_BRIDGE_MIN_WATCHDOG})`;
}

export const AGENT_BRIDGE_SECURITY_NOTE =
  "while the bridge is up, every key in your laptop's ssh-agent is usable by any process on the host — an agent session included. Turn it off when the work is done: cast hosts forward-agent <id> --off";

export { GH_NOT_LOGGED_IN_MESSAGE, KEY_ALREADY_IN_USE_MESSAGE, grantAccountKey, grantDeployKey } from "../cloud/hostGit.js";

export interface HostMirrorStamp {
  hash: string;
  applied_at: string;
  files: number;
  source_device_id: string;
  complete?: boolean;
}

/** The host's ~/.codecast/mirror.json as the verify command returned it, or null when it has none. */
export function parseHostMirrorStamp(out: string): HostMirrorStamp | null {
  const line = out.trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line);
    // A host never mirrored answers with an empty stamp (no applied_at): "never".
    if (!parsed || typeof parsed !== "object" || typeof parsed.hash !== "string" || !parsed.applied_at) return null;
    return {
      hash: parsed.hash,
      applied_at: typeof parsed.applied_at === "string" ? parsed.applied_at : "",
      files: parsed.files && typeof parsed.files === "object" ? Object.values(parsed.files).filter((f: any) => !f?.removed).length : 0,
      source_device_id: typeof parsed.source_device_id === "string" ? parsed.source_device_id : "",
      ...(typeof parsed.complete === "boolean" ? { complete: parsed.complete } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The `config mirror` line of a host block: never, or "<age> ago (hash8,
 * N files)", with a suffix when another laptop owns the host's config.
 */
export function mirrorStatusLine(
  mirror: HostMirrorStamp | null | undefined,
  localDeviceId: string,
  now = Date.now(),
  note?: string,
): string {
  if (note) return `unknown (${note})`;
  if (!mirror) return "never — cast hosts sync";
  const at = Date.parse(mirror.applied_at);
  const age = Number.isFinite(at) ? `${formatAgeShort(now - at)} ago` : "at an unknown time";
  const owner = mirror.source_device_id && mirror.source_device_id !== localDeviceId
    ? "  (owned by another device — cast hosts sync --take-over)"
    : "";
  if (mirror.complete !== true || !mirror.hash) return `${mirror.complete === false ? "incomplete or drifted" : "unverified"} — cast hosts sync${owner}`;
  return `verified on disk; applied ${age} (${mirror.hash.slice(0, 8)}, ${mirror.files} file${mirror.files === 1 ? "" : "s"})${owner}`;
}

/**
 * The short reason something failed, for a line that has to fit next to a
 * field name. A failed `execFileSync` puts the entire command it ran into its
 * message — for an ssh call that is a hundred characters of flags before the
 * first word of the actual problem — so the child's own stderr is preferred.
 */
export function briefError(err: unknown, max = 140): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const stderr = String(e.stderr ?? "").trim().split("\n").map((l) => l.trim()).filter(Boolean).pop();
  const text = stderr || (e.message ?? "failed").split("\n")[0] || "failed";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Run something that talks to another system; hand back its failure as text. */
/**
 * Autologin takes effect at boot, so a Mac whose session login is not yet its
 * desktop needs one. A box running no agent session restarts now (a new host
 * is the ordinary case); a busy one keeps its sessions and is told the cost.
 */
async function settleMacDesktop(up: CloudHost, remote: RemoteHost, report: { desktop: MacDesktop; previous: string | null; daemon?: MacDaemon; deviceId?: string }): Promise<void> {
  const { macDesktop, macMissingGrants, macRunsSessions, waitForMacDaemon } = await import("./provisionMac.js");
  const handover = report.previous ? `, taking the console from ${report.previous}` : "";
  // The daemon runs in the desktop session (provisionMac.ts), so it starts when the login signs in.
  const daemonWaits = report.daemon === "at-login";
  const live = () => {
    console.log(`${OK} ${remote.user} is signed into the desktop: a headed browser works there`);
    const missing = macMissingGrants(remote);
    if (!missing.length) {
      console.log(`${OK} cast computer is granted there`);
      return;
    }
    // SIP keeps these two grants out of every script's reach: someone switches
    // them on once, on the Mac's own screen. A host imaged from this one keeps them.
    console.log(fmt.muted(`  cast computer needs ${missing.join(" and ")}, which macOS takes only from its own screen, once per machine:`));
    console.log(fmt.muted(`    ${sshShell([...sshIdentity(remote), "-N", "-L", "5901:localhost:5900", sshDestination(remote)])} &  then open vnc://localhost:5901`));
    console.log(fmt.muted(`    sign in as ${remote.user} (its password: ~/.codecast/desktop-password on the Mac), run \`cast computer setup --yes\` over ssh, and switch on codecast computer in each pane`));
  };
  if (report.desktop === "live") {
    live();
  } else if (report.desktop === "password-unknown") {
    console.log(fmt.muted(`  ${remote.user} has a password Codecast does not hold, so it cannot sign in at boot; until it is signed in on the console, cast computer refuses and the browser runs headless`));
    if (daemonWaits) console.log(fmt.warning(`  No daemon runs on this Mac until ${remote.user} signs in on its console: no session can start there before then`));
  } else if (macRunsSessions(remote)) {
    console.log(fmt.muted(`  ${remote.user} signs into the desktop at the next boot${handover}${daemonWaits ? ", and its daemon starts then" : ""}; restarting now would end the sessions running there (sudo shutdown -r now on the Mac when that is fine)`));
  } else {
    console.log(fmt.muted(`  restarting so ${remote.user} signs into the desktop${handover}…`));
    remoteExec(remote, "sudo -n shutdown -r now >/dev/null 2>&1 &", 30_000);
    await new Promise((r) => setTimeout(r, 60_000));
    await ensureUp(up, (m) => console.log(fmt.muted(`  ${m}`)));
    // SSH answers before loginwindow has finished signing the login in.
    const deadline = Date.now() + 3 * 60_000;
    while (macDesktop(remote).desktop !== "live") {
      if (Date.now() > deadline) die(`${remote.user} is still not signed into the Mac's desktop after a restart`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
    if (daemonWaits && report.deviceId) await waitForMacDaemon(report.deviceId, (m) => console.log(fmt.muted(`  ${m}`)));
    live();
  }
}

async function guard<T>(fn: () => Promise<T> | T): Promise<{ value?: T; error?: string }> {
  try {
    return { value: await fn() };
  } catch (err) {
    return { error: briefError(err) };
  }
}

type Convex = { client: any; token: string; api: any } | null;

/** How long `cast hosts ls` waits on one host before printing it as not answering. */
export const HOST_REPORT_BUDGET_MS = 60_000;

/** A host that did not report in time (or whose report could not be read): its row says why, and nothing else is guessed. */
export function unansweredHostReport(host: CloudHost, why: string): HostReport {
  return {
    id: host.id, provider: host.provider, region: host.region, state: "unknown", address: host.address ?? null, stateError: why,
    device: { id: host.deviceId ?? null, label: null, online: null, lastSeen: null },
    sessions: [], sessionsError: why, worktrees: [], worktreesNote: why,
    git: hostGitReport(host), logins: describeHostLogins(host.logins), reach: hostReachLines(host),
    cost: { hourlyUsd: null, diskMonthlyUsd: null, line: `unknown (${why})`, instanceType: null, volumeGiB: null },
  };
}

/**
 * One host's report from a child `cast hosts _report <id>`. Every call inside
 * collectHostReport (aws, ssh) is synchronous, so hosts read in one process
 * run one after another: seven hosts once took over three minutes and printed
 * nothing until the last answered. A child per host lets them overlap, and the
 * budget caps the slowest.
 */
function childHostReport(host: CloudHost, budgetMs: number): Promise<HostReport> {
  const { cmd, prefixArgs } = resolveCastInvocation();
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    const child = spawn(cmd, [...prefixArgs, "hosts", "_report", host.id], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(unansweredHostReport(host, `no answer in ${Math.round(budgetMs / 1000)}s`));
    }, budgetMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve(unansweredHostReport(host, e.message)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out) as HostReport);
      } catch {
        const last = err.split("\n").map((l) => l.trim()).filter(Boolean).pop();
        resolve(unansweredHostReport(host, last ?? `report exited ${code}`));
      }
    });
  });
}

/** One Convex client for the whole listing, or null when we cannot get one. */
async function openConvex(): Promise<{ convex: Convex; error?: string }> {
  const { value, error } = await guard(async () => (await import("../remote/cli.js")).convexClient());
  return { convex: value ?? null, error };
}

async function collectHostReport(host: CloudHost, convex: Convex, convexError?: string): Promise<HostReport> {
  // One AWS round trip for state, address and the bill — each of those calls
  // costs tens of seconds on a slow route, so `ls` asks once.
  const facts = await guard(() => inspectHost(host));
  const live = facts.value?.state === "running";
  const address = facts.value?.address ?? (live ? host.address ?? null : null);
  // The host with its address as of RIGHT NOW: a booted instance gets a new
  // one, and the registry's copy is only trustworthy until it next sleeps.
  const current: CloudHost = { ...host, address: address ?? undefined };
  // One probe picks the address every SSH call below uses: a tailnet that
  // shows the node online but drops its traffic must not fail each of them.
  const remote = live && address ? await connectedRemoteHost(current) : null;
  const notDialed = live && address && !remote;
  const whyNot = notDialed ? "not dialed (no open connection)" : "asleep";

  // The device id: from the registry when we already know it, else learned
  // over SSH — which only works while the box is up.
  let deviceId = host.deviceId ?? null;
  let deviceNote: string | undefined;
  if (!deviceId) {
    if (!live) deviceNote = "device id unknown until it wakes";
    else if (notDialed) deviceNote = `device id unknown: ${whyNot}`;
    else {
      const learned = await guard(async () => {
        const { learnHostDeviceId } = await import("../cloud/prepare.js");
        return learnHostDeviceId(current, remote ?? toRemoteHost(current));
      });
      deviceId = learned.value ?? null;
      if (!deviceId) deviceNote = learned.error ? `unknown (${learned.error})` : "no codecast daemon answered";
    }
  }

  // What the device is doing, and what is running on it — both from Convex,
  // so one unusable client explains both fields with the same reason.
  let deviceLabel: string | null = null;
  let deviceOnline: boolean | null = null;
  let deviceLastSeen: number | null = null;
  let sessions: HostSession[] = [];
  let sessionsError: string | undefined;
  if (deviceId && !convex) {
    deviceNote = `unknown (${convexError ?? "no convex client"})`;
    sessionsError = convexError ?? "no convex client";
  } else if (deviceId && convex) {
    const devices = await guard(() =>
      convex.client.query(convex.api.devices.listDevices, { api_token: convex.token }),
    );
    const row = (devices.value ?? []).find((d: any) => d.device_id === deviceId);
    if (row) {
      deviceLabel = row.label ?? null;
      deviceOnline = !!row.online;
      deviceLastSeen = row.last_seen ?? null;
    } else deviceNote = devices.error ? `unknown (${devices.error})` : "not in this account's device list";

    const rows = await guard(() =>
      convex.client.query(convex.api.cloud.hostSessions, { api_token: convex.token, device_id: deviceId }),
    );
    sessions = (rows.value ?? []) as HostSession[];
    sessionsError = rows.error;
  }

  let worktrees: Array<RemoteWorktree & { hasSession: boolean }> = [];
  let worktreesNote: string | undefined;
  let danglingSeeds: Array<{ repo: string; name: string }> = [];
  if (remote) {
    const listed = await guard(() => readRemoteWorktrees(remote));
    if (listed.error) worktreesNote = `unknown (${listed.error})`;
    worktrees = markOrphanWorktrees(listed.value ?? [], sessions);
    // Seed refs left behind by a failed acquire or a worktree removed by
    // hand: nothing frees them but `git update-ref -d`, so they are listed.
    const seeds = await guard(() => parseDanglingSeeds(ssh(remote!, REMOTE_DANGLING_SEEDS_SCRIPT, 60_000, { quiet: true })));
    danglingSeeds = seeds.value ?? [];
  } else {
    // Asleep, so the host cannot be asked. Its sessions still remember which
    // worktree they were in, which is a partial answer and is labelled as one:
    // a worktree with no session left cannot appear here at all.
    worktrees = [...sessionWorktreeNames(sessions)].map((name) => ({
      repo: "", name, state: "", branch: "", path: "", hasSession: true,
    }));
    worktreesNote = worktrees.length
      ? `${whyNot} — these are only the ones its sessions name`
      : `${whyNot}, and no session names one — wake it to list them`;
  }

  let mirror: HostMirrorStamp | null | undefined;
  let mirrorNote: string | undefined;
  let tools: HostToolsReport | null | undefined;
  let toolsNote: string | undefined;
  let setup: HostReport["setup"];
  if (remote) {
    // The mirror stamp comes back verified against the disk (mirror/push.ts).
    const { readRemoteMirrorStamp } = await import("../cloud/mirror/push.js");
    const stamp = await guard(async () => parseHostMirrorStamp(JSON.stringify(await readRemoteMirrorStamp(remote!, 5_000, undefined, undefined, true))));
    if (stamp.error) mirrorNote = stamp.error;
    else mirror = stamp.value ?? null;
    // A short cap: a hung sshd must not stall the whole listing. One ssh for
    // both stamps, split on a marker line.
    const stamps = await guard(() => ssh(remote!, "cat ~/.codecast/host-tools.json 2>/dev/null; echo; echo __CAST_MCP__; cat ~/.codecast/host-mcp-overrides.json 2>/dev/null; echo; echo __CAST_SETUP__; cat ~/.codecast/host-setup.json 2>/dev/null", 5_000, { quiet: true }));
    if (stamps.error) toolsNote = stamps.error;
    else {
      const [toolsAndMcp, setupOut] = (stamps.value ?? "").split("__CAST_SETUP__\n");
      const [toolsOut, mcpOut] = (toolsAndMcp ?? "").split("__CAST_MCP__\n");
      setup = await guard(async () => {
        const { hostSpecHash, resolveHostSpec } = await import("../cloud/hostSetup.js");
        const { remoteRepoPath } = await import("../remote/session-move.js");
        const root = cwdGitRoot();
        const spec = resolveHostSpec({ repoRoot: root });
        let applied: { hash: string; at: string } | null = null;
        try { applied = JSON.parse((setupOut ?? "").trim() || "null"); } catch { /* none */ }
        return { applied, want: hostSpecHash(spec, root ? remoteRepoPath(remote!, root) : undefined), declared: spec.packages.length + spec.services.length + spec.run.length > 0 };
      }).then((r) => r.value);
      tools = parseHostToolsStamp(toolsOut ?? "");
      // The MCP manifest rides beside the tools stamp: the summary line names the pinned servers.
      if (tools && (mcpOut ?? "").trim()) tools.mcpOverrides = parseHostMcpOverrides(mcpOut!);
    }
  } else {
    mirrorNote = whyNot;
    toolsNote = whyNot;
  }

  const cost = facts.error
    ? { hourlyUsd: null, diskMonthlyUsd: null, line: `unknown (${facts.error})` }
    : estimateHostCost({
        host,
        instanceType: facts.value?.instanceType,
        volumeGiB: facts.value?.volumeGiB,
        state: facts.value?.state ?? "unknown",
      });

  return {
    id: host.id,
    provider: host.provider,
    region: host.region,
    state: facts.value?.state ?? "unknown",
    address,
    ...(facts.error ? { stateError: facts.error } : {}),
    device: { id: deviceId, label: deviceLabel, online: deviceOnline, lastSeen: deviceLastSeen, ...(deviceNote ? { note: deviceNote } : {}) },
    sessions,
    ...(sessionsError ? { sessionsError } : {}),
    worktrees,
    ...(worktreesNote ? { worktreesNote } : {}),
    ...(danglingSeeds.length ? { danglingSeeds } : {}),
    ...(mirror !== undefined ? { mirror } : {}),
    ...(mirrorNote ? { mirrorNote } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(toolsNote ? { toolsNote } : {}),
    ...(setup ? { setup } : {}),
    ...hostRunLimit(host, live ? facts.value?.startedAt : undefined),
    git: hostGitReport(host),
    logins: describeHostLogins(host.logins),
    reach: hostReachLines(host),
    cost: {
      ...cost,
      instanceType: facts.value?.instanceType ?? null,
      volumeGiB: facts.value?.volumeGiB ?? null,
    },
  };
}

/** Where a session runs, for the `ls` line: its worktree, or `<repo> (shared[, pending])` for the main checkout. */
export function sessionWhere(s: HostSession): string {
  if (s.worktree_name) return s.worktree_name;
  const repo = s.cloud_checkout_path ?? s.project_path;
  const base = repo ? path.basename(repo) : "";
  if (s.cloud_workspace === "shared") return `${base} (shared${s.cloud_placement === "pending" ? ", pending" : ""})`;
  return base;
}

/** `feat/x@abc1234+` for a checkout seed, `origin/main@abc1234` for an origin seed, empty without one. */
export function sessionSeed(s: HostSession): string {
  return s.cloud_seed ? cloudSeedLabel(s.cloud_seed) : "";
}

export function sessionLine(s: HostSession): string {
  const where = sessionWhere(s);
  const seed = sessionSeed(s);
  const title = (s.title ?? "").trim() || (s.project_path ? path.basename(s.project_path) : "(untitled)");
  const work = s.work_state ?? s.status ?? "";
  return `${fmt.id(s.short_id.padEnd(8))} ${fmt.muted(`${where}${seed ? `  ${seed}` : ""}`.padEnd(30))} ${title.slice(0, 44).padEnd(44)} ${fmt.muted(work)}`;
}

/** The daemon on the box: which device it is, and whether it is answering. */
function deviceText(dev: HostReport["device"]): string {
  if (!dev.id) return fmt.muted(dev.note ?? "unknown");
  const health =
    dev.online === null ? fmt.muted("daemon state unknown")
    : dev.online ? fmt.success("online")
    : fmt.muted(`offline, last seen ${dev.lastSeen ? `${formatAgeShort(Date.now() - dev.lastSeen)} ago` : "never"}`);
  const label = dev.label ?? "(unlabelled)";
  return `${label} — ${health}  ${fmt.muted(dev.id)}${dev.note ? `  ${fmt.muted(dev.note)}` : ""}`;
}

/** The `tools` line of a host block: the last check's summary, or why there is none. */
export function toolsStatusLine(tools: HostToolsReport | null | undefined, note?: string): string {
  if (note) return `unknown (${note})`;
  if (!tools) return "never checked — cast hosts tools";
  return `${summarizeHostTools(tools)}${tools.at ? `, checked ${tools.at}` : ""}`;
}

/** The per-source lines `cast hosts wake` / `sync-auth` print for the logins push. */
export function loginsReportLines(r: AgentLoginsReport | undefined): string[] {
  if (!r) return ["agent logins: not pushed"];
  const lines: string[] = [];
  lines.push(r.receiver?.said ? `agent logins: ${r.receiver.said}` : r.pushed ? `agent logins: pushed ${r.shipped || "nothing"}` : `agent logins: not pushed${r.reason ? ` (${r.reason})` : ""}`);
  lines.push(`claude credential: ${r.claude.pushed ? r.claude.said ?? "pushed" : `not pushed (${r.claude.reason ?? "unknown"})`}`);
  for (const k of r.kept) lines.push(keptLoginNote(k));
  for (const sk of r.skipped) lines.push(`skipped ${sk.id}: ${sk.reason}`);
  return lines;
}

function printHostReport(r: HostReport, opts: { verbose?: boolean } = {}): void {
  const mark =
    r.state === "running" ? fmt.success("awake")
    : r.state === "stopped" ? fmt.muted("asleep")
    : r.state === "unknown" ? fmt.warning(`unknown (${r.stateError ?? "no answer"})`)
    : fmt.warning(r.state);
  console.log(`${fmt.highlight(r.id)}  ${fmt.muted(`${r.provider} · ${r.region}`)}`);
  console.log(`  state      ${mark}${r.address ? `  ${r.address}` : ""}${r.runLimit ? `  ${runLimitText(r.runLimit)}` : ""}`);

  console.log(`  device     ${deviceText(r.device)}`);

  if (r.sessionsError) console.log(`  sessions   ${fmt.muted(`unknown (${r.sessionsError})`)}`);
  else if (!r.sessions.length) console.log(`  sessions   ${fmt.muted("none")}`);
  else if (!opts.verbose) {
    console.log(`  sessions   ${r.sessions.length}  ${fmt.muted(`cast hosts ls ${r.id} --verbose lists them`)}`);
  } else {
    console.log(`  sessions   ${r.sessions.length}`);
    for (const s of r.sessions) console.log(`    ${sessionLine(s)}`);
  }

  const wtNote = r.worktreesNote ? fmt.muted(r.worktreesNote) : r.worktrees.length ? "" : fmt.muted("none");
  console.log(`  worktrees  ${wtNote}`.trimEnd());
  for (const w of r.worktrees) {
    const note = worktreeNote(w);
    const orphan = !note ? "" : w.name === ROOT_WORKSPACE_NAME ? fmt.muted(`  ${note}`) : fmt.warning(`  ${note}`);
    const started = w.live && w.branch && w.branch !== w.live.branch ? fmt.muted(`started on ${w.branch}`) : "";
    const cols = [w.repo, w.name, w.state, w.live ? worktreeGitLabel(w.live) : w.branch, started].filter(Boolean);
    console.log(`    ${cols.join("  ")}${orphan}`);
  }
  for (const d of r.danglingSeeds ?? []) console.log(`    ${d.repo}  ${d.name}${fmt.warning("  seed ref only (orphan)")}`);

  const mirror = mirrorStatusLine(r.mirror, deviceId(), Date.now(), r.mirrorNote);
  console.log(`  config mirror  ${mirror.startsWith("never") || mirror.startsWith("unknown") ? fmt.muted(mirror) : mirror}`);
  const gitLine = gitStatusLine(r.git, r.id);
  console.log(`  logins     ${r.logins}`);
  console.log(`  git        ${r.git.write ? gitLine : r.git.write === null ? fmt.muted(gitLine) : fmt.warning(gitLine)}`);
  const toolsLine = toolsStatusLine(r.tools, r.toolsNote);
  const toolsBad = !!r.tools && (r.tools.missing.length > 0 || r.tools.unsupported.length > 0);
  console.log(`  tools      ${!r.tools ? fmt.muted(toolsLine) : toolsBad ? fmt.warning(toolsLine) : toolsLine}`);
  if (opts.verbose && r.tools) for (const l of hostToolsDetailLines(r.tools)) console.log(`    ${fmt.muted(l)}`);
  if (r.setup) {
    const line = hostSetupStatusLine(r.setup);
    console.log(`  setup      ${r.setup.applied?.hash === r.setup.want ? line : fmt.warning(line)}`);
  }
  for (const [i, line] of r.reach.entries()) console.log(`  ${i ? "          " : "reach     "} ${line}`);
  console.log(`  cost       ${r.cost.line}`);
}

/** The reach lines for a host: what is approved, with the daemon's last report (cloud/reach.ts). */
export function hostReachLines(host: CloudHost, status: ReachStatus | null = readReachStatus(), now = Date.now()): string[] {
  const age = status ? now - status.updatedAt : null;
  return (host.reach ?? []).map((f) => reachLine(f, status?.hosts[host.id]?.[f.path], age));
}

const REACH_SETTLED = new Set(["mounted", "refused", "missing", "unreachable"]);

/** Wait for the daemon's first settled report on a folder approved at `since`; null on timeout. */
async function awaitReachSettled(hostId: string, folder: string, since: number, timeoutMs: number): Promise<{ state: string; detail?: string } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const e = readReachStatus()?.hosts[hostId]?.[folder];
    if (e && e.since >= since && REACH_SETTLED.has(e.state)) return e;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return null;
}

// --------------------------------------------------------------------------
// The command group
// --------------------------------------------------------------------------

/** The registered host an id names, or the default Linux one. */
function pick(id: string | undefined, what: string): CloudHost {
  const rows = readHosts();
  const h = id ? rows.find((r) => r.id === id) : rows.find((r) => isEc2Host(r) && r.platform !== "darwin") ?? rows[0];
  if (!h) die(id ? `no host ${id}` : what, "`cast hosts add <instance-id> --key <pem>` first");
  return h;
}

/** pick, for a command that changes the host: one kept for its records is refused before it is woken or dialed, and no flag goes past that. */
async function pickToChange(id: string | undefined, what: string): Promise<CloudHost> {
  const h = pick(id, what);
  const kept = await writesRefused(h);
  if (kept) die(kept);
  return h;
}

function displayHost(id: string | undefined): CloudHost {
  const h = pick(id, "no linux host registered");
  const refusal = displayRefusal(h);
  if (refusal) die(refusal);
  return h;
}

/** Remember what the host git setup found, so `ls` can say it without ssh. */
function recordGitState(hostId: string, state: HostGitState): void {
  const { origin, read, write, readonly, error } = state.access;
  const app = state.app;
  patchHost(hostId, {
    gitPubkey: state.pubkey ?? undefined,
    ...(origin ? { gitAccess: { origin, read, write, ...(readonly ? { readonly } : {}), checkedAt: state.checkedAt, ...(error ? { error } : {}) } } : {}),
    ...(app
      ? { gitAppAccess: { origin: app.origin, read: app.read, write: app.write, checkedAt: state.checkedAt, ...(app.error ? { error: app.error } : {}) } }
      : {}),
  });
}

/**
 * What `cast hosts key` prints: the key, where to add it (a single-repo
 * deploy key with WRITE access first; the account key labelled for what it
 * is), and what the probe found. A denied probe on a key the registry says
 * grants another repo names the one-key-one-repo rule, because that is the
 * choice the person has to make.
 */
export function keyReportLines(host: CloudHost, state: HostGitState, origin: string, opts: { check?: boolean } = {}): string[] {
  const lines: string[] = [];
  const a = state.access;
  // A live App token makes the key optional, so say that first and do not
  // print a key for anyone to paste.
  if (state.app?.write) {
    lines.push(`${OK} ${host.id} pushes ${state.app.origin} with a codecast GitHub App token — no key to add`);
    lines.push(`  ${fmt.muted(`the device key is the fallback for repositories the App does not cover: cast hosts key ${host.id} --check prints it`)}`);
  }
  if (a.write) lines.push(`${OK} ${host.id} has push access to ${origin}`);
  else if (a.readonly) lines.push(`${fmt.warning(icons.cross)} ${host.id}'s key is read-only for ${origin} — delete it on GitHub and re-add it with write access`);
  else if (a.read) lines.push(`${fmt.warning(icons.cross)} ${host.id} can read ${origin} but not push (${a.error ?? "push refused"})`);
  else lines.push(`${fmt.warning(icons.cross)} ${host.id} has no access to ${origin} yet${a.error ? ` (${a.error})` : ""}`);
  const prior = host.gitAccess;
  // Compared with the PROBED origin: an https request is recorded as its ssh form.
  if (!a.write && prior?.write && prior.origin !== (a.origin || origin)) {
    lines.push(`  ${fmt.muted(`this key already grants ${prior.origin}; one deploy key attaches to one repo — use an account key for several, or a second host`)}`);
  }
  if (a.origin && a.origin !== origin) lines.push(`  ${fmt.muted(`probed as ${a.origin} — the host's key works over ssh only; its checkout's origin is set to that form`)}`);
  lines.push(`  ${fmt.muted(`identity: ${state.identity}${state.identity === "placeholder" ? " (no laptop identity to mirror — pass --git-identity \"Name <email>\")" : ""}`)}`);
  if (opts.check || a.write || state.app?.write || !state.pubkey) return lines;
  lines.push("");
  lines.push(state.pubkey);
  const deploy = deployKeyUrl(origin);
  if (deploy) lines.push(`Recommended: add it as a deploy key with WRITE access (one repo): ${fmt.highlight(deploy)}`);
  else lines.push(`Add it wherever ${origin} takes keys, with write access`);
  lines.push(fmt.muted(`Account-level key (broad: every repo you can reach): ${ACCOUNT_KEY_URL}`));
  if (deploy) lines.push(fmt.muted(`or: cast hosts key ${host.id} --grant   (uses gh, adds it with write access; --account for every repository you can reach)`));
  return lines;
}

function printKeyReport(host: CloudHost, state: HostGitState, origin: string, opts: { check?: boolean }): void {
  for (const l of keyReportLines(host, state, origin, opts)) console.log(l);
}

/**
 * Attach the whole group to a parent command. `cast hosts` and
 * `cast browser hosts` both call this, so neither can drift from the other.
 */
export function buildHostsCommand(parent: Command): Command {
  const hosts = parent.command("hosts").description(commandGroup("hosts").description);
  registerHostKeepaliveCommand(hosts);
  registerHostCreateCommand(hosts);
  registerHostResizeCommand(hosts, EC2_HOURLY_USD);
  registerHostTeamCommand(hosts);
  registerHostLoginsCommand(hosts);

  hosts
    .command("ls", { isDefault: true })
    .description("List remote hosts: state, device, sessions, worktrees and cost; read side by side, each printed as it answers")
    .argument("[id]", "Only this host (its instance id, or a unique prefix)")
    .option("--json", "Machine-readable report (one object per host, in registry order)")
    .option("--verbose", "Also list each host's sessions, and what the last tools check found missing or unsupported")
    .option("--timeout <seconds>", "How long to wait on one host before printing it as not answering", String(HOST_REPORT_BUDGET_MS / 1000))
    .action(async (id: string | undefined, o: { json?: boolean; verbose?: boolean; timeout: string }) => {
      const all = readHosts();
      // `ls` is the default, so commander hands it any word `cast hosts` does
      // not know (`cast hosts lss`): a host id lists that host, anything else
      // is answered as the unknown verb it is.
      const rows = id ? all.filter((h) => h.id === id || h.id.startsWith(id)) : all;
      if (id && rows.length !== 1) {
        if (rows.length > 1) die(`${id} names ${rows.length} hosts (${rows.map((h) => h.id).join(", ")}): give more of the id`);
        const next = unknownCommandNextStep([{ name: "hosts", children: commandTree(hosts) }], ["hosts", id]);
        console.error(`error: '${id}' is neither a host nor a hosts verb${next ? `\n${next}` : ""}\nHosts: ${all.map((h) => h.id).join(", ") || "none registered"}. Run 'cast hosts --help' for its commands.`);
        process.exit(1);
      }
      if (!rows.length) {
        if (o.json) console.log("[]");
        else console.log(fmt.muted("no remote hosts registered — `cast hosts add --help`"));
        return;
      }
      const budgetMs = Math.max(5, Number(o.timeout) || HOST_REPORT_BUDGET_MS / 1000) * 1000;
      // stderr keeps a piped `ls` clean.
      if (!o.json) console.error(fmt.muted(`reading ${rows.length} host${rows.length === 1 ? "" : "s"} (up to ${budgetMs / 1000}s each, side by side)…`));
      const reports = await Promise.all(rows.map((h) =>
        childHostReport(h, budgetMs).then((r) => {
          if (!o.json) {
            printHostReport(r, { verbose: o.verbose });
            console.log("");
          }
          return r;
        })));
      if (o.json) {
        console.log(JSON.stringify(reports, null, 2));
        return;
      }
      console.log(
        fmt.muted(
          "  Linux compute stops billing when stopped; storage remains.\n" +
            "  AWS Macs use dedicated hosts with a 24-hour minimum; stopping the instance does not release the host.",
        ),
      );
    });

  // One host's report as JSON, for `ls` to run per host in parallel.
  hosts
    .command("_report <id>", { hidden: true })
    .description("One host's report as JSON, run per host by ls")
    .action(async (id: string) => {
      const host = readHosts().find((h) => h.id === id);
      if (!host) die(`no host ${id}`);
      const { convex, error } = await openConvex();
      console.log(JSON.stringify(await collectHostReport(host, convex, error)));
    });

  hosts
    .command("add <instanceId>")
    .description("Register an existing EC2 instance (or, with --provider namespace, a Devbox by name) as a host")
    .addOption(new Option("--provider <name>", "Where the host runs").choices(["aws", "namespace"]).default("aws"))
    .option("--key <path>", "SSH private key for it (aws)")
    .option("--max-run <duration>", "With --provider namespace, the hard run limit of the account's Devbox, e.g. 4h, 90m, 1h30m")
    .option("--region <name>", "AWS region", "us-west-2")
    .option("--profile <name>", "AWS credentials profile (remembered for wake and sleep)")
    .option("--user <name>", "SSH user (ubuntu for Linux, ec2-user for Mac)")
    .option("--provision", "Install tools, sync configuration, and start the remote service")
    .option("--service-user <name>", "With --provision, create a separate Mac login with SSH and passwordless sudo")
    .option("--idle <minutes>", "With --provision, auto-stop after this many idle minutes (0 disables; default 20)")
    .action(async (instanceId: string, o: { key?: string; region: string; user?: string; profile?: string; provision?: boolean; serviceUser?: string; idle?: string; provider: string; maxRun?: string }) => {
      if (o.serviceUser && !o.provision) die("--service-user requires --provision");
      if (o.idle !== undefined && !o.provision) die("--idle requires --provision");
      if (o.idle !== undefined) { try { checkIdleMinutes(o.idle); } catch (err) { die((err as Error).message); } }
      if (o.provider === "namespace") return (await import("./namespaceCli.js")).addNamespaceHost(hosts, instanceId, o);
      if (o.maxRun !== undefined) die("--max-run is for --provider namespace");
      if (!o.key) die("--key <path> is required for an aws host");
      const previous = readHosts().find((entry) => entry.id === instanceId);
      const host: CloudHost = {
        id: instanceId, provider: "aws", region: o.region, user: o.user ?? "ubuntu",
        keyPath: path.resolve(o.key.replace(/^~(?=\/)/, os.homedir())), profile: o.profile ?? previous?.profile,
      };
      if (!fs.existsSync(host.keyPath)) die(`SSH key not found: ${host.keyPath}`);
      const s = inspectHost(host);
      if (s.state === "missing") die(`${instanceId} was not found in ${o.region}`);
      upsertHost({ ...previous, ...host, platform: s.platform, user: o.user ?? previous?.user ?? (s.platform === "darwin" ? "ec2-user" : "ubuntu"), address: s.address, ...(o.provision && !previous ? { setupUnfinished: true } : {}) });
      console.log(`${OK} registered ${instanceId} (${s.platform === "darwin" ? "Mac" : "Linux"}, ${s.state})`);
      if (o.provision) await hosts.parseAsync(provisionArgv(instanceId, o), { from: "user" });
    });

  hosts
    .command("provision [id]")
    .description("Set up a Linux or Mac host: agent tools, config sync, and an unattended daemon")
    .option("--idle <minutes>", "Auto-stop after this many idle minutes (0 disables; default 20, and 0 on a shared host)")
    .option("--no-daemon", "Skip the codecast daemon (browser + stream only; sessions cannot move there)")
    .option("--shared", "A host several people share, each with their own Linux user and logins: no laptop logins go there, every daemon is a peer, it never auto-stops")
    .option("--add-user <linux-user>", "Add a person to a shared host: their user, tools and daemon; prints the sign-ins they run there")
    .option("--github <login>", "With --add-user, let them ssh in with their GitHub account's public keys")
    .option("--team <team>", "With --shared, register it as a team machine of this team: teammates join it from the app")
    .option("--name <name>", "With --team, the name everyone sees (default: the host id)")
    .option("--git-identity <identity>", 'The identity commits on the host carry ("Name <email>"); default: this laptop\'s git config')
    .option("--service-user <name>", "Create a separate Mac login with SSH and passwordless sudo; preserves the current login")
    .option(CONFIRM_FLAG, CONFIRM_HELP)
    .option("--base", "Build codecast's base Mac image on this fresh AWS Mac instead (codecast maintainers): nothing personal goes on it")
    .action(async (id: string | undefined, o: { idle?: string; daemon: boolean; gitIdentity?: string; serviceUser?: string; base?: boolean; shared?: boolean; addUser?: string; github?: string; team?: string; name?: string; confirm?: string }) => {
      const h = await pickToChange(id, "no cloud host registered");
      if (o.github && !o.addUser) die("--github requires --add-user");
      if (o.team && !o.shared) die("--team registers a shared host: pass --shared with it");
      if (o.name && !o.team) die("--name names a team machine: pass --team with it");
      if (o.addUser && o.shared) die("--add-user adds a person to a host that is already shared: provision with --shared first, then --add-user");
      if ((o.serviceUser || o.base) && !isMacHost(h)) die(o.base ? "the base image is a Mac image" : "--service-user is currently supported for Mac hosts only");
      if (o.addUser) {
        const { addUserToHost } = await import("../browser/provisionLinux.js");
        const up = await ensureUp(h, (m) => console.log(fmt.muted(`  ${m}`)));
        const off = updatesOffRefusal(dialRemoteHost(up), up, o.confirm, provisionedLogin(o));
        if (off) die(off);
        try {
          const r = addUserToHost(dialRemoteHost(up), o.addUser, { github: o.github, address: up.address ?? h.address ?? h.id }, (m) => console.log(fmt.muted(`  ${m}`)));
          console.log(`${OK} ${o.addUser} added to ${h.id}`);
          console.log(`  ssh keys: ${r.keys}`);
          console.log(`  agents:   ${r.agents}`);
          console.log(`  units:    ${r.units}`);
          console.log(`\n  ${o.addUser} finishes on the host, with their own accounts:`);
          for (const step of r.steps) console.log(`    ${step}`);
        } catch (err) {
          die((err as Error).message);
        }
        return;
      }
      if (o.idle !== undefined && (!/^\d+$/.test(o.idle) || !Number.isSafeInteger(parseInt(o.idle, 10)))) die("Idle minutes must be a nonnegative whole number");
      if (o.shared && isMacHost(h)) die("--shared is for Linux hosts");
      if (o.shared && displayRefusal(h)) die(`--shared is not supported on ${h.provider} hosts yet`);
      // A shared host's owner daemon must be rewritten as a peer, or it stays a remote device on the laptop's logins.
      if (o.shared && !o.daemon) die("--shared needs the daemon step: it turns the owner's daemon into a peer");
      const { provisionLinuxHost, IDLE_WATCHDOG_VERSION } = await import("../browser/provisionLinux.js");
      const provision = hostHasSystemd(h) ? provisionLinuxHost : (await import("./providers/namespaceProvision.js")).provisionDevboxHost;
      console.log(`provisioning ${h.id} (${h.region})…`);
      const up = await ensureUp(h, (m) => console.log(fmt.muted(`  ${m}`)));
      const off = updatesOffRefusal(dialRemoteHost(up), up, o.confirm, provisionedLogin(o));
      if (off) die(off);
      // Shared stays shared, even provisioned from a laptop that never knew: the host keeps the record.
      const shared = o.shared === true || h.shared === true ||
        (!isMacHost(up) && remoteExec(dialRemoteHost(up), `test -e ${SHARED_HOST_MARKER} && echo shared || true`, 30_000).trim() === "shared");
      const idle = parseInt(o.idle ?? (shared ? "0" : "20"), 10);
      // The idle watchdog sees only the host's own login, so it would power off under everyone else.
      if (shared && idle !== 0) die("A shared host never auto-stops: its idle watchdog cannot see the other people's sessions", "drop --idle, or pass --idle 0");
      try {
        if (o.base) {
          const { buildMacBase } = await import("./provisionMac.js");
          const { login, desktop } = await buildMacBase(dialRemoteHost(up), (m) => console.log(fmt.muted(`  ${m}`)));
          patchHost(up.id, { user: login.user });
          await settleMacDesktop(up, login, desktop);
          console.log(fmt.muted(`  once both grants are on: cast hosts image ${up.id} --base`));
          return;
        }
        if (isMacHost(up)) {
          const { provisionMacHost } = await import("./provisionMac.js");
          let remote = dialRemoteHost(up);
          if (o.serviceUser) {
            const { provisionMacLogin } = await import("./macLogin.js");
            console.log(fmt.muted(`  preparing separate login ${o.serviceUser}…`));
            remote = provisionMacLogin(remote, o.serviceUser);
            patchHost(up.id, { user: remote.user });
          }
          const report = await provisionMacHost(remote, { skipDaemon: !o.daemon, gitIdentity: o.gitIdentity }, (m) => console.log(fmt.muted(`  ${m}`)));
          patchHost(up.id, { deviceId: report.deviceId, platform: "darwin", idleStopMinutes: 0, ...(o.daemon ? { setupUnfinished: undefined } : {}) });
          console.log(`${OK} Mac ready: ${report.version}, device ${report.deviceId}`);
          await settleMacDesktop(up, remote, report);
          await reportHostNow(up.id);
          console.log(fmt.muted("  Mac auto-stop is disabled. AWS dedicated host charges continue until the host is released."));
          return;
        }
        // The watchdog is part of the base stack, so the registry learns its
        // version when that lands: a later step that fails (the daemon restart
        // is refused while sessions are live) must not leave `cast hosts reach`
        // and forward-agent asking for a provision that already happened.
        const report = await provision(dialRemoteHost(up), {
          idleStopMinutes: idle, skipDaemon: !o.daemon, gitIdentity: o.gitIdentity, shared, maxRunMinutes: up.maxRunMinutes,
          // A shared host's browser runs as its own login, and any user on the box can reach its debugging port.
          onBaseInstalled: () => { patchHost(up.id, { idleStopMinutes: idle, watchdogVersion: IDLE_WATCHDOG_VERSION, ...(shared ? { shared: true, browserSync: false } : {}) }); },
        }, (m) => console.log(fmt.muted(`  ${m}`)));
        if (o.daemon) patchHost(up.id, { setupUnfinished: undefined });
        await reportHostNow(up.id);
        console.log(`${OK} ${h.id} is a full remote service`);
        console.log(`  chrome:   ${report.chrome.trim()}`);
        console.log(`  cast:     ${report.cast.trim()}`);
        console.log(`  claude:   ${report.claude.trim()}`);
        console.log(`  services: ${report.services.trim()}`);
        console.log(`  daemon:   ${report.device.trim()}`);
        console.log(`  git key:  ${report.git.trim()}`);
        console.log(`  agents:   ${report.agents.trim()}`);
        console.log(`  tools:    ${report.tools.trim()}`);
        console.log(fmt.muted(`  ${idleStopLine(idle, !hostHasSystemd(up))}`));
        if (!displayRefusal(up)) console.log(fmt.muted(`  watch it: cast hosts view`));
        if (shared && o.team) {
          console.log(fmt.muted("  registering it as a team machine…"));
          const args = ["hosts", "team", "register", "--team", o.team, "--name", o.name ?? h.id, ...(up.address ? ["--address", up.address] : [])];
          const reg = remoteExec(dialRemoteHost(up), `PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH" cast ${args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ")} 2>&1`, 180_000);
          console.log(reg.trim().split("\n").map((l) => `  ${l}`).join("\n"));
        } else if (shared) {
          console.log(fmt.muted(`\n  shared host: your logins are on your user (${up.user}), its only sudoer; nobody else's go there`));
          console.log(fmt.muted(`  let teammates join it from the app: cast hosts provision ${h.id} --shared --team <team>`));
        }
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("update [id]")
    .description("Put the latest cast release on a host, check it runs there, then restart its daemon onto it")
    .option("--from-checkout", "Install a build of this checkout instead, to try an unreleased fix (the host stops taking updates until it is back on a release)")
    .option("--no-restart", "Install and check the new cast, but leave the running daemon alone")
    .option("--force", "Restart even when that would end the sessions in the daemon's own tmux server")
    .option(CONFIRM_FLAG, CONFIRM_HELP)
    .action(async (id: string | undefined, o: { restart: boolean; force?: boolean; fromCheckout?: boolean; confirm?: string }) => {
      const h = await pickToChange(id, "no linux host registered");
      const { hostIdleWatchdogCurrent } = await import("../browser/provisionLinux.js");
      const { hostCastPlatform, updateHostCast } = await import("./updateHost.js");
      console.log(`updating ${h.id} (${h.region})…`);
      const up = await ensureUp(h, (m) => console.log(fmt.muted(`  ${m}`)));
      const remote = dialRemoteHost(up);
      const platform = hostCastPlatform(up);
      const off = updatesOffRefusal(remote, up, o.confirm);
      if (off) die(off);
      try {
        const { version, restart } = updateHostCast(remote, platform, { restart: o.restart, force: o.force, source: o.fromCheckout ? "checkout" : "release" }, (m) => console.log(fmt.muted(`  ${m}`)));
        console.log(`${OK} cast ${version} is installed on ${up.id}${platform !== "darwin" ? " and runs there" : ""}`);
        if (!restart) console.log(fmt.muted("  the running daemon is untouched; `cast hosts update` without --no-restart moves it over"));
        else if ("refused" in restart) die(restart.refused);
        else console.log(`${OK} ${platform === "darwin" ? `daemon restarted onto ${version} in ${remote.user}'s desktop session` : `daemon restarted onto ${version} (pid ${restart.pid})`}`);
      } catch (err) {
        die((err as Error).message);
      }
      if (platform === "darwin") return;
      // The bundle is not the whole host: provisioning writes the idle watchdog
      // and its probe, so an update leaves them at whatever version the host was
      // last provisioned with. Compare the script itself rather than a recorded
      // version, which a host provisioned by an older build never wrote down.
      const current = hostIdleWatchdogCurrent(remote);
      if (current === false) console.log(fmt.muted("  its idle watchdog is not the one this build installs; `cast hosts provision` brings that over"));
      if (current === null) console.log(fmt.muted("  could not read its idle watchdog, so whether it matches this build is unknown"));
    });

  hosts
    .command("wake [id]")
    .description("Start a sleeping host and wait until it accepts connections")
    .action(async (id: string | undefined) => {
      const h = pick(id, "no linux host registered");
      try {
        const up = await ensureUp(h, (m) => console.log(fmt.muted(`  ${m}`)));
        console.log(`${OK} ${up.id} is awake at ${fmt.highlight(up.address ?? "(no address)")}`);
        const { learnHostDeviceId, readyHostHome, remoteRepoPath } = await import("../cloud/prepare.js");
        const hostDevice = await learnHostDeviceId(up, dialRemoteHost(up));
        console.log(
          hostDevice
            ? `  device: ${fmt.muted(hostDevice)}`
            : fmt.muted("  no codecast daemon answered — `cast hosts provision` if sessions should run there"),
        );
        // The host-home steps; step 1 pushes the agent logins, so a wake
        // from here refreshes them without the daemon (which never sees this
        // path). Skipped on a box with no daemon: nothing to log in to yet.
        const localGitRoot = cwdGitRoot();
        const home = await readyHostHome(dialRemoteHost(up), {
          cloudId: up.id, localGitRoot, repoPath: localGitRoot ? remoteRepoPath(dialRemoteHost(up), localGitRoot) : undefined,
          onProgress: (m) => console.log(fmt.muted(`  ${m}`)), skipLogins: !hostDevice,
        });
        for (const l of loginsReportLines(home.logins)) console.log(`  ${l}`);
        if (home.tools) console.log(`  tools: ${summarizeHostTools(home.tools)}`);
      } catch (err) {
        die((err as Error).message);
      }
    });

  // The operator's manual repair and the e2e check for the agent-auth push.
  hosts
    .command("sync-auth [id]", { hidden: true })
    .description("Push this laptop's agent logins (codex, grok, gemini, opencode, pi + settings.json provider keys) to a host now")
    .option("--json", "Machine-readable outcome")
    .action(async (id: string | undefined, o: { json?: boolean }) => {
      const h = pick(id, "no host registered");
      const say = (m: string) => { if (!o.json) console.log(fmt.muted(`  ${m}`)); };
      try {
        const { learnHostDeviceId, pushAgentLoginsNow } = await import("../cloud/prepare.js");
        const up = await ensureUp(h, say);
        const remote = await withReservation(dialRemoteHost(up));
        await learnHostDeviceId(up, remote);
        const r = await pushAgentLoginsNow(remote, { localGitRoot: cwdGitRoot(), onProgress: say });
        if (o.json) { console.log(JSON.stringify({ host: up.id, ...r }, null, 2)); return; }
        for (const l of loginsReportLines(r)) console.log(`${l.startsWith("agent logins: not") ? fmt.warning(icons.cross) : l.startsWith("agent logins:") ? OK : l.startsWith("agent logins") ? fmt.warning(icons.cross) : " "} ${l}`);
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("tools [id]")
    .description("Check (and install, user-locally) the runtimes and tools the repo here and your mirrored hooks/skills need on a host")
    .option("--check", "Report only; install nothing")
    .option("--json", "Machine-readable report")
    .action(async (id: string | undefined, o: { check?: boolean; json?: boolean }) => {
      const h = await pickToChange(id, "no host registered");
      const say = (m: string) => { if (!o.json) console.log(fmt.muted(`  ${m}`)); };
      try {
        const { toolsForPrepare } = await import("../cloud/prepare.js");
        const up = await ensureUp(h, say);
        const report = toolsForPrepare(dialRemoteHost(up), say, { localGitRoot: cwdGitRoot(), install: !o.check });
        if (!report) die("the host did not answer the tools check");
        if (o.json) { console.log(JSON.stringify({ host: up.id, ...report }, null, 2)); return; }
        const bad = report.missing.length > 0 || report.unsupported.length > 0;
        console.log(`${bad ? fmt.warning(icons.cross) : OK} ${up.id}  tools: ${summarizeHostTools(report)}`);
        for (const t of [...report.ok, ...report.installed]) console.log(`  ${fmt.muted(`${report.installed.includes(t) ? "installed" : "ok"} ${t.tool}${t.version ? ` ${t.version}` : ""}`)}`);
        for (const m of report.mcp ?? []) if (m.status === "ok") console.log(`  ${fmt.muted(`mcp ${m.harness}/${m.name} ok (${m.command})`)}`);
        for (const l of hostToolsDetailLines(report).filter((l) => !l.startsWith("installed"))) console.log(`  ${fmt.warning(l)}`);
        if (report.mcpOverridesWritten) console.log(fmt.muted("  ~/.codecast/host-mcp-overrides.json rewritten on the host — the next mirror push applies it"));
      } catch (err) {
        die((err as Error).message);
      }
    });

  // What the app's Machines page shows about each host that only this laptop
  // knows (AWS state, cost, images, logins held back). The daemon runs this in
  // a child every 15 minutes and after each web action (cloud/hostReports.ts):
  // its AWS calls block, so they never run on the daemon's loop.
  hosts
    .command("report", { hidden: true })
    .description("Print each host's laptop-side report for the Machines page as JSON (internal; the daemon runs this)")
    .option("--json", "One JSON array of { host_device_id, report }")
    .action(async () => {
      const { buildCloudHostReport } = await import("../cloud/hostReports.js");
      const out = [];
      for (const h of readHosts()) {
        if (!h.deviceId) continue;
        try { out.push({ host_device_id: h.deviceId, report: buildCloudHostReport(h, deviceId()) }); }
        catch (err) { out.push({ host_device_id: h.deviceId, error: (err as Error).message }); }
      }
      console.log(JSON.stringify(out));
    });

  hosts
    .command("image [id]")
    .description("Capture a prepared host as a machine image; cast hosts create then starts new hosts from it")
    .option("--list", "List this account's codecast images instead")
    .option("--delete <ami>", "Delete a saved image and its snapshot")
    .option("--base", "Scrub this host of everything personal and capture it as codecast's base image (codecast maintainers)")
    .option("--publish-base", "Make the newest base image public, copying it to every base region (rerun until each is public)")
    .action(async (id: string | undefined, o: { list?: boolean; delete?: string; base?: boolean; publishBase?: boolean }) => {
      const h = pick(id, "no host registered");
      if (!hostProvider(h).images) die("images are for AWS hosts");
      const { aws, createImageArgs, imageName, listImages } = await import("./image.js");
      const platform = h.platform ?? "linux";
      const opts = { region: h.region ?? "us-west-2", profile: h.profile };
      try {
        if (o.delete) {
          const { deleteImage } = await import("./image.js");
          deleteImage(opts, o.delete);
          console.log(`${OK} deleted ${o.delete} and its snapshot`);
          return;
        }
        if (o.list) {
          const images = listImages(opts, platform);
          if (!images.length) console.log(fmt.muted("  no codecast images yet"));
          for (const i of images) console.log(`  ${i.id}  ${i.name}  ${fmt.muted(i.created)}${i.source ? fmt.muted(`  from ${i.source}`) : ""}`);
          return;
        }
        if (o.publishBase) {
          const { publishBaseImages } = await import("./image.js");
          for (const line of publishBaseImages(opts, platform)) console.log(`  ${line}`);
          return;
        }
        // From here on the host is scrubbed, or its disk written out and copied.
        const kept = await writesRefused(h);
        if (kept) die(kept);
        if (o.base) {
          if (platform !== "darwin") die("the base image is a Mac image");
          // AWS shares no encrypted snapshot publicly, and none can be decrypted later.
          const root = aws(opts, ["ec2", "describe-volumes", "--filters", `Name=attachment.instance-id,Values=${h.id}`]).Volumes ?? [];
          if (root.some((v: { Encrypted?: boolean }) => v.Encrypted)) die("this host's disk is encrypted, and AWS cannot make an image of it public; build the base on an unencrypted root volume");
          const { baseImageName, createBaseImageArgs, macBaseScrubScript } = await import("./image.js");
          const { shq } = await import("../remote/session-move.js");
          const scrub = remoteExec(await probedRemoteHost(h), `bash -c ${shq(macBaseScrubScript())}`, 120_000);
          if (!scrub.includes("MAC-BASE-SCRUBBED")) die(`scrub did not finish: ${scrub.slice(-400)}`);
          const name = baseImageName(platform);
          const out = aws(opts, createBaseImageArgs(h.id, platform, name));
          console.log(`${OK} ${out.ImageId}  ${name}  (the host restarts for a consistent snapshot; its SSH keys are gone now)`);
          console.log(fmt.muted("  once AWS finishes it: cast hosts image --publish-base, rerun until every region is public"));
          return;
        }
        // The image is taken without a reboot, so a write still in the page
        // cache misses the snapshot: union-line-1's clones got branch refs whose
        // objects never reached disk, and every fetch on them failed
        // (2026-10-23). A stopped host has nothing in flight.
        const state = aws(opts, ["ec2", "describe-instances", "--instance-ids", h.id]).Reservations?.[0]?.Instances?.[0]?.State?.Name;
        if (state !== "stopped") {
          try {
            remoteExec(await probedRemoteHost(h), "sync", 120_000);
          } catch (err) {
            die(`could not flush the host's disk before the snapshot (${(err as Error).message}); stop it with cast hosts sleep and capture it stopped`);
          }
        }
        const name = imageName(platform, h.id);
        const out = aws(opts, createImageArgs(h.id, platform, name));
        console.log(`${OK} ${out.ImageId}  ${name}`);
        console.log(fmt.muted("  AWS finishes the snapshot in the background (minutes); cast hosts create uses the newest available image when --image is not given"));
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("setup [id]")
    .description("Apply the declared machine setup to a host: the repo's .codecast/workspace.toml [host] and your ~/.codecast/host.toml (packages, services, commands)")
    .option("--force", "Apply again even when the host is in step")
    .option("--json", "Machine-readable report")
    .action(async (id: string | undefined, o: { force?: boolean; json?: boolean }) => {
      const h = await pickToChange(id, "no host registered");
      const say = (m: string) => { if (!o.json) console.log(fmt.muted(`  ${m}`)); };
      try {
        const { runHostSetup, describeHostSetup } = await import("../cloud/hostSetup.js");
        const { remoteRepoPath } = await import("../remote/session-move.js");
        const up = await ensureUp(h, say);
        const host = dialRemoteHost(up);
        // Outside a repo (the daemon runs this for the app), the host's registered laptop checkout names the repo.
        const { readProjectRegistrations } = await import("../cloud/mirror/projectRefresh.js");
        const root = cwdGitRoot() ?? readProjectRegistrations(host).filter((p) => !p.retired && fs.existsSync(p.sourceRoot)).sort((a, b) => a.targetRoot.length - b.targetRoot.length)[0]?.sourceRoot;
        const { resolveHostSpec } = await import("../cloud/hostSetup.js");
        const declared = resolveHostSpec({ repoRoot: root });
        // Simulators first, driven from here (Xcode comes from this laptop, sim/provision.ts): a
        // selected but unlicensed Xcode stops every /usr/bin developer shim the setup script runs.
        let sims: { state?: string; steps?: string[]; error?: string } | undefined;
        if (declared.simulators?.length && up.platform === "darwin") {
          const { provisionSimHost, describeSimHost } = await import("../sim/provision.js");
          try {
            const r = provisionSimHost(host, declared.simulators, say);
            sims = { state: describeSimHost(r.after), steps: r.steps };
          } catch (err) {
            sims = { error: (err as Error).message };
          }
        }
        const { report, spec } = runHostSetup(host, { repoRoot: root, repoPath: root ? remoteRepoPath(host, root) : undefined, force: o.force, spec: declared });
        if (o.json) { console.log(JSON.stringify({ host: up.id, spec, ...report, ...(sims ? { simulators: sims } : {}) }, null, 2)); return; }
        console.log(`${report.ok ? OK : fmt.warning(icons.cross)} ${up.id}  ${describeHostSetup(report, spec)}`);
        if (sims) console.log(`${sims.error ? fmt.warning(icons.cross) : OK} ${up.id}  simulators: ${sims.error ?? `${sims.state}${sims.steps?.length ? ` (${sims.steps.join(", ")})` : ""}`}`);
        if (!report.ok || sims?.error) process.exitCode = 1;
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("key [id]")
    .description("The host's git device key: print it, check what it can reach, or grant it on GitHub with gh")
    .option("--repo <origin>", "The origin to probe/grant (default: this directory's `git remote get-url origin`)")
    .option("--check", "Probe read/write access only; print nothing to paste")
    .option("--grant", "Add it as a deploy key with write access through `gh` (checks `gh auth status` first)")
    .option("--account", "With --grant: add it to your GitHub account instead, so the host reaches every repository you can (gh needs the admin:public_key scope)")
    .option("--git-identity <identity>", 'The identity commits on the host carry ("Name <email>"); default: this laptop\'s git config')
    .action(async (id: string | undefined, o: { repo?: string; check?: boolean; grant?: boolean; account?: boolean; gitIdentity?: string }) => {
      const h = await pickToChange(id, "no linux host registered");
      const localGitRoot = cwdGitRoot();
      const origin = o.repo ?? repoOrigin(localGitRoot);
      if (!origin) die("no repository here to probe against", "run it inside a repo, or pass --repo <origin>");
      const say = (m: string) => console.log(fmt.muted(`  ${m}`));
      try {
        const { ensureHostGitReady } = await import("../cloud/hostGit.js");
        const { learnHostDeviceId, remoteRepoPath } = await import("../cloud/prepare.js");
        const up = await ensureUp(h, say);
        const remote = dialRemoteHost(up);
        await learnHostDeviceId(up, remote);
        const probe = () => ensureHostGitReady(remote, {
          localGitRoot,
          origin,
          repoPath: localGitRoot ? remoteRepoPath(remote, localGitRoot) : undefined,
          gitIdentity: o.gitIdentity,
          identitiesOnly: readHosts().find((r) => r.id === h.id)?.gitAccess?.write === true,
          keyComment: h.id,
          onProgress: say,
        });
        let state = probe();
        recordGitState(h.id, state);
        if (!state.pubkey) die("the host minted no key", "ssh-keygen is missing there — `cast hosts provision` installs the base packages");
        if (o.grant && !state.access.write) {
          const r = o.account ? grantAccountKey(state.pubkey, h.id) : grantDeployKey(state.pubkey, origin, h.id);
          if (r.ok) {
            say(o.account ? "key added to your GitHub account — re-probing" : "deploy key added with write access — re-probing");
            state = probe();
            recordGitState(h.id, state);
          } else {
            console.log(`${fmt.warning(icons.cross)} ${r.error}`);
          }
        }
        printKeyReport(h, state, origin, { check: o.check });
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("forward-agent <id>")
    .description("Forward this laptop's ssh-agent to the host over one held connection (opt-in; the host can then use every key in it)")
    .option("--off", "Stop forwarding; the daemon closes the bridge within a minute")
    .action((id: string, o: { off?: boolean }) => {
      const h = pick(id, "no host registered");
      if (o.off) {
        patchHost(h.id, { forwardAgent: false });
        console.log(`${OK} agent bridge to ${h.id} is off — the daemon closes it within a minute`);
        return;
      }
      const refusal = forwardAgentRefusal(h);
      if (refusal) die(`cannot enable the agent bridge to ${h.id}`, refusal);
      if (!process.env.SSH_AUTH_SOCK) console.log(fmt.warning("  this shell has no SSH_AUTH_SOCK; the daemon forwards its own agent, if it has one"));
      patchHost(h.id, { forwardAgent: true });
      console.log(`${OK} agent bridge to ${h.id} is on — the daemon opens it within a minute while the host is awake`);
      console.log(fmt.warning(`  ${AGENT_BRIDGE_SECURITY_NOTE}`));
    });

  hosts
    .command("reach [idOrFolder] [folder]")
    .description("Mount a folder from this laptop on a host at the same path; the host reads and edits the files here in place (no copy)")
    .option("--read-only", "The host can read the folder but not change it")
    .option("--off", "Stop reaching the folder; the daemon unmounts it")
    .option("--no-wait", "Return without waiting for the daemon to mount it")
    .addHelpText("after", [
      "",
      "  cast hosts reach                      every reached folder and its state",
      "  cast hosts reach ~/notes              reach a folder on the default host",
      "  cast hosts reach <id> ~/notes --off   stop reaching it",
      "",
      "The folder is served from this laptop by a sandboxed sftp-server that can touch nothing outside it,",
      "over one ssh connection the daemon holds while the host is awake. It is there only while this laptop is.",
    ].join("\n"))
    .action(async (a: string | undefined, b: string | undefined, o: { readOnly?: boolean; off?: boolean; wait?: boolean }) => {
      const rows = readHosts();
      const named = a && rows.some((r) => r.id === a);
      const id = named ? a : undefined;
      const folder = named ? b : a;
      if (!named && b) die(`no host ${a}`, "cast hosts ls lists them");
      if (!folder) {
        const shown = rows.filter((h) => (!id || h.id === id) && h.reach?.length);
        if (!shown.length) { console.log(fmt.muted("no folders reached — cast hosts reach <folder>")); return; }
        for (const h of shown) {
          console.log(fmt.highlight(h.id));
          for (const line of hostReachLines(h)) console.log(`  ${line}`);
        }
        return;
      }
      const h = pick(id, "no host registered");
      let p: string;
      try { p = normalizeReachFolder(folder); } catch (err) { die((err as Error).message); }
      if (o.off) {
        const left = (h.reach ?? []).filter((f) => f.path !== p);
        if (left.length === (h.reach ?? []).length) die(`${p} is not reached on ${h.id}`, `cast hosts reach ${h.id} lists what is`);
        patchHost(h.id, { reach: left });
        console.log(`${OK} ${p} is no longer reached on ${h.id} — the daemon unmounts it within seconds`);
        return;
      }
      if (process.platform !== "darwin") die("reaching a folder needs macOS on this machine", "its sandbox is what confines the host to the folder");
      const refusal = reachHostRefusal(h);
      if (refusal) die(`cannot reach a folder on ${h.id}`, refusal);
      const entry: ReachFolder = { path: p, ...(o.readOnly ? { readOnly: true } : {}), addedAt: Date.now() };
      patchHost(h.id, { reach: [...(h.reach ?? []).filter((f) => f.path !== p), entry] });
      const ro = o.readOnly ? " read-only" : "";
      console.log(`${OK} ${p} is reached${ro} on ${h.id}, at the same path there`);
      console.log(fmt.muted(`  the host reads${o.readOnly ? "" : " and writes"} these files on this laptop in place; nothing outside the folder is reachable. Stop: cast hosts reach ${h.id} ${p} --off`));
      if (o.wait === false) return;
      const settled = await awaitReachSettled(h.id, p, entry.addedAt, 60_000);
      if (!settled) { console.log(fmt.warning(`  not mounted yet — the daemon picks it up within a minute; cast hosts reach shows its state`)); return; }
      const line = reachLine(entry, { state: settled.state as never, ...(settled.detail ? { detail: settled.detail } : {}), since: Date.now() }, 0);
      console.log(settled.state === "mounted" ? `  ${line}` : fmt.warning(`  ${line}`));
      if (settled.state === "refused") process.exitCode = 1;
    });

  hosts
    .command("sync [id]")
    .description("Mirror this laptop's instruction files and agent config (~/.claude, ~/.codex, …) to a host, or to every reachable one")
    .option("--dry-run", "Show what would ship — files, kinds, what was skipped or scrubbed — without pushing")
    .option("--json", "Machine-readable output")
    .option("--bundle-out <file>", "Also write the bundle to this file (0600)")
    .option("--take-over", "Take ownership of a host another laptop last mirrored")
    .action(async (id: string | undefined, o: { dryRun?: boolean; json?: boolean; bundleOut?: string; takeOver?: boolean }) => {
      const { buildHomeMirror, mirrorHomeToHost, writeBundleFile } = await import("../cloud/mirror/push.js");
      const { isCloudMirrorEnabled } = await import("../config/types.js");
      const { listScalewayHosts, remoteHome } = await import("../remote/session-move.js");
      const { readProjectRegistrations } = await import("../cloud/mirror/projectRefresh.js");
      const { reachableCredentialHosts } = await import("../browser/cloudHost.js");
      const { isCiReservation } = await import("@codecast/shared/contracts");
      const config = (await import("../config/readLocalConfig.js")).readLocalConfig();
      if (!isCloudMirrorEnabled(config) && !o.dryRun) {
        die("the home mirror is off", "`cast config cloud_mirror_enabled true` to turn it on");
      }
      const choice = await syncChoice(id ? pick(id, "no host registered") : undefined);
      if ("refused" in choice) die(choice.refused);
      const previewHost = choice.preview;
      const previewRemote = previewHost ? await connectedRemoteHost(previewHost) : null;
      const previewHome = previewRemote ? remoteHome(previewRemote) : previewHost?.address ? remoteHome(toRemoteHost(previewHost)) : "/home/ubuntu";
      let preview;
      try {
        preview = await buildHomeMirror({ config, hostHome: previewHome, takeOver: o.takeOver, projects: previewHost && previewRemote ? readProjectRegistrations(previewRemote, undefined, previewHost.id) : [] });
      } catch (err) {
        die((err as Error).message);
      }
      if (o.bundleOut) {
        writeBundleFile(path.resolve(o.bundleOut), preview.bytes);
        if (!o.json) console.log(fmt.muted(`  bundle written to ${o.bundleOut}`));
      }
      const s = preview.summary;
      if (o.dryRun) {
        if (o.json) {
          console.log(JSON.stringify({ hash: preview.hash, target_home: previewHome, ...s }, null, 2));
          return;
        }
        console.log(`${fmt.highlight("home mirror")}  ${fmt.muted(`${s.files.length} files, ${(s.totalBytes / 1024).toFixed(0)} KiB, ${preview.hash.slice(0, 8)} → ${previewHome}`)}`);
        for (const f of s.files) console.log(`  ${f.path.padEnd(56)} ${fmt.muted(`${f.kind.padEnd(16)} ${f.mode} ${String(f.size).padStart(8)}`)}`);
        if (s.skipped.length) {
          console.log(`  ${fmt.warning("skipped")}`);
          for (const k of s.skipped) console.log(`    ${k.path}  ${fmt.muted(k.reason)}`);
        }
        if (s.scrubbed.length) {
          console.log(`  ${fmt.warning("scrubbed")}`);
          for (const k of s.scrubbed) console.log(`    ${k}`);
        }
        if (s.excludesApplied.length) console.log(`  ${fmt.muted(`excludes applied: ${s.excludesApplied.join(", ")}`)}`);
        for (const warning of s.warnings) console.log(`  ${fmt.warning(`compatibility: ${warning}`)}`);
        console.log(`  git identity: ${s.gitIdentity.email ? `${s.gitIdentity.name ?? ""} <${s.gitIdentity.email}>`.trim() + fmt.muted(" (shipped by the host git setup, not the mirror)") : fmt.muted("none found")}`);
        if (!isCloudMirrorEnabled(config)) console.log(fmt.muted("  (the mirror is off: cloud_mirror_enabled=false)"));
        return;
      }
      const results: Array<{ host: string; outcome: string; ok: boolean }> = [];
      const say = (m: string) => { if (!o.json) console.log(fmt.muted(`  ${m}`)); };
      if (id) {
        const h = pick(id, "no host registered");
        // A CI machine holds no one's home or credentials; its runs bring only their own per-job secrets.
        if (isCiReservation({ reserved_for: h.reservedFor })) die(`${h.id} is reserved for CI (${h.reservedFor}) and takes no home mirror`, "sync a host that is not a CI pool machine");
        const up = await ensureUp(h, say);
        const r = await mirrorHomeToHost(dialRemoteHost(up), { onProgress: say, force: true, takeOver: o.takeOver, config }).catch((err) => ({ pushed: false, reason: (err as Error).message, changed: 0, skipped: undefined, result: undefined, hash: undefined }));
        results.push({ host: up.id, outcome: describeOutcome(r), ok: r.pushed || r.skipped === "in step" || r.skipped === "takes no home" });
      } else {
        const reachable = await reachableCredentialHosts(listScalewayHosts());
        if (!reachable.length) {
          if (o.json) { console.log("[]"); return; }
          die("no host is reachable right now", "`cast hosts sync <id>` wakes one; a sleeping host gets the mirror on its next wake");
        }
        for (const h of reachable) {
          const r = await mirrorHomeToHost(h, { onProgress: say, force: true, takeOver: o.takeOver, config }).catch((err) => ({ pushed: false, reason: (err as Error).message, changed: 0, skipped: undefined, result: undefined, hash: undefined }));
          results.push({ host: `${h.user}@${h.address}`, outcome: describeOutcome(r), ok: r.pushed || r.skipped === "in step" || r.skipped === "takes no home" });
        }
      }
      if (o.json) { console.log(JSON.stringify(results, null, 2)); return; }
      for (const r of results) console.log(`${r.ok ? OK : fmt.warning(icons.cross)} ${r.host}  ${r.outcome}`);
    });

  hosts
    .command("view [id]")
    .description("Live view of the host's screen — VLC (RTSP) or any browser (HLS), over an SSH tunnel")
    .option("--vlc", "Open it in VLC")
    .action(async (id: string | undefined, o: { vlc?: boolean }) => {
      const h = displayHost(id);
      const up = await ensureUp(h, (m) => console.log(fmt.muted(`  ${m}`)));
      const { ensureViewTunnel } = await import("../browser/liveView.js");
      try {
        const v = await ensureViewTunnel(dialRemoteHost(up));
        console.log(`${OK} live view is up${v.tunnelPid ? ` (tunnel pid ${v.tunnelPid})` : " (reusing the existing tunnel)"}`);
        console.log(`  VLC:     ${fmt.highlight(v.rtsp)}`);
        console.log(`  browser: ${fmt.highlight(v.hls)}`);
        console.log(fmt.muted("  the stream only encodes while someone is watching; closing the player stops it"));
        if (o.vlc) {
          try {
            execFileSync("open", ["-a", "VLC", v.rtsp], { stdio: "ignore", timeout: 10_000 });
            console.log(`${OK} opened in VLC`);
          } catch {
            console.log(fmt.warning("  VLC is not installed — `brew install --cask vlc`, or open the browser URL"));
          }
        }
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("vnc [id]")
    .description("The host's whole screen, with mouse and keyboard, in codecast: anything outside the agent's tab")
    .option("--no-open", "Print the link without opening it")
    .option("--novnc", "Open noVNC's own page over an SSH tunnel instead (for a host with no codecast daemon yet)")
    .option("--stop", "Close the noVNC tunnel now instead of when it goes idle")
    .action(async (id: string | undefined, o: { open: boolean; novnc?: boolean; stop?: boolean }) => {
      const h = displayHost(id);
      const { ensureVncTunnel, closeHostTunnel, TUNNEL_IDLE_SECONDS } = await import("../browser/liveView.js");
      if (o.stop) {
        if (!h.address) die(`${h.id} has no address; it is asleep, so no tunnel is open`);
        console.log(closeHostTunnel(await probedRemoteHost(h), "vnc") ? `${OK} VNC tunnel closed` : fmt.muted("no VNC tunnel was open"));
        return;
      }
      const up = await ensureUp(h, (m) => console.log(fmt.muted(`  ${m}`)));
      const openLink = (url: string) => {
        console.log(`  ${fmt.highlight(url)}`);
        if (o.open) {
          try { execFileSync("open", [url], { stdio: "ignore", timeout: 10_000 }); } catch { /* headless shell */ }
        }
      };
      // The codecast pane: this laptop's daemon forwards the host's screen
      // (cloud/hostForward.ts), so it needs the host's device id, which the
      // host learns the first time a session is placed there.
      if (up.deviceId && !o.novnc) {
        const { webBaseUrl } = await import("../config/readLocalConfig.js");
        console.log(`${OK} ${up.id}'s screen opens in codecast`);
        openLink(`${webBaseUrl()}/browser?screen=${encodeURIComponent(up.deviceId)}`);
        console.log(fmt.muted("  for a page's own sign-in, Take the wheel in the session's browser view is closer"));
        return;
      }
      try {
        const v = await ensureVncTunnel(dialRemoteHost(up));
        console.log(`${OK} VNC is up${v.tunnelPid ? ` (tunnel pid ${v.tunnelPid})` : " (reusing the existing tunnel)"}`);
        openLink(v.url);
        console.log(fmt.muted(`  the tunnel closes ${TUNNEL_IDLE_SECONDS / 60} minutes after the last viewer leaves, so the host can still sleep (--stop closes it now)`));
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("shot [id]")
    .description("One screenshot of the host's screen, saved locally")
    .action(async (id: string | undefined) => {
      const h = displayHost(id);
      const up = await ensureUp(h, (m) => console.log(fmt.muted(`  ${m}`)));
      const { machineShot } = await import("../browser/liveView.js");
      try {
        console.log(machineShot(dialRemoteHost(up)));
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("sleep [id]")
    .description("Stop a host so it stops costing money")
    .action((id: string | undefined) => {
      const h = pick(id, "no stoppable host registered");
      try {
        stopHost(h);
        console.log(`${OK} ${h.id} is stopping — it will cost only its disk until something wakes it`);
      } catch (err) {
        die((err as Error).message);
      }
    });

  hosts
    .command("autoscale [id] [state]")
    .description("Show or set a Linux host's autoscale: when no awake host has room, wake a sleeping one, then launch more like it")
    .option("--max <n>", `Hosts it may add (${CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES.join(", ")})`)
    .option("--size <type>", `Instance type of added hosts (${CLOUD_HOST_OFFERED_SIZES.map((s) => s.type).join(", ")})`)
    .action(async (id: string | undefined, state: string | undefined, o: { max?: string; size?: string }) => {
      const h = pick(id, "no host registered");
      if (!h.deviceId) die(`${h.id} has no codecast device yet`, "`cast hosts provision` it first");
      const { client, api, token } = await (await import("../remote/cli.js")).convexClient();
      const devices: any[] = await client.query(api.devices.listDevices, { api_token: token });
      const current = devices.find((d) => d.device_id === h.deviceId)?.cloud_autoscale;
      if (!state) {
        console.log(current?.enabled
          ? `${h.id}: autoscale on, adds up to ${current.max_extra} ${current.size} host${current.max_extra === 1 ? "" : "s"}`
          : `${h.id}: autoscale off`);
        return;
      }
      if (state !== "on" && state !== "off") die("state is on or off");
      const policy = {
        enabled: state === "on",
        max_extra: o.max ? Number(o.max) : current?.max_extra ?? CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES[0],
        size: o.size ?? current?.size ?? CLOUD_AUTOSCALE_DEFAULT_SIZE,
      };
      try {
        await client.mutation(api.cloud.setCloudAutoscale, { api_token: token, host_device_id: h.deviceId, ...policy });
      } catch (err) {
        die(cliErrorMessage(err));
      }
      console.log(`${OK} ${h.id}: autoscale ${policy.enabled ? `on, adds up to ${policy.max_extra} ${policy.size} host${policy.max_extra === 1 ? "" : "s"}` : "off"}`);
    });

  registerHostRmCommand(hosts, die);

  return hosts;
}

function describeOutcome(r: { pushed: boolean; changed?: number; hash?: string; reason?: string; skipped?: string; result?: { host_edited: string[]; pruned: string[]; errors: unknown[] } | undefined }): string {
  if (r.pushed) {
    const extra = [
      r.result?.host_edited.length ? `${r.result.host_edited.length} host-edited kept` : "",
      r.result?.pruned.length ? `${r.result.pruned.length} pruned` : "",
      r.result?.errors.length ? `${r.result.errors.length} error(s)` : "",
    ].filter(Boolean).join(", ");
    return `mirrored ${r.changed ?? 0} changed file(s) (${(r.hash ?? "").slice(0, 8)})${extra ? ` — ${extra}` : ""}`;
  }
  if (r.skipped === "takes no home") return `nothing sent: ${r.reason}`;
  if (r.skipped === "in step") return `in step (${(r.hash ?? "").slice(0, 8)})`;
  return `incomplete: ${r.reason ?? "mirror did not finish"}`;
}

/** Mount the group at the top level as `cast hosts`. */
export function registerHostsCommand(program: Command): Command {
  return buildHostsCommand(program);
}
