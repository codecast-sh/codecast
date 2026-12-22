// Local files of a temporary session the server has hard-deleted.
//
// Only per-session files this module can name exactly go: the Claude transcript
// (<config dir>/projects/<project>/<id>.jsonl) and the Codex rollout
// (<codex home>/sessions/**/rollout-<time>-<id>.jsonl). Both are looked up inside the
// agent's own directory by walking real directories only, and each file is checked
// with lstat: a symlink is never followed, never removed, and a path that does not
// stay inside the agent directory is refused.
//
// A store that holds many sessions in one place (OpenCode's database) is only read, and
// the agent's own delete command removes the session when it is safe (temporaryOpencode.ts).
// What this cleanup does not handle (another agent's files, Claude's per-session folder
// of tool results and subagents) is left alone and the outcome says so.
//
// Nothing goes while an agent for the session runs (`isRunning`), or while the file
// was written a moment ago. Both answers are "try again later", not "left for good".
// A file written after the session expired is left for good: the server revives an
// expired session on a write newer than its expiry, so a file that moved since then holds
// work the server never took.

import * as fs from "node:fs";
import * as path from "node:path";
import { deleteOpencodeSession, type OpencodeStore } from "./temporaryOpencode.js";

export type Action = "deleted" | "left" | "refused" | "busy" | "none";
export type Agent = "claude" | "codex" | "opencode";
/** What the server says wrote the session (its agent_type) and when the session expired. */
export interface SessionInfo {
  agent_type?: string;
  expired_at?: number;
}
const HANDLED_AGENT: Record<string, Agent> = { claude_code: "claude", codex: "codex", opencode: "opencode" };

export interface Outcome {
  agent: Agent | "other" | "unknown";
  action: Action;
  /** The file or store the line is about. */
  target?: string;
  reason?: string;
}

export interface RunResult {
  code: number | null;
  output: string;
}

export interface FileDeps {
  claudeConfigDirs: () => string[];
  codexHome: () => string;
  /** An agent for this session runs on this machine. */
  isRunning: (sessionId: string) => boolean | Promise<boolean>;
  /** The agent's own delete command. Absent: the shared store is left alone. */
  runAgent?: (command: string, args: string[]) => Promise<RunResult>;
  /** The OpenCode stores to look in: the machine's and each profile's. Absent: OpenCode's database is left alone. */
  opencodeStores?: () => OpencodeStore[];
  now?: () => number;
}

/** A transcript written within this long may still be held by an agent. */
export const RECENT_WRITE_MS = 10 * 60 * 1000;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLLOUT = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const OPENCODE_ID = /^ses_[A-Za-z0-9]+$/;
const MAX_WALK_FILES = 200_000;

/** An id safe to put in a file name: no separator, no dot segment. */
export function isSafeSessionId(id: string): boolean {
  return SAFE_ID.test(id) && !id.includes("..");
}

const within = (root: string, file: string) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const code = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

/** The agent directory with its own symlinks resolved, or null when it is not there. */
function realRoot(dir: string): string | null {
  try { return fs.realpathSync(dir); } catch { return null; }
}

/** `dir` as a real directory under `root`: not a symlink, and resolving inside root. */
function realChildDir(root: string, dir: string): boolean {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    return within(root, fs.realpathSync(dir));
  } catch { return false; }
}

/** Decide on one candidate file and remove it when it is exactly a regular file inside `root`. */
function removeFile(root: string, file: string, agent: Agent, now: number, expiredAt?: number): Outcome | null {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch (err) { return code(err) === "ENOENT" || code(err) === "ENOTDIR" ? null : { agent, action: "refused", target: file, reason: `cannot inspect (${code(err) ?? "error"})` }; }
  if (stat.isSymbolicLink()) return { agent, action: "refused", target: file, reason: "is a symlink, never followed" };
  if (!stat.isFile()) return { agent, action: "refused", target: file, reason: "is not a regular file" };
  let real: string;
  try { real = fs.realpathSync(file); } catch { return { agent, action: "refused", target: file, reason: "does not resolve" }; }
  if (!within(root, real)) return { agent, action: "refused", target: file, reason: "resolves outside the agent directory" };
  if (expiredAt !== undefined && stat.mtimeMs > expiredAt) return { agent, action: "left", target: file, reason: "written after the session expired, so it may hold work the server never took" };
  if (now - stat.mtimeMs < RECENT_WRITE_MS) return { agent, action: "busy", target: file, reason: "written a moment ago" };
  // The lstat above and this unlink are two steps: a process of the same user could swap the file for a symlink in
  // between, and unlink removes the link itself, never its target. Nobody else can write here, so no lock is taken.
  try { fs.unlinkSync(file); } catch (err) { return { agent, action: "left", target: file, reason: `could not remove (${code(err) ?? "error"})` }; }
  return { agent, action: "deleted", target: file };
}

