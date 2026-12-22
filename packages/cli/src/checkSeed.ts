/**
 * A new worktree's first typecheck pass, started from a pass another checkout of the repository already finished.
 * Split out of check.ts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { buildInfoPath, mainCheckoutOf, noSeedPath, watchDir } from "./check.js";
import { otherCheckouts } from "./checkAffected.js";
import { tscFileVersion } from "./tscFileVersion.js";

/**
 * Re-home another tree's tsc build info onto this tree. tsc records every
 * file of the program by its path relative to the build info, and reuses a
 * file's check only when the path and the content hash both match. A file
 * of the donor tree maps to the same relative path here, except one this
 * tree reaches through a symlink back into the donor (the shared
 * node_modules a worktree links to): that stays the donor's path, which is
 * where tsc resolves it from here too. Content tsc finds changed is checked
 * again, so a stale or wrong mapping costs time, never a missed error.
 */
export function rebaseBuildInfo(text: string, from: { root: string; dir: string }, to: { root: string; dir: string }): string | null {
  let info: { fileNames?: unknown };
  try {
    info = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(info.fileNames)) return null;
  const real = (p: string): string | null => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  };
  info.fileNames = info.fileNames.map((name) => {
    if (typeof name !== "string") return name;
    const donorFile = path.resolve(from.dir, name);
    const rel = path.relative(from.root, donorFile);
    let target = donorFile;
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      const here = path.join(to.root, rel);
      const shared = real(here);
      target = shared !== null && shared === real(donorFile) && here !== shared ? donorFile : here;
    }
    return path.relative(to.dir, target);
  });
  return JSON.stringify(info);
}

/** How many checkouts' passes a seed is chosen among, the main checkout's aside: the freshest, since each is megabytes of JSON. */
const SEED_DONORS = 4;

/**
 * How many files of a re-homed build info tsc could take as already checked in the tree whose state is in `dir`: there
 * at this path (not through a linked node_modules) and unchanged since that pass. Counted rather than the files to check
 * again, since what a pass never held is missing from that count: one over a tree with no packages installed has nothing
 * to check again and saves nothing. A package's files are taken as unchanged where they exist, since bun names a
 * package's folder by its version. None when another TypeScript wrote it: tsc discards that whole.
 */
function reusableFiles(rebased: string, dir: string, tsVersion: string | null, versionOf: (file: string) => string | null): number {
  const info = JSON.parse(rebased) as { fileNames: string[]; fileInfos?: Array<string | { version?: string }>; version?: string };
  if (tsVersion && info.version !== tsVersion) return 0;
  return info.fileNames.filter((name, i) => {
    const was = info.fileInfos?.[i];
    const now = versionOf(path.resolve(dir, name));
    return now !== null && (now === "" || now === (typeof was === "string" ? was : was?.version));
  }).length;
}

/** The version of the TypeScript a tsc binary runs, from the package it links into; null when it cannot be read. */
function tscVersion(tsc: string | null): string | null {
  if (!tsc) return null;
  try {
    return (JSON.parse(fs.readFileSync(path.join(path.dirname(fs.realpathSync(tsc)), "../package.json"), "utf-8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

/** A file's version as tsc records it, each read once; "" for a package's file, null for one tsc would not find at this path. */
function versionReader(): (file: string) => string | null {
  const seen = new Map<string, string | null>();
  const read = (file: string): string | null => {
    try {
      // Case aside: tsc writes lowercased paths on a case-insensitive disk.
      if (fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase()) return null;
      return file.includes("/node_modules/") ? "" : tscFileVersion(fs.readFileSync(file));
    } catch {
      return null;
    }
  };
  return (file) => {
    if (!seen.has(file)) seen.set(file, read(file));
    return seen.get(file)!;
  };
}

/**
 * A worktree's first watcher starts from another checkout's last pass instead of from nothing, so tsc re-checks the
 * files that differ and their dependents and trusts the rest. A fleet of worktrees each building a 2 to 6 GB program
 * cold is what swapped this machine for a night (2026-10-02). The pass is the one tsc can
 * reuse most files of here: the main checkout's alone was often days old or missing, since nothing refreshes it, and a
 * seed 5 days old saved nothing (evals 84 s, 82 s cold, 8 s from a worktree's fresh pass; ct-113748, Dec 21). Returns
 * the checkout it came from. `tsc` is the binary the watcher will run. Best effort: any failure leaves a cold build.
 */
export function seedBuildInfo(root: string, project: string, tsc: string | null = null): string | null {
  const dir = watchDir(root, project);
  if (fs.existsSync(noSeedPath(dir))) {
    fs.rmSync(noSeedPath(dir), { force: true });
    return null;
  }
  if (fs.existsSync(buildInfoPath(dir))) return null;
  const main = mainCheckoutOf(root);
  if (!main) return null;
  const donors = [main, ...otherCheckouts(root).filter((t) => path.resolve(t) !== path.resolve(main))].flatMap((tree, i) => {
    try {
      return [{ tree, i, at: fs.statSync(buildInfoPath(watchDir(tree, project))).mtimeMs }];
    } catch {
      return [];
    }
  });
  const chosen = [...donors.filter((d) => d.i === 0), ...donors.filter((d) => d.i > 0).sort((a, b) => b.at - a.at).slice(0, SEED_DONORS)];
  const versionOf = versionReader();
  const tsVersion = tscVersion(tsc);
  let best: { tree: string; text: string; reusable: number } | null = null;
  for (const { tree } of chosen) {
    try {
      const from = { root: tree, dir: watchDir(tree, project) };
      const text = rebaseBuildInfo(fs.readFileSync(buildInfoPath(from.dir), "utf-8"), from, { root, dir });
      if (!text) continue;
      const reusable = reusableFiles(text, dir, tsVersion, versionOf);
      if (reusable > (best?.reusable ?? 0)) best = { tree, text, reusable };
    } catch {
      // Replaced or removed while it was read: the next one may do.
    }
  }
  if (!best) return null;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(buildInfoPath(dir), best.text);
  return best.tree;
}
