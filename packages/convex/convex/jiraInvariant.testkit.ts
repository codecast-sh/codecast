// The generator, the statuses and the shape of the small Jira that the random run of the Jira sync (jiraInvariant.test.ts) walks.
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
