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

/** The folder's names, read the first time they are asked for and not again. */
export const namesOnce = (dir: string): (() => string[]) => {
  let names: string[] | undefined;
  return () => (names ??= (() => { try { return fs.readdirSync(dir); } catch { return []; } })());
};

/** The names among `names` of `dir` that `file` was kept under. */
const keptNamesOf = (dir: string, names: string[], file: string): string[] => {
  const prefix = `${path.basename(file)}.`;
  return names.filter((n) => n.startsWith(prefix)).map((n) => path.join(dir, n));
};

/**
 * While the host is held, give each of `files` a second name (a hard link) under keptDir(kind), for records a process
 * running older code deletes at its end: the name keeps the file as it is now, or as it grows when it is appended to.
 * A file one of the kept names already points at gets no other, so asking again for an unchanged file adds nothing; the
 * folder, which can hold many thousands of names, is read only for a file with a second name somewhere, once per call,
 * or once for many calls that pass the same `names` (namesOnce(keptDir(kind))).
 * Nothing in kept is replaced. Links work within one file system only; what gets no name is said in one line of `log`,
 * by file name and error code, and the rest goes on. Returns the files that got no name and have none.
 */
export function keepSecondNames(files: string[], kind: string, log: (line: string) => void, names = namesOnce(keptDir(kind))): string[] {
  const missed: string[] = [];
  const failed: string[] = [];
  const dir = keptDir(kind);
  for (const file of files) {
    try {
      if (mayDelete(file)) continue;
      const st = fs.statSync(file, { throwIfNoEntry: false });
      if (!st) { missed.push(file); continue; }
      if (!st.isFile() || !st.size) continue;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (st.nlink > 1 && keptNamesOf(dir, names(), file).some((n) => { const k = fs.statSync(n, { throwIfNoEntry: false }); return k?.ino === st.ino && k.dev === st.dev; })) continue;
      for (;;) {
        try {
          fs.linkSync(file, path.join(dir, keptName(file)));
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
    } catch (err) {
      missed.push(file);
      // Gone meanwhile is nothing to keep, and no failure.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") failed.push(`${path.basename(file)} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
    }
  }
  if (failed.length) log(`no second name in ${keptDir(kind)} for ${failed.join(", ")}`);
  return missed;
}

/**
 * While the host is held, keep `text` under keptDir(kind) as the last known content of `file`, which is gone or could not
 * be named, unless one of its kept names holds exactly that already. Never replaces a name; a failure is one line of `log`.
 */
export function keepRecordText(file: string, text: string, kind: string, log: (line: string) => void): void {
  try {
    if (mayDelete(file)) return;
    const dir = keptDir(kind);
    const size = Buffer.byteLength(text);
    const same = (n: string) => { try { return fs.statSync(n).size === size && fs.readFileSync(n, "utf-8") === text; } catch { return false; } };
    if (keptNamesOf(dir, namesOnce(dir)(), file).some(same)) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, keptName(file)), text, { flag: "wx", mode: 0o600 });
  } catch (err) {
    log(`${path.basename(file)} could not be kept in ${keptDir(kind)} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
}

/** Open the log `file` empty for a new run. While it is held the last run's is set aside first, or added to when that fails. `mode` is for the new file. */
export function startLogOver(file: string, mode = 0o666): number {
  if (mayDelete(file)) return fs.openSync(file, "w", mode);
  dropRecordFile(file, "logs");
  return fs.openSync(file, "a", mode);
}

/**
 * Before a run's station script starts: copy the logs it names in the run's folder aside while they are held, since a
 * second visit starts them over with `>`. Copied and not moved, so a later station still reads each where it was.
 */
export function keepStationLogs(script: string, runDir: string | undefined): void {
  if (!runDir || mayDelete(runDir)) return;
  for (const name of new Set(script.match(/[\w.-]+\.(?:log|out)\b/g))) {
    const log = path.join(runDir, name);
    try {
      if (!fs.statSync(log, { throwIfNoEntry: false })?.size) continue;
      fs.mkdirSync(keptDir("logs"), { recursive: true, mode: 0o700 });
      fs.copyFileSync(log, path.join(keptDir("logs"), keptName(log)), fs.constants.COPYFILE_FICLONE);
    } catch (err) {
      console.error(`${log} could not be kept before the next run of its step: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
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
