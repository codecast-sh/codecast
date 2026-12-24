// The Codecast-Session trailer on every commit an agent makes.
//
// Claude Code calls the PreToolUse hook (sessionTrailerHook.ts) before each
// Bash command; the hook hands commands that mention `git commit` to
// `cast _session-trailer`, which lands here. We rewrite each `git commit` in
// the command to `git commit --trailer 'Codecast-Session: <session link>'` and
// return it as the hook's updatedInput, with no permission decision, so the
// permission flow sees the command exactly as it would have (a
// `Bash(git commit:*)` rule still matches).
//
// Only a `git commit` at a command position is touched: text inside quotes,
// heredoc bodies and comments is left alone, and so are commits made by a
// script, an alias, `xargs`, or a `$(…)` substitution. The rewrite is
// idempotent: a commit that already passes the trailer is left as is.
//
// Only a session its team can see gets the trailer: a private session, or one
// in a repository not shared with a team, would put a codecast link into a
// history (a public or personal repository) whose readers cannot follow it.
// The server decides with the rule commit ingest uses to trust the link
// (isConversationTeamVisible), answers through /cli/session-links, and the
// answer is cached per session beside the local conversation map
// (localConversationMap.ts), so only a session's first commit in a while
// costs a request. When visibility cannot be learned, no trailer.
//
// Off switches, any one of which leaves commands untouched:
//   CODECAST_SESSION_TRAILER=0                    in the agent's environment
//   git config codecast.sessionTrailer false      in one repository
//   cast config session_trailer false             on this machine
// And the override that trails private sessions too:
//   CODECAST_SESSION_TRAILER=always               in the agent's environment
//   git config codecast.sessionTrailer always     in one repository
//
// Kept off index.ts's import graph: the hook runs on the fast path.

import { execFileSync } from "./proc.js";
import * as path from "node:path";
import type { CachedSessionLink } from "./localConversationMap.js";
import { SESSION_TRAILER_KEY, sessionTrailerValue } from "@codecast/shared/blame";
import { CODECAST_BASE_URL, isConvexId } from "@codecast/shared/entities";
import { callerHeaders } from "@codecast/shared/contracts/memoryCaller";

type Token =
  | { kind: "word"; text: string; end: number }
  | { kind: "op"; text: string };

const OPERATORS = ["&&", "||", ";;", "|&", "<<-", "<<<", "<<", ">>", ">&", "<&", "&>", ">|", "|", ";", "&", "(", ")", "<", ">"];
const REDIRECTS = new Set(["<<-", "<<<", "<<", ">>", ">&", "<&", "&>", ">|", "<", ">"]);
const WORD_BREAK = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);
// Words after which the next word is still a command.
const KEYWORDS = new Set(["!", "{", "}", "then", "do", "else", "elif", "if", "while", "until", "time"]);
// git's global options that take their value as the next word.
const GIT_OPTS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);

/** Index just past the quote, substitution or escape that starts at `i`. */
function skipQuoted(s: string, i: number): number {
  const ch = s[i];
  if (ch === "\\") return i + 2;
  if (ch === "'") {
    const close = s.indexOf("'", i + 1);
    return close < 0 ? s.length : close + 1;
  }
  if (ch === "$" && s[i + 1] === "'") {
    let j = i + 2;
    while (j < s.length && s[j] !== "'") j += s[j] === "\\" ? 2 : 1;
    return j + 1;
  }
  if (ch === '"' || ch === "`") {
    let j = i + 1;
    while (j < s.length && s[j] !== ch) j += s[j] === "\\" ? 2 : 1;
    return j + 1;
  }
  // $( … ) and ${ … }: balanced, quote aware.
  const open = s[i + 1];
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  let j = i + 1;
  while (j < s.length) {
    const c = s[j];
    if (c === open) depth++;
    else if (c === close && --depth === 0) return j + 1;
    if (c === "'" || c === '"' || c === "`" || c === "\\") { j = skipQuoted(s, j); continue; }
    j++;
  }
  return s.length;
}

