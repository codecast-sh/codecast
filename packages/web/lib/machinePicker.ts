/**
 * Which machine the new-session picker opens on.
 *
 * This used to be a PREDICTION of where routing would land, deliberately left
 * unstamped so the server could re-decide. That made the choice non-deterministic:
 * the last rung was "most-recently-seen online local", and two idle laptops
 * re-heartbeat every ~30s, so the answer flipped on its own between the render
 * that showed you a chip and the send that acted on it.
 *
 * Now the picker's answer IS the decision — every new session stamps
 * `target_device_id`, which wins rung 1 of convex/deviceRouting outright. So this
 * ladder must be STABLE rather than predictive: it never consults `last_seen`,
 * and every rung is a fact about intent or capability.
 *
 *   1. The conversation's owner, if it's still online (an existing session stays put).
 *   2. The machine you last picked by hand, if it's still online.
 *   3. An online local that actually HAS this checkout.
 *   4. Any online local — tie broken by device_id, which never changes.
 *   5. An online remote holding the checkout, then a sleeping cloud host holding it,
 *      then a local that has the files, then any local still in service, then any
 *      online remote. A machine quiet for a day never wins on platform alone.
 *
 * Kept pure, and out of the component, so the ladder is testable.
 */

import { cloudHostBootable, deviceServesPath, deviceWakesOnUse, everydayMachines, isReservedDevice, listedMachines, machineGoneQuiet, platformCanOpenPath, THIS_DEVICE, type CloudHostReport } from "@codecast/shared/contracts";
import type { SessionMachine } from "./sessionMachines";

export type MachineCandidate = {
  device_id: string;
  is_remote: boolean;
  online: boolean;
  last_seen: number;
  local_project_roots?: string[];
  platform?: string;
  cloud_host?: CloudHostReport | null;
  /** Kept for one job (devices.reserved_for): never a default, only a hand pick. */
  reserved_for?: string | null;
  /** Claude provider profiles the machine reports, and the looks a person gave them (new-session picker). */
  claude_profiles?: import("@codecast/shared/contracts/modelOptions").DeviceClaudeProfileInventory;
  claude_profile_looks?: import("@codecast/shared/contracts/claudeProfileLook").ClaudeProfileLooks;
  /** The same for Codex and OpenCode (the new-session picker). */
  codex_profiles?: import("@codecast/shared/contracts/codexProfile").DeviceCodexProfileInventory;
  opencode_profiles?: import("@codecast/shared/contracts/opencodeProfile").DeviceOpencodeProfileInventory;
  agent_profile_looks?: import("@codecast/shared/contracts/agentProfile").AgentProfileLooks;
};

/**
 * A machine that boots itself when work arrives: the cloud Linux class, an EC2
 * box whose idle state is "stopped". The shared contract owns the rule
 * (deviceWakesOnUse — the same predicate that names a chip "Cloud Linux");
 * this alias keeps the picker's vocabulary.
 */
export const wakesOnUse = deviceWakesOnUse;

/** The machines still in service (shared with the CLI's machine list), and the ones an everyday picker offers. */
export { everydayMachines, listedMachines };

/**
 * Deterministic tiebreak. device_id is a stable machine fingerprint, so the same
 * candidate set always yields the same answer — the property `last_seen` lacked.
 */
const stable = (list: MachineCandidate[]): string | null =>
  [...list].sort((a, b) => a.device_id.localeCompare(b.device_id))[0]?.device_id ?? null;

/**
 * The server's platformCanOpenPath (shared contract) — false only where the
 * path lives in a namespace the platform provably lacks. The picker's answer is
 * STAMPED now, so defaulting to a machine that can't cd into the folder would
 * pin the mistake rather than let the server correct it.
 */
const canOpen = (d: MachineCandidate, p?: string | null): boolean =>
  !p || deviceSeesPath(d, p) || platformCanOpenPath(d.platform, p);

