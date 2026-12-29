// The workspace record of the repository's own checkout, beside those of its worktrees.
import * as fs from "node:fs";
import { execSync } from "../proc.js";
import { writeState, type PersistedWorkspaceState } from "./contract.js";

/**
 * The reserved workspace name of the MAIN checkout itself: the record
 * `cast ws root` writes so a cloud session in shared mode gets ports that no
 * isolated `cast ws acquire` on the host reuses (ports are reserved from
 * listStates, so only a state file can hold them) and a `bun install` in the
 * root. Its state.path is the repo root, never a worktree.
 */
export const ROOT_WORKSPACE_NAME = "shared-checkout";

/** `git rev-parse --abbrev-ref HEAD` in a checkout ("HEAD" when detached). */
export function currentBranchOf(repoRoot: string): string {
  return execSync("git rev-parse --abbrev-ref HEAD", { cwd: repoRoot, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** Is this state's path the repository root itself (the shared-checkout record)? */
export function isRootState(repoRoot: string, state: PersistedWorkspaceState): boolean {
  try {
    return fs.realpathSync(state.path) === fs.realpathSync(repoRoot);
  } catch {
    return state.name === ROOT_WORKSPACE_NAME;
  }
}

/**
 * The root record follows the live HEAD: refresh `state.branch` before any
 * validation, so a checkout that moved between placements is not reported
 * broken. Returns the (possibly rewritten) state.
 */
export function refreshRootBranch(repoRoot: string, state: PersistedWorkspaceState, opts: { persist?: boolean } = {}): PersistedWorkspaceState {
  if (state.name !== ROOT_WORKSPACE_NAME) return state;
  let branch: string;
  try {
    branch = currentBranchOf(state.path);
  } catch {
    return state;
  }
  if (branch === state.branch) return state;
  // Persisting is for callers holding the workspace lock (heal); a bare
  // read (status, ls, validate) must not race a `cast ws root` in progress
  // with a stale copy, and reports the file's own timestamp.
  if (!opts.persist) return { ...state, branch };
  const next = { ...state, branch, updatedAt: new Date().toISOString() };
  writeState(repoRoot, next);
  return next;
}
