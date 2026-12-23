/** What git and the disk say about the files of a checkout the mirror writes into. */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { execFile } from "../../proc.js";

const execFileAsync = promisify(execFile);

/** Whether a folder between the project root and `rel` is a symlink. */
export function throughSymlink(home: string, project: string, rel: string): boolean {
  const parts = path.posix.relative(project, rel).split("/").slice(0, -1);
  let at = path.join(home, project);
  for (const part of parts) {
    at = path.join(at, part);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

/** Every path git tracks in a checkout (its index): null outside a repo. */
export async function trackedPaths(root: string): Promise<Set<string> | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", timeout: 20_000, maxBuffer: 64 * 1024 * 1024 });
    return new Set(stdout.split("\0").filter(Boolean));
  } catch {
    return null;
  }
}

export async function cleanTrackedFiles(root: string): Promise<Map<string, { hash: string; mode: string }>> {
  try {
    const options = { encoding: "utf8" as const, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 };
    const [head, index] = await Promise.all([
      execFileAsync("git", ["-C", root, "ls-tree", "-r", "-z", "HEAD"], options),
      execFileAsync("git", ["-C", root, "ls-files", "--stage", "-z"], options),
    ]);
    const staged = new Set(index.stdout.split("\0"));
    const out = new Map<string, { hash: string; mode: string }>();
    for (const row of head.stdout.split("\0")) {
      const match = /^(100(?:644|755)) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(row);
      if (match && staged.has(`${match[1]} ${match[2]} 0\t${match[3]}`)) out.set(match[3]!, { hash: match[2]!, mode: match[1]! });
    }
    return out;
  } catch {
    return new Map();
  }
}

export function matchesGitBlob(bytes: Buffer, mode: number, tracked: { hash: string; mode: string } | undefined): boolean {
  if (!tracked || !!(mode & 0o111) !== (tracked.mode === "100755")) return false;
  return createHash(tracked.hash.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === tracked.hash;
}
