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

const refuse = (why: string): Error => new Error(`refused to move: ${why}; nothing was copied`);

/** The names that stay: the defaults and this machine's own. Throws when its config cannot be read. */
export function leaveBehindNames(configFile = sharedConfigFile(defaultConfigDir())): string[] {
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
  return [...new Set([...LEFT_BEHIND_BY_DEFAULT, ...added])];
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
  const names = leaveBehindNames();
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
export function refuseCommitsHolding(root: string, refs: readonly string[], names: readonly string[] = leaveBehindNames()): void {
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
export function leftBehindInRepo(root: string, names = leaveBehindNames(), refs = SENT_REFS): string[] {
  // The snapshot a move sends starts from HEAD, whatever the index says since.
  const carried = gitList(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...namedPathspecs(names)])[0]
    ?? gitList(root, ["ls-tree", "-r", "-z", "--full-tree", "--name-only", "HEAD"]).find((f) => isLeftBehind(root, f, names));
  if (carried) throw refuse(`git carries ${carried} with the checkout (it is tracked or not ignored), and that file must stay on this machine`);
  refuseCommitsHolding(root, refs, names);
  const real = fs.realpathSync(root);
  return names.filter((n) => existsUnlinked(real, n)).map((n) => path.join(real, n));
}

/** Whether `root/rel` exists; throws when any part of it is a symlink or cannot be read. */
function existsUnlinked(root: string, rel: string): boolean {
  let at = root;
  for (const part of rel.split("/")) {
    at = path.join(at, part);
    let stat: fs.Stats | undefined;
    try { stat = fs.lstatSync(at, { throwIfNoEntry: false }); } catch { throw refuse(`${at} cannot be read`); }
    if (!stat) return false;
    if (stat.isSymbolicLink()) {
      // A link that does not lead to the named file hides nothing.
      if (!fs.existsSync(path.join(root, rel))) return false;
      throw refuse(`${path.join(root, rel)} is reached through the link ${at}, so its contents may also be under another name`);
    }
  }
  return true;
}

/** Throws when a repository's own store holds a named file: staged, or in a commit no remote has. */
function refuseStoreHolding(repo: string, names: readonly string[]): void {
  const staged = gitList(repo, ["ls-files", "-z", "--cached", "--", ...namedPathspecs(names)])[0];
  if (staged) throw refuse(`the repository in ${repo} holds ${staged}, which must stay on this machine`);
  refuseCommitsHolding(repo, ["--all", "--reflog"], names);
}

/**
 * The named file or folder that a file or folder sent on its own would carry,
 * or null: by its name, by the name of what it links to, because a named path
 * beside it leads there through a link, or because it holds one. Everything in
 * a folder is looked at, since all of it is sent.
 */
export function leftBehindInPath(file: string, names = leaveBehindNames()): string | null {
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
  const store = /^(.*)\/\.git(?:\/objects(?:\/.*)?)?$/.exec(real);
  if (store) refuseStoreHolding(store[1] || "/", names);
  return stat.isDirectory() ? leftBehindInFolder(real, names, true)[0] ?? null : null;
}

/**
 * The named files and folders anywhere under a folder that moves as files, as absolute
 * paths. Throws when part of it cannot be read. A folder that is not there
 * holds none. `everything` looks in the folders a move never carries too.
 */
export function leftBehindInFolder(dir: string, names = leaveBehindNames(), everything = false): string[] {
  if (!fs.existsSync(dir)) return [];
  const root = fs.realpathSync(dir);
  const holder = names.find((n) => fold(`${root}/`).includes(`/${fold(n)}/`));
  if (holder) throw refuse(`${root} is in a folder named ${holder}, which must stay on this machine`);
  const found: string[] = [];
  const parts = names.map((n) => n.split("/"));
  const visit = (at: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // removed while we looked
      throw refuse(`${at} cannot be read, so it may hold a file to leave behind`);
    }
    for (const e of entries) {
      if (everything && e.name === ".git" && e.isDirectory()) refuseStoreHolding(at, names);
      if (e.name === ".git" || (!everything && FOLDER_EXCLUDED_NAMES.includes(e.name))) continue;
      const file = path.join(at, e.name);
      if (isLeftBehind(root, path.relative(root, file), names) && !e.isSymbolicLink()) found.push(file);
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
