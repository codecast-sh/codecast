// Credential files a move never copies to another machine.
//
// A move carries a checkout's gitignored setup files along, and a plain folder
// whole, so a key only this machine should hold went wherever a session did.
// The files named here stay, and everything under a folder named here. They are
// matched by the end of their path, so a worktree, a second clone, or a folder
// that holds the repository counts too.
// Anything that leaves the answer open refuses the move before it copies.
// A cloud start, a folder sync and `cast cloud` leave them too: the program
// that reads a folder for all three skips them (cloud/syncSide.ts), and
// refuseCommitsHolding reads the commits they send.

import { execFileSync } from "../proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";
import { readConfigFile, sharedConfigFile } from "../config/sharedConfig.js";
import { deepestRealPathSync } from "../realPath.js";
import { validateRelativePath } from "../workspace/copyFiles.js";
import { mainCheckoutOf } from "../mainCheckout.js";
import { ManifestError } from "../workspace/manifest.js";
import { startersAtHand } from "../workspace/starter.js";

/** Left behind on every machine; `cast config move_leave_behind` adds to them. */
export const LEFT_BEHIND_BY_DEFAULT: readonly string[] = ["packages/convex/.env.local", "outreach/backend/.env"];

/** Folders a folder move never carries, at any depth. */
export const FOLDER_EXCLUDED_NAMES: readonly string[] = ["node_modules", ".git", ".conductor", "dist", ".next", ".DS_Store"];

/**
 * The refs a first move bundles for the host: all but codecast's hidden
 * snapshots and the stash, which a clone never keeps as refs but whose
 * contents would still cross.
 */
export const SENT_REFS: readonly string[] = ["--exclude=refs/codecast/*", "--exclude=refs/stash", "--all"];

const refuse = (why: string): Error => new Error(`refused: ${why}; nothing was copied`);

/**
 * The [setup.starter] paths of the repository around `at` (its manifest and its main checkout's): they stay on their
 * own machine like the names above, on both sides of a move or sync. None outside a repository. Throws when a
 * manifest cannot be read, so nothing is copied on a guess.
 */
export function starterNamesFor(at: string | undefined): string[] {
  if (!at) return [];
  let dir = at;
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) dir = path.dirname(dir);
  let top: string;
  try {
    top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return [];
  }
  if (!top) return [];
  try {
    return Object.keys(startersAtHand([top]));
  } catch (err) {
    if (err instanceof ManifestError) throw refuse(`the workspace manifest of ${top} cannot be read, so the files to leave behind are unknown`);
    throw err;
  }
}

/** Whether the link at `root/rel` is a starter path's, leading to the main checkout's same file: left behind, never a refusal. */
function starterLinkToMain(root: string, rel: string, starters: readonly string[]): boolean {
  if (!starters.some((n) => fold(n) === fold(rel))) return false;
  const main = mainCheckoutOf(root);
  if (!main) return false;
  try { return fs.realpathSync(path.join(root, rel)) === fs.realpathSync(path.join(main, rel)); } catch { return false; }
}

