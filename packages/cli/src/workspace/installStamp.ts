/**
 * What a tree's last install read, kept beside the checkout so a later refresh of it (a change run's worktree reset
 * onto a newer main: flowChange.ts) installs again only when that moved (ct-114952, a run on a base that added
 * jpeg-js failing Check with "Cannot find module").
 *
 * The key is a hash of the install commands and the files an install reads, as the tree holds them on disk: the
 * workspace's `[run] deps_key` globs, or by default the lockfiles, the root package.json and patches/; plus the git
 * tree of every `file:` folder a lockfile names, since the lockfile records only its path. It is the rule
 * run/runnerSlots.ts `depsKeyFor` keys warm dependency trees by, and reinstall.ts `depsChangedBetween` compares two
 * commits by. runnerSlots.ts ships to hosts as its own source and can import nothing, so it keeps its own copy:
 * change both together.
 *
 * The stamp lives in the tree's own git dir (`.git/worktrees/<name>/codecast/install-key` for a linked worktree), so
 * it is never a file of the change, and goes with the worktree.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "../proc.js";

export const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];

/** The repo-relative folders a lockfile's `file:` dependencies point at (none outside the repo). */
export function fileDepDirs(lockText: string): string[] {
  const dirs = new Set<string>();
  for (const m of lockText.matchAll(/@file:([^"'\s,)]+)/g)) if (!m[1]!.includes("..")) dirs.add(m[1]!.replace(/^\.\//, "").replace(/\/+$/, ""));
  return [...dirs].sort();
}

/** Whether a repo-relative path is one an install reads. */
export function readByInstall(file: string, depsKey: string[] | undefined): boolean {
  if (depsKey?.length) return depsKey.some((g) => (/[*?[{]/.test(g) ? new Bun.Glob(g).match(file) : file === g));
  return [...LOCKFILES, "package.json"].includes(file) || file.startsWith("patches/");
}

function git(tree: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", ["-C", tree, ...args], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: String(r.stdout ?? "").trim() };
}

/** The key of what an install in `tree` reads now, under these install commands. */
export function installKey(tree: string, install: string[], depsKey?: string[]): string {
  const files = new Set<string>();
  if (depsKey?.length) {
    for (const g of depsKey) {
      if (!/[*?[{]/.test(g)) { if (fs.existsSync(path.join(tree, g))) files.add(g); continue; }
      for (const f of new Bun.Glob(g).scanSync({ cwd: tree, dot: true, onlyFiles: true })) if (!f.split("/").includes("node_modules")) files.add(f);
    }
  } else {
    for (const f of [...LOCKFILES, "package.json"]) if (fs.existsSync(path.join(tree, f))) files.add(f);
    if (fs.existsSync(path.join(tree, "patches"))) for (const f of new Bun.Glob("patches/**").scanSync({ cwd: tree, dot: true, onlyFiles: true })) files.add(f);
  }
  const h = crypto.createHash("sha256");
  h.update(`${install.join("\n")}\n`);
  for (const f of [...files].sort()) { h.update(`${f}\0`); h.update(fs.readFileSync(path.join(tree, f))); h.update("\0"); }
  const local = new Set<string>();
  for (const f of LOCKFILES) {
    const p = path.join(tree, f);
    if (f.endsWith(".lockb") || !fs.existsSync(p)) continue;
    for (const d of fileDepDirs(fs.readFileSync(p, "utf-8"))) local.add(d);
  }
  for (const dir of [...local].sort()) h.update(`file:${dir}=${git(tree, ["rev-parse", `HEAD:${dir}`]).out}\n`);
  return h.digest("hex").slice(0, 24);
}

/** The stamp's path in `tree`'s own git dir, or null when `tree` is not a git checkout. */
function stampPath(tree: string): string | null {
  const dir = git(tree, ["rev-parse", "--absolute-git-dir"]);
  return dir.ok && dir.out ? path.join(dir.out, "codecast", "install-key") : null;
}

/** The key the tree's last completed install recorded, or null when none did. */
export function readInstallStamp(tree: string): string | null {
  const p = stampPath(tree);
  if (!p) return null;
  try { return fs.readFileSync(p, "utf-8").trim() || null; } catch { return null; }
}

/** Forget the tree's last completed install, before one that may not finish: a tree whose install failed or was killed
 *  part way then reads as one that has none. */
export function dropInstallStamp(tree: string): void {
  const p = stampPath(tree);
  if (p) fs.rmSync(p, { force: true });
}

/** Record that an install just completed in `tree` with these commands. Best effort: a tree that cannot hold the
 *  stamp installs again at its next refresh, which is only slower. */
export function writeInstallStamp(tree: string, install: string[], depsKey?: string[]): void {
  try {
    const p = stampPath(tree);
    if (!p) return;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `${installKey(tree, install, depsKey)}\n`);
  } catch {}
}