function unquote(word: string): string {
  return word.replace(/^-/, "").replace(/['"\\]/g, "");
}

/** The command split into shell words and operators; heredoc bodies and comments are dropped. */
function tokenize(s: string): Token[] {
  const tokens: Token[] = [];
  const heredocs: { delim: string; stripTabs: boolean }[] = [];
  let heredocNext: boolean | null = null;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === " " || ch === "\t") { i++; continue; }
    if (ch === "\\" && s[i + 1] === "\n") { i += 2; continue; }
    if (ch === "\n") {
      tokens.push({ kind: "op", text: "\n" });
      i++;
      for (const { delim, stripTabs } of heredocs.splice(0)) {
        while (i < s.length) {
          const eol = s.indexOf("\n", i);
          const line = s.slice(i, eol < 0 ? s.length : eol);
          i = eol < 0 ? s.length : eol + 1;
          if ((stripTabs ? line.replace(/^\t+/, "") : line) === delim) break;
        }
      }
      continue;
    }
    if (ch === "#") {
      const eol = s.indexOf("\n", i);
      i = eol < 0 ? s.length : eol;
      continue;
    }
    const op = OPERATORS.find((o) => s.startsWith(o, i));
    if (op) {
      tokens.push({ kind: "op", text: op });
      i += op.length;
      if (op === "<<" || op === "<<-") heredocNext = op === "<<-";
      continue;
    }
    const start = i;
    while (i < s.length && !WORD_BREAK.has(s[i])) {
      const c = s[i];
      if (c === "'" || c === '"' || c === "`" || c === "\\" || (c === "$" && (s[i + 1] === "(" || s[i + 1] === "{" || s[i + 1] === "'"))) {
        i = skipQuoted(s, i);
      } else {
        i++;
      }
    }
    const text = s.slice(start, i);
    if (heredocNext !== null) {
      heredocs.push({ delim: unquote(text), stripTabs: heredocNext });
      heredocNext = null;
    }
    tokens.push({ kind: "word", text, end: i });
  }
  return tokens;
}

export interface GitCommitSite {
  /** Offset just past the `commit` word, where the flag goes. */
  offset: number;
  /** The directory the commit runs in, relative to the command's start:
   *  from an earlier `cd` in the command and git's own `-C`. */
  dir: string;
  /** This commit's own arguments already pass a Codecast-Session `--trailer`. */
  named: boolean;
}

