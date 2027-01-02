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
 * On a machine that syncs to more than one server, a folder a rule gives to
 * another server is not listed, found or named as an entry's checkout: only the
 * default server sends this command, and `mayName` asks its scope. The check is
 * here, and not where the other commands' folders are checked (attribute.ts),
 * because that refusal names the folder and is logged.
 *
 * It runs beside the command queue (DETACHED_COMMANDS in daemon.ts) and gives
 * up after BROWSE_TIMEOUT_MS: a dead network mount can hold a listing for
 * good. A listing given up on still holds its place, so at most two stuck ones
 * pile up.
 */

import { BROWSE_RESULT_MAX_BYTES, parseBrowseFoldersArgs, type BrowseFoldersArgs } from "@codecast/shared/contracts/browseFolders";
import { listDirectories, resolveBrowsePath, type DirEntry, type DirListing } from "./browseHttp.js";
import { findDirs } from "./findDirs.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export type BrowseOutcome = { result?: string; error?: string };

/** Under the web's own wait (BROWSE_WAIT_MS), so its answer is still read. */
const BROWSE_TIMEOUT_MS = 5_000;
const MAX_RUNNING = 2;
let running = 0;

export type BrowseCommandDeps = {
  timeoutMs?: number;
  home: () => string;
  dirs: (path: string, hidden: boolean, keep: Keep) => Promise<DirListing | null>;
  find: (q: string, home: string, keep: Keep) => ReturnType<typeof findDirs>;
  /** Whether the default server may be told of this folder. */
  mayName?: Keep;
};

type Keep = (folder: string) => Promise<boolean>;

// The rules resolve a folder with a synchronous realpath, which a dead mount would hold the whole daemon on, so they
// are handed one that already answered. A folder that is not there is asked about twice: as written, and with the
// links above it followed. Either rule can refuse it.
const throughLinks = async (folder: string): Promise<string> => {
  const up = path.dirname(folder);
  return fs.promises.realpath(folder).catch(async () => (up === folder ? folder : path.join(await throughLinks(up), path.basename(folder))));
};
const defaultMayName: Keep = async (folder) => {
  const scope = (await import("../servers/boot.js")).hereScope();
  if (scope.open) return true;
  const there = await fs.promises.realpath(folder).catch(() => null);
  return there ? scope.folder(there) : scope.folder(folder) && scope.folder(await throughLinks(folder));
};

const defaultDeps: BrowseCommandDeps = {
  home: () => os.homedir(),
  dirs: (path, hidden, keep) => listDirectories(path, hidden, undefined, keep),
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
  const mayName = deps.mayName ?? defaultMayName;
  const named = async <T extends { dirs: DirEntry[] }>(answer: T): Promise<BrowseOutcome> => ({
    result: capped({ ...answer, dirs: await Promise.all(answer.dirs.map(async ({ checkout, ...dir }) => (checkout && await mayName(checkout) ? { ...dir, checkout } : dir))) }),
  });
  if (args.op === "find") return named({ home: deps.home(), dirs: await deps.find(args.q, deps.home(), mayName) });
  const folder = resolveBrowsePath(args.folder, deps.home());
  if (folder && !(await mayName(folder))) return { error: "that folder is not listed here" };
  const listing = await deps.dirs(args.folder, args.hidden === true, mayName);
  return listing ? named(listing) : { error: "path must be absolute or ~-relative" };
}
