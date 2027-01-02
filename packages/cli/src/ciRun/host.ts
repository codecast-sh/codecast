// What a CI host must give a run before it starts, for hosts that also carry agent sessions (Union's line hosts run
// dozens beside CI). Ported from Union's runner (outreach/scripts/ci/own-ci.ts hostReadings and resources.json,
// own-ci-dispatch.ts ADMIT and refusal, backend/src/lib/line/checkSlot.ts holdCheckSlot), so a codecast run and
// Union's own-ci share one lock and one admission rule on a host they both use:
//
// - The host's CI slot: `<state>/ci-slot/slot-<n>`, a file naming its holder's pid, made with O_EXCL. A file whose pid
//   is gone is free; EPERM from signal 0 is a live process of another user. Union's own-ci holds slot-0 of the same
//   directory (slots: 1), so with ci.toml [host] shared_ci_slot a codecast run and Union's never run side by side.
// - Admission: a run starts only while MemAvailable, memory pressure (full avg60) and CPU pressure (some avg60) are
//   within ci.toml's [host] thresholds (with a soft limit for sessions, memory pressure counts only while the host is short of memory); otherwise it is refused with the readings, and the pool tick leaves the lease.
// - Requeue once: a lease run that ends infra on its first attempt gives the sha back unrecorded and marks it here,
//   so this host leaves it to another for AVOID_MS while another host holds a live run on the lane (ciPoolHost.ts); a
//   host with none awake beside it takes its own retry at once.

import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CiConfig, CiHostRules } from "@codecast/shared/contracts/ciConfig";
import { shortOfMemory } from "../memoryMargin.js";
import { configuredLimits } from "../memoryScope.js";
import { mayDelete } from "../workspace/recordHold.js";

/** The host as the kernel reports it, in Union's runner's field names (its readout reads them too). */
export type HostReadings = {
  memAvailableGiB: number;
  /** Share of the last minute some task waited for CPU. */
  cpuSomeAvg60: number;
  /** Share of the last minute every non-idle task stalled on memory (reclaim and swap-in). */
  memoryFullAvg60: number;
  ioFullAvg60: number;
  load1: number;
  /** Set where this machine's settings have a soft memory limit for sessions (memory-limits.json agentSoftGiB). */
  softLimit?: true;
};

export type ProcFiles = { meminfo: string; cpu: string; memory: string; io: string; loadavg: string };

/** Readings from the text of /proc/meminfo, /proc/pressure/{cpu,memory,io} and /proc/loadavg. NaN where a file lacks the field. */
export function parseReadings(f: ProcFiles): HostReadings {
  const avg60 = (text: string, line: string) => Number(new RegExp(`^${line} .*avg60=([0-9.]+)`, "m").exec(text)?.[1] ?? NaN);
  const kb = Number(/^MemAvailable:\s+(\d+)/m.exec(f.meminfo)?.[1] ?? NaN);
  return {
    memAvailableGiB: Math.round((kb / 2 ** 20) * 10) / 10,
    cpuSomeAvg60: avg60(f.cpu, "some"),
    memoryFullAvg60: avg60(f.memory, "full"),
    ioFullAvg60: avg60(f.io, "full"),
    load1: Number(f.loadavg.split(" ")[0]),
  };
}

/** This host's readings now, or null where the kernel has no /proc/pressure (a Mac, an old kernel). */
export function hostReadings(proc = "/proc", softLimit = !!configuredLimits("agent")?.soft): HostReadings | null {
  try {
    const read = (p: string) => readFileSync(path.join(proc, p), "utf-8");
    return {
      ...parseReadings({ meminfo: read("meminfo"), cpu: read("pressure/cpu"), memory: read("pressure/memory"), io: read("pressure/io"), loadavg: read("loadavg") }),
      ...(softLimit ? { softLimit } : {}),
    };
  } catch {
    return null;
  }
}

/** Whether ci.toml asks for admission at all (the defaults admit every host, as the dedicated pool always has). */
export const admitsAll = (t: CiHostRules) => t.min_mem_available_gib <= 0 && t.max_memory_full_avg60 >= 100 && t.max_cpu_some_avg60 >= 100;

/**
 * Why this host cannot take a run now, or null when it can. A reading the kernel did not give (NaN) refuses, as
 * Union's does: a host that cannot say it is healthy is not admitted. With no thresholds set, nothing is read.
 * Where sessions have a soft memory limit, memory stalls refuse only while the host is short of memory: one session
 * held back at that limit stalls the whole host's reading while the run has all the memory it needs.
 */