/** Openable candidates if any, else the whole pool — never return nothing. */
const preferOpenable = (list: MachineCandidate[], p?: string | null): MachineCandidate[] => {
  const openable = list.filter((d) => canOpen(d, p));
  return openable.length > 0 ? openable : list;
};

/**
 * The three decisions the new-session machine row makes, resolved together
 * because they have to agree.
 *
 * `stampDeviceId === scopeProjectsToDeviceId` is the invariant: the pick wins
 * rung 1 of deviceRouting outright, so what the pill shows is what gets
 * stamped, and the folder browse a machine's daemon answers (typed paths) is
 * that machine's. The project LIST is the person's across every machine;
 * picking one the machine lacks moves the pill (routeProjectPick).
 *
 * `existingStamp` is the LAST rung, and it exists because the roster is not
 * reliably present: `useDevices()` is `useQuery(...) ?? []`, so it reads empty on
 * every mount and again on any Convex reconnect. Without this rung a transient
 * empty roster resolves to null, and null scoping silently reverts the folder
 * list to the cross-machine union while the session's stamp survives — i.e. the
 * UI offers a machine-B path for a session already pinned to machine A. Falling
 * back to the decision already recorded keeps BOTH halves consistent through the
 * gap. It only ever applies when nothing can be computed: once the roster is
 * back, the ladder decides again, so a stale stamp can't become sticky.
 *
 * A null result means "no roster AND no prior decision" — the caller must leave
 * any existing stamp alone rather than write the null through.
 */
export function resolveMachineSelection(
  devices: MachineCandidate[],
  opts: {
    picked?: string | null;
    ownerDeviceId?: string | null;
    projectPath?: string | null;
    lastPicked?: string | null;
    existingStamp?: string | null;
  } = {},
): { selectedDeviceId: string | null; stampDeviceId: string | null; scopeProjectsToDeviceId: string | null } {
  const selectedDeviceId = opts.picked ?? defaultMachineId(devices, opts) ?? opts.existingStamp ?? null;
  return {
    selectedDeviceId,
    stampDeviceId: selectedDeviceId,
    scopeProjectsToDeviceId: selectedDeviceId,
  };
}

/**
 * Prefix semantics, mirroring the server's pathUnderRoot: a session in a repo
 * SUBDIR (~/code/app/packages/web) still belongs to the machine holding the
 * repo root. Exact `includes` under-matched, so the prediction disagreed with
 * routing and the picker stamped picks it didn't need to.
 */
export const deviceSeesPath = (
  d: Pick<MachineCandidate, "local_project_roots">,
  path: string,
): boolean =>
  !!d.local_project_roots?.some((r) => path === r || path.startsWith(r.endsWith("/") ? r : r + "/"));

/**
 * Can ANY of the user's machines open this path? The gate that keeps a
 * teammate's checkout (visible via team sessions) from seeding a new session
 * with a directory none of your devices has. An empty/unloaded roster doesn't
 * filter (same convention as the server's recents filter): showing too much
 * beats blocking on device data that hasn't arrived yet.
 */
export function pathOnMyMachines(
  devices: Array<Pick<MachineCandidate, "local_project_roots">>,
  path: string | null | undefined,
): boolean {
  if (!path) return false;
  if (devices.length === 0 || devices.every((d) => !d.local_project_roots?.length)) return true;
  return devices.some((d) => deviceSeesPath(d, path));
}

/**
 * The project the person saved as their new-session default (client_state.ui
 * default_project), while one of their machines can still open it. Absent or
 * unreachable means "where you are working": every caller's own ladder.
 */
export function savedDefaultProject(
  ui: { default_project?: string | null } | null | undefined,
  devices: Array<Pick<MachineCandidate, "local_project_roots">>,
): string | undefined {
  const path = ui?.default_project;
  return path && pathOnMyMachines(devices, path) ? path : undefined;
}

/** Last path segment — the name the whole resolver stack keys checkouts by. */
export const repoName = (path: string): string =>
  path.split("/").filter(Boolean).pop() ?? path;

