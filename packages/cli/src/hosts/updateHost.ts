/**
 * Keep a host's cast current: `cast hosts update` and the host prep every
 * cloud wake, placement and migration runs (cloud/prepare.ts readyHostHome)
 * both go through here. The prep brings a host that takes automatic updates to
 * this laptop's version, and leaves any other at its own as long as it is new
 * enough to start work on (castForPrepare).
 *
 * A host runs the published release, so forced updates and the Settings
 * Update button reach it like any other client. A build of this checkout
 * (`--from-checkout`) is for trying an unreleased fix: the updater treats it as
 * a dev build and refuses every update, so a host left on one fell behind
 * (1.1.160 for four days and nine releases on 2026-10-04; 1.1.178 kept
 * retrying undeliverable station wakes after 1.1.179 shipped, 2026-10-16).
 */
import { compareVersions } from "../browser/engine.js";
import { hostHasSystemd, isMacHost } from "./providers/registry.js";
import { restartDevboxDaemon } from "./providers/namespaceProvision.js";
import { cliSourceVersion, hasHostBuildSource, installLinuxCast, restartHostDaemon } from "../browser/provisionLinux.js";
import { HostCastBehind, latestReleaseVersion, releaseFor, type CastRelease, type HostCastSource } from "./installRelease.js";
import { getVersion } from "../cliVersion.js";
import { remoteExec } from "../browser/remote.js";
import type { RemoteHost } from "../remote/session-move.js";
import { installMacCast } from "./updateMac.js";
import { MAC_HOST_PATH, restartMacDaemon } from "./provisionMac.js";
import { noteInHostLog, readHostUpdates, restartHeldBy, startedBy, WORK_UNKNOWN } from "./startRestart.js";
import { SAFE_RECEIVER_VERSION } from "../cloud/mirror/receiver.js";

export type HostCastPlatform = "linux" | "darwin" | "devbox";

/** Which build a registered host takes. */
export function hostCastPlatform(entry: { platform?: string; provider?: string }): HostCastPlatform {
  return isMacHost(entry) ? "darwin" : hostHasSystemd(entry) ? "linux" : "devbox";
}

export interface HostCastUpdate {
  version: string;
  /** The daemon's new pid, or why it was left running the old build. */
  restart?: { pid: string } | { refused: string };
}

/** A host that has a cast which printed no version: too slow to start on a
 *  loaded host, or a binary that lost its bundle and runs as bare Bun. It says
 *  nothing about whether the host is behind. */
export const CAST_UNREADABLE = "unreadable";

export const NO_CAST = "CAST-NOT-INSTALLED";

/** How long the prep waits for a host's cast once the usual 30 s ran out: a
 *  host held at its disk's IO limit took longer than that to start cast. */
export const SLOW_HOST_READ_MS = 120_000;

/**
 * The shell line that asks a host for its cast's version, printing NO_CAST
 * when none is on its PATH. It asks with `-V`: a cast binary that lost its
 * bundle runs as bare Bun, which answers `--version` with Bun's own version
 * (1.4.4, taken for a cast ahead of every laptop on 2026-12-14) and refuses
 * `-V`. Reading a version installs nothing, so the host's own update stays off.
 */
export function hostCastQuery(pathLine: string): string {
  return `${pathLine}; command -v cast >/dev/null 2>&1 || { echo ${NO_CAST}; exit 0; }; CODECAST_NO_AUTO_UPDATE=1 cast -V`;
}

/** The host's answer to hostCastQuery: its version, null for no cast, CAST_UNREADABLE for anything else. */
export function parseHostCastAnswer(out: string): string | null {
  if (out.includes(NO_CAST)) return null;
  return out.match(/^\s*(\d+\.\d+\.\d+)\s*$/m)?.[1] ?? CAST_UNREADABLE;
}

/** The host's cast version; null when it has no cast; CAST_UNREADABLE when it
 *  has one that gave no version in time, or the host did not answer. */
export function readHostCastVersion(host: RemoteHost, platform: HostCastPlatform, timeoutMs = 30_000, exec: typeof remoteExec = remoteExec): string | null {
  const path = platform === "darwin" ? MAC_HOST_PATH : 'export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"';
  try {
    return parseHostCastAnswer(exec(host, hostCastQuery(path), timeoutMs));
  } catch {
    return CAST_UNREADABLE;
  }
}

