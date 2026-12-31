/**
 * Whether a cloud host has the memory to take one more session, read over
 * ssh right before a placement commits to it.
 *
 * A placement on a host that is out of memory does not fail where the memory
 * runs out. Every step stalls in swap instead (the mirror stamp read, the
 * seed's git receive, the install) until one of their timeouts fires, eight
 * to thirteen minutes in, with an error that names the step and not the box
 * (a t3.medium carrying a hundred sessions, 2026-10-14). One probe up front
 * turns that into a choice made in seconds: another awake host with room, or
 * a refusal that says what is full.
 */

import { parseLinuxMemory, parseMacMemory } from "../systemResources.js";
import { readRepoNeed, tooSmallFor, type RepoNeed } from "../repoNeed.js";
import { hostState, readHosts, resolveCloudHost, toRemoteHost, takesUnnamedWork, type CloudHost } from "../browser/cloudHost.js";
import { ssh } from "../remote/session-move.js";
import type { HostFacts } from "../hosts/providers/types.js";
import { CLOUD_HOST_OFFERED_SIZES, RUN_LIMIT_HOLD_MINUTES, runEndsAt, runMinutesLeft, noRoomText, type CloudNoRoom } from "@codecast/shared/contracts";

export { readRepoNeed, tooSmallFor, type RepoNeed };

const GiB = 1024 ** 3;
const PROBE_TIMEOUT_MS = 20_000;
/** Below this a new agent, its install and a typecheck reach the OOM killer. */
const MIN_AVAILABLE = 1 * GiB;
/** Swap this full means the working set already exceeds RAM: the next spike is an OOM kill. */
const MAX_SWAP_USED = 0.8;

const PROBE = "uname -s; echo ---; if [ -r /proc/meminfo ]; then cat /proc/meminfo; echo ---; cat /proc/pressure/memory 2>/dev/null;"
  + " else vm_stat; echo ---; sysctl vm.swapusage kern.memorystatus_vm_pressure_level hw.memsize; fi";

export interface Headroom {
  fit: boolean;
  /** What is short, for the log and the error: "swap 1.9 of 2.0 GB used". */
  why?: string;
  memoryAvailable?: number;
  /** The host's whole memory, measured against what the repo declares it needs. */
  memoryTotal?: number;
}

const gb = (n: number) => (n / GiB).toFixed(1);

/** The verdict on the probe's output. Pure, for tests. */
export function headroomFromProbe(out: string): Headroom {
  const [system = "", first = "", second = ""] = out.split(/^---$/m);
  let memoryAvailable: number | undefined;
  let memoryTotal: number | undefined;
  let pressure: string;
  let swapUsed: number | undefined;
  let swapTotal: number | undefined;
  if (system.trim() === "Linux") {
    const mem = parseLinuxMemory(first, second);
    memoryAvailable = mem.memoryAvailable;
    memoryTotal = mem.memoryTotal;
    pressure = mem.pressure;
    swapUsed = mem.swapUsedBytes;
    swapTotal = Number(first.match(/^SwapTotal:\s+(\d+)/m)?.[1]) * 1024;
  } else {
    const total = Number(second.match(/hw\.memsize:\s*(\d+)/)?.[1]);
    const mem = parseMacMemory(first, second, second.split("\n").find((l) => l.startsWith("kern.memorystatus")) ?? "", total);
    memoryAvailable = mem.memoryAvailable;
    if (Number.isFinite(total) && total > 0) memoryTotal = total;
    pressure = mem.pressure;
  }
  const why = pressure === "critical" || pressure === "elevated" ? `memory pressure ${pressure}`
    : memoryAvailable !== undefined && memoryAvailable < MIN_AVAILABLE ? `${gb(memoryAvailable)} GB of memory free`
    : swapUsed !== undefined && swapTotal && swapTotal > 0 && swapUsed / swapTotal >= MAX_SWAP_USED ? `swap ${gb(swapUsed)} of ${gb(swapTotal)} GB used`
    : undefined;
  return { fit: !why, ...(why ? { why } : {}), ...(memoryAvailable !== undefined ? { memoryAvailable } : {}), ...(memoryTotal !== undefined ? { memoryTotal } : {}) };
}

export function probeHeadroom(host: CloudHost, run = ssh): Headroom {
  try {
    return headroomFromProbe(run(toRemoteHost(host), PROBE, PROBE_TIMEOUT_MS));
  } catch (err) {
    const e = err as { code?: string; stderr?: string | Buffer; message?: string };
    const detail = e.code === "ETIMEDOUT" ? `no answer over ssh within ${PROBE_TIMEOUT_MS / 1000}s`
      : `memory probe failed: ${(e.stderr?.toString() || e.message || String(err)).trim().split("\n").pop()}`;
    return { fit: false, why: detail };
  }
}

export interface HostChoiceDeps {
  resolve: (hostArg?: string) => CloudHost;
  hosts: () => CloudHost[];
  state: (host: CloudHost) => string;
  runLeft: (host: CloudHost) => number | undefined;
  probe: (host: CloudHost) => Headroom;
}

