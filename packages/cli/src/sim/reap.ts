/**
 * Shut down pool simulators nobody is using. The daemon runs this on its reap
 * cadence on every Mac, laptop and cloud host alike (`cast sim reap` runs one
 * pass by hand).
 *
 * A pool simulator is an orphan when it is Booted and nothing owns it: its lock
 * is free or STALE, no app inside it was launched within the grace period or is
 * using CPU, and a person is not looking at it (Simulator.app frontmost on that
 * device). Each pass stamps a first-seen marker; the device is shut down only
 * when a marker from an earlier pass has aged past the grace period, so a
 * simulator booted moments before an acquire is never reaped. A stale lock goes
 * with the shutdown so the next acquire sees a free pool.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import { withFileLockSync } from "../lockFile.js";
import { lockDir, pidAlive, readPool, withUnownedPoolDevice, type PoolEntry } from "./pool.js";
import { simOperationLockPath } from "./inputTransport.js";
import { readInputStop } from "./input.js";
import { hasSimctl, listDevices, shutdown } from "./simctl.js";

export const REAP_GRACE_SECS = 600;
/** An app at rest idles near 1% (heartbeats); 5% means someone is driving it. */
const BUSY_CPU = 5;

export function etimeSecs(etime: string): number {
  let rest = etime.trim();
  let days = 0;
  const dash = rest.indexOf("-");
  if (dash >= 0) { days = parseInt(rest.slice(0, dash), 10) || 0; rest = rest.slice(dash + 1); }
  const parts = rest.split(":").map((n) => parseInt(n, 10) || 0);
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0] ?? 0, parts[1] ?? 0];
  return days * 86400 + h * 3600 + m * 60 + s;
}

/** Whether `ps -axo pid=,pcpu=,etime=,args=` shows an app of this device launched recently or burning CPU. */
export function deviceBusy(psOutput: string, udid: string, graceSecs: number): boolean {
  const needle = `CoreSimulator/Devices/${udid}/data/Containers/Bundle/`;
  for (const line of psOutput.split("\n")) {
    if (!line.includes(needle)) continue;
    const [, pcpu, etime] = line.trim().split(/\s+/);
    if (parseFloat(pcpu) >= BUSY_CPU) return true;
    if (etimeSecs(etime) < graceSecs) return true;
  }
  return false;
}

/** skip clears any strike; wait keeps a strike that has not aged past the grace period yet. */
export type ReapAction = "skip" | "strike" | "wait" | "reap" | "clear-stale";

/** What one pass does with one pool device: the pure decision, for tests. */
export function reapDecision(e: { state: PoolEntry["state"]; booted: boolean; watched: boolean; busy: boolean; seenAt?: number }, now: number, graceSecs = REAP_GRACE_SECS): ReapAction {
  if (!e.booted) return e.state === "stale" ? "clear-stale" : "skip";
  if (e.state === "held" || e.watched || e.busy) return "skip";
  if (e.seenAt === undefined) return "strike";
  return now - e.seenAt >= graceSecs ? "reap" : "wait";
}

export interface ReapReport {
  reaped: string[];
  struck: string[];
  cleared: string[];
}

/** Device/process observations are injectable; custody and markers stay real files. */
export interface ReapDeps {
  available(): boolean;
  devices(): Array<{ udid: string; state: string }>;
  processes(): string;
  watched(): string | undefined;
  shutdown(udid: string): boolean;
  now(): number;
  pidAlive(pid: number): boolean;
}

function watchedDevice(): string | undefined {
  // lsappinfo, not System Events: asking System Events needs an Automation
  // grant, and on a Mac nobody sits at (a cloud host) its prompt waits forever.
  const asn = spawnSync("lsappinfo", ["front"], { encoding: "utf-8", timeout: 10_000 }).stdout?.trim();
  const front = asn ? /"LSDisplayName"="(.*)"/.exec(spawnSync("lsappinfo", ["info", "-only", "name", asn], { encoding: "utf-8", timeout: 10_000 }).stdout ?? "")?.[1] : undefined;
  return front === "Simulator" ? spawnSync("defaults", ["read", "com.apple.iphonesimulator", "CurrentDeviceUDID"], { encoding: "utf-8" }).stdout?.trim() : undefined;
}

const realDeps: ReapDeps = {
  available: hasSimctl,
  devices: listDevices,
  processes: () => spawnSync("ps", ["-axo", "pid=,pcpu=,etime=,args="], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "",
  watched: watchedDevice,
  shutdown,
  now: () => Math.floor(Date.now() / 1000),
  pidAlive,
};

export function reapIdleSimulators(opts: { graceSecs?: number; log?: (m: string) => void; env?: NodeJS.ProcessEnv } = {}, deps: ReapDeps = realDeps): ReapReport {
  const report: ReapReport = { reaped: [], struck: [], cleared: [] };
  const pool = readPool(opts.env);
  if (!pool.length || !deps.available()) return report;
  const grace = opts.graceSecs ?? REAP_GRACE_SECS;
  const dir = lockDir(opts.env);
  for (const device of pool) {
    try {
      // Same file as the CLI's async lock. Never wait or steal a live operation
      // on the daemon thread. The order is operation -> custody on both paths.
      const operation = simOperationLockPath(device.udid, opts.env);
      withFileLockSync(operation, () => {
        // A dead custody owner does not resolve its last input. Malformed or
        // unreadable stops throw and take the same skip path, preserving proof.
        if (readInputStop(path.join(path.dirname(operation), "stop.json"))) return;
        const marker = path.join(dir, `${device.udid}.orphan-seen`);
        let action: ReapAction | undefined;
        let reaped = false;
        const cleared = withUnownedPoolDevice(device.udid, dir, (lock) => {
          // The original pool snapshot can also outlive a pool edit.
          if (!readPool(opts.env).some((d) => d.udid === device.udid)) return false;
          let seenAt: number | undefined;
          try {
            const value = Number(fs.readFileSync(marker, "utf-8").trim());
            if (Number.isSafeInteger(value) && value >= 0) seenAt = value;
          } catch {}
          const now = deps.now();
          const isBooted = deps.devices().some((d) => d.udid === device.udid && d.state === "Booted");
          action = reapDecision({
            state: lock.state, booted: isBooted, watched: deps.watched() === device.udid,
            busy: isBooted && deviceBusy(deps.processes(), device.udid, grace), seenAt,
          }, now, grace);
          if (action === "skip" || action === "clear-stale") fs.rmSync(marker, { force: true });
          if (action === "clear-stale") return true;
          if (action === "strike") {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(marker, String(now));
            report.struck.push(device.udid);
            opts.log?.(`orphan candidate ${device.name} (${device.udid}): booted, lock ${lock.state}, no app activity`);
          } else if (action === "reap") {
            reaped = deps.shutdown(device.udid);
            if (reaped) fs.rmSync(marker, { force: true });
            // Failed shutdown retains both the stale lease and its marker.
            return reaped;
          }
          return false;
        }, { pidAlive: deps.pidAlive });
        if (cleared === undefined) fs.rmSync(marker, { force: true });
        if (action === "clear-stale" && cleared) {
          report.cleared.push(device.udid);
          opts.log?.(`cleared stale lock on ${device.name} (${device.udid}), not booted`);
        }
        if (reaped) {
          report.reaped.push(device.udid);
          opts.log?.(`reaped ${device.name} (${device.udid}), custody revalidated under lock`);
        }
      }, { waitMs: 0, staleMs: Infinity });
    } catch (error) {
      opts.log?.(`skipped ${device.name} (${device.udid}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return report;
}