export function admissionRefusal(r: HostReadings | null, t: CiHostRules, totalBytes = os.totalmem()): string | null {
  if (admitsAll(t)) return null;
  if (!r) return "no /proc/pressure readings on this host";
  if (!(r.memAvailableGiB >= t.min_mem_available_gib)) return `${r.memAvailableGiB} GiB free < ${t.min_mem_available_gib}`;
  if (!(r.cpuSomeAvg60 <= t.max_cpu_some_avg60)) return `cpu pressure ${r.cpuSomeAvg60}% > ${t.max_cpu_some_avg60}%`;
  const stalled = !(r.memoryFullAvg60 <= t.max_memory_full_avg60);
  if (stalled && (!r.softLimit || Number.isNaN(r.memoryFullAvg60) || shortOfMemory(r.memAvailableGiB * 2 ** 30, totalBytes))) return `memory pressure ${r.memoryFullAvg60}% > ${t.max_memory_full_avg60}%`;
  return null;
}

export const thresholdsOf = (t: CiHostRules) => ({ memAvailableGiB: t.min_mem_available_gib, cpuSomeAvg60: t.max_cpu_some_avg60, memoryFullAvg60: t.max_memory_full_avg60 });

/** One line of readings for a log or a verdict note. */
export const describeReadings = (r: HostReadings) =>
  `${r.memAvailableGiB} GiB free, cpu ${r.cpuSomeAvg60}%, mem ${r.memoryFullAvg60}%, io ${r.ioFullAvg60}%, load ${r.load1}`;

// ---------------------------------------------------------------------------------------------------------------
// The host's CI slot (Union's checkSlot.ts, with the slot index the sandbox needs)

/** The directory of the host's CI slots: Union's own-ci holds `/run/ownci/ci-slot` (its STATE is /run/ownci). */
export const ciSlotDir = (config: Pick<CiConfig, "host">) => path.join(config.host.state, "ci-slot");

/** How many runs the host's CI slot directory admits: one when it is shared with Union's own-ci. */
export const ciSlotCount = (config: Pick<CiConfig, "host" | "runs_per_host">) => (config.host.shared_ci_slot ? 1 : config.runs_per_host);

const holderOf = (file: string): number | null => {
  try {
    return Number(readFileSync(file, "utf-8").trim()) || null;
  } catch {
    return null;
  }
};

// Signal 0 reaches a running process; EPERM is one running as another user (a root run, seen from the daemon).
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** A slot for `pid`, free or left by a run that has exited, or null while live runs hold each. */
export function takeSlot(dir: string, slots: number, pid = process.pid): { slot: number; file: string } | null {
  for (let i = 0; i < slots; i++) {
    const file = path.join(dir, `slot-${i}`);
    const holder = holderOf(file);
    if (holder !== null && running(holder)) continue;
    if (holder !== null) rmSync(file, { force: true });
    try {
      const fd = openSync(file, "wx", 0o644);
      writeSync(fd, String(pid));
      closeSync(fd);
      return { slot: i, file };
    } catch {
      // Another run took it first.
    }
  }
  return null;
}

/** How many of the slots live runs hold (what the pool tick reads before it claims). */
export function heldSlots(dir: string, slots: number): number {
  let held = 0;
  for (let i = 0; i < slots; i++) {
    const holder = holderOf(path.join(dir, `slot-${i}`));
    if (holder !== null && running(holder)) held++;
  }
  return held;
}

/**
 * Wait for one of the host's CI slots and hold it, as long as it takes (Union's runner waits the same way: no running
 * beside another CI run). The returned release gives it back only while this process still holds it.
 */
