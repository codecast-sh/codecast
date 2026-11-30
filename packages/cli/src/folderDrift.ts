// A session whose work drifted into another repo (ct-103570). A session's
// workspace is fixed at start from its folder; one that started in a team
// repo and did all its work in a personal one sat where teammates could read
// it. The daemon feeds each synced batch of tool calls through a tracker; when
// one repo other than the session's own holds the session's path-bearing
// calls, the daemon reports it (convex folderMove.reportFolderDrift), and the
// server decides whether that repo belongs to another workspace.
//
// Pure apart from reading `.git` entries while walking up from a path.

import * as fs from "node:fs";
import * as path from "node:path";

export type DriftToolCall = { name: string; input: Record<string, unknown> };

/** Repos with fewer calls than this never fire. */
export const DRIFT_MIN_CALLS = 3;
/** The share of the session's counted calls the repo must hold. */
export const DRIFT_MIN_SHARE = 0.75;

const FILE_TOOLS: Record<string, string> = {
  Read: "file_path",
  Edit: "file_path",
  Write: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
  Grep: "path",
  Glob: "path",
};
const SHELL_TOOLS = new Set(["Bash", "shell", "exec_command", "local_shell"]);
const SHELL_OPERATORS = new Set(["&&", "||", ";", "|", "&", "(", ")", "{", "}", "then", "do", "else"]);

function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

function stripQuotes(token: string): string {
  return token.replace(/^['"]+|['"]+$/g, "");
}

/** A shell command's words, with `&&`, `;`, `|` and friends as words of their own. */
function shellWords(command: string): string[] {
  return command
    .replace(/(&&|\|\||[;|&()\n])/g, " $1 ")
    .split(/\s+/)
    .map(stripQuotes)
    .filter(Boolean);
}

/**
 * The paths a shell command names: each `cd`/`pushd` target (relative ones
 * against `cwd`) and every absolute or `~/` word, including one after `=`
 * (`--out=/x`) or a redirect (`>/x`). Relative words are not paths: a command
 * with no cd runs wherever its shell is, which a transcript does not say.
 */
export function shellCommandPaths(command: string, cwd: string, home: string): string[] {
  const words = shellWords(command);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const atCommandStart = i === 0 || SHELL_OPERATORS.has(words[i - 1]);
    if (atCommandStart && (word === "cd" || word === "pushd") && words[i + 1] && !SHELL_OPERATORS.has(words[i + 1])) {
      const target = words[i + 1];
      if (!target.startsWith("-")) out.push(path.resolve(cwd, expandHome(target, home)));
      i++;
      continue;
    }
    const candidate = word.replace(/^\d*[<>]+/, "").replace(/^-[\w-]*=/, "");
    if (candidate.startsWith("/") || candidate.startsWith("~/")) out.push(path.resolve(expandHome(candidate, home)));
  }
  return out;
}

/** The files a Codex patch touches (`*** Update File: x`). */
function patchPaths(patch: string, cwd: string, home: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    const file = (m[1] ?? m[2]).trim();
    out.push(path.resolve(cwd, expandHome(file, home)));
  }
  return out;
}

/** The paths one tool call names, absolute. */
export function toolCallPaths(call: DriftToolCall, cwd: string, home: string): string[] {
  const input = call.input ?? {};
  const field = FILE_TOOLS[call.name];
  if (field) {
    const value = input[field];
    return typeof value === "string" && value ? [path.resolve(cwd, expandHome(value, home))] : [];
  }
  if (SHELL_TOOLS.has(call.name)) {
    const raw = input.command ?? input.cmd;
    const command = Array.isArray(raw) ? raw.map(String).join(" ") : typeof raw === "string" ? raw : "";
    const workdir = typeof input.workdir === "string" && input.workdir ? path.resolve(cwd, expandHome(input.workdir, home)) : null;
    const paths = shellCommandPaths(command, workdir ?? cwd, home);
    return workdir ? [workdir, ...paths] : paths;
  }
  if (call.name === "apply_patch") {
    const patch = input.input ?? input.patch;
    return typeof patch === "string" ? patchPaths(patch, cwd, home) : [];
  }
  return [];
}

