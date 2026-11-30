// Where this machine keeps its code. One enumeration, shared by everything that
// needs to know the user's projects: the daemon publishes it on the heartbeat as
// local_project_roots, and the vault registry turns it into browsable project
// vaults. Two copies of this list would mean the vault picker and the recent
// project picker disagreeing about what projects exist.

import * as fs from "fs";
import * as path from "path";
import { worktreeOfPath } from "@codecast/shared/contracts";
import { claudeProjectsDirsAsync } from "./claudeConfigDirs.js";
import { readTranscriptCwdAsync } from "./workers/transcriptObservation.js";

/** Conventional parents of a project directory. Both cases of "projects" are
 *  listed because macOS is case-insensitive but Linux is not. A cloud host
 *  keeps a checkout where the laptop keeps it (remoteRepoPath), and "work" is
 *  where hosts kept them before; both must be advertised as roots for
 *  host-native routing: a session pointed at a folder the host already holds
 *  starts there without a laptop preparing it. ~/git, ~/GitHub, ~/Developer
 *  and ~/workspace are where people keep repos too: a machine whose code sits
 *  there and nowhere else reported no projects, so every new session on it
 *  fell back to the home folder (2026-11-18, a rented Mac keeping ~/git). */
export const PROJECT_PARENT_DIRS = ["src", "dev", "Projects", "projects", "repos", "code", "work", "git", "GitHub", "Developer", "workspace"] as const;

/** Upper bound on what we report. High enough to cover a real machine, low
 *  enough that a home directory full of junk degrades instead of hanging. */
export const MAX_PROJECT_ROOTS = 300;

/**
 * First-level children of the conventional project parents that exist on this
 * host. Bounded, and no deeper than one level: the server accepts projects
 * nested below these too, so a monorepo layout like ~/dev/union/union-mobile
 * still resolves — it just isn't enumerated here.
 */
export function enumerateProjectRoots(home = process.env.HOME): string[] {
  if (!home) return [];
  const roots = new Set<string>();
  for (const parent of PROJECT_PARENT_DIRS) {
    const parentPath = path.join(home, parent);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(parentPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      // A symlinked project directory is still a project directory, so resolve
      // rather than skip — but confirm it lands on one.
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const full = path.join(parentPath, entry.name);
      try {
        if (fs.statSync(full).isDirectory()) roots.add(full);
      } catch {}
    }
  }
  return Array.from(roots).slice(0, MAX_PROJECT_ROOTS);
}

/** Per-agent config dirs in $HOME that codecast users routinely open sessions
 *  in. They live outside the conventional project parents (and are dotfiles,
 *  which the scan above skips), so without this whitelist the recent-project
 *  picker would hide them. Deliberately NOT part of enumerateProjectRoots: the
 *  vault registry shares that list, and ~/.claude is not a notes vault. */
export const AGENT_HOME_DIRS = [".claude", ".codex", ".gemini", ".cursor", ".pi", ".opencode"] as const;

/**
 * The agent home dirs that exist on this host, symlinks resolved. Resolving
 * (rather than skipping) symlinks matters because agents record the physical
 * cwd, so a `~/.claude -> ~/dotfiles/claude` link means sessions are filed
 * under the target; reporting the target is what makes them match. Deduped so
 * two links to one dir report once.
 */
export function enumerateAgentHomeDirs(home = process.env.HOME): string[] {
  if (!home) return [];
  const dirs = new Set<string>();
  for (const name of AGENT_HOME_DIRS) {
    try {
      const real = fs.realpathSync(path.join(home, name));
      if (fs.statSync(real).isDirectory()) dirs.add(real);
    } catch {}
  }
  return Array.from(dirs);
}

