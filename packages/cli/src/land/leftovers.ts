/**
 * What a ship left behind in a shared checkout: every file still uncommitted there that was already written when the
 * pass froze it, each with why it did not go out, plus whether HEAD still trails its upstream. A deploy that ends with
 * any of these has not shipped the checkout, so `cast land leftovers` exits non-zero and names each one; the files
 * written after the freeze are other sessions' new work and are not counted.
 *
 * The freeze is judged by content, not by clock: `recordFreeze` keeps each changed file's blob as the pass froze it,
 * and a file still changed afterwards is left over when that frozen content never reached upstream, whatever its
 * mtime (a level that merges upstream into it touches the file). A file clean at the freeze is new work. Without a
 * record, `--since` falls back to file times.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileAsync } from "../proc.js";
import { git, gitTry } from "../wipSnapshot.js";
import { gitOverPaths } from "./level.js";
import { planPath, upstreamRef, type ShipPlan } from "./shipCheckout.js";

export interface Leftover { path: string; why: string }
/** Each file changed at the freeze, with the blob it held then (null: deleted). */
export interface FreezeRecord { at: number; head: string; blobs: Record<string, string | null> }

const freezeFile = (gitDir: string) => path.join(gitDir, "codecast", "freeze.json");
export interface LeftoverReport { root: string; upstream: string; behind: number; ahead: number; since: number; left: Leftover[]; newer: string[] }

/** The paths `git status` lists as changed or untracked (ignored files excluded), relative to the root. Leaves the index as it is. */
async function changedPaths(root: string): Promise<string[]> {
  // Untrimmed: the first entry's leading status column is often a space (" M path").
  const out = (await execFileAsync("git", ["-C", root, "--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all"], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 })).stdout;
  const parts = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // A rename or copy carries its old path in the next field.
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  return paths;
}

/** Last write of a path in ms: the file's mtime, or for a deletion its parent directory's. */
function writtenAt(root: string, rel: string): number {
  for (let p = path.join(root, rel); p.startsWith(root); p = path.dirname(p)) {
    try { return fs.lstatSync(p).mtimeMs; } catch {}
    if (p === root) break;
  }
  return 0;
}

/** Keep what every changed file holds now, as the freeze a later `findLeftovers` judges against. */
export async function recordFreeze(root: string, now = Date.now()): Promise<FreezeRecord> {
  const gitDir = await git(root, ["rev-parse", "--absolute-git-dir"]);
  const paths = await changedPaths(root);
  const { worktreeBlobs } = await import("./level.js");
  const blobs = Object.fromEntries(await worktreeBlobs(root, paths));
  const record: FreezeRecord = { at: now, head: await git(root, ["rev-parse", "HEAD"]), blobs };
  fs.mkdirSync(path.dirname(freezeFile(gitDir)), { recursive: true });
  fs.writeFileSync(freezeFile(gitDir), JSON.stringify(record));
  return record;
}

function readFreeze(gitDir: string): FreezeRecord | null {
  try { return JSON.parse(fs.readFileSync(freezeFile(gitDir), "utf-8")) as FreezeRecord; } catch { return null; }
}

/** The blob `ref` holds at each path, null where it has none. */
async function blobsAt(root: string, ref: string, paths: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>(paths.map((p) => [p, null]));
  if (!paths.length) return out;
  const listed = await gitOverPaths(root, ["ls-tree", "-r", "-z", ref], paths.map((p) => `:(literal)${p}`)).catch(() => "");
  for (const line of listed.split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    out.set(line.slice(tab + 1), line.slice(0, tab).split(" ")[2] ?? null);
  }
  return out;
}

/** Why the last pass held each path it planned, from the checkout's plan file. */
function heldReasons(gitDir: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const plan = JSON.parse(fs.readFileSync(planPath(gitDir), "utf-8")) as ShipPlan;
    for (const g of plan.groups ?? []) {
      if (g.ship) continue;
      for (const p of g.paths) out.set(p, `held by the ship plan (${g.id}${g.note ? `: ${g.note}` : ""})`);
    }
  } catch {}
  return out;
}

/** The last pass through a flow that froze this checkout (`.git/codecast/checkout-run.json`, which outlives its run). */
function openPass(gitDir: string): string | null {
  try {
    const hold = JSON.parse(fs.readFileSync(path.join(gitDir, "codecast", "checkout-run.json"), "utf-8")) as { run_id?: string; task?: string };
    return hold.run_id ? `run ${hold.run_id}${hold.task ? ` (${hold.task})` : ""}` : null;
  } catch {
    return null;
  }
}

/**
 * With `since` null, the checkout's freeze record (recordFreeze) judges each file by whether the content it held at
 * the freeze reached upstream; a `since` judges by file time instead.
 */
export async function findLeftovers(root: string, since: number | null, opts: { upstream?: string } = {}): Promise<LeftoverReport> {
  const upstream = opts.upstream ?? await upstreamRef(root);
  const gitDir = await git(root, ["rev-parse", "--absolute-git-dir"]);
  const counts = ((await gitTry(root, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`])) ?? "0\t0").split(/\s+/).map(Number);
  const [ahead, behind] = [counts[0] || 0, counts[1] || 0];
  const held = heldReasons(gitDir);
  const pass = openPass(gitDir);
  const record = since === null ? readFreeze(gitDir) : null;
  if (!record && since === null) throw new Error("No freeze recorded in this checkout: run cast land leftovers --record when the pass freezes it, or pass --since");
  const changed = await changedPaths(root);
  const frozenIn = record ? Object.keys(record.blobs).filter((p) => changed.includes(p)) : [];
  const upstreamBlobs = await blobsAt(root, upstream, frozenIn);
  const left: Leftover[] = [];
  const newer: string[] = [];
  for (const p of changed) {
    if (record) {
      // Clean at the freeze, or what it held then reached upstream: what is still changed is newer work.
      if (!(p in record.blobs) || record.blobs[p] === (upstreamBlobs.get(p) ?? null)) { newer.push(p); continue; }
    } else if (writtenAt(root, p) >= since!) { newer.push(p); continue; }
    const why = held.get(p)
      ?? (pass ? `not committed by the last pass through a flow here (${pass}): if that run is still open, finish or answer it; else ship it in a new pass` : null)
      ?? (behind ? `uncommitted while HEAD trails ${upstream} by ${behind}: level the checkout, then ship what remains` : null)
      ?? "written before the freeze and never committed: the pass did not take it";
    left.push({ path: p, why });
  }
  return { root, upstream, behind, ahead, since: record?.at ?? since!, left, newer };
}

/** `--since` as an ISO time, a unix time (s or ms), or an age like 90m, 2h, 1d. */
export function parseSince(value: string, now = Date.now()): number {
  const age = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(value.trim());
  if (age) return now - Number(age[1]) * { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[age[2] as "s" | "m" | "h" | "d"];
  if (/^\d+$/.test(value.trim())) { const n = Number(value); return n < 1e12 ? n * 1000 : n; }
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`--since ${value}: give an ISO time, a unix time, or an age like 90m`);
  return t;
}

/** The report's own failure: HEAD off its upstream, or any file left from before the freeze. */
export function leftoverFailure(r: LeftoverReport): string | null {
  const parts: string[] = [];
  if (r.behind || r.ahead) parts.push(`HEAD is ${r.behind} behind and ${r.ahead} ahead of ${r.upstream}`);
  if (r.left.length) parts.push(`${r.left.length} file(s) written before the freeze are still uncommitted`);
  return parts.length ? parts.join("; ") : null;
}
