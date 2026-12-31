// Where a deleted session's local files are looked for (temporaryLocalFiles.ts decides what happens to each).
//
// Only real directories are walked and a symlink is never entered. The rule for every step is that a folder that is
// not there (ENOENT, ENOTDIR) holds nothing, and anything else that stops a look (a folder that exists and cannot be
// read, a walk that hit its file limit) is "busy": the session is tried again later and never marked handled. A
// symlinked or otherwise odd folder is "refused" and said in the log.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Outcome } from "./temporaryLocalFiles.js";

export const code = (err: unknown) => (err as NodeJS.ErrnoException)?.code;
/** The path is not there: the only answer that means "nothing to look at". */
export const isGone = (err: unknown) => code(err) === "ENOENT" || code(err) === "ENOTDIR";
export const within = (root: string, file: string) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

type Agent = "claude" | "codex";
const busy = (agent: Agent, target: string, err: unknown): Outcome => ({ agent, action: "busy", target, reason: `cannot be read (${code(err) ?? "error"}), so its files may be the session's and it is tried again` });
const refused = (agent: Agent, target: string, reason: string): Outcome => ({ agent, action: "refused", target, reason });

type Seen = { kind: "absent" } | { kind: "unreadable"; err: unknown } | { kind: "found"; stat: fs.Stats };
/** lstat, with "not there" told apart from every other failure. */
function look(p: string): Seen {
  try { return { kind: "found", stat: fs.lstatSync(p) }; } catch (err) { return isGone(err) ? { kind: "absent" } : { kind: "unreadable", err }; }
}

/** What the lookup found: a file to decide on, or an outcome that is already final (refused, left, busy). */
export type Candidate = { root: string; file: string } | { outcome: Outcome };

/** The Claude files of one session, looked up and not touched. */
export function claudeCandidates(id: string, dirs: string[]): Candidate[] {
  const out: Candidate[] = [];
  for (const dir of dirs) {
    let root: string;
    try { root = fs.realpathSync(dir); } catch (err) { if (!isGone(err)) out.push({ outcome: busy("claude", dir, err) }); continue; }
    const projects = path.join(root, "projects");
    const top = look(projects);
    if (top.kind === "absent") continue;
    if (top.kind === "unreadable") { out.push({ outcome: busy("claude", projects, top.err) }); continue; }
    let resolved: string;
    try { resolved = fs.realpathSync(projects); } catch (err) { out.push({ outcome: isGone(err) ? refused("claude", projects, "projects does not resolve") : busy("claude", projects, err) }); continue; }
    if (!top.stat.isDirectory() || !within(root, resolved)) { out.push({ outcome: refused("claude", projects, "projects is not a real directory inside the agent directory") }); continue; }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(projects, { withFileTypes: true }); } catch (err) { if (!isGone(err)) out.push({ outcome: busy("claude", projects, err) }); continue; }
    for (const entry of entries) {
      const file = path.join(projects, entry.name, `${id}.jsonl`);
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const seen = look(file);
      if (seen.kind === "unreadable") { out.push({ outcome: busy("claude", file, seen.err) }); continue; }
      if (entry.isSymbolicLink()) {
        // Looked at, never entered: a transcript behind a linked project folder is left where it is.
        if (seen.kind === "found") out.push({ outcome: refused("claude", file, "project folder is a symlink, never followed") });
        continue;
      }
      if (seen.kind === "found") out.push({ root, file });
      // The folder beside the transcript (tool results, subagents) holds more than one file and goes in no pass: left, and said.
      const folder = path.join(projects, entry.name, id);
      // (A look that fails here would have failed on the transcript above, in the same folder: only that parent's permissions can.)
      const beside = look(folder);
      if (beside.kind === "found" && beside.stat.isDirectory()) out.push({ outcome: { agent: "claude", action: "left", target: folder, reason: "per-session folder of tool results and subagents, not removed" } });
    }
  }
  return out;
}

/** Every rollout file under a Codex home, by session id, and what stopped the look (refused and busy outcomes). */
export interface CodexIndex {
  root: string;
  files: Map<string, string[]>;
  notes: Outcome[];
}

export const MAX_WALK_FILES = 200_000;
const ROLLOUT = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** Walk `sessions` and `archived_sessions` of the Codex home, real directories only. Reads one directory at a time and lets the
 *  event loop run between them, since a long history holds many thousands of files and the daemon shares this loop. Null: no Codex
 *  home. A home that cannot be read, a folder that cannot be listed and a walk past `maxFiles` entries are busy notes. */
export async function buildCodexIndex(home: string, maxFiles = MAX_WALK_FILES): Promise<CodexIndex | null> {
  let root: string;
  try { root = fs.realpathSync(home); } catch (err) { return isGone(err) ? null : { root: home, files: new Map(), notes: [busy("codex", home, err)] }; }
  const index: CodexIndex = { root, files: new Map(), notes: [] };
  let seen = 0;
  let truncated = false;
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries: fs.Dirent[] = [];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (err) { if (!isGone(err)) index.notes.push(busy("codex", dir, err)); return; }
    for (const entry of entries) {
      if (++seen > maxFiles) { truncated = true; return; }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 5) await visit(full, depth + 1); continue; }
      const id = ROLLOUT.exec(entry.name)?.[1]?.toLowerCase();
      if (id) index.files.set(id, [...(index.files.get(id) ?? []), full]);
    }
  };
  for (const name of ["sessions", "archived_sessions"]) {
    const top = path.join(root, name);
    const seenTop = look(top);
    if (seenTop.kind === "absent") continue;
    if (seenTop.kind === "unreadable") { index.notes.push(busy("codex", top, seenTop.err)); continue; }
    let inside = false;
    try { inside = seenTop.stat.isDirectory() && within(root, fs.realpathSync(top)); } catch (err) { if (!isGone(err)) index.notes.push(busy("codex", top, err)); continue; }
    if (!inside) { index.notes.push(refused("codex", top, "is not a real directory inside the codex home, never followed")); continue; }
    await visit(top, 0);
  }
  if (truncated) index.notes.push({ agent: "codex", action: "busy", target: root, reason: `the walk stopped at its file limit (${maxFiles}), so a rollout may be past it and the session is tried again` });
  return index;
}

/** The saved Codex profiles' homes (`<codecast dir>/codex-accounts/<name>`): a thread that ran under a profile is copied into the home the profile runs in
 *  (codexThreadHome.ts copyThreadRollouts), so a deleted session's rollout can sit there beside the machine home's. Only real directories are homes. A
 *  profile folder that is a symlink is refused and said, and a folder of profiles that cannot be read is busy: both may hide a copy. */
export function codexProfileHomes(profilesDir: string): { homes: string[]; notes: Outcome[] } {
  const out = { homes: [] as string[], notes: [] as Outcome[] };
  const seen = look(profilesDir);
  if (seen.kind === "absent") return out;
  if (seen.kind === "unreadable") { out.notes.push(busy("codex", profilesDir, seen.err)); return out; }
  if (!seen.stat.isDirectory()) { out.notes.push(refused("codex", profilesDir, "the profiles folder is not a real directory, never followed")); return out; }
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }); } catch (err) { if (!isGone(err)) out.notes.push(busy("codex", profilesDir, err)); return out; }
  for (const entry of entries) {
    const home = path.join(profilesDir, entry.name);
    if (entry.isSymbolicLink()) out.notes.push(refused("codex", home, "a profile home that is a symlink is never followed"));
    else if (entry.isDirectory()) out.homes.push(home);
  }
  return out;
}
