import type { Device } from "./deviceRow";
import { cloudHostManaged, cloudHostRetired, cloudPlacementFor, deviceDisplayName, isReservedDevice, type CloudHostReport, type CloudStartFrom } from "@codecast/shared/contracts";
import { defaultMachineId, intendedMachineId, projectCheckoutOn, projectOfPath, type MachineCandidate } from "./machinePicker";
import { compactAge } from "./threadState";
import { launchClaudeProfilePick } from "@codecast/shared/contracts/claudeProfileLook";

export type SessionMachine = Device & { bot_name?: string | null; runner_name?: string | null };

type Candidate = MachineCandidate & { bot_name?: string | null; cloud_host?: CloudHostReport | null };

/** A team machine as devices.listAgentBoxes sends it: a teammate's cloud host carries only its name and state (teammateCloudHost), never its images or logins. */
export type TeamBoxRow = Omit<Device, "local_project_roots" | "cloud_host"> & {
  local_project_roots?: string[];
  bot_name: string | null;
  runner_name?: string | null;
  cloud_host?: Pick<CloudHostReport, "managed_by" | "state" | "at" | "instance_id"> & Partial<CloudHostReport>;
};

export function sessionMachineChoices(devices: Device[], boxes: TeamBoxRow[]): SessionMachine[] {
  const ids = new Set(devices.map((d) => d.device_id));
  // The trimmed report names and places the machine; only the owner's own rows
  // (Settings → Machines) read the images and logins it leaves out.
  return [...devices, ...boxes.filter((b) => !ids.has(b.device_id)).map((b) => ({
    ...b,
    local_project_roots: b.local_project_roots ?? [],
    cloud_host: b.cloud_host as CloudHostReport | undefined,
  }))];
}

/**
 * The composer's cloud host: one of YOUR machines (not a team agent box) that
 * a laptop manages, so it boots itself and is prepared when work arrives
 * (cloudHostManaged, the same test the server's start chokepoint asks). An
 * offline agent box cannot be woken by the laptop — the mover needs a
 * registry entry for it — so bot boxes never qualify even when their
 * platform matches. Any other remote (your user on a team machine) is a
 * plain machine: the session starts there directly.
 */
export function isCloudHost(d: { bot_name?: string | null; is_remote?: boolean; platform?: string; cloud_host?: unknown }): boolean {
  return d.bot_name === undefined && cloudHostManaged(d);
}

/**
 * A cloud host that can serve while offline: asleep, so it boots when the
 * session starts. A host whose instance is gone (cloudHostRetired) never
 * boots, so nothing may default to it or count it as asleep.
 */
export function sleepingCloudHost(d: Candidate, roster: Candidate[]): boolean {
  return isCloudHost(d) && !cloudHostRetired(d, roster);
}

/**
 * The cloud host to offer, if the user has one — offline included, since a
 * stopped host is asleep (but never one that is gone). Only the first: one
 * cloud box per account is the shape the product has, and choosing among
 * several belongs in the machine row, which already lists them.
 */
export function cloudHostOf<T extends Candidate>(devices: T[]): T | null {
  // A host reserved for one job (devices.reserved_for) is picked by name, never by the toggle.
  return devices.find((d) => !isReservedDevice(d) && sleepingCloudHost(d, devices)) ?? null;
}

type SelectionOpts = Parameters<typeof defaultMachineId>[1];

/**
 * Where a composer opens. The DROPDOWN is the standing choice: an explicit
 * pick is remembered (last_picked_device_id) and honoured for every later new
 * session, even while a cloud host sleeps. "Run in the cloud" is THIS
 * composer's override: it moves the component-local pick and remembers
 * nothing. Cloud mode itself is derived from whichever machine wins here
 * (`isCloudHost(selected)`), never stored beside it.
 *
 * Ladder: owner if (online || cloud host) → your saved default → your last
 * hand pick (both if online || cloud host, and able to open the folder) →
 * the machine this client runs on → the checkout holder → any online local →
 * the usual remote rungs (sd-2611: a remembered choice outranks "the machine
 * I'm on", so the Studio you picked stays picked from the laptop).
 * No toggle rung: memory above the owner rung is what let an eagerly-created
 * laptop-owned row render as "Cloud Linux" without ever being parked.
 */