/**
 * The repo a path is in: the nearest folder above it with a `.git`, a
 * worktree's main checkout (so a worktree of the session's own repo is its own
 * repo), or null. The home folder is never a repo (a dotfiles `~/.git` would
 * otherwise claim every path), and neither is anything under `~/.claude` or
 * `~/.codex`. Cached per folder walked.
 */
export function createRepoResolver(home: string): (p: string) => string | null {
  const cache = new Map<string, string | null>();
  const excluded = [path.join(home, ".claude"), path.join(home, ".codex")];
  const gitRootAt = (dir: string): string | null => {
    const marker = path.join(dir, ".git");
    let stat: fs.Stats;
    try { stat = fs.statSync(marker); } catch { return null; }
    if (stat.isDirectory()) return dir;
    try {
      const gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(marker, "utf8"))?.[1]?.trim();
      const main = gitdir?.split(`${path.sep}.git${path.sep}worktrees${path.sep}`);
      return main && main.length > 1 ? main[0] : dir;
    } catch { return dir; }
  };
  return (p: string) => {
    const start = path.resolve(p);
    if (excluded.some((x) => start === x || start.startsWith(x + path.sep))) return null;
    const walked: string[] = [];
    let dir = start;
    let found: string | null = null;
    for (;;) {
      const hit = cache.get(dir);
      if (hit !== undefined) { found = hit; break; }
      walked.push(dir);
      if (dir === home) break;
      const root = gitRootAt(dir);
      if (root) { found = root; break; }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (const d of walked) cache.set(d, found);
    return found;
  };
}

type Tally = { total: number; byRepo: Map<string, number>; reported: Set<string> };

/**
 * Per conversation, since this daemon started: how many path-bearing calls
 * each repo got. A call counts once for each repo it names; a call naming no
 * repo is not counted. `observe` returns the repo to report the moment it
 * reaches DRIFT_MIN_CALLS and DRIFT_MIN_SHARE of the counted calls and is not
 * the session's own, at most once per conversation and repo.
 */
export class FolderDriftTracker {
  private readonly tallies = new Map<string, Tally>();
  private readonly repoOf: (p: string) => string | null;

  constructor(private readonly home: string, repoOf?: (p: string) => string | null) {
    this.repoOf = repoOf ?? createRepoResolver(home);
  }

  observe(conversationKey: string, ownDir: string, calls: DriftToolCall[]): string | null {
    if (!calls.length) return null;
    let tally = this.tallies.get(conversationKey);
    if (!tally) this.tallies.set(conversationKey, (tally = { total: 0, byRepo: new Map(), reported: new Set() }));
    const own = ownDir ? this.repoOf(ownDir) : null;
    let fire: string | null = null;
    for (const call of calls) {
      const repos = new Set<string>();
      for (const p of toolCallPaths(call, ownDir || this.home, this.home)) {
        const repo = this.repoOf(p);
        if (repo) repos.add(repo);
      }
      if (!repos.size) continue;
      tally.total++;
      for (const repo of repos) tally.byRepo.set(repo, (tally.byRepo.get(repo) ?? 0) + 1);
      if (fire) continue;
      for (const repo of repos) {
        const count = tally.byRepo.get(repo)!;
        if (repo === own || tally.reported.has(repo)) continue;
        if (count >= DRIFT_MIN_CALLS && count / tally.total >= DRIFT_MIN_SHARE) { fire = repo; break; }
      }
    }
    if (fire) tally.reported.add(fire);
    return fire;
  }

  /** A report that did not reach the server: let a later batch fire it again. */
  retryLater(conversationKey: string, repo: string): void {
    this.tallies.get(conversationKey)?.reported.delete(repo);
  }
}
