/**
 * Keep a test's state writes out of the human's ~/.codecast.
 *
 * Every reader and writer of CLI state resolves its directory as
 * `process.env.CODECAST_DIR || ~/.codecast`, so a test that does not set that
 * variable writes the real files. That is not a stale fixture, it is damage:
 * on 2026-09-06 one run of the browser suite replaced
 * ~/.codecast/browser/bridge.json with a test token and unpaired the human's
 * Chrome extension for good, because the extension still held the old token
 * (ct-49576).
 *
 * `isolateCodecastDir` points CODECAST_DIR at a fresh temp directory and hands
 * back the undo. A test file that already redirected keeps its own directory —
 * the call is then a no-op, so a helper can protect itself without stealing the
 * directory the test writes its fixtures into.
 *
 * sandboxCodecastDir.ts (preloaded) redirects the whole run before daemon.ts
 * fixes its CONFIG_DIR. That directory is shared, so a file that asks for
 * isolation still gets one of its own.
 */

import { afterAll, afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { heldReason } from "../workspace/treePolicy.js";

export interface IsolatedCodecastDir {
  /** The directory CODECAST_DIR points at for the caller's lifetime. */
  dir: string;
  /** Restore the previous CODECAST_DIR and remove the temp directory. */
  restore(): void;
}

/** The directory the CLI uses when CODECAST_DIR is unset: the human's real state. */
export function realCodecastDir(): string {
  return path.join(os.homedir(), ".codecast");
}

const RUN_PREFIX = "codecast-test-run-";

export function isRunCodecastDir(dir: string): boolean {
  return path.basename(dir).startsWith(RUN_PREFIX);
}

/** True when CODECAST_DIR names a directory a test chose, not the real one or the run's. */
function chosen(dir: string | undefined): dir is string {
  return !!dir && path.resolve(dir) !== realCodecastDir() && !isRunCodecastDir(dir);
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}

// Plain bun test runs the preload's afterAll after the last file. Parallel
// workers rerun the preload and its cleanup for each file. CODECAST_DIR is not redirected yet, so what an earlier run
// left is asked of this machine's real never-touch list.
export function sandboxRunCodecastDir(): void {
  if (chosen(process.env.CODECAST_DIR)) return;
  const tmp = os.tmpdir();
  for (const name of fs.readdirSync(tmp)) {
    const pid = name.startsWith(RUN_PREFIX) ? Number(name.slice(RUN_PREFIX.length)) : 0;
    if (pid > 0 && pid !== process.pid && !running(pid) && !heldReason(path.join(tmp, name))) fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
  }
  const dir = path.join(tmp, `${RUN_PREFIX}${process.pid}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { mode: 0o700 });
  process.env.CODECAST_DIR = dir;
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  afterAll(cleanup);
  process.once("exit", cleanup);
}

export function isolateCodecastDir(prefix = "cast-test-home-"): IsolatedCodecastDir {
  const previous = process.env.CODECAST_DIR;
  if (chosen(previous)) {
    return { dir: previous, restore: () => {} };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.CODECAST_DIR = dir;
  return {
    dir,
    restore: () => {
      if (previous === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Point CODECAST_DIR at `dir`, for a harness that builds one world per test inside its own sandbox. */
export function pointCodecastDir(dir: string): void {
  process.env.CODECAST_DIR = dir;
}

/**
 * Isolate every test in the calling file: a fresh CODECAST_DIR before each, the
 * undo after. For files whose code writes CLI state on every test, such as a
 * workflow run's pid file (one runner per run id), which parallel test files
 * would otherwise fight over in a shared directory.
 */
export function isolateCodecastDirEachTest(prefix?: string): void {
  let state: IsolatedCodecastDir | undefined;
  beforeEach(() => { state = isolateCodecastDir(prefix); });
  afterEach(() => state?.restore());
}

/**
 * For a file whose tests move HOME and expect the CLI's state to follow it: the
 * run's CODECAST_DIR would win over HOME, so it is unset until the file ends.
 * HOME starts at a temp directory, so a test that moves nothing still misses
 * the real one. Call it before the file saves the HOME it restores.
 */
export function codecastDirFollowsHome(): void {
  const { HOME, CODECAST_DIR } = process.env;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-test-home-"));
  process.env.HOME = home;
  delete process.env.CODECAST_DIR;
  afterAll(() => {
    if (HOME === undefined) delete process.env.HOME;
    else process.env.HOME = HOME;
    if (CODECAST_DIR !== undefined) process.env.CODECAST_DIR = CODECAST_DIR;
    fs.rmSync(home, { recursive: true, force: true });
  });
}