export async function holdCiSlot(o: { dir: string; slots: number; say?: (line: string) => void; pollMs?: number }): Promise<{ slot: number; release: () => void }> {
  mkdirSync(o.dir, { recursive: true, mode: 0o755 });
  const t0 = Date.now();
  for (let waited = false; ; waited = true) {
    const got = takeSlot(o.dir, o.slots);
    if (got) {
      if (waited) o.say?.(`took a CI slot after ${Math.round((Date.now() - t0) / 1000)}s`);
      return { slot: got.slot, release: () => { if (holderOf(got.file) === process.pid) rmSync(got.file, { force: true }); } };
    }
    if (!waited) o.say?.(`this host's ${o.slots} CI slot(s) are held by other CI runs: waiting`);
    await Bun.sleep(o.pollMs ?? 5_000);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// A run's resources (resources.json) and the verdict's host note

/** The run's slice's memory now: anonymous (what it needs) and charged in all (with page cache), in bytes. */
export function sliceMemory(parentSlice: string, runSlice: string, cgroup = "/sys/fs/cgroup"): { anon: number; current: number } | null {
  try {
    const dir = path.join(cgroup, parentSlice, runSlice);
    const anon = Number(/^anon (\d+)/m.exec(readFileSync(path.join(dir, "memory.stat"), "utf-8"))?.[1] ?? 0);
    return { anon, current: Number(readFileSync(path.join(dir, "memory.current"), "utf-8")) };
  } catch {
    return null;
  }
}

export type RunResources = { atStart?: HostReadings | null; atEnd?: HostReadings | null; peakAnonGiB?: number; peakChargedGiB?: number };

/** Samples the run slice's peak memory every 5 seconds from now until stop(), which returns resources.json's body. */
export function sampleResources(parentSlice: string, runSlice: string, o: { readings?: () => HostReadings | null; memory?: () => { anon: number; current: number } | null; everyMs?: number } = {}) {
  const readings = o.readings ?? (() => hostReadings());
  const memory = o.memory ?? (() => sliceMemory(parentSlice, runSlice));
  const peak = { anon: 0, current: 0 };
  const take = () => { const m = memory(); if (m) { peak.anon = Math.max(peak.anon, m.anon); peak.current = Math.max(peak.current, m.current); } };
  const atStart = readings();
  const timer = setInterval(take, o.everyMs ?? 5_000);
  return {
    atStart,
    stop(): RunResources {
      clearInterval(timer);
      take();
      const gib = (b: number) => Math.round((b / 2 ** 30) * 10) / 10;
      return { atStart, atEnd: readings(), peakAnonGiB: gib(peak.anon), peakChargedGiB: gib(peak.current) };
    },
  };
}

/** The host facts a verdict carries on its notes: what the run started on and the most memory it took. */
export function hostNote(r: RunResources): string | null {
  if (!r.atStart) return null;
  return `host at start: ${describeReadings(r.atStart)}${r.peakAnonGiB !== undefined ? `; run peak ${r.peakAnonGiB} GiB anon` : ""}`;
}

/**
 * The verdict with the host note on every counted job that did not pass, where a reader judging whether the host
 * caused it looks. A verdict with no such job is left as it is (its readings are in resources.json beside it).
 */
export function withHostNote<V extends { jobs: Array<{ counts: boolean; conclusion: string; note?: string }> }>(verdict: V, note: string | null): V {
  if (!note) return verdict;
  return { ...verdict, jobs: verdict.jobs.map((j) => (j.counts && (j.conclusion === "failure" || j.conclusion === "infra") ? { ...j, note: (j.note ? `${j.note}; ${note}` : note).slice(0, 2000) } : j)) };
}

// ---------------------------------------------------------------------------------------------------------------
// Requeue once

/** How long a host leaves a sha it gave back after an infra run to the pool's other hosts. */
export const AVOID_MS = 15 * 60_000;

const avoidDir = (home = process.env.HOME || os.homedir()) => path.join(home, ".codecast", "ci-pool", "avoid");
const avoidFile = (sha: string, lane: string, home?: string) => path.join(avoidDir(home), `${sha}-${lane}`);

/**
 * Whether a lease run that ended infra goes back on the queue instead of being recorded: once, on its first attempt
 * (attempts counts every claim of the sha, a dead host's takeover included), when ci.toml keeps requeue_infra on.
 */
export const requeueInfra = (o: { conclusion: string | null | undefined; attempt: number | undefined; enabled: boolean; partial: boolean }) =>
  o.enabled && !o.partial && o.conclusion === "infra" && (o.attempt ?? 1) <= 1;

export function markAvoid(sha: string, lane: string, home?: string, now = Date.now()): void {
  mkdirSync(avoidDir(home), { recursive: true });
  writeFileSync(avoidFile(sha, lane, home), String(now));
}

/** Whether this host gave the sha back within AVOID_MS (old marks are swept as they are read). */
export function avoiding(sha: string, lane: string, home?: string, now = Date.now()): boolean {
  const f = avoidFile(sha, lane, home);
  const at = holderOf(f);
  if (at === null) return false;
  if (now - at < AVOID_MS) return true;
  rmSync(f, { force: true });
  return false;
}

/** Sweep marks past AVOID_MS (a sha this host never sees again would leave its mark forever). */
export function sweepAvoid(home?: string, now = Date.now()): void {
  let names: string[] = [];
  try { names = readdirSync(avoidDir(home)); } catch { return; }
  for (const n of names) {
    const f = path.join(avoidDir(home), n);
    try { if (now - statSync(f).mtimeMs > AVOID_MS) rmSync(f, { force: true }); } catch {}
  }
}

/** What a run writes into its results folder. */
const RESULTS = ["jobs", "runner.log", "verdict.json", "not-triggered.txt", "admission.json", "resources.json", "unstarted.txt"];

/**
 * Take the last run's results out of `out`, for a new run there. While they are held they move into
 * `<out>.earlier-<time>` beside it. One that cannot be moved throws: job logs append, so a run over it would mix the two.
 */
export function clearResults(out: string): void {
  const there = RESULTS.map((n) => path.join(out, n)).filter((f) => existsSync(f));
  if (!there.length) return;
  const aside = mayDelete(out) ? null : mkdtempSync(`${out}.earlier-${Math.floor(Date.now() / 1000)}-`);
  for (const f of there) aside ? renameSync(f, path.join(aside, path.basename(f))) : rmSync(f, { recursive: true, force: true });
}

/** Keep a run directory out of the readout and the next run's way: `<out>.infra-<time>`, as Union's dispatcher does. */
export function setAside(out: string, now = Date.now()): string {
  const to = `${out}.infra-${Math.floor(now / 1000)}`;
  renameSync(out, to);
  return to;
}
