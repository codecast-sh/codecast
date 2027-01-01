// One temp folder per process, gone when the process ends, however it ends.
//
// `bun test` fires no process "exit" event, and a run that is killed runs no
// hook at all, so cleanup inside the run cannot be the whole answer. A small
// shell outside it waits on a FIFO that the run holds open. The kernel closes
// that descriptor when the run dies, kill -9 included, the shell reads end of
// file, removes the folder and ends. It has no timer and looks for no other
// folder.
//
// It removes one path: the one it was started with, if that is still the folder
// it stands in. It starts only in a folder that holds nothing but the FIFO,
// which is what a folder made a moment ago looks like. The run itself removes
// each file's folder as the file ends, after the same check.
//
// `bun test` runs get theirs from run-temp-folder-preload.ts, which every
// package's bunfig.toml names first. For any other command:
//
//   bun scripts/ci/run-temp-folder.ts <command...>
//
// CODECAST_KEEP_TEST_TMP=1 keeps the folder and prints where it is.

import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Taken now: a test's mock.module("node:fs") also replaces the bindings of modules that loaded earlier.
const { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } = fs;

// The waiting half is started in the background by a shell that ends at once, so it is no child of the run: whoever
// stops a run's process tree (scripts/ci/local.ts stopTree) leaves it to do its work. It ignores the signals a terminal
// or a process group stop sends. `-ef` compares the folder itself, and standing in it keeps its inode from being reused.
// What a first rm cannot enter it opens and tries again, folders only: a chmod of a file would reach every other name
// of that file, outside the run too.
export const WAITER = `
cd -P -- "$1" && [ ! -L "$1" ] && [ -O . ] && [ -p .run ] && [ "$(ls -A .)" = .run ] || exit 1
exec 3<&0
(
  trap '' HUP INT TERM
  while read -r _ <&3; do :; done
  for wait in 0 0 1 1 1; do
    sleep $wait
    [ ! -L "$1" ] && [ "$1" -ef . ] || exit 0
    rm -rf -- "$1" && exit 0
    find . -xdev -type d -user "$(id -u)" ! -perm -700 -exec chmod u+rwx {} ';'
  done
) &
`;

// Detached: in a process group of its own, which a kill of the run's whole group does not reach.
const sh = (argv: string[], stdin: number | "ignore") =>
  Bun.spawnSync(argv, { stdio: [stdin, "ignore", "ignore"], detached: true, env: { PATH: "/usr/bin:/bin" } }).exitCode;

