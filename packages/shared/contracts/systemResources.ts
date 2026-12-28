export type ResourceKind = "agent" | "browser" | "simulator" | "tool" | "app" | "system";
export type ResourcePressure = "normal" | "elevated" | "critical" | "unknown";

export interface ResourceProcess {
  pid: number;
  ppid: number;
  startedAt?: number;
  name: string;
  kind: ResourceKind;
  cpu: number;
  rss: number;
  sessionId?: string;
  sharedSessionIds?: string[];
  /** Started by `sessionId` outside its agent's process tree, found through its
   *  inherited environment: in a tmux pane the agent created, or a job it
   *  backgrounded (`&`, nohup) that was reparented. Stopped with the session
   *  when the session moves, like the tree. */
  detached?: "tmux" | "background" | true;
  /** Large files this process has open outside system and tool paths, measured
   *  for a session's heavy processes only. `root` is the place they share
   *  (a library bundle, else the directory). Work on them stays on this machine. */
  localData?: { bytes: number; files: number; root: string };
  /** Put at background priority by the daemon at a person's request (efficiency
   *  cores on macOS, nice on Linux). */
  background?: true;
}

export interface ResourcePoint {
  at: number;
  cpuPercent?: number;
  memoryTotal: number;
  memoryAvailable: number;
  memoryAvailableIsEstimate: boolean;
  compressedBytes?: number;
  swapUsedBytes?: number;
  /** Memory the machine can hand out without compressing or swapping anything, where memoryAvailable is only an estimate (macOS). */
  memoryUsableBytes?: number;
  /** Swap traffic since the last sample, in plus out. Absent when there is no rate: the first sample, or counters that went back at a reboot. */
  swapBytesPerSecond?: number;
  /** Free space on the disk the machine works on. */
  diskFreeBytes?: number;
  pressure: ResourcePressure;
  load1: number;
  logicalCpus: number;
  processCount?: number;
  threadCount?: number;
  diskReadBytesPerSecond?: number;
  diskWriteBytesPerSecond?: number;
  networkReceivedBytesPerSecond?: number;
  networkSentBytesPerSecond?: number;
  /** The daemon's load governor level when sampled (packages/cli/src/loadGovernor.ts). */
  governor?: "calm" | "busy" | "over";
}

export interface ResourceGroup {
  kind: ResourceKind;
  cpu: number;
  rss: number;
  processCount: number;
}

export interface MachineResourceSnapshot {
  version: 1;
  deviceId: string;
  platform: string;
  sample: ResourcePoint;
  processes: ResourceProcess[];
  groups: ResourceGroup[];
  omittedProcessCount: number;
  collectionDurationMs: number;
  limitations: string[];
  /** Set when the process list is older than the sample: the capture timed out and the server kept the last list it had, captured at this time. */
  processesAt?: number;
  /** The typecheck asks waiting here for a watcher slot, in the order they are served (cli checkCapacity listQueue). Absent: none. */
  waitingJobs?: WaitingJob[];
}

/** One ask waiting on a machine: a `cast check` waiting for a typecheck watcher slot. */
export interface WaitingJob {
  kind: "typecheck";
  project: string;
  /** The asking session's conversation, when it ran inside one. */
  conversationId?: string;
  /** When it joined the queue. */
  at: number;
}

/** The most waiting asks one report carries. */
export const WAITING_JOBS_LIMIT = 32;

export const RESOURCE_PROCESS_LIMIT = 256;
export const RESOURCE_HISTORY_LIMIT = 120;

/**
 * How long a press of "Park idle sessions" on an overload alert stays live.
 * The daemon acts on a request no older than this (it hears it in a report
 * answer, within a minute), and the button reads as requested for as long.
 */
export const IDLE_PARK_REQUEST_FRESH_MS = 30 * 60_000;
export const RESOURCE_STALE_MS = 120_000;

/** CPU use at which a machine counts as busy: the overload alert's bar, and what a machine chip warns at. */
export const CPU_BUSY_PERCENT = 90;

export function cpuBusy(p: { cpuPercent?: number }): boolean {
  return (p.cpuPercent ?? 0) >= CPU_BUSY_PERCENT;
}