/** The names that stay: the defaults, this machine's own, and the starter paths of the repository at `root`. Throws when its config cannot be read. */
export function leaveBehindNames(configFile = sharedConfigFile(defaultConfigDir()), root?: string): string[] {
  let own: unknown;
  if (fs.lstatSync(configFile, { throwIfNoEntry: false })) {
    const config = readConfigFile(configFile);
    if (!config) throw refuse(`${configFile} cannot be read, so the files to leave behind are unknown`);
    own = config.move_leave_behind;
  }
  if (own !== undefined && typeof own !== "string") throw refuse("move_leave_behind in the config is not a comma-separated list");
  const added = (own ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  for (const name of added) {
    try { validateRelativePath(name); } catch { throw refuse(`move_leave_behind names ${JSON.stringify(name)}, which is not a path inside a repository`); }
    if (/[*?[\]{}!]/.test(name)) throw refuse(`move_leave_behind names ${JSON.stringify(name)}, but it takes exact paths, not patterns`);
  }
  return [...new Set([...LEFT_BEHIND_BY_DEFAULT, ...added, ...starterNamesFor(root)])];
}

// macOS opens a file under any case of its name.
const fold = (p: string) => p.normalize("NFC").toLowerCase();

/** Whether `rel` under `root` is a named file, or sits in a named folder there. */
export function isLeftBehind(root: string, rel: string, names: readonly string[]): boolean {
  const file = fold(path.join(root, rel));
  const under = fold(`/${rel}/`);
  return names.some((n) => file.endsWith(`/${fold(n)}`) || under.includes(`/${fold(n)}/`));
}

/** `files` without the ones that stay, which are added to `left` as absolute paths. */
export function withoutLeftBehind(root: string, files: string[], left: string[] = []): string[] {
  const names = leaveBehindNames(undefined, root);
  return files.filter((rel) => {
    if (!isLeftBehind(root, rel, names)) return true;
    const file = path.join(root, rel);
    if (!left.some((l) => l === file || file.startsWith(`${l}/`))) left.push(file);
    return false;
  });
}

export function reportLeft(left: string[], say: (line: string) => void = (line) => console.error(`  ${line}`)): void {
  if (left.length) say(`left on this machine: ${left.join(", ")}`);
}

const namedPathspecs = (names: readonly string[]) => names.flatMap((n) => [`:(top,icase,glob)**/${n}`, `:(top,icase,glob)**/${n}/**`]);

function gitList(root: string, args: string[]): string[] {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: process.env, maxBuffer: 256 * 1024 * 1024 }).split("\0").filter(Boolean);
  } catch {
    throw refuse(`git could not say whether it carries the files to leave behind in ${root}`);
  }
}

/** Throws when a commit that `refs` reach, and that no remote has, holds a named file. */
export function refuseCommitsHolding(root: string, refs: readonly string[], names: readonly string[] = leaveBehindNames(undefined, root)): void {
  // The person's own log settings can hide a root commit or a merge, or add lines: every one that could is fixed here.
  const commit = gitList(root, ["-c", "log.showRoot=true", "-c", "log.follow=false", "-c", "log.showSignature=false", "log", "-1", "-z", "--format=%h", ...refs, "--full-history", "--diff-merges=separate", "--diff-filter=ACMRT", "--not", "--remotes", "--", ...namedPathspecs(names)])[0]?.trim();
  if (commit) throw refuse(`commit ${commit} in ${root} holds a file that must stay on this machine, and no remote has that commit yet`);
}

/**
 * A repository's named files that exist, as absolute paths. Throws when git
 * itself would carry one, or when one is reached through a symlink, which
 * could put its contents under another name. Git carries what HEAD or the
 * index tracks, what is not ignored, and what any commit it sends (`refs`)
 * holds that no remote has.
 */
export function leftBehindInRepo(root: string, names = leaveBehindNames(undefined, root), refs = SENT_REFS): string[] {
  // The snapshot a move sends starts from HEAD, whatever the index says since.
  const carried = gitList(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...namedPathspecs(names)])[0]
    ?? gitList(root, ["ls-tree", "-r", "-z", "--full-tree", "--name-only", "HEAD"]).find((f) => isLeftBehind(root, f, names));
  if (carried) throw refuse(`git carries ${carried} with the checkout (it is tracked or not ignored), and that file must stay on this machine`);
  refuseCommitsHolding(root, refs, names);
  const real = fs.realpathSync(root);
  const starters = starterNamesFor(real);
  return names.filter((n) => existsUnlinked(real, n, starters)).map((n) => path.join(real, n));
}

/** Whether `root/rel` exists; throws when any part of it is a symlink or cannot be read, unless it is a starter path's link to the main checkout's same file. */
function existsUnlinked(root: string, rel: string, starters: readonly string[] = []): boolean {
  let at = root;
  for (const part of rel.split("/")) {
    at = path.join(at, part);
    let stat: fs.Stats | undefined;
    try { stat = fs.lstatSync(at, { throwIfNoEntry: false }); } catch { throw refuse(`${at} cannot be read`); }
    if (!stat) return false;
    if (stat.isSymbolicLink()) {
      if (at === path.join(root, rel) && starterLinkToMain(root, rel, starters)) return true;
      // A link that does not lead to the named file hides nothing.
      if (!fs.existsSync(path.join(root, rel))) return false;
      throw refuse(`${path.join(root, rel)} is reached through the link ${at}, so its contents may also be under another name`);
    }
  }
  return true;
}