export function defaultSessionMachineId(devices: Candidate[], opts: SelectionOpts) {
  const own = devices.filter((d) => d.bot_name === undefined);
  const wakeOk = (d: MachineCandidate) => sleepingCloudHost(d as Candidate, devices);
  const owner = devices.find((d) => d.device_id === opts?.ownerDeviceId && (d.online || isCloudHost(d)));
  // The machine you sit at is one of yours, never a team box.
  const localDeviceId = own.some((d) => d.device_id === opts?.localDeviceId) ? opts?.localDeviceId : null;
  return owner?.device_id
    ?? intendedMachineId(devices, { ...opts, localDeviceId, wakeOk })
    ?? defaultMachineId(own.length ? own : devices, { ...opts, wakeOk });
}

/**
 * Whether a machine chip should say it lacks the project: a machine that
 * reports its project folders and holds no checkout of it. A cloud host never
 * does, since it clones what it is given, and a machine reporting no folders
 * is unknown rather than lacking.
 */
export function machineLacksProject(d: Candidate, project: { path: string; checkouts?: string[] } | null | undefined): boolean {
  return !!project && !isCloudHost(d) && projectCheckoutOn(d, project) === null;
}

export type ProjectRoute = {
  /** The machine the session runs on: the pill moves to it before send. */
  deviceId: string | null;
  /** The folder on that machine. */
  path: string;
  /** True when the pick moved the session off the selected machine. */
  moved: boolean;
};

/**
 * Where a project picked from the person's list runs. The list spans every
 * machine, but the stamp wins routing outright, so a pick must never land on
 * a machine that cannot cd into it. The selected machine keeps the session
 * when it can serve the project: a cloud host (it clones what it is given),
 * a machine holding a checkout (its own path is used), or a machine that
 * reports no folders (nothing to judge by). Otherwise the session moves to a
 * machine holding the project: the one this window runs on first, then the
 * usual ladder (saved default, last hand pick, online local, remotes) over the
 * holders. When only a cloud host holds it, a cloud host takes it. With no
 * holder anywhere it stays put. The caller shows the move in
 * the machine pill and stamps that same machine: never a silent re-home.
 */
export function routeProjectPick<T extends Candidate>(
  devices: T[],
  project: { path: string; checkouts?: string[] },
  opts: SelectionOpts & { selectedDeviceId: string | null },
): ProjectRoute {
  const stay = { deviceId: opts.selectedDeviceId, path: project.path, moved: false };
  const selected = devices.find((d) => d.device_id === opts.selectedDeviceId);
  if (!selected || isCloudHost(selected)) return stay;
  const own = projectCheckoutOn(selected, project);
  if (own !== null) return { ...stay, path: own ?? project.path };
  const holders = devices.filter((d) => !isReservedDevice(d) && !isCloudHost(d) && projectCheckoutOn(d, project));
  if (holders.length === 0) {
    // Only a cloud host has it (or one could clone it): run there rather than
    // on a machine that cannot open it.
    const host = devices.find((d) => d.device_id === opts.lastPicked && isCloudHost(d)) ?? cloudHostOf(devices);
    return host && devices.some((d) => isCloudHost(d) && projectCheckoutOn(d, project))
      ? { deviceId: host.device_id, path: project.path, moved: true }
      : stay;
  }
  const here = holders.find((d) => d.device_id === opts.localDeviceId);
  const target = here?.device_id ?? defaultSessionMachineId(holders, { ...opts, ownerDeviceId: null, projectPath: project.path });
  const device = target ? holders.find((d) => d.device_id === target) : undefined;
  if (!device) return stay;
  return { deviceId: device.device_id, path: projectCheckoutOn(device, project) ?? project.path, moved: true };
}

/**
 * The folder a session keeps when the person picks machine `d` by hand: that
 * machine's checkout of the current project, else the path as it stands (a
 * cloud host clones the path it is given; a machine without the project is
 * marked by machineLacksProject).
 */
