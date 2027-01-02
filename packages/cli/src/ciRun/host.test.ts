// The host rules ported from Union's runner: admission from the kernel's readings, the host's CI slot (one file per
// slot naming its holder's pid, the same files Union's own-ci holds), the verdict's host note, and requeue once.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DEFAULT_HOST_RULES, parseCiConfig, type CiHostRules } from "@codecast/shared/contracts/ciConfig";
import {
  admissionRefusal, AVOID_MS, avoiding, ciSlotCount, ciSlotDir, heldSlots, holdCiSlot, hostNote, hostReadings, markAvoid, parseReadings, requeueInfra,
  sampleResources, setAside, sweepAvoid, takeSlot, withHostNote, type HostReadings,
} from "./host.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "castci-host-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Union's thresholds (own-ci-dispatch.ts ADMIT).
const UNION: CiHostRules = { ...DEFAULT_HOST_RULES, min_mem_available_gib: 26, max_memory_full_avg60: 5, max_cpu_some_avg60: 20 };

/** /proc text as a Linux 6.x kernel writes it. */
const proc = (o: { availKb: number; cpuSome: number; memFull: number; ioFull?: number; load?: number }) => ({
  meminfo: `MemTotal:       131072000 kB\nMemFree:         1000000 kB\nMemAvailable:   ${o.availKb} kB\nBuffers:          1000 kB\n`,
  cpu: `some avg10=1.00 avg60=${o.cpuSome.toFixed(2)} avg300=0.50 total=123\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`,
  memory: `some avg10=0.00 avg60=9.99 avg300=0.00 total=0\nfull avg10=0.00 avg60=${o.memFull.toFixed(2)} avg300=0.00 total=0\n`,
  io: `some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=${(o.ioFull ?? 0).toFixed(2)} avg300=0.00 total=0\n`,
  loadavg: `${o.load ?? 3.5} 2.00 1.00 2/900 12345\n`,
});
const GiB = 2 ** 20; // kB per GiB

describe("admission", () => {
  test("reads MemAvailable, cpu some avg60 and memory full avg60 (not memory some) from /proc text", () => {
    expect(parseReadings(proc({ availKb: 40 * GiB, cpuSome: 12.5, memFull: 1.25, ioFull: 3, load: 7.25 }))).toEqual({
      memAvailableGiB: 40, cpuSomeAvg60: 12.5, memoryFullAvg60: 1.25, ioFullAvg60: 3, load1: 7.25,
    });
  });

  const at = (o: Parameters<typeof proc>[0]) => admissionRefusal(parseReadings(proc(o)), UNION);

  test("admits a host with the memory and headroom a run needs, at the thresholds themselves too", () => {
    expect(at({ availKb: 60 * GiB, cpuSome: 3, memFull: 0 })).toBeNull();
    expect(at({ availKb: 26 * GiB, cpuSome: 20, memFull: 5 })).toBeNull();
  });

  test("refuses each reading past its threshold, naming it", () => {
    expect(at({ availKb: 25.9 * GiB, cpuSome: 0, memFull: 0 })).toBe("25.9 GiB free < 26");
    expect(at({ availKb: 60 * GiB, cpuSome: 20.01, memFull: 0 })).toBe("cpu pressure 20.01% > 20%");
    expect(at({ availKb: 60 * GiB, cpuSome: 0, memFull: 5.5 })).toBe("memory pressure 5.5% > 5%");
  });

  test("where sessions have a soft limit, memory stalls refuse only a host that is short of memory", () => {
    const limited = (availGiB: number, memFull: number) => admissionRefusal({ ...parseReadings(proc({ availKb: availGiB * GiB, cpuSome: 0, memFull })), softLimit: true }, { ...UNION, min_mem_available_gib: 4 }, 125 * 2 ** 30);
    expect(limited(60, 5.5)).toBeNull();
    expect(limited(13, 40)).toBeNull();
    expect(limited(12, 5.5)).toBe("memory pressure 5.5% > 5%");
    expect(limited(12, 5)).toBeNull();
    expect(limited(60, NaN)).toMatch(/^memory pressure/);
  });

  test.skipIf(process.platform !== "linux")("the readings say whether this machine's settings have a soft limit for sessions", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "readings-")), before = process.env.CODECAST_DIR;
    const files = proc({ availKb: 60 * GiB, cpuSome: 0, memFull: 5.5 });
    mkdirSync(path.join(root, "pressure"));
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name === "meminfo" || name === "loadavg" ? name : `pressure/${name}`), text);
    process.env.CODECAST_DIR = root;
    try {
      expect(hostReadings(root)).toEqual(parseReadings(files));
      expect(admissionRefusal(hostReadings(root), UNION)).toBe("memory pressure 5.5% > 5%");
      writeFileSync(path.join(root, "memory-limits.json"), '{"agentThreads": 900}');
      expect(hostReadings(root)).toEqual(parseReadings(files));
      writeFileSync(path.join(root, "memory-limits.json"), '{"agentSoftGiB": 2}');
      expect(hostReadings(root)).toEqual({ ...parseReadings(files), softLimit: true });
    } finally {
      if (before === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = before;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a reading the kernel did not give refuses; no readings at all refuses", () => {
    const r: HostReadings = { memAvailableGiB: 60, cpuSomeAvg60: NaN, memoryFullAvg60: 0, ioFullAvg60: 0, load1: 1 };
    expect(admissionRefusal(r, UNION)).toMatch(/^cpu pressure/);
    expect(admissionRefusal({ ...r, cpuSomeAvg60: 0, memoryFullAvg60: NaN }, UNION)).toMatch(/^memory pressure/);
    expect(admissionRefusal(null, UNION)).toBe("no /proc/pressure readings on this host");
  });

  test("the defaults admit any host without reading it (codecast's dedicated pool, a Mac)", () => {
    expect(admissionRefusal(null, DEFAULT_HOST_RULES)).toBeNull();
    expect(admissionRefusal(parseReadings(proc({ availKb: 1 * GiB, cpuSome: 90, memFull: 50 })), DEFAULT_HOST_RULES)).toBeNull();
  });
});

