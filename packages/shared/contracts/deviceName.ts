/**
 * How a device is named in every chip, badge and picker. Web and mobile share
 * this so the same machine never reads differently on two screens.
 *
 * Show a machine's chosen name without the OS prefix and .local suffix.
 * Provisioned hosts with generated IP or UUID names read by kind instead.
 */
import { deviceWakesOnUse, isCiReservation } from "./cloudPlacement";

export type DeviceNameSource = {
  label: string;
  platform: string;
  is_remote?: boolean;
  /** A name a person set. Wins over the cloud host's name and the hostname. */
  display_name?: string | null;
  /** A cloud host's own name (its AWS Name tag), reported by the laptop that manages it. */
  cloud_host?: { name?: string | null } | null;
};

const OS_PREFIX = /^(macOS|Linux|Windows)\s*-\s*/i;

/** AWS derives "ip-A-B-C-D" from the private IPv4; nobody picked that name. */
const AWS_AUTO_HOSTNAME = /^ip-\d{1,3}(?:-\d{1,3}){3}(?:\.|$)/i;

/** Grok cloud workers stamp the instance id into the hostname. Same class: not a name a person chose. */
const GROK_BOT_VM_HOSTNAME = /^grok-bot-vm[-_]/i;

/** A third-party agent-runtime host stamps this hostname; also not a name a person chose. */
const HTCH_RUNTIME_HOSTNAME = /^htch-runtime(?:[-_]|$)/i;

/** Scaleway Mac hosts default to a UUID instead of a name a person chose. */
const MAC_UUID_HOSTNAME = /^[0-9a-f]{8}-[0-9a-f]{4}(?:-[0-9a-f]{4}){0,2}(?:-[0-9a-f]{12})?$/i;

/** An instance named for its pool: "codecast-worker-9", "union-line-1", "worker-4". */
const POOL_SLUG = /^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*-\d+$/;

/** A pooled instance's AWS name as a person reads it: "codecast-worker-9" is "Codecast Worker 9". Any other name is left as it is. */
function readableHostName(name: string): string {
  if (!POOL_SLUG.test(name)) return name;
  return name.split("-").map((w) => (w === "ci" ? "CI" : w[0]!.toUpperCase() + w.slice(1))).join(" ");
}

function hostnameFromLabel(label: string): string {
  return label.replace(OS_PREFIX, "");
}

/**
 * True when the hostname was assigned by the cloud, not chosen by a person.
 * Those boxes are remotes even if the daemon never set `is_remote` (a Linux
 * VM that heartbeats without CODECAST_REMOTE_DEVICE=1 still looks like this).
 */
export function isCloudAssignedHostname(label: string): boolean {
  const host = hostnameFromLabel(label);
  return AWS_AUTO_HOSTNAME.test(host) || GROK_BOT_VM_HOSTNAME.test(host) || HTCH_RUNTIME_HOSTNAME.test(host);
}

/**
 * A machine the viewer does not sit at: flagged remote, or a cloud-assigned
 * hostname that never got the flag. The global header chip must not speak
 * for these; the session that runs on the box may.
 */
export function isRemoteHost(d: { is_remote?: boolean | null; label?: string | null }): boolean {
  if (d.is_remote) return true;
  return !!d.label && isCloudAssignedHostname(d.label);
}

export function deviceKindLabel(d: DeviceNameSource): string {
  if (d.is_remote) return "Remote";
  if (/linux/i.test(d.platform)) return "Linux";
  // process.platform is "win32" — match that (or a friendly "Windows"), NOT a
  // bare "win", which the "win" inside "darwin" would falsely trip.
  if (/win32|windows/i.test(d.platform)) return "Windows";
  return "Mac";
}

/** A device's shown name, and whether it was generated from the machine's kind
 *  ("Cloud Linux", "Remote Mac", "AWS Linux") rather than being its own. */
function shownDeviceName(d: DeviceNameSource): { name: string; generated: boolean } {
  // A name typed in Settings wins over every generated one, including a
  // cloud host's AWS Name tag.
  const chosen = d.display_name?.trim();
  if (chosen) return { name: chosen, generated: false };
  // A cloud host someone named (union-line-1 reads "Union Line 1") reads by
  // that name; eight hosts that all read "Cloud Linux" cannot be told apart.
  const named = d.cloud_host?.name?.trim();
  if (named) return { name: readableHostName(named), generated: false };
  // The same predicate that decides "this machine boots when work arrives",
  // so the name and the placement rule cannot diverge.
  if (deviceWakesOnUse(d) && /linux/i.test(d.platform)) return { name: "Cloud Linux", generated: true };
  const host = hostnameFromLabel(d.label);
  if (d.is_remote && (!host.trim() || isCloudAssignedHostname(d.label) || MAC_UUID_HOSTNAME.test(host.replace(/\.local$/i, "")))) {
    return { name: deviceWakesOnUse(d) ? "Cloud Mac" : "Remote Mac", generated: true };
  }
  if (AWS_AUTO_HOSTNAME.test(host)) return { name: `AWS ${deviceKindLabel(d)}`, generated: true };
  // "MacBook-Pro-4.local" → "MacBook-Pro-4"
  const stripped = host.replace(/\.local$/i, "").replace(/\.([a-z0-9-]+\.)*(compute\.)?internal$/i, "");
  return { name: stripped || d.label, generated: false };
}