const isDir = (p: string) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();

/** Whether a folder is git's own store: a `.git`, a bare repository, or a submodule's. */
const isGitStore = (dir: string) => fs.existsSync(path.join(dir, "HEAD")) && isDir(path.join(dir, "objects")) && isDir(path.join(dir, "refs"));

const storeStays = (dir: string) => refuse(`${dir} is a git store, whose objects can hold a file that must stay on this machine even when no commit does; fetch the branch or commit you need instead`);

/**
 * The named file or folder that a file or folder sent on its own would carry,
 * or null: by its name, by the name of what it links to, because a named path
 * beside it leads there through a link, or because it holds one. Everything in
 * a folder is looked at, since all of it is sent but its `.git` folders, which
 * are added to `gits`. Throws when the path is, is in, or holds any other git store.
 */
export function leftBehindInPath(file: string, names = leaveBehindNames(undefined, file), gits: string[] = []): string | null {
  const real = deepestRealPathSync(file);
  if (isLeftBehind("/", file.slice(1), names) || isLeftBehind("/", real.slice(1), names)) return file;
  const stat = fs.statSync(real, { throwIfNoEntry: false });
  if (!stat) return null;
  for (let at = path.dirname(real); ; at = path.dirname(at)) {
    for (const n of names) {
      const named = fs.statSync(path.join(at, n), { throwIfNoEntry: false });
      if (!named) continue;
      if (named.dev === stat.dev && named.ino === stat.ino) return path.join(at, n);
      if (stat.isDirectory() && fs.realpathSync(path.join(at, n)).startsWith(real + path.sep)) return path.join(at, n);
    }
    if (at === path.dirname(at)) break;
  }
  // Up to the nearest checkout: a worktree can sit inside the bare repository it belongs to.
  for (let at = real; ; at = path.dirname(at)) {
    if (fold(path.basename(at)) === ".git" || isGitStore(at)) throw storeStays(at);
    if (at === path.dirname(at) || fs.existsSync(path.join(at, ".git"))) break;
  }
  return stat.isDirectory() ? leftBehindInFolder(real, names, gits)[0] ?? null : null;
}

/**
 * The named files and folders anywhere under a folder that moves as files, as absolute
 * paths. Throws when part of it cannot be read. A folder that is not there
 * holds none. With `gits`, the folders a move never carries are looked in too,
 * every `.git` found is added to it unread, and any other git store throws.
 */
export function leftBehindInFolder(dir: string, names = leaveBehindNames(undefined, dir), gits?: string[]): string[] {
  if (!fs.existsSync(dir)) return [];
  const root = fs.realpathSync(dir);
  const starters = starterNamesFor(root);
  const holder = names.find((n) => fold(`${root}/`).includes(`/${fold(n)}/`));
  if (holder) throw refuse(`${root} is in a folder named ${holder}, which must stay on this machine`);
  const found: string[] = [];
  const parts = names.map((n) => n.split("/"));
  const visit = (at: string): void => {
    if (gits && isGitStore(at)) throw storeStays(at);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // removed while we looked
      throw refuse(`${at} cannot be read, so it may hold a file to leave behind`);
    }
    for (const e of entries) {
      if (e.name === ".git") { gits?.push(path.join(at, e.name)); continue; }
      if (!gits && FOLDER_EXCLUDED_NAMES.includes(e.name)) continue;
      const file = path.join(at, e.name);
      if (isLeftBehind(root, path.relative(root, file), names) && (!e.isSymbolicLink() || starterLinkToMain(root, path.relative(root, file), starters))) found.push(file);
      else if (e.isDirectory()) visit(file);
      else if (e.isSymbolicLink()) {
        for (const p of parts) {
          for (let i = 1; i <= p.length; i++) {
            if (fold(file).endsWith(`/${fold(p.slice(0, i).join("/"))}`) && fs.existsSync(path.join(file, ...p.slice(i)))) {
              throw refuse(`${path.join(file, ...p.slice(i))} is reached through the link ${file}, so its contents may also be under another name`);
            }
          }
        }
      }
    }
  };
  visit(root);
  return found;
}