// A `--trailer` value that names our key: `Codecast-Session: …` or `…=…`,
// in any case, with the shell quoting taken off.
const NAMES_KEY = new RegExp(`^${SESSION_TRAILER_KEY}\\s*[:=]`, "i");
const namesKey = (word: string) => NAMES_KEY.test(word.replace(/['"\\]/g, "").replace(/^\$/, ""));

function joinDir(base: string, next: string): string {
  if (next.startsWith("/") || next.startsWith("~")) return next;
  return base === "." ? next : `${base}/${next}`;
}

/** Every `git … commit` at a command position, and the directory it runs in. */
export function findGitCommits(command: string): GitCommitSite[] {
  const found: GitCommitSite[] = [];
  let commandPosition = true;
  let inGit = false;
  let inCd = false;
  let gitDir = "";
  let skipWord = false;
  let valueFor: "-C" | null = null;
  let cwd = ".";
  // The commit whose arguments are being read, and whether the last one was `--trailer`.
  let site: GitCommitSite | null = null;
  let trailerValueNext = false;
  for (const token of tokenize(command)) {
    if (token.kind === "op") {
      if (REDIRECTS.has(token.text)) { skipWord = true; continue; }
      commandPosition = true;
      inGit = inCd = false;
      site = null;
      continue;
    }
    const word = token.text;
    if (site && !skipWord) {
      if (trailerValueNext) {
        if (namesKey(word)) site.named = true;
        trailerValueNext = false;
      } else if (word === "--trailer") {
        trailerValueNext = true;
      } else if (word.startsWith("--trailer=") && namesKey(word.slice("--trailer=".length))) {
        site.named = true;
      }
      continue;
    }
    if (skipWord) {
      skipWord = false;
      if (valueFor === "-C") gitDir = joinDir(gitDir || cwd, unquote(word));
      valueFor = null;
      continue;
    }
    if (inCd) {
      if (!word.startsWith("-")) cwd = joinDir(cwd, unquote(word));
      inCd = false;
      continue;
    }
    if (inGit) {
      if (GIT_OPTS_WITH_VALUE.has(word)) { skipWord = true; valueFor = word === "-C" ? "-C" : null; continue; }
      if (word.startsWith("-")) continue;
      if (word === "commit") {
        site = { offset: token.end, dir: gitDir || cwd, named: false };
        trailerValueNext = false;
        found.push(site);
      }
      inGit = false;
      continue;
    }
    if (!commandPosition) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || KEYWORDS.has(word)) continue;
    commandPosition = false;
    inGit = word === "git";
    inCd = word === "cd";
    gitDir = "";
  }
  return found;
}

/**
 * The command with `--trailer '<trailer>'` after every `git commit` in it that
 * `keep` accepts (by the directory it runs in) and that does not already pass
 * a Codecast-Session `--trailer`, or null when there is nothing to add. Only a
 * real `--trailer` argument counts: a message that mentions the key does not.
 */
export function addCommitTrailer(command: string, trailer: string, keep: (dir: string) => boolean = () => true): string | null {
  const sites = findGitCommits(command).filter((site) => !site.named && keep(site.dir));
  if (sites.length === 0) return null;
  const flag = ` --trailer '${trailer.replace(/'/g, "'\\''")}'`;
  let out = command;
  for (const { offset } of sites.reverse()) out = out.slice(0, offset) + flag + out.slice(offset);
  return out;
}

const OFF = new Set(["0", "false", "off", "no"]);
const ALWAYS = "always";

type TrailerSetting = "off" | "on" | "always";
function trailerSetting(value: string | null | undefined): TrailerSetting {
  const v = (value ?? "").trim().toLowerCase();
  return OFF.has(v) ? "off" : v === ALWAYS ? "always" : "on";
}

export interface SessionTrailerDeps {
  env: NodeJS.ProcessEnv;
  /** `cast config session_trailer`: false turns the trailer off on this machine. */
  configEnabled: () => boolean;
  /** `git config codecast.sessionTrailer` in the command's directory, if set. */
  repoSetting: (cwd: string) => string | null;
  /** Does this git take `commit --trailer` (2.32 and later)? */
  gitTakesTrailer: () => boolean;
  /** The conversation id for an agent session id, or null. */
  conversationFor: (sessionId: string) => Promise<string | null>;
  /** Can the session's team read that conversation? Null: could not learn. */
  teamVisible: (sessionId: string, conversationId: string) => Promise<boolean | null>;
  webUrl: string;
  log: (line: string) => void;
}

/**
 * The PreToolUse hook's answer for one tool call: the JSON that rewrites the
 * command, or "" to leave it alone. Never throws and never blocks the call:
 * a commit without the trailer is always better than a commit that failed.
 */
export async function sessionTrailerHookOutput(input: string, deps: SessionTrailerDeps): Promise<string> {
  const envSetting = trailerSetting(deps.env.CODECAST_SESSION_TRAILER);
  if (envSetting === "off") return "";
  let hook: {
    session_id?: unknown;
    conversationId?: unknown;
    cwd?: unknown;
    tool_name?: unknown;
    tool_input?: Record<string, unknown>;
    toolCall?: { name?: unknown; args?: Record<string, unknown> };
  };
  try {
    hook = JSON.parse(input);
  } catch {
    return "";
  }
  const isAntigravity = hook.toolCall?.name === "run_command" && typeof hook.toolCall?.args?.CommandLine === "string";
  const sessionId = typeof hook.session_id === "string"
    ? hook.session_id
    : typeof hook.conversationId === "string"
      ? hook.conversationId
      : null;
  const command = isAntigravity ? hook.toolCall!.args!.CommandLine : hook.tool_input?.command;
  if ((!isAntigravity && hook.tool_name !== "Bash") || typeof command !== "string" || !sessionId) return "";
  // Placeholder first: the lookups below cost a process or a request, and most
  // commands that mention "git" and "commit" still add nothing.
  if (addCommitTrailer(command, "x") === null) return "";
  if (!deps.configEnabled()) return "";
  // A repository opts out by its own git config, read where each commit runs:
  // the hook's cwd is the session's, and the command may `cd` elsewhere first.
  const cwd = typeof hook.cwd === "string" ? hook.cwd : process.cwd();
  const home = deps.env.HOME ?? "";
  const settings = new Map<string, TrailerSetting>();
  const settingOf = (dir: string) => {
    const abs = path.resolve(cwd, dir.replace(/^~(?=\/|$)/, home));
    if (!settings.has(abs)) settings.set(abs, trailerSetting(deps.repoSetting(abs)));
    return settings.get(abs)!;
  };
  const keep = (dir: string) => settingOf(dir) !== "off";
  if (addCommitTrailer(command, "x", keep) === null) return "";
  if (!deps.gitTakesTrailer()) {
    deps.log("codecast: git is older than 2.32 (no `commit --trailer`); commit left without a Codecast-Session trailer");
    return "";
  }
  const conversationId = await deps.conversationFor(sessionId);
  if (!conversationId) {
    deps.log(`codecast: session ${sessionId} has not synced yet; commit left without a Codecast-Session trailer`);
    return "";
  }
  // The id comes from a local file or a server answer and lands in the
  // command and in history, so it must be exactly the id shape.
  if (!isConvexId(conversationId)) {
    deps.log(`codecast: ${JSON.stringify(conversationId.slice(0, 64))} is not a conversation id; commit left without a Codecast-Session trailer`);
    return "";
  }
  // The visibility policy, asked only when some commit is not overridden to always.
  const always = (dir: string) => envSetting === "always" || settingOf(dir) === "always";
  let visible: boolean | null = true;
  if (findGitCommits(command).some((site) => !site.named && keep(site.dir) && !always(site.dir))) {
    visible = await deps.teamVisible(sessionId, conversationId);
    if (visible !== true) {
      deps.log(visible === false
        ? "codecast: this session is private to you, so its commit gets no Codecast-Session trailer (git config codecast.sessionTrailer always adds it anyway)"
        : "codecast: could not learn whether this session is shared with a team; commit left without a Codecast-Session trailer");
    }
  }
  const trail = (dir: string) => keep(dir) && (visible === true || always(dir));
  const rewritten = addCommitTrailer(command, `${SESSION_TRAILER_KEY}: ${sessionTrailerValue(conversationId, deps.webUrl)}`, trail);
  if (!rewritten) return "";
  if (isAntigravity) {
    return JSON.stringify({
      decision: "allow",
      overwrite: { CommandLine: rewritten },
    });
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { ...hook.tool_input, command: rewritten },
    },
  });
}

