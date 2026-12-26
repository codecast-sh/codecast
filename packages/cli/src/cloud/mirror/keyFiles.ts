/** Which files a push leaves on this machine because their path says they are keys, and where a listed one goes. */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "../../proc.js";
import { isKeyPath } from "../../secretPatterns.js";
import { configPatterns } from "./discovery.js";
import { projectDestination, type ProjectRegistration } from "./projectRefresh.js";

/** The word "credential" picks the setup report's entry that says how to send one (MIRROR_REASON, cloud/env/inventory.ts). */
export const KEY_FILE_REASON = "named like a credential, so it stays on this machine";

/** Whether a file is a key by its own path or by where its links lead. */
export function isKeyAt(source: string, real: string): boolean {
  return isKeyPath(source) || isKeyPath(real);
}

/** A key the person sends on purpose: `listed` (cloud_mirror_include) names the file itself, at the path it is found by. */
export function isListedKey(source: string, real: string, listed: readonly string[]): boolean {
  return isKeyAt(source, real) && listed.includes(source);
}

/** A project's file without the links git tracks on the way to it: the host's checkout has those, and the receiver never writes through one. */
function behindTrackedLinks(root: string, file: string): string {
  let at = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    at = path.join(at, part);
    if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    try { execFileSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", at], { stdio: "pipe" }); } catch { continue; }
    at = fs.realpathSync(at);
  }
  return at;
}

/**
 * Where a key the home walk sends goes on a host: every checkout there of the project it lies in, since one folder here is
 * registered once for each of its cloud worktrees. Empty for any other file, which goes to its own path under the host's home.
 * The push and the setup report's check of the host (cloud/env/apply.ts) both ask here.
 */
export function keyCheckouts(entry: { path: string; real?: string }, projects: readonly ProjectRegistration[], home: string, hostHome: string): Array<{ project: ProjectRegistration; dest: string }> {
  if (!isKeyAt(entry.path, entry.real ?? entry.path)) return [];
  const file = path.join(home, entry.path);
  const root = projects.map((p) => p.sourceRoot).filter((r) => file.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  if (!root) return [];
  const located = behindTrackedLinks(root, file);
  return projects.filter((p) => p.sourceRoot === root).map((project) => ({ project, dest: projectDestination(located, project, home, hostHome) }));
}

/** Paths are home-relative. `include` is cloud_mirror_include: only a key file's exact path there sends it, never a glob or its folder. */
export class KeyFiles {
  /** What stays, by its path on the host. The bundle names these as not managed: a host on an older cast deletes what a push stops carrying. */
  readonly left = new Map<string, string>();
  private readonly realHome: string;
  private readonly listed: string[];
  constructor(private readonly home: string, private readonly hostHome: string, include: string | undefined) {
    this.realHome = fs.realpathSync(home);
    this.listed = configPatterns(include);
  }
  /** Judged by the file's own path and by that of the file a link leads to (`real`, home-relative or absolute). */
  stays(source: string, real: string): boolean {
    return !this.isListed(source, real) && isKeyAt(source, this.fromHome(real));
  }
  isListed(source: string, real: string): boolean {
    return isListedKey(source, this.fromHome(real), this.listed);
  }
  private fromHome(real: string): string {
    return path.isAbsolute(real) ? path.relative(this.realHome, real) : real;
  }
  /** A project walk's skipped files without the keys it refused for their text, which are left like the others unless `sent` has them, listed by a link to them. */
  skippedBut(skipped: ReadonlyArray<{ path: string; reason: string }>, project: ProjectRegistration, sent: ReadonlyMap<string, unknown>): Array<{ path: string; reason: string }> {
    return skipped.filter((s) => {
      if (!/^(?:credential|private key)/.test(s.reason)) return true;
      const source = path.relative(this.home, s.path);
      const real = fs.realpathSync(s.path);
      if (!this.stays(source, real)) return !this.isListed(source, real);
      const dest = projectDestination(s.path, project, this.home, this.hostHome);
      if (!sent.has(dest)) this.left.set(dest, source);
      return false;
    });
  }
  /** Each file that stays, once. */
  sources(): string[] {
    return [...new Set(this.left.values())];
  }
}
