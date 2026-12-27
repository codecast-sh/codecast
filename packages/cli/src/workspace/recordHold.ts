/**
 * May codecast delete this here? The never-touch list (treePolicy.ts) asked for what codecast clears away by itself:
 * logs, `cast run` folders and records, session files, browser session folders, pictures and leftovers in the temp
 * folder. While the host is held none of it is deleted. What stands in the way where it lies is set aside instead: a
 * status file left in its folder would have the watchdog judge a session that is over.
 *
 * What codecast needs only while a process runs (sockets, locks, pid files, launchd jobs) is no record and still goes.
 * recordHold.guard.test.ts lists every deletion in these areas; run/runnerHold.ts asks the same on a `cast run` host.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { heldReason } from "./treePolicy.js";

export const mayDelete = (target: string): boolean => heldReason(target) === null;

/** Where records set aside go, a folder per kind. */
export const keptDir = (...kind: string[]): string => codecastPath("kept", ...kind);

let taken = 0;
/** A name nothing has yet, so one session's files kept twice never replace each other. */
const keptName = (file: string) => `${path.basename(file)}.${new Date().toISOString().replace(/[:.]/g, "-")}.${process.pid}.${++taken}`;

/** Delete the record `file`, or move it aside under `kind` while it is held. An empty one says nothing and is deleted; one that cannot be moved stays where it is. */
export function dropRecordFile(file: string, kind: string): void {
  if (mayDelete(file)) return fs.rmSync(file, { recursive: true, force: true });
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isFile() && !st.size) return fs.rmSync(file, { force: true });
    fs.mkdirSync(keptDir(kind), { recursive: true, mode: 0o700 });
    fs.renameSync(file, path.join(keptDir(kind), keptName(file)));
  } catch { /* stays where it is */ }
}

/** Open the log `file` empty for a new run. While it is held the last run's is set aside first, or added to when that fails. */
export function startLogOver(file: string): number {
  if (mayDelete(file)) return fs.openSync(file, "w");
  dropRecordFile(file, "logs");
  return fs.openSync(file, "a");
}

/** dropRecordFile off the event loop. Throws as unlink does when the file is gone. */
export async function dropRecordFileAsync(file: string, kind: string): Promise<void> {
  if (mayDelete(file)) return fs.promises.unlink(file);
  await fs.promises.mkdir(keptDir(kind), { recursive: true, mode: 0o700 });
  await fs.promises.rename(file, path.join(keptDir(kind), keptName(file)));
}

/**
 * Move a log to the first free `<file>.N`, so no earlier copy is replaced. By a hard link, which refuses a name another
 * process took meanwhile; the log's writers append by path, so the next line starts a new file.
 */
export function numberLog(file: string): string {
  for (let n = 1; ; n++) {
    const to = `${file}.${n}`;
    try {
      fs.linkSync(file, to);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    fs.unlinkSync(file);
    return to;
  }
}
