/**
 * `cast hosts grow`: the managing computer's half of a pool that grows by itself (convex lib/poolGrowth.ts decides, under
 * the cap its person set). Adds one machine like the template, from a clean image so no other machine's sessions or
 * files are on it, readies it for the repository that had no room, and files it in the pool last: a machine in the pool
 * is one that can take work. A try that failed part way is finished by the next one rather than paid for twice.
 */
import * as fs from "node:fs";
import { normalizeGitOrigin, type RoutingPool } from "@codecast/shared/contracts";
import { patchHost, readHosts, type CloudHost } from "../browser/cloudHost.js";
import { castChild, launchAutoscaledHost } from "./autoscale.js";
import { repoOrigin } from "./hostGit.js";
import { readProjectRegistrations } from "./mirror/projectRefresh.js";
import { learnHostDeviceId, prepareCloudHost } from "./prepare.js";
import { toRemoteHost } from "../browser/cloudHost.js";

export interface GrowDeps {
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

const realDeps = (file: GrowDeps["file"]): GrowDeps => ({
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
  file,
});

const same = (a: RoutingPool | undefined, b: RoutingPool) => a?.team === b.team && a?.name === b.name;

export async function growPoolHere(o: { like: CloudHost; size: string; pool: RoutingPool; repository: string; finishOnly?: boolean }, log: (m: string) => void, file: GrowDeps["file"], deps = realDeps(file)): Promise<CloudHost> {
  // Asked before anything is paid for.
  const repoRoot = deps.checkoutOf(o.repository);
  if (!repoRoot) throw new Error(`this computer has no checkout of ${o.repository} to ready a machine from`);
  let host = deps.hosts().find((h) => h.autoscaled && same(h.growing, o.pool));
  if (host?.setupUnfinished) {
    const r = await deps.provision(host.id, log);
    if (r.code !== 0) throw new Error(`${host.id} could not be set up: ${r.last ?? `exit ${r.code}`}`);
  }
  if (!host) {
    if (o.finishOnly) throw new Error("the pool is at its limit, and no machine of it is left half ready here");
    host = await deps.launch(o.like, o.size, log, { clean: true, onRegistered: (id) => deps.patch(id, { growing: o.pool }) });
  }
  const deviceId = await deps.ready(host, repoRoot, log);
  await deps.file(deviceId, o.pool);
  deps.patch(host.id, { growing: undefined });
  return host;
}