function placementDeps(): HostChoiceDeps {
  const facts = new Map<string, HostFacts | null>();
  const factsOf = (host: CloudHost): HostFacts | null => {
    if (!facts.has(host.id)) {
      try { facts.set(host.id, hostState(host)); } catch { facts.set(host.id, null); }
    }
    return facts.get(host.id)!;
  };
  return {
    resolve: resolveCloudHost,
    hosts: readHosts,
    state: (host) => factsOf(host)?.state ?? "unknown",
    runLeft: (host) => {
      const startedAt = host.maxRunMinutes ? factsOf(host)?.startedAt : undefined;
      return startedAt === undefined ? undefined : runMinutesLeft(runEndsAt(startedAt, host.maxRunMinutes!), Date.now());
    },
    probe: (host) => probeHeadroom(host),
  };
}

/**
 * The autoscale policies a session may launch under. A pool's template serves
 * its own pool alone: a session outside it may use the pool's awake hosts, but
 * a host launched for it would be filed in no pool and pass the pool's cap.
 */
export function policiesInScope<P extends { device_id: string }>(policies: P[], scope: { eligible?: ReadonlySet<string>; otherPools?: ReadonlySet<string> }): P[] {
  return policies.filter((p) => (!scope.eligible || scope.eligible.has(p.device_id)) && !scope.otherPools?.has(p.device_id));
}

/** Autoscale as the laptop applies it: the template to copy, how many hosts it may add, at what size. */
export interface AutoscalePlan {
  template: CloudHost;
  maxExtra: number;
  size: string;
}

/** Free memory a host keeps a placement at: below it, a roomier host takes the session. */
const ROOMY = 4 * GiB;

export interface HostChoice {
  host: CloudHost;
  moved: boolean;
  /** The host asked for, when the placement went elsewhere, and why. */
  from?: CloudHost;
  why?: string;
  /** Autoscale's answer: launch a host like this one first, then place there. */
  launch?: { like: CloudHost; size: string };
  /** The host is smaller than the repo needs and nothing that fits was free: why, for the session to be told. */
  small?: string;
}

/** The host asked for has no room, and the session was not to go to another one. */
export class CloudHostFull extends Error {
  constructor(message: string, readonly asked: CloudHost, readonly noRoom: CloudNoRoom) { super(message); }
}

/** The smallest offered size whose memory covers the need, never below the one asked for. A policy
 *  stored before the memory floor names a size no longer offered, and gets the smallest offered. */
export function sizeFor(need: RepoNeed | undefined, atLeast: string): string {
  const fits = CLOUD_HOST_OFFERED_SIZES.filter((s) => s.memory_gb * GiB * 0.9 >= (need?.memoryBytes ?? 0));
  const floor = CLOUD_HOST_OFFERED_SIZES.find((s) => s.type === atLeast);
  const pick = fits.find((s) => !floor || s.memory_gb >= floor.memory_gb);
  // Nothing offered covers the need: the largest offered, never a size below the floor.
  return pick?.type ?? CLOUD_HOST_OFFERED_SIZES[CLOUD_HOST_OFFERED_SIZES.length - 1]!.type;
}

/**
 * The host a placement should use. The asked-for host keeps it when it is
 * asleep (a box that boots for this session starts empty) or has ROOMY free
 * and the memory the repo needs (`need`). Otherwise, when `fallback` allows,
 * sessions spread: the awake provisioned host with room and the repo's
 * memory, same platform first, then the most free memory, takes it; a tight
 * host that still has room keeps it when nothing roomier exists.
 * Without autoscale a sleeping host is never woken in another's place.
 *
 * With autoscale, a session that has no room anywhere awake first wakes a
 * sleeping host (same platform first), then, under the cap, launches one like
 * the template, at least as big as the repo needs. Hosts it added count
 * against the cap until they are gone from the provider, asleep or not.
 *
 * A host smaller than the repo needs but with room is the last resort: the
 * session lands there with `small` saying why, so it is told up front that
 * its typecheck and dev server will not run. Throws when no host can take
 * the session.
 *
 * `stay`: the session runs on the asked host or not at all, because a person
 * or an agent named it, or because it brings uncommitted changes to a default.
 * Nothing else is woken or launched; a full host throws CloudHostFull with the
 * awake hosts that have room, for whoever chooses next.
 */
