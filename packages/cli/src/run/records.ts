/**
 * This machine's record of each `cast run`: what `cast run wait`, `show`,
 * `ls` and `cancel` read back.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { codecastPath } from "../codecastDir.js";
import { dropRecordFile, mayDelete } from "../workspace/recordHold.js";

export interface RunRecord {
  id: string;
  host: { id: string; address: string; user: string; keyPath: string; homeDir?: string; proxyCommand?: string; local?: string };
  repo: string;
  /** Who started it: the agent session, or the checkout it was started from when there was none. Absent on older records. */
  caller?: string;
  seedCwd: string;
  cwdRel: string;
  argv: string[];
  job?: string;
  outputs: string[];
  sha: string;
  base: string;
  dirty: boolean;
  /** Why it went to a host reserved for one job (CAST_RUN_RESERVED). */
  reservedWhy?: string;
  createdAt: number;
  timings: Record<string, number>;
  uploadBytes?: number;
  outputsApplied?: boolean;
  code?: number;
  reason?: string;
}

export const runsDir = () => process.env.CAST_RUN_LOCAL_DIR || codecastPath("runs");
export const recordFile = (id: string) => path.join(runsDir(), `${id}.json`);

export function saveRecord(r: RunRecord): void {
  fs.mkdirSync(runsDir(), { recursive: true });
  const tmp = `${recordFile(r.id)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2));
  fs.renameSync(tmp, recordFile(r.id));
}

export function dropRecord(id: string): void {
  dropRecordFile(recordFile(id), "run");
}

export function readRecord(id: string): RunRecord | undefined {
  if (!/^r[a-z0-9]{6,24}$/.test(id)) return undefined;
  try { return JSON.parse(fs.readFileSync(recordFile(id), "utf-8")) as RunRecord; } catch { return undefined; }
}

export function listRecords(): RunRecord[] {
  if (!fs.existsSync(runsDir())) return [];
  return fs.readdirSync(runsDir()).filter((f) => /^r[a-z0-9]+\.json$/.test(f))
    .map((f) => readRecord(f.slice(0, -5))).filter((r): r is RunRecord => !!r)
    .sort((a, b) => b.createdAt - a.createdAt);
}

const KEEP = 200;
const KEEP_MS = 30 * 24 * 3600_000;

/**
 * Drop old run records and their diverted outputs, unless this machine is held. Each caller keeps its newest 200, so one
 * that runs often pushes out only its own; beyond the newest 200 of them all, a record goes once it is 30 days old.
 * Records from before callers were noted count as one caller's.
 */
export function pruneRecords(keep = KEEP, now = Date.now()): void {
  if (!mayDelete(runsDir())) return;
  const seen = new Map<string, number>();
  for (const [i, r] of listRecords().entries()) {
    const own = (seen.get(r.caller ?? "") ?? 0) + 1;
    seen.set(r.caller ?? "", own);
    if (own <= keep && (i < keep || now - r.createdAt <= KEEP_MS)) continue;
    fs.rmSync(recordFile(r.id), { force: true });
    fs.rmSync(path.join(runsDir(), r.id), { recursive: true, force: true });
  }
}

export function newRunId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return `r${Array.from(crypto.randomBytes(9), (b) => alphabet[b % 36]).join("")}`;
}
