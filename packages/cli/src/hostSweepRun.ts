// A cloud host keeps its own disk (hostDiskSweep.ts): every few hours, and sooner when it runs short, counted across
// daemon restarts (hostSweepSchedule.ts). The daemon asks at its health ticks, on cloud hosts alone, and loads this
// module at the first ask, never at boot.
import * as path from "node:path";
import { diskFullHold, freeDiskShare } from "./diskFull.js";
import { sweepHostDisk } from "./hostDiskSweep.js";
import { hostSweepSchedule } from "./hostSweepSchedule.js";
import { enumerateLocalRootsAsync } from "./projectRoots.js";
import type { RunTreesInUse } from "./worktreeGc.js";

const LOW_DISK_SHARE = 0.15;
let schedule: ReturnType<typeof hostSweepSchedule> | null = null;
let inFlight = false;

type LiveRow = { conversation_id: string; project_path?: string | null; cloud_checkout_path?: string | null };

export type HostSweepDeps = {
  configDir: string;
  home: string;
  /** The sessions the server holds live on this machine. */
  liveSessions: () => Promise<LiveRow[]>;
  /** Each agent session id's conversation. */
  conversationOf: () => Record<string, string>;
  runTreesInUse: RunTreesInUse;
  log: (line: string) => void;
};

/** Who is live now, read as a sweep begins and again before each removal: the folders they sit in, and their agent session ids, by which a workspace records who acquired it. */
export async function readLiveSessions({ liveSessions, conversationOf }: Pick<HostSweepDeps, "liveSessions" | "conversationOf">): Promise<{ inUsePaths: string[]; liveSessionIds: Set<string> }> {
  const rows = await liveSessions();
  const live = new Set(rows.map((r) => r.conversation_id));
  return {
    inUsePaths: rows.flatMap((r) => [r.project_path, r.cloud_checkout_path]).filter((p): p is string => !!p),
    liveSessionIds: new Set(Object.entries(conversationOf()).filter(([, conv]) => live.has(conv)).map(([sid]) => sid)),
  };
}

export async function sweepHostDiskIfDue(deps: HostSweepDeps): Promise<void> {
  if (inFlight) return;
  const { home, log } = deps;
  const free = freeDiskShare(home || "/");
  // A run that failed on the full disk (diskFull.ts) holds the machine's line runs until the sweep frees room.
  const low = (free !== null && free < LOW_DISK_SHARE) || diskFullHold(home || "/") !== null;
  inFlight = true;
  try {
    schedule ??= hostSweepSchedule(deps.configDir);
    if (!(await schedule.due(low))) return;
    await schedule.mark();
    const readLive = () => readLiveSessions(deps);
    const checkouts = await enumerateLocalRootsAsync(home);
    const r = await sweepHostDisk({ workDir: path.join(home, "work"), checkouts, ...(await readLive()), readLive, runTreesInUse: deps.runTreesInUse, log });
    log(`[DISK] sweep${low && free !== null ? ` (disk ${Math.round((1 - free) * 100)}% full)` : ""}: released ${r.released.length}, kept ${r.kept.length}${r.kept.length ? ` (${r.kept.slice(0, 5).map((k) => `${path.basename(k.path)}: ${k.reason}`).join("; ")})` : ""}`);
  } catch (err) {
    log(`[DISK] sweep failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    inFlight = false;
  }
}