/**
 * One entry per repo NAME. The same project checked out on two machines
 * (~/src/codecast here, /Users/m1/work/codecast on m1) is one project, not two:
 * the list is the person's, the same whichever machine is selected, and the
 * pick resolves to the concrete checkout of the machine it runs on
 * (projectCheckoutOn). Within a name group the current path stands for it if
 * it is there, else the highest-ranked one (input order is score order); every
 * other variant joins its `checkouts`, so no machine's path is lost.
 */
export function dedupeProjectsByRepoName<T extends { path: string; checkouts?: string[] }>(
  projects: T[],
  currentPath?: string | null,
): T[] {
  const groups = new Map<string, T[]>();
  for (const p of projects) {
    const name = repoName(p.path).toLowerCase();
    const group = groups.get(name);
    if (group) group.push(p);
    else groups.set(name, [p]);
  }
  if (groups.size === projects.length) return projects;
  return Array.from(groups.values(), (group) => {
    if (group.length === 1) return group[0];
    const head = group.find((p) => p.path === currentPath) ?? group[0];
    const checkouts = [...new Set([head.path, ...group.flatMap((p) => [p.path, ...(p.checkouts ?? [])])])];
    return { ...head, checkouts };
  });
}

/**
 * A chosen folder as a project of the person's list: the folder itself, with
 * the checkouts of the listed project of the same name on other machines, so
 * the machine row can say which machines hold it. Null with no folder.
 */
export function projectOfPath(
  path: string | null | undefined,
  projects: ReadonlyArray<{ path: string; checkouts?: string[] }>,
): { path: string; checkouts?: string[] } | null {
  const p = path?.trim();
  if (!p) return null;
  const name = repoName(p).toLowerCase();
  const row = projects.find((r) => repoName(r.path).toLowerCase() === name);
  return { path: p, checkouts: row ? [row.path, ...(row.checkouts ?? [])] : undefined };
}

/**
 * Where a listed project lives on one machine: the variant of it that machine
 * holds (the row's own path or one of its other machines' checkouts), else a
 * project folder of the machine named after it, else null. Undefined when the
 * machine reports no project folders at all, so nothing is known either way.
 */
export function projectCheckoutOn(
  d: Pick<MachineCandidate, "local_project_roots">,
  project: { path: string; checkouts?: string[] },
): string | null | undefined {
  if (!d.local_project_roots?.length) return undefined;
  const held = [project.path, ...(project.checkouts ?? [])].find((p) => deviceSeesPath(d, p));
  if (held) return held;
  const name = repoName(project.path).toLowerCase();
  return d.local_project_roots.find((r) => repoName(r).toLowerCase() === name) ?? null;
}

export type MachineIntentOpts = {
  projectPath?: string | null;
  /**
   * The person's "New session defaults" device (client_state.ui.default_device,
   * stamped so it follows them everywhere): THIS_DEVICE or a device id. Absent
   * means "last used", i.e. lastPicked.
   */
  defaultDevice?: string | null;
  /**
   * The machine the user last chose by hand, persisted across sessions and
   * devices. Intent beats every heuristic below it: if you work on your Mac
   * Studio, the picker opens on it until you say otherwise.
   */
  lastPicked?: string | null;
  /**
   * The machine this client runs on: the device whose daemon answers on
   * loopback (useLocalDeviceId). Its daemon answered, so it is alive whatever
   * the roster's minute-old `online` says. It ranks below a saved default and
   * the last hand pick (sd-2611): a person with three Macs who picked the
   * Studio means the Studio, from the laptop too.
   */
  localDeviceId?: string | null;
  /**
   * Accept an OFFLINE machine when this says it can still serve: a cloud host
   * that is merely asleep boots when the session starts, so a saved default of
   * it holds while it sleeps (a last pick only off a machine). Default: online only.
   */
  wakeOk?: (d: MachineCandidate) => boolean;
};

