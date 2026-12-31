import { readLocalConfig } from "../../config/readLocalConfig.js";
import { isCloudMirrorEnabled } from "../../config/types.js";
import { hostReservations, reachableRemoteHosts } from "../../browser/cloudHost.js";
import { listScalewayHosts, type RemoteHost } from "../../remote/session-move.js";
import { defaultDeps, MIRROR_STAMP_TIMEOUT_MS, pushMirrorToHostAsync, readRemoteMirrorStamp, runMirrorTick } from "./push.js";
import { readProjectRegistrations, unregisterProjectContext, type ProjectRegistration } from "./projectRefresh.js";
import { diskScope } from "../../servers/scope.js";
import { DEFAULT_SERVER, resolveServerForFolder } from "../../servers/rules.js";
import { readServerStore } from "../../servers/store.js";
import { startMirrorScheduler } from "./scheduler.js";
import { watchMirrorParent } from "./process.js";

/**
 * The projects whose context may go to a cloud host. A cloud host belongs to
 * the default server's account, so a project under a folder another server's
 * rule owns is not mirrored to it: the refusal names the server, and the
 * project keeps its registration for the day the rule changes.
 */
export function homeProjectsOnly(rows: ProjectRegistration[], log: (message: string) => void, warned: Set<string> = new Set()): ProjectRegistration[] {
  const scope = diskScope();
  if (scope.open) return rows;
  const rules = readServerStore().rules;
  return rows.filter((row) => {
    if (scope.folder(row.sourceRoot)) return true;
    if (!warned.has(row.sourceRoot)) {
      warned.add(row.sourceRoot);
      const owner = resolveServerForFolder(rules, row.sourceRoot);
      log(`[MIRROR] ${row.sourceRoot} is set to ${owner === DEFAULT_SERVER ? "the default server" : `server ${owner}`}, and cloud hosts belong to the default server, so its context is not mirrored to ${row.host}`);
    }
    return false;
  });
}

const refusedHomeProjects = new Set<string>();

export function startStandaloneMirror(opts: {
  listHosts?: () => Promise<RemoteHost[]>;
  projectsFile?: string;
  pushCommand?: string;
  verifyCommand?: string;
  intervalMs?: number;
  verifyIntervalMs?: number;
  log?: (message: string) => void;
} = {}): ReturnType<typeof startMirrorScheduler> {
  const log = opts.log ?? ((message: string) => process.stdout.write(`${message}\n`));
  return startMirrorScheduler({
    intervalMs: opts.intervalMs,
    verifyIntervalMs: opts.verifyIntervalMs,
    deps: { log },
    tick: async (tick) => {
      const config = readLocalConfig();
      if (!isCloudMirrorEnabled(config)) return { pushed: [], failed: [], skipped: [] };
      return runMirrorTick(tick, {
        ...defaultDeps(tick.signal),
        readConfig: () => config,
        listHosts: opts.listHosts ?? (async () => {
          const hosts = await reachableRemoteHosts(listScalewayHosts(), undefined, (await hostReservations()).map((r) => r.host));
          tick.signal?.throwIfAborted();
          return hosts;
        }),
        readProjects: (host) => homeProjectsOnly(readProjectRegistrations(host, opts.projectsFile), log, refusedHomeProjects),
        retireProjects: async (host, roots) => { for (const root of roots) await unregisterProjectContext(host, root, { file: opts.projectsFile }); },
        push: (host, bytes) => pushMirrorToHostAsync(host, bytes, { signal: tick.signal, command: opts.pushCommand }),
        readStamp: (host) => readRemoteMirrorStamp(host, MIRROR_STAMP_TIMEOUT_MS, tick.signal, opts.verifyCommand),
        log,
      });
    },
  });
}

export async function runStandaloneMirror(opts: Parameters<typeof startStandaloneMirror>[0] = {}): Promise<void> {
  const runner = startStandaloneMirror(opts);
  await new Promise<void>((resolve, reject) => {
    const signals: NodeJS.EventEmitter = process;
    const keepAlive = setInterval(() => {}, 60_000);
    const unwatchParent = watchMirrorParent(() => runner.stop(), opts.log ?? ((message) => process.stderr.write(`${message}\n`)));
    const stop: () => void = () => {
      signals.removeListener("SIGTERM", onSignal);
      signals.removeListener("SIGINT", onSignal);
      void runner.stop().then(resolve, reject).finally(() => { unwatchParent(); clearInterval(keepAlive); });
    };
    const onSignal = () => { stop(); };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  });
}
