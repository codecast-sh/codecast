// Whether the person's priorities were on at a recent session start on this
// machine. Session start learns it from org.where (stableContext.ts) and
// leaves a marker; the git-history hook (historyPriorities.ts) reads the
// marker before it spends a git log and a server call, so an agent of someone
// without priorities never waits on a lookup whose answer is always empty.

import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicAsync } from "./fsAtomic.js";
import { defaultConfigDir } from "./config/configDir.js";

/** A marker older than this means priorities have not been on here lately. */
const FRESH_MS = 7 * 24 * 60 * 60_000;

function markerFile(): string {
  return path.join(defaultConfigDir(), "stable-cache", "priorities-on");
}

export async function notePrioritiesOn(): Promise<void> {
  const file = markerFile();
  try {
    const now = new Date();
    await fs.promises.utimes(file, now, now);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFileAtomicAsync(file, String(Date.now()));
    } catch {}
  }
}

export function prioritiesRecentlyOn(now = Date.now()): boolean {
  try {
    return now - fs.statSync(markerFile()).mtimeMs < FRESH_MS;
  } catch {
    return false;
  }
}
