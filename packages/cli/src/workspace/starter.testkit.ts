// Temporary repositories for the [setup.starter] tests: a main checkout whose
// private files hold an invented address, and the checks that say a tree is
// clean and the main checkout untouched. Nothing here opens a connection.

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** The private text: an invented address on a reserved domain. */
export const PRIVATE = "postgresql://invented@db.example.invalid/none";
export const STARTER_TEXT = "DATABASE_URL=postgresql://localhost/starter\n";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export const STARTER_TABLE = `[setup.starter]
"app/.env" = "app/.env.worktree"
"app/.env.local" = ""
`;

export interface Repo {
  root: string;
  stateDir: string;
  cleanup: () => void;
}

/**
 * A main checkout with private app/.env and app/.env.local (ignored), the tracked starter source, and a manifest.
 * `manifest` replaces the default one (a copy list naming the private files, plus the starter table).
 */
export function makeRepo(opts: { manifest?: string | null; files?: Record<string, string>; ignore?: string[] } = {}): Repo {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-starter-")));
  const stateDir = path.join(root, "..", `${path.basename(root)}-state`);
  fs.mkdirSync(stateDir, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t.t");
  git(root, "config", "user.name", "t");
  git(root, "config", "commit.gpgsign", "false");
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write(".gitignore", ["app/.env", "app/.env.local", "cfg/", "secrets/", ".codecast/workspaces/", ".codecast/worktrees/", ...(opts.ignore ?? [])].join("\n") + "\n");
  write("README.md", "test\n");
  write("app/README.md", "app\n");
  write("app/.env.worktree", STARTER_TEXT);
  const manifest = opts.manifest === undefined ? `[setup]\ncopy = ["app/.env", "app/.env.local"]\n\n${STARTER_TABLE}` : opts.manifest;
  if (manifest !== null) write(".codecast/workspace.toml", manifest);
  for (const [rel, text] of Object.entries(opts.files ?? {})) write(rel, text);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  write("app/.env", `DATABASE_URL=${PRIVATE}\n`);
  write("app/.env.local", `SECRET_URL=${PRIVATE}\n`);
  return { root, stateDir, cleanup: () => {
    try { git(root, "worktree", "prune"); } catch { /* gone */ }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  } };
}

/** Commit the given files in `root` (paths relative to it). */
export function commitFiles(root: string, files: Record<string, string | null>, message = "change"): string {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    if (text === null) { fs.rmSync(abs, { force: true }); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
}

/**
 * Throws unless `tree` is clean: every file walked (ignored ones too, links followed) holds no private text, and no
 * link under it leads out of it.
 */
export function assertClean(tree: string, opts: { skip?: (rel: string) => boolean } = {}): void {
  const real = fs.realpathSync(tree);
  const visit = (dir: string, seen: Set<string>) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const rel = path.relative(real, abs);
      if (opts.skip?.(rel)) continue;
      const lst = fs.lstatSync(abs);
      if (lst.isSymbolicLink()) {
        let target: string;
        try { target = fs.realpathSync(abs); } catch { throw new Error(`${rel} is a dangling link`); }
        if (target !== real && !target.startsWith(`${real}${path.sep}`)) throw new Error(`${rel} leads out of the tree to ${target}`);
      }
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) {
        const key = `${st.dev}:${st.ino}`;
        if (seen.has(key)) continue;
        visit(abs, new Set([...seen, key]));
      } else if (st.isFile() && fs.readFileSync(abs).includes(PRIVATE)) {
        throw new Error(`${rel} holds the private text`);
      }
    }
  };
  visit(real, new Set());
}

export interface FileMark { hash: string; size: number; mtimeMs: number; ino: number }

export function markOf(file: string): FileMark {
  const st = fs.statSync(file);
  return { hash: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"), size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
}

/** What the main checkout holds outside git's own folder and codecast's worktrees: its file list and its private files' marks. */
export function mainSnapshot(root: string): { files: string[]; marks: Record<string, FileMark> } {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.relative(root, path.join(dir, e.name));
      if (rel === ".git" || rel === ".codecast/worktrees" || rel === ".codecast/workspaces" || rel === ".codecast/logs" || rel === ".codecast/.gitignore") continue;
      files.push(rel + (e.isDirectory() ? "/" : ""));
      if (e.isDirectory() && !e.isSymbolicLink()) walk(path.join(dir, e.name));
    }
  };
  walk(root);
  return { files: files.sort(), marks: { "app/.env": markOf(path.join(root, "app/.env")), "app/.env.local": markOf(path.join(root, "app/.env.local")) } };
}

/** A post-checkout hook in the main repository that runs `body` in each new worktree (never in the main checkout). */
export function installHook(root: string, body: string): void {
  const hook = path.join(root, ".git", "hooks", "post-checkout");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\nMAIN=${JSON.stringify(root)}\nTOP=$(git rev-parse --show-toplevel)\n[ "$TOP" = "$MAIN" ] && exit 0\ncd "$TOP" || exit 0\n${body}\nexit 0\n`, { mode: 0o755 });
}
