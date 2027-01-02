// Records and derived rows are one list (docs/architecture/changes.md CH13): each chg-N takes in the rows assemble worked
// out for the same code (its branch's checkout, its pull request, its commits waiting on a deploy), so nothing is drawn
// twice, and a record no row speaks for is a row of its own. The record says what the change is and how it ended; the
// rows it took in say what a checkout holds and what GitHub says now. Pure, with relative imports only.
import { isPrivateLink } from "@codecast/shared/contracts/codeChange";
import type { ChangeRunReader, ChangeRunRow } from "@codecast/shared/changeLifecycle";
import { entityRoute } from "@codecast/shared/entities";
import { prPageHref } from "../repoView";
import type { AssembledChange, ChangeWriterLink } from "./assemble";
import type { ChangeFacts } from "./lifecycle";
import type { ChangePullRequest } from "./pullRequest";
import { codeChangeEndedAt, codeChangeFacts, codeChangeOpen, codeChangeRunsUnread, type CodeChangeView } from "./record";

export type ChangeRecords = {
  /** The workspace's changes on this repository, each with the detail the store holds. */
  changes: ReadonlyArray<CodeChangeView>;
  /** The runs the store holds of one: they add to its own read's, and the newer row of each speaks. */
  runsOf?: (id: string) => ReadonlyArray<ChangeRunRow> | undefined;
  /** Who is looking: whose turn a run's card makes it. */
  reader?: ChangeRunReader;
};

type RowContext = { repository: string; pullRequests: ReadonlyArray<ChangePullRequest>; deploys: boolean | undefined };
type JoinContext = RowContext & { endedSince: number };

const lower = (s: string | null | undefined) => (s ?? "").toLowerCase();
const landedRow = (row: AssembledChange) => row.facts.land?.state === "landed";
const openPull = (row: AssembledChange) => row.refs.pr != null && !landedRow(row) && !row.facts.closed;
const landedShas = (c: CodeChangeView) => [c.landed_sha, ...(c.landed_shas ?? [])].filter((s): s is string => !!s).map(lower);

/** Whether a derived row is this change: by pull request or landed commit whatever became of it, by its place only while it is open. */
function isOf(c: CodeChangeView, shas: ReadonlySet<string>, row: AssembledChange): boolean {
  if (c.pr_number && row.refs.pr === c.pr_number) return true;
  if (landedRow(row) && row.refs.shas.some((s) => shas.has(lower(s)))) return true;
  // A pass is its shared checkout until its run freezes it onto a branch, and that branch's worktree is it too.
  if (c.checkout_key && codeChangeOpen(c) && row.key === `pass:${c.checkout_key}`) return true;
  if (!c.branch || row.refs.branch !== c.branch || landedRow(row) || row.facts.closed) return false;
  // Another pull request on the branch is another change.
  if (row.refs.pr && c.pr_number) return false;
  // A finished change's own checkout, left where it was: nothing in it that the change did not take.
  return codeChangeOpen(c) || (!row.facts.work?.uncommitted && !!c.head_sha && row.refs.shas.some((s) => lower(s) === lower(c.head_sha)));
}

/** The order records claim rows in: the open one before what ended, then the newest. */
const rank = (c: CodeChangeView) => (codeChangeOpen(c) ? 0 : 1);

function writersOf(c: CodeChangeView, rows: ReadonlyArray<AssembledChange>): ChangeWriterLink[] {
  const seen = new Map<string, ChangeWriterLink>();
  for (const w of rows.flatMap((r) => r.writers)) {
    const id = w.conversation_id ?? `${w.title}`;
    if (!seen.has(id)) seen.set(id, w);
  }
  for (const w of c.writers ?? []) {
    if (isPrivateLink(w) || seen.has(w.conversation_id)) continue;
    seen.set(w.conversation_id, { conversation_id: w.conversation_id, ...(w.short_id ? { short_id: w.short_id } : {}), title: w.title, state: w.state, href: `/conversation/${w.conversation_id}` });
  }
  return [...seen.values()];
}

