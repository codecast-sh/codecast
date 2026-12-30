import type { Exec } from "../lineMerge.js";

/** Every uncommitted path in the tree, staged, unstaged or untracked, with a hash of what it holds now (empty when
 *  it is gone): two readings differ exactly where something wrote between them. */
export function uncommittedContents(exec: Exec, at: string): Map<string, string> {
  const entries = exec("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], at).stdout.split("\0");
  const out = new Map<string, string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    out.set(entry.slice(3), "");
    if (entry[0] === "R" || entry[0] === "C") out.set(entries[++i], "");
  }
  for (const f of out.keys()) out.set(f, exec("git", ["hash-object", "--", f], at).stdout.trim());
  return out;
}
