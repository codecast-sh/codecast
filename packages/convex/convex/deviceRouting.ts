/**
 * Pure session-ownership routing — no Convex runtime imports, so it unit-tests
 * directly (see deviceRouting.test.ts). devices.ts wraps these with DB access.
 *
 * THE INVARIANT this module enforces: a REMOTE box (a Mac mini you explicitly
 * `cast remote move` sessions to) is NEVER auto-selected to own a session while
 * a LOCAL device could serve it. Being online does not make the remote eligible —
 * a remote with no checkout for the project is a dead end (it refuses to resume),
 * so auto-routing to it strands the message. The remote owns a session through an
 * explicit move or an explicit pick, because it demonstrably has the checkout, or
 * as the last resort for a user with no local device at all.
 *
 * When no local device is ONLINE, routing still targets the most-recently-seen
 * local one rather than returning null: the command/message queues until that Mac
 * wakes. An unowned session + untargeted command is what let the always-awake
 * remote adopt blank iOS sessions into its $HOME.
 */

/** A device is "online" if it heartbeated within this window. */
export const DEVICE_ONLINE_MS = 2 * 60 * 1000;

// pathUnderRoot and platformCanOpenPath live in the shared contract now
// (@codecast/shared/contracts/cloudPlacement) so the web composer and this
// ladder answer "can this machine open that folder" identically. Re-exported
// so every existing importer keeps its path.
export { pathUnderRoot, platformCanOpenPath, pathHome } from "@codecast/shared/contracts";
import { pathUnderRoot, platformCanOpenPath, deviceServesPath, machineGoneQuiet, cloudHostBootable, isReservedDevice } from "@codecast/shared/contracts";

/** A machine a person switched off: its reservation is exactly "off" or starts with "off:". Nothing wakes it by itself while that stands; its wake stamp, messages and sessions stay for when it is lifted. */
export function isOffReservation(d: { reserved_for?: string | null } | null | undefined): boolean {
  return /^off(:|$)/i.test(d?.reserved_for?.trim() ?? "");
}

/** A machine kept for its records: its reservation starts with "records" (dataSync.ts holds the shared folders while one is). This copy goes once packages/shared has the same function. */
export function isRecordsReservation(d: { reserved_for?: string | null } | null | undefined): boolean {
  return /^records/i.test(d?.reserved_for?.trim() ?? "");
}

/** Minimal device shape the routing decision needs (a subset of the `devices` row). */
export type RoutableDevice = {
  device_id: string;
  last_seen: number;
  is_remote?: boolean;
  local_project_roots?: string[];
  /** `process.platform` as reported by the heartbeat: "darwin" | "linux" | "win32". */
  platform?: string;
  /** A cloud host's last report from the laptop that manages it (cloudHostRetired). */
  cloud_host?: { managed_by: string; state: string; at: number } | null;
  /** The job this machine is kept for; automatic placement skips it (schema.ts devices.reserved_for). */
  reserved_for?: string | null;
};

/**
 * Most-recently-seen device, but a device that could actually open the path
 * outranks every device that couldn't. Falls back to the whole pool when nothing
 * qualifies — leaving a session unowned is worse than routing it imperfectly.
 */
function mostRecentPreferringOpenable(pool: RoutableDevice[], paths: string[]): string {
  const byRecency = [...pool].sort((a, b) => b.last_seen - a.last_seen);
  if (paths.length === 0) return byRecency[0].device_id;
  const openable = byRecency.filter((d) => paths.every((p) => platformCanOpenPath(d.platform, p)));
  return (openable[0] ?? byRecency[0]).device_id;
}

