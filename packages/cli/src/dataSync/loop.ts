// The daemon's data sync: `cast datasync now --quiet` in a child process, so
// walking and hashing a folder never holds the daemon's event loop. A pass
// runs within seconds of a change: this machine's own (a watcher on each synced
// folder) or another machine's (`remoteHead`, fed by the daemon's subscription
// to dataSync:head). The minute tick behind them catches what a watcher missed,
// a deletion included. One pass at a time; a pass that runs past its budget is
// killed and the next starts over from the state file.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, type ChildProcess } from "../proc.js";
import { agentSpawnPath } from "../agentSpawnPath.js";
import { defaultConfigDir } from "../config/configDir.js";
import { mirrorProcessInvocation } from "../cloud/mirror/process.js";
import { RecursiveWatcher } from "../recursiveWatcher.js";

export const DATA_SYNC_TICK_MS = 60_000;
const PASS_BUDGET_MS = 20 * 60_000;
/** Longer than the engine's settle time (a file written in the last two seconds waits), so the pass a write starts also sends it. */
const LOCAL_CHANGE_MS = 2_500;
const REMOTE_CHANGE_MS = 250;
/** A tool that writes all day starts a pass this often at most. */
const MIN_GAP_MS = 5_000;

export const dataSyncStateDir = (): string => path.join(defaultConfigDir(), "data-sync");

/** The folders the last pass synced, as absolute paths that exist here. */
function syncedFolders(stateDir: string, home: string): string[] {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8")) as { folders?: Record<string, unknown> };
    return Object.keys(state.folders ?? {}).map((f) => path.join(home, f)).filter((f) => fs.existsSync(f));
  } catch { return []; }
}

export interface DataSyncHead { seq: number; device_id: string | null }
export interface DataSyncLoop { remoteHead: (head: DataSyncHead | null) => void; stop: () => void }

export function startDataSyncLoop(o: {
  shouldRun: () => boolean;
  log: (line: string) => void;
  deviceId: string;
  firstTickMs?: number;
  /** Test seams. */
  startPass?: () => ChildProcess;
  stateDir?: string;
  home?: string;
  minGapMs?: number;
}): DataSyncLoop {
  const stateDir = o.stateDir ?? dataSyncStateDir();
  const home = o.home ?? os.homedir();
  const minGap = o.minGapMs ?? MIN_GAP_MS;
  const watchers = new Map<string, RecursiveWatcher>();
  let child: ChildProcess | undefined;
  let stopped = false;
  let again = false;
  let lastStart = 0;
  let soon: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  let headSeq: number | undefined;

  const request = (delay: number) => {
    if (stopped) return;
    if (child) { again = true; return; }
    const at = Math.max(Date.now() + delay, lastStart + minGap);
    if (soon && soon.at <= at) return;
    if (soon) clearTimeout(soon.timer);
    const timer = setTimeout(() => { soon = undefined; tick(); }, at - Date.now());
    timer.unref();
    soon = { at, timer };
  };
  /** Folders come and go with passes, so the watchers follow the state file after each one. */
  const watch = () => {
    const wanted = new Set(syncedFolders(stateDir, home));
    for (const [dir, w] of watchers) if (!wanted.has(dir)) { w.stop(); watchers.delete(dir); }
    for (const dir of wanted) {
      if (watchers.has(dir)) continue;
      const w = new RecursiveWatcher({ path: dir, filter: () => true, callback: () => request(LOCAL_CHANGE_MS) });
      w.on("error", () => {});
      w.start();
      watchers.set(dir, w);
    }
  };
  const startPass = o.startPass ?? (() => {
    const inv = mirrorProcessInvocation(process.execPath, process.argv[1] ?? "", process.platform, ["datasync", "now", "--quiet"]);
    return spawn(inv.command, inv.args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: agentSpawnPath(), CODECAST_NO_AUTO_UPDATE: "1" } });
  });
  const tick = () => {
    if (stopped || child || !o.shouldRun()) return;
    lastStart = Date.now();
    const c = startPass();
    child = c;
    const kill = setTimeout(() => c.kill("SIGKILL"), PASS_BUDGET_MS);
    kill.unref();
    const relay = (b: Buffer) => { for (const line of String(b).split("\n")) if (line.trim()) o.log(line.trimEnd()); };
    c.stdout?.on("data", relay);
    c.stderr?.on("data", relay);
    c.on("error", (err) => { o.log(`pass did not start: ${err.message}`); child = undefined; });
    c.on("close", () => {
      clearTimeout(kill);
      child = undefined;
      if (stopped) return;
      watch();
      if (again) { again = false; request(LOCAL_CHANGE_MS); }
    });
  };
  const first = setTimeout(tick, o.firstTickMs ?? 45_000);
  first.unref();
  const every = setInterval(tick, DATA_SYNC_TICK_MS);
  every.unref();
  return {
    remoteHead: (head) => {
      if (!head || head.seq === headSeq) return;
      const known = headSeq !== undefined;
      headSeq = head.seq;
      // The first answer is only where things stand; the first tick reads it.
      if (known && head.device_id !== o.deviceId) request(REMOTE_CHANGE_MS);
    },
    stop: () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(every);
      if (soon) clearTimeout(soon.timer);
      for (const w of watchers.values()) w.stop();
      child?.kill("SIGTERM");
    },
  };
}
