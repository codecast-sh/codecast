// What an acquire leaves when it fails or is killed, and how a failure or a retry of the same request removes it
// (ct-111636), with what a release shares: the record's and the seed's removal, and the argv git helpers.
import { STARTER_SOURCE_REF_PREFIX } from "./starter.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileAsync, execFileSync } from "../proc.js";
import { WIP_REF_PREFIX } from "../wipSnapshot.js";
import { ownCheckout } from "../worktreeLegacy.js";
import { WORKSPACES_STATE_DIR, type PersistedWorkspaceState } from "./contract.js";
import { withPortReservations } from "./portReservations.js";
import { moveToTrash } from "./trash.js";
import { heldReason } from "./treePolicy.js";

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
 * Nor is anything where the never-touch list covers something in the repository: the retry takes another name.
 */
export async function clearLeftover(repoRoot: string, state: PersistedWorkspaceState): Promise<void> {
  const held = heldReason(repoRoot);
  if (held) throw new Error(`workspace ${state.name} was left unfinished, and what it made stays (${[...whatStays(repoRoot, state.path, [state.branch]), "its record"].join(", ")}): ${held}. Take another name`);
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

/** What of a failed acquire is there, for the line that says it stays. */
function whatStays(repoRoot: string, worktree: string | undefined, branches: string[]): string[] {
  return [
    ...(worktree && fs.existsSync(worktree) ? [`its folder ${worktree}`] : []),
    ...branches.filter((b) => branchExists(repoRoot, b)).map((b) => `its branch ${b}`),
  ];
}

/**
 * Move a worktree this process made to the trash and delete the branches it made. Best effort: a failure here must
 * never hide the error that brought it here. Where the never-touch list covers the repository or something in it,
 * nothing is moved, pruned or deleted: a prune drops the entry of every worktree whose folder is missing at that
 * moment, not only this one's. What stays is said in one line, and the answer is true.
 */
export async function removeMade(repoRoot: string, made: { worktree?: string; branches: string[] }, say: (line: string) => void = (line) => console.error(line)): Promise<boolean> {
  const held = heldReason(repoRoot);
  if (held) {
    const stays = whatStays(repoRoot, made.worktree, made.branches);
    if (stays.length) try { say(`What the failed attempt made stays (${stays.join(", ")}): ${held}`); } catch {}
    return true;
  }
  if (made.worktree && fs.existsSync(made.worktree)) {
    try { moveToTrash(made.worktree); } catch {}
  }
  await execFileAsync("git", ["worktree", "prune"], { cwd: repoRoot }).catch(() => {});
  for (const branch of made.branches) {
    if (branchExists(repoRoot, branch)) await execFileAsync("git", ["branch", "-D", branch], { cwd: repoRoot }).catch(() => {});
  }
  return false;
}

/** What git says when another prune removed `.git/worktrees`, or an entry in it, while this one was reading it. */
const PRUNED_UNDER_US = /(?:Invalid path|failed to read) [^\n]*[\\/]worktrees\b[^\n]*: No such file or directory/;

/**
 * A `git worktree` command, safe beside other prunes of the same repository. A prune drops entries of `.git/worktrees`, and
 * with the last one the folder itself, and git dies in any command reading it at that moment. Run again, it finds what is left.
 */
async function worktreeGit(repoRoot: string, args: string[], timeout?: number, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { stdout } = await execFileAsync("git", args, { cwd: repoRoot, timeout, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, env: { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" } });
      return String(stdout);
    } catch (err) {
      if (attempt >= 5 || !PRUNED_UNDER_US.test(gitFailure(err).all)) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

export async function pruneWorktrees(repoRoot: string, timeout?: number): Promise<void> {
  await worktreeGit(repoRoot, ["worktree", "prune"], timeout);
}

/** `git worktree list --porcelain`, as git prints it. */
export function listWorktrees(repoRoot: string, timeout?: number, env?: NodeJS.ProcessEnv): Promise<string> {
  return worktreeGit(repoRoot, ["-C", repoRoot, "worktree", "list", "--porcelain"], timeout, env);
}

/** Remove a workspace's record, freeing its ports: renamed aside under the reservation lock, deleted after it. */
export async function dropRecord(repoRoot: string, name: string): Promise<void> {
  const stateDir = path.join(repoRoot, WORKSPACES_STATE_DIR, name);
  const retiredDir = path.join(repoRoot, WORKSPACES_STATE_DIR, `_released-${randomUUID()}`);
  const moved = await withPortReservations(repoRoot, async () => {
    if (!fs.existsSync(stateDir)) return false;
    fs.renameSync(stateDir, retiredDir);
    return true;
  });
  if (moved) await fs.promises.rm(retiredDir, { recursive: true, force: true });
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
  // The laptop's starter sources pushed beside the seed (starter.ts STARTER_SOURCE_REF_PREFIX).
  try { gitArgv(repoRoot, ["update-ref", "-d", `${STARTER_SOURCE_REF_PREFIX}/${state.name}`]); } catch { /* none was pushed */ }
  const tip = branchTip(repoRoot, state.branch);
  if (state.seedBase && tip !== null && (tip === state.seedBase || tip === snapshot)) {
    try { gitArgv(repoRoot, ["branch", "-D", state.branch]); } catch { /* checked out elsewhere, or gone */ }
  }
}

/**
 * HEAD of every worktree git lists outside `roots`: commits checked out there are held there. One on a branch with no
 * commit lists an all-zero HEAD, which names nothing; passed on, it failed the check of every other tree.
 */
export function otherHeads(list: string, roots: readonly string[]): string[] {
  const heads: string[] = [];
  let at = "";
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) at = line.slice("worktree ".length);
    else if (line.startsWith("HEAD ") && !/^HEAD 0+$/.test(line) && !roots.some((r) => at === r || at.startsWith(`${r}/`))) heads.push(line.slice("HEAD ".length));
  }
  return heads;
}