/**
 * Decide which device should OWN (and therefore run) a session.
 *
 * Priority:
 *   1. The device the user explicitly picked (`targetDeviceId`), if online — a
 *      machine chosen by hand outranks every heuristic, remote included.
 *   1b. A KNOWN pick that's offline still wins: the command QUEUES for the
 *      picked machine until it wakes. A person who started a session on their
 *      own machine never finds it running somewhere else (a launch on
 *      2026-09-23 was re-homed to a dead device row, then sat unstarted).
 *      The picker also scoped the folder list to the pick's roots, so any
 *      substitute could strand the session in a directory it doesn't have.
 *      An UNKNOWN pick (garbage or a foreign device id) is ignored and the
 *      normal ladder decides.
 *   2. The conversation's existing owner, if still online (sticky ownership). This
 *      preserves an explicit "move to remote": a remote owner stays the owner.
 *   3. The online LOCAL device whose `local_project_roots` contain the project path
 *      — the machine that actually has the checkout (most-recently-seen wins ties).
 *   4. The most-recently-active online LOCAL device — the "from mobile, send it to
 *      the laptop I was last using" rule when there's no checkout hint.
 *   5. No local online, but an online REMOTE holds the checkout: it serves now
 *      rather than the work waiting on a sleeping Mac. The invariant only bars a
 *      remote that would be a dead end; a matching root proves it isn't one.
 *   5b. A sleeping cloud host that holds the checkout: queued work wakes it.
 *   6. No local online: a local that has the files, else a local still in
 *      service, else any local (sticky owner first within each, then the
 *      most-recently-SEEN). The command/message queues until that machine
 *      wakes — never leave the session unowned for the always-awake remote to
 *      adopt, and never queue for a long-dead VM while a real machine exists.
 *   7. The user has no local device at all (cloud-only): an online remote.
 *   8. null — nothing eligible. The caller leaves the command untargeted
 *      (broadcast) and the daemon-side guards arbitrate.
 */
