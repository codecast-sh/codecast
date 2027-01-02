// The changes of some repositories, or of every repository a workspace's rows name, each with its lifecycle
// (docs/architecture/changes.md CH13): the store's rows assembled per repository (lib/changes/assemble), its records
// taking in what they speak for (joinRecords), and its flow runs laid on (runRows). One reader, so a repository's
// boards, the changes list and the Deploys page's Shipping column draw the same rows. It feeds the records; the caller
// feeds the rest (checkouts, targets, pull requests, runs) and hands in what it read.
import { useCallback, useMemo } from "react";
import type { CheckoutRow } from "@codecast/shared/contracts/checkouts";
import { isPrivateLink, type CodeChangeStanding } from "@codecast/shared/contracts/codeChange";
import type { ShippingRun, ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import type { ChangeRunReader, ChangeRunRow } from "@codecast/shared/changeLifecycle";
import { useInboxStore } from "../store/inboxStore";
import { joinPullRequestDetail, type PullRequestDetailRow } from "../lib/detailRows";
import { assemble, withReach, type AssembledChange, type ChangePullRequest, type ChangeTarget, type RepoChangeRows } from "../lib/changes/assemble";
import { codeChangeInStore, type CodeChangeState } from "../lib/changes/inStore";
import { recordRow, type ChangeRecords } from "../lib/changes/joinRecords";
import { changeLifecycle, type Lifecycle } from "../lib/changes/lifecycle";
import { codeChangeReadLive } from "../lib/changes/liveReads";
import { codeChangeReserved, settledCodeChange, standingChange, withWritersAtWork } from "../lib/changes/record";
import { layRuns } from "../lib/changes/runRows";
import { repositoryOfRun } from "../lib/deploys/board";
import { blockedWaitOf, runAskOf, type AskRow } from "../lib/ship/sessionAsk";
import type { StrictWorkspaceKey } from "../lib/workspaceScope";
import { useCoarseNow } from "./useCoarseNow";
import { useChangeReader, useCodeChanges, useLiveCodeChanges, useSyncCodeChanges, useWritersAtWork } from "./useCodeChanges";
import type { Stand } from "../lib/changes/stand";
import { useCollectionRows } from "./useCollectionRows";
import type { DeployReachRow } from "./useDeployReach";

/** `stand`: what its run's signs of life add, where a list reads them (lib/changes/stand). */
export type RepoChange = AssembledChange & { lifecycle: Lifecycle; stand?: Stand };
export type ChangeShipping = { runs: ReadonlyArray<ShippingRun>; shippers: ReadonlyArray<ShippingShipper> };

/** A pull request row names the tasks its words name, which no change reads but the run that carries it. */
type TaskedPull = { task_ids?: ReadonlyArray<string> };
const prSig = (p: ChangePullRequest) => `${p.state}|${p.files_synced_at ?? 0}|${p.draft ? 1 : 0}|${p.auto_merge ? 1 : 0}|${p.closed_at ?? 0}|${p.head_ref ?? ""}|${p.head_sha ?? ""}|${p.checks_state ?? ""}|${p.review_decision ?? ""}|${p.mergeable_state ?? ""}|${p.merge_commit_sha ?? ""}|${p.linked_session_ids?.length ?? 0}|${p.title ?? ""}|${p.author_github_username ?? ""}|${(p as TaskedPull).task_ids?.join(",") ?? ""}`;
const detailSig = (d: PullRequestDetailRow) => `${d.checks_state ?? ""}|${d.checks?.length ?? 0}`;
const reachSig = (r: DeployReachRow) => `${r.state}|${r.targets?.map((t) => `${t.target}:${t.state}:${t.deploy?.short_id ?? ""}:${t.now?.short_id ?? ""}`).join(",") ?? ""}`;

type TitleRow = { title?: string | null };
type TitleStore = { sessions: unknown; conversations: unknown };

const writerRow = (s: TitleStore, id: string) =>
  ((s.sessions as Record<string, TitleRow>)[id] ?? (s.conversations as Record<string, TitleRow>)[id]) as TitleRow | undefined;

/** The writers' titles as one FNV-1a number: moves when any does, and costs no allocation on a store write. */
function titleDigest(s: TitleStore, ids: ReadonlyArray<string>): number {
  let h = 0x811c9dc5;
  for (const id of ids) {
    const t = writerRow(s, id)?.title ?? "";
    for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193);
    h = Math.imul(h ^ 0x2c, 0x01000193);
  }
  return h >>> 0;
}

const writersOf = (s: TitleStore, ids: ReadonlyArray<string>) =>
  Object.fromEntries(ids.map((id) => [id, writerRow(s, id)?.title ?? null]));