/** How long a cached visibility answer is trusted before the server is asked
 *  again: sharing or unsharing a session or a repository reaches its commits
 *  within this. A request costs about half a second, so an agent committing a
 *  few times an hour pays it about once. */
export const SESSION_LINK_FRESH_MS = 30 * 60 * 1000;

export interface SessionLinkIO {
  /** The daemon's sessionId -> conversationId map (conversations.json). */
  local: () => Record<string, string>;
  cached: () => Record<string, CachedSessionLink>;
  save: (sessionId: string, link: CachedSessionLink) => void;
  /** /cli/session-links; null on any failure. */
  fetch: (sessionId: string) => Promise<{ conversation_id?: unknown; team_visible?: unknown } | null>;
  now: () => number;
}

/**
 * The hook's two lookups over the local map, the per-session cache and one
 * server request at most per run. A fresh cache entry answers without the
 * network; a stale one still answers when the server cannot be reached.
 */
export function sessionLinkLookup(io: SessionLinkIO): Pick<SessionTrailerDeps, "conversationFor" | "teamVisible"> {
  let cache: Record<string, CachedSessionLink> | null = null;
  const cachedFor = (sessionId: string) => (cache ??= io.cached())[sessionId];
  let asked: Promise<{ conversation_id: string | null; team_visible: boolean | null }> | null = null;
  const server = (sessionId: string) =>
    (asked ??= io.fetch(sessionId).then((r) => {
      const conversation_id = typeof r?.conversation_id === "string" ? r.conversation_id : null;
      const team_visible = typeof r?.team_visible === "boolean" ? r.team_visible : null;
      if (conversation_id && team_visible !== null) {
        io.save(sessionId, { conversation_id, team_visible, checked_at: io.now() });
      }
      return { conversation_id, team_visible };
    }, () => ({ conversation_id: null, team_visible: null })));
  return {
    conversationFor: async (sessionId) =>
      io.local()[sessionId] ?? cachedFor(sessionId)?.conversation_id ?? (await server(sessionId)).conversation_id,
    teamVisible: async (sessionId, conversationId) => {
      const hit = cachedFor(sessionId);
      const mine = hit && hit.conversation_id === conversationId ? hit : null;
      if (mine && io.now() - mine.checked_at < SESSION_LINK_FRESH_MS) return mine.team_visible;
      const fresh = await server(sessionId);
      if (fresh.conversation_id === conversationId && fresh.team_visible !== null) return fresh.team_visible;
      return mine ? mine.team_visible : null;
    },
  };
}

