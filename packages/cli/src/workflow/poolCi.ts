// The CI codecast's own pool runs for a repository (`.codecast/ci.toml` names the runner), as GitHub holds it: a commit
// status codecast's GitHub App posts (convex ciStatus.ts), `codecast/<name>` on a main commit and
// `codecast/<name>-landing` on a pull request's head.
import type { Exec } from "../lineMerge.js";

export interface PoolCi { name: string; main: string; landing: string; /** The workflow file the pool runs in GitHub's place. */ workflow: string }

/** Why a gate cannot tell what it must wait for. Never the same as "no pool": that requires nothing, this passes nothing. */
export interface Unread { unread: string }

const DEFAULT_WORKFLOW = ".github/workflows/ci.yml";

/**
 * The pool a ci.toml names, or null when it names none. Only the two keys a gate needs are read: a key this CLI does not
 * know yet, or a mistake elsewhere in the file, must not hide the pool from it (parseCiConfig is the runner's full check).
 */
export function poolCiOf(toml: string): PoolCi | null | Unread {
  if (typeof Bun === "undefined") return { unread: ".codecast/ci.toml cannot be read by this runtime" };
  let raw: any;
  try { raw = Bun.TOML.parse(toml); } catch { return { unread: ".codecast/ci.toml does not parse" }; }
  const { name, workflow = DEFAULT_WORKFLOW } = raw ?? {};
  if (name === undefined) return null;
  if (typeof name !== "string" || !name) return { unread: ".codecast/ci.toml's name is not a name" };
  if (typeof workflow !== "string" || !workflow) return { unread: ".codecast/ci.toml's workflow is not a file" };
  return { name, main: `codecast/${name}`, landing: `codecast/${name}-landing`, workflow };
}

/** The pool origin's `base` names. A read of git that failed is not a missing file. */
export function poolCiOn(exec: Exec, cwd: string, base: string): PoolCi | null | Unread {
  const at = exec("git", ["ls-tree", "--full-tree", "--name-only", `origin/${base}`, ".codecast/ci.toml"], cwd);
  if (at.status === 0 && !at.stdout.trim()) return null;
  const toml = at.status === 0 ? exec("git", ["show", `origin/${base}:.codecast/ci.toml`], cwd) : at;
  return toml.status === 0 ? poolCiOf(toml.stdout) : { unread: `.codecast/ci.toml on ${base} could not be read` };
}

/** Whether the pool runs its workflow in GitHub's place: the file is not among GitHub's active workflows. */
export function poolStandsIn(exec: Exec, cwd: string, pool: PoolCi): boolean | Unread {
  const r = exec("gh", ["api", "--paginate", "repos/{owner}/{repo}/actions/workflows", "--jq", '.workflows[] | select(.state == "active") | .path'], cwd);
  if (r.status !== 0) return { unread: `GitHub did not say whether it runs ${pool.workflow}` };
  return !r.stdout.split("\n").some((l) => l.trim() === pool.workflow);
}
