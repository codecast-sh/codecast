// The running CLI's version. A leaf so a module that only stamps the version,
// like the harness ledger the workers write through, does not load update.ts:
// that module builds the self updater when it is imported.
//
// A release's version lives on its tag alone; main's package.json is never
// bumped. A compiled release (or a bundle) carries the version its build wrote
// into package.json. A run from source reports the newest release tag its
// repository holds, or package.json's when that is higher: the releases cut
// before tags moved onto main (to 1.1.535) are tagged on bump commits off
// main, so main's newest reachable tag is older than its package.json.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json";
import { spawnSync } from "./proc.js";

/** Whether this is the source tree (`bun src/...`), not a compiled binary or a bundle. */
export const RUNS_FROM_SOURCE = /[\\/]src[\\/]cliVersion\.ts$/.test(fileURLToPath(import.meta.url));

const RELEASE = /^v(\d+\.\d+\.\d+)$/;

/** The higher of two x.y.z versions, either of which may be missing. */
function higher(a: string | null, b: string): string {
  if (!a) return b;
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i]! > (y[i] ?? 0) ? a : b;
}

/** The newest v* release tag the checkout at `dir` holds (reachable from its HEAD), without its v, or null. */
export function newestReleaseTag(dir: string): string | null {
  const r = spawnSync("git", ["-C", dir, "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"], { encoding: "utf-8", timeout: 5_000 });
  const tag = r.status === 0 ? String(r.stdout).trim().match(RELEASE)?.[1] : null;
  return tag ?? null;
}

/** The release the checkout at `dir` is at: the higher of its newest release tag and its package.json version. */
export function checkoutVersion(dir: string, packageVersion: string): string {
  return higher(newestReleaseTag(dir), packageVersion);
}

/** The git directory every worktree of the checkout holding `dir` shares, or null outside one. */
function gitCommonDir(dir: string): string | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    const dot = path.join(d, ".git");
    try {
      if (statSync(dot).isDirectory()) return dot;
      const gitdir = readFileSync(dot, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
      if (!gitdir) return null;
      const own = path.resolve(d, gitdir);
      try { return path.resolve(own, readFileSync(path.join(own, "commondir"), "utf8").trim()); } catch { return own; }
    } catch { /* no .git here: look in the parent */ }
    if (path.dirname(d) === d) return null;
  }
}

/**
 * The newest v* release tag the repository holding `dir` has, read from its tag files with no subprocess, since every
 * command a source run dispatches asks for its version. Unlike newestReleaseTag it does not ask whether HEAD holds the
 * tag, so a checkout that fetched a newer release without pulling it reports that release.
 */
export function newestLocalReleaseTag(dir: string): string | null {
  const git = gitCommonDir(dir);
  if (!git) return null;
  const names: string[] = [];
  try { names.push(...readdirSync(path.join(git, "refs", "tags"))); } catch { /* no loose tags */ }
  try { for (const m of readFileSync(path.join(git, "packed-refs"), "utf8").matchAll(/ refs\/tags\/(\S+)$/gm)) names.push(m[1]!); } catch { /* none packed */ }
  return names.reduce<string | null>((best, n) => { const v = n.match(RELEASE)?.[1]; return v ? higher(best, v) : best; }, null);
}

let sourceVersion: string | undefined;

export function getVersion(): string {
  if (!RUNS_FROM_SOURCE) return pkg.version;
  return (sourceVersion ??= higher(newestLocalReleaseTag(path.dirname(fileURLToPath(import.meta.url))), pkg.version));
}
