/** Which files a push leaves on this machine because their path says they are keys, and where a listed one goes. */

import * as fs from "node:fs";
import * as path from "node:path";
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

/** Paths are home-relative. `include` is cloud_mirror_include: only a key file's exact path there sends it, never a glob or its folder. */
export class KeyFiles {
  /** What stays, by its path on the host. The bundle names these as not managed: a host on an older cast deletes what a push stops carrying. */
  readonly left = new Map<string, string>();
  private readonly realHome: string;
  private readonly listed: string[];
  private readonly deepestFirst: ProjectRegistration[];
  constructor(private readonly home: string, private readonly hostHome: string, include: string | undefined, projects: readonly ProjectRegistration[]) {
    this.realHome = fs.realpathSync(home);
    this.listed = configPatterns(include);
    this.deepestFirst = [...projects].sort((a, b) => b.sourceRoot.length - a.sourceRoot.length);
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
  /** Every checkout the host has of the project a listed key lies in: one folder here is registered once for each of its cloud worktrees. */
  checkoutsOf(source: string, real: string): ProjectRegistration[] {
    if (!this.isListed(source, real)) return [];
    const owner = this.deepestFirst.find((p) => path.join(this.home, source).startsWith(`${p.sourceRoot}/`));
    return this.deepestFirst.filter((p) => p.sourceRoot === owner?.sourceRoot);
  }
  /** A project walk's skipped files without the keys it refused for their text, which are left like the others. */
  skippedBut(skipped: ReadonlyArray<{ path: string; reason: string }>, project: ProjectRegistration): Array<{ path: string; reason: string }> {
    return skipped.filter((s) => {
      if (!/^(?:credential|private key)/.test(s.reason)) return true;
      const source = path.relative(this.home, s.path);
      const real = fs.realpathSync(s.path);
      if (!this.stays(source, real)) return !this.isListed(source, real);
      this.left.set(projectDestination(s.path, project, this.home, this.hostHome), source);
      return false;
    });
  }
  /** Each file that stays, once. */
  sources(): string[] {
    return [...new Set(this.left.values())];
  }
}
