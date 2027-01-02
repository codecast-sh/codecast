/**
 * Gitignored file copier.
 *
 * Copies files (typically .env-family and credentials) from the main worktree
 * to a new workspace. Patterns come from manifest.setup.copy, which has
 * already absorbed .wt-setup-files via the detection step — so we just walk
 * the resolved list.
 *
 * Behavior:
 *   - Missing source files are skipped with a warning, not an error. The
 *     manifest may list optional files (e.g., `.env.local`) that not every
 *     developer has.
 *   - Existing target files are preserved by default — never overwrite a
 *     user's local edits. Pass `overwrite: true` to force replacement.
 *   - Directories are copied recursively.
 *   - Symlinks are followed (we copy the target, not the link) to keep the
 *     workspace self-contained.
 *   - On macOS the bytes are cloned, not written: APFS gives every worktree a
 *     copy-on-write view of the same blocks, so a credential directory costs
 *     nothing to duplicate. Other filesystems fall back to a plain copy.
 *   - Settings the project lists in .codecast/leave-out are not in the copy (leftOut.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { HeldBack, leftOutNames, trimmedCopy } from "./leftOut.js";
import { starterFilter, startersAtHand } from "./starter.js";
import type { WorkspaceManifest } from "./types.js";

export interface CopyOptions {
  /** When true, overwrites files already present at the destination. */
  overwrite?: boolean;
  /** Logger used for skip/warn messages. Defaults to console.warn. */
  log?: (msg: string) => void;
  /** Platform to copy for. Defaults to the running one; tests override it. */
  platform?: NodeJS.Platform;
}

/**
 * The copyFile mode for a platform: a copy-on-write clone on macOS, a plain
 * copy everywhere else.
 *
 * COPYFILE_FICLONE asks for a reflink and silently writes bytes when the
 * filesystem has none, so it is safe on a non-APFS Mac volume too.
 */
export function copyFileMode(platform: NodeJS.Platform = process.platform): number {
  return platform === "darwin" ? fs.constants.COPYFILE_FICLONE : 0;
}

export interface CopyResult {
  copied: string[];
  skippedMissing: string[];
  skippedExisting: string[];
  /** Files not copied for the project's leave-out list, each with why. */
  held: HeldBack[];
  /** Starter paths, or links leading to one: never copied ([setup.starter], starter.ts). */
  skippedStarter: string[];
}

/** Copy files declared in manifest.setup.copy from one worktree to another. */
export function copyFiles(
  manifest: WorkspaceManifest,
  fromRoot: string,
  toWorktree: string,
  opts: CopyOptions = {},
): CopyResult {
  const log = opts.log ?? ((m: string) => console.warn(`[workspace.copy] ${m}`));
  const result: CopyResult = {
    copied: [],
    skippedMissing: [],
    skippedExisting: [],
    held: [],
    skippedStarter: [],
  };
  if (!manifest.setup.copy.length) return result;
  // Applied again here, whatever list the manifest carries (a record saved before the table existed included):
  // a starter path any manifest at hand names is never copied, nor a link that leads to one's file.
  const isStarter = starterFilter(fromRoot, startersAtHand([fromRoot, toWorktree], [manifest]));
  const keep = isStarter && ((abs: string): boolean => {
    if (!isStarter(abs)) return true;
    result.skippedStarter.push(path.relative(fromRoot, abs));
    return false;
  });

  const names = leftOutNames(fromRoot);
  for (const pattern of manifest.setup.copy) {
    const src = path.join(fromRoot, pattern);
    const dest = path.join(toWorktree, pattern);

    if (isStarter?.(src)) {
      result.skippedStarter.push(pattern);
      continue;
    }

    if (!fs.existsSync(src)) {
      result.skippedMissing.push(pattern);
      log(`source not found, skipping: ${pattern}`);
      continue;
    }

    if (fs.existsSync(dest) && !opts.overwrite) {
      result.skippedExisting.push(pattern);
      continue;
    }

    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      copySetupEntry(src, dest, pattern, names, copyFileMode(opts.platform), (held) => { result.held.push(held); log(held.message); }, keep);
      result.copied.push(pattern);
    } catch (err) {
      // Don't fail the whole copy on one bad file — log and continue. The
      // contract validator will catch missing-required-files downstream.
      const msg = err instanceof Error ? err.message : String(err);
      log(`failed to copy ${pattern}: ${msg}`);
    }
  }

  return result;
}

/** Copy one setup file or folder without the settings in `names`. A file they cannot be taken out of goes to `hold` and is not copied; one in a folder that `keep` refuses stays out. */
export function copySetupEntry(src: string, dest: string, rel: string, names: readonly string[], mode: number, hold: (held: HeldBack) => void, keep?: (src: string) => boolean): void {
  const stat = fs.statSync(src);
  if (!stat.isDirectory()) {
    let trimmed: Buffer | null;
    try { trimmed = trimmedCopy(src, rel, names); } catch (err) {
      if (!(err instanceof HeldBack)) throw err;
      return hold(err);
    }
    // copyFileSync follows symlinks by default — good for portability.
    if (trimmed) writeCopy(dest, trimmed, stat.mode & 0o777);
    else copyFileCloning(src, dest, mode);
    return;
  }
  if (!names.length) return copyDirRecursive(src, dest, mode, keep);
  // File by file, so a listed setting never lands even for a moment. A link is followed: kept as one it would lead back to the whole file.
  const real = fs.realpathSync(src);
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const from = path.join(src, name);
    if (keep && !keep(from)) continue;
    const target = fs.statSync(from, { throwIfNoEntry: false });
    if (!target || (!target.isDirectory() && !target.isFile())) continue;
    if (target.isDirectory() && `${real}${path.sep}`.startsWith(`${fs.realpathSync(from)}${path.sep}`)) continue;
    copySetupEntry(from, path.join(dest, name), `${rel}/${name}`, names, mode, hold, keep);
  }
}

/** Write a trimmed copy whole or not at all, with the source's permissions. */
function writeCopy(dest: string, bytes: Buffer, mode: number): void {
  const part = `${dest}.cast-copy-${process.pid}`;
  try {
    fs.writeFileSync(part, bytes, { mode });
    fs.chmodSync(part, mode);
    fs.renameSync(part, dest);
  } finally {
    fs.rmSync(part, { force: true });
  }
}

/**
 * Copy one file, cloning its blocks when the platform offers it.
 *
 * Why the retry: a clone can be refused for reasons a plain copy survives (a
 * source and destination on different volumes, a filesystem that reports the
 * flag but rejects the operation), and a copied credential file is always
 * better than a missing one.
 */
function copyFileCloning(src: string, dest: string, mode: number): void {
  try {
    fs.copyFileSync(src, dest, mode);
  } catch (err) {
    if (mode === 0) throw err;
    fs.copyFileSync(src, dest, 0);
  }
}

/**
 * Recursive directory copy, links kept as links.
 */
function copyDirRecursive(src: string, dest: string, mode = 0, keep?: (src: string) => boolean): void {
  const opts = { recursive: true, dereference: false, mode, ...(keep ? { filter: keep } : {}) };
  try {
    fs.cpSync(src, dest, opts);
  } catch (err) {
    if (mode === 0) throw err;
    // Clone refused — take the plain copy, same as the single-file path.
    fs.cpSync(src, dest, { ...opts, mode: 0 });
  }
}
