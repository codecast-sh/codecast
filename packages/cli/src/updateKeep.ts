// An update moves the program file it replaces to `<binary>.backup` and deletes that once the new one stands. A host
// held for its records (`cast ws hold --host`) runs what it ran when they were made, so there the file is kept, under
// a name with its version.
import type { UpdaterFs } from "@platform/cli-kit/update";
import { execFileSync } from "./proc.js";
import { hostHeldReason } from "./workspace/treePolicy.js";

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

/** `fs` for the updater of `binary`: while the host is held, deleting the replaced file renames it instead, never over an earlier one. */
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
      for (let n = 2; fs.existsSync(kept); n++) kept = `${name}-${n}`;
      try {
        fs.renameSync(backup, kept);
      } catch (err) {
        log(`Kept the replaced program file at ${backup}; it could not be renamed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
      log(`Kept the replaced program file as ${kept}: ${why}`);
    },
  };
}