/** The conversations a change names, for their titles. */
function writerIds(checkouts: ReadonlyArray<CheckoutRow>, prs: ReadonlyArray<ChangePullRequest>, runs: ReadonlyArray<ShippingRun>): string {
  const ids = new Set<string>();
  for (const r of checkouts) for (const s of r.uncommitted.sessions) if (s.conversation_id) ids.add(s.conversation_id);
  for (const p of prs) for (const id of p.linked_session_ids ?? []) ids.add(String(id));
  for (const r of runs) if (r.spawner_conversation_id && !r.stand_in) ids.add(r.spawner_conversation_id);
  return [...ids].sort().join(",");
}

// A view object is replaced only when something it shows moves (codeChangeInStore), so its number is its signature.
const revisions = new WeakMap<object, number>();
let lastRevision = 0;
function revisionOf(view: object): number {
  let rev = revisions.get(view);
  if (rev === undefined) revisions.set(view, (rev = ++lastRevision));
  return rev;
}

type RunRow = ChangeRunRow & { _id: string; change_id?: string };
const runSig = (r: RunRow) => `${r.status}|${r.updated_at ?? 0}|${r.current_node_id ?? ""}|${r.gate_decision_status ?? ""}|${r.waiting_on_session?.since ?? ""}`;
const NO_RUNS: ReadonlyArray<ShippingRun> = [];

/** Where the listed changes stand, by change id (useChangeStandings). */
type Standings = ReadonlyMap<string, CodeChangeStanding>;

/** The records' own read: `ready` once it answered or failed. */
export type RecordsFeed = { ready: boolean; error: Error | null };

/** The decisions this window holds, read only while a listed change's run waits on one. */
function useStandingCards(standing: Standings | undefined, viewer: string | null): (said: CodeChangeStanding | undefined) => AskRow | null {
  const waits = useMemo(() => [...(standing?.values() ?? [])].some(({ run }) => !!run && !isPrivateLink(run) && (!!run.gate_decision_id || !!run.waiting_on_session?.blocked)), [standing]);
  const decisions = useInboxStore((s) => (waits ? (s.sessionDecisions as Record<string, AskRow>) : null));
  return useCallback((said: CodeChangeStanding | undefined): AskRow | null => {
    const run = said?.run;
    if (!decisions || !run || isPrivateLink(run)) return null;
    const asking = run as Parameters<typeof runAskOf>[0];
    if (!blockedWaitOf(asking)) return (run.gate_decision_id && decisions[run.gate_decision_id]) || null;
    const ask = runAskOf(asking, decisions, viewer);
    return ask?.open ? decisions[ask.id] ?? null : null;
  }, [decisions, viewer]);
}

/** The changes the store holds as objects, on one repository or on every one, with what else it holds of each. */
function useChangeRecords(workspace: StrictWorkspaceKey | null, repo: string | null, off: boolean, shipping: ReadonlyArray<ShippingRun>, standing: Standings | undefined): { records: ChangeRecords; feed: RecordsFeed } {
  // No team is the viewer's own workspace, the active one.
  const feed = useSyncCodeChanges(off ? null : workspace ?? undefined);
  const all = useCodeChanges(workspace ?? undefined, repo);
  const rows = useMemo(() => all.filter((c) => !codeChangeReserved(c)), [all]);
  const reader = useChangeReader();
  const cardOf = useStandingCards(standing, reader.id ?? null);
  // A change no run has taken out yet is where its sessions are.
  const working = useWritersAtWork(useMemo(() => [...(standing?.values() ?? [])].flatMap((said) => said.writers ?? []), [standing]));
  const opened = useInboxStore((st) => {
    const s = st as unknown as CodeChangeState;
    let sig = "";
    for (const row of rows) if (s.codeChangeDetails?.[row._id]) sig += `${revisionOf(codeChangeInStore(s, row._id) ?? row)},`;
    return sig;
  });
  const ids = useMemo(() => rows.map((r) => r._id), [rows]);
  const live = useLiveCodeChanges(ids);
  const ofThese = useMemo(() => {
    const set = new Set(ids);
    return (r: RunRow) => !!r.change_id && set.has(r.change_id);
  }, [ids]);
  const stored = useCollectionRows<RunRow>("workflowRuns", { where: ofThese, sig: runSig });
  const runs = useMemo(() => {
    // A run both feeds hold is read once, from whichever says it last.
    const byId = new Map<string, RunRow>();
    for (const r of [...(shipping as ReadonlyArray<RunRow>).filter(ofThese), ...stored]) if ((byId.get(r._id)?.updated_at ?? -1) <= (r.updated_at ?? 0)) byId.set(r._id, r);
    return [...byId.values()];
  }, [stored, shipping, ofThese]);
  const records = useMemo<ChangeRecords>(() => {
    const s = useInboxStore.getState() as unknown as CodeChangeState;
    const byChange = new Map<string, RunRow[]>();
    for (const r of runs) byChange.set(r.change_id!, [...(byChange.get(r.change_id!) ?? []), r]);
    const held = (r: (typeof rows)[number]) => {
      const view = codeChangeInStore(s, r._id) ?? r;
      if (codeChangeReadLive(r._id)) return withWritersAtWork(view, working);
      // A closed page's or pill's read is as old as when it closed.
      const said = standing?.get(r._id);
      return withWritersAtWork(standingChange(settledCodeChange(view), said, cardOf(said)), working);
    };
    return { changes: off ? [] : rows.map(held), runsOf: (id) => byChange.get(id), reader };
  }, [off, rows, opened, live, runs, reader, standing, cardOf, working]); // eslint-disable-line react-hooks/exhaustive-deps -- `opened` and `live` stand for the details the store holds and which of them are current
  return { records, feed };
}