/** The record's facts, with what the rows it took in say of the parts the record does not. */
function factsOf(c: CodeChangeView, rows: ReadonlyArray<AssembledChange>, writers: ReadonlyArray<ChangeWriterLink>, records: ChangeRecords, ctx: RowContext): ChangeFacts {
  const open = codeChangeOpen(c);
  const held = rows.find((r) => r.facts.work && !landedRow(r));
  const said = rows.find((r) => r.facts.check)?.facts;
  // CI that failed on main after the landing outranks the checks that passed before it.
  const onMain = rows.find((r) => r.facts.check?.after_land && r.facts.check.ci === "failure")?.facts.check;
  const runs = records.runsOf?.(c._id);
  const facts = codeChangeFacts(c, records.reader, {
    runs,
    pr: c.pr_number ? ctx.pullRequests.find((p) => p.number === c.pr_number) ?? null : null,
    deploys: ctx.deploys,
    ...(open && held?.facts.work ? { work: { ...held.facts.work, writers: writers.map(({ conversation_id, title, state }) => ({ conversation_id, title, state })) } } : {}),
  });
  const vehicle = open && held && held.facts.vehicle.kind !== "pr" ? held.facts.vehicle : facts.vehicle;
  // What a checkout or a pull request shows is an answer, and the parts still being read are left to it. Neither can say
  // what a run nobody has read is doing, so an open change something took out keeps those unknown.
  const unread = rows.length && facts.unread && !(open && codeChangeRunsUnread(c, runs)) ? Object.fromEntries(Object.entries(facts.unread).filter(([, cause]) => cause !== "loading")) : facts.unread;
  return {
    ...facts,
    unread,
    vehicle: vehicle.kind === "branch" ? { ...vehicle, pr: vehicle.pr ?? c.pr_number ?? null } : vehicle,
    check: onMain ?? facts.check ?? said?.check ?? null,
    land: facts.land ?? (open ? held?.facts.land ?? null : null),
    ...(held?.facts.draft ? { draft: true } : {}),
    ...(held?.facts.auto_merge ? { auto_merge: true } : {}),
  };
}

function rowOf(c: CodeChangeView, rows: ReadonlyArray<AssembledChange>, records: ChangeRecords, ctx: RowContext): AssembledChange {
  const writers = writersOf(c, rows);
  const open = codeChangeOpen(c);
  return {
    key: `change:${c.short_id}`,
    repository: ctx.repository,
    record: c,
    facts: factsOf(c, rows, writers, records, ctx),
    reach_ref: !c.landed_at ? null : c.pr_number ? `${ctx.repository}#${c.pr_number}` : c.landed_sha ? `${ctx.repository}@${c.landed_sha}` : null,
    links: {
      href: entityRoute("change", c.short_id),
      pr: c.pr_number ? prPageHref(ctx.repository, c.pr_number) : rows.find((r) => r.links.pr)?.links.pr ?? null,
      deploys: [],
      ci_run: rows.find((r) => r.links.ci_run)?.links.ci_run ?? null,
      action: null,
    },
    writers,
    where: rows.find((r) => r.where)?.where ?? null,
    updated_at: open ? Math.max(c.updated_at, ...rows.map((r) => r.updated_at)) : codeChangeEndedAt(c)!,
    refs: {
      branch: c.branch ?? rows.find((r) => r.refs.branch)?.refs.branch ?? null,
      pr: c.pr_number ?? rows.find((r) => r.refs.pr)?.refs.pr ?? null,
      shas: [...new Set([...landedShas(c), ...(c.head_sha ? [lower(c.head_sha)] : []), ...rows.flatMap((r) => r.refs.shas)])],
    },
  };
}

/** A record alone as a row: one that ended before the board's week, or whose repository nothing else here names. */
export function recordRow(c: CodeChangeView, records: ChangeRecords, deploys?: boolean): AssembledChange {
  const repository = lower(c.repository);
  const row = rowOf(c, [], records, { repository, pullRequests: [], deploys });
  return repository ? row : { ...row, reach_ref: null, links: { ...row.links, pr: null } };
}

/** Every change once: records with the rows they took in, then the rows no record names. */
export function joinRecords(derived: ReadonlyArray<AssembledChange>, records: ChangeRecords, ctx: JoinContext): AssembledChange[] {
  const free = new Set(derived);
  const out: AssembledChange[] = [];
  const inOrder = [...records.changes]
    .filter((c) => lower(c.repository) === ctx.repository)
    .sort((a, b) => rank(a) - rank(b) || b.created_at - a.created_at);
  for (const c of inOrder) {
    const shas = new Set(landedShas(c));
    // The shared checkout before the worktree its pass was frozen in, whichever reported last.
    const mine = [...free].filter((row) => isOf(c, shas, row)).sort((a, b) => Number(b.key.startsWith("pass:")) - Number(a.key.startsWith("pass:")));
    // One that ended a while ago is history; a commit of it still waiting on a deploy keeps it in sight.
    const drawn = mine.some((r) => landedRow(r)) || codeChangeOpen(c) || codeChangeEndedAt(c)! >= ctx.endedSince;
    // What history took in goes with it, but for a pull request still open on GitHub: that is somebody's work yet.
    for (const row of mine) if (drawn || !openPull(row)) free.delete(row);
    if (drawn) out.push(rowOf(c, mine, records, ctx));
  }
  return [...out, ...free];
}
