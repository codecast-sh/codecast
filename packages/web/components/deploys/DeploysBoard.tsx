"use client";
// One target on the Deploys page (doc s97bnygafm0x6p6cwn1f5bn6258jyjfa), or several projects' targets drawn together
// (a personal workspace's projects): its head (what is live, Mine, Roll back, Pause), the production pause, the chip a
// link names, and two columns. Drawn together, each card names its project and nothing presses. Shipping: changes sent through Ship and not on
// main yet. Deploys: Next deploy and every deploy, one card kind, each listing what it carried by session, PR, SHA,
// task, branch or priority, every commit credited to the session that pressed Ship. Drawn from props alone
// (lib/deploys/board.ts derives everything), so a fixture renders it; only an opened deploy's detail reads the store.
import { useContext, useMemo, useState } from "react";
import Link from "next/link";
import { Check, ChevronRight, GitBranch, Loader2, Pause, RotateCcw, X } from "lucide-react";
import { splitQueue, type CommitCiState, type ShippingRun, type ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import type { CheckoutRow } from "@codecast/shared/contracts/checkouts";
import type { DeployReach } from "@codecast/shared/contracts/deployReach";
import type { DeployPauseView } from "@codecast/shared/contracts/deployPause";
import type { MergeQueues } from "../../hooks/useMergeQueues";
import type { ShipPulse } from "@codecast/shared/contracts/shipStatus";
import { entityRoute } from "@codecast/shared/entities";
import { deployNoteHeadline } from "@codecast/shared/contracts/lineDeploy";
import {
  VIEWS, ago, attemptGroups, branchHref, carriedOfAttempts, carriedOfQueue, fold, mineSessionIds, openPrs, queueCommits, recordedOf, rowsFor, shipperOf, shippingRuns, tasksOnMain, yourSessions,
  type BoardDeploy, type BoardQueueCommit, type BoardRow, type BoardView, type Bucket, type CardId, type Carried, type DeployCard as Card, type DeployLine, type OpenPr,
} from "../../lib/deploys/board";
import { carriedMatches, commitMatches, deployMatches, focusWord, reachDeployOn, rowMatches, type DeployFocus } from "../../lib/deploys/focus";
import { changeSpot, type Held, type HoldWord, type Spot } from "../../lib/deploys/spot";
import { isGoing, isOpen, openWords, rebuiltOnly, rollbackTarget, sessionWords, sessionsOf, sourceWord, startedByWords, supersededBy, targetName, targetNow, type DeployProductionRow, type DeployTargetRow, type TeamDeployRow } from "../../lib/deploys/targets";
import { rollBackHere, rollbackOffer, type Press, type RollbackPress } from "../../lib/deploys/press";
import { landFocus } from "../../lib/deploys/landFocus";
import { ageShort } from "../../lib/lineFlow";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useDeployDetail, useSyncDeployDetail } from "../../hooks/useDeployDetail";
import { changeGroups, devPushWords, hasChangeNames, originWords, shownNames, type ChangeGroup } from "./deployRecord";
import { CommitReach, ReachList } from "./ChangeFacts";
import { ServiceProofs } from "../../lib/deploys/serviceProofs";
import { serviceProof, type Asking } from "../../lib/deploys/status";
import { ShippingColumn } from "./ShippingColumn";
import { RepoTag } from "./RepoFace";
import { EntityIdPill } from "../EntityIdPill";
import { useLandedChanges, useSyncLandedAs } from "../../hooks/useChangeOfCode";
import { changeRowsFor, isLooseRow } from "../../lib/deploys/changeRows";
import { CarriedChangeRow } from "./DeployChange";
import { ShareControl } from "../ShareControl";
import { CiMark } from "../ci/CiMark";
import "./deploys.css";

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "—");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Where a deploy's own log is, named by its host. */
const logWord = (d: Pick<TeamDeployRow, "source" | "url">) => `${sourceWord(d)} log`;

const VIEW_WORDS: Record<BoardView, { word: string; rows: string }> = {
  sessions: { word: "Sessions", rows: "sessions" },
  changes: { word: "Changes", rows: "changes" },
  prs: { word: "PRs", rows: "pull requests" },
  shas: { word: "SHAs", rows: "commits" },
  tasks: { word: "Tasks", rows: "tasks" },
  branches: { word: "Branches", rows: "branches" },
  priorities: { word: "Priorities", rows: "priorities" },
};

/** Cards shown before "Earlier deploys". */
const CARDS_SHOWN = 6;

export type DeploysBoardProps = {
  /** The target drawn; with `projects`, the first of them. */
  target: DeployTargetRow;
  /** Several projects' targets drawn as one board: every one's deploys newest first and every one's Ship runs, each card
   *  tagged with its project. No Next deploy, no presses, no link chip. */
  projects?: ReadonlyArray<DeployTargetRow>;
  /** A person's own workspace: everything is theirs (no Mine, no "Your sessions"), and Shipping shows though its
   *  targets are known only from their records. */
  personal?: boolean;
  /** What the head names in place of the target: a personal page's project, or how many of its projects are on. */
  heading?: string;
  production: DeployProductionRow | undefined;
  /** The team's deploys (the board reads this target's). */
  deploys: ReadonlyArray<TeamDeployRow>;
  /** workflow_runs.shippingRuns: Ship runs on their way, and who pressed Ship on recent runs; null while it is read. */
  shipping: { runs: ReadonlyArray<ShippingRun>; shippers: ReadonlyArray<ShippingShipper> } | null;
  /** The Ship runs could not be read (a backend without the query yet): Shipping says so; nothing is credited. */
  shippingError?: boolean;
  /** The runs' last signs of life (hooks/useShipPulse), and that they could not be read. */
  pulse?: ShipPulse | null;
  pulseFailed?: boolean;
  /** Each repository's merge queue as last read (hooks/useMergeQueues). */
  queues?: MergeQueues | null;
  asking?: Asking;
  /** The target repository's pull requests the store holds (Shipping draws the open ones no run carries); null while unread. */
  prs: ReadonlyArray<OpenPr> | null;
  /** The open pull requests could not be read: Shipping says so, and a link is placed without them. */
  prsFailed?: boolean;
  /** The viewer's GitHub login: Mine keeps the pull requests they opened. */
  meLogin: string | null;
  /** deployRefs.deployLines by deploy id, for the cards shown: their commits' lines, PR and branch (left empty until read). */
  linesByDeploy?: ReadonlyMap<string, ReadonlyArray<DeployLine>>;
  /** The deploys whose lines the cards now shown want, each time that set changes. */
  onLinesWanted?: (deployIds: string[]) => void;
  /** The team's checkouts: a run with no PR yet finds its repository and branch by the one it runs in. */
  checkouts: ReadonlyArray<Pick<CheckoutRow, "path" | "repository" | "branch" | "upstream">>;
  /** The viewer's user id: Mine, the blue dot and "Your sessions". */
  me: string | null;
  now: number;
  /** The team has priorities on: the switch offers Priorities. */
  priorities: boolean;
  /** What a link points at, where reach says it went, and a deploy a link opens. */
  focus: DeployFocus | null;
  reach: DeployReach | null;
  openDeploy: string | null;
  show: BoardView;
  mine: boolean;
  onShow: (v: BoardView) => void;
  onMine: (on: boolean) => void;
  onClearFocus: () => void;
  onPress: (p: Press) => void;
  onRollback: (p: RollbackPress) => void;
  onPause: () => void;
  onLift: () => void;
};