/** What the viewer knows of each run: its card, and what the session it waits on asks. The decisions are read only while a run waits on a person. */
function useRunReaders(runs: ReadonlyArray<ShippingRun>, reader: ChangeRunReader): (run: ShippingRun) => ChangeRunReader {
  const waits = useMemo(() => runs.some((r) => !r.change_id && (!!blockedWaitOf(r) || r.status === "paused")), [runs]);
  const decisions = useInboxStore((s) => (waits ? (s.sessionDecisions as Record<string, AskRow>) : null));
  return useMemo(() => {
    const byShort = new Map(Object.values(decisions ?? {}).flatMap((d) => (d?.short_id ? [[d.short_id, d] as const] : [])));
    return (run) => ({
      ...reader,
      decision: run.gate_decision_short_id ? byShort.get(run.gate_decision_short_id) ?? null : null,
      holder: run.ask?.people.join(", ") || null,
      ask: decisions ? runAskOf(run, decisions, reader.id ?? null) : null,
    });
  }, [decisions, reader]);
}

export type ChangesRead = {
  /** The workspace read; null is the viewer's active one. */
  workspace: StrictWorkspaceKey | null;
  /** `owner/name`s, any case; null for every repository the workspace's rows name. */
  repositories: ReadonlyArray<string> | null;
  checkouts: ReadonlyArray<CheckoutRow>;
  /** Undefined while they are read. */
  targets: ReadonlyArray<ChangeTarget> | undefined;
  /** GitHub's branch list of the one repository asked for. */
  branches?: RepoChangeRows["branches"];
  /** The runs on their way to main, where the caller reads them. */
  shipping?: ChangeShipping | null;
  /** Also the changes that ended before the board's week, and those that name no repository. */
  history?: boolean;
  /** The landings whose reach was asked for and has answered, with nothing it may be (useChangeListReads). */
  reachSaid?: ReadonlyMap<string, "read" | "failed">;
  /** Where each recorded change stands, once the list's read has said: a recorded landing's reach is then read from nowhere else. */
  standing?: Standings;
};

