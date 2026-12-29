import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { claudeProjectsDirs, inheritedClaudeProjectsDir } from "./claudeConfigDirs.js";
import { localClaudeProjectDirName } from "./projectPathResolver.js";

// A Claude session that moved folders has a transcript under each, all with its id. The session-file index holds one path
// per id, whichever its walk met first, so a resume could start the agent on a copy days old and write that over the
// newest one (jx7ez1ez went back three days, seven times in one day, 2026-12-26). The index notes every other copy it
// meets here, and a lookup answers with the one written last. Ids with a single transcript cost nothing.

const copies = new Map<string, Set<string>>();

/** `<projects>/<folder>/<id>.jsonl`: a session's own transcript, not a subagent's or a workflow's nested under one. */
const isTopLevel = (file: string) => path.basename(path.dirname(path.dirname(file))) === "projects";

export function noteTranscriptCopies(sessionId: string, a: string, b: string): void {
  if (a === b || !isTopLevel(a) || !isTopLevel(b)) return;
  const known = copies.get(sessionId) ?? new Set<string>();
  copies.set(sessionId, known.add(a).add(b));
}

/** The copy of `sessionId`'s transcript written last; `file` itself when it is as new as any, or the only one. */
export function newestTranscriptCopy(sessionId: string, file: string): string {
  const known = copies.get(sessionId);
  if (!known || !isTopLevel(file)) return file;
  const written = (p: string) => { try { return fs.statSync(p).mtimeMs; } catch { return -1; } };
  let newest = file, at = written(file);
  for (const copy of known) {
    const t = copy === file ? at : written(copy);
    if (t < 0) known.delete(copy);
    else if (t > at) { newest = copy; at = t; }
  }
  if (known.size < 2) copies.delete(sessionId);
  return newest;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSessionUuid(id: unknown): id is string {
  return typeof id === "string" && UUID.test(id);
}

/** The copy of a session's transcript written last, asked of every project folder on disk rather than the index. */
export function findClaudeTranscript(projectsDirs: string[], sessionId: string): string | null {
  if (!isSessionUuid(sessionId)) return null;
  let best: { jsonl: string; mtime: number } | null = null;
  for (const projectsDir of projectsDirs) {
    let dirs: fs.Dirent[];
    try { dirs = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch { continue; }
    for (const d of dirs) {
      if (!d.isDirectory() || d.name.startsWith(".")) continue;
      const jsonl = path.join(projectsDir, d.name, `${sessionId}.jsonl`);
      const st = fs.lstatSync(jsonl, { throwIfNoEntry: false });
      if (st?.isFile() && (!best || st.mtimeMs > best.mtime)) best = { jsonl, mtime: st.mtimeMs };
    }
  }
  return best?.jsonl ?? null;
}

/**
 * Puts a copy of `from` at `to`, whole or not at all: a copy cut off by a full disk or a killed daemon would be the
 * newest one and replace the full transcript on a later resume. It keeps the time of the original, so an old transcript
 * never passes for a new one.
 */
function copyTranscript(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const { atime, mtime } = fs.statSync(from); // before the copy: a line written meanwhile leaves the original newer
    fs.copyFileSync(from, tmp, fs.constants.COPYFILE_EXCL);
    fs.utimesSync(tmp, atime, mtime);
    fs.renameSync(tmp, to);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Whether a resume should keep the transcript already in its folder: one as new as `source`. */
function keepsNewerCopy(copy: string, source: string): boolean {
  try {
    return fs.statSync(copy).mtimeMs >= fs.statSync(source).mtimeMs;
  } catch {
    return false;
  }
}

export interface PlaceTranscript { sessionId: string; cwd: string; projectsDirs?: string[]; into?: string; known?: string; log?: (line: string) => void }

/**
 * Puts the newest of a session's transcripts where `claude --resume` in `cwd` reads it, and answers with the file Claude
 * will resume. Every resume on this machine calls this before it launches (a pane, an SDK host, `cast resume`, `cast exec
 * --resume`, a parked trigger run): Claude takes the copy in its own
 * folder's project dir however old it is, and looks elsewhere only when that dir has none. So a failed copy throws when
 * an older transcript sits there, and otherwise leaves Claude to find the newest itself. `known` is a transcript the
 * search cannot see, `into` the project dir of a profile the session runs under.
 */
export function placeNewestTranscript(o: PlaceTranscript): string | null {
  const source = findClaudeTranscript(o.projectsDirs ?? claudeProjectsDirs(), o.sessionId) ?? o.known;
  if (!source) return null;
  const desired = path.join(o.into ?? inheritedClaudeProjectsDir(), localClaudeProjectDirName(o.cwd), `${o.sessionId}.jsonl`);
  if (path.resolve(source) === path.resolve(desired) || keepsNewerCopy(desired, source)) return desired;
  try {
    copyTranscript(source, desired);
    o.log?.(`Relocated session ${o.sessionId.slice(0, 8)} JSONL into resume cwd dir (${o.cwd})`);
    return desired;
  } catch (err) {
    o.log?.(`Failed to relocate session JSONL for ${o.sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
    if (fs.existsSync(desired)) throw err;
    return source;
  }
}

/** placeNewestTranscript for a caller that reports a refusal rather than throwing it: `problem` says why not to resume. */
export function placeTranscriptOrProblem(o: PlaceTranscript): { placed: string | null; problem?: string } {
  try {
    return { placed: placeNewestTranscript(o) };
  } catch (err) {
    return { placed: null, problem: `Not resuming ${o.sessionId.slice(0, 8)}: its newest transcript could not be copied for ${o.cwd} (${err instanceof Error ? err.message : String(err)}), and the one there is older` };
  }
}

export function forgetTranscriptCopies(): void {
  copies.clear();
}
