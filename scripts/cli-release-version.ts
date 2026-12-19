// A CLI release's version, which lives only on its tag (no bump commit on main): one past the highest version any
// release has used, from the v* tags on GitHub, the public latest.json, and the versions this machine has already
// handed out (a high-water mark in the git common dir, so a cut that has not tagged yet still counts). Gaps are fine: a
// cut that fails leaves its number unused. The cut workflow's own fallback (dispatched by hand on GitHub) computes the
// same from tags and latest.json alone.

import { readFileSync, writeFileSync } from "node:fs";
import { acquireFileLock } from "../packages/cli/src/lockFile";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! - y![i]!;
  return 0;
}

/** One patch past the highest canonical semver among `seen` (a `v` prefix is read past; anything else is ignored). */
export function nextVersion(seen: Array<string | null | undefined>): string {
  const versions = seen.map((v) => v?.trim().replace(/^v/, "") ?? "").filter((v) => SEMVER.test(v));
  if (!versions.length) throw new Error("no release version to count from (no tags, latest.json or high-water mark)");
  const [major, minor, patch] = versions.sort(compareVersions).at(-1)!.split(".").map(Number);
  return `${major}.${minor}.${patch! + 1}`;
}

/** The version to cut, recorded as the new high-water mark. Call it holding the lock below. */
export function allocateVersion(markFile: string, seen: Array<string | null | undefined>, record = true): string {
  let mark: string | null = null;
  try { mark = readFileSync(markFile, "utf-8").trim(); } catch {}
  const version = nextVersion([...seen, mark]);
  if (record) writeFileSync(markFile, `${version}\n`);
  return version;
}

/**
 * Whether the public latest.json (null: it could not be read) names this very release, the only case its deploy is
 * marked live from here. A newer release that finished first carries it, and the server closes its deploy then.
 */
export function publishedThis(live: { version?: string; sourceCommit?: string } | null, release: { version: string; source_commit: string }): boolean {
  return !!live && live.version === release.version && live.sourceCommit === release.source_commit;
}

/** How long a second release waits for the cut in flight, and when a holder is presumed dead: a cut takes under an hour. */
export const RELEASE_LOCK_WAIT_MS = 3 * 3_600_000;
export const RELEASE_LOCK_STALE_MS = 2 * 3_600_000;

/**
 * This Mac's release lock (packages/cli/src/lockFile.ts): waited on while a live holder has it, taken over from a dead
 * one or one older than `staleMs`. Resolves to its release.
 */
export function takeReleaseLock(file: string, onWait: (holder: number) => void = () => {}, opts: { staleMs?: number; waitMs?: number } = {}): Promise<() => void> {
  return acquireFileLock(file, {
    waitMs: opts.waitMs ?? RELEASE_LOCK_WAIT_MS,
    staleMs: opts.staleMs ?? RELEASE_LOCK_STALE_MS,
    signals: false,
    onWait,
    describe: "the CLI release lock",
    what: "CLI release: version and cut",
  });
}

/** The versions every release so far used: v* tags on the repository (`git ls-remote` output) and latest.json's. */
export function seenVersions(lsRemote: string, latestJson: string | null): string[] {
  const tags = lsRemote.split("\n").map((l) => /refs\/tags\/(v[^\s^]+)$/.exec(l.trim())?.[1]).filter((t): t is string => !!t);
  let latest: string | null = null;
  try { latest = latestJson ? (JSON.parse(latestJson) as { version?: string }).version ?? null : null; } catch {}
  return [...tags, ...(latest ? [latest] : [])];
}
