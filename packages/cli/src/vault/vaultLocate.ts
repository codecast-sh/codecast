// Which vault a linked path opens in. Its own module because only the daemon's
// file server asks: the registry beside it is on every cast command's boot graph.

import * as fs from "fs";
import * as path from "path";
import { isVaultIgnoredPath, type VaultFileEntry, type VaultInfo } from "@codecast/shared/contracts";
import { addVault, findVault, listVaults } from "./vaultRegistry.js";
import { isVaultPathRepoIgnored, resolveVaultPath } from "./vaultScope.js";

/** The vault that holds a local path, and the path's vault-relative form. */
export interface VaultLocation {
  vault: VaultInfo;
  rel: string;
  entry?: VaultFileEntry;
}

/**
 * The vault for a file or directory someone linked to — a path in a
 * conversation, a `cast files open` argument — and never "no vault contains
 * that". The machine that has the file is the machine answering, so refusing
 * to show it was the wrong shape: the only honest failure is a path that does
 * not exist.
 *
 * Containment first: a registered or discovered vault whose root is the
 * longest prefix wins, and resolving a discovered one registers it exactly as
 * addressing it by id would. A path no vault holds gets one: the git checkout
 * it sits in when there is one (the same root discovery would have offered),
 * otherwise the directory the path is in. A file the holding vault can never
 * serve still opens: one reached through a symlink from where it really is, and
 * one under node_modules or .git from the package or folder there that holds
 * it. Registration goes through addVault,
 * so it is the row `cast files add <dir>` would have written and `cast files rm`
 * removes it the same way.
 */
export function locateVault(configDir: string, localPath: string): VaultLocation | null {
  const abs = path.resolve(localPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return null;
  }
  const relTo = (root: string): string => (abs === root ? "" : path.relative(root, abs).split(path.sep).join("/"));
  // The row a scan would give this path, so the browser can open it even when
  // the scan leaves it out. Only for a path the file route would serve.
  const located = (vault: VaultInfo): VaultLocation => {
    const rel = relTo(vault.root);
    if (rel && !resolveVaultPath(vault.root, rel, { allowIgnored: true })) {
      const root = isVaultIgnoredPath(rel) ? unservedRoot(vault.root, rel, stat.isDirectory()) : null;
      if (root) return located(addVault(configDir, root));
      const real = fs.realpathSync(abs);
      // Moved by a symlink inside the vault, not by one above it (/tmp).
      const inPlace = path.join(fs.realpathSync(vault.root), rel);
      return (real !== abs && real !== inPlace && locateVault(configDir, real)) || { vault, rel };
    }
    if (!rel) return { vault, rel };
    const ignored = isVaultPathRepoIgnored(vault.root, rel);
    const entry: VaultFileEntry = stat.isDirectory()
      ? { path: rel, mtime: Math.round(stat.mtimeMs), size: 0, dir: true }
      : { path: rel, mtime: Math.round(stat.mtimeMs), size: stat.size };
    return { vault, rel, entry: ignored ? { ...entry, ignored: true } : entry };
  };

  let best: VaultInfo | null = null;
  for (const v of listVaults(configDir)) {
    const root = v.root.replace(/\/$/, "");
    if (abs !== root && !abs.startsWith(root + path.sep)) continue;
    if (!best || root.length > best.root.length) best = v;
  }
  const dir = stat.isDirectory() ? abs : path.dirname(abs);
  if (best) {
    // A checkout inside a folder that is not one (a vault at /tmp or ~/src
    // holding tens of thousands of files) opens as its own vault: its git,
    // its language servers and a tree of its own size.
    const bestRoot = best.root.replace(/\/$/, "");
    if (!fs.existsSync(path.join(bestRoot, ".git"))) {
      const repo = gitRootAbove(dir, bestRoot);
      if (repo && repo !== bestRoot) return located(addVault(configDir, repo));
    }
    return located(findVault(configDir, best.id) ?? best);
  }

  const root = gitRootAbove(dir) ?? dir;
  // A vault at the filesystem root would scan the whole disk; nothing anyone
  // links to legitimately lives directly under it.
  if (root === path.parse(root).root) return null;
  return located(addVault(configDir, root));
}

/** The folder to open a path from when its vault never serves it: the package
 *  under the last `node_modules` (scope included), or the folder under `.git`,
 *  else that directory itself. Null when the ignored name is the file (a
 *  worktree's `.git`, a `.DS_Store`): no folder would serve it either. */
function unservedRoot(root: string, rel: string, isDir: boolean): string | null {
  const segs = rel.split("/");
  const at = segs.map((s) => isVaultIgnoredPath(s)).lastIndexOf(true);
  const dirs = isDir ? segs.length : segs.length - 1;
  if (at >= dirs) return null;
  const depth = segs[at + 1]?.startsWith("@") ? 2 : 1;
  return path.join(root, ...segs.slice(0, Math.min(at + 1 + depth, dirs)));
}

/** The nearest ancestor (inclusive) holding a `.git`, or null outside any
 *  checkout; with `stop`, none above it is looked at. */
function gitRootAbove(dir: string, stop?: string): string | null {
  let cur = dir;
  for (;;) {
    if (fs.existsSync(path.join(cur, ".git"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur || cur === stop) return null;
    cur = parent;
  }
}
