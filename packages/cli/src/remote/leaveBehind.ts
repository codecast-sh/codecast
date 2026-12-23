// Credential files a move never copies to another machine.
//
// A move carries a checkout's gitignored setup files along, and a plain folder
// whole, so a key only this machine should hold went wherever a session did.
// The files named here stay. They are matched by the end of their path, so a
// worktree, a second clone, or a folder that holds the repository counts too.
// Anything that leaves the answer open refuses the move before it copies.

import { execFileSync } from "../proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";
import { readConfigFile, sharedConfigFile } from "../config/sharedConfig.js";
import { validateRelativePath } from "../workspace/copyFiles.js";

/** Left behind on every machine; `cast config move_leave_behind` adds to them. */
export const LEFT_BEHIND_BY_DEFAULT: readonly string[] = ["packages/convex/.env.local", "outreach/backend/.env"];

/** Folders a folder move never carries, at any depth. */
export const FOLDER_EXCLUDED_NAMES: readonly string[] = ["node_modules", ".git", ".conductor", "dist", ".next", ".DS_Store"];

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
  }
  return [...new Set([...LEFT_BEHIND_BY_DEFAULT, ...added])];
}

// macOS opens a file under any case of its name.
const fold = (p: string) => p.normalize("NFC").toLowerCase();

/** Whether an absolute path is one of the named files. */
export function isLeftBehind(file: string, names: readonly string[]): boolean {
  return names.some((n) => fold(file).endsWith(`/${fold(n)}`));
}

/**
 * A repository's named files that exist, as absolute paths. Throws when git
 * itself would carry one (it is tracked, or not ignored), or when one is
 * reached through a symlink, which could put its contents under another name.
 */
export function leftBehindInRepo(root: string, names = leaveBehindNames()): string[] {
  let carried: string;
  try {
    carried = execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
      ...names.map((n) => `:(top,icase,glob)**/${n.replace(/[[\]*?\\]/g, "\\$&")}`)], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: process.env, maxBuffer: 64 * 1024 * 1024 });
  } catch {
    throw refuse(`git could not say whether it carries the files to leave behind in ${root}`);
  }
  const first = carried.split("\0").filter(Boolean)[0];
  if (first) throw refuse(`git carries ${first} with the checkout (it is tracked or not ignored), and that file must stay on this machine`);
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

/**
 * The named files anywhere under a folder that moves as files, as absolute
 * paths. Throws when part of it cannot be read. A folder that is not there
 * holds none.
 */
export function leftBehindInFolder(dir: string, names = leaveBehindNames()): string[] {
  if (!fs.existsSync(dir)) return [];
  const root = fs.realpathSync(dir);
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
      if (FOLDER_EXCLUDED_NAMES.includes(e.name)) continue;
      const file = path.join(at, e.name);
      if (e.isDirectory()) visit(file);
      else if (e.isSymbolicLink()) {
        for (const p of parts) {
          for (let i = 1; i <= p.length; i++) {
            if (fold(file).endsWith(`/${fold(p.slice(0, i).join("/"))}`) && fs.existsSync(path.join(file, ...p.slice(i)))) {
              throw refuse(`${path.join(file, ...p.slice(i))} is reached through the link ${file}, so its contents may also be under another name`);
            }
          }
        }
      } else if (isLeftBehind(file, names)) found.push(file);
    }
  };
  visit(root);
  return found;
}
