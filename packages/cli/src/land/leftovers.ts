/**
 * What a ship left behind in a shared checkout: every file still uncommitted there that was already written when the
 * pass froze it, each with why it did not go out, plus whether HEAD still trails its upstream. A deploy that ends with
 * any of these has not shipped the checkout, so `cast land leftovers` exits non-zero and names each one; the files
 * written after the freeze are other sessions' new work and are not counted.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { git, gitTry } from "../wipSnapshot.js";
import { planPath, upstreamRef, type ShipPlan } from "./shipCheckout.js";

export interface Leftover { path: string; why: string }
export interface LeftoverReport { root: string; upstream: string; behind: number; ahead: number; since: number; left: Leftover[]; newer: string[] }

/** The paths `git status` lists as changed or untracked (ignored files excluded), relative to the root. */
async function changedPaths(root: string): Promise<string[]> {
  const out = await git(root, ["status", "--porcelain", "-z", "--untracked-files=all"]);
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

export async function findLeftovers(root: string, since: number, opts: { upstream?: string } = {}): Promise<LeftoverReport> {
  const upstream = opts.upstream ?? await upstreamRef(root);
  const gitDir = await git(root, ["rev-parse", "--absolute-git-dir"]);
  const counts = ((await gitTry(root, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`])) ?? "0\t0").split(/\s+/).map(Number);
  const [ahead, behind] = [counts[0] || 0, counts[1] || 0];
  const held = heldReasons(gitDir);
  const pass = openPass(gitDir);
  const left: Leftover[] = [];
  const newer: string[] = [];
  for (const p of await changedPaths(root)) {
    if (writtenAt(root, p) >= since) { newer.push(p); continue; }
    const why = held.get(p)
      ?? (pass ? `not committed by the last pass through a flow here (${pass}): if that run is still open, finish or answer it; else ship it in a new pass` : null)
      ?? (behind ? `uncommitted while HEAD trails ${upstream} by ${behind}: level the checkout, then ship what remains` : null)
      ?? "written before the freeze and never committed: the pass did not take it";
    left.push({ path: p, why });
  }
  return { root, upstream, behind, ahead, since, left, newer };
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
