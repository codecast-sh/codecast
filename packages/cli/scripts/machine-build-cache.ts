/**
 * Build outputs a release machine keeps for its next build of the same inputs: the signed imsg (imsg-release.ts) and
 * the compiled cast computer helper (build-with-native.ts). Each kind has its own directory, one entry per key (a hex
 * hash of everything the output depends on), and keeps only its few most recently used entries.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * This machine's directory for one kind of kept output: `override` when set, else `name` under the macOS per-user
 * cache directory, which a release job's throwaway HOME does not move. Only this account writes there, so nothing
 * that cannot already change the checkout or the bun that builds it can choose what a build reuses. Null off macOS.
 */
export function machineCacheDir(name: string, override: string | undefined): string | null {
  if (override) return override;
  if (process.platform !== "darwin") return null;
  const dir = spawnSync("getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8" }).stdout?.trim();
  return dir ? path.join(dir, name) : null;
}

/** The entry for `key` when it holds every one of `files`, touched so eviction keeps what is used; else null. */
export function findEntry(cacheDir: string, key: string, files: string[]): string | null {
  const entry = path.join(cacheDir, key);
  if (!files.every((file) => fs.existsSync(path.join(entry, file)))) return null;
  fs.utimesSync(entry, new Date(), new Date());
  return entry;
}

/**
 * Keep `files` (name in the entry → the path to copy) as the entry for `key`, then drop all but the `keep` most
 * recently used entries. The copy is staged under this process's own name and renamed into place, so a build running
 * beside it never sees, or renames, a half-written entry. Throws when the cache cannot be written; callers log that
 * and carry on with what they built.
 */
export function keepEntry(cacheDir: string, key: string, files: Record<string, string>, keep: number): void {
  const entry = path.join(cacheDir, key);
  const staging = `${entry}.${process.pid}.tmp`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  for (const [name, from] of Object.entries(files)) fs.copyFileSync(from, path.join(staging, name));
  fs.rmSync(entry, { recursive: true, force: true });
  fs.renameSync(staging, entry);
  const entries = fs.readdirSync(cacheDir).filter((name) => /^[0-9a-f]+$/.test(name)).map((name) => path.join(cacheDir, name));
  entries.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const old of entries.slice(keep)) fs.rmSync(old, { recursive: true, force: true });
}
