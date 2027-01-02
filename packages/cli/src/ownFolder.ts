/**
 * Whether a folder on this machine is one the person works in, asked before
 * the daemon runs a program the folder itself supplies. Opening a file to read
 * it is not an act of trust, so a repository that was only cloned does not
 * count until an agent session has run there or the person mapped it by hand.
 *
 * The daemon's own clones (`<config dir>/reparented`) are the other half: it
 * makes one only of a repository the server knows to be the person's
 * (convex lib/ownRemote.ts), and leaves OWN_MARK inside its .git, where no
 * commit can put a file. One without the mark dates from before that rule.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfigDir } from "./config/configDir.js";
import { claudeProjectsDirsAsync } from "./claudeConfigDirs.js";
import { claudeProjectDirName } from "./projectPathResolver.js";

export const OWN_MARK = "codecast-own";
export const reparentedRoot = (configDir = defaultConfigDir()): string => path.join(configDir, "reparented");

const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** The checkout one of the daemon's clones is, when `dir` lies in one, else null. */
function daemonClone(dir: string, configDir?: string): string | null {
  const root = real(reparentedRoot(configDir));
  const rel = path.relative(root, real(dir));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return path.join(root, rel.split(path.sep)[0]!);
}

/** Say that the daemon's clone at `checkout` is of a repository the person works with. */
export function markOwnClone(checkout: string, configDir?: string): void {
  const clone = daemonClone(checkout, configDir);
  if (!clone) return;
  try { fs.writeFileSync(path.join(clone, ".git", OWN_MARK), "", { mode: 0o600 }); } catch { /* read as unmarked */ }
}

/** `dir` lies in a clone the daemon made of a repository nobody has said is the person's. */
export function unvouchedClone(dir: string, configDir?: string): boolean {
  const clone = daemonClone(dir, configDir);
  return !!clone && !fs.existsSync(path.join(clone, ".git", OWN_MARK));
}

/** The checkout around `dir` and, for a linked worktree, the main checkout it belongs to. `dir` itself outside any. */
async function checkoutsOf(dir: string): Promise<string[]> {
  for (let cur = dir; ; cur = path.dirname(cur)) {
    const git = path.join(cur, ".git");
    const st = await fsp.lstat(git).catch(() => null);
    if (st?.isDirectory()) return [cur];
    if (st?.isFile()) {
      const main = await mainCheckout(cur, git);
      return main ? [cur, main] : [cur];
    }
    if (path.dirname(cur) === cur) return [dir];
  }
}

/** The main checkout of the linked worktree at `tree`, when git's own record there points back at it: a `.git` file alone may name any folder. */
async function mainCheckout(tree: string, gitFile: string): Promise<string | null> {
  const named = /^gitdir:\s*(.+?)\s*$/m.exec(await fsp.readFile(gitFile, "utf-8").catch(() => ""))?.[1];
  if (!named) return null;
  const gitdir = real(path.resolve(tree, named));
  const m = /^(.*)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.exec(gitdir);
  const back = (await fsp.readFile(path.join(gitdir, "gitdir"), "utf-8").catch(() => "")).trim();
  return m && back && real(path.dirname(back)) === tree ? m[1]! : null;
}

const HEAD_BYTES = 64 * 1024;
/** The folders a transcript says it ran in, from its first lines. */
async function transcriptCwds(file: string): Promise<string[]> {
  const handle = await fsp.open(file, "r").catch(() => null);
  if (!handle) return [];
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    const found: string[] = [];
    for (const line of buffer.subarray(0, bytesRead).toString("utf-8").split("\n")) {
      try { const cwd = JSON.parse(line)?.cwd; if (typeof cwd === "string") found.push(cwd); } catch { /* cut off */ }
    }
    return found;
  } catch {
    return [];
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Whether Claude has run in one of `roots`. Its folder names fold every separator to "-", so a name only suggests which transcripts to ask. */
async function claudeRanIn(roots: string[], projectsDirs: string[]): Promise<boolean> {
  const names = roots.map(claudeProjectDirName);
  for (const projects of projectsDirs) {
    for (const dir of await fsp.readdir(projects).catch(() => [] as string[])) {
      if (!names.some((n) => dir === n || dir.startsWith(`${n}-`))) continue;
      const files = (await fsp.readdir(path.join(projects, dir)).catch(() => [] as string[])).filter((f) => f.endsWith(".jsonl")).slice(0, 5);
      for (const f of files) {
        if ((await transcriptCwds(path.join(projects, dir, f))).some((cwd) => roots.some((r) => within(real(cwd), r)))) return true;
      }
    }
  }
  return false;
}

/** Whether Codex holds one of `roots`, or a folder in it, as trusted: it records that when a session starts there. */
async function codexTrusts(roots: string[], home: string): Promise<boolean> {
  const text = await fsp.readFile(path.join(home, ".codex", "config.toml"), "utf-8").catch(() => "");
  for (const m of text.matchAll(/^\[projects\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]\s*\n(?:(?!\[)[^\n]*\n)*?\s*trust_level\s*=\s*"trusted"/gm)) {
    let p = m[2] ?? "";
    if (m[1] !== undefined) { try { p = JSON.parse(`"${m[1]}"`); } catch { continue; } }
    if (p && roots.some((r) => within(real(p), r))) return true;
  }
  return false;
}

export type OwnFolderDeps = { home?: string; configDir?: string; mapped?: string[]; projectsDirs?: string[] };

export async function isOwnFolder(dir: string, deps: OwnFolderDeps = {}): Promise<boolean> {
  const home = deps.home ?? os.homedir();
  const at = real(dir);
  if (daemonClone(at, deps.configDir)) return !unvouchedClone(at, deps.configDir);
  const roots = await checkoutsOf(at);
  // By hand: `project_mappings` in the person's config names it.
  const mapped = deps.mapped ?? await mappedFolders(deps.configDir ?? defaultConfigDir());
  if (mapped.some((p) => roots.includes(real(p)))) return true;
  return await codexTrusts(roots, home) || await claudeRanIn(roots, deps.projectsDirs ?? await claudeProjectsDirsAsync(home));
}

async function mappedFolders(configDir: string): Promise<string[]> {
  try {
    const map = JSON.parse(await fsp.readFile(path.join(configDir, "config.json"), "utf-8")).project_mappings;
    return map && typeof map === "object" ? Object.values(map).filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}
