/**
 * Keep shared checkouts level with their upstream, so a push from anywhere
 * (a worktree, a cloud host, another machine) reaches the agents working in
 * the checkout within a minute and `packages/convex/deploy.sh` never refuses a
 * stale tree.
 *
 * Opt-in per repo (`[ship] level = true` in .codecast/workspace.toml): the
 * daemon writes into a person's checkout, which no feature does on its own.
 * Only a checkout on its upstream's branch with no commits of its own is
 * moved; one holding unpushed commits is `cast ship checkout`'s to land.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { gitTry } from "../wipSnapshot.js";
import { heldReason } from "../workspace/treePolicy.js";
import { unshippedPaths, type LevelResult } from "./level.js";
import { levelWithRecord, pruneLevelBases, recordLevelBases } from "./levelBases.js";
import type { FrozenChange } from "../workflow/flowChangeFile.js";
import { briefRacedStale, clearMerges, pruneStale, type BriefDeps } from "./levelConflicts.js";
import { isAncestor } from "./replay.js";
import { shipLockHeld, shipSpec, upstreamRef } from "./shipCheckout.js";

/** Fetch at most this often per checkout. */
export const LEVEL_FETCH_MS = 60_000;
const lastFetch = new Map<string, number>();

/**
 * Skips that pass on their own. A stuck episode outlives them (checkoutReport nextLevel): ended by each, a ship every
 * half hour would keep its writers from ever hearing, and each ship would ask them again.
 */
export const TRANSIENT_SKIPS = { ship: "a ship is running", rebase: "a rebase or merge is in progress", unread: "HEAD or its upstream could not be read" } as const;
export const isTransientSkip = (reason: string) => (Object.values(TRANSIENT_SKIPS) as string[]).includes(reason);

export type LevelSweepOutcome =
  | { root: string; skipped: string; gitDir?: string }
  | { root: string; gitDir: string; result: LevelResult };

/**
 * Level `root` onto its upstream, or with `dryRun` only say what a level would do now: fetched afresh, and nothing in
 * the checkout moves (the clearing agent's start reads it, checkoutReport.ts recheckHeld). Its level record may still
 * lose entries HEAD has already spent (levelBases.ts recordedBases prunes them on every read, as `cast land level
 * --dry-run` does); nothing a later level needs.
 */