export function chooseCloudHost(
  hostArg: string | undefined,
  log: (m: string) => void,
  opts: { eligible?: ReadonlySet<string>; otherPools?: ReadonlySet<string>; fallback: boolean; stay?: "named" | "changes"; autoscale?: AutoscalePlan; need?: RepoNeed },
  deps: HostChoiceDeps = placementDeps(),
): HostChoice {
  const asked = deps.resolve(hostArg);
  const awake = (h: CloudHost) => deps.state(h) === "running";
  const endsIn = (h: CloudHost) => { const left = deps.runLeft(h); return left !== undefined && left < RUN_LIMIT_HOLD_MINUTES ? left : undefined; };
  if (!asked.address || !awake(asked)) return { host: asked, moved: false };
  const askedEndsIn = endsIn(asked);
  const room: Headroom = askedEndsIn !== undefined ? { fit: false, why: `reaches its run limit in ${askedEndsIn} min` } : deps.probe(asked);
  const small = tooSmallFor(room, opts.need);
  const free = room.memoryAvailable !== undefined ? `${gb(room.memoryAvailable)} GB free` : "free memory unknown";
  const fallback = opts.fallback && !opts.stay;
  if (room.fit && !small && (!fallback || (room.memoryAvailable ?? 0) >= ROOMY)) return { host: asked, moved: false };
  const full = `${asked.id} has no room for another session (${room.why})`;
  // A host reserved for one job (devices.reserved_for), or whose setup never finished, is never a fallback; it takes work only when named.
  // `eligible` keeps a pooled session inside its pool.
  const others = deps.hosts().filter((h) => h.id !== asked.id && h.deviceId && (!opts.eligible || opts.eligible.has(h.deviceId)) && takesUnnamedWork(h));
  const platform = (h: CloudHost) => h.platform ?? "linux";
  const samePlatformFirst = (a: CloudHost, b: CloudHost) => Number(platform(b) === platform(asked)) - Number(platform(a) === platform(asked));
  /** The other awake hosts that can take the session, same platform first, then the most free memory. */
  const withRoom = () => others
    .filter((h) => h.address && awake(h) && endsIn(h) === undefined)
    .map((h) => ({ h, room: deps.probe(h) }))
    .filter((c) => c.room.fit && !tooSmallFor(c.room, opts.need))
    .sort((a, b) => samePlatformFirst(a.h, b.h) || (b.room.memoryAvailable ?? 0) - (a.room.memoryAvailable ?? 0));
  if (!fallback) {
    if (room.fit) return { host: asked, moved: false, small };
    if (opts.stay) {
      const noRoom: CloudNoRoom = {
        why: room.why!,
        ...(opts.need && room.why!.endsWith("memory free") ? { need: `${Math.round(opts.need.memoryBytes / GiB)} GB` } : {}),
        ...(opts.stay === "changes" ? { changes: true } : {}),
        rooms: withRoom().map((c) => ({ host_id: c.h.id, host_device_id: c.h.deviceId, ...(c.room.memoryAvailable !== undefined ? { free_gb: Math.floor(c.room.memoryAvailable / GiB) } : {}) })),
      };
      throw new CloudHostFull(noRoomText(asked.id, noRoom, (h) => h.host_id), asked, noRoom);
    }
    throw new Error(`${full}: free memory there (stop sessions on it), or start this session in its own worktree so it can go to another host`);
  }
  const best = withRoom().find((c) => (room.fit && !small ? (c.room.memoryAvailable ?? 0) >= ROOMY : true));
  const why = !room.fit ? room.why! : small ? `too small: ${small}` : `only ${free}`;
  const lead = `${asked.id} ${!room.fit ? `has no room for another session (${why})` : small ? `is ${why}` : `is tight (${why})`}`;
  if (best) {
    log(`${lead}: placing on ${best.h.id} instead (${best.room.memoryAvailable !== undefined ? `${gb(best.room.memoryAvailable)} GB free` : "has room"})`);
    return { host: best.h, moved: true, from: asked, why };
  }
  if (room.fit && !small) return { host: asked, moved: false };
  let capped = "";
  if (opts.autoscale) {
    const sleeping = others.filter((h) => deps.state(h) === "stopped").sort((a, b) => samePlatformFirst(a, b) || Number(!!b.autoscaled) - Number(!!a.autoscaled))[0];
    if (sleeping) {
      log(`${lead}: waking ${sleeping.id} (autoscale)`);
      return { host: sleeping, moved: true, from: asked, why };
    }
    // The cap is per pool. A host in no pool yet counts here, so a launch whose filing failed never frees the cap.
    const added = deps.hosts().filter((h) => h.autoscaled && !(h.deviceId && opts.otherPools?.has(h.deviceId)) && deps.state(h) !== "missing").length;
    const { template, maxExtra, size } = opts.autoscale;
    if (added >= maxExtra) {
      capped = `; autoscale already added ${added} of ${maxExtra} hosts`;
    } else {
      const required = sizeFor(opts.need, size);
      if (required === size) {
        log(`${lead}: launching a ${size} like ${template.id} (autoscale, ${added + 1} of ${maxExtra})`);
        return { host: template, moved: true, from: asked, why, launch: { like: template, size } };
      }
      const rate = CLOUD_HOST_OFFERED_SIZES.find((s) => s.type === required)!.hourly_usd;
      capped = `; autoscale allows ${size}. To confirm ${required} at $${rate}/hour per host, run cast hosts autoscale ${template.id} on --size ${required}`;
    }
  }
  if (room.fit) {
    log(`${asked.id} is ${why}, and no host that fits is awake${capped}: placing there anyway`);
    return { host: asked, moved: false, small };
  }
  throw new Error(`${full}, and no other awake cloud host has room${capped}: free memory there (stop sessions on it), add a cloud host, or move this session to a laptop`);
}
