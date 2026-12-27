/**
 * Files only one machine has, which a move's landing there would delete or
 * overwrite. Git guards an untracked file but replaces an ignored one, and no
 * snapshot holds it, so nothing else notices. A landing that finds one stops
 * before it writes. What a machine rebuilds itself (SYNC_REBUILT_DIRS) may go.
 */

import { SYNC_REBUILT_DIRS } from "../cloud/syncSide.js";
import { execFileSync } from "../proc.js";
import { shq } from "../shq.js";

/** What a landing adds: its files, and the folders they need that were not there. */
export interface Added { files: Set<string>; folders: Set<string> }

/** `raw` is `git diff-tree -r -t -z --no-renames --diff-filter=A <from> <to>`. */
export function parseAdded(raw: string): Added {
  const added: Added = { files: new Set(), folders: new Set() };
  const parts = raw.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) (parts[i]!.split(" ")[1] === "040000" ? added.folders : added.files).add(parts[i + 1]!);
  return added;
}

export const ADDED_ARGS = ["diff-tree", "-r", "-t", "-z", "--no-renames", "--diff-filter=A"] as const;

/**
 * Of `untracked` (paths git does not track; a nested repository ends in "/"),
 * those an added file or folder would replace: `same` sit at an added file's
 * own path, so equal contents lose nothing; `lost` go whatever they hold.
 */
export function inTheWay(added: Added, untracked: readonly string[]): { same: string[]; lost: string[] } {
  // Read here, never as the module loads: syncSide, session-move and this file import each other.
  const rebuilt = new Set(SYNC_REBUILT_DIRS);
  const same: string[] = [], lost: string[] = [];
  for (const file of untracked) {
    const rel = file.replace(/\/$/, "");
    if (added.files.has(rel)) { (file === rel ? same : lost).push(rel); continue; }
    if (added.folders.has(rel)) { if (file === rel) lost.push(rel); continue; }
    const parts = rel.split("/");
    for (let i = parts.length - 1; i > 0; i--) {
      if (!added.files.has(parts.slice(0, i).join("/"))) continue;
      if (!parts.slice(i).some((p) => rebuilt.has(p) || p === ".DS_Store")) lost.push(rel);
      break;
    }
  }
  return { same, lost };
}

export const onlyThereReason = (file: string, where: string) =>
  `${file} is only on ${where}, where git does not track it, and this move would replace it; rename it or move it out of the way there, nothing was moved`;

/** A file only the host has that taking its checkout from tree `from` to tree `to` would replace, or null. Both trees are in `localRoot`; `ssh` is what comes before the command. */
export function keptOnHost(ssh: string[], localRoot: string, remotePath: string, from: string, to: string): string | null {
  const run = (cmd: string, args: string[], input?: string[]) => execFileSync(cmd, args, { ...(input ? { input: input.join("\0") + "\0" } : {}), encoding: "utf-8", env: process.env, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
  // The paths go over stdin: a landing can add more than a command line holds.
  const there = (script: string, paths: string[]) => run("ssh", [...ssh, `cd ${shq(remotePath)} && ${script}`], paths);
  const added = parseAdded(run("git", ["-C", localRoot, ...ADDED_ARGS, from, to]));
  const paths = [...added.files, ...added.folders];
  if (!paths.length) return null;
  const untracked = there(`t=$(mktemp -d) && (export GIT_INDEX_FILE="$t/index"; git read-tree ${shq(from)} && xargs -0 git --literal-pathspecs ls-files -z --others --); s=$?; rm -rf "$t"; [ $s = 0 ]`, paths).split("\0").filter(Boolean);
  const { same, lost } = inTheWay(added, untracked);
  if (lost.length || !same.length) return lost[0] ?? null;
  const hashes = there("xargs -0 git hash-object --no-filters --", same).trim().split("\n");
  return same.find((rel, i) => hashes[i] !== run("git", ["-C", localRoot, "rev-parse", `${to}:${rel}`]).trim()) ?? null;
}