export function projectPathOnPick(d: Candidate, project: { path: string; checkouts?: string[] }): string {
  return (isCloudHost(d) ? null : projectCheckoutOn(d, project)) ?? project.path;
}

/**
 * The project a new session opens on when nobody chose one: the top project
 * of the person's list the selected machine can serve where it is, so the
 * defaulted folder never sits on a machine without it.
 */
export function firstServableProject<T extends { path: string; checkouts?: string[]; suggested?: boolean }>(
  devices: Candidate[],
  projects: T[],
  selectedDeviceId: string | null,
): T | undefined {
  return projects.find((p) => !p.suggested && !routeProjectPick(devices, p, { selectedDeviceId }).moved) ?? projects[0];
}

/**
 * Where the phone's sheet opens under a filter down to one project
 * (filteredProjectPath): routed as a hand pick of it is, so the folder is the
 * intended machine's own checkout, or the machine moves to one that has it.
 */
export function routeFilteredProject(
  devices: Candidate[],
  projects: ReadonlyArray<{ path: string; checkouts?: string[] }>,
  filterPath: string | null | undefined,
  opts: SelectionOpts & { pickedDeviceId: string | null },
): ProjectRoute | null {
  const project = projectOfPath(filterPath, projects);
  if (!project) return null;
  return routeProjectPick(devices, project, { ...opts, selectedDeviceId: opts.pickedDeviceId ?? intendedMachineId(devices, { ...opts, projectPath: null }) });
}

export type MachineSelection = { pickedDeviceId: string | null; cloudMode: boolean };

/** A chip click: the pick is that machine, and cloud mode follows from it. */
export function machineSelectionAfterPick(d: Candidate): MachineSelection {
  return { pickedDeviceId: d.device_id, cloudMode: isCloudHost(d) };
}

/**
 * The "run in the cloud" toggle. On → the cloud host (cloud mode false when
 * the roster has none). Off → what the ladder would choose among the non-cloud
 * machines (null when only cloud hosts exist; the toggle is disabled then, see
 * cloudToggleAvailable). Either way `cloudMode === isCloudHost(picked)`.
 */
export function machineSelectionAfterCloudToggle(
  devices: Candidate[],
  opts: SelectionOpts,
  turningOn: boolean,
): MachineSelection {
  if (turningOn) {
    const host = cloudHostOf(devices);
    return { pickedDeviceId: host?.device_id ?? null, cloudMode: !!host };
  }
  const nonCloud = devices.filter((d) => !isCloudHost(d));
  return { pickedDeviceId: defaultSessionMachineId(nonCloud, opts), cloudMode: false };
}

/**
 * Whether the toggle can act: there is a host to turn on to, and — when it is
 * already on — a non-cloud machine to turn off to. A cloud-only roster leaves
 * it on and disabled instead of bouncing the pick to null.
 */
export function cloudToggleAvailable(devices: Candidate[], cloudMode: boolean): boolean {
  if (!cloudHostOf(devices)) return false;
  return !cloudMode || devices.some((d) => !isCloudHost(d));
}

/**
 * A machine chip's tooltip. A sleeping cloud host is not an offline laptop:
 * it boots when the session starts, so its chip must not promise a fallback
 * to another machine. A gone one says so, and where to remove it.
 */
export function machineChipTitle(d: SessionMachine, roster: SessionMachine[]): string {
  const name = deviceDisplayName(d);
  const where = d.cloud_host ? ` (${[d.cloud_host.instance_type, d.cloud_host.region, d.cloud_host.instance_id].filter(Boolean).join(", ")})` : "";
  if (d.online) return `Run this session on ${name}${where}`;
  const seen = `last seen ${compactAge(Date.now() - d.last_seen)} ago`;
  if (cloudHostRetired(d, roster)) return `${name}${where} no longer exists: its laptop stopped reporting it, ${seen}. Remove it in Settings → Devices`;
  if (isCloudHost(d)) return `${name}${where} is asleep, ${seen} — it boots when the session starts`;
  return `${name} is offline, ${seen} — will fall back to an online machine with this repo`;
}

