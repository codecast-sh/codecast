// A CLI release's version, which lives only on its tag (no bump commit on main): one past the highest version any
// release has used, from the v* tags on GitHub, the public latest.json, and the versions this machine has already
// handed out (a high-water mark in the git common dir, so a cut that has not tagged yet still counts). Gaps are fine: a
// cut that fails leaves its number unused. The cut workflow's own fallback (dispatched by hand on GitHub) computes the
// same from tags and latest.json alone.

import { readFileSync, rmSync, writeFileSync } from "node:fs";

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
 * A lock file holding its owner's pid, waited on while a live process holds it (a dead holder's is taken over).
 * Resolves to its release.
 */
export async function acquireLock(file: string, onWait: (holder: number) => void = () => {}, pollMs = 2000): Promise<() => void> {
  let told = false;
  for (;;) {
    try {
      writeFileSync(file, `${process.pid}\n`, { flag: "wx" });
      break;
    } catch {}
    let holder = 0;
    try { holder = Number(readFileSync(file, "utf-8").trim()); } catch { continue; }
    let alive = false;
    try { if (holder > 0) { process.kill(holder, 0); alive = true; } } catch {}
    if (!alive) {
      // Taken over only by the one process that removes the dead holder's file; the rest retry the create.
      try { if (Number(readFileSync(file, "utf-8").trim()) === holder) rmSync(file); } catch {}
      continue;
    }
    if (!told) { onWait(holder); told = true; }
    await Bun.sleep(pollMs);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { if (readFileSync(file, "utf-8").trim() === String(process.pid)) rmSync(file); } catch {}
  };
}

/** The versions every release so far used: v* tags on the repository (`git ls-remote` output) and latest.json's. */
export function seenVersions(lsRemote: string, latestJson: string | null): string[] {
  const tags = lsRemote.split("\n").map((l) => /refs\/tags\/(v[^\s^]+)$/.exec(l.trim())?.[1]).filter((t): t is string => !!t);
  let latest: string | null = null;
  try { latest = latestJson ? (JSON.parse(latestJson) as { version?: string }).version ?? null : null; } catch {}
  return [...tags, ...(latest ? [latest] : [])];
}
