/** What this laptop last sent each host's home mirror, and how the last try failed. */

import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile } from "../../atomicWrite.js";
import { defaultConfigDir } from "../../config/configDir.js";

export interface LocalMirrorStamp {
  hash: string;
  at: string;
  last_failure?: { reason: string; at: string; hash: string };
  /**
   * The host's receiver last said it releases, never deletes, a tracked
   * project file the bundle stops carrying (apply.ts). A hint for which bundle
   * the fast tick hashes; a push narrows only on the --verify read it makes
   * just before sending.
   */
  keeps_tracked?: boolean;
}

export type LocalMirrorStamps = Record<string, LocalMirrorStamp>;

export function localStampsFile(): string {
  return path.join(defaultConfigDir(), "browser", "mirror-pushes.json");
}

export function readLocalStamps(file = localStampsFile()): LocalMirrorStamps {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeLocalStamps(stamps: LocalMirrorStamps, file = localStampsFile()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFile(file, JSON.stringify(stamps, null, 2) + "\n", { mode: 0o600 });
}
