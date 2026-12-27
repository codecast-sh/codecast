/** What the mirror carries of a project keeps to that project's leave-out list (workspace/leftOut.ts), whichever walk found the file. */

import * as path from "node:path";
import { promisify } from "node:util";
import { execFile } from "../../proc.js";
import { HeldBack, leftOutNames, withoutNames } from "../../workspace/leftOut.js";

/**
 * What the bundle may hold of an entry: every one passes here by where it lands, so no walk goes around a list. `projects` pairs
 * a project's folder here with its path on the host. Git carries a tracked file whole, so only an untracked one is trimmed.
 * A list that cannot be read holds back that project's own files, not everybody's mirror: their paths go to `held`, and the host keeps what it has.
 */
export async function projectTrim(projects: ReadonlyArray<{ root: string; target: string }>, warnings: string[], held: string[]): Promise<<E extends { path: string; bytes: Buffer }>(entry: E) => E | null> {
  const lists = new Map<string, { names: string[] | null; tracked: Set<string> }>();
  for (const root of new Set(projects.map((p) => p.root))) {
    let names: string[] | null;
    try { names = leftOutNames(root); } catch (err) { names = null; warnings.push(`setup files of ${root} stay on this machine: ${err instanceof Error ? err.message : String(err)}`); }
    if (names && !names.length) continue;
    const listed = await promisify(execFile)("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).then((r) => r.stdout, () => "");
    lists.set(root, { names, tracked: new Set(listed.split("\0")) });
  }
  const deepestFirst = [...projects].sort((a, b) => b.target.length - a.target.length);
  return (entry) => {
    const project = lists.size ? deepestFirst.find((p) => entry.path.startsWith(`${p.target}/`)) : undefined;
    const list = project && lists.get(project.root);
    if (!list) return entry;
    const rel = entry.path.slice(project.target.length + 1);
    if (list.tracked.has(rel)) return entry;
    if (list.names) {
      const { bytes, held: why } = withoutNames(rel, entry.bytes, list.names);
      if (why === undefined) return { ...entry, bytes };
      warnings.push(new HeldBack(path.join(project.root, rel), why).message);
    }
    held.push(entry.path);
    return null;
  };
}