export function DeploysBoard(p: DeploysBoardProps) {
  const { target: t, production, now, focus, mine, me } = p;
  const mixed = !!p.projects;
  // Drawn together, each card names its project, unless every target drawn is one project's.
  const repositories = useMemo(() => [...new Set((p.projects ?? [t]).map((x) => x.repository))], [p.projects, t]);
  const tagged = repositories.length > 1;
  const show = p.show === "priorities" && !p.priorities ? "sessions" : p.show;
  // Each target's own state; drawn together, their histories merge newest first and no one target's live leads.
  const nows = useMemo(() => (p.projects ?? [t]).map((x) => ({ t: x, n: targetNow(x, p.deploys) })), [p.projects, t, p.deploys]);
  const n = useMemo(() => (mixed ? { live: null, open: null, failed: null, history: nows.flatMap((x) => x.n.history).sort((a, b) => b.created_at - a.created_at) } : nows[0].n), [mixed, nows]);
  const history = n.history as BoardDeploy[];
  // A deploy's own target (its card's presses, its "Live now"), by the target and repository it names.
  const nowOf = (d: Pick<TeamDeployRow, "target" | "repository">) => nows.find((x) => x.t.name === d.target && (!d.repository || x.t.repository === d.repository)) ?? nows[0];
  // Projects drawn together have no queue: they are known from their records.
  const queue = useMemo(() => (mixed ? [] : queueCommits(t.queue.groups)), [mixed, t.queue.groups]);
  const shippers = p.shipping?.shippers;
  const lines = p.linesByDeploy;
  const board = useMemo(() => {
    const credit = shipperOf(shippers ?? []);
    const { going, sending, next: nextCommits } = splitQueue(queue, history, mixed ? null : t.queue.head_sha);
    // The commits the queue counted but did not list are the oldest waiting: Next deploy's while nothing is going out,
    // else the going-out deploy's (it sends everything up to its own commit).
    const older = mixed ? 0 : Math.max(0, t.queue.commits - t.queue.shown);
    // Only a deploy actually sending the queue takes them; a rollback or an old request at an unlisted sha does not.
    const sends = !!going && sending.length > 0;
    const unlisted = sends ? 0 : older;
    const next = nextCommits.length ? carriedOfQueue(nextCommits, credit, unlisted) : null;
    const cards: Card[] = attemptGroups(history).map((g) => ({ deploys: g, carried: carriedOfAttempts(g, queue, credit, lines, sends && g[0] === going ? older : 0) }));
    const mineIds = mineSessionIds([next, ...cards.map((c) => c.carried)], me);
    // Every pull request whose commit is on main, waiting or deployed (from the cards' commits), by repository.
    const landedPrs = new Map<string, Set<number>>();
    const land = (repository: string, pr: number | null | undefined) => {
      if (!pr) return;
      const key = repository.toLowerCase();
      landedPrs.set(key, (landedPrs.get(key) ?? new Set()).add(pr));
    };
    for (const x of next?.commits ?? []) land(t.repository, x.pr);
    for (const c of cards) for (const x of c.carried.commits) land(c.deploys[0].repository || t.repository, x.pr);
    for (const c of queue) land(t.repository, c.pr_number);
    return { queue, going, nextCommits, next, unlisted, cards, mineIds, landedPrs, your: yourSessions(next, cards, mineIds), onMain: tasksOnMain(queue, history, mixed ? null : t.queue.head_sha) };
  }, [queue, history, shippers, lines, mixed, t.repository, t.queue.commits, t.queue.shown, t.queue.head_sha, me]);

  // Where the linked thing is: waiting in the queue, or on the deploys that took it out (reach names the one that holds
  // a PR or commit; anything else is matched on what each deploy carried), or on a Ship run on its way.
  const held = reachDeployOn(p.reach, t.name);
  const focusDeploys = !focus ? [] : held ? history.filter((d) => d.short_id === held.short_id) : history.filter((d) => deployMatches(d, focus));
  const runs = p.shipping?.runs ?? null;
  // As the Shipping column reads them: a run whose PR is on main already is not on its way.
  const landedHere = board.landedPrs.get(t.repository.toLowerCase());
  const shipping = useMemo(() => (runs ? shippingRuns(runs, { repository: t.repository, checkouts: p.checkouts, now, landedPrs: landedHere }) : null), [runs, t.repository, p.checkouts, now, landedHere]);
  // The open pull requests no run carries, as Shipping draws them: a link to one finds its card there.
  // Null until both are read (or the runs can't be), as the column draws them: a PR a run carries is never named as
  // runless. A target drawn from deploy records alone has no Shipping column, and an unreadable list places nothing.
  const prCards = useMemo(() => {
    if ((t.record_only && !p.personal) || p.prsFailed) return [];
    if (!p.prs || !(shipping || p.shippingError)) return null;
    return openPrs(p.prs, { repository: t.repository, runs: shipping ? [...shipping.moving, ...shipping.dropped] : [], landedPrs: landedHere });
  }, [t.record_only, p.personal, p.prsFailed, p.prs, t.repository, shipping, p.shippingError, landedHere]);
  const pause = production?.pause ?? null;
  // Where the linked change stands here: the deploy that holds it, its place in what waits and what holds it, or its run.
  const onTarget = p.reach?.targets.find((r) => r.target === t.name);
  const spot = focus && !mixed ? changeSpot({
    focus, target: t, queue, history: n.history, live: n.live, focusDeploys, paused: !!pause, shipping, shippingError: p.shippingError, openPrs: prCards,
    reach: onTarget ? { short_id: onTarget.deploy?.short_id ?? "", state: onTarget.state } : null,
  }) : null;
  // A link brings what it names on screen and flashes it, wherever it is in either column; the rows find themselves.
  const focusKey = focus ? `${focus.kind}:${focusWord(focus)}` : null;
  useWatchEffect(() => (focusKey ? landFocus() : undefined), [focusKey]);

  const back = mixed ? null : rollbackTarget(n.history, n.live);
  const backPaused = rollbackOffer(back, t, production, p.deploys);
  const waiting = t.queue.commits;
  const proof = mixed || t.record_only ? null : serviceProof(t, n, now);
  const showShipping = !t.record_only || !!p.personal;
  return (
    <section className="dpp-main" data-deploy-pane={mixed ? "projects" : t.name}>
      <header className="dpp-head">
        <div className="dpp-head-name">
          <h2 data-deploy-heading>{p.heading ?? targetName(t)}</h2>
          {mixed || p.heading || !t.about ? null : <span className="dpp-about" data-deploy-about>{t.about}</span>}
          {mixed ? null : <span className="dpp-policy" data-policy={t.policy}>{p.personal ? "with every Ship" : t.record_only ? "from its deploy records" : t.runs === "push" ? "on every push" : t.policy === "auto" ? "on green CI" : t.policy === "release" ? "with every release" : "on a press"}</span>}
        </div>
        <div className="dpp-live">
          {mixed ? null : <>
          <span className="dpp-head-sub">{t.repository}</span>
          <span className="dpp-k">Live</span>
          {n.live ? (
            <span className="dpp-v"><code>{short(n.live.sha)}</code>{n.live.version && !(n.live.sha ?? "").startsWith(n.live.version.slice(0, 7)) ? <span className="dpp-ver">{n.live.version}</span> : null}<span className="dpp-dp">{n.live.short_id}</span><span className="dpp-age">{ago(now, n.live.live_at ?? n.live.created_at)}</span></span>
          ) : <span className="dpp-v dpp-dim">no live version known</span>}
          {proof ? <span className="dpp-proof" data-proof={proof.state} data-service-proof={t.name}>{proof.words}{proof.source ? <span className="dpp-dim">{proof.source}</span> : null}</span> : null}
          {t.dev_push ? <span className="dpp-devpush" data-deploy-dev-push={t.name}>{devPushWords(t.dev_push, now)}</span> : null}
          </>}
        </div>
        <div className="dpp-actions">
          {p.personal ? null : <button type="button" className="dpp-mine" aria-pressed={mine} onClick={() => p.onMine(!mine)} title="Only your work and your sessions, in both columns" data-deploy-mine>Mine</button>}
          {!t.record_only && t.runs !== "push" && waiting === 0 && !n.open && t.queue.known && !t.queue.reading ? <span className="dpp-current" data-deploy-current={t.name}><Check className="w-3.5 h-3.5" strokeWidth={3} aria-hidden />Up to date</span> : null}
          {backPaused ? (
            <button type="button" className="dpp-back" aria-haspopup="dialog" onClick={() => p.onRollback(backPaused)} data-deploy-rollback={t.name}>
              <RotateCcw className="w-3 h-3" aria-hidden />Roll back to {short(backPaused.of.sha)}
            </button>
          ) : !t.workflow && back && (t.can_redeploy_sha || t.can_rollback_unpaused) && !n.open ? (
            <button type="button" className="dpp-back" onClick={() => p.onPress({ target: t, action: t.can_rollback_unpaused ? "rollback" : "redeploy", of: back })} data-deploy-rollback={t.name}>
              <RotateCcw className="w-3 h-3" aria-hidden />Roll back to {short(back.sha)}
            </button>
          ) : null}
          {production?.can_pause && !pause && !t.record_only && !mixed ? (
            <button type="button" className="dpp-back" aria-haspopup="dialog" onClick={p.onPause} data-deploy-pause={t.repository}>
              <Pause className="w-3 h-3" aria-hidden />Pause
            </button>
          ) : null}
        </div>
      </header>

      {pause ? <Paused p={pause} canLift={!!production?.can_lift} now={now} onLift={p.onLift} /> : null}
      {focus && spot ? <FocusChip focus={focus} repository={t.repository} spot={spot} onClear={p.onClearFocus} /> : null}
      {focus && !mixed && p.reach ? <ReachList reach={p.reach} repository={t.repository} now={now} /> : null}

      {/* Shipping on the left, Deploys on the right once the page is wide (deploys.css), each its own scroll; narrower, Deploys comes first. */}
      <div className="dpp-body">
        {showShipping ? (
          <div className="dpp-col" data-deploy-col="before">
            <ShippingColumn workspace={t.workspace} runs={runs} shippers={shippers ?? []} error={!!p.shippingError} pulse={p.pulse} pulseFailed={p.pulseFailed} queues={p.queues} asking={p.asking} prs={p.prs} prsFailed={!!p.prsFailed} checkouts={p.checkouts} repositories={repositories} tagIn={tagged ? t.workspace : null} now={now} me={me} meLogin={p.meLogin} mine={mine} focus={focus} onMain={board.onMain} landedPrs={board.landedPrs} />
          </div>
        ) : null}
        <div className="dpp-col" data-deploy-col="after">
          <DeploysColumn {...p} show={show} n={n} nowOf={nowOf} tagged={tagged} shipping={showShipping} board={board} focusDeploys={focusDeploys} />
        </div>
      </div>
    </section>
  );
}

