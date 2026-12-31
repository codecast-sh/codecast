import * as fs from "node:fs";
import { clearPosition, getPosition, setPosition } from "./positionTracker.js";

/**
 * Writes a rebuilt transcript over the one on disk, and puts that one back when
 * the session is stopped before the rebuild has its agent running. The stop
 * itself puts it back (noteResumeStopped), so a move that reads the transcript
 * right after it stopped the session sends the real one.
 */
export type TranscriptRebuild = {
  /** Shaped as writeClaudeCodeSession and writeCodexSession take their writer. */
  write(file: string, text: string): void;
  /** The rebuild is over: from here on what is on disk stays. */
  settle(): void;
};

type Overwritten = { before: Buffer | null; position: number; written: Buffer };
const running = new Set<{ sessionId: string; files: Map<string, Overwritten> }>();

const contentOf = (file: string): Buffer | null => {
  try { return fs.readFileSync(file); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
};

export function transcriptRebuild(sessionId: string): TranscriptRebuild {
  const rebuild = { sessionId, files: new Map<string, Overwritten>() };
  return {
    write(file, text) {
      const written = Buffer.from(text), first = rebuild.files.get(file);
      const { before, position } = first ?? { before: contentOf(file), position: getPosition(file) };
      // Recorded first: a write that fails halfway is not what we wrote, and is left.
      rebuild.files.set(file, { before, position, written });
      running.add(rebuild);
      fs.writeFileSync(file, written);
    },
    settle() { running.delete(rebuild); },
  };
}

/** Puts back what the rebuilds of these ids wrote over, newest first. A file written to since is left as it is. */
export function undoRebuilds(sessionIds: string[]): void {
  for (const rebuild of [...running].reverse()) {
    if (!sessionIds.includes(rebuild.sessionId)) continue;
    running.delete(rebuild);
    for (const [file, { before, position, written }] of rebuild.files) {
      try {
        if (!contentOf(file)?.equals(written)) continue;
        if (before) fs.writeFileSync(file, before);
        else fs.unlinkSync(file);
        if (before && position) setPosition(file, position);
        else clearPosition(file);
      } catch { /* the stop goes on: a transcript that cannot be put back must not keep the agent running */ }
    }
  }
}