export function pickOwnerDevice(
  devices: RoutableDevice[],
  opts: {
    projectPath?: string | null;
    gitRoot?: string | null;
    ownerDeviceId?: string | null;
    targetDeviceId?: string | null;
  },
  now: number,
): string | null {
  const paths = [opts.gitRoot, opts.projectPath].filter((p): p is string => !!p);
  const hasCheckout = (d: RoutableDevice) =>
    (d.local_project_roots ?? []).some((r) => paths.some((p) => pathUnderRoot(p, r)));
  const servesPath = (d: RoutableDevice) => deviceServesPath(d, paths);
  // cloudHostBootable reads `online` and compares rows by identity, so judge
  // it over one set of probes built from the whole roster.
  const probes = new Map(devices.map((d) => [d, { ...d, online: now - d.last_seen < DEVICE_ONLINE_MS }]));
  const bootable = (d: RoutableDevice) => cloudHostBootable(probes.get(d)!, [...probes.values()]);
  let online = devices.filter((d) => now - d.last_seen < DEVICE_ONLINE_MS);

  // 1. Explicit pick, if online.
  if (opts.targetDeviceId && online.some((d) => d.device_id === opts.targetDeviceId)) {
    return opts.targetDeviceId;
  }

  // 1b. Explicit pick, offline but KNOWN: the command queues for the pick, same
  //     semantics as rung 6's sleeping Mac. No machine substitutes for a pick,
  //     online checkout holder included: the person chose where this session
  //     runs, and a start that lands elsewhere is a session they cannot find.
  //     An unknown id (garbage, another user's device) gets no such trust.
  if (opts.targetDeviceId && devices.some((d) => d.device_id === opts.targetDeviceId)) {
    return opts.targetDeviceId;
  }

  // 2. Sticky owner, if still online (may legitimately be the remote, via a move).
  if (opts.ownerDeviceId && online.some((d) => d.device_id === opts.ownerDeviceId)) {
    return opts.ownerDeviceId;
  }

  // A reserved machine takes work only by name (rungs 1 and 1b) or because the
  // session is already its own: a sleeping owner still gets its queued work.
  // Nothing below may choose one, even when it is the only machine left (8).
  devices = devices.filter((d) => !isReservedDevice(d) || d.device_id === opts.ownerDeviceId);

  // Narrow to the machines that can open the path, but only on the word of
  // one that holds it or is still in service: a long-dead Linux VM must not
  // narrow a /home session down to itself and push every real machine out.
  const openable = devices.filter((d) => hasCheckout(d) || paths.every((p) => platformCanOpenPath(d.platform, p)));
  if (openable.some((d) => hasCheckout(d) || !machineGoneQuiet(d, now))) devices = openable;
  online = devices.filter((d) => now - d.last_seen < DEVICE_ONLINE_MS);

  // From here a LOCAL device always outranks a remote; a remote only auto-owns
  // when it provably has the checkout (rung 5) or nothing else exists (rung 7).
  const locals = devices.filter((d) => !d.is_remote);
  const onlineLocals = locals.filter((d) => now - d.last_seen < DEVICE_ONLINE_MS);

  // 3. Online local device that has the checkout.
  if (paths.length > 0) {
    const matches = onlineLocals.filter(hasCheckout).sort((a, b) => b.last_seen - a.last_seen);
    if (matches.length > 0) return matches[0].device_id;
  }

  // 3a. Online local whose home is the path's home. The exact directory is
  //     not a reported project (a worktree beside ~/src), but this machine
  //     is the one that has the files. A different home must not win just
  //     because it heartbeated more recently.
  if (paths.length > 0) {
    const sameHome = onlineLocals.filter(servesPath).sort((a, b) => b.last_seen - a.last_seen);
    if (sameHome.length > 0) return sameHome[0].device_id;
  }

  // 3b. The machine that has this home went offline (it signed into another
  //     account, or it slept). An awake machine with a different home must
  //     not take the session. An online device that actually has the folder
  //     still wins (rung 3 already, rung 5 below).
  if (opts.ownerDeviceId && paths.length > 0 && !online.some(hasCheckout)) {
    const owner = devices.find((d) => d.device_id === opts.ownerDeviceId);
    if (owner && servesPath(owner)) return opts.ownerDeviceId;
  }

  // 4. Most-recently-active online local device — preferring one that could
  //    actually cd into the path. A blind recency pick let a Linux box win a
  //    /Users/... session by heartbeating a second sooner. Preference, not a
  //    filter: if nothing can open it we still hand ownership to SOMEONE, because
  //    an unowned session is the failure this ladder exists to prevent.
  if (onlineLocals.length > 0) {
    return mostRecentPreferringOpenable(onlineLocals, paths);
  }

  // 5. No local is online, so serve from an online remote that has the checkout
  //    rather than queue for a sleeping Mac. Requires a real root match — an
  //    unmatched remote is the dead end rule 6 exists to avoid.
  if (paths.length > 0) {
    const remoteMatches = online
      .filter((d) => d.is_remote && hasCheckout(d))
      .sort((a, b) => b.last_seen - a.last_seen);
    if (remoteMatches.length > 0) return remoteMatches[0].device_id;
  }

  // 5b. A sleeping cloud host that has the checkout. Work queued for it wakes
  //     it (requestRemoteWake), so it serves within a boot, where an offline
  //     laptop holds the work until a person opens it.
  if (paths.length > 0) {
    const asleep = devices
      .filter((d) => hasCheckout(d) && bootable(d))
      .sort((a, b) => b.last_seen - a.last_seen);
    if (asleep.length > 0) return asleep[0].device_id;
  }

  // 6. No local online — queue for one anyway, but for one that will serve
  //    the work when it wakes: the machine that has the files first, else any
  //    local still in service. A machine quiet for a day (a VM or container
  //    long gone) is a destination nobody opens, so it is queued for only when
  //    no other local exists. The sticky owner is preferred within each pool
  //    (don't ping-pong ownership between sleeping Macs), and the same
  //    openability preference as rung 4 applies: queueing for a machine that
  //    can't open the path just delays the failure.
  if (locals.length > 0) {
    const holders = paths.length > 0 ? locals.filter(servesPath) : [];
    const live = locals.filter((d) => !machineGoneQuiet(d, now));
    for (const pool of [holders, live, locals]) {
      if (pool.length === 0) continue;
      if (opts.ownerDeviceId && pool.some((d) => d.device_id === opts.ownerDeviceId)) {
        return opts.ownerDeviceId;
      }
      return mostRecentPreferringOpenable(pool, paths);
    }
  }

  // 7. Cloud-only user: an online remote is the only machine that can serve.
  const onlineRemotes = online.filter((d) => d.is_remote).sort((a, b) => b.last_seen - a.last_seen);
  return onlineRemotes[0]?.device_id ?? null;
}
