// Listing the folders of another of the person's machines, for the new-session
// picker (packages/web/lib/fsBrowse.ts).
//
// On the machine the person sits at, the picker asks that machine's daemon over
// the loopback (packages/cli/src/fs/browseHttp.ts) and nothing about a folder
// ever reaches the server. A session routed at ANOTHER of their machines cannot
// be asked that way, so the picker sends the `browse_folders` daemon command
// to that machine and reads the answer from the command's row.
//
// What that costs: the folder names in the answer, and the path or the text the
// person typed, pass through the backend. The row is read-only by construction
// (a listing of directory names, never a file, never a write) and is blanked a
// minute after it was asked, answered or not (convex/daemonCommandUtils.ts, blankBrowseRow).
// daemon_commands rows are never deleted, so the blanking is what keeps the
// names from staying there.
//
// PURE isomorphic data: the browser, Convex and the daemon all import it.

/** Longest path or search text a command carries. */
export const BROWSE_PATH_MAX = 1024;
export const BROWSE_QUERY_MAX = 128;

/** How long a `browse_folders` row keeps its args, result and error. The web waits a few seconds, so a minute is generous. */
export const BROWSE_ROW_TTL_MS = 60_000;

/** The biggest answer a daemon sends (JSON bytes): a folder with thousands of entries is cut, not sent whole. */
export const BROWSE_RESULT_MAX_BYTES = 256 * 1024;

/** How long the web waits for an answer before it says the machine did not answer. */
export const BROWSE_WAIT_MS = 6_000;

// The key is `folder`, not `path`: a daemon older than the command, on a machine with rules for several servers, reads any
// `*path` key as a folder to check and writes a refused one into its log.
export type BrowseFoldersArgs =
  | { op: "dirs"; folder: string; hidden?: true }
  | { op: "find"; q: string };

const KEYS: Record<BrowseFoldersArgs["op"], readonly string[]> = {
  dirs: ["op", "folder", "hidden"],
  find: ["op", "q"],
};

function text(v: unknown, max: number): string | null {
  // A NUL cannot be in a path, and a search text longer than the cap is a mistake of the sender's.
  return typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0") ? v : null;
}

/**
 * The arguments of a `browse_folders` command, or null when they are not
 * exactly one of the two shapes. Strict: an unknown key, a wrong type, an
 * empty or oversized string and a `hidden` other than `true` all refuse.
 * Takes the JSON string a command row carries or the parsed object.
 */
export function parseBrowseFoldersArgs(raw: unknown): BrowseFoldersArgs | null {
  let value = raw;
  if (typeof raw === "string") {
    if (raw.length > BROWSE_PATH_MAX + 64) return null;
    try { value = JSON.parse(raw); } catch { return null; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const a = value as Record<string, unknown>;
  const op = a.op;
  if (op !== "dirs" && op !== "find") return null;
  if (Object.keys(a).some((k) => !KEYS[op].includes(k))) return null;
  if (op === "find") {
    const q = text(a.q, BROWSE_QUERY_MAX);
    return q === null ? null : { op, q };
  }
  const folder = text(a.folder, BROWSE_PATH_MAX);
  if (folder === null) return null;
  if (a.hidden !== undefined && a.hidden !== true) return null;
  return a.hidden === true ? { op, folder, hidden: true } : { op, folder };
}

/** One folder as the picker draws it (the same shape the loopback answers). */
export type BrowseDir = { name: string; path: string; repo: boolean; checkout?: string };
export type BrowseListing = { home: string; path: string; exists: boolean; dirs: BrowseDir[] };
export type BrowseFound = { home: string; dirs: BrowseDir[] };

function isDir(d: unknown): d is BrowseDir {
  if (!d || typeof d !== "object") return false;
  const x = d as Record<string, unknown>;
  return typeof x.name === "string" && typeof x.path === "string" && typeof x.repo === "boolean" && (x.checkout === undefined || typeof x.checkout === "string");
}

function dirsOf(v: unknown): BrowseDir[] | null {
  return Array.isArray(v) && v.every(isDir) ? v.map((d) => ({ name: d.name, path: d.path, repo: d.repo, ...(d.checkout !== undefined ? { checkout: d.checkout } : {}) })) : null;
}

/** A daemon's answer to `{op:"dirs"}`, checked and copied, or null when it is not one. */
export function readBrowseListing(raw: unknown): BrowseListing | null {
  let v: unknown = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return null; } }
  if (!v || typeof v !== "object") return null;
  const x = v as Record<string, unknown>;
  const dirs = dirsOf(x.dirs);
  if (typeof x.home !== "string" || typeof x.path !== "string" || typeof x.exists !== "boolean" || !dirs) return null;
  return { home: x.home, path: x.path, exists: x.exists, dirs };
}

/** A daemon's answer to `{op:"find"}`, checked and copied, or null when it is not one. */
export function readBrowseFound(raw: unknown): BrowseFound | null {
  let v: unknown = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return null; } }
  if (!v || typeof v !== "object") return null;
  const x = v as Record<string, unknown>;
  const dirs = dirsOf(x.dirs);
  return typeof x.home === "string" && dirs ? { home: x.home, dirs } : null;
}