describe("ci.toml [host]", () => {
  test("takes the rules beside the layout, and defaults keep the dedicated pool as it was", () => {
    const d = parseCiConfig({});
    if (!("config" in d)) throw new Error(d.problems.join());
    expect(d.config.host).toMatchObject({ state: "/run/ownci", shared_ci_slot: false, min_mem_available_gib: 0, setup_timeout_minutes: 10, requeue_infra: true });
    const p = parseCiConfig({ host: { shared_ci_slot: true, min_mem_available_gib: 26, max_memory_full_avg60: 5, max_cpu_some_avg60: 20, requeue_infra: false } });
    if (!("config" in p)) throw new Error(p.problems.join());
    expect(p.config.host).toMatchObject({ ...UNION, shared_ci_slot: true, requeue_infra: false, mirror: "/srv/ownci/mirror.git" });
    expect(ciSlotDir(p.config)).toBe("/run/ownci/ci-slot");
    expect(ciSlotCount(p.config)).toBe(1);
  });

  test("names what is wrong", () => {
    const p = parseCiConfig({ runs_per_host: 2, host: { shared_ci_slot: true, min_mem_available_gib: "26", max_cpu_some_avg60: 120, setup_timeout_minutes: 0, slots: 3 } });
    expect("problems" in p ? p.problems : []).toEqual(expect.arrayContaining([
      "host.min_mem_available_gib must be a number",
      "host.slots is not a host key",
      "host.max_cpu_some_avg60 must be a percentage (0 to 100)",
      "host.setup_timeout_minutes must be more than 0",
      "host.shared_ci_slot holds one CI run per host: runs_per_host must be 1",
    ]));
  });
});

/** A live process that is not this one, until killed. */
function otherProcess() {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  return { pid: child.pid!, kill: () => child.kill("SIGKILL") };
}

describe("the host's CI slot", () => {
  test("one slot excludes a second holder while the first lives, and frees when it exits", async () => {
    const dir = path.join(tmp, "ci-slot-a");
    mkdirSync(dir);
    const other = otherProcess();
    try {
      // Another runner (Union's own-ci, as root, would look the same) holds slot-0.
      expect(takeSlot(dir, 1, other.pid)).toEqual({ slot: 0, file: path.join(dir, "slot-0") });
      expect(readFileSync(path.join(dir, "slot-0"), "utf-8")).toBe(String(other.pid));
      expect(takeSlot(dir, 1)).toBeNull();
      expect(heldSlots(dir, 1)).toBe(1);

      let got: { slot: number; release: () => void } | null = null;
      const waiting = holdCiSlot({ dir, slots: 1, pollMs: 20 }).then((s) => { got = s; });
      await Bun.sleep(100);
      expect(got).toBeNull();
      other.kill();
      await waiting;
      expect(got!.slot).toBe(0);
      expect(readFileSync(path.join(dir, "slot-0"), "utf-8")).toBe(String(process.pid));
      got!.release();
      expect(existsSync(path.join(dir, "slot-0"))).toBe(false);
    } finally {
      other.kill();
    }
  });

  test("a slot left by a dead holder is taken; a release by a process that no longer holds it removes nothing", async () => {
    const dir = path.join(tmp, "ci-slot-b");
    mkdirSync(dir);
    const file = path.join(dir, "slot-0");
    writeFileSync(file, String(2 ** 22 + 4321));
    expect(heldSlots(dir, 1)).toBe(0);
    const held = await holdCiSlot({ dir, slots: 1, pollMs: 20 });
    expect(readFileSync(file, "utf-8")).toBe(String(process.pid));
    // Its file now names another holder (this run was presumed dead and its slot retaken): release leaves it.
    writeFileSync(file, "1");
    held.release();
    expect(readFileSync(file, "utf-8")).toBe("1");
  });

  test("a holder of another user (EPERM) counts as live: pid 1 is never taken over", () => {
    if (process.getuid?.() === 0) return;
    const dir = path.join(tmp, "ci-slot-c");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "slot-0"), "1");
    expect(heldSlots(dir, 1)).toBe(1);
    expect(takeSlot(dir, 1)).toBeNull();
    expect(readFileSync(path.join(dir, "slot-0"), "utf-8")).toBe("1");
  });

  test("with more run slots, a second run takes the next one", () => {
    const dir = path.join(tmp, "ci-slot-d");
    mkdirSync(dir);
    const other = otherProcess();
    try {
      expect(takeSlot(dir, 2, other.pid)?.slot).toBe(0);
      expect(takeSlot(dir, 2)?.slot).toBe(1);
      expect(takeSlot(dir, 2)).toBeNull();
    } finally {
      other.kill();
    }
  });
});

