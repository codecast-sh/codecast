// A station that is only queued when the round's review has already asked for changes is stopped there: the run goes to
// its fix whatever the station would say, and codecast's typecheck can wait three hours for a machine (ct-116989). The
// station's script says that it waits, by a mark in the file STATION_QUEUED_ENV names (stationQueue.ts); taking that
// file is what stops it, so one that has started runs to its end.
import * as fs from "node:fs";
import type { WorkflowNode } from "./types";

/** The environment variable naming the file a script station keeps while it only waits in a queue. */
export const STATION_QUEUED_ENV = "CAST_STATION_QUEUED";
/** There once nobody waits for the station any more: one whose place in a queue is the server's to give up (checkCi.ts)
 *  gives it up first, and marks itself only then. */
const unwantedFile = (file: string) => `${file}.unwanted`;
/** How often a station nobody waits for any more is asked whether it is queued. */
const LOOK_MS = 1_000;

/** What a station's mark says: what waits, and which parts of it had passed. */
export type Queued = { what: string; passed: string[] };

/** Take a station's mark, or null when it is not waiting. */
export function takeQueued(file: string): Queued | null {
  const mine = `${file}.taken`;
  try { fs.renameSync(file, mine); } catch { return null; }
  let said = "";
  try { said = fs.readFileSync(mine, "utf-8"); } catch {} finally { fs.rmSync(mine, { force: true }); }
  const [what = "", passed = ""] = said.split("\n");
  return { what: what.trim() || "check", passed: passed.split(/\s+/).filter(Boolean) };
}

/** Whether nobody waits for the station that has `file` as its mark. */
export const unwanted = (file: string): boolean => fs.existsSync(unwantedFile(file));

/** Mark a station as only waiting for `what`; renamed into place, so whoever takes the mark reads it whole. */
export function markQueued(file: string, what: string): void {
  try { fs.writeFileSync(`${file}.new`, `${what}\n`); fs.renameSync(`${file}.new`, file); } catch {} // unmarked, it is only waited for
}

/** What the station says of itself, in its record and in the brief. */
export const queuedStopWords = ({ what, passed }: Queued): string =>
  `The ${what} did not ${passed.length ? `finish: ${passed.join(", ")} passed, and the rest` : "run: it"} was still queued when the review asked for changes, so it was stopped. It runs on the next round.`;

/**
 * From `nobodyWaits` on, stop the station as soon as it is queued: `stop` is called once, with its words. The returned
 * call ends the watch and removes a mark left behind.
 */
export function stopWhileQueued(file: string, nobodyWaits: Promise<void> | undefined, stop: (words: string) => void): () => void {
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    if (over) return;
    const queued = takeQueued(file);
    if (queued === null) timer = setTimeout(look, LOOK_MS);
    else { over = true; stop(queuedStopWords(queued)); }
  };
  void nobodyWaits?.then(() => {
    if (over) return;
    try { fs.writeFileSync(unwantedFile(file), ""); } catch {}
    look();
  });
  return () => { over = true; clearTimeout(timer); for (const f of [file, `${file}.new`, unwantedFile(file)]) fs.rmSync(f, { force: true }); };
}

/** The verdict the task holds from `since` on, else "none". */
export const freshVerdict = (task: any, since: number): string =>
  task.review_verdict && (task.review_verdict.at ?? 0) >= since ? String(task.review_verdict.verdict) : "none";

/** A failed branch's words for the round's one brief: its output, and its error where the output does not hold it. */
export const branchWords = (output = "", error = ""): string =>
  (output.includes(error) ? output : `${output}\n${error}`).trim() || "failed";

/**
 * Whether the review among a fanout's branches has asked for changes in this round. The task is read once a reviewer
 * (an agent or prompt branch) has ended, and again only while the server does not answer.
 */
export function changesAsked(o: { task?: string; since: number; get: (body: { short_id: string }) => Promise<any>; everyMs?: number }): { asked: Promise<void>; ended: (branch: WorkflowNode) => void; end: () => void } {
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tell = () => {};
  const asked = new Promise<void>((resolve) => { tell = resolve; });
  const look = async () => {
    const task = await o.get({ short_id: o.task! }).catch(() => null);
    if (over) return;
    if (!task) timer = setTimeout(look, o.everyMs ?? 10_000);
    else if (freshVerdict(task, o.since) === "changes") tell();
  };
  return {
    asked,
    ended: (branch) => { if (!over && o.task && (branch.type === "agent" || branch.type === "prompt")) void look(); },
    end: () => { over = true; clearTimeout(timer); },
  };
}