export async function enumerateLocalRootsAsync(home: string, started: string[] = []): Promise<string[]> {
  const missing = (error: unknown) => ['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');
  const roots = new Set<string>();
  for (const parent of PROJECT_PARENT_DIRS) {
    const parentPath = path.join(home, parent);
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(parentPath, { withFileTypes: true }); } catch (error) { if (!missing(error)) throw error; continue; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const full = path.join(parentPath, entry.name);
      try { if ((await fs.promises.stat(full)).isDirectory()) roots.add(full); } catch (error) { if (!missing(error)) throw error; }
    }
  }
  const combined = new Set([...roots].slice(0, MAX_PROJECT_ROOTS));
  for (const name of AGENT_HOME_DIRS) {
    try { const real = await fs.promises.realpath(path.join(home, name)); if ((await fs.promises.stat(real)).isDirectory()) combined.add(real); } catch (error) { if (!missing(error)) throw error; }
  }
  for (const p of started) {
    try { if ((await fs.promises.stat(p)).isDirectory()) combined.add(p); } catch (error) { if (!missing(error)) throw error; }
  }
  return [...combined].slice(0, MAX_PROJECT_ROOTS);
}

/** How long a folder a session ran in stays one of this machine's projects: the
 *  window the server's recent-folder list reads (performGetRecentProjectPaths). */
export const SESSION_FOLDER_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SESSION_FOLDERS = 100;
const sessionFolderCache = new Map<string, { mtimeMs: number; folder: string | null }>();

/**
 * The folders this machine's Claude Code sessions started in within the window,
 * worktrees folded to their checkout. Code kept outside the conventional parents
 * (a repo under ~/Desktop) was otherwise no project at all: the server dropped it
 * from recent folders, carry-over and a saved default, and every new session
 * opened in ~/.claude (2026-11-28). Claude names each project folder for its cwd,
 * so one transcript head per folder it created a session in lately gives the cwd.
 * Only folders `inScope` admits are reported: the roots reach the server and
 * anyone sharing the device, so a folder whose sessions never sync stays unnamed.
 */
export async function recentSessionFolders(home: string, inScope: (folder: string) => boolean, now = Date.now()): Promise<string[]> {
  const recent: Array<{ dir: string; mtimeMs: number }> = [];
  for (const projectsDir of await claudeProjectsDirsAsync(home)) {
    let slugs: fs.Dirent[];
    try { slugs = await fs.promises.readdir(projectsDir, { withFileTypes: true }); } catch { continue; }
    for (const slug of slugs) {
      if (!slug.isDirectory()) continue;
      const dir = path.join(projectsDir, slug.name);
      try {
        const { mtimeMs } = await fs.promises.stat(dir);
        if (now - mtimeMs <= SESSION_FOLDER_WINDOW_MS) recent.push({ dir, mtimeMs });
      } catch {}
    }
  }
  // Newest first, so the cap keeps the folders worked in most lately.
  recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const found = new Set<string>();
  for (const { dir, mtimeMs } of recent) {
    if (found.size >= MAX_SESSION_FOLDERS) break;
    try {
      // The roots refresh every 30s: read a folder's transcript again only when it changed.
      let known = sessionFolderCache.get(dir);
      if (known?.mtimeMs !== mtimeMs) {
        const transcript = (await fs.promises.readdir(dir)).find((name) => name.endsWith(".jsonl"));
        const cwd = transcript ? await readTranscriptCwdAsync(path.join(dir, transcript)) : null;
        known = { mtimeMs, folder: cwd ? sessionFolderProject(cwd, home) : null };
        sessionFolderCache.set(dir, known);
      }
      if (known.folder && inScope(known.folder)) found.add(known.folder);
    } catch {}
  }
  return [...found];
}

/** The project a session's cwd names, or null for a place that is no project:
 *  the home or above it (as a root it would admit the whole home), a hidden
 *  folder in it (~/.ssh; the agent dirs are listed on their own), ~/Library,
 *  and temp dirs. */
export function sessionFolderProject(cwd: string, home: string): string | null {
  if (!path.isAbsolute(cwd)) return null;
  // A worktree can sit inside another (.claude/worktrees/x/.codecast/worktrees/y).
  let folder = cwd.replace(/\/+$/, "");
  for (let wt = worktreeOfPath(folder); wt; wt = worktreeOfPath(folder)) folder = wt.root.replace(/\/+$/, "");
  if (!folder || folder === home || home.startsWith(folder + "/")) return null;
  if (!folder.startsWith(home + "/")) return /^\/(tmp|var|private)(\/|$)/.test(folder) ? null : folder;
  const inHome = folder.slice(home.length + 1).split("/")[0];
  return inHome.startsWith(".") || inHome === "Library" ? null : folder;
}
