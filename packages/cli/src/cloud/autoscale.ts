/**
 * Autoscale's launch: `cast hosts create linux --like <template>` as a child,
 * its lines streamed to the placement log, under one laptop-wide lock so two
 * placements never launch at once. The second placement waits for the lock,
 * then chooses again, and by then the new host is awake with room.
 */

import * as path from "node:path";
import { spawn } from "../proc.js";
import { CLOUD_START_RUN_MS, type RoutingPool } from "@codecast/shared/contracts";
import { readHosts, toRemoteHost, type CloudHost } from "../browser/cloudHost.js";
import { learnHostDeviceId } from "./prepare.js";
import { resolveCastInvocation } from "../castInvocation.js";
import { defaultConfigDir } from "../config/configDir.js";
import { agentSpawnPath } from "../agentSpawnPath.js";
import { withMirrorLock } from "./mirror/lock.js";

/** Run `fn` holding the laptop's autoscale lock (waits up to a whole placement). */
export function withAutoscaleLock<T>(fn: () => Promise<T>): Promise<T> {
  return withMirrorLock(path.join(defaultConfigDir(), "autoscale-lock"), fn, undefined, CLOUD_START_RUN_MS);
}

export const registeredHostId = (line: string): string | undefined => /^Registered ([\w-]+)\./.exec(line)?.[1];

/** One `cast` child with its lines streamed to `log`: its exit code, last line, and the host it registered. */
export async function castChild(args: string[], log: (m: string) => void): Promise<{ code: number | null; last?: string; registered?: string }> {
  const { cmd, prefixArgs } = resolveCastInvocation();
  let registered: string | undefined;
  let last: string | undefined;
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn(cmd, [...prefixArgs, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: agentSpawnPath() } });
    const onLine = (chunk: Buffer) => {
      for (const raw of chunk.toString().split("\n")) {
        const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim();
        if (!line) continue;
        registered ??= registeredHostId(line);
        last = line;
        log(line);
      }
    };
    child.stdout.on("data", onLine);
    child.stderr.on("data", onLine);
    child.on("error", () => resolve(null));
    child.on("close", resolve);
  });
  return { code, last, registered };
}

/** The AWS login a pool grows with: it may launch these machines and run the ones it launched, and touches no other. */
export const GROW_PROFILE = "codecast-grow";
/** A change run is refused under 25 GB free and a machine is noted short under 50 (convex lib/machineCondition.ts); the usual 80 GB is there within a day. */
const GROW_DISK_GB = 300;

/** The `cast` arguments of a launch. `pool` is a pool that grows (cloud/grow.ts): the machine starts from plain Ubuntu, never from a copy of another's disk, and is registered as that pool's from the moment it is paid for. */
export const launchArgs = (like: CloudHost, size: string, pool?: RoutingPool): string[] =>
  ["hosts", "create", "linux", "--like", like.id, "--type", size, "--autoscaled", ...(pool ? ["--clean", "--profile", GROW_PROFILE, "--disk", String(GROW_DISK_GB), "--pool-team", pool.team, "--pool-name", pool.name] : [])];

/** Launch and provision a host like `like`; resolves to its registry entry. */
export async function launchAutoscaledHost(like: CloudHost, size: string, log: (m: string) => void, pool?: RoutingPool): Promise<CloudHost> {
  const { code, last, registered } = await castChild(launchArgs(like, size, pool), log);
  const host = registered ? readHosts().find((h) => h.id === registered) : undefined;
  if (code !== 0 || !host) throw new Error(`autoscale could not ready a new host${registered ? ` (${registered})` : ""}: ${last ?? `exit ${code}`}`);
  // Provisioning leaves the daemon's device id unlearned; the next choice
  // only spreads onto hosts that have one.
  const deviceId = await learnHostDeviceId(host, toRemoteHost(host));
  if (!deviceId) throw new Error(`autoscale launched ${host.id} but its codecast daemon is not answering`);
  return { ...host, deviceId };
}
