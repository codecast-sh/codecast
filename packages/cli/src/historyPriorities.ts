// The person's priorities a file's history served: the sessions behind its
// commits (each commit's Codecast-Session trailer, else the server's other
// evidence), grouped by the priority each session serves. Three surfaces read
// it: `cast blame <file>`, `cast decisions --touching`, and the PreToolUse
// hook on an agent's own `git log` / `git blame` of a file
// (sessionTrailerHook.ts), which is where agents researching a bug meet it
// unasked: they read a file's history before they change it, and a priority's
// steps name the sessions, tasks and decisions that already worked there.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { neutralizeFrameTags } from "@codecast/shared/contracts/frameTags";
import { readSessionTrailers, resolveSessions, type BlameResolution, type CommitDescriptor, type ParsedBlame, type SessionRef } from "./blame.js";
import { git } from "./code/codeGit.js";
import { prioritiesRecentlyOn } from "./prioritiesOn.js";
import { TEMP_FILE_MODE, sweptTempDir } from "./tempFiles.js";

export type PriorityBrief = NonNullable<SessionRef["priority"]>;
export type PriorityGroup = { priority: PriorityBrief; sessions: Array<{ id: string; title: string }> };

/** Commits read per lookup: a file's recent history, which is where its live priorities are. */
const HISTORY_COMMITS = 40;
const MAX_GROUPS = 3;
const MAX_SESSIONS_SHOWN = 4;
/** How long an agent's `git log` may wait on the hook. */
const HOOK_BUDGET_MS = 4000;

/**
 * The sessions behind these refs, grouped by the priority each serves; the
 * priority with the most sessions first. Refs come newest commit first, so
 * each group's sessions do too and the ones shown are the likeliest to matter.
 */
export function groupByPriority(refs: Iterable<SessionRef>): PriorityGroup[] {
  const groups = new Map<string, PriorityGroup>();
  const seen = new Set<string>();
  for (const ref of refs) {
    if (!ref.priority || seen.has(ref.conversation_id)) continue;
    seen.add(ref.conversation_id);
    const g = groups.get(ref.priority.id) ?? { priority: ref.priority, sessions: [] };
    g.sessions.push({ id: ref.conversation_id.slice(0, 7), title: ref.title });
    groups.set(ref.priority.id, g);
  }
  return [...groups.values()].sort((a, b) => b.sessions.length - a.sessions.length);
}

/** One line per priority: id, title, state, and the sessions under it that touched these lines. */
export function formatPriorityGroups(groups: PriorityGroup[]): string[] {
  return groups.slice(0, MAX_GROUPS).map(({ priority, sessions }) => {
    const shown = sessions.slice(0, MAX_SESSIONS_SHOWN).map((s) => `${s.id} ${s.title}`).join(" · ");
    const more = sessions.length > MAX_SESSIONS_SHOWN ? ` · +${sessions.length - MAX_SESSIONS_SHOWN} more: \`cast priorities show ${priority.id}\`` : "";
    const n = sessions.length;
    return `${priority.id} ${priority.title ?? "(untitled)"} (${priority.status}) · ${n} session${n === 1 ? "" : "s"}: ${shown}${more}`;
  });
}

export const PRIORITIES_FOOTER = "`cast priorities show <id>` lists a priority's steps with their tasks, sessions and PRs; `cast read <session> --ask \"…\"` asks a session what it found and decided.";

/** The sessions behind blame's lines, newest commit first: the one that wrote each line and the one that committed it. */
export function blameRefsNewestFirst(parsed: ParsedBlame, resolution: BlameResolution): SessionRef[] {
  const timed: Array<{ ref: SessionRef; at: number }> = [];
  for (const line of parsed.lines) {
    const at = parsed.commits.get(line.sha)?.authorTime ?? 0;
    for (const ref of [resolution.byLine.get(line.content.trim()), resolution.bySha.get(line.sha)]) if (ref) timed.push({ ref, at });
  }
  return timed.sort((a, b) => b.at - a.at).map((t) => t.ref);
}

/** `cast blame`'s footer: the priorities these lines served, on stderr so stdout stays git blame's own format for editors. */
export function printBlamePriorities(parsed: ParsedBlame, resolution: BlameResolution): void {
  const lines = formatPriorityGroups(groupByPriority(blameRefsNewestFirst(parsed, resolution)));
  if (lines.length) console.error(["", "Priorities these lines served:", ...lines.map((l) => `  ${l}`), PRIORITIES_FOOTER].join("\n"));
}

