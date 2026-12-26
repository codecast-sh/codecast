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

export function forgetTranscriptCopies(): void {
  copies.clear();
}