type BoardModel = {
  queue: BoardQueueCommit[];
  going: BoardDeploy | null;
  nextCommits: BoardQueueCommit[];
  next: Carried | null;
  unlisted: number;
  cards: Card[];
  mineIds: Set<string>;
  your: ReturnType<typeof yourSessions>;
};

type TargetAt = { t: DeployTargetRow; n: ReturnType<typeof targetNow> };

function DeploysColumn(p: Omit<DeploysBoardProps, "shipping"> & { n: ReturnType<typeof targetNow>; nowOf: (d: TeamDeployRow) => TargetAt; tagged: boolean; shipping: boolean; board: BoardModel; focusDeploys: TeamDeployRow[] }) {
  const { target: t, production, now, focus, mine, show, n, board, focusDeploys } = p;
  const mixed = !!p.projects;
  const { going, nextCommits, next, cards, mineIds, your } = board;
  const isMine = (id: string) => mineIds.has(id);
  const mineCard = (c: Carried | null) => !!c?.sessions.some((s) => mineIds.has(s.id));
  const cardFocus = (c: Card) => !!focus && (c.deploys.some((d) => focusDeploys.includes(d)) || c.carried.commits.some((x) => carriedMatches(x, focus)));
  // Mine narrows the cards to those holding one of the viewer's sessions; the card a link points at always stays.
  // The deploy a link opens (`deploy=`, beside the change it focuses) is drawn and kept like the one it points at.
  const opens = (c: Card) => !!p.openDeploy && c.deploys.some((d) => d.short_id === p.openDeploy);
  const shown = mine ? cards.filter((c) => mineCard(c.carried) || cardFocus(c) || opens(c)) : cards;
  // The card a link points at is always drawn, even when reach or a feed finds it after the page opened.
  const firstFocused = shown.findIndex(cardFocus);
  const [extra, setExtra] = useState(0);
  const limit = Math.max(CARDS_SHOWN + extra, firstFocused + 1, shown.findIndex(opens) + 1);
  // Lines are read only for the cards on screen, by the attempt each lists.
  const wanted = shown.slice(0, limit).flatMap((c) => { const d = recordedOf(c.deploys, board.queue); return d?.commit_rows?.length ? [d._id] : []; }).join(",");
  const onLinesWanted = p.onLinesWanted;
  useWatchEffect(() => { onLinesWanted?.(wanted ? wanted.split(",") : []); }, [wanted, onLinesWanted]);
  const total = n.history.length;
  const count = mine ? `${shown.reduce((k, c) => k + c.deploys.length, 0)} of ${total}` : String(total);
  const nextFocus = !!focus && nextCommits.some((c) => commitMatches(c, focus));
  const showNext = !mixed && !t.record_only && (!!next || !t.queue.known || !!t.queue.reading);
  const views = VIEWS.filter((v) => v !== "priorities" || p.priorities);
  return (
    <section className="dpp-sec" data-deploy-deploys>
      <h3 className="dpp-colhead">
        Deploys<span className="dpp-num" data-deploy-count>{count}</span>
        {p.shipping ? <a className="dpp-jump" href="#dpp-shipping">Shipping ↓</a> : null}
        <span className="dpp-labels dpp-switch" role="group" aria-label="What each deploy lists" data-deploy-switch>
          {views.map((v) => <button key={v} type="button" aria-pressed={show === v} onClick={() => p.onShow(v)} data-deploy-view={v}>{VIEW_WORDS[v].word}</button>)}
        </span>
      </h3>
      {p.personal ? null : <YourSessions buckets={your.buckets} />}
      <ul className="dpp-cards">
        {showNext ? (
          <li className="dpp-card" id="deploy-next" data-kind="next" data-focus={nextFocus && !(next && rowsHold(next, show, isMine, focus)) ? "" : undefined} data-deploy-card="next">
            <div className="dpp-card-head">
              <b className="dpp-card-title">Next deploy</b>
              <span className="dpp-meta">
                {t.queue.reading
                  ? <span className="dpp-fact" data-deploy-queue-reading>Reading what waits on main since {n.live?.short_id ?? "the live deploy"}…</span>
                  : t.queue.known
                  ? <span className="dpp-fact">{plural(nextCommits.length + board.unlisted, "commit")} on main{going ? ` after ${going.short_id}` : n.live ? ` after ${n.live.short_id}` : ""}</span>
                  : <span className="dpp-fact" data-deploy-queue-unknown>Live <code>{short(n.live?.sha)}</code> is not on main, so what waits here can't be counted</span>}
                {nextCommits.length ? <><HeadCi ci={t.queue.head_ci} url={t.queue.head_ci_url} /><CiMark repository={t.repository} sha={t.queue.head_sha} /></> : null}
              </span>
              <span className="dpp-card-end"><DeployButton t={t} production={production} n={n} onPress={p.onPress} /></span>
            </div>
            {next ? <CarriedList carried={next} view={show} mine={mine} isMine={isMine} newer={your.newer} self="next" focus={focus} workspace={t.workspace} repository={t.repository} me={p.me} now={now} /> : null}
          </li>
        ) : null}
        {shown.slice(0, limit).map((c) => {
          // Each card is its own target's: its "Live now" and its presses read that target, and drawn together it names its project.
          const at = p.nowOf(c.deploys[0]);
          return <DeployCard key={c.deploys[0]._id} card={c} {...p} target={at.t} view={show} live={at.n.live} tag={p.tagged} still={mixed} isMine={isMine} newer={your.newer} focused={cardFocus(c)} />;
        })}
        {shown.length > limit ? (
          <li>
            <button type="button" className="dpp-fold dpp-older" onClick={() => setExtra(limit - CARDS_SHOWN + 20)} data-deploy-older={shown.length - limit}>
              <ChevronRight className="dpp-chev" aria-hidden />Earlier deploys<span className="dpp-pick-n">{shown.length - limit}</span>
            </button>
          </li>
        ) : null}
        {!showNext && !shown.length ? <li className="dpp-card dpp-card--none">{mine ? "None of yours" : "No deploys yet"}</li> : null}
      </ul>
    </section>
  );
}

/** Where each of the viewer's sessions is now, each part a link to the card that holds it. */
function YourSessions({ buckets }: { buckets: Record<Bucket, { count: number; card: CardId | null }> }) {
  const parts = ([["waiting", "waiting to deploy"], ["going", "going out"], ["live", "live"]] as const).filter(([b]) => buckets[b].count);
  if (!parts.length) return <p className="dpp-sub" data-deploy-yours="">None of your sessions are in these deploys</p>;
  return (
    <p className="dpp-sub" data-yours data-deploy-yours={parts.map(([b]) => `${b}:${buckets[b].count}`).join(",")}>
      <i className="dpp-you" aria-hidden />
      <span>Your sessions: {parts.map(([b, words], i) => <span key={b} className="dpp-part">{i ? " · " : ""}<a href={`#deploy-${buckets[b].card}`}>{buckets[b].count} {words}</a></span>)}</span>
    </p>
  );
}

/** The press that sends what waits: one click into the confirm flow (useDeployPress), or why it can't go now. */
function DeployButton({ t, production, n, onPress }: { t: DeployTargetRow; production: DeployProductionRow | undefined; n: ReturnType<typeof targetNow>; onPress: (p: Press) => void }) {
  if (t.runs === "push") return <span className="dpp-auto">goes out when main moves</span>;
  const pause = production?.pause ?? null;
  const blocked = pause ? "Production is paused" : n.open ? openWords(n.open) : !t.can_deploy ? "No machine publishes it" : t.queue.reading ? "Reading what waits on main" : t.queue.known && t.queue.commits === 0 ? "Nothing waiting" : null;
  // Red CI on what it would send is never the primary press: it stays a plain button, and the confirm says CI failed.
  const red = t.queue.head_ci === "failed";
  return (
    <button type="button" className={red ? "dpp-back" : "dpp-go"} data-ci={red ? "failed" : undefined} disabled={!!blocked} title={blocked ?? undefined} onClick={() => onPress({ target: t, action: "deploy", of: null })} data-deploy-go={t.name}>
      {t.queue.known ? "Deploy" : "Deploy main"}
    </button>
  );
}

function DeployCard({ card, view, mine, me, focus, now, target: t, production, deploys, live, tag, still, isMine, newer, focused, openDeploy, onPress, onRollback }: Omit<DeploysBoardProps, "shipping"> & {
  card: Card; view: BoardView; live: TeamDeployRow | null; tag: boolean; still: boolean; isMine: (id: string) => boolean; newer: ReadonlyMap<string, CardId>; focused: boolean;
}) {
  const [lead, ...earlier] = card.deploys;
  const c = card.carried;
  // Which attempt's detail is open: the one a link names (any attempt on the card), else whichever the viewer opens.
  const [opened, setOpened] = useState<string | null>(card.deploys.some((d) => d.short_id === openDeploy) ? openDeploy : null);
  const openOne = card.deploys.find((d) => d.short_id === opened) ?? null;
  const toggle = (d: TeamDeployRow) => setOpened(opened === d.short_id ? null : d.short_id);
  const isLive = card.deploys.some((d) => d._id === live?._id);
  // A request with no commit carries nothing out: it is asked for, not going out (a stale one would say so forever).
  // An open deploy asked for before the live one never went out (targets targetNow): it is not going out, whatever it says.
  const stale = isOpen(lead) && supersededBy(lead, live);
  const going = isOpen(lead) && !stale && isGoing(lead);
  const at = lead.live_at ?? lead.created_at;
  const empty = !c.commits.length && !c.sessions.length;
  // A cancelled or failed attempt that sent nothing is one line: its pill already says what happened.
  const quiet = empty && (lead.status === "cancelled" || lead.status === "failed");
  const step = going ? (lead.steps?.find((s) => s.status === "running")?.id ?? "no step reported yet") : null;
  // Roll back here is offered on whichever attempt at this commit went live.
  const wentLive = card.deploys.find((d) => d.status === "live") ?? lead;
  // Drawn together, nothing presses.
  const back = still ? null : rollbackOffer(wentLive, t, production, deploys);
  const here = back || still ? null : rollBackHere(wentLive, t, deploys);
  // The card itself lights up when the view draws no row holding the linked thing.
  const rowHit = rowsHold(c, view, isMine, focus);
  return (
    <li className="dpp-card" id={`deploy-${lead.short_id}`} data-kind={stale ? "stale" : lead.status === "requested" && !going ? "asked" : lead.status} data-live={isLive ? "" : undefined} data-quiet={quiet ? "" : undefined}
      data-focus={focused && (focus?.kind === "deploy" || !rowHit) ? "" : undefined} data-deploy-card={lead.short_id || lead._id}>
      <div className="dpp-card-head">
        <StatePill status={lead.status} live={isLive} sha={lead.sha} stale={stale} service={`${t.repository}#${t.name}`} />
        {tag ? <RepoTag workspace={t.workspace} repository={t.repository} /> : null}
        <button type="button" className="dpp-card-title" aria-expanded={opened === lead.short_id} onClick={() => toggle(lead)} data-deploy-open={lead.short_id}>{lead.short_id || "…"}</button>
        <span className="dpp-meta">
          {lead.sha ? <code className="dpp-sha">{short(lead.sha)}</code> : null}
          {lead.sha ? <CiMark repository={lead.repository ?? t.repository} sha={lead.sha} /> : null}
          <span className="dpp-by">{startedByWords(lead)}</span>
          {lead.action !== "deploy" ? <span className="dpp-fact">{lead.action === "rollback" ? "rolled back" : "redeployed"} to {lead.rollback_of ?? short(lead.sha)}</span> : null}
          {earlier.length ? (
            <span className="dpp-fact">same commit {earlier.map((d, i) => (
              <span key={d._id}>{i ? ", " : ""}{d.status === "live" ? "went out" : d.status} earlier as <button type="button" className="dpp-attempt" aria-expanded={opened === d.short_id} onClick={() => toggle(d)} data-deploy-open={d.short_id}>{d.short_id}</button></span>
            ))}</span>
          ) : null}
          {lead.live_at && lead.live_at - lead.created_at >= 60_000 ? <span className="dpp-fact" title="From being asked for to live" data-deploy-took>took {ageShort(lead.live_at - lead.created_at)}</span> : null}
          {going ? <span className="dpp-fact" data-deploy-sending>{plural(c.commits.length + c.more, "commit")}</span> : null}
          {step ? <span className="dpp-fact" data-deploy-step>{step}</span> : null}
          {lead.after?.open && lead.status !== "failed" ? <AfterMark after={lead.after} /> : null}
        </span>
        <span className="dpp-card-end">
          {back ? <button type="button" className="dpp-row-act" aria-haspopup="dialog" onClick={() => onRollback(back)} data-deploy-redeploy={wentLive.short_id}><RotateCcw className="w-3 h-3" aria-hidden />Roll back here</button>
          : here ? <button type="button" className="dpp-row-act" onClick={() => onPress(here)} data-deploy-redeploy={wentLive.short_id}><RotateCcw className="w-3 h-3" aria-hidden />Roll back here</button>
          : null}
          <span className="dpp-age" title={`${lead.live_at ? "Went live" : lead.status === "requested" && !going ? "Asked for" : "Started"} ${new Date(at).toLocaleString()}`}>{ago(now, at)}</span>
        </span>
      </div>
      {lead.status === "failed" && lead.note ? <p className="dpp-card-note" title={lead.note}>{deployNoteHeadline(lead.note)}</p> : null}
      {openOne ? <DeployDetail d={openOne} now={now} /> : null}
      {quiet ? null
        : empty ? <p className="dpp-none">{lead.status === "live" ? (rebuiltOnly(lead) ? "Rebuilt, nothing new" : "Nothing recorded") : "Nothing recorded yet"}</p>
        : <CarriedList carried={c} view={view} mine={mine} isMine={isMine} newer={newer} self={lead.short_id} focus={focus} workspace={t.workspace} repository={t.repository} me={me} now={now} />}
    </li>
  );
}

/** Whether the view draws a row holding the linked thing (Branches unrecorded draws none). */
function rowsHold(c: Carried, view: BoardView, isMine: (id: string) => boolean, focus: DeployFocus | null): boolean {
  if (!focus || (view === "branches" && !c.branchesKnown)) return false;
  // The Changes view lists every commit of the card, under its change or with those that have none.
  if (view === "changes") return rowsFor(c, "shas", isMine).some((r) => rowMatches(r, c, focus));
  return rowsFor(c, view, isMine).some((r) => rowMatches(r, c, focus));
}

/** What a card carried, as the switch lists it: own rows first with a blue dot, + and − in their own columns. */
function CarriedList({ carried: c, view, mine, isMine, newer, self, focus, workspace, repository, me, now }: {
  now: number;
  workspace: string;
  carried: Carried; view: BoardView; mine: boolean; isMine: (id: string) => boolean; newer: ReadonlyMap<string, CardId>; self: CardId; focus: DeployFocus | null; repository: string; me: string | null;
}) {
  const byChange = view === "changes";
  const changeOf = useLandedChanges(workspace);
  const landed = useSyncLandedAs(byChange ? repository : null, useMemo(() => (byChange ? c.commits.map((x) => x.sha) : []), [byChange, c.commits]));
  const all = byChange ? changeRowsFor(c, repository, isMine, changeOf, landed.asked) : rowsFor(c, view, isMine, me);
  const hit = (r: BoardRow) => rowMatches(r, c, focus);
  // Next deploy's row holding the linked change is what the focus chip's place (N of M) links to.
  const placeRow = self === "next" ? all.find(hit)?.key ?? null : null;
  // Mine keeps the viewer's rows, and the row a link points at.
  const rows = mine ? all.filter((r) => r.mine || hit(r)) : all;
  const { shown, hidden } = fold(rows.length);
  // Folded rows open on their own while one of them is the linked thing; the viewer's press then decides.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? rows.slice(shown).some(hit);
  // The commits in no change open in place, each as its own row.
  const [loose, setLoose] = useState(false);
  const opened = (r: BoardRow) => (byChange && loose && isLooseRow(r) ? [r, ...rowsFor({ ...c, commits: c.commits.filter((x) => r.shas!.includes(x.sha)) }, "shas", isMine)] : [r]);
  if (view === "branches" && !c.branchesKnown) return <p className="dpp-none">Branches aren't recorded on this deploy</p>;
  if (!rows.length) return <p className="dpp-none" data-deploy-none-mine={mine ? "" : undefined}>{mine ? "None of yours" : "Nothing recorded"}</p>;
  // The column of numbers is there once one of the rows has some.
  const counted = view !== "tasks" && rows.some((r) => r.insertions != null || r.deletions != null);
  return (
    <>
      <ul className="dpp-list" data-view={view}>
        {(open ? rows : rows.slice(0, shown)).flatMap(opened).map((r) => (
          <li key={r.key} className="dpp-row" data-counted={counted ? "" : undefined} data-mine={r.mine ? "" : undefined} id={r.key === placeRow ? NEXT_FOCUS_ROW : undefined} data-focus={hit(r) ? "" : undefined} data-deploy-row={r.key}>
            <span className="dpp-gutter">{r.mine && !mine ? <i className="dpp-you" title="Yours" aria-label="yours" /> : null}</span>
            {byChange && !r.sha ? <CarriedChangeRow row={r} open={loose} onToggle={() => setLoose(!loose)} /> : <RowItem r={r} c={c} view={byChange ? "shas" : view} newer={newer} self={self} repository={repository} now={now} />}
            {counted ? <Lines add={r.insertions} del={r.deletions} /> : null}
          </li>
        ))}
      </ul>
      {hidden ? <button type="button" className="dpp-more-rows" onClick={() => setToggled(!open)} data-deploy-rows-more={hidden}>{open ? "Show fewer" : `Show ${hidden} more ${VIEW_WORDS[view].rows}`}</button> : null}
      {c.more > 0 && view !== "sessions" && view !== "priorities" ? <p className="dpp-none">+{c.more} older {c.more === 1 ? "commit" : "commits"} not listed</p> : null}
    </>
  );
}

/** One row's item: the app's own pill for the session, task, priority, PR or commit (whole title, wrapping as prose), or a branch's. */
function RowItem({ r, c, view, newer, self, repository, now }: { now: number; r: BoardRow; c: Carried; view: BoardView; newer: ReadonlyMap<string, CardId>; self: CardId; repository: string }) {
  if (view === "sessions") {
    if (!r.session) return <span className="dpp-row-main dpp-dim">{plural(r.commits ?? 0, "commit")} not from a session</span>;
    const later = newer.get(r.session);
    // A session the viewer may not read comes without a title: the pill resolves what it may show from the id.
    const title = c.sessions.find((s) => s.id === r.session)?.title;
    return (
      <span className="dpp-row-main">
        <EntityIdPill type="session" id={r.session} label={title ? sessionWords({ conversation_id: r.session, title }) : undefined} wide />
        {later && later !== self ? <span className="dpp-newer">newer work {later === "next" ? "waiting to deploy" : `going out in ${later}`}</span> : null}
      </span>
    );
  }
  if (view === "tasks") return <span className="dpp-row-main"><EntityIdPill type="task" id={r.task!} label={r.label ?? undefined} wide /></span>;
  if (view === "branches") return <span className="dpp-row-main">{r.branch ? <BranchPill branch={r.branch} pr={r.pr ?? null} repository={repository} /> : <span className="dpp-dim">Branch not recorded</span>}</span>;
  if (view === "priorities") return <span className="dpp-row-main">{r.priority ? <EntityIdPill type="priority" id={r.priority.id} label={r.label ?? undefined} wide /> : <span className="dpp-dim">No priority</span>} <span className="dpp-dim">· {plural(r.sessions?.length ?? 0, "session")}</span></span>;
  // Every PR a deploy carried is merged: the board shows it at full colour, not a settled reference's dim.
  if (view === "prs" && r.pr) return <span className="dpp-row-main" data-deploy-pr={r.pr}><EntityIdPill type="pr" id={`${repository}#${r.pr}`} label={`#${r.pr} ${r.label}`} certain wide bare undimmed /></span>;
  if (view === "prs") return <span className="dpp-row-main"><span className="dpp-dim">No PR ·</span> {r.label}</span>;
  return <span className="dpp-row-main"><EntityIdPill type="commit" id={`${repository}@${r.sha!.slice(0, 10)}`} label={`${short(r.sha)} ${r.label}`} certain wide bare /> <CiMark repository={repository} sha={r.sha} compact /> <CommitReach repository={repository} sha={r.sha!} now={now} /></span>;
}

/** A branch as an object: green like a pull request, wrapping as prose, opening where branchHref says. */
function BranchPill({ branch, pr, repository }: { branch: string; pr: number | null; repository: string }) {
  const away = !pr;
  return (
    <Link href={branchHref(repository, branch, pr)} target={away ? "_blank" : undefined} rel={away ? "noreferrer" : undefined} className="dpp-branch-pill" data-deploy-branch={branch} title={pr ? `${branch} · #${pr}` : `${branch} on GitHub`}>
      <GitBranch aria-hidden />{branch}
    </Link>
  );
}

/** Lines added and removed, the way GitHub prints them; an empty place where nothing recorded them. */
function Lines({ add, del }: { add?: number; del?: number }) {
  if (add == null && del == null) return <span className="dpp-lines" />;
  return <span className="dpp-lines"><b className="dpp-add">+{(add ?? 0).toLocaleString()}</b><b className="dpp-del">−{(del ?? 0).toLocaleString()}</b></span>;
}

/** A deploy's state, first in its card's head; Next deploy has none. */
function StatePill({ status, live, sha, stale = false, service }: { status: TeamDeployRow["status"]; live: boolean; sha: string | null | undefined; stale?: boolean; service: string }) {
  // Its record alone says it is the newest one live; "Live now" waits for the service itself to answer with its version.
  const proof = useContext(ServiceProofs).get(service);
  const unproved = live && !!proof && proof.state !== "confirmed";
  // A deploy asked for with no commit yet carries nothing out: it is not "going out" (a stale request would say so forever).
  const [word, tone] = unproved ? ["Latest deployed", "done"] : live ? ["Live now", "green"] : stale ? ["Never went out", "idle"] : status === "running" || (status === "requested" && sha) ? ["Going out", "yellow"] : status === "requested" ? ["Asked for", "idle"] : status === "failed" ? ["Failed", "red"] : status === "cancelled" ? ["Cancelled", "idle"] : ["Deployed", "done"];
  return (
    <span className="dpp-pill" data-tone={tone} data-deploy-state={word} title={live && proof ? proof.words : undefined}>
      {tone === "yellow" ? <Loader2 className="animate-spin" aria-hidden /> : tone === "green" || tone === "done" ? <Check strokeWidth={3} aria-hidden /> : tone === "red" ? <X strokeWidth={3} aria-hidden /> : null}{word}
    </span>
  );
}

/** CI on what a deploy now would send, in words beside the press. */
function HeadCi({ ci, url }: { ci: CommitCiState; url: string | null }) {
  const word = ci === "passed" ? "CI passed" : ci === "failed" ? "CI failed" : ci === "running" ? "CI running" : "No CI run";
  return url ? <a className="dpp-headci" data-ci={ci} href={url} target="_blank" rel="noreferrer" data-deploy-ci>{word}</a> : <span className="dpp-headci" data-ci={ci} data-deploy-ci>{word}</span>;
}

/** What happened after a deploy went live: quiet, or the errors that started or came back in its window. */
function AfterMark({ after }: { after: NonNullable<TeamDeployRow["after"]> }) {
  if (after.quiet) return <span className="dpp-after" data-tone="ok">quiet since</span>;
  const parts = [after.new_errors ? `${after.new_errors} new ${after.new_errors === 1 ? "error" : "errors"}` : null, after.regressions ? `${after.regressions} came back` : null].filter(Boolean);
  return parts.length ? <span className="dpp-after" data-tone="bad" title="Errors that started or came back anywhere in the workspace since this went live">since: {parts.join(" · ")}</span> : null;
}

/** One deploy whole: who sent it, its steps, what its push added and dropped, its note and its own log. */
export function DeployDetail({ d, now }: { d: TeamDeployRow; now: number }) {
  // The row counts what a push added and dropped; the names come with the deploy itself, held in deployDetails.
  useSyncDeployDetail(hasChangeNames(d) ? d.short_id : null);
  const names = useDeployDetail(d._id);
  const origin = originWords(d);
  return (
    <div className="dpp-detail" data-deploy-detail={d.short_id}>
      <dl>
        <dt>Sent</dt><dd><code>{short(d.previous_sha)}</code> → <code>{short(d.sha)}</code>{d.version && !(d.sha ?? "").startsWith(d.version.slice(0, 7)) ? <span className="dpp-ver"> {d.version}</span> : null}</dd>
        <dt>By</dt><dd>{startedByWords(d)} · {new Date(d.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}{d.live_at && d.live_at - d.created_at >= 60_000 ? ` · live after ${ageShort(d.live_at - d.created_at)}` : ""}</dd>
        {origin ? <><dt>From</dt><dd data-deploy-origin>{origin}</dd></> : null}
        {changeGroups(d, names).map((g) => <DeployNames key={g.kind} g={g} />)}
        {d.note ? <><dt>Note</dt><dd>{d.note}</dd></> : null}
        {d.steps?.length ? <><dt>Steps</dt><dd><ol className="dpp-steps">{d.steps.map((s) => <li key={s.id} data-status={s.status}>{s.id}</li>)}</ol></dd></> : null}
        {!sessionsOf(d).length && d.commits ? <><dt>Sessions</dt><dd className="dpp-dim">{plural(d.commits, "commit")}, none from a session</dd></> : null}
      </dl>
      {d.url ? <a className="dpp-log" href={d.url} target="_blank" rel="noreferrer" data-deploy-log={d.short_id}>{logWord(d)}</a> : null}
      {d.short_id ? <ShareControl label="deploy" path={entityRoute("deploy", d.short_id)!} /> : null}
      <span className="dpp-age">{ago(now, d.created_at)}</span>
    </div>
  );
}

/** The names a push took off its target or put on it, the first few with the rest a press away. */
function DeployNames({ g }: { g: ChangeGroup }) {
  const [all, setAll] = useState(false);
  const { shown, more } = shownNames(g.names, all);
  return (
    <>
      <dt className="dpp-names-k" data-kind={g.kind}>{g.label}</dt>
      <dd>
        <ul className="dpp-names" data-deploy-names={g.kind}>{shown.map((x) => <li key={x}><code>{x}</code></li>)}</ul>
        {more ? <button type="button" className="dpp-names-more" onClick={() => setAll(true)} data-deploy-names-more={g.kind}>+{more} more</button> : null}
      </dd>
    </>
  );
}

/** The repository's production pause (DP17): who, when and why, the rollback that made it, what lifts it, and the
 *  migrations that rule a revert out. Lift for whoever may lift it. */
export function Paused({ p, canLift, now, onLift }: { p: DeployPauseView; canLift: boolean; now: number; onLift: () => void }) {
  const u = p.until;
  return (
    <section className="dpp-going" id="deploy-paused" data-kind="paused" data-deploy-paused={p.repository}>
      <Pause className="w-3.5 h-3.5" aria-hidden />
      <b>Paused</b>
      <span className="dpp-paused-by">{p.by}</span>
      <span className="dpp-age">{ago(now, p.at)}</span>
      {canLift ? <button type="button" className="dpp-back dpp-lift" onClick={onLift} data-deploy-lift={p.repository}>Lift</button> : null}
      <dl className="dpp-pause-facts">
        <dt>Why</dt><dd data-deploy-pause-reason>{p.reason}</dd>
        {p.rollback ? <><dt>Rollback</dt><dd><EntityIdPill shortId={p.rollback} compact /></dd></> : null}
        <dt>Lifts</dt>
        <dd data-deploy-pause-lifts>
          {u ? <>{u.task ? <EntityIdPill shortId={u.task} compact /> : <span className="dpp-dim">its task</span>} {u.kind === "revert" ? "revert" : "fix forward"} green on main</> : p.by}
        </dd>
        {u?.migrations.length ? (
          <>
            <dt>Migrations</dt>
            <dd className="dpp-pause-warn" role="alert" data-deploy-pause-migrations={u.migrations.length}>
              <b>No revert: fix forward</b>
              <ul>{u.migrations.map((m) => <li key={m}><code>{m}</code></li>)}</ul>
            </dd>
          </>
        ) : null}
      </dl>
    </section>
  );
}

/** A deploy's own state, for a link to that deploy; and how a deploy holds a linked change, before the deploy's name. */
const DEPLOY_WORD: Record<HoldWord, string> = { live: "live now", went_out: "went out", going: "going out", asked: "asked for", failed: "failed", cancelled: "cancelled", rolled_back: "rolled back", superseded: "never went out" };
const HOLD_WORD: Record<HoldWord, string> = { live: "live in", went_out: "went out in", going: "going out in", asked: "asked for in", failed: "failed in", cancelled: "cancelled in", rolled_back: "rolled back after", superseded: "never went out in" };
const SPOT_STATE: Record<Spot["kind"], string> = { deploy: "deployed", waiting: "waiting", run: "waiting", pr: "waiting", reading: "waiting", absent: "missing" };

/** The thing the link pointed at, and where it is on this target: the deploy that holds it, its place in what waits and
 *  what holds it there, where its run stands off main, or not here. Each reason opens what it names. */
export function FocusChip({ focus, repository, spot, onClear }: { focus: DeployFocus; repository: string; spot: Spot; onClear: () => void }) {
  return (
    <div className="dpp-focus" data-state={SPOT_STATE[spot.kind]} data-spot={spot.kind} data-deploy-focus={focusWord(focus)}>
      {/* The thing reads as its pill does anywhere: a session, task, PR, commit or deploy by its title; a branch by its name. */}
      <span className="dpp-focus-ref"><FocusRef focus={focus} repository={repository} /></span>
      <SpotWords spot={spot} own={focus.kind === "deploy"} />
      <button type="button" onClick={onClear} aria-label="Clear highlight" data-deploy-focus-clear><X className="w-3 h-3" aria-hidden /></button>
    </div>
  );
}

const toCard = (dp: string) => `#deploy-${dp}`;
/** The id of Next deploy's row that holds the linked change: the chip's place links there. */
const NEXT_FOCUS_ROW = "deploy-next-change";

function SpotWords({ spot: s, own }: { spot: Spot; own: boolean }) {
  switch (s.kind) {
    case "deploy": return own ? <span>{DEPLOY_WORD[s.word]}</span> : <span>{HOLD_WORD[s.word]} <a href={toCard(s.deploy)} data-spot-deploy={s.deploy}>{s.deploy}</a></span>;
    case "waiting": return (
      <span className="dpp-focus-where">
        <span>waiting</span>
        {s.place ? <a href={`#${NEXT_FOCUS_ROW}`} data-spot-place>{s.place} of {s.of}{s.since ? ` since ${s.since}` : ""}</a> : s.since && s.of != null ? <span>{plural(s.of, "commit")} since {s.since}</span> : s.since ? <span>since {s.since}</span> : null}
        {s.held ? <HeldBy held={s.held} /> : null}
      </span>
    );
    case "run": return (
      <span className="dpp-focus-where">
        <span>not on main</span>
        <a href={`#ship-${s.run._id}`} data-spot-run>{s.word}</a>
        {s.dropped ? <span>parked</span> : null}
      </span>
    );
    case "pr": return (
      <span className="dpp-focus-where">
        <span>not on main</span>
        <a href={`#pr-${s.pr.number}`} data-spot-pr>open, no Ship run · {s.word}</a>
      </span>
    );
    case "reading": return <span>looking…</span>;
    case "absent": return <span>not on this target</span>;
  }
}

/** What holds a waiting change, as a link to it: the failed try, the deploy ahead, main's CI, the press, the pause. */
function HeldBy({ held: h }: { held: Held }) {
  switch (h.kind) {
    case "paused": return <a href="#deploy-paused" data-spot-held="paused">production paused</a>;
    case "failed": return <a href={toCard(h.deploy)} data-spot-held="failed">{h.deploy} failed</a>;
    case "behind": return <a href={toCard(h.deploy)} data-spot-held="behind">after {h.deploy}</a>;
    case "open": return <a href={toCard(h.deploy)} data-spot-held="open">{h.deploy} {h.going ? "going out" : "asked for"}</a>;
    case "ci": {
      const word = h.ci === "failed" ? "main CI red" : "main CI running";
      return h.url ? <a href={h.url} target="_blank" rel="noreferrer" data-spot-held={`ci-${h.ci}`}>{word}</a> : <a href="#deploy-next" data-spot-held={`ci-${h.ci}`}>{word}</a>;
    }
    case "press": return <a href="#deploy-next" data-spot-held="press">waits on Deploy</a>;
    case "no_machine": return <a href="#deploy-next" data-spot-held="no_machine">no machine publishes it</a>;
  }
}

function FocusRef({ focus: f, repository }: { focus: DeployFocus; repository: string }) {
  switch (f.kind) {
    case "pr": return <EntityIdPill type="pr" id={`${repository}#${f.pr}`} label={focusWord(f)} certain wide />;
    case "sha": return <EntityIdPill type="commit" id={`${repository}@${f.sha}`} label={focusWord(f)} certain wide />;
    case "task": return <EntityIdPill type="task" id={f.id} wide />;
    case "session": return <EntityIdPill type="session" id={f.id} wide />;
    case "deploy": return <EntityIdPill type="deploy" id={f.id} wide />;
    case "branch": return <b>{f.name}</b>;
  }
}
