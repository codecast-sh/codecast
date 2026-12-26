// The CI codecast's own pool runs for a repository (`.codecast/ci.toml` names the runner), as GitHub holds it: a commit
// status codecast's GitHub App posts (convex ciStatus.ts), `codecast/<name>` on a main commit and
// `codecast/<name>-landing` on a pull request's head.
import { parseCiConfig } from "@codecast/shared/contracts/ciConfig";

export interface PoolCi { name: string; main: string; landing: string; /** The workflow file the pool runs in GitHub's place. */ workflow: string }

/**
 * The pool's status a pull request into `base` must show, when the pool runs the repository's CI in GitHub's place (the
 * workflow it runs is not active there), or null. `active` answers GitHub's active workflow files; null when unread.
 */
export function requiredLanding(toml: string, active: () => string[] | null): string | null | { unread: string } {
  const pool = poolCiOf(toml);
  if (!pool) return null;
  const files = active();
  if (!files) return { unread: pool.landing };
  return files.includes(pool.workflow) ? null : pool.landing;
}

/** The pool a ci.toml names, or null when it names none (or this runtime cannot read TOML). */
export function poolCiOf(toml: string): PoolCi | null {
  if (typeof Bun === "undefined") return null;
  let raw: any;
  try { raw = Bun.TOML.parse(toml); } catch { return null; }
  if (typeof raw?.name !== "string" || !raw.name) return null;
  const parsed = parseCiConfig(raw);
  if ("problems" in parsed) return null;
  return { name: raw.name, main: `codecast/${raw.name}`, landing: `codecast/${raw.name}-landing`, workflow: parsed.config.workflow };
}
