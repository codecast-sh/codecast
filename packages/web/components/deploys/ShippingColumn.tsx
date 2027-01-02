"use client";
// The Deploys page's left column (docs/architecture/changes.md CH4, deploys.md DP21): the changes not on main yet, one
// card to a change (lib/deploys/shippingChanges). First each change a Ship run is taking out, by its newest run; then
// each open pull request no run carries, so one opened by hand, or one whose run ended, is never missing; then each
// open change with neither. A change with a record draws the track every surface draws; a run or a pull request with
// none, its own steps (components/deploys/ShipTrack). What nobody moved in a week folds into Quiet; open pull requests
// never fold (their updated_at is restamped by every push to main, so it says nothing of movement). The runs are
// grouped by why each stands where it does (lib/deploys/status). Several projects drawn together list every one's,
// each card tagged with its project.
import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { onPrHead, type ShippingRun, type ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { entityRoute } from "@codecast/shared/entities";
import { normalizeRepository } from "@codecast/shared/contracts";
import type { CheckoutRow } from "@codecast/shared/contracts/checkouts";
import { CHANGE_STEPS, ago, byUrgency, openPrs, prStepper, repositoryOfRun, runOwner, runWordTarget, shippingRuns, stepper, trackFor, type CardId, type OpenPr } from "../../lib/deploys/board";
import { prMatches, runMatches, type DeployFocus } from "../../lib/deploys/focus";
import { EntityIdPill } from "../EntityIdPill";
import { usePullRequestRun } from "../../hooks/useSyncWorkflows";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import type { MergeQueueRead } from "@codecast/shared/contracts/mergeQueue";
import type { MergeQueues } from "../../hooks/useMergeQueues";
import { useInboxStore } from "../../store/inboxStore";
import { blockedWaitOf, runAskOf, type AskRow, type SessionAsk } from "../../lib/ship/sessionAsk";
import { CHANGE_KINDS, KIND_WORDS, changeStatus, drivenSteps, evidenceOf, freshQueue, kindCounts, openPrStatus, pulseOf, queueNow, pulseNow, type Asking, type ChangeKind, type ChangeStatus } from "../../lib/deploys/status";
import { reviewOnHead } from "../../lib/ship/changePage";
import { ChangeFacts, RunDetails } from "./ChangeFacts";
import { RepoTag } from "./RepoFace";
import { useT } from "../../hooks/useI18n";
import { useRunChange } from "../../hooks/useRunChange";
import { CardTrack } from "./CardTrack";
import { RunTitle } from "./DeployChange";
import { OpenRecords, QuietRecords } from "./OpenRecords";
import { useCodeChanges, useSyncCodeChanges, useTaskCodeChanges } from "../../hooks/useCodeChanges";
import { usePullLifecycle } from "../../hooks/usePullLifecycle";
import { strictWorkspaceKey } from "../../lib/workspaceScope";
import { oneRunPerChange, pullsWithoutRun, recordMatches, standingRecords } from "../../lib/deploys/shippingChanges";
import { lifecycleSpeaks, pullNext } from "../../lib/deploys/cardNow";
import { codeChangeEndedAt } from "../../lib/changes/record";
import { changeOfPull, useChangesByPull } from "../../hooks/useChangeOfCode";
import { Detail, ShipTrack } from "./ShipTrack";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type Landed = ReadonlyMap<string, ReadonlySet<number>>;

/** Every repository's unmerged runs, as shippingRuns splits one repository's, merged in its order (byUrgency). */
function runsOf(repositories: ReadonlyArray<string>, o: Omit<Parameters<typeof shippingRuns>[1], "repository" | "landedPrs"> & { landedPrs: Landed }, runs: ReadonlyArray<ShippingRun>) {
  const each = repositories.map((repository) => shippingRuns(runs, { ...o, repository, landedPrs: o.landedPrs.get(repository.toLowerCase()) }));
  if (each.length === 1) return each[0];
  return { moving: each.flatMap((x) => x.moving).sort(byUrgency), dropped: each.flatMap((x) => x.dropped).sort(byUrgency) };
}

/** Every repository's open pull requests no run carries, as openPrs reads one repository's, newest opened first. */
function prsOf(repositories: ReadonlyArray<string>, prs: ReadonlyArray<OpenPr>, o: Omit<Parameters<typeof openPrs>[1], "repository" | "landedPrs"> & { landedPrs: Landed }): OpenPr[] {
  const each = repositories.flatMap((repository) => openPrs(prs, { ...o, repository, landedPrs: o.landedPrs.get(repository.toLowerCase()) }));
  return repositories.length === 1 ? each : each.sort((a, b) => b.created_at - a.created_at);
}

/** One run with where it stands. */
type Standing = { r: ShippingRun; ask: SessionAsk | null; status: ChangeStatus };

/** Rows a group shows before the rest fold: what needs someone shows more than what only waits its turn. */
const GROUP_SHOWN: Record<ChangeKind, number> = { stalled: 8, failed: 8, person: 8, limit: 3, unknown: 3, moving: 5, line: 5, held: 3, reading: 5 };

/** Longest wait first where someone must act; the line in its order; the rest newest first. */
function byStanding(kind: ChangeKind) {
  return (a: Standing, b: Standing) => {
    if (kind === "line") return (a.status.place ?? 0) - (b.status.place ?? 0);
    const at = (x: Standing) => x.status.since ?? x.r.updated_at;
    return kind === "stalled" || kind === "failed" || kind === "person" ? at(a) - at(b) : at(b) - at(a);
  };
}

export function ShippingColumn({ workspace, runs: sent, shippers, error, pulse = null, pulseFailed = false, queues = null, asking, prs, prsFailed = false, checkouts, repositories, tagIn, now, me, meLogin, mine, focus, onMain, landedPrs }: {
  /** The workspace whose changes it lists; the active one when left out. */
  workspace?: string;
  /** The team's Ship runs on their way; null while they are read. */
  runs: ReadonlyArray<ShippingRun> | null;
  /** Who pressed Ship on each run: Mine reads that session's owner, as the deploy column does. */
  shippers: ReadonlyArray<ShippingShipper>;
  /** They could not be read. */
  error: boolean;
  /** The runs' last signs of life (hooks/useShipPulse); without them nothing is called stalled for going quiet. */
  pulse?: ShipPulse | null;
  pulseFailed?: boolean;
  /** Each repository's merge queue as last read (hooks/useMergeQueues); one not read yet is absent. */
  queues?: MergeQueues | null;
  /** Which of the two readings are still on their way: what they could change says so rather than that it can't tell. */
  asking?: Asking;
  /** The repositories' pull requests the store holds (open ones are drawn); null while none are read. */
  prs: ReadonlyArray<OpenPr> | null;
  /** They could not be read. */
  prsFailed?: boolean;
  /** Pull requests whose commit is on main (waiting or deployed), by repository (lowercased): their runs merged outside the flow. */
  landedPrs: Landed;
  /** The team's checkouts: a run with no pull request yet finds its repository by the one it runs in. */
  checkouts: ReadonlyArray<Pick<CheckoutRow, "path" | "repository">>;
  /** The repositories whose changes it lists: one, or every project drawn together. */
  repositories: ReadonlyArray<string>;
  /** Drawn together: the workspace whose project faces tag each card. */
  tagIn: string | null;
  now: number;
  me: string | null;
  /** The viewer's GitHub login: Mine keeps the pull requests they opened. */
  meLogin: string | null;
  mine: boolean;
  focus: DeployFocus | null;
  /** Each task's newest place on main (the deploy card holding its earlier rounds). */
  onMain: ReadonlyMap<string, CardId>;
}) {
  const t = useT();
  const space = workspace ? strictWorkspaceKey(workspace) : undefined;
  useSyncCodeChanges(space);
  const held = useCodeChanges(space);
  // A link names its task by `ct-N`, a change by the task's id.
  const { id: namedTask } = useTaskCodeChanges(focus?.kind === "task" ? focus.id : null);
  const ended = new Set(held.filter((c) => codeChangeEndedAt(c)).map((c) => c._id));
  // One card to a change: its newest run, and none once it is on main or closed.
  const runs = sent && oneRunPerChange(sent, (id) => ended.has(id));
  const all = runsOf(repositories, { checkouts, now, landedPrs }, runs ?? []);
  // Whose a change is its record says, whoever pressed Ship on it: a card's run, its pull request and its row in the
  // changes list are then under the same Mine. A run with no record held is its session's owner's.
  const recordOwner = new Map(held.map((c) => [c._id, c.user_id]));
  const ownerOf = (r: ShippingRun) => (r.change_id ? recordOwner.get(r.change_id) : undefined) ?? runOwner(r, shippers);
  // Mine keeps the viewer's, and the one a link points at.
  const { moving, dropped } = mine ? runsOf(repositories, { checkouts, now, landedPrs, keep: (r) => (!!me && ownerOf(r) === me) || runMatches(r, focus) }, runs ?? []) : all;
  // Where each run stands. The decisions are read only while a run's session asks a person with one.
  const asks = moving.some((r) => blockedWaitOf(r)) || dropped.some((r) => blockedWaitOf(r));
  const decisions = useInboxStore((s) => (asks ? (s.sessionDecisions as Record<string, AskRow>) : null));
  // Each card's own repository: its pull request's, and drawn together, the project it is tagged with.
  const repoOf = (r: ShippingRun) => (repositories.length === 1 ? repositories[0] : repositoryOfRun(r, checkouts) ?? repositories[0]);
  const queueOf = (r: ShippingRun) => queues?.get(normalizeRepository(repoOf(r))) ?? null;
  const stand = (r: ShippingRun): Standing => {
    const ask = decisions ? runAskOf(r, decisions, me) : null;
    return { r, ask, status: changeStatus(r, { now, pulse, ask, queue: queueOf(r), asking }) };
  };
  // A change stopped or parked on purpose stays with the holds however long ago; every other old one folds as quiet.
  const quietStanding = dropped.map(stand);
  const isHeld = (x: Standing) => x.status.kind === "held";
  const standing = [...moving.map(stand), ...quietStanding.filter(isHeld)];
  const quiet = quietStanding.filter((x) => !isHeld(x));
  const counts = kindCounts(standing.map((x) => x.status));
  const queuesLost = repositories.flatMap((x) => { const last = queues?.get(normalizeRepository(x)), read = queueNow(last, now); return read?.state === "unread" && (!asking?.queue || freshQueue(last, now)) ? [`${repositories.length > 1 ? `${x}: ` : ""}${read.why}`] : []; });
  const [only, setOnly] = useState<ChangeKind | null>(null);
  // A filter whose last change moved on shows everything again rather than an empty column.
  const picked = only && counts[only] ? only : null;
  // The head GitHub has the run's pull request on, which a push the run has not recorded yet moves past its own.
  const prHeadOf = (r: ShippingRun) => {
    if (!r.pr) return null;
    const repo = normalizeRepository(r.pr.repository || repoOf(r));
    return prs?.find((p) => p.number === r.pr!.number && normalizeRepository(p.repository) === repo)?.head_sha ?? null;
  };
  // A PR a run carries is that run's card, merged or not: only the runs judged above (every run of these repositories) stand for their PRs.
  const carriers = [...all.moving, ...all.dropped];
  // PR cards wait for the runs: until they are read, every PR a run carries would draw as its own card, then move.
  const runsRead = !!runs || error;
  const prsRead = !!prs || prsFailed;
  const prRows = runsRead ? prs ?? [] : [];
  const login = meLogin?.toLowerCase() ?? null;
  const byPull = useChangesByPull(workspace);
  const changeOfPr = (p: OpenPr) => changeOfPull(byPull, p.repository, p.number);
  const allPrs = pullsWithoutRun(prsOf(repositories, prRows, { runs: carriers, landedPrs }), changeOfPr, carriers);
  // Whose a change is its record says; one with none is its pull request's author's. GitHub logins compare without case.
  const myPr = (p: OpenPr) => { const c = changeOfPr(p); return c ? c.user_id === me : !!login && p.author_github_username?.toLowerCase() === login; };
  const shownPrs = mine ? allPrs.filter((p) => myPr(p) || prMatches(p, focus)) : allPrs;
  // Open changes with neither a run nor an open pull request on their way: no card above stands for them.
  const records = standingRecords(runsRead && prsRead ? held : [], { repositories, runs: carriers, prs: allPrs, now });
  // The change a link names is drawn whatever else says, a quiet one too.
  const named = (c: CodeChangeRow) => recordMatches(c, focus, namedTask);
  const mineRecords = (list: CodeChangeRow[]) => (mine ? list.filter((c) => c.user_id === me || named(c)) : list);
  const shownRecords = mineRecords(records.open);
  const quietRecords = mineRecords(records.quiet);
  const count = standing.length + shownPrs.length + shownRecords.length;
  const total = all.moving.length + all.dropped.map(stand).filter(isHeld).length + allPrs.length + records.open.length;
  const card = (x: Standing, quietRow = false) => <RunCard key={x.r._id} {...x} r={onPrHead(x.r, prHeadOf(x.r))} pulse={pulse} reading={!!asking?.pulse} queue={queueOf(x.r)} repository={repoOf(x.r)} tagIn={tagIn} now={now} focus={focus} earlier={!quietRow && x.r.task_short_id ? onMain.get(x.r.task_short_id) ?? null : null} dropped={quietRow} />;
  // Quiet opens on its own while it holds the linked run; the viewer's press then decides.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const showQuiet = toggled ?? (quiet.some((x) => runMatches(x.r, focus)) || quietRecords.some(named));
  const quietCount = quiet.length + quietRecords.length;
  // The count, and "nothing", wait for both reads: until then the column cannot say what is not shipping.
  const read = runsRead && prsRead;
  const shipping = useMemo(() => (sent ? { runs: sent, shippers } : null), [sent, shippers]);
  const rowsOf = { workspace: space ?? null, repositories, shipping, now };
  return (
    <section className="dpp-sec" id="dpp-shipping" data-deploy-shipping>
      <h3 className="dpp-colhead">Shipping{read && !error && !prsFailed ? <span className="dpp-num" data-deploy-shipping-count>{mine ? `${count} of ${total}` : plural(count, "change")}</span> : null}</h3>
      <p className="dpp-sub">{t("Not on main yet")}</p>
      {standing.length ? (
        <div className="dpp-kinds" role="group" aria-label="Show changes that are">
          <button type="button" aria-pressed={!picked} onClick={() => setOnly(null)} data-change-kind="all">All<span>{standing.length}</span></button>
          {CHANGE_KINDS.filter((k) => counts[k]).map((k) => (
            <button key={k} type="button" aria-pressed={picked === k} data-kind={k} onClick={() => setOnly(picked === k ? null : k)} data-change-kind={k}>{KIND_WORDS[k].word}<span>{counts[k]}</span></button>
          ))}
        </div>
      ) : null}
      {pulseFailed && !pulseNow(pulse, now) && standing.some((x) => x.r.status === "running") ? <p className="dpp-sub" role="status" data-pulse-failed>Activity can't be read right now, so running changes show under Can't tell</p> : null}
      {queuesLost.length && standing.some((x) => x.r.status === "running") ? <p className="dpp-sub" role="status" data-queue-failed>The merge queue can't be read right now, so places in line may be missing. {queuesLost.join("; ")}</p> : null}
      <ul className="dpp-ship">
        {CHANGE_KINDS.filter((k) => counts[k] && (!picked || picked === k)).map((k) => (
          <KindGroup key={k} kind={k} items={standing.filter((x) => x.status.kind === k).sort(byStanding(k))} whole={picked === k} focus={focus} card={card} />
        ))}
        {error ? <li className="dpp-run dpp-run--none" data-deploy-shipping-error>Ship runs can't be read right now</li> : null}
        {prsFailed ? <li className="dpp-run dpp-run--none" data-deploy-prs-error>Open pull requests can't be read right now</li> : null}
        {!read ? <li className="dpp-run dpp-run--none">Reading what is shipping…</li> : null}
        {read && !error && !prsFailed && !standing.length && !shownPrs.length && !shownRecords.length ? <li className="dpp-run dpp-run--none">{mine ? "None of yours" : "Nothing shipping right now"}</li> : null}
        {quietCount && !picked ? (
          <li>
            <button type="button" className="dpp-fold" aria-expanded={showQuiet} onClick={() => setToggled(!showQuiet)} data-deploy-dropped={quietCount}>
              <ChevronRight className="dpp-chev" aria-hidden />Quiet<span className="dpp-pick-n">{quietCount}</span><span className="dpp-fold-sub">stopped, or no movement for 7+ days</span>
            </button>
          </li>
        ) : null}
        {showQuiet && !picked ? quiet.map((x) => card(x, true)) : null}
        {showQuiet && !picked ? <QuietRecords changes={quietRecords} {...rowsOf} /> : null}
        {shownPrs.length && !picked ? (
          <li className="dpp-group" data-deploy-open-prs={shownPrs.length}>
            Open pull requests<span className="dpp-pick-n">{shownPrs.length}</span><span className="dpp-fold-sub">no Ship run</span>
          </li>
        ) : null}
        {(picked ? [] : shownPrs).map((p) => <PrCard key={p._id} pr={p} change={changeOfPr(p)} tagIn={tagIn} now={now} focus={focus} />)}
        {picked ? null : <OpenRecords changes={shownRecords} {...rowsOf} />}
      </ul>
    </section>
  );
}

/** One kind's changes: its heading, the first few cards, and the rest a press away. A card a link points at always shows. */
function KindGroup({ kind, items, whole, focus, card }: { kind: ChangeKind; items: Standing[]; whole: boolean; focus: DeployFocus | null; card: (x: Standing) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const limit = GROUP_SHOWN[kind];
  const linked = items.findIndex((x) => runMatches(x.r, focus));
  const all = whole || open || items.length <= limit + 1;
  const shown = all ? items : items.slice(0, Math.max(limit, linked + 1));
  return (
    <>
      <li className="dpp-group" data-kind={kind} data-change-group={kind}>
        <h4>{KIND_WORDS[kind].word}</h4><span className="dpp-pick-n">{items.length}</span><span className="dpp-fold-sub">{KIND_WORDS[kind].sub}</span>
      </li>
      {shown.map((x) => card(x))}
      {!whole && items.length > limit + 1 ? <li><button type="button" className="dpp-more-rows" aria-expanded={open} onClick={() => setOpen(!open)} data-change-more={kind}>{open ? "Show fewer" : `Show ${items.length - shown.length} more`}</button></li> : null}
    </>
  );
}

function RunCard({ r, ask, status, pulse, reading, queue, repository, tagIn, now, focus, earlier, dropped = false }: Standing & {
  pulse: ShipPulse | null;
  reading: boolean;
  queue: MergeQueueRead | null;
  repository: string;
  tagIn: string | null;
  now: number;
  focus: DeployFocus | null;
  earlier: CardId | null;
  dropped?: boolean;
}) {
  const { state } = status;
  const to = runWordTarget(r, ask);
  const lifecycle = useRunChange(r, ask);
  const speaks = !!lifecycle && lifecycleSpeaks(status, lifecycle);
  const why = status.why ?? undefined;
  return (
    <li className="dpp-run" id={`ship-${r._id}`} data-tone={speaks ? lifecycle!.now.tone : state.tone} data-change-status={status.kind} data-dropped={dropped ? "" : undefined} data-focus={runMatches(r, focus) ? "" : undefined} data-deploy-run={r._id}>
      <div className="dpp-run-top">
        {tagIn ? <RepoTag workspace={tagIn} repository={repository} /> : null}
        <RunTitle run={r} />
        {status.since ? <span className="dpp-age" title={`Here since ${new Date(status.since).toLocaleString()}`} data-change-since>{ago(now, status.since)}</span> : null}
      </div>
      {/* A change with a record draws the track every surface draws, under one word; a run with none, its flow's own steps. */}
      {lifecycle ? <CardTrack lifecycle={lifecycle} speaks={speaks} state={state} word={to ? <RunWord to={to} word={state.word} /> : undefined} href={to ? ("decision" in to ? `/decisions/${to.decision}` : `/conversation/${to.session}`) : null} detail={why ? <Detail text={why} /> : null} /> : (
      // A change stopped on purpose failed nowhere: its step is where it stands, not a red one.
      <ShipTrack track={trackFor(r)} steps={drivenSteps(r, status) ?? (status.kind === "held" || r.current_node_id?.endsWith("__stopped") ? stepper(r).map((x) => (x === "failed" || x === "active" ? "waiting" : x)) : stepper(r))} state={{ ...state, detail: why }} word={to ? <RunWord to={to} word={state.word} /> : undefined} />
      )}
      <ChangeFacts status={status} evidence={evidenceOf(r, now, queue)} />
      <RunDetails run={r} life={pulseOf(pulse, r._id, now)} reading={reading} now={now} />
      <div className="dpp-refs">
        {r.spawner_conversation_id && !r.stand_in && !(status.owner?.kind === "session" && r.spawner_conversation_id.startsWith(status.owner.id)) ? <EntityIdPill type="session" id={r.spawner_conversation_id} wide /> : null}
        {r.pr ? <EntityIdPill type="pr" id={`${r.pr.repository || repository}#${r.pr.number}`} idLabel={`#${r.pr.number}`} certain compact bare /> : null}
        {r.workflow_slug && r.workflow_slug !== "change" ? <span className="dpp-flowname">{r.workflow_label ?? r.workflow_slug}</span> : null}
        {earlier ? <a className="dpp-earlier" href={`#deploy-${earlier}`}>earlier rounds {earlier === "next" ? "waiting to deploy" : `in ${earlier}`}</a> : null}
      </div>
    </li>
  );
}

/** A run waiting on a decision: its words open the decision, where the person answers it. */
export function DecisionWord({ id, word }: { id: string; word: string }) {
  return <Link href={`/decisions/${id}`} className="dpp-decide" data-deploy-decision={id}>{word}</Link>;
}

/** A run's state word, opening what it waits on (board runWordTarget) when it waits on someone. */
export function RunWord({ to, word }: { to: { decision: string } | { session: string }; word: string }) {
  if ("decision" in to) return <DecisionWord id={to.decision} word={word} />;
  return <Link href={`/conversation/${to.session}`} className="dpp-decide" data-deploy-asking={to.session}>{word}</Link>;
}

/** An open pull request no run carries: its title opens its change, else its page; the stepper reads what GitHub says of it, and the
 *  review a codecast run's reviewer gave on its head, as the PR's page does (PRShipStrip). */
function PrCard({ pr, change, tagIn, now, focus }: { pr: OpenPr; change: CodeChangeRow | null; tagIn: string | null; now: number; focus: DeployFocus | null }) {
  const t = useT();
  const run = usePullRequestRun(pr.repository, pr.number);
  const runVerdict = pr.head_sha && reviewOnHead(run, pr.head_sha) ? run?.review_verdict?.verdict ?? null : null;
  const status = openPrStatus(pr, runVerdict);
  const lifecycle = usePullLifecycle(change?.short_id ?? null, pr);
  const { state } = status;
  // One read of the pull request to a card: where its change draws the track, what comes next is that now's too.
  const comes = lifecycle && pullNext(lifecycle, pr);
  const acts = comes ? { ...status, owner: comes.owner, next: t(comes.next) } : status;
  return (
    <li className="dpp-run" id={`pr-${pr.number}`} data-tone={lifecycle ? lifecycle.now.tone : state.tone} data-focus={prMatches(pr, focus) ? "" : undefined} data-deploy-pr={pr.number}>
      <div className="dpp-run-top">
        {tagIn ? <RepoTag workspace={tagIn} repository={pr.repository} /> : null}
        <Link className="dpp-run-title" href={change ? entityRoute("change", change.short_id)! : `/pr/${pr.repository}/${pr.number}`}>{change?.title ?? pr.title}</Link>
        <span className="dpp-age" title={new Date(pr.created_at).toLocaleString()}>opened {ago(now, pr.created_at)}</span>
      </div>
      {lifecycle ? <CardTrack lifecycle={lifecycle} speaks state={state} /> : <ShipTrack track={CHANGE_STEPS} steps={prStepper(pr, runVerdict)} state={state} />}
      <ChangeFacts status={acts} />
      <div className="dpp-refs">
        <EntityIdPill type="pr" id={`${pr.repository}#${pr.number}`} idLabel={`#${pr.number}`} certain compact bare />
        {pr.author_github_username && acts.owner?.kind !== "name" ? <span className="dpp-flowname">by {pr.author_github_username}</span> : null}
      </div>
    </li>
  );
}
