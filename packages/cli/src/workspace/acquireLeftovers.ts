// What an acquire leaves when it fails or is killed, and how a failure or a retry of the same request removes it
// (ct-111636), with what a release shares: the record's and the seed's removal, and the argv git helpers.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileAsync, execFileSync } from "../proc.js";
import { WIP_REF_PREFIX } from "../wipSnapshot.js";
import { ownCheckout } from "../worktreeLegacy.js";
import { WORKSPACES_STATE_DIR, type PersistedWorkspaceState } from "./contract.js";
import { withPortReservations } from "./portReservations.js";
import { moveToTrash } from "./trash.js";

export function branchExists(repoRoot: string, branch: string): boolean {
  try { gitArgv(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]); return true; } catch { return false; }
}

export function gitArgv(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Git's stderr for a failed argv call, and the line worth reporting (the `fatal:`/`error:` one, else the last). */
export function gitFailure(err: unknown): { all: string; line: string } {
  const e = err as { stderr?: string | Buffer; message?: string };
  const all = (e.stderr?.toString() || e.message || String(err)).trim();
  const lines = all.split("\n").map((l) => l.trim()).filter(Boolean);
  return { all, line: lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.at(-1) ?? "git failed" };
}

export function firstStderrLine(err: unknown): string {
  return gitFailure(err).line;
}

/** `git rev-parse --verify <rev>^{commit}` in the repo, or a throw naming the rev. */
export function resolveCommit(repoRoot: string, rev: string): string {
  try {
    return gitArgv(repoRoot, ["rev-parse", "--verify", `${rev}^{commit}`]);
  } catch (err) {
    throw new Error(`cannot resolve ${rev}: ${firstStderrLine(err)}`);
  }
}

/** The tip of refs/heads/<branch>, or null when the branch does not exist. */
export function branchTip(repoRoot: string, branch: string): string | null {
  try {
    return gitArgv(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]) || null;
  } catch {
    return null;
  }
}

/** Whether `state` is what an earlier, unfinished acquire of the same start point and branch left. */
export function leftoverOf(state: PersistedWorkspaceState, startPoint: string, branches: Array<string | undefined>): boolean {
  return state.state !== "ready" && state.startPoint === startPoint && branches.includes(state.branch);
}

/**
 * Remove what an unfinished acquire left (its tree, its branch, its record) so the same request can make them again.
 * A branch that moved past where it was cut holds someone's commits: then nothing is removed and the caller hears why.
 */
export async function clearLeftover(repoRoot: string, state: PersistedWorkspaceState): Promise<void> {
  const tip = branchTip(repoRoot, state.branch);
  let snapshot: string | null = null;
  try { snapshot = state.startPoint ? resolveCommit(repoRoot, state.startPoint) : null; } catch {}
  if (tip !== null && tip !== state.seedBase && tip !== snapshot) {
    throw new Error(`workspace ${state.name} was left unfinished, and its branch ${state.branch} has commits past ${state.startPoint}; keep them elsewhere or remove it (cast ws destroy ${state.name}), then run this again`);
  }
  // A tree cut from a plain commit starts clean, so edits in it are someone's work (a snapshot seed's are the laptop's,
  // which the seed still holds).
  const tree = fs.existsSync(state.path) ? state.path : undefined;
  if (tree && snapshot === state.seedBase && ownCheckout(tree)) {
    let edits = "";
    try { edits = gitArgv(tree, ["status", "--porcelain", "--untracked-files=no"]); } catch {}
    if (edits) throw new Error(`workspace ${state.name} was left unfinished, and its worktree ${tree} holds uncommitted edits; keep them elsewhere or remove it (cast ws destroy ${state.name}), then run this again`);
  }
  await removeMade(repoRoot, { worktree: tree, branches: tip === null ? [] : [state.branch] });
  await dropRecord(repoRoot, state.name);
}

/** Move a worktree this process made to the trash and delete the branches it made. Best effort: a failure here must
 *  never hide the error that brought it here. */
export async function removeMade(repoRoot: string, made: { worktree?: string; branches: string[] }): Promise<void> {
  if (made.worktree && fs.existsSync(made.worktree)) {
    try { moveToTrash(made.worktree); } catch {}
  }
  await execFileAsync("git", ["worktree", "prune"], { cwd: repoRoot }).catch(() => {});
  for (const branch of made.branches) {
    if (branchExists(repoRoot, branch)) await execFileAsync("git", ["branch", "-D", branch], { cwd: repoRoot }).catch(() => {});
  }
}

export async function pruneWorktrees(repoRoot: string): Promise<void> {
  await execFileAsync("git", ["worktree", "prune"], { cwd: repoRoot });
}

/**
 * Take a workspace's record away, freeing its ports: renamed aside under the reservation lock, for the caller to delete
 * after it (null when there was none). `finish` runs before the lock is let go, and when it fails the record is back
 * in place with its ports never offered to another workspace.
 */
export async function retireRecord(repoRoot: string, name: string, finish: () => Promise<void> = async () => {}): Promise<string | null> {
  const stateDir = path.join(repoRoot, WORKSPACES_STATE_DIR, name);
  const retiredDir = path.join(repoRoot, WORKSPACES_STATE_DIR, `_released-${randomUUID()}`);
  return withPortReservations(repoRoot, async () => {
    const recorded = fs.existsSync(stateDir);
    if (recorded) fs.renameSync(stateDir, retiredDir);
    try {
      await finish();
    } catch (err) {
      if (recorded) fs.renameSync(retiredDir, stateDir);
      throw err;
    }
    return recorded ? retiredDir : null;
  });
}

/** Remove a workspace's record (retireRecord) and its files. */
export async function dropRecord(repoRoot: string, name: string): Promise<void> {
  const retired = await retireRecord(repoRoot, name);
  if (retired) await fs.promises.rm(retired, { recursive: true, force: true });
}

/** The hidden seed ref namespace (cloud/transfer.ts CLOUD_SEED_REF_PREFIX). */
const SEED_REF_PREFIX = "refs/codecast/cloud/";

/**
 * After a seeded worktree is removed: drop its hidden seed ref (a cloud seed,
 * or a session snapshot fetched by `acquire --from`), and the branch when its
 * tip still equals the seed base (nothing made there to lose; a branch that
 * advanced deliberately keeps its unpublished commits). Best effort — a
 * release must not fail on cleanup.
 */
export function dropSeed(repoRoot: string, state: PersistedWorkspaceState): void {
  if (!state.startPoint?.startsWith(SEED_REF_PREFIX) && !state.startPoint?.startsWith(`${WIP_REF_PREFIX}/`)) return;
  // A branch still AT the snapshot commit (creation failed before the reset)
  // holds nothing host-made either: only the laptop's tree, which the laptop has.
  let snapshot: string | null = null;
  try { snapshot = resolveCommit(repoRoot, state.startPoint); } catch { /* ref already gone */ }
  try { gitArgv(repoRoot, ["update-ref", "-d", state.startPoint]); } catch { /* already gone */ }
  const tip = branchTip(repoRoot, state.branch);
  if (state.seedBase && tip !== null && (tip === state.seedBase || tip === snapshot)) {
    try { gitArgv(repoRoot, ["branch", "-D", state.branch]); } catch { /* checked out elsewhere, or gone */ }
  }
}
