/**
 * `.codecast/check.toml`: which programs a tree carries (`[projects]`, name =
 * tsconfig path), the heap a big one needs (`[heap_gb]`) and what checks them
 * (top-level `checker`, `[bun]`). check.ts re-exports all of it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CHECK_CONFIG_REL_PATH } from "./checkConfigPath.js";

/** One program to check: its name (a path segment of the state dir) and its tsconfig, relative to the tree root. */
export interface CheckProject {
  name: string;
  tsconfig: string;
}

/** The parsed `.codecast/check.toml`, or null when the tree has none. */
function readCheckToml(root: string): Record<string, unknown> | null {
  const file = path.join(root, CHECK_CONFIG_REL_PATH);
  if (!fs.existsSync(file)) return null;
  try {
    return Bun.TOML.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`${CHECK_CONFIG_REL_PATH}: invalid TOML: ${(err as Error).message}`);
  }
}

/** The `[projects]` table of `.codecast/check.toml`, or null when the tree has none. */
export function readCheckConfig(root: string): CheckProject[] | null {
  const raw = readCheckToml(root);
  if (!raw) return null;
  readChecker(root, raw);
  const projects = raw.projects;
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
    throw new Error(`${CHECK_CONFIG_REL_PATH}: expected a [projects] table of name = "path/to/tsconfig.json"`);
  }
  const out: CheckProject[] = [];
  for (const [name, tsconfig] of Object.entries(projects as Record<string, unknown>)) {
    if (typeof tsconfig !== "string" || !tsconfig.trim()) throw new Error(`${CHECK_CONFIG_REL_PATH}: projects.${name} must be a tsconfig path`);
    if (name === "checker") throw new Error(`${CHECK_CONFIG_REL_PATH}: checker is a top-level key; move it above [projects]`);
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`${CHECK_CONFIG_REL_PATH}: project name '${name}' may use letters, digits, dot, dash and underscore only`);
    out.push({ name, tsconfig });
  }
  const heap = raw.heap_gb ?? {};
  if (typeof heap !== "object" || Array.isArray(heap)) throw new Error(`${CHECK_CONFIG_REL_PATH}: expected a [heap_gb] table of project = gigabytes`);
  for (const [name, gb] of Object.entries(heap as Record<string, unknown>)) {
    if (!out.some((p) => p.name === name)) throw new Error(`${CHECK_CONFIG_REL_PATH}: heap_gb.${name} names no project in [projects]`);
    if (!isHeapGb(gb)) throw new Error(`${CHECK_CONFIG_REL_PATH}: heap_gb.${name} must be a number of gigabytes`);
  }
  return out;
}

const isHeapGb = (gb: unknown): gb is number => typeof gb === "number" && Number.isFinite(gb) && gb > 0;

/**
 * The heap cap, in MB, the tree's `[heap_gb]` gives a project's tsc; undefined when it gives none. Admission also asks
 * this of other trees, whose broken config is theirs to report (readCheckConfig), not this ask's.
 */
export function projectHeapMb(root: string, project: string): number | undefined {
  try {
    const gb = (readCheckToml(root)?.heap_gb as Record<string, unknown> | undefined)?.[project];
    return isHeapGb(gb) ? Math.round(gb * 1024) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What checks the tree: a tsc watcher per project, or one `bun check` per ask (checkBun.ts), with top-level
 * `checker = "bun"` (the machine's own bun) or a `[bun]` table (the bun it pins). `checker = "tsc"` wins over the table.
 */
export type Checker = "tsc" | "bun";

export function readChecker(root: string, raw = readCheckToml(root)): Checker {
  const checker = raw?.checker;
  if (checker !== undefined && checker !== "tsc" && checker !== "bun") throw new Error(`${CHECK_CONFIG_REL_PATH}: checker must be "tsc" or "bun", not ${JSON.stringify(checker)}`);
  const pin = readBunPin(root, raw);
  return checker ?? (pin ? "bun" : "tsc");
}

/** The bun a tree checks with on every machine: its version, and the sha256 of its npm package by platform (checkBunPin.ts). */
export interface BunPin {
  version: string;
  sha256: Record<string, string>;
}

/** The `[bun]` table, or null when the tree has none. A cast from before the table reads past it and keeps its tsc watchers. */
export function readBunPin(root: string, raw = readCheckToml(root)): BunPin | null {
  if (raw?.bun === undefined) return null;
  const { version, sha256 } = (raw.bun ?? {}) as Partial<BunPin>;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${CHECK_CONFIG_REL_PATH}: bun.version must be a version such as "1.5.0"`);
  if (!sha256 || typeof sha256 !== "object" || Object.values(sha256).some((s) => typeof s !== "string" || !/^[0-9a-f]{64}$/.test(s))) {
    throw new Error(`${CHECK_CONFIG_REL_PATH}: expected a [bun.sha256] table of platform = the sha256 of that bun's npm package`);
  }
  return { version, sha256 };
}
