// The Shipping column's cards as changes (docs/architecture/changes.md CH4): one card to a change, whichever of its
// runs, its pull request or its record is there to draw it. Pure, with relative imports only.
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { codeChangeOpen, codeChangeReserved } from "../changes/record";
import { DROPPED_AFTER_MS, type OpenPr } from "./board";
import { inFocusRepository, type DeployFocus } from "./focus";

type RunOf = Pick<ShippingRun, "_id" | "change_id" | "updated_at" | "created_at">;

/** The runs the column reads: of a change shipped twice its newest, and none of a change already on main or closed. */
export function oneRunPerChange<R extends RunOf>(runs: ReadonlyArray<R>, ended: (changeId: string) => boolean): R[] {
  const newest = new Map<string, R>();
  for (const r of runs) {
    const was = r.change_id ? newest.get(r.change_id) : undefined;
    if (r.change_id && (!was || r.created_at > was.created_at)) newest.set(r.change_id, r);
  }
  return runs.filter((r) => !r.change_id || (newest.get(r.change_id) === r && !ended(r.change_id)));
}

/** The pull requests that need a card: not one whose change a run's card already stands for. */
export function pullsWithoutRun(prs: ReadonlyArray<OpenPr>, changeOf: (pr: OpenPr) => Pick<CodeChangeRow, "_id"> | null, runs: ReadonlyArray<Pick<ShippingRun, "change_id">>): OpenPr[] {
  const run = new Set(runs.map((r) => r.change_id).filter(Boolean));
  return prs.filter((p) => { const c = changeOf(p); return !c || !run.has(c._id); });
}

type On = { repositories: ReadonlyArray<string>; runs: ReadonlyArray<Pick<ShippingRun, "change_id" | "pr">>; prs: ReadonlyArray<Pick<OpenPr, "repository" | "number">>; now: number };
const pullKey = (repository: string, n: number) => `${repository.toLowerCase()}#${n}`;

/** The open changes of these repositories no card above stands for, newest movement first; `quiet`: none for a week. */
export function standingRecords(changes: ReadonlyArray<CodeChangeRow>, o: On): { open: CodeChangeRow[]; quiet: CodeChangeRow[] } {
  const repos = new Set(o.repositories.map((r) => r.toLowerCase()));
  const run = new Set(o.runs.map((r) => r.change_id).filter(Boolean));
  const pulls = new Set([...o.prs.map((p) => pullKey(p.repository, p.number)), ...o.runs.flatMap((r) => (r.pr ? [pullKey(r.pr.repository, r.pr.number)] : []))]);
  const rest = changes
    .filter((c) => codeChangeOpen(c) && !codeChangeReserved(c) && !!c.repository && repos.has(c.repository.toLowerCase()) && !run.has(c._id) && !(c.pr_number && pulls.has(pullKey(c.repository, c.pr_number))))
    .sort((a, b) => b.updated_at - a.updated_at);
  const isQuiet = (c: CodeChangeRow) => o.now - c.updated_at > DROPPED_AFTER_MS;
  return { open: rest.filter((c) => !isQuiet(c)), quiet: rest.filter(isQuiet) };
}

/** Whether a change is the thing a link names: by its pull request, its branch or its task. `task`: the id of the task a link names by `ct-N`. */
export function recordMatches(c: Pick<CodeChangeRow, "repository" | "pr_number" | "branch" | "task_id">, f: DeployFocus | null, task: string | null = null): boolean {
  if (!f) return false;
  if (f.kind === "pr") return c.pr_number === f.pr && inFocusRepository(c.repository, f);
  if (f.kind === "branch") return !!c.branch && c.branch === f.name;
  return f.kind === "task" && !!c.task_id && (c.task_id === f.id || c.task_id === task);
}