describe("resources and the verdict's host note", () => {
  test("samples the run slice's peak and puts the readings on the notes of the jobs that did not pass", async () => {
    const r: HostReadings = { memAvailableGiB: 40, cpuSomeAvg60: 3, memoryFullAvg60: 0, ioFullAvg60: 0.5, load1: 9 };
    const mem = [4, 18.3, 7].map((g) => ({ anon: g * 2 ** 30, current: (g + 1) * 2 ** 30 }));
    let n = 0;
    const s = sampleResources("ownci.slice", "x.slice", { readings: () => r, memory: () => mem[n]!, everyMs: 5 });
    for (; n < 2; n++) await Bun.sleep(30);
    const res = s.stop();
    expect(res).toEqual({ atStart: r, atEnd: r, peakAnonGiB: 18.3, peakChargedGiB: 19.3 });
    const note = hostNote(res)!;
    expect(note).toBe("host at start: 40 GiB free, cpu 3%, mem 0%, io 0.5%, load 9; run peak 18.3 GiB anon");
    const v = withHostNote({ jobs: [
      { name: "a", counts: true, conclusion: "success" },
      { name: "b", counts: true, conclusion: "failure", note: "exit 1" },
      { name: "c", counts: true, conclusion: "infra" },
      { name: "d", counts: false, conclusion: "failure" },
    ] }, note);
    expect(v.jobs.map((j) => j.note)).toEqual([undefined, `exit 1; ${note}`, note, undefined]);
    expect(hostNote({})).toBeNull();
  });
});

describe("requeue once", () => {
  test("an infra first attempt goes back; a retry, a green or red run, a partial run, or requeue off is recorded", () => {
    const base = { conclusion: "infra", attempt: 1, enabled: true, partial: false };
    expect(requeueInfra(base)).toBe(true);
    expect(requeueInfra({ ...base, attempt: undefined })).toBe(true);
    expect(requeueInfra({ ...base, attempt: 2 })).toBe(false);
    expect(requeueInfra({ ...base, conclusion: "failure" })).toBe(false);
    expect(requeueInfra({ ...base, conclusion: "success" })).toBe(false);
    expect(requeueInfra({ ...base, partial: true })).toBe(false);
    expect(requeueInfra({ ...base, enabled: false })).toBe(false);
  });

  test("the host that gave a sha back leaves it alone for AVOID_MS, then may take it itself", () => {
    const home = path.join(tmp, "home-avoid");
    const sha = "a".repeat(40);
    const t = 1_000_000_000_000;
    expect(avoiding(sha, "linux", home, t)).toBe(false);
    markAvoid(sha, "linux", home, t);
    expect(avoiding(sha, "linux", home, t + AVOID_MS - 1)).toBe(true);
    expect(avoiding(sha, "darwin", home, t)).toBe(false);
    expect(avoiding(sha, "linux", home, t + AVOID_MS)).toBe(false);
    // Read past its window, the mark is gone.
    expect(avoiding(sha, "linux", home, t)).toBe(false);
  });

  test("old marks are swept, and the run's directory is set aside out of the next run's way", () => {
    const home = path.join(tmp, "home-sweep");
    markAvoid("b".repeat(40), "linux", home);
    const f = path.join(home, ".codecast", "ci-pool", "avoid", `${"b".repeat(40)}-linux`);
    const old = (Date.now() - AVOID_MS - 60_000) / 1000;
    utimesSync(f, old, old);
    sweepAvoid(home);
    expect(existsSync(f)).toBe(false);

    const out = path.join(tmp, "runs", "sha-linux");
    mkdirSync(path.join(out, "jobs"), { recursive: true });
    const aside = setAside(out, 1_700_000_000_000);
    expect(aside).toBe(`${out}.infra-1700000000`);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(path.join(aside, "jobs"))).toBe(true);
  });
});
