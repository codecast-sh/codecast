/**
 * `cast ws install`: the workspace's own install step, run again in a tree that
 * moved (Land's rebase station runs it after a rebase, line/rebase.sh).
 *
 * Whether what a dependency install reads changed between two commits, so a
 * tree installed on the first is stale on the second. The inputs are the
 * workspace's `[run] deps_key` globs, or by default the lockfiles, the root
 * package.json and patches/; plus every `file:` dependency a lockfile names,
 * because a lockfile records only that folder's path while the install copies
 * its content (bun serves the old copy until it is purged and reinstalled).
 *
 * This is the rule run/runnerSlots.ts `depsKeyFor` keys warm dependency trees
 * by. That file ships to hosts as its own source and can import nothing, so it
 * keeps its own copy: change both together.
 */

import { spawnSync } from "../proc.js";
import { resolveManifest } from "./resolver.js";
import { runSetup } from "./setup.js";

export const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];

/** The repo-relative folders a lockfile's `file:` dependencies point at (none outside the repo). */
export function fileDepDirs(lockText: string): string[] {
  const dirs = new Set<string>();
  for (const m of lockText.matchAll(/@file:([^"'\s,)]+)/g)) if (!m[1]!.includes("..")) dirs.add(m[1]!.replace(/^\.\//, "").replace(/\/+$/, ""));
  return [...dirs].sort();
}

function git(repo: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: String(r.stdout ?? "") };
}

function keyMatches(file: string, depsKey: string[] | undefined): boolean {
  if (depsKey?.length) return depsKey.some((g) => (/[*?[{]/.test(g) ? new Bun.Glob(g).match(file) : file === g));
  return [...LOCKFILES, "package.json"].includes(file) || file.startsWith("patches/");
}

/** The first changed path that makes an install on `from` stale on `to`, or undefined when none does. Throws when git cannot compare them. */
export function depsChangedBetween(repo: string, from: string, to: string, depsKey?: string[]): string | undefined {
  const diff = git(repo, ["diff", "--name-only", "--no-renames", from, to]);
  if (!diff.ok) throw new Error(`git diff ${from} ${to} failed in ${repo}`);
  const changed = diff.out.split("\n").filter(Boolean);
  const hit = changed.find((f) => keyMatches(f, depsKey));
  if (hit) return hit;
  const dirs = new Set<string>();
  for (const rev of [from, to]) {
    for (const lock of LOCKFILES) {
      if (lock.endsWith(".lockb")) continue;
      const text = git(repo, ["show", `${rev}:${lock}`]);
      if (text.ok) for (const d of fileDepDirs(text.out)) dirs.add(d);
    }
  }
  return changed.find((f) => [...dirs].some((d) => f.startsWith(`${d}/`)));
}

export type ReinstallResult =
  | { ran: false; why: "no install step" | "unchanged" }
  | { ran: true; changed?: string; log: string };

/**
 * Run the manifest's install commands (`[setup] install`) in `tree`, and only
 * those: no copies, ports, generate or migrate. With `since`, only when what an
 * install reads changed between that commit and HEAD. Throws SetupError when an
 * install command fails, and Error when git cannot compare the commits.
 */
export async function reinstallWorkspace(tree: string, opts: { since?: string; stream?: NodeJS.WritableStream | null } = {}): Promise<ReinstallResult> {
  const manifest = resolveManifest(tree);
  if (!manifest.setup.install.length) return { ran: false, why: "no install step" };
  const changed = opts.since ? depsChangedBetween(tree, opts.since, "HEAD", manifest.run?.depsKey) : undefined;
  if (opts.since && !changed) return { ran: false, why: "unchanged" };
  const r = await runSetup(manifest, tree, { skipPhases: ["generate", "migrate"], stream: opts.stream });
  return { ran: true, ...(changed ? { changed } : {}), log: r.logPath };
}

/** `cast ws install [--since <rev>]` in `tree`: says what it did, and returns 0, or 1 when the install or the comparison failed. */
export async function runWsInstall(tree: string, since?: string): Promise<number> {
  try {
    // The install streams to stderr, so stdout carries only the verdict line.
    const r = await reinstallWorkspace(tree, { since, stream: process.stderr });
    if (!r.ran) console.log(r.why === "unchanged" ? `unchanged: nothing an install reads changed since ${since}` : "no install step in the workspace manifest; nothing to run");
    else console.log(`installed${r.changed ? ` (${r.changed} changed since ${since})` : ""}; log ${r.log}`);
    return 0;
  } catch (err) {
    console.error(`install failed: ${(err as Error).message}`);
    return 1;
  }
}
