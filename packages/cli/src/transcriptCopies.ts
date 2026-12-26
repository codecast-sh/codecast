import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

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

/**
 * Notes every copy of `sessionId`'s transcript on disk, asking each project folder for it. A lookup answers from the
 * copies the index has met, and while the first walk after a daemon start runs that may be the old one alone: a resume
 * calls this first, because the copy it starts the agent on becomes the newest.
 */
export async function noteEveryTranscriptCopy(sessionId: string, projectsDirs: string[]): Promise<void> {
  if (!sessionId || path.basename(sessionId) !== sessionId) return;
  const found = await Promise.all(projectsDirs.map(async (root) => {
    const folders = await fs.promises.readdir(root).catch(() => [] as string[]);
    const files = folders.map((folder) => path.join(root, folder, `${sessionId}.jsonl`));
    const there = await Promise.all(files.map((file) => fs.promises.access(file).then(() => true, () => false)));
    return files.filter((_, i) => there[i]);
  }));
  const [first, ...rest] = found.flat();
  for (const other of rest) noteTranscriptCopies(sessionId, first, other);
}

/**
 * Puts a copy of `from` at `to`, whole or not at all: a copy cut off by a full disk or a killed daemon would be the
 * newest one and replace the full transcript on a later resume. It keeps the time of the original, so an old transcript
 * never passes for a new one.
 */
export function copyTranscript(from: string, to: string): void {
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

export function forgetTranscriptCopies(): void {
  copies.clear();
}