/** A clean display name: chosen names when present, generated hostnames by kind. */
export function deviceDisplayName(d: DeviceNameSource | undefined | null): string {
  if (!d) return "Unknown device";
  return shownDeviceName(d).name;
}

/** The shown name when it names this machine (a set name, its cloud host's
 *  name, its hostname), or undefined when it only names a kind of machine
 *  that many share ("Cloud Linux", "Remote Mac", "AWS Linux"). */
export function deviceOwnName(d: DeviceNameSource): string | undefined {
  const shown = shownDeviceName(d);
  return shown.generated || !shown.name.trim() ? undefined : shown.name;
}

/**
 * Names for a list of machines: the display name, plus the hostname that tells
 * apart machines that would otherwise read the same (six "Cloud Linux" boxes).
 */
export function distinctDeviceNames<T extends DeviceNameSource & { device_id: string; hostname?: string | null }>(
  rows: readonly T[],
): Map<string, { name: string; host?: string }> {
  const counts = new Map<string, number>();
  for (const d of rows) counts.set(deviceDisplayName(d), (counts.get(deviceDisplayName(d)) ?? 0) + 1);
  return new Map(rows.map((d) => {
    const name = deviceDisplayName(d);
    const host = (d.hostname || hostnameFromLabel(d.label)).replace(/\.local$/i, "").replace(/\.([a-z0-9-]+\.)*(compute\.)?internal$/i, "");
    return [d.device_id, (counts.get(name) ?? 0) > 1 && host && host !== name ? { name, host } : { name }];
  }));
}

/**
 * Names for machines listed together: distinctDeviceNames, then a short machine
 * id for rows that still read the same (two agent boxes both named and hosted
 * "Mac-mini"), so a pick never has to be a guess. The web's machine menus and
 * `cast devices` both name rows this way.
 */
export function listedDeviceNames<T extends DeviceNameSource & { device_id: string; hostname?: string | null }>(
  rows: readonly T[],
): Map<string, { name: string; host?: string }> {
  const names = distinctDeviceNames(rows);
  const label = (d: T) => { const n = names.get(d.device_id)!; return `${n.name}|${n.host ?? ""}`; };
  const counts = new Map<string, number>();
  for (const d of rows) counts.set(label(d), (counts.get(label(d)) ?? 0) + 1);
  return new Map(rows.map((d) => {
    const n = names.get(d.device_id)!;
    return [d.device_id, (counts.get(label(d)) ?? 0) > 1 ? { name: n.name, host: d.device_id.slice(0, 6) } : n];
  }));
}

/**
 * Machine chip order for every picker: the machines you sit at first, then
 * remotes (flagged or cloud-named), each group by display name. Machines
 * sharing a name (three "Cloud Linux") put the online one first, then the
 * offline ones most recently seen first, so a long-dead row sinks to the end.
 * last_seen only orders offline rows, whose value no heartbeat moves: an
 * online row's would reshuffle the chips under the user's thumb.
 */
export function compareMachineChips(
  a: DeviceNameSource & { online?: boolean; last_seen?: number },
  b: DeviceNameSource & { online?: boolean; last_seen?: number },
): number {
  return Number(isRemoteHost(a)) - Number(isRemoteHost(b))
    || deviceDisplayName(a).localeCompare(deviceDisplayName(b))
    || Number(!a.online) - Number(!b.online)
    || (!a.online && !b.online ? (b.last_seen ?? 0) - (a.last_seen ?? 0) : 0);
}

/** "Codecast Worker 3" and "Union Mac 1 Intern" each carry a pool and a number. */
const POOLED_NAME = /^(.*\S) (\d+)( .+)?$/;

/** The pool a machine's shown name puts it in ("Codecast Worker"), if it is numbered. */
export function machinePoolName(d: DeviceNameSource): string | undefined {
  return POOLED_NAME.exec(deviceDisplayName(d))?.[1];
}

