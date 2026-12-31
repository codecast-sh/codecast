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
 * by, and installStamp.ts keys a tree's last install by. runnerSlots.ts ships
 * to hosts as its own source and can import nothing, so it keeps its own copy:
 * change both together.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import { git as gitWrite } from "../wipSnapshot.js";
import { requireOwnCheckout } from "../worktreeLegacy.js";
import { resolveManifest } from "./resolver.js";
import { fileDepDirs, installKey, LOCKFILES, readByInstall, readInstallStamp, writeInstallStamp } from "./installStamp.js";
import { runSetup } from "./setup.js";

export { LOCKFILES, fileDepDirs };

function git(repo: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: String(r.stdout ?? "") };
}

/** The first changed path that makes an install on `from` stale on `to`, or undefined when none does. Throws when git cannot compare them. */
export function depsChangedBetween(repo: string, from: string, to: string, depsKey?: string[]): string | undefined {
  const diff = git(repo, ["diff", "--name-only", "--no-renames", from, to]);
  if (!diff.ok) throw new Error(`git diff ${from} ${to} failed in ${repo}`);
  const changed = diff.out.split("\n").filter(Boolean);
  const hit = changed.find((f) => readByInstall(f, depsKey));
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

export type StaleInstallResult =
  | { ran: false; why: "no install step" | "unchanged" }
  | { ran: true; why: string; log: string }
  | { ran: false; why: "install failed"; error: string };

/**
 * Run the manifest's install step in `tree` when what an install reads differs from what its last completed install
 * read (installStamp.ts), so a tree a refresh moved onto a newer base (a change run's worktree reset onto main) has the
 * dependencies that base needs, and an unchanged one costs a hash. A tree whose last install left no record (made
 * before the stamp existed, or by a warm slot) is judged by what changed between `from`, the commit it stood on
 * before the refresh, and HEAD, and the key it holds now is recorded when nothing did. Never throws: an install that
 * fails is returned for the caller to say, and the station that needs the dependencies fails on them.
 */
export async function reinstallIfStale(tree: string, from?: string): Promise<StaleInstallResult> {
  try {
    const manifest = resolveManifest(tree);
    const install = manifest.setup.install;
    if (!install.length) return { ran: false, why: "no install step" };
    const depsKey = manifest.run?.depsKey;
    const last = readInstallStamp(tree);
    let why: string;
    if (last) {
      if (last === installKey(tree, install, depsKey)) return { ran: false, why: "unchanged" };
      why = "what an install reads changed since the last install";
    } else {
      const changed = from ? depsChangedBetween(tree, from, "HEAD", depsKey) : undefined;
      if (!changed) {
        writeInstallStamp(tree, install, depsKey);
        return { ran: false, why: "unchanged" };
      }
      why = `${changed} changed since ${from!.slice(0, 10)}`;
    }
    const r = await runSetup(manifest, tree, { skipPhases: ["generate", "migrate"], stream: null });
    return { ran: true, why, log: r.logPath };
  } catch (err) {
    return { ran: false, why: "install failed", error: (err as Error).message };
  }
}

/**
 * Reset a tree to `tip` (a change run's worktree: flowChange.ts putChangeInWorktree and refreezeSessionChange), then
 * install again when what an install reads moved, said on stderr. The new tip can sit on a main that added a
 * dependency: ct-114906 failed Check and Local CI on "Cannot find module 'jpeg-js'". Throws only when the reset fails,
 * with git's words, or when `tree` is no checkout of its own; a failed install is said and left to the station that needs the dependencies.
 */
export async function resetAndReinstall(tree: string, tip: string): Promise<void> {
  requireOwnCheckout(tree);
  const was = git(tree, ["rev-parse", "HEAD"]);
  await gitWrite(tree, ["reset", "--quiet", "--hard", tip]);
  const r = await reinstallIfStale(tree, was.ok ? was.out.trim() : undefined);
  if (r.ran) console.error(`Installed dependencies again in ${tree} (${r.why}); log ${r.log}`);
  else if (r.why === "install failed") console.error(`Installing dependencies again in ${tree} failed: ${r.error}`);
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

/**
 * The first `file:` dependency in bun.lock whose installed copy differs from its folder in `tree` (or has none), said in
 * a few words, or null when every copy matches. bun keeps the copy it made under node_modules/.bun and never refreshes it
 * when the folder changes under the same path, so a tree moved to another commit can run an older package
 * (.codecast/workspace.toml's install purges them for that reason). Local CI's refresh_packages makes the same check.
 */
export function staleFileDepCopy(tree: string): string | null {
  const lock = path.join(tree, "bun.lock");
  if (!fs.existsSync(lock)) return null;
  const deps = new Set([...fs.readFileSync(lock, "utf-8").matchAll(/"([^" ]+)@file:([^"]+)"/g)].map((m) => `${m[1]}\0${m[2]}`));
  for (const dep of deps) {
    const [name, dir] = dep.split("\0") as [string, string];
    const store = path.join(tree, "node_modules", ".bun");
    const prefix = `${name.replace(/\//g, "+")}@file+`;
    const copies = fs.existsSync(store) ? fs.readdirSync(store).filter((e) => e.startsWith(prefix)).map((e) => path.join(store, e, "node_modules", name)).filter((c) => fs.existsSync(c)) : [];
    if (!copies.length) return `no installed copy of ${name}`;
    for (const copy of copies) {
      const same = spawnSync("diff", ["-rq", "-x", "node_modules", path.join(tree, dir), copy], { encoding: "utf-8" });
      if (same.status !== 0) return `the installed copy of ${name} differs from ${dir}`;
    }
  }
  return null;
}
