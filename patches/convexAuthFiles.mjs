// Shared by the @convex-dev/auth patch scripts in this directory.

import { existsSync, globSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function copies(rel) {
  // Every copy in the tree, not just the root one. bun gives each workspace
  // package its own node_modules entry, and a test resolves the package from
  // ITS package (packages/web), so a patch applied only at the root can be
  // invisible to the file that reads it. Resolving each path to its real
  // location collapses the symlinks, so a shared copy is patched once.
  const roots = [
    "node_modules/@convex-dev/auth",
    ...globSync("node_modules/.bun/@convex-dev+auth@*/node_modules/@convex-dev/auth"),
    ...globSync("packages/*/node_modules/@convex-dev/auth"),
    ...globSync("packages/*/node_modules/.bun/@convex-dev+auth@*/node_modules/@convex-dev/auth"),
  ];
  const seen = new Set();
  const out = [];
  for (const root of roots) {
    const p = join(root, rel);
    if (!existsSync(p)) continue;
    const key = realpathSync(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/**
 * Give `file` new contents as a new file renamed over it, never by writing into it: an installed file can have
 * further names outside this checkout (hard links), and a write would change those too. A symlink on the way stays one.
 */
export function replaceFile(file, contents) {
  const real = realpathSync(file);
  const next = join(dirname(real), `.${basename(real)}.${process.pid}.tmp`);
  try {
    writeFileSync(next, contents, { mode: statSync(real).mode });
    renameSync(next, real);
  } finally {
    rmSync(next, { force: true });
  }
}

/** Every patch here changes files through this: `fn` gives the new text, or the same text for nothing to do. */
export const rewriter = (tag) => (file, fn) => {
  if (!existsSync(file)) return;
  const before = readFileSync(file, "utf8");
  const after = fn(before);
  if (after === before) return;
  replaceFile(file, after);
  console.log(`[${tag}] Patched ${file}`);
};
