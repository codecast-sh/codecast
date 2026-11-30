// A session whose work drifted into another repo (ct-103570). A session's
// workspace is fixed at start from its folder; one that started in a team
// repo and did all its work in a personal one sat where teammates could read
// it. The daemon feeds each synced batch of messages through a tracker; when
// one repo other than the session's own holds the session's recent
// path-bearing calls, the daemon reports it (convex folderMove.reportFolderDrift),
// and the server decides whether that repo belongs to another workspace.
//
// Pure apart from reading `.git` entries while walking up from a folder.

import * as fs from "node:fs";
import * as path from "node:path";

export type DriftToolCall = { name: string; input: Record<string, unknown> };
export type DriftMessage = { timestamp: number; toolCalls?: DriftToolCall[] };

/** Repos with fewer calls than this never fire. */
export const DRIFT_MIN_CALLS = 3;
/** The share of the session's counted calls the repo must hold. */
export const DRIFT_MIN_SHARE = 0.75;
/** Only calls this recent count: a first sync of old history is not drift happening now. */
export const DRIFT_RECENT_MS = 60 * 60_000;
/** A cached "no repo here" is asked again after this, so a fresh clone is seen. */
const NO_REPO_TTL_MS = 10 * 60_000;
/** Past this many entries a cache (folders, sessions) starts over. */
const CACHE_CAP = 5_000;

// Tools that name one file; the folder holding it is what counts.
const FILE_TOOLS: Record<string, string> = { Read: "file_path", Edit: "file_path", Write: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };
// Tools that name a folder to search.
const SEARCH_TOOLS: Record<string, string> = { Grep: "path", Glob: "path" };
// Shell tools whose input carries the command and, for Codex, the folder it runs in.
const SHELL_TOOLS = new Set(["Bash", "shell", "shell_command", "exec_command", "local_shell"]);
const SHELL_OPERATORS = new Set(["&&", "||", ";", "|", "&", "(", ")", "{", "}", "then", "do", "else"]);
// `bash -lc "cd x && …"`: the command a shell flag hands over starts there too.
const SHELL_COMMAND_FLAGS = new Set(["-c", "-lc", "-ic", "-lic"]);

function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