/**
 * The short note after a chip's name. Always "gone" for a cloud host that no
 * longer exists; otherwise only when another chip shares the name, so three
 * "Cloud Linux" chips read apart: the offline ones by how long they have been
 * off, the online one by where it runs.
 */
export function machineChipNote(d: SessionMachine, roster: SessionMachine[]): string | null {
  if (cloudHostRetired(d, roster)) return "gone";
  const name = deviceDisplayName(d);
  if (!roster.some((o) => o !== d && o.bot_name === d.bot_name && deviceDisplayName(o) === name)) return null;
  if (!d.online) return `${isCloudHost(d) ? "asleep" : "off"} ${compactAge(Date.now() - d.last_seen)}`;
  // Region is the same for every host in one account, so it never tells two apart.
  const host = d.cloud_host;
  return host ? [host.instance_type, host.instance_id.slice(-4)].filter(Boolean).join(" ") : d.device_id.slice(0, 6);
}

/**
 * Does a switch to `target` have to PARK the row (a laptop prepares the host
 * first), or can it start there plainly? The shared predicate decides, so the
 * composer, createSessionFromStub and the server's start chokepoint agree. A
 * machine-only switch (no folder) has no path to judge and always parks.
 */
export function cloudParkNeeded(opts: {
  target: SessionMachine | undefined;
  locals: SessionMachine[];
  path: string;
}): boolean {
  if (!opts.target || !isCloudHost(opts.target)) return false;
  return !opts.path || cloudPlacementFor({ target: opts.target, locals: opts.locals, paths: [opts.path] }) !== "native";
}

/**
 * The reconfigureSession payload for a folder or machine switch.
 *
 * Two rules live here. A PARK carries the host id, the workspace pick and
 * what the worktree starts from, and never an `isolated` flag: a cloud
 * session's worktree is made on the host by the laptop that prepares it, so
 * asking for one here would build a second worktree on this machine. Every
 * other target carries the user's real toggle and the plain target device —
 * including the un-park that runs while the composer still shows cloud mode.
 */
export function switchReconfigureArgs(opts: {
  /** A machine-only switch leaves the row's folder alone. */
  machineOnly: boolean;
  path: string;
  cloudPark: boolean;
  targetDeviceId: string | null;
  isolated: boolean;
  cloudShared: boolean;
  cloudStartFrom: CloudStartFrom;
  /** The session's Claude provider profile is not on the target machine: leave
   *  it, to the default account (machineSwitchDropsClaudeProfile). */
  dropClaudeProfile?: boolean;
}): Record<string, unknown> {
  return {
    ...(opts.dropClaudeProfile ? { claude_profile: null, model: "default" } : {}),
    ...(opts.machineOnly ? {} : { project_path: opts.path, git_root: opts.path }),
    isolated: opts.cloudPark ? undefined : opts.isolated || undefined,
    ...(opts.cloudPark && opts.targetDeviceId
      ? {
          cloud_device_id: opts.targetDeviceId,
          cloud_workspace: opts.cloudShared ? "shared" : "isolated",
          cloud_start_from: opts.cloudShared ? "origin_main" : opts.cloudStartFrom,
        }
      : opts.targetDeviceId ? { target_device_id: opts.targetDeviceId } : {}),
  };
}

/**
 * Whether switching a blank session to `target` leaves its Claude provider
 * profile behind: it has one and the machine cannot start it. The picker
 * already shows Default for such a machine, so the switch says so too, or the
 * server refuses the whole reconfigure ("This machine has no Claude provider profile").
 */
export function machineSwitchDropsClaudeProfile(
  row: { agent_type?: string; claude_profile?: string | null; claude_profile_model?: string | null } | undefined,
  target: Parameters<typeof launchClaudeProfilePick>[0],
): boolean {
  if (!row?.claude_profile || row.agent_type !== "claude_code") return false;
  return launchClaudeProfilePick(target, row.claude_profile, row.claude_profile_model).profile === null;
}