// How long a reason must hold before it counts as an incident. Short spikes
// (a build, a test run, an agent fan-out) are normal work, not something to act on.
const SUSTAIN_MS = 3 * 60_000;

// The widest gap between two stored points that still continues an incident.
// The daemon samples every 30 s and the server stores at most one report a
// minute (RESOURCE_REPORT_MIN_MS), so stored points land 60, 90 or (one report
// lost) 120 s apart. At 90 s the bar sat on the ordinary cadence: a gap of
// 90,013 ms broke a continuous incident into "new" ones (jb-m2-pro, 2026-12-10).
const MAX_POINT_GAP_MS = 150_000;

export interface ResourceIncident {
  level: "elevated" | "critical";
  since: number;
  reason: string;
}

export function sustainedResourcePressure(points: ResourcePoint[], now: number): ResourceIncident | null {
  const recent = points.filter(p => p.at <= now && now - p.at <= 10 * 60_000).sort((a, b) => a.at - b.at);
  if (recent.length < 3 || now - recent[recent.length - 1].at > RESOURCE_STALE_MS) return null;
  const reason = (p: ResourcePoint): string | null => {
    if (p.pressure === "critical") return "The operating system reports critical memory pressure";
    if (p.pressure === "elevated") return "The operating system reports elevated memory pressure";
    if (!p.memoryAvailableIsEstimate && p.memoryTotal > 0 && p.memoryAvailable / p.memoryTotal < 0.1) return "Available memory has stayed below 10%";
    // Load average is not a reason: it counts every runnable and blocked thread, so a
    // fleet of agent processes keeps it far above the core count while the CPU idles.
    if (cpuBusy(p)) return `CPU use has stayed above ${CPU_BUSY_PERCENT}%`;
    return null;
  };
  let incident: ResourceIncident | null = null;
  let high: ResourcePoint[] = [], recovery: ResourcePoint[] = [];
  let previous: ResourcePoint | undefined;
  for (const point of recent) {
    if (previous && point.at - previous.at > MAX_POINT_GAP_MS) { incident = null; high = []; recovery = []; }
    previous = point;
    const why = reason(point);
    if (!incident) {
      high = why ? [...high, point] : [];
      if (high.length >= 3 && point.at - high[0].at >= SUSTAIN_MS) {
        incident = { level: high.every(p => p.pressure === "critical") ? "critical" : "elevated", since: high[0].at, reason: why! };
      }
      continue;
    }
    high = why ? [...high, point] : [];
    let criticalStart = high.length - 1;
    while (criticalStart >= 0 && high[criticalStart].pressure === "critical") criticalStart--;
    const critical = high.slice(criticalStart + 1);
    if (critical.length >= 3 && point.at - critical[0].at >= 60_000) incident = { ...incident, level: "critical", reason: why! };
    else if (why && incident.level !== "critical") incident = { ...incident, reason: why };
    const recovered = !why && point.cpuPercent !== undefined && point.cpuPercent < 75 && (point.pressure === "normal" || (!point.memoryAvailableIsEstimate && point.memoryAvailable / Math.max(point.memoryTotal, 1) >= 0.15));
    recovery = recovered ? [...recovery, point] : [];
    if (recovery.length >= 3 && point.at - recovery[0].at >= 60_000) { incident = null; high = []; recovery = []; }
  }
  return incident;
}

/** Bytes in binary units, the way every resource surface shows them. */
export function fmtBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "n/a";
  const gb = bytes / 1024 ** 3;
  if (gb >= 100) return `${gb.toFixed(0)} GB`;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / 1024 ** 2;
  return mb >= 1 ? `${mb.toFixed(0)} MB` : `${Math.round(bytes / 1024)} KB`;
}

/** Process CPU, where one core is 100%. */
export function fmtCpu(cpu: number | undefined): string {
  if (cpu === undefined || !Number.isFinite(cpu)) return "n/a";
  return cpu >= 100 ? `${(cpu / 100).toFixed(1)} cores` : `${cpu.toFixed(cpu < 10 ? 1 : 0)}%`;
}