/** Every change of these repositories, freshest first, and which repositories they are, the most recently worked on first. */
export function useChangesOf({ workspace, repositories, checkouts, targets, branches = null, shipping = null, history = false, reachSaid, standing }: ChangesRead): { changes: RepoChange[]; repositories: string[]; feed: RecordsFeed } {
  const asked = repositories?.map((r) => r.toLowerCase()).join(",") ?? null;
  const runs = shipping?.runs ?? NO_RUNS;
  const { records, feed } = useChangeRecords(workspace, asked && !asked.includes(",") ? asked : null, asked === "", runs, standing);
  const readerOf = useRunReaders(runs, records.reader ?? {});

  const reposKey = useMemo(() => {
    if (asked !== null) return asked;
    const at = new Map<string, number>();
    const seen = (repo: string | null | undefined, t: number) => { if (repo) at.set(repo.toLowerCase(), Math.max(at.get(repo.toLowerCase()) ?? 0, t)); };
    for (const c of records.changes) seen(c.repository, c.updated_at);
    for (const c of checkouts) seen(c.repository, c.reported_at);
    for (const t of targets ?? []) seen(t.repository, 0);
    for (const r of runs) seen(repositoryOfRun(r, checkouts), r.updated_at);
    return [...at].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([repo]) => repo).join(",");
  }, [asked, records, checkouts, targets, runs]);
  const repos = useMemo(() => (reposKey ? reposKey.split(",") : []), [reposKey]);

  const prWhere = useMemo(() => {
    const set = new Set(repos);
    return (p: ChangePullRequest) => !!p.repository && set.has(p.repository.toLowerCase());
  }, [repos]);
  const prRows = useCollectionRows<ChangePullRequest & { _id: string }>("pullRequests", { where: prWhere, sig: prSig });
  // Checks live on a pull request's detail row, held only for the few a person opened: laid on when present.
  const details = useCollectionRows<PullRequestDetailRow>("pullRequestDetails", { sig: detailSig });
  const prs = useMemo(() => {
    const byId = new Map(details.map((d) => [d._id, d]));
    return prRows.map((p) => joinPullRequestDetail(p, byId.get(String(p._id))));
  }, [prRows, details]);

  const ids = useMemo(() => writerIds(checkouts, prs, runs), [checkouts, prs, runs]);
  // A wake signature is a digest (CLAUDE.md typing budget): every store write runs this, so it hashes the writers'
  // titles into one number rather than building and comparing a long string; the titles are read when it moves.
  const idList = useMemo(() => (ids ? ids.split(",") : []), [ids]);
  const titleSig = useInboxStore((s) => titleDigest(s, idList));

  const now = useCoarseNow(60_000);
  const assembled = useMemo(() => {
    const writers = writersOf(useInboxStore.getState(), idList);
    const titleOf = (id: string) => writers[id];
    const rows = repos.flatMap((repository) => {
      const pullRequests = prs.filter((p) => p.repository!.toLowerCase() === repository);
      const own = assemble({ repository, now, checkouts, pullRequests, targets, branches, titleOf, records });
      if (!runs.length) return own;
      const tasks = new Map(pullRequests.map((p) => [p.number, (p as TaskedPull).task_ids ?? []]));
      return layRuns(repository, own, { runs, shippers: shipping!.shippers, checkouts, readerOf, tasksOfPull: (n) => tasks.get(n) ?? [] })
        .map((c) => (c.ship ? { ...c, writers: c.writers.map((w) => (w.title || !w.conversation_id ? w : { ...w, title: titleOf(w.conversation_id)?.trim() || null })) } : c));
    });
    // A pull request's number and a branch's name are their repository's own.
    if (asked === null) for (const [i, c] of rows.entries()) if (!c.record) rows[i] = { ...c, key: `${c.repository} ${c.key}` };
    if (history) {
      const drawn = new Set(rows.map((c) => c.record?._id));
      const deploying = targets && new Set(targets.map((t) => t.repository.toLowerCase()));
      for (const c of records.changes) if (!drawn.has(c._id)) rows.push(recordRow(c, records, c.repository ? deploying?.has(c.repository.toLowerCase()) : undefined));
    }
    return repos.length > 1 || history ? rows.sort((a, b) => b.updated_at - a.updated_at || a.key.localeCompare(b.key)) : rows;
  }, [repos, now, checkouts, prs, targets, branches, titleSig, idList, records, runs, shipping, readerOf, history, asked]); // eslint-disable-line react-hooks/exhaustive-deps -- `titleSig` stands for the titles read inside

  // Reach rows some surface fed (useChangeReach, a pill): read, never fed, here.
  const refsKey = assembled.map((c) => c.reach_ref).filter(Boolean).join("\n");
  const reachWhere = useMemo(() => {
    const refs = new Set(refsKey ? refsKey.split("\n") : []);
    return (r: DeployReachRow) => refs.has(r._id);
  }, [refsKey]);
  const reach = useCollectionRows<DeployReachRow>("deployReach", { where: reachWhere, sig: reachSig });

  const changes = useMemo(() => {
    const byRef = new Map(reach.filter((r) => r.targets?.length).map((r) => [r._id, r]));
    // A row with no targets is an answer (it touches none); no row is a question not answered yet.
    const read = new Set(reach.map((r) => r._id));
    const answered = (ref: string) => { const said = reachSaid?.get(ref); return said ? (said === "failed" ? "unreadable" as const : "none" as const) : false; };
    return assembled.map((c) => {
      // Its own read, or the list's, is current; a reach row outlives the pill that fed it.
      const said = c.record?.reach_read === "read";
      const laid = said || (c.record && standing) ? withReach(c, c.record!.reach, said || "none") : withReach(c, c.reach_ref ? byRef.get(c.reach_ref) : undefined, !c.reach_ref || read.has(c.reach_ref) || answered(c.reach_ref));
      return { ...laid, lifecycle: changeLifecycle(laid.facts) };
    });
  }, [assembled, reach, reachSaid, standing]);
  return useMemo(() => ({ changes, repositories: repos, feed }), [changes, repos, feed]);
}