/** mkdir, false when the name is taken: a folder that exists is never this run's to use or remove. */
function made(dir: string): boolean {
  try {
    mkdirSync(dir, { mode: 0o700 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/**
 * A check that `dir` still names the folder it names now. Code under test can move a folder away and make another at its
 * path, which is not the run's to remove. The open descriptor keeps the inode from being reused until `release`.
 */
function sameFolder(dir: string): { still(): boolean; release(): void } {
  const was = lstatSync(dir, { bigint: true });
  // Windows opens no folders.
  const pin = process.platform === "win32" ? null : openSync(dir, constants.O_RDONLY);
  return {
    still() {
      try {
        const now = lstatSync(dir, { bigint: true });
        return now.isDirectory() && now.ino === was.ino && now.dev === was.dev;
      } catch {
        return false;
      }
    },
    release() { if (pin !== null) closeSync(pin); },
  };
}

/** The descriptor this process holds on `dir`'s FIFO, or null. The FIFO's name says which one; its inode proves it. */
function heldOn(dir: string): number | null {
  try {
    const name = readdirSync(dir).find((n) => /^\.run\d+$/.test(n));
    if (!name) return null;
    const [held, there] = [fstatSync(Number(name.slice(4))), statSync(join(dir, name))];
    return held.isFIFO() && held.ino === there.ino && held.dev === there.dev ? Number(name.slice(4)) : null;
  } catch {
    return null;
  }
}

export interface ProcessFolder {
  dir: string;
  /** The FIFO's descriptor. Closing it ends the folder. Null where nobody waits. */
  held: number | null;
}

/**
 * This process's folder under `parent`. A `--parallel` worker evaluates the preload again for each file and keeps
 * nothing of the last one but its open descriptors, so the folder is found again by the process id in its name and
 * known by the FIFO. A folder of that name with no such FIFO is another run's, and the next name is tried.
 */
export function processFolder(parent = tmpdir(), keep = !!process.env.CODECAST_KEEP_TEST_TMP): ProcessFolder {
  // Short: a unix socket path holds about 104 bytes, and a Mac's temp folder takes 49 of them.
  const name = join(parent, `cct-${process.pid.toString(36)}`);
  for (let n = 0; ; n++) {
    const dir = n ? `${name}-${n}` : name;
    if (!made(dir)) {
      const held = heldOn(dir);
      if (held !== null) return { dir, held };
      continue;
    }
    const fifo = join(dir, ".run");
    if (keep || process.platform === "win32" || sh(["mkfifo", "-m", "600", fifo], "ignore") !== 0) return { dir, held: null };
    // Read and write, so the open waits for nobody. Close-on-exec, so no child of the run keeps the folder alive.
    const held = openSync(fifo, constants.O_RDWR);
    const end = openSync(fifo, constants.O_RDONLY);
    const waits = sh(["/bin/sh", "-c", WAITER, "run-temp-folder", dir], end) === 0;
    closeSync(end);
    if (waits) {
      renameSync(fifo, `${fifo}${held}`);
      return { dir, held };
    }
    console.error(`run-temp-folder: nothing waits for the end of ${dir}; a killed run leaves it`);
    closeSync(held);
    return { dir, held: null };
  }
}

export interface RunTempFolder {
  dir: string;
  /** Remove it at its normal end. `all`: the process's whole folder with it, for a process that is about to end. */
  remove(all?: boolean): void;
}

/**
 * Point this process at a temp folder of its own, and the children it gives a HOME of their own at the compile cache
 * this machine already has. bun keeps that cache under HOME, about 5 MB for each new one, and BUN_INSTALL_CACHE_DIR
 * does not move it. Parallel runs share it safely: bun writes an entry under a name of its own, renames it into place,
 * and compiles again when an entry does not match its checksum.
 *
 * Each call gets its own folder inside the process's. Code of a test file that still runs after the file ended can
 * make its paths again (`mkdir -p`), so the process's folder stays until the process is gone.
 */
export function enterRunTempFolder(): RunTempFolder {
  const keep = !!process.env.CODECAST_KEEP_TEST_TMP;
  const whole = processFolder(tmpdir(), keep);
  const wholeIs = sameFolder(whole.dir);
  let dir: string;
  do dir = join(whole.dir, Math.random().toString(36).slice(2, 4).padEnd(2, "0")); while (!made(dir));
  const dirIs = sameFolder(dir);
  process.env.TMPDIR = dir;
  const { HOME, XDG_CACHE_HOME } = process.env;
  process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ??= XDG_CACHE_HOME ? join(XDG_CACHE_HOME, "bun", "@t@") : join(HOME || homedir(), ".bun", "install", "cache", "@t@");
  if (keep) console.error(`CODECAST_KEEP_TEST_TMP: this run's temp folder stays at ${dir}`);
  return {
    dir,
    remove(all = whole.held === null) {
      if (keep) return;
      if (all && whole.held !== null) {
        // The waiter has the whole folder to remove, and its own check that it is still the same one.
        closeSync(whole.held);
        for (let i = 0; i < 1000 && wholeIs.still(); i++) Bun.sleepSync(10);
      } else {
        // What this cannot remove (a folder without write permission, a child still writing) is left to the waiter.
        const [path, is] = all ? [whole.dir, wholeIs] : [dir, dirIs];
        if (is.still()) try { rmSync(path, { recursive: true, force: true }); } catch {}
      }
      dirIs.release();
      wholeIs.release();
    },
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (!argv.length) {
    console.error("usage: bun scripts/ci/run-temp-folder.ts <command...>");
    process.exit(2);
  }
  const folder = enterRunTempFolder();
  const child = Bun.spawn(argv, { stdio: ["inherit", "inherit", "inherit"], env: process.env });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  const code = await child.exited;
  folder.remove(true);
  process.exit(code);
}