type Config = { auth_token?: string; convex_url?: string };

/** The priorities behind these commits, through the server's blame resolve. Empty on any failure. */
export async function priorityGroupsForCommits(commits: CommitDescriptor[], config: Config): Promise<PriorityGroup[]> {
  if (!commits.length || !config.auth_token || !config.convex_url) return [];
  try {
    const resolution = await resolveSessions(config.convex_url.replace(".cloud", ".site"), config.auth_token, commits, undefined, []);
    // Commits come newest first (git log's order), and the server keys them by lowercase sha.
    return groupByPriority(commits.flatMap((c) => resolution.bySha.get(c.sha.toLowerCase()) ?? []));
  } catch {
    return [];
  }
}

/** `cast decisions --touching`'s priorities section: one line per priority, and no server call unless priorities are on here. */
export async function touchingPriorityLines(commits: CommitDescriptor[], config: Config): Promise<string[]> {
  if (!prioritiesRecentlyOn()) return [];
  return formatPriorityGroups(await priorityGroupsForCommits(commits, config));
}

/** The recent commits that touched these paths, with their trailer sessions. */
export async function commitsTouching(cwd: string, paths: string[]): Promise<CommitDescriptor[]> {
  let out = "";
  try {
    out = await git(cwd, ["log", `-n${HISTORY_COMMITS}`, "--format=%H", "--", ...paths], { timeoutMs: 5000 });
  } catch {
    return [];
  }
  const shas = out.split("\n").map((s) => s.trim()).filter(Boolean);
  const trailers = await readSessionTrailers(shas, cwd);
  return shas.map((sha) => ({ sha, session: trailers.get(sha) }));
}

// ── Reading an agent's shell command ────────────────────────────────────────

/** Shell words, quotes removed; separators (&&, ||, ;, |, newline) as their own words. Good enough for the commands agents type. */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let cur = "";
  let has = false;
  let quote: string | null = null;
  const push = () => { if (has) words.push(cur); cur = ""; has = false; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (c === "\\" && i + 1 < command.length) { cur += command[++i]; has = true; continue; }
    if (c === " " || c === "\t") { push(); continue; }
    if (c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
      push();
      let sep = c;
      while (i + 1 < command.length && "|&".includes(command[i + 1]) && "|&".includes(c)) sep += command[++i];
      words.push(sep);
      continue;
    }
    cur += c;
    has = true;
  }
  push();
  return words;
}

const SEPARATORS = new Set([";", "&&", "||", "|", "&", "\n", "(", ")"]);
/** git's global options that take a value as the next word. */
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/**
 * The files whose history a command reads: the paths of each `git log` or
 * `git blame` in it (after `--`, a `-L…:<path>` range, or a word naming a
 * file that exists), resolved through any `cd` or `-C` before it. Null when it
 * reads none.
 */
export function historyPathsOf(command: string, cwd: string, exists: (p: string) => boolean = fs.existsSync): { cwd: string; paths: string[] } | null {
  const words = shellWords(command);
  let dir = cwd;
  let repoDir: string | null = null;
  const paths = new Set<string>();
  let i = 0;
  while (i < words.length) {
    let end = i;
    while (end < words.length && !SEPARATORS.has(words[end])) end++;
    const seg = words.slice(i, end);
    i = end + 1;
    if (seg[0] === "cd" && seg[1]) { dir = path.resolve(dir, seg[1].replace(/^~(?=\/|$)/, os.homedir())); continue; }
    const g = seg.indexOf("git");
    if (g < 0) continue;
    let at = g + 1;
    let gitDir = dir;
    while (at < seg.length && seg[at].startsWith("-")) {
      if (seg[at] === "-C" && seg[at + 1]) gitDir = path.resolve(gitDir, seg[at + 1]);
      at += GIT_VALUE_OPTS.has(seg[at]) ? 2 : 1;
    }
    const sub = seg[at];
    if (sub !== "log" && sub !== "blame") continue;
    let afterDashes = false;
    for (let k = at + 1; k < seg.length; k++) {
      const w = seg[k];
      if (w === "--") { afterDashes = true; continue; }
      const range = !afterDashes && w.match(/^-L(.*)$/);
      if (range) {
        const spec = range[1] || seg[++k] || "";
        const file = spec.slice(spec.lastIndexOf(":") + 1);
        if (file && exists(path.resolve(gitDir, file))) paths.add(path.resolve(gitDir, file));
        continue;
      }
      if (!afterDashes && w.startsWith("-")) continue;
      if (w === "." || w === "") continue;
      const abs = path.resolve(gitDir, w);
      if (afterDashes || exists(abs)) paths.add(abs);
    }
    if (paths.size && !repoDir) repoDir = gitDir;
  }
  return paths.size && repoDir ? { cwd: repoDir, paths: [...paths] } : null;
}