export async function levelOne(root: string, now = Date.now(), opts: { dryRun?: boolean } = {}): Promise<LevelSweepOutcome> {
  if (!shipSpec(root).level) return { root, skipped: "level not enabled" };
  const held = heldReason(root, true);
  if (held) return { root, skipped: held };
  const gitDir = await gitTry(root, ["rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return { root, skipped: "not a git checkout" };
  // A linked worktree's git dir lives under the main one's worktrees/.
  if (path.basename(path.dirname(gitDir)) === "worktrees") return { root, skipped: "a worktree" };
  if (shipLockHeld(gitDir)) return { root, skipped: TRANSIENT_SKIPS.ship };
  if (fs.existsSync(path.join(gitDir, "rebase-merge")) || fs.existsSync(path.join(gitDir, "rebase-apply")) || fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
    return { root, skipped: TRANSIENT_SKIPS.rebase };
  }
  let upstream: string;
  try { upstream = await upstreamRef(root); } catch { return { root, skipped: "no upstream" }; }
  const [remote, ...rest] = upstream.split("/");
  const branch = rest.join("/");
  if ((await gitTry(root, ["symbolic-ref", "--short", "-q", "HEAD"])) !== branch) return { root, skipped: `not on ${branch}` };
  if (opts.dryRun || now - (lastFetch.get(root) ?? 0) >= LEVEL_FETCH_MS) {
    lastFetch.set(root, now);
    await gitTry(root, ["fetch", "--quiet", remote, branch]);
  }
  const head = await gitTry(root, ["rev-parse", "HEAD"]);
  const up = await gitTry(root, ["rev-parse", upstream]);
  if (head && head === up) {
    if (!opts.dryRun) await pruneLevelBases(root, gitDir, head);
    return { root, gitDir, skipped: "level" };
  }
  if (!head || !up) return { root, skipped: TRANSIENT_SKIPS.unread };
  // A file a change froze here and landed elsewhere levels from the frozen blob (levelBases.ts).
  let result: LevelResult;
  if (!(await isAncestor(root, head, up))) {
    // Commits upstream already holds under other shas (pushed from a worktree, a cherry-pick, a squash-merged pull
    // request) leave the checkout diverged but holding nothing upstream lacks. Those level like any other.
    if ((await unshippedPaths(root, head, up)).length) return { root, skipped: "holds commits upstream lacks" };
    result = await levelWithRecord(root, upstream, { rewritten: true, dryRun: opts.dryRun });
  } else {
    result = await levelWithRecord(root, upstream, { dryRun: opts.dryRun });
  }
  return { root, gitDir, result };
}

/**
 * After a change flow's Land pushed `landed`: level the run's checkout now, rather than at the next sweep, so the edits
 * the change was frozen from give way to what landed while the session that wrote them is still awake (ct-110113).
 * For a change frozen from the checkout's own edits, each file still as frozen first records the frozen blob as its
 * base (levelBases.ts), so main's rebased copy of the session's edit replaces it rather than conflicting with it.
 * Returns the line for Land's log, or null when the checkout does not level (not opted in, a worktree).
 */
export async function levelAfterLand(checkout: string, change: Pick<FrozenChange, "source" | "tip" | "frozen_tip" | "paths" | "carried"> | null, landed: string): Promise<string | null> {
  const gitDir = await gitTry(checkout, ["rev-parse", "--absolute-git-dir"]);
  if (!gitDir || !shipSpec(checkout).level) return null;
  if (change && (change.source === "session" || change.source === "checkout") && /^[0-9a-f]{40}$/.test(landed)) {
    const carried = new Set(change.carried ?? []);
    await recordLevelBases(checkout, gitDir, change.frozen_tip ?? change.tip, change.paths.filter((p) => !carried.has(p)), landed);
  }
  const o = await levelOne(checkout);
  if ("skipped" in o) return o.skipped === "level" ? `${path.basename(checkout)}: level with its upstream` : `${path.basename(checkout)}: not levelled (${o.skipped})`;
  return describeLevel(o);
}

/**
 * Level one checkout and act on the outcome: a level that raced a writer
 * briefs that file's writer at once (levelConflicts.ts), and a level checkout
 * drops the held conflicts' merge files. A conflict that holds the checkout
 * is told later, by the checkout report (checkoutReport.ts). Returns the log
 * line, or null when there is none.
 */
export async function sweepOne(root: string, deps: BriefDeps, outcomes?: LevelSweepOutcome[]): Promise<string | null> {
  const o = await levelOne(root, deps.now);
  outcomes?.push(o);
  if (o.gitDir) pruneStale(o.gitDir);
  if (o.gitDir && ("skipped" in o ? o.skipped === "level" : o.result.ok)) clearMerges(o.gitDir);
  const line = describeLevel(o);
  if (!line || "skipped" in o) return line;
  const briefs = await briefRacedStale(root, o.gitDir, o.result, deps).catch((e) => `briefing failed: ${(e as Error)?.message ?? e}`);
  return briefs ? `${line}; ${briefs}` : line;
}

export function describeLevel(o: LevelSweepOutcome): string | null {
  if ("skipped" in o) return null;
  const r = o.result;
  const name = path.basename(o.root);
  if (!r.ok) return `${name}: not levelled to ${r.to.slice(0, 9)}: ${r.reason}${r.conflicts.length ? ` (${r.conflicts.slice(0, 5).join(", ")})` : ""}`;
  return `${name}: levelled ${r.from.slice(0, 9)} -> ${r.to.slice(0, 9)} (${r.written.length} written, ${r.deleted.length} deleted, ${r.merged.length} merged, ${r.absorbed.length + r.kept.length} already here)`;
}
