// The CI codecast's own pool runs for a repository (`.codecast/ci.toml` names the runner), as GitHub holds it: a commit
// status codecast's GitHub App posts (convex ciStatus.ts), `codecast/<name>` on a main commit and
// `codecast/<name>-landing` on a pull request's head.
import { parseCiConfig } from "@codecast/shared/contracts/ciConfig";

export interface PoolCi { name: string; main: string; landing: string; /** The workflow file the pool runs in GitHub's place. */ workflow: string }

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