/**
 * Where the person said new work goes, in order: the default they set, their
 * last hand pick, the machine they are sitting at. A default or pick that
 * cannot serve (offline, removed, unable to open the folder) falls through to
 * the next rung rather than highlight a chip that can't run anything.
 */
export function intendedMachineId(devices: MachineCandidate[], opts: MachineIntentOpts): string | null {
  // A machine reserved for one job never takes new work by inference (a last
  // pick, the machine you happen to be at). A default the person saved is
  // their word, so it holds on a reserved machine too: a reservation keeps
  // automatic placement off a machine, not its owner's own sessions.
  const unreserved = devices.filter((d) => !isReservedDevice(d));
  // A saved default waits for a sleeping cloud host to boot. A last pick of one
  // waits only where there is no machine here (phone, plain web): at a laptop,
  // a host asleep for days must not pull new sessions off it.
  const usable = (pool: MachineCandidate[], id: string | null | undefined, wake: boolean): string | null => {
    const d = id ? pool.find((x) => x.device_id === id) : undefined;
    if (!d) return null;
    const waking = wake && !!opts.wakeOk?.(d);
    if (!(d.online || waking)) return null;
    return canOpen(d, opts.projectPath) || waking ? d.device_id : null;
  };
  const hereIn = (pool: MachineCandidate[]) => (opts.localDeviceId ? pool.find((d) => d.device_id === opts.localDeviceId)?.device_id ?? null : null);
  const here = hereIn(unreserved);
  const fromDefault = opts.defaultDevice === THIS_DEVICE ? hereIn(devices) : usable(devices, opts.defaultDevice, true);
  return fromDefault ?? usable(unreserved, opts.lastPicked, !here) ?? here;
}

export function defaultMachineId(
  devices: MachineCandidate[],
  opts: MachineIntentOpts & { ownerDeviceId?: string | null; now?: number } = {},
): string | null {
  const { ownerDeviceId, projectPath } = opts;
  const now = opts.now ?? Date.now();
  const roster = devices;
  const canServe = (d: MachineCandidate) => d.online || !!opts.wakeOk?.(d);

  // 1. An existing conversation stays on the machine that owns it. This OUTRANKS
  //    your standing choice on purpose: the pick is now stamped, so defaulting an
  //    already-owned session to a different machine would silently move it just by
  //    opening it. A standing preference is about where NEW work starts.
  const owner = ownerDeviceId ? devices.find((d) => d.device_id === ownerDeviceId) : undefined;
  if (owner && canServe(owner)) return owner.device_id;

  // 2. Your intent: saved default, last hand pick, the machine you are at.
  const intended = intendedMachineId(devices, opts);
  if (intended) return intended;

  // Past your intent, a machine reserved for one job is never the default: it
  // takes new work only when the person picks it or saves it as their default.
  devices = devices.filter((d) => !isReservedDevice(d));

  const hasCheckout = (d: MachineCandidate) => !!projectPath && deviceSeesPath(d, projectPath);
  // Narrow to the machines that can open the path, but only on the word of
  // one that holds it or is still in service: a long-dead VM must not narrow
  // the pool down to itself.
  const openable = devices.filter((d) => canOpen(d, projectPath));
  if (openable.some((d) => hasCheckout(d) || !machineGoneQuiet(d, now))) devices = openable;

  const onlineLocals = devices.filter((d) => !d.is_remote && d.online);
  if (onlineLocals.length > 0) {
    // 3/4. The machine that has the folder, else any online local that could
    //      plausibly open it.
    const withCheckout = onlineLocals.filter(hasCheckout);
    return stable(withCheckout.length > 0 ? withCheckout : preferOpenable(onlineLocals, projectPath));
  }

  // 5. No local is online. An online remote holding the checkout serves it now…
  const remoteWithCheckout = devices.filter((d) => d.is_remote && d.online && hasCheckout(d));
  if (remoteWithCheckout.length > 0) return stable(remoteWithCheckout);

  // …a sleeping cloud host holding it boots for the work…
  const hostWithCheckout = devices.filter((d) => hasCheckout(d) && cloudHostBootable(d, roster));
  if (hostWithCheckout.length > 0) return stable(hostWithCheckout);

  // …otherwise the work queues for a local machine to pick up when it wakes:
  // one that has the files (still in service first), else one still in
  // service, else any. A laptop reinstalled under a new device id leaves its
  // old row holding the same home folder; the server queues for the most
  // recently seen holder, so the in-service holder must outrank that dead row
  // here rather than lose to it on device id.
  const locals = devices.filter((d) => !d.is_remote);
  const holders = projectPath ? locals.filter((d) => deviceServesPath(d, [projectPath])) : [];
  const live = locals.filter((d) => !machineGoneQuiet(d, now));
  for (const pool of [holders.filter((d) => !machineGoneQuiet(d, now)), holders, live, locals]) {
    if (pool.length === 0) continue;
    return owner && pool.some((d) => d.device_id === owner.device_id) ? owner.device_id : stable(preferOpenable(pool, projectPath));
  }

  // Cloud-only user: an online remote is the only machine that can serve.
  return stable(devices.filter((d) => d.is_remote && d.online));
}