/**
 * The name of the next machine in a pool, as its cloud instance is named
 * ("codecast-worker-9"): one past the highest number any of `names` uses, in
 * either spelling, so a number is never handed to a second machine while the
 * first is still known.
 */
export function nextPoolHostName(pool: string, names: Iterable<string | null | undefined>): string {
  let highest = 0;
  for (const raw of names) {
    const slug = (raw ?? "").trim().toLowerCase().replace(/\s+/g, "-");
    const n = slug.startsWith(`${pool}-`) ? /^\d+(?=-|$)/.exec(slug.slice(pool.length + 1))?.[0] : undefined;
    if (n) highest = Math.max(highest, Number(n));
  }
  return `${pool}-${highest + 1}`;
}

/** Whether two of these are logins of one Mac: the same number, each with a login after it ("Union Mac 1 Intern", "Union Mac 1 Admin"). */
function severalLogins(machines: readonly DeviceNameSource[]): boolean {
  const numbers = machines.map((d) => POOLED_NAME.exec(deviceDisplayName(d))).filter((m) => m?.[3]).map((m) => m![2]);
  return new Set(numbers).size < numbers.length;
}

/** `team`: the team this pool takes sessions for, once a person set one (devices.routing_pool). */
export interface MachinePool<T> { key: string; name: string; team?: string; machines: T[] }

const ciRepo = (d: { reserved_for?: string | null }) => (isCiReservation(d) ? /^ci:\s*(\S+)/i.exec(d.reserved_for!.trim())?.[1] : undefined);

/**
 * The machine list by purpose: the computers a person sits at, then one pool
 * per numbered name, so a machine added to a pool files itself. A short-lived
 * CI machine nobody numbered joins the pool that serves the same repository.
 * A pool a person set for a team (routing_pool) comes first, and unfiled machines
 * numbered with its name show in it. Placement reads routing_pool, never a name.
 */
export function machinePools<T extends DeviceNameSource & { device_id: string; reserved_for?: string | null; routing_pool?: { team: string; name: string } | null; online?: boolean; last_seen?: number }>(
  rows: readonly T[],
): { computers: T[]; pools: MachinePool<T>[] } {
  const numbered = new Map<string, T[]>();
  for (const d of rows) {
    const pool = machinePoolName(d);
    if (pool) numbered.set(pool, [...(numbered.get(pool) ?? []), d]);
  }
  // Laptops whose names carry a number ("MacBook Pro 14", "MacBook Pro 16") are computers. Local machines make a pool beside a remote one, or as the logins of one Mac.
  for (const [pool, machines] of numbered) if (!machines.some(isRemoteHost) && !severalLogins(machines)) numbered.delete(pool);
  const ciPools = new Map<string, string>();
  for (const [pool, machines] of numbered) for (const d of machines) { const repo = ciRepo(d); if (repo) ciPools.set(repo, pool); }
  const computers: T[] = [];
  const pools = new Map<string, MachinePool<T>>();
  const setKey = (p: { team: string; name: string }) => JSON.stringify([p.team, p.name]);
  const setPools = new Map(rows.flatMap((d) => (d.routing_pool ? [[setKey(d.routing_pool), d.routing_pool] as const] : [])));
  // Two teams may use one name; an unfiled machine then shows under the name alone.
  const setPoolNamed = (name: string) => { const of = [...setPools.values()].filter((p) => p.name === name); return of.length === 1 ? of[0] : undefined; };
  for (const d of rows) {
    const own = machinePoolName(d);
    const repo = ciRepo(d);
    const pool = own && numbered.has(own) ? own : repo ? ciPools.get(repo) ?? "CI" : isRemoteHost(d) ? "Cloud" : undefined;
    const set = d.routing_pool ?? (pool ? setPoolNamed(pool) : undefined);
    const key = set ? setKey(set) : pool;
    if (!key) { computers.push(d); continue; }
    const into = pools.get(key) ?? { key, name: set?.name ?? pool!, ...(set ? { team: set.team } : {}), machines: [] };
    into.machines.push(d);
    pools.set(key, into);
  }
  // A pool keeps its key when a team is chosen for it, so its open row stays open.
  const keyOf = (p: MachinePool<T>) => ([...pools.values()].filter((x) => x.name === p.name).length > 1 ? p.key : p.name);
  const byName = (a: T, b: T) => deviceDisplayName(a).localeCompare(deviceDisplayName(b), undefined, { numeric: true }) || compareMachineChips(a, b);
  return {
    computers: computers.sort(byName),
    pools: [...pools.values()].map((p) => ({ ...p, key: keyOf(p), machines: p.machines.sort(byName) })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}