/** A shell command's words, with `&&`, `;`, `|` and friends as words of their own and quotes dropped. */
function shellWords(command: string): string[] {
  return command
    .replace(/["']/g, " ")
    .replace(/(&&|\|\||[;|&()\n])/g, " $1 ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * The folders a shell command changes into: each `cd`/`pushd` target,
 * relative ones against `cwd`. Other paths a command mentions don't count: a
 * heredoc, a commit message or a message body names paths without working there.
 */
export function shellCdTargets(command: string, cwd: string, home: string): string[] {
  const words = shellWords(command);
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const prev = words[i - 1];
    const atCommandStart = i === 0 || SHELL_OPERATORS.has(prev) || SHELL_COMMAND_FLAGS.has(prev);
    if (!atCommandStart || (word !== "cd" && word !== "pushd")) continue;
    const target = words[i + 1];
    if (target && !SHELL_OPERATORS.has(target) && !target.startsWith("-")) out.push(path.resolve(cwd, expandHome(target, home)));
    i++;
  }
  return out;
}

/** The folders a Codex patch touches (`*** Update File: x`). */
function patchFolders(patch: string, cwd: string, home: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    out.push(path.dirname(path.resolve(cwd, expandHome((m[1] ?? m[2]).trim(), home))));
  }
  return out;
}

/** A JS string literal's value, from the text after its opening quote. */
function jsStringAt(code: string, start: number, quote: string): string | null {
  let out = "";
  for (let i = start; i < code.length; i++) {
    const ch = code[i];
    if (ch === quote) return out;
    if (ch === "\\") {
      const next = code[++i];
      out += next === "n" ? "\n" : next === "t" ? "\t" : next ?? "";
    } else out += ch;
  }
  return null;
}

/** A `key: "value"` field's value in a JS object literal, or null. */
function jsField(code: string, key: string): string | null {
  const m = new RegExp(`\\b${key}["']?\\s*:\\s*(["'\`])`).exec(code);
  return m ? jsStringAt(code, m.index + m[0].length, m[1]) : null;
}

/** The commands a Codex `exec` script runs: each `tools.exec_command({ cmd, workdir })` or `tools.exec_command("cmd")`. */
function execScriptCommands(code: string): Array<{ cmd: string; workdir: string | null }> {
  const out: Array<{ cmd: string; workdir: string | null }> = [];
  for (const m of code.matchAll(/tools\.exec_command\s*\(\s*/g)) {
    const at = m.index + m[0].length;
    const open = code[at];
    if (open === '"' || open === "'" || open === "`") {
      const cmd = jsStringAt(code, at + 1, open);
      if (cmd !== null) out.push({ cmd, workdir: null });
      continue;
    }
    if (open !== "{") continue;
    const close = code.indexOf("})", at);
    const body = code.slice(at, close < 0 ? undefined : close + 1);
    const cmd = jsField(body, "cmd");
    if (cmd !== null) out.push({ cmd, workdir: jsField(body, "workdir") });
  }
  return out;
}

/** The folders a shell call works in: its own folder field (Codex `cwd`/`workdir`) and the targets it changes into. */
function shellFolders(command: string, folder: string | null, cwd: string, home: string): string[] {
  const at = folder ? path.resolve(cwd, expandHome(folder, home)) : null;
  const targets = shellCdTargets(command, at ?? cwd, home);
  return at ? [at, ...targets] : targets;
}

/** The folders one tool call works in, absolute. */
export function toolCallFolders(call: DriftToolCall, cwd: string, home: string): string[] {
  const input = call.input ?? {};
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const file = str(input[FILE_TOOLS[call.name]]);
  if (FILE_TOOLS[call.name]) return file ? [path.dirname(path.resolve(cwd, expandHome(file, home)))] : [];
  if (SEARCH_TOOLS[call.name]) {
    const folder = str(input[SEARCH_TOOLS[call.name]]);
    return folder ? [path.resolve(cwd, expandHome(folder, home))] : [];
  }
  if (SHELL_TOOLS.has(call.name)) {
    const raw = input.command ?? input.cmd;
    const command = Array.isArray(raw) ? raw.map(String).join(" ") : str(raw) ?? "";
    return shellFolders(command, str(input.cwd) ?? str(input.workdir), cwd, home);
  }
  if (call.name === "exec") {
    const code = str(input.input) ?? str(input.code);
    return code ? execScriptCommands(code).flatMap((c) => shellFolders(c.cmd, c.workdir, cwd, home)) : [];
  }
  if (call.name === "apply_patch") {
    const patch = str(input.input) ?? str(input.patch);
    return patch ? patchFolders(patch, cwd, home) : [];
  }
  return [];
}

/**
 * The repo a folder is in: the nearest folder above it with a `.git`, a
 * worktree's main checkout (so a worktree of the session's own repo is its own
 * repo), or null. Only folders under the home folder count, and none under a
 * dot-folder of it (~/.claude, ~/.codex, ~/.nvm, ~/.cache…); home itself is
 * never a repo, so a dotfiles `~/.git` claims nothing. Answers are cached per
 * folder; a "no repo" answer expires so a fresh clone is recognised.
 */
export function createRepoResolver(home: string, now: () => number = Date.now): (dir: string) => string | null {
  const cache = new Map<string, { root: string | null; at: number }>();
  const gitRootAt = (dir: string): string | null => {
    const marker = path.join(dir, ".git");
    let stat: fs.Stats;
    try { stat = fs.statSync(marker); } catch { return null; }
    // A real repo's .git holds HEAD, as git checks; a stray .git folder is not one.
    if (stat.isDirectory()) return fs.existsSync(path.join(marker, "HEAD")) ? dir : null;
    try {
      const gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(marker, "utf8"))?.[1]?.trim();
      if (!gitdir) return dir;
      const parts = path.resolve(dir, gitdir).split(`${path.sep}.git${path.sep}worktrees${path.sep}`);
      return parts.length > 1 ? parts[0] : dir;
    } catch { return dir; }
  };
  return (dir: string) => {
    const start = path.resolve(dir);
    if (!start.startsWith(home + path.sep)) return null;
    if (start.slice(home.length + 1).startsWith(".")) return null;
    const t = now();
    if (cache.size > CACHE_CAP) cache.clear();
    const walked: string[] = [];
    let cur = start;
    let found: string | null = null;
    while (cur !== home && cur.startsWith(home + path.sep)) {
      const hit = cache.get(cur);
      if (hit && (hit.root !== null || t - hit.at < NO_REPO_TTL_MS)) { found = hit.root; break; }
      walked.push(cur);
      const root = gitRootAt(cur);
      if (root) { found = root; break; }
      cur = path.dirname(cur);
    }
    for (const d of walked) cache.set(d, { root: found, at: t });
    return found;
  };
}

type Tally = { total: number; byRepo: Map<string, number>; reported: Set<string> };

/**
 * Per conversation, since this daemon started: how many path-bearing calls of
 * the last hour each repo got. A call counts once for each repo it works in;
 * a call in no repo is not counted. `observe` returns the repo to report the
 * moment it reaches DRIFT_MIN_CALLS and DRIFT_MIN_SHARE of the counted calls
 * and is not the session's own, once per conversation and repo whatever the
 * report's outcome. A session whose own folder is in no repo never fires.
 */
export class FolderDriftTracker {
  private readonly tallies = new Map<string, Tally>();
  private readonly repoOf: (dir: string) => string | null;
  private readonly now: () => number;

  constructor(private readonly home: string, opts: { repoOf?: (dir: string) => string | null; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.repoOf = opts.repoOf ?? createRepoResolver(home, this.now);
  }

  observe(conversationKey: string, ownDir: string, messages: DriftMessage[]): string | null {
    const since = this.now() - DRIFT_RECENT_MS;
    const calls = messages.filter((m) => m.timestamp >= since).flatMap((m) => m.toolCalls ?? []);
    if (!calls.length || !ownDir) return null;
    const own = this.repoOf(ownDir);
    if (!own) return null;
    let tally = this.tallies.get(conversationKey);
    if (!tally) {
      if (this.tallies.size > CACHE_CAP) this.tallies.clear();
      this.tallies.set(conversationKey, (tally = { total: 0, byRepo: new Map(), reported: new Set() }));
    }
    let fire: string | null = null;
    for (const call of calls) {
      const repos = new Set<string>();
      for (const dir of toolCallFolders(call, ownDir, this.home)) {
        const repo = this.repoOf(dir);
        if (repo) repos.add(repo);
      }
      if (!repos.size) continue;
      tally.total++;
      for (const repo of repos) tally.byRepo.set(repo, (tally.byRepo.get(repo) ?? 0) + 1);
      if (fire) continue;
      for (const repo of repos) {
        if (repo === own || tally.reported.has(repo)) continue;
        const count = tally.byRepo.get(repo)!;
        if (count >= DRIFT_MIN_CALLS && count / tally.total >= DRIFT_MIN_SHARE) { fire = repo; break; }
      }
    }
    if (fire) tally.reported.add(fire);
    return fire;
  }
}
