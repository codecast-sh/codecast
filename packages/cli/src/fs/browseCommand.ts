/**
 * The daemon's `browse_folders` command (shared/contracts/browseFolders.ts):
 * the same two listings the loopback serves (`/fs/dirs`, `/fs/find` in
 * browseHttp.ts), for a picker running on ANOTHER of the person's machines.
 *
 * Read-only by construction: the arguments parse to one of two shapes, there is
 * no mkdir, no file listing and no file contents here, and the answer is
 * capped. The path and the search text are the person's own folder names, so
 * neither is ever logged here, and no error message carries one: the daemon
 * logs `error=` for a failed command, and the server holds the error beside
 * the answer.
 *
 * It runs beside the command queue (DETACHED_COMMANDS in daemon.ts) and gives
 * up after BROWSE_TIMEOUT_MS: a dead network mount can hold a listing for
 * good. A listing given up on still holds its place, so at most two stuck ones
 * pile up.
 */

import { BROWSE_RESULT_MAX_BYTES, parseBrowseFoldersArgs, type BrowseFoldersArgs } from "@codecast/shared/contracts/browseFolders";
import { listDirectories, type DirListing } from "./browseHttp.js";
import { findDirs } from "./findDirs.js";
import * as os from "os";

export type BrowseOutcome = { result?: string; error?: string };

/** Under the web's own wait (BROWSE_WAIT_MS), so its answer is still read. */
const BROWSE_TIMEOUT_MS = 5_000;
const MAX_RUNNING = 2;
let running = 0;

export type BrowseCommandDeps = {
  timeoutMs?: number;
  home: () => string;
  dirs: (path: string, hidden: boolean) => Promise<DirListing | null>;
  find: (q: string, home: string) => ReturnType<typeof findDirs>;
};

const defaultDeps: BrowseCommandDeps = {
  home: () => os.homedir(),
  dirs: (path, hidden) => listDirectories(path, hidden),
  find: findDirs,
};

/** The JSON of `answer` within the byte cap: entries are dropped from the end until it fits. */
function capped<T extends { dirs: unknown[] }>(answer: T): string {
  let body = JSON.stringify(answer);
  while (Buffer.byteLength(body) > BROWSE_RESULT_MAX_BYTES && answer.dirs.length > 0) {
    answer = { ...answer, dirs: answer.dirs.slice(0, Math.floor(answer.dirs.length / 2)) };
    body = JSON.stringify(answer);
  }
  return body;
}

/** Run one `browse_folders` command from the row's argument string. */
export async function runBrowseFolders(rawArgs: string | undefined, deps: BrowseCommandDeps = defaultDeps): Promise<BrowseOutcome> {
  const args = parseBrowseFoldersArgs(rawArgs);
  if (!args) return { error: "browse_folders needs op dirs with a path, or op find with a text" };
  if (running >= MAX_RUNNING) return { error: "still listing other folders" };
  running++;
  const work = listFolders(args, deps).catch(() => ({ error: "could not list folders" })).finally(() => { running--; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<BrowseOutcome>((resolve) => { timer = setTimeout(() => resolve({ error: "listing folders took too long" }), deps.timeoutMs ?? BROWSE_TIMEOUT_MS); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function listFolders(args: BrowseFoldersArgs, deps: BrowseCommandDeps): Promise<BrowseOutcome> {
  if (args.op === "find") return { result: capped({ home: deps.home(), dirs: await deps.find(args.q, deps.home()) }) };
  const listing = await deps.dirs(args.folder, args.hidden === true);
  return listing ? { result: capped(listing) } : { error: "path must be absolute or ~-relative" };
}