/** The pick a new-session picker starts from when it mounts: a machine chosen
 *  on purpose for a blank stub (its launcher, or an earlier chip click), never
 *  the default the picker stamped, which keeps following the ladder. */
export function initialMachinePick(row?: { owner_device_id?: string | null; picked_device_id?: string | null }): string | null {
  return row?.owner_device_id ? null : (row?.picked_device_id ?? null);
}

/** The composer's own pick. One made by choosing a pool holds only while the row still carries the pool: a folder of another team drops it (sessionRowPaint). */
export function pickInForce(pick: { id: string | null; pool: boolean }, row?: { picked_pool?: unknown }): string | null {
  return pick.pool && row && !row.picked_pool ? null : pick.id;
}

/**
 * Where a session stranded on a dead machine can move with one click, or null
 * when it is not stranded. Stranded means its owner is offline and cannot be
 * woken (a laptop or remote Mac gone dark; a sleeping cloud host boots on use,
 * so its sessions wait for the wake instead). Only an online local is offered:
 * the move restamps the owner and resumes there (devices.reassignToDevice),
 * which needs no step on the dead source, while a move to a remote runs on the
 * source daemon. Prefers the machine this window runs on, then one holding the
 * checkout, then the latest heartbeat. Sessions never move on their own
 * (sd-213); this is the click that decision leaves to a person.
 */
export function strandedMoveTarget<T extends MachineCandidate>(
  devices: T[],
  opts: { ownerDeviceId: string | null | undefined; localDeviceId: string | null; projectPath?: string | null },
): T | null {
  const owner = opts.ownerDeviceId ? devices.find((d) => d.device_id === opts.ownerDeviceId) : undefined;
  if (!owner || owner.online || deviceWakesOnUse(owner)) return null;
  const fit = devices.filter((d) => d.online && !d.is_remote && d.device_id !== owner.device_id && !isReservedDevice(d));
  const holds = (d: T) => !!opts.projectPath && deviceServesPath(d, [opts.projectPath]);
  fit.sort((a, b) =>
    Number(b.device_id === opts.localDeviceId) - Number(a.device_id === opts.localDeviceId)
    || Number(holds(b)) - Number(holds(a))
    || b.last_seen - a.last_seen);
  return fit[0] ?? null;
}

/** Whether there is a machine to choose at all: with one machine and nothing to join, the composer says nothing about it. */
export function offersMachines({ machines: roster, selectedDeviceId, joinable = [], onJoin }: {
  machines: SessionMachine[];
  selectedDeviceId: string | null;
  joinable?: ReadonlyArray<{ id: string }>;
  onJoin?: (id: string) => void;
}): boolean {
  const machines = everydayMachines(roster, selectedDeviceId);
  return machines.length > 1 || !!machines[0]?.routing_pool || (!!onJoin && joinable.length > 0);
}
