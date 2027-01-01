// An update moves the program file it replaces to `<binary>.backup` and deletes that once the new one stands. A host
// held for its records (`cast ws hold --host`) runs what it ran when they were made, so there the file is kept, under
// a name with its version, compressed: about half the size, and every byte checked before the uncompressed one goes.
// Only the newest kept one stays: with the program that runs, that is the current and the previous version.
import { compareVersions, type UpdaterFs } from "@platform/cli-kit/update";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "./proc.js";
import { hostHeldReason, readTreePolicy } from "./workspace/treePolicy.js";

const backupOf = (binary: string): string => `${binary}.backup`;

/** The installed binary's path, from the name an update gave the file it replaced, before or after it was kept. */
export const binaryOfBackup = (file: string): string => file.replace(/\.backup(-v[\w.-]+)?$/, "");

/** The version the program file says it is. The process that updates can be older than the file: a daemon runs on while a command updates it. */
export function versionOf(file: string): string | null {
  try {
    const said = execFileSync(file, ["--version"], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, CODECAST_NO_AUTO_UPDATE: "1" } });
    return /\d+\.\d+\.\d+(?:-[\w.]+)?/.exec(String(said))?.[0] ?? null;
  } catch {
    return null;
  }
}

/** Why nothing on this host may be deleted, or null. A hold that cannot be read holds. */
function heldNow(): string | null {
  try {
    return hostHeldReason();
  } catch (err) {
    return `this host's never-touch list cannot be read (${err instanceof Error ? err.message : String(err)})`;
  }
}

/** Free bytes on the disk `file` is on. */
function freeBytes(file: string): number {
  const { bavail, bsize } = nodeFs.statfsSync(file);
  return bavail * bsize;
}

/**
 * Replaces `file` with `<file>.gz` and returns that name. `file` goes only once the compressed copy is on the disk and
 * unpacks to the same bytes; on any failure it stays and this throws. gzip and cmp stream, so a program of 134 MB is
 * never held in memory. Level 1: the daemon waits for it, and a higher one takes 2.5 times as long for 3 % less.
 */
export function compressKept(file: string, free: (file: string) => number = freeBytes): string {
  const before = nodeFs.statSync(file);
  // With less room than this the copy itself could fill the disk.
  if (free(file) < 2 * before.size) throw new Error("too little free disk space");
  const packed = `${file}.gz`;
  const part = `${packed}.part`;
  // Never over a file that is there already.
  const out = nodeFs.openSync(part, "wx", before.mode);
  try {
    try {
      execFileSync("gzip", ["-1", "-c", file], { stdio: ["ignore", out, "pipe"], timeout: 120_000 });
      nodeFs.fsyncSync(out);
    } finally {
      nodeFs.closeSync(out);
    }
    // The copy is whole (gzip's own checksum), and what it unpacks to is `file`, byte for byte.
    try {
      execFileSync("sh", ["-c", 'gzip -t < "$1" && gzip -dc < "$1" | cmp -s - "$2"', "sh", part, file], { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
    } catch {
      throw new Error("the compressed copy did not unpack to the same bytes");
    }
    nodeFs.utimesSync(part, before.atime, before.mtime);
    nodeFs.renameSync(part, packed);
  } catch (err) {
    nodeFs.rmSync(part, { force: true });
    throw err;
  }
  nodeFs.unlinkSync(file);
  return packed;
}

/** The first version whose updates keep the program they replace. One from before it stays: a held machine's records were made with it. */
const FIRST_KEPT = "1.1.914";
/** Has no published file to download again (looked up Jan 1, 2027), so a kept copy stays. */
const NOT_PUBLISHED = new Set(["1.1.929"]);

/**
 * Deletes the programs earlier updates of `binary` kept, all but `newest`, and returns the versions that went. Every one
 * that goes is a published release and can be downloaded again. Only a plain file with the exact name an update gives counts.
 */
export function dropOlderKept(binary: string, newest: string): string[] {
  const dir = path.dirname(binary);
  const start = `${path.basename(backupOf(binary))}-v`;
  const gone: string[] = [];
  for (const name of nodeFs.readdirSync(dir)) {
    const version = name.startsWith(start) ? /^(\d+\.\d+\.\d+)(-\d+)?(\.gz)?$/.exec(name.slice(start.length))?.[1] : undefined;
    const file = path.join(dir, name);
    if (!version || file === newest || compareVersions(version, FIRST_KEPT) < 0 || NOT_PUBLISHED.has(version) || !nodeFs.lstatSync(file).isFile()) continue;
    nodeFs.unlinkSync(file);
    gone.push(version);
  }
  return gone.sort(compareVersions);
}

/** `fs` for the updater of `binary`: while the host is held, deleting the replaced file renames it and compresses it instead, never over an earlier one. */
export function keepReplacedWhileHeld(
  fs: UpdaterFs,
  opts: { binary: string; running: string; log?: (line: string) => void; held?: () => string | null; version?: (file: string) => string | null },
): UpdaterFs {
  const { binary, running, log = (line) => console.error(line), held = heldNow, version = versionOf } = opts;
  const backup = backupOf(binary);
  return {
    ...fs,
    unlinkSync: (p) => {
      const why = p === backup ? held() : null;
      if (!why) return fs.unlinkSync(p);
      const name = `${backup}-v${version(backup) ?? running}`;
      let kept = name;
      for (let n = 2; [kept, `${kept}.gz`, `${kept}.gz.part`].some((f) => fs.existsSync(f)); n++) kept = `${name}-${n}`;
      try {
        fs.renameSync(backup, kept);
      } catch (err) {
        log(`Kept the replaced program file at ${backup}; it could not be renamed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
      let newest = kept;
      try {
        const packed = newest = compressKept(kept);
        log(`Kept the replaced program file as ${packed}: ${why}. To go back to it: gzip -dc ${packed} > ${binary}.back && chmod +x ${binary}.back && mv ${binary}.back ${binary}`);
      } catch (err) {
        log(`Kept the replaced program file as ${kept}: ${why}. It is not compressed: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        // A never-touch list that cannot be read may say more than this knows: nothing goes.
        const gone = "unreadable" in readTreePolicy() ? [] : dropOlderKept(binary, newest);
        if (gone.length) log(`Deleted the older kept versions, which can be downloaded again: ${gone.join(", ")}`);
      } catch (err) {
        log(`Could not delete the older kept versions: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