/**
 * Install this laptop's cast on the host and, when asked, restart its daemon
 * onto it. A Linux restart that would end sessions in the daemon's own tmux
 * server is refused unless forced; the refusal is returned, not thrown.
 */
export function updateHostCast(host: RemoteHost, platform: HostCastPlatform, opts: { restart: boolean; force?: boolean; source?: HostCastSource; release?: CastRelease }, log: (message: string) => void): HostCastUpdate {
  const source = opts.source ?? "release";
  if (platform === "darwin") {
    const version = installMacCast(host, log, source, opts.release);
    if (!opts.restart) return { version };
    // The same script host setup runs, so a Mac still on the boot-time job moves to the login session here.
    if (restartMacDaemon(host) === "at-login") return { version, restart: { refused: `no daemon runs on this Mac until ${host.user} signs into its desktop, where launchd starts it` } };
    return { version, restart: { pid: "launchd" } };
  }
  const { version } = installLinuxCast(host, log, source, opts.release);
  return opts.restart ? { version, restart: restartOnto(host, platform, opts.force, log) } : { version };
}

/** Restart a Linux host's daemon onto the cast installed there; a refusal is returned unless forced. */
function restartOnto(host: RemoteHost, platform: HostCastPlatform, force?: boolean, log?: (message: string) => void): NonNullable<HostCastUpdate["restart"]> {
  try {
    return platform === "devbox" ? restartDevboxDaemon(host) : restartHostDaemon(host, { force, log });
  } catch (err) {
    if (force) throw err;
    return { refused: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The oldest cast a host may run when work starts on it. Every start sends the
 * home folder first, and nothing is sent to a receiver older than this one
 * (cloud/mirror/receiver.ts). What a start asks beyond that is asked of the
 * host itself (cloud/prepare.ts hostSupportsStartPoint).
 */
export const START_NEEDS_CAST = SAFE_RECEIVER_VERSION;

/** Which host the start is for, and the session it is for when one is known. */
export type StartOnHost = { hostId?: string; deviceId?: string; session?: string };

export interface CastForPrepareDeps {
  read?: typeof readHostCastVersion;
  update?: typeof updateHostCast;
  release?: (version: string) => CastRelease;
  laptop?: () => string;
  latest?: () => string | null;
  updates?: typeof readHostUpdates;
  heldBy?: typeof restartHeldBy;
  restart?: typeof restartOnto;
  note?: typeof noteInHostLog;
}

/**
 * The prep step, run before anything starts on the host (a placement, a
 * migration, a wake). A host at or ahead of this laptop is left alone: never a
 * downgrade (a host on a newer release, or trying a newer checkout build,
 * keeps it). What happens to one behind it is the host's own setting:
 *
 * - Automatic updates off (or settings nobody could read), or work on the host
 *   that a daemon restart would cut into (restartHeldBy): nothing is installed.
 *   The start goes on from START_NEEDS_CAST up, and below it throws
 *   HostCastBehind naming both versions, the reason and who can update.
 * - Otherwise it gets exactly this laptop's release, not latest, proven by
 *   reading the host's version back; throws HostCastBehind when that fails.
 *
 * Installing is what restarts the daemon, whoever asks for it: nearly every
 * cast command on the host runs ensureDaemonRunning (index.ts), which moves an
 * older daemon onto the installed cast at once. So running work is asked about
 * before the install, and the host's log names the machine and session before
 * it too (noteInHostLog). Work that began during the install only keeps this
 * path from restarting the daemon itself.
 *
 * A cast that gives no version may be newer than this laptop's, so it is
 * asked once more with longer to answer, and if it still gives none the host
 * gets the newest published release when that is newer than the laptop's.
 * Taken for a host with no cast, it got each preparing machine's own version,
 * an older one included: on 2026-12-14 8add88ce went back to 1.1.425 twice,
 * from 1.1.427 and from 1.1.428, the version of a second Mac that prepares it.
 */
export async function castForPrepare(
  host: RemoteHost,
  platform: HostCastPlatform,
  log: (message: string) => void,
  from: StartOnHost = {},
  deps: CastForPrepareDeps = {},
): Promise<string> {
  const read = deps.read ?? readHostCastVersion;
  const laptop = (deps.laptop ?? getVersion)();
  let current = read(host, platform);
  if (current === CAST_UNREADABLE) current = read(host, platform, SLOW_HOST_READ_MS);
  const known = current === CAST_UNREADABLE ? null : current;
  if (known && compareVersions(known, laptop) >= 0) {
    return known === laptop ? `cast ${known} on the host` : `cast ${known} on the host, ahead of this laptop's ${laptop}`;
  }
  const shown = current === CAST_UNREADABLE ? "that gives no version" : (current ?? "none");
  const note = deps.note ?? noteInHostLog;
  const heldBy = () => (deps.heldBy ?? restartHeldBy)(host, from.deviceId);
  const by = await startedBy(from.session);
  const updates = (deps.updates ?? readHostUpdates)(host);
  const held = updates === "on" ? await heldBy() : null;
  if (updates !== "on" || held) {
    const why = held?.startsWith(WORK_UNKNOWN) ? `${held}, and an update would restart its daemon`
      : held ? `an update would restart its daemon under running work (${held})`
      : updates === "off" ? "its automatic updates are off" : "its update setting could not be read";
    const enough = !!known && compareVersions(known, START_NEEDS_CAST) >= 0;
    if (held) {
      try { note(host, `host_start_update_held: cast ${shown} kept, ${laptop} not installed: ${held}; by ${by}`); } catch { /* the start's own output says it too */ }
    }
    if (enough) {
      const line = `cast ${known} on the host, behind this laptop's ${laptop}; ${why}, so it stays${held ? " until a start finds the host quiet" : ""}`;
      log(line);
      return line;
    }
    throw new HostCastBehind(
      `the host runs cast ${shown}, and starting work there needs ${START_NEEDS_CAST} or newer; ${why}, so nothing was installed or started. ` +
        `Whoever looks after that machine can update it: cast hosts update ${from.hostId ?? host.address}${updates !== "on" && from.hostId ? ` --confirm ${from.hostId}` : ""}`,
    );
  }
  const fail = (why: string) => new HostCastBehind(`the host runs cast ${shown}, behind this laptop's ${laptop}, and ${why}; nothing was started there (cast hosts update to retry)`);
  let want = laptop;
  if (current === CAST_UNREADABLE) {
    const latest = (deps.latest ?? latestReleaseVersion)();
    if (!latest) throw fail("the newest release could not be read, so nothing was installed over a cast that may be newer");
    if (compareVersions(latest, laptop) > 0) want = latest;
  }
  log(`host cast ${current === CAST_UNREADABLE ? "gives no version" : `${current ?? "missing"} is behind this laptop's ${laptop}`}; installing ${want}…`);
  let release: CastRelease;
  try {
    release = (deps.release ?? releaseFor)(want);
  } catch (err) {
    throw fail(`cast ${want} could not be fetched: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    note(host, `host_start_update: installing cast ${want} over ${shown}, which restarts the daemon; by ${by}`);
  } catch (err) {
    throw fail(`its log could not be written, so nothing was installed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    (deps.update ?? updateHostCast)(host, platform, { restart: false, release }, log);
  } catch (err) {
    throw fail(`installing ${want} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const now = read(host, platform, SLOW_HOST_READ_MS);
  if (now !== want) throw fail(`after installing ${want} it reports ${now === CAST_UNREADABLE ? "no version" : (now ?? "no cast")}`);
  const line = `host cast updated to ${want}${await moveDaemon()}`;
  log(line);
  return line;

  async function moveDaemon(): Promise<string> {
    const soon = "moves over by itself soon, at the next cast command there";
    // This path restarts no Mac daemon itself: the next cast command there does.
    if (platform === "darwin") return `; its daemon ${soon}`;
    // Asked again: the install takes minutes, and work may have started meanwhile.
    const began = await heldBy();
    if (began) {
      try { note(host, `host_start_update: cast ${want} installed, daemon not restarted by this start: ${began}; by ${by}`); } catch { /* the line before the install names the cause */ }
      return `; ${began.startsWith(WORK_UNKNOWN) ? began : `work began there meanwhile (${began})`}, so this start did not restart its daemon, which ${soon}`;
    }
    try { note(host, `host_start_restart: daemon restarted onto cast ${want}; by ${by}`); } catch { /* as above */ }
    const restart = (deps.restart ?? restartOnto)(host, platform, false, log);
    return "refused" in restart
      ? `; this start could not restart its daemon (${restart.refused}), which ${soon}`
      : " and its daemon restarted onto it";
  }
}