function gitTakesTrailer(): boolean {
  try {
    const m = /(\d+)\.(\d+)/.exec(execFileSync("git", ["--version"], { encoding: "utf-8", timeout: 3000 }));
    return !!m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 32));
  } catch {
    return false;
  }
}

function repoSetting(cwd: string): string | null {
  try {
    return execFileSync("git", ["-C", cwd, "config", "--get", "codecast.sessionTrailer"], {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** The session link lookup on this machine: the daemon's map, the link cache, and /cli/session-links signed in as `config`. */
export async function sessionLinkIO(config: { auth_token?: string; convex_url?: string } | null): Promise<SessionLinkIO> {
  const { readLocalConversationMap, readSessionLinkCache, writeSessionLinkCache } = await import("./localConversationMap.js");
  return {
    local: readLocalConversationMap,
    cached: () => readSessionLinkCache(),
    save: (sessionId, link) => writeSessionLinkCache(sessionId, link),
    fetch: async (sessionId) => {
      if (!config?.auth_token || !config.convex_url) return null;
      try {
        const response = await fetch(`${config.convex_url.replace(".cloud", ".site")}/cli/session-links`, {
          method: "POST",
          // The hook runs in the session it asks about, and says so (shared/contracts/memoryCaller).
          headers: { "Content-Type": "application/json", ...callerHeaders({ session: sessionId }) },
          body: JSON.stringify({ session_id: sessionId, api_token: config.auth_token }),
          signal: AbortSignal.timeout(3000),
        });
        return response.ok ? ((await response.json()) as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    },
    now: Date.now,
  };
}

/** `cast _session-trailer`: the hook's stdin in, its JSON answer out. */
export async function runSessionTrailerHook(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const input = Buffer.concat(chunks).toString("utf-8");
  // A SendMessage to a subagent promoted to its own session (subagentPromotion.ts).
  const [{ defaultConfigDir }, { readPromotedAgents, sendMessageGuardOutput }] = await Promise.all([
    import("./config/configDir.js"),
    import("./subagentPromotion.js"),
  ]);
  const denied = sendMessageGuardOutput(input, (parent) => readPromotedAgents(defaultConfigDir())[parent]);
  if (denied) return void process.stdout.write(`${denied}\n`);
  const { readAuthConfig } = await import("./config/readAuthConfig.js");
  let config: ReturnType<typeof readAuthConfig> = null;
  try {
    config = readAuthConfig(defaultConfigDir());
  } catch {
    // An unreadable config only costs the server lookup.
  }
  const out = await sessionTrailerHookOutput(input, {
    env: process.env,
    configEnabled: () => {
      const v = (config as Record<string, unknown> | null)?.session_trailer;
      return v !== false && !OFF.has(String(v ?? "").toLowerCase());
    },
    repoSetting,
    gitTakesTrailer,
    ...sessionLinkLookup(await sessionLinkIO(config)),
    webUrl: config?.web_url || CODECAST_BASE_URL,
    log: (line) => process.stderr.write(`${line}\n`),
  });
  if (out) process.stdout.write(`${out}\n`);
}
