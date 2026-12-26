import { expect } from "bun:test";
// The random run of the Jira sync (jiraInvariant.test.ts): the generator, the statuses, the seeds and the shape of the small Jira it walks. The promises of the Jira sync (issue-sync.md S14), held over random steps on a small fake Jira that keeps its own time and applies the writes it is sent. The steps: local
// edits of the title, description, labels (one Jira brought, put back), status and assignee (through the web mutation, so history row and push are as in use), edits in Jira,
// pushes (refused with 429 or 400, answered 502, 504 or never, Jira edited right after our write lands), a lost answer followed by two levels, retries run by hand, late or doubled reads, deliveries, comments, sessions, a level set and lifted, an edit
// whose push waits for a level and its lift, a move to another workspace and back, a deletion. The run is fixed by its seed (no job waits on the real clock), so a failure
// names the step and replays; a red run prints both. After every step:
//   (a) while the issue is restricted, no text that came from Jira is in ANY table of the database,
//   (b) nothing a person wrote is gone without a trace, and every comment a person wrote is on the task or marked "Not sent to Jira",
//   (c) a push never takes from Jira a value no read of ours had seen and no person here removed,
//   (e) a read fetched while a push ran does not undo what the push wrote,
//   (f) a task whose status nobody here edited holds the status Jira holds after every read,
//   (s) every title, description and label a person typed stays on the task until a person or an ordinary read replaces it, and what a lift replaces is in the history,
//   (w) no write reaches Jira while the task is restricted, none carries a text written then or waiting when the level came (a comment too),
//   (l) after the read that lifts the level the task equals Jira in title, description, labels, status and assignee,
//   (x) words of ours that reached Jira with the answer lost are still in the database after a level, an edit here, a lift and a second level.
// Some runs start from a task made here and pushed as a new issue, the others from an imported issue. At the end (d): with the level lifted and nothing refused, task and issue are the same.

/** A small deterministic generator (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, below: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
}
export type Status = "todo" | "prog" | "done" | "back";
export type Assignee = "" | "zed" | "bob";
export type Jira = { summary: string; description: string; labels: string[]; restricted: boolean; updated: number; status: Status; assignee: Assignee };
export const STATUS = {
  back: { id: "s-10", name: "Backlog", statusCategory: { key: "new" } },
  todo: { id: "s-11", name: "To Do", statusCategory: { key: "new" } },
  prog: { id: "s-31", name: "In Progress", statusCategory: { key: "indeterminate" } },
  done: { id: "s-41", name: "Done", statusCategory: { key: "done" } },
};
export const TASK_STATUS: Record<Status, string> = { back: "backlog", todo: "open", prog: "in_progress", done: "done" };
export const MOVES: Record<string, Status> = { "10": "back", "11": "todo", "31": "prog", "41": "done" };

export const created = new Set([29, 83, 197]);
/** The status a project starts a new issue in, for a task made here: a backlog, or a status counted as in progress. Nobody moved it, so the task stays open. */
export const startsIn: Record<number, Status> = { 29: "back", 197: "back", 83: "prog" };
/** The tasks whose issue was made but whose read right after the create failed. */
export const madeReadFails = new Set([197]);

/** The end of a run (d): nothing codecast wrote for itself reached Jira, every comment asked for went or was refused, and task and issue are the same. */
export function converged(o: { seed: number; end: any; j: Jira; posted: string[]; noteTokens: Set<string>; askedComments: Map<string, { refused: boolean; allowed: boolean; gone: boolean }>; startKept: boolean; wasGone: boolean; count: (k: string) => void }) {
  const { seed, end, j, posted, noteTokens, askedComments, startKept, wasGone, count } = o;
  // No note codecast wrote for itself reached Jira. A comment a person wrote while the task was restricted never did, and one written when it was not did unless a request of it was refused (a post that was refused is not retried by itself).
  const sent = posted.join("\n");
  for (const t of noteTokens) if (sent.includes(t)) throw new Error(`seed ${seed}: the note ${t} codecast wrote for itself was sent to Jira`);
  for (const [t, ask] of askedComments) {
    count("comments asked checked");
    if (!ask.allowed && sent.includes(t)) throw new Error(`seed ${seed}: the comment ${t} written while the task was restricted reached Jira`);
    if (ask.allowed && !ask.refused && !ask.gone && !sent.includes(t)) throw new Error(`seed ${seed}: the comment ${t} a person wrote while the task was not restricted never reached Jira`);
    if (sent.includes(t)) count("comments asked that reached Jira");
  }
  count("runs that converged");
  expect(end.external.restricted).toBeUndefined();
  const same = (x: string[] | undefined, y: string[]) => [...(x ?? [])].sort().join(" ") === [...y].sort().join(" ");
  if (end.title !== j.summary) throw new Error(`seed ${seed}: the title ${end.title} here and ${j.summary} in Jira differ for good`);
  if ((end.description ?? "") !== j.description) throw new Error(`seed ${seed}: the description ${end.description} here and ${j.description} in Jira differ for good`);
  const backlogLeft = !!startsIn[seed] && startKept && j.status === startsIn[seed] && end.status === "open";
  if (end.status !== TASK_STATUS[j.status] && !backlogLeft && !wasGone && !end.external.last_error) throw new Error(`seed ${seed}: the status ${end.status} here and ${j.status} in Jira differ for good, and no note says why`);
  if (end.status !== TASK_STATUS[j.status] && !backlogLeft) count("runs that ended with a note on the status");
  if (!same(end.labels, j.labels)) throw new Error(`seed ${seed}: the labels ${JSON.stringify(end.labels)} here and ${JSON.stringify(j.labels)} in Jira differ for good`);
}

/** The first of the five digests that a task's own row holds (none may: every teammate reads the row), if any does. */
export async function digestOnRow(w: { raw: (id: any) => Promise<any> }, id: unknown): Promise<string | undefined> {
  const ext = (await w.raw(id)).external ?? {};
  return ["from_jira", "wrote_ever", "sent", "seen", "pushed_over"].find((k) => k in ext);
}
