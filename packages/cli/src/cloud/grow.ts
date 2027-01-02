/**
 * `cast hosts grow`: the managing computer's half of a pool that grows by itself (convex lib/poolGrowth.ts decides, under
 * the cap its person set). Adds one machine like the template, from a clean image so no other machine's sessions or
 * files are on it, readies it for the repository that had no room, and files it in the pool last: a machine in the pool
 * is one that can take work. A try that failed part way is finished by the next one rather than paid for twice.
 */
import * as fs from "node:fs";
import { normalizeGitOrigin, type RoutingPool } from "@codecast/shared/contracts";
import { inspectHost, patchHost, readHosts, toRemoteHost, type CloudHost } from "../browser/cloudHost.js";
import { castChild, launchAutoscaledHost } from "./autoscale.js";
import { repoOrigin } from "./hostGit.js";
import { readProjectRegistrations } from "./mirror/projectRefresh.js";
import { learnHostDeviceId, prepareCloudHost } from "./prepare.js";

/** A device as the server lists it, as far as growth reads it. */
export type PoolRow = { device_id: string; routing_pool?: RoutingPool | null; cloud_autoscale?: { enabled: boolean; max_extra: number; size: string } | null; cloud_host?: { instance_id?: string; autoscaled?: boolean; state?: string } | null };

/**
 * Why no machine may be paid for now, or the size to add. Read under the autoscale lock right before the launch: the
 * policy can have been switched off, and another placement can have taken the last place, since the server asked. A
 * machine in no pool yet counts here, and one only this computer's registry knows counts too.
 */
export function growthRoom(like: CloudHost, pool: RoutingPool, rows: PoolRow[], hosts: CloudHost[], gone: (h: CloudHost) => boolean): { size: string } | { refusal: string } {
  const template = rows.find((r) => r.device_id === like.deviceId);
  const policy = template?.cloud_autoscale;
  if (!policy?.enabled || !same(template?.routing_pool ?? undefined, pool)) return { refusal: `${pool.name} may not add machines any more` };
  const mine = (p?: RoutingPool | null) => !p || same(p, pool);
  const listed = rows.filter((r) => r.cloud_host?.autoscaled && r.cloud_host.state !== "missing" && mine(r.routing_pool));
  const known = new Set(listed.flatMap((r) => [r.device_id, r.cloud_host!.instance_id]));
  const poolOf = (h: CloudHost) => rows.find((r) => r.device_id === h.deviceId || r.cloud_host?.instance_id === h.id)?.routing_pool ?? h.growing;
  const unlisted = hosts.filter((h) => h.autoscaled && !known.has(h.id) && !(h.deviceId && known.has(h.deviceId)) && mine(poolOf(h)) && !gone(h));
  const added = listed.length + unlisted.length;
  return added >= policy.max_extra ? { refusal: `${pool.name} already added ${added} of ${policy.max_extra} machines` } : { size: policy.size };
}

export interface GrowDeps {
  rows: () => Promise<PoolRow[]>;
  gone: (h: CloudHost) => boolean;
  hosts: () => CloudHost[];
  patch: (id: string, patch: Partial<CloudHost>) => void;
  launch: typeof launchAutoscaledHost;
  provision: (id: string, log: (m: string) => void) => Promise<{ code: number | null; last?: string }>;
  checkoutOf: (repository: string) => string | undefined;
  ready: (host: CloudHost, repoRoot: string, log: (m: string) => void) => Promise<string>;
  file: (deviceId: string, pool: RoutingPool) => Promise<void>;
}

/** This computer's checkout of a repository, among those it already mirrors to its machines. */
export function checkoutHere(repository: string, rows = readProjectRegistrations(), originOf: (root: string) => string | undefined = repoOrigin): string | undefined {
  const roots = [...new Set(rows.filter((r) => !r.retired && fs.existsSync(r.sourceRoot)).map((r) => r.sourceRoot))].sort((a, b) => a.length - b.length);
  return roots.find((root) => normalizeGitOrigin(originOf(root) ?? "") === repository);
}

/** The server's side of growth: the machines it lists, and filing one in its pool. */
export type GrowServer = Pick<GrowDeps, "rows" | "file">;

const realDeps = (server: GrowServer): GrowDeps => ({
  ...server,
  gone: (h) => inspectHost(h).state === "missing",
  hosts: readHosts,
  patch: patchHost,
  launch: launchAutoscaledHost,
  provision: (id, log) => castChild(["hosts", "provision", id], log),
  checkoutOf: checkoutHere,
  ready: async (host, repoRoot, log) => {
    const prepared = await prepareCloudHost({ hostArg: host.id, seedCwd: repoRoot, repoRoot, onProgress: log });
    if (!prepared.git?.access.write && !prepared.git?.app?.write) throw new Error(`${host.id} cannot push to the repository yet`);
    return (await learnHostDeviceId(prepared.cloud, toRemoteHost(prepared.cloud))) ?? prepared.deviceId;
  },
});

function same(a: RoutingPool | undefined, b: RoutingPool): boolean { return a?.team === b.team && a?.name === b.name; }

export async function growPoolHere(o: { like: CloudHost; pool: RoutingPool; repository: string; finishOnly?: boolean }, log: (m: string) => void, server: GrowServer, deps = realDeps(server)): Promise<CloudHost> {
  // Asked before anything is paid for.
  const repoRoot = deps.checkoutOf(o.repository);
  if (!repoRoot) throw new Error(`this computer has no checkout of ${o.repository} to ready a machine from`);
  let host = deps.hosts().find((h) => h.autoscaled && same(h.growing, o.pool) && !deps.gone(h));
  if (host?.setupUnfinished) {
    const r = await deps.provision(host.id, log);
    if (r.code !== 0) throw new Error(`${host.id} could not be set up: ${r.last ?? `exit ${r.code}`}`);
  }
  if (!host) {
    if (o.finishOnly) throw new Error("the pool is at its limit, and no machine of it is left half ready here");
    const room = growthRoom(o.like, o.pool, await deps.rows(), deps.hosts(), deps.gone);
    if ("refusal" in room) throw new Error(room.refusal);
    host = await deps.launch(o.like, room.size, log, o.pool);
  }
  const deviceId = await deps.ready(host, repoRoot, log);
  await deps.file(deviceId, o.pool);
  deps.patch(host.id, { growing: undefined });
  return host;
}
