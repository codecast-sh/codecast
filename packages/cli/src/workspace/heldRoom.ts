/**
 * How much room a held machine's kept records use (recordHold.ts), for `cast ws hold`, and the daemon's warning when the
 * disk runs low meanwhile. It only reads: under LOW_ROOM_BYTES a person decides what may go.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codecastDir, codecastPath } from "../codecastDir.js";
import { execFileAsync } from "../proc.js";
import { runsDir } from "../run/records.js";
import { keptDir } from "./recordHold.js";
import { readTreePolicy, treePolicyFile } from "./treePolicy.js";

export const LOW_ROOM_BYTES = 15 * 1024 ** 3;
const REPORT_EVERY_MS = 60 * 60 * 1000;

export type KeptRoom = { what: string; bytes: number | null };

const named = (dir: string, wanted: (name: string) => boolean): string[] => {
  try { return fs.readdirSync(dir).filter(wanted).map((n) => path.join(dir, n)); } catch { return []; }
};

const PLACES: Array<{ what: string; paths: () => string[] }> = [
  { what: "logs", paths: () => [codecastDir(), codecastPath("computer")].flatMap((d) => named(d, (n) => /\.log(?:\.|$)/.test(n))).concat(codecastPath("workflow-runs"), codecastPath("line-deploys")) },
  { what: "cast run", paths: () => [codecastPath("run"), runsDir()] },
  { what: "session files", paths: () => [codecastPath("agent-status"), codecastPath("session-registry"), codecastPath("claude-sdk")] },
  { what: "set aside", paths: () => [keptDir()] },
  { what: "browser folders", paths: () => [codecastPath("browser", "engine", "sessions"), ...named(os.tmpdir(), (n) => n.startsWith("agent-browser-profile-"))] },
  { what: "pictures", paths: () => [path.join(os.tmpdir(), "codecast-computer"), codecastPath("tmp")] },
  { what: "CI results", paths: () => [path.join(os.homedir(), "ci", "runs"), path.join(os.tmpdir(), "castci")] },
  { what: "CI homes and test values", paths: () => named(os.tmpdir(), (n) => n.startsWith("castci-home-") || n.startsWith("cast-cases-")) },
];

/** What `du` counts for `paths`, or null when it did not finish. A folder it may not read makes it exit 1 with the rest counted. */
async function used(paths: string[]): Promise<number | null> {
  const there = paths.filter((p) => fs.existsSync(p));
  if (!there.length) return 0;
  const out = await execFileAsync("du", ["-skc", ...there], { encoding: "utf-8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
    .then((r) => String(r.stdout), (err: { killed?: boolean; stdout?: unknown }) => (err.killed ? "" : String(err.stdout ?? "")));
  const total = /^(\d+)\s+total$/m.exec(out);
  return total ? Number(total[1]) * 1024 : null;
}

/** The kept records' room by kind, worktrees not counted. */
export const keptRoom = (): Promise<KeptRoom[]> => Promise.all(PLACES.map(async (p) => ({ what: p.what, bytes: await used(p.paths()) })));

export function freeRoom(): number | null {
  try {
    const s = fs.statfsSync(codecastDir());
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

export const inGb = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(n / 1024 ** 2)} MB`);

export function describeRoom(kinds: readonly KeptRoom[], free: number | null): string {
  const all = kinds.reduce((sum, k) => sum + (k.bytes ?? 0), 0);
  const parts = kinds.filter((k) => k.bytes !== 0).map((k) => `${k.what} ${k.bytes === null ? "not measured" : inGb(k.bytes)}`);
  return `kept besides worktrees: ${inGb(all)}${parts.length ? ` (${parts.join(", ")})` : ""}${free === null ? "" : `; ${inGb(free)} free`}`;
}

let reportedAt = -Infinity;
/** On a held machine short of room, say so once an hour. Nothing is deleted for it. */
export async function reportHeldRoom(log: (line: string) => void, deps: { free?: () => number | null; now?: () => number } = {}): Promise<boolean> {
  const policy = readTreePolicy();
  const why = "unreadable" in policy ? `${treePolicyFile()} cannot be read` : policy.hold.host;
  const free = why ? (deps.free ?? freeRoom)() : null;
  const now = (deps.now ?? Date.now)();
  if (free === null || free >= LOW_ROOM_BYTES || now - reportedAt < REPORT_EVERY_MS) return false;
  reportedAt = now;
  log(`[DISK] under ${inGb(LOW_ROOM_BYTES)} free on a held machine (${why}), and nothing is deleted: ${describeRoom(await keptRoom(), free)}`);
  return true;
}
