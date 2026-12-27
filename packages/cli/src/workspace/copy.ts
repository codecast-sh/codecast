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
 */

import { execSync } from "../proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { mainCheckoutOf } from "../mainCheckout.js";
import { isStarterPath, leadsToStarter, startersAtHand } from "./starter.js";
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
    skippedStarter: [],
  };
  // Applied again here, whatever list the manifest carries (a record saved before the table existed included):
  // a starter path any manifest at hand names is never copied, nor a link that leads to one's file.
  const starters = startersAtHand([fromRoot, toWorktree], [manifest]);
  const sourceRoots = [fromRoot, fs.existsSync(fromRoot) ? mainCheckoutOf(fromRoot) : null];
  const isStarter = (abs: string): boolean => {
    const rel = path.relative(fromRoot, abs).split(path.sep).join("/");
    return isStarterPath(rel, starters) || leadsToStarter(abs, sourceRoots, starters);
  };

  for (const pattern of manifest.setup.copy) {
    const src = path.join(fromRoot, pattern);
    const dest = path.join(toWorktree, pattern);

    if (isStarter(src)) {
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
      const mode = copyFileMode(opts.platform);
      const stat = fs.statSync(src);
      if (stat.isDirectory()) {
        copyDirRecursive(src, dest, mode, Object.keys(starters).length ? (p) => {
          if (!isStarter(p)) return true;
          result.skippedStarter.push(path.relative(fromRoot, p));
          return false;
        } : undefined);
      } else {
        // copyFileSync follows symlinks by default — good for portability.
        copyFileCloning(src, dest, mode);
      }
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
 * Recursive directory copy. Falls back to `cp -r` if the source is large or
 * contains symlinks that fs.cpSync can't handle.
 */
function copyDirRecursive(src: string, dest: string, mode = 0, keep?: (src: string) => boolean): void {
  if (typeof fs.cpSync !== "function") {
    // Older Node: shell out, unless some paths must be left out, which cp cannot do.
    if (keep) throw new Error("this runtime cannot copy a folder while leaving starter paths out");
    execSync(`cp -R ${JSON.stringify(src)} ${JSON.stringify(dest)}`, { stdio: "ignore" });
    return;
  }
  const opts = { recursive: true, dereference: false, mode, ...(keep ? { filter: keep } : {}) };
  try {
    fs.cpSync(src, dest, opts);
  } catch (err) {
    if (mode === 0) throw err;
    // Clone refused — take the plain copy, same as the single-file path.
    fs.cpSync(src, dest, { ...opts, mode: 0 });
  }
}
