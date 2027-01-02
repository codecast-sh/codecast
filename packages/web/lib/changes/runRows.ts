// The runs the server holds, laid on a repository's rows (docs/architecture/changes.md CH4). A run that names its change
// is read by that change's record. One that names none (started before changes had records) speaks for the row it
// carries: its pull request's, the open pull request that names its task, or the worktree it runs in; with none of
// those it is a row of its own. Pure, with relative imports only.
import type { ShippingRun, ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import type { CheckoutRow } from "@codecast/shared/contracts/checkouts";
import { changeRunFacts, type ChangeRunReader } from "@codecast/shared/changeLifecycle";
import { isMerged, repositoryOfRun, runOwner } from "../deploys/board";
import { prPageHref } from "../repoView";
import type { AssembledChange } from "./assemble";
import { codeChangeOpen } from "./record";

export type RunRows = {
  runs: ReadonlyArray<ShippingRun>;
  shippers: ReadonlyArray<ShippingShipper>;
  checkouts: ReadonlyArray<Pick<CheckoutRow, "path" | "repository">>;
  /** Who is looking, and what they know of one run's card and its session's question. */
  readerOf: (run: ShippingRun) => ChangeRunReader;
  /** The tasks an open pull request names, which a run with no pull request of its own is found by. */
  tasksOfPull: (number: number) => ReadonlyArray<string>;
};

const over = (c: AssembledChange) => c.facts.land?.state === "landed" || !!c.facts.closed;

/** The row a run with no record carries, among those nothing has claimed. */
function rowOfRun(rows: ReadonlyArray<AssembledChange>, run: ShippingRun, tasksOfPull: RunRows["tasksOfPull"]): AssembledChange | undefined {
  const open = rows.filter((c) => !c.record && !c.ship);
  if (run.pr) return open.find((c) => c.refs.pr === run.pr!.number);
  return (
    open.find((c) => !over(c) && c.facts.vehicle.kind === "branch" && !!run.project_path && c.facts.vehicle.worktree === run.project_path) ??
    (run.task_id ? open.find((c) => !over(c) && !!c.refs.pr && tasksOfPull(c.refs.pr).includes(run.task_id!)) : undefined)
  );
}

function writerOf(run: ShippingRun): AssembledChange["writers"] {
  const id = run.stand_in ? null : run.spawner_conversation_id;
  return id ? [{ conversation_id: id, title: null, state: "finished", href: `/conversation/${id}` }] : [];
}

function ownRow(repository: string, run: ShippingRun, o: RunRows): AssembledChange {
  const branch = run.merge?.branch ?? null;
  const pr = run.pr?.number ?? null;
  const href = pr ? prPageHref(repository, pr) : null;
  return {
    key: `run:${run._id}`,
    repository,
    ship: run,
    facts: { vehicle: pr ? { kind: "pr", number: pr, branch, title: run.task_title } : { kind: "branch", name: branch ?? run.task_short_id ?? "change" }, run: changeRunFacts(run, o.readerOf(run)) },
    reach_ref: null,
    links: { href: href ?? `/workflows/runs/${run._id}`, pr: href, deploys: [], ci_run: null, action: null },
    writers: writerOf(run),
    where: null,
    by: { people: [runOwner(run, o.shippers)] },
    updated_at: run.updated_at,
    refs: { branch, pr, shas: run.pr ? [run.pr.head_sha] : [] },
  };
}

/** One repository's rows with its runs on them. */
export function layRuns(repository: string, rows: ReadonlyArray<AssembledChange>, o: RunRows): AssembledChange[] {
  const repo = repository.toLowerCase();
  const out = [...rows];
  const byRecord = new Map(out.map((c, i) => [c.record?._id, i] as const).filter(([id]) => !!id));
  for (const run of [...o.runs].sort((a, b) => b.updated_at - a.updated_at)) {
    const held = run.change_id ? byRecord.get(run.change_id) : undefined;
    if (held !== undefined) {
      const c = out[held];
      // The record already read this run's row; the card keeps it for what the lifecycle does not say.
      if (!c.ship && codeChangeOpen(c.record!)) out[held] = { ...c, ship: run, updated_at: Math.max(c.updated_at, run.updated_at) };
      continue;
    }
    if (isMerged(run) || repositoryOfRun(run, o.checkouts) !== repo) continue;
    const row = rowOfRun(out, run, o.tasksOfPull);
    if (!row) { out.push(ownRow(repo, run, o)); continue; }
    // Landed or closed outside its flow: the row says so, and the run has nothing to add.
    if (over(row)) continue;
    const writers = row.writers.length ? row.writers : writerOf(run);
    out[out.indexOf(row)] = {
      ...row, ship: run, writers,
      facts: { ...row.facts, run: changeRunFacts(run, o.readerOf(run)) },
      by: { people: [runOwner(run, o.shippers)] },
      updated_at: Math.max(row.updated_at, run.updated_at),
    };
  }
  return out;
}