function claudeFiles(id: string, dirs: string[], now: number, expiredAt?: number): Outcome[] {
  const out: Outcome[] = [];
  for (const dir of dirs) {
    const root = realRoot(dir);
    if (!root) continue;
    const projects = path.join(root, "projects");
    if (!realChildDir(root, projects)) {
      if (fs.existsSync(projects)) out.push({ agent: "claude", action: "refused", target: projects, reason: "projects is not a real directory inside the agent directory" });
      continue;
    }
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(projects, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(projects, entry.name, `${id}.jsonl`);
      if (entry.isSymbolicLink()) {
        // Looked at, never entered: a transcript behind a linked project folder is left where it is.
        try { fs.lstatSync(file); out.push({ agent: "claude", action: "refused", target: file, reason: "project folder is a symlink, never followed" }); } catch { /* not there */ }
        continue;
      }
      if (!entry.isDirectory()) continue;
      const outcome = removeFile(root, file, "claude", now, expiredAt);
      if (outcome) out.push(outcome);
      // The folder beside the transcript (tool results, subagents) holds more than one file and goes in no pass: left, and said.
      const folder = path.join(projects, entry.name, id);
      try { if (fs.lstatSync(folder).isDirectory()) out.push({ agent: "claude", action: "left", target: folder, reason: "per-session folder of tool results and subagents, not removed" }); } catch { /* not there */ }
    }
  }
  return out;
}

/** Every rollout file under a Codex sessions dir, by session id. Real directories only. */
function walkRollouts(root: string, top: string, into: Map<string, string[]>): void {
  if (!realChildDir(root, top)) return;
  let seen = 0;
  const visit = (dir: string, depth: number) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++seen > MAX_WALK_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 5) visit(full, depth + 1); continue; }
      const id = ROLLOUT.exec(entry.name)?.[1]?.toLowerCase();
      if (!id) continue;
      into.set(id, [...(into.get(id) ?? []), full]);
    }
  };
  visit(top, 0);
}

export interface Remover {
  /** Deal with one deleted session. Empty: no local file was found. */
  remove: (sessionId: string, info?: SessionInfo) => Promise<Outcome[]>;
}

/** A remover for one pass over several sessions: the Codex tree is walked once, lazily. */
export function createRemover(deps: FileDeps): Remover {
  const now = () => (deps.now ?? Date.now)();
  let codex: { root: string; files: Map<string, string[]> } | null | undefined;
  const codexIndex = () => {
    if (codex !== undefined) return codex;
    const root = realRoot(deps.codexHome());
    if (!root) return (codex = null);
    const files = new Map<string, string[]>();
    walkRollouts(root, path.join(root, "sessions"), files);
    walkRollouts(root, path.join(root, "archived_sessions"), files);
    return (codex = { root, files });
  };

  return {
    async remove(sessionId, info = {}) {
      if (!isSafeSessionId(sessionId)) return [{ agent: "unknown", action: "refused", reason: "the id is not a plain file name" }];
      // The server names the agent: look for that agent's files only, and say so for one this cleanup does not handle.
      const known = info.agent_type ? HANDLED_AGENT[info.agent_type] : undefined;
      if (info.agent_type && !known) return [{ agent: "other", action: "left", target: `${info.agent_type} files`, reason: "this cleanup does not handle that agent's files" }];
      const outcomes: Outcome[] = [];
      const claude = !known || known === "claude" ? claudeFiles(sessionId, deps.claudeConfigDirs(), 0) : []; // a dry look: no deletion yet
      const index = (!known || known === "codex") && UUID.test(sessionId) ? codexIndex() : null;
      const rollouts = index?.files.get(sessionId.toLowerCase()) ?? [];
      const opencode = (!known || known === "opencode") && OPENCODE_ID.test(sessionId);
      if (!claude.length && !rollouts.length && !opencode) return [];
      if (await deps.isRunning(sessionId)) return [{ agent: "unknown", action: "busy", reason: "an agent for this session runs on this machine" }];
      if (claude.length) outcomes.push(...claudeFiles(sessionId, deps.claudeConfigDirs(), now(), info.expired_at));
      if (index) for (const file of rollouts) outcomes.push(removeFile(index.root, file, "codex", now(), info.expired_at) ?? { agent: "codex", action: "none", target: file });
      if (opencode) {
        const outcome = await deleteOpencodeSession(sessionId, deps, now(), RECENT_WRITE_MS);
        if (outcome) outcomes.push(outcome);
      }
      return outcomes.filter((o) => o.action !== "none");
    },
  };
}