// ── The PreToolUse hook ─────────────────────────────────────────────────────

/** What this session was already told: each session named (said once) and each file looked up (looked up once). */
function announcedFile(sessionId: string): string {
  return path.join(sweptTempDir("history-priorities"), sessionId.replace(/[^a-zA-Z0-9_-]/g, "_"));
}

/**
 * The hook's answer for one Bash call: the PreToolUse JSON whose
 * additionalContext names the priorities the files' history served, or "" to
 * say nothing. A session behind the lines is named once per agent session (a
 * priority comes back when another file's history shows new sessions under
 * it), and a file already looked up is not looked up again, so only the first
 * look at a file's history waits on git and the server. Nothing at all runs
 * unless priorities were on at a recent session start here (prioritiesOn.ts).
 * Never throws.
 */
export async function historyPrioritiesHookOutput(
  input: string,
  config: Config,
  lookup: (cwd: string, paths: string[]) => Promise<PriorityGroup[]> = async (cwd, paths) => priorityGroupsForCommits(await commitsTouching(cwd, paths), config),
  onHere: () => boolean = prioritiesRecentlyOn,
): Promise<string> {
  let hook: { session_id?: unknown; cwd?: unknown; tool_name?: unknown; tool_input?: { command?: unknown } };
  try { hook = JSON.parse(input); } catch { return ""; }
  const command = hook.tool_input?.command;
  if (hook.tool_name !== "Bash" || typeof command !== "string") return "";
  if (!onHere()) return "";
  const found = historyPathsOf(command, typeof hook.cwd === "string" ? hook.cwd : process.cwd());
  if (!found) return "";
  const sessionId = typeof hook.session_id === "string" ? hook.session_id : "";
  let told = new Set<string>();
  let file = "";
  if (sessionId) try { file = announcedFile(sessionId); } catch {}
  if (file) try { told = new Set(fs.readFileSync(file, "utf-8").split("\n").filter(Boolean)); } catch {}
  const unseen = found.paths.filter((p) => !told.has(p));
  if (!unseen.length) return "";
  const groups = await lookup(found.cwd, unseen);
  const fresh = groups
    .map((g) => ({ ...g, sessions: g.sessions.filter((s) => !told.has(`session:${s.id}`)) }))
    .filter((g) => g.sessions.length)
    .slice(0, MAX_GROUPS);
  const named = fresh.flatMap((g) => g.sessions.slice(0, MAX_SESSIONS_SHOWN).map((s) => `session:${s.id}`));
  if (file) try {
    fs.appendFileSync(file, [...unseen, ...named].map((l) => `${l}\n`).join(""), { mode: TEMP_FILE_MODE });
  } catch {}
  if (!fresh.length) return "";
  const names = found.paths.map((p) => path.relative(found.cwd, p) || p).slice(0, 3).join(", ");
  const context = [
    "<history-priorities>",
    `The recent commits to ${names} came from sessions under these priorities of the person's:`,
    ...formatPriorityGroups(fresh).map((l) => `- ${neutralizeFrameTags(l)}`),
    PRIORITIES_FOOTER,
    "</history-priorities>",
  ].join("\n");
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context } });
}

/** `cast _history-priorities [<hook json>]`: the hook JSON from the argument, else stdin; prints the answer or nothing. */
export async function runHistoryPrioritiesHook(arg: string | undefined, config: Config): Promise<void> {
  const input = arg ?? fs.readFileSync(0, "utf-8");
  // The agent's command waits on this hook: past the budget it runs with nothing added.
  const out = await Promise.race([
    historyPrioritiesHookOutput(input, config),
    new Promise<string>((resolve) => setTimeout(() => resolve(""), HOOK_BUDGET_MS).unref()),
  ]);
  if (out) process.stdout.write(out);
}
