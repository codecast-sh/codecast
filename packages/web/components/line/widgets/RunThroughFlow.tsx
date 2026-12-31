"use client";
// Ship on a session (docs/architecture/flows.md FL4, FL6): the session's change
// on its way to live. Before a run, the panel offers the team's flows (the
// team's default first and picked), each drawn as its stages with who acts at
// each, and Ship asks this session to send its own change through the one
// picked: the session is the run's subject, so what a stage finds comes back
// to it. While a run is in flight, or once one has ended, the chip says where
// the change is and the panel shows that run, with the person's part in it.
import { createContext, useContext, useMemo, useState } from "react";
import { Rocket, X } from "lucide-react";
import { useWorkspaceFeature } from "../../../lib/teamFeatures";
import { useInboxStore } from "../../../store/inboxStore";
import { useSessionFlowRuns, useTeamDefaultFlowSlug } from "../../../hooks/useSyncWorkflows";
import { useRunFlow } from "../../../hooks/useFlowObject";
import { useSessionCheckoutPool } from "../../../hooks/useRepoFlows";
import { NoSteps } from "./NoSteps";
import { flowBaseName, previewsPersonal, shipPicks, type AppFlow } from "../../../lib/line/flowPool";
import { journeyOf, runIsLive, type Journey, type TargetState } from "../../../lib/ship/journey";
import { changeJourney, changePr, handedTo } from "../../../lib/ship/changePage";
import { landedSha as mergedSha } from "../../../lib/ship/runRecord";
import { usePullRequestMerge } from "../../../hooks/useSyncTimeline";
import { repoObjectId } from "../../../lib/entityLinks";
import { roundsOnOwnResults } from "../../../lib/ship/ownRound";
import { stagePathWords } from "@codecast/shared/contracts/flowStagePlan";
import { journeyWords } from "../../../lib/ship/journeyWords";
import { approvalOf, approvalWords, shipConfirms } from "../../../lib/ship/approval";
import { landedSha, reachShip, reachTargets } from "../../../lib/ship/sessionShip";
import { useDeployReachRead, type DeployReachRow } from "../../../hooks/useDeployReach";
import { shipLedgerFor } from "../../consequential/shipLedger";
import type { Press } from "../../../lib/line/flowMessages";
import { formatElapsed } from "../../../lib/taskLine";
import { editedSince, fixRounds } from "../../../lib/ship/newEdits";
import { SwitchReview } from "../../consequential/ConsequentialSwitch";
import { api } from "@codecast/convex/convex/_generated/api";
import { useStoredQuery } from "../../../hooks/useStoredQuery";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from "../../ui/sheet";
import { BELOW_SM } from "../../../hooks/useIsPhone";
import { useMediaQuery } from "../../../hooks/useMediaQuery";
import { JourneyView } from "../../ship/Journey";
import { HEADER_CHIP } from "../../../lib/headerChip";
import { useCoarseNow } from "../../../hooks/useCoarseNow";
import { useJourneyViewer } from "../../../hooks/useJourneyViewer";
import { useShipChoice } from "../../../hooks/useShipChoice";
import { useShipPress } from "../../../hooks/useShipPress";
import { usePress, useSettled, useShipAgain } from "../../../hooks/useShipAgain";
import { judgedFileWords } from "../../../lib/ship/judgedEdits";
import { ChangeReads } from "../../changes/ChangeReads";
import { SessionChanges } from "../../ship/SessionChanges";
import { ShipPanelSubject } from "../../ship/RunSubject";
import { useSessionChangeChip } from "../../../hooks/useSessionChangeChip";
import { ShipChangePick, ShipRefused } from "./ShipChange";
import "../../ship/ship.css";

/** A change as a press names it. */
type ShipsChange = { short_id: string; title?: string };

/** Shown only where the workspace has Flows on: off, the button is gone with the rest of the feature. */
export function RunThroughFlow(props: { conversationId: string; sessionTitle: string }) {
  return useWorkspaceFeature("line") ? <ShipButton {...props} /> : null;
}

/** The chip's words and tone for where the session's change is. The header has little room: a stop says only that it stopped. */
function chipOf(journey: Journey | null, reach: DeployReachRow | undefined, landed: boolean): { words: string; tone: string } {
  // A change on main with no deploy of its own to wait on reads where the deploy records put it, as its inbox card does.
  if (journey?.now.kind === "landed" && landed) return reach ? reachShip(reach) : { words: "Merged", tone: "ok" };
  const w = journeyWords(journey);
  return w.tone === "bad" ? { words: "Stopped", tone: "bad" } : w;
}

const openMessage = (conversationId: string, messageId: string) => useInboxStore.getState().requestNavigate(conversationId, { scrollToMessageId: messageId });

function ShipButton({ conversationId, sessionTitle }: { conversationId: string; sessionTitle: string }) {
  const [open, setOpen] = useState(false);
  const phone = useMediaQuery(BELOW_SM);
  // The flow and the change under review: held here, so the review outlives the popover that picked them.
  const [reviewing, setReviewing] = useState<{ flow: AppFlow; change: ShipsChange | null } | null>(null);
  // Picking a new flow after a run ended: the panel shows the picker instead of the last run.
  const [again, setAgain] = useState(false);
  const runs = useSessionFlowRuns(conversationId);
  const run = runs?.find(runIsLive) ?? runs?.[0] ?? null;
  const { flow: runFlow } = useRunFlow(run);
  // A change on main: the one the run left there, else, for a run that stopped short of merging, the one GitHub merged
  // its PR as (someone else merged it: changePage landedOutside). Where the deploy records put that change, on every
  // target it touches: its PR's reach when it went up as one, else its commit's; never the session's other commits.
  const pr = run ? changePr(run) : null;
  // Read only where it can change the reading: a stopped run, or a merge handed to its role, with nothing merged on record.
  const prMerge = usePullRequestMerge(run && (run.status === "failed" || handedTo(run) !== null) && !mergedSha(run) ? pr : null) ?? null;
  const merged = run ? mergedSha(run) ?? (prMerge?.merged ? prMerge.merge_sha : null) : null;
  // Landed and left for a deploy to take out (its flow has no Deploy station): the chip then reads the reach.
  const landed = run ? landedSha(run) : null;
  const { reach, ready: reachRead } = useDeployReachRead(merged ? (pr ? repoObjectId({ type: "pr", repository: pr.repository, number: pr.number }) : merged) : null);
  const targets = useMemo(() => reachTargets(reach), [reach]);
  const viewer = useJourneyViewer(run);
  const journey = useMemo(() => (run && runFlow ? changeJourney(runFlow, run, targets, viewer, { pr: prMerge, reading: !reachRead }) : null), [run, runFlow, targets, viewer, prMerge, reachRead]);
  const press = usePress(conversationId, run?.created_at ?? 0);
  const settled = useSettled(conversationId);
  const live = runIsLive(run);
  // A press the session answered and then settled without starting a run: it will not start one.
  const declined = !!press?.reply && settled && !live;
  const starting = !!press && !declined && !live;
  // The change's own word: this session's run's, or that of a change another session is shipping with its edits in it.
  const { chip: named, elsewhere } = useSessionChangeChip(conversationId, runs === undefined ? undefined : run, open);
  const chip = starting ? { words: "Starting", tone: "working" } : declined && !run ? { words: "Not run", tone: "idle" } : named ?? chipOf(journey, reach, !!landed);
  const { files, refusal, forget, press: ask } = useShipPress(conversationId, !!reviewing);
  const send = async (flow: AppFlow, change: ShipsChange | null) => {
    setReviewing(null);
    setAgain(false);
    // Refused, the panel comes back with the reason over the flows.
    if (!(await ask(flow, change?.short_id))) { setAgain(true); setOpen(true); }
  };
  // One click starts the run (pl-1075, shipConfirms): a card a run may ask later arrives as its own card.
  const ship = (flow: AppFlow, change: ShipsChange | null) => (shipConfirms(approvalOf(flow)) ? setReviewing({ flow, change }) : void send(flow, change));
  const showRun = !!run && !!runFlow && !again && !starting && !elsewhere;
  const notice = declined && press ? <PressNotice press={press} onRead={() => { setOpen(false); openMessage(conversationId, press.reply!.id); }} /> : null;
  const onOpenChange = (o: boolean) => { setOpen(o); if (!o) { setAgain(false); forget(); } };
  // The chip stays in the header at every width, with its words: a squeezed header first sheds the targets after "·",
  // then caps the rest, and only the narrowest header leaves the dot alone (ship.css). Ship is one press away.
  const [head, ...tail] = chip.words.split(" · ");
  const trigger = (
    <button type="button" className={`${HEADER_CHIP} shp-chip`} aria-label={chip.words} title={chip.words} data-tone={chip.tone} data-run-through data-ship-state={journey?.now.kind ?? "none"}>
      {chip.tone === "idle" ? <Rocket className="w-3 h-3" /> : <i className="shp-chip-dot" aria-hidden />}
      <span className="shp-chip-words">{head}{tail.length ? <span className="cq-sq3"> · {tail.join(" · ")}</span> : null}</span>
    </button>
  );
  const panel = showRun ? (
    <RunPanel conversationId={conversationId} run={run} flow={runFlow!} journey={journey!} targets={merged && pr ? targets : undefined} notice={notice} onAgain={() => setAgain(true)} />
  ) : starting && !again ? (
    <Starting press={press!} onOpen={() => { setOpen(false); openMessage(conversationId, press!.id); }} />
  ) : (
    // Mounted only while open: the pool's feed is read when someone looks, never by every header.
    <>{again ? null : notice}<ShipRefused refusal={refusal} className="shp-declined" /><PoolPicker conversationId={conversationId} session={sessionTitle} onRun={(flow, change) => { setOpen(false); ship(flow, change); }} lead={elsewhere ? <SessionChanges conversationId={conversationId} /> : null} others={!again && !elsewhere} /></>
  );
  return (
    <>
      {phone ? (
        // A phone opens it as a sheet from the bottom, the width of the screen.
        <Sheet open={open} onOpenChange={onOpenChange}>
          <SheetTrigger asChild>{trigger}</SheetTrigger>
          <SheetContent side="bottom" hideClose aria-describedby={undefined} className="p-0 border-sol-border bg-sol-bg shp-sheet" data-run-through-pool>
            <SheetTitle className="sr-only">Ship</SheetTitle>
            <InSheet.Provider value={true}>{panel}</InSheet.Provider>
          </SheetContent>
        </Sheet>
      ) : (
        <Popover open={open} onOpenChange={onOpenChange}>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
          <PopoverContent align="end" className="w-[600px] max-w-[calc(100vw-2rem)] max-h-[var(--radix-popover-content-available-height)] p-0 border-sol-border bg-sol-bg overflow-x-hidden overflow-y-auto outline-none" data-run-through-pool
            // Focus lands on the panel, not its first stage: a ring on a stage read as that stage being picked.
            onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement | null)?.focus({ preventScroll: true }); }} tabIndex={-1}>
            {panel}
          </PopoverContent>
        </Popover>
      )}
      {reviewing ? <SwitchReview ledger={shipLedgerFor(reviewing.flow, sessionTitle, 1, { approves: files?.map(judgedFileWords), change: reviewing.change })} onClose={() => setReviewing(null)} onConfirm={() => void send(reviewing.flow, reviewing.change)} /> : null}
    </>
  );
}

/** Whether the panel is in the phone's sheet, which has no corner close of its own: each panel's head carries one. */
const InSheet = createContext(false);
function SheetCloser() {
  return useContext(InSheet) ? (
    <SheetClose className="shp-close" aria-label="Close Ship"><X className="w-4 h-4" aria-hidden /></SheetClose>
  ) : null;
}

/** A press the session has not answered with a run yet: how long ago it went, and the message itself a press away. */
function Starting({ press, onOpen }: { press: Press; onOpen: () => void }) {
  const now = useCoarseNow(press.at > Date.now() - 60_000 ? 1000 : 15_000);
  return (
    <div className="shp" data-ship-starting>
      <header className="shp-head">
        <b>Starting</b>
        <span className="shp-sub">asked {formatElapsed(press.at, now)} ago · no run yet</span>
        <button type="button" className="shp-link" onClick={onOpen} data-ship-press-open>Open message</button>
        <SheetCloser />
      </header>
    </div>
  );
}

/** A press the session answered without starting a run: when, its answer, and the answer itself a press away. */
function PressNotice({ press, onRead }: { press: Press; onRead: () => void }) {
  const now = useCoarseNow(15_000);
  return (
    <section className="shp-declined" data-ship-declined>
      <header><b>Not run</b><span>Ship pressed {formatElapsed(press.at, now)} ago</span><button type="button" className="shp-link" onClick={onRead} data-ship-reply-open>Read reply</button></header>
      <blockquote>{press.reply!.text}</blockquote>
    </section>
  );
}

/** Where a run leaves its change on main: shipping again takes whatever the checkout holds now, not that change. */
const LANDED_NOW = new Set<Journey["now"]["kind"]>(["landed", "deploying", "live", "merged"]);

/** Whether the session edited a file after `since` outside the `except` windows (lib/ship/newEdits.ts). */
function useEditedSince(conversationId: string, since: number | null, except: ReadonlyArray<readonly [number, number]>): boolean {
  // The conversation's own list: it changes only when its messages do, never on another row's heartbeat.
  const msgs = useInboxStore((s) => (s.messages as Record<string, Array<{ timestamp: number; tool_calls?: Array<{ name?: string }> }>>)[conversationId]);
  return useMemo(() => !!since && !!msgs && editedSince(msgs, since, except), [msgs, since, except]);
}

/** The session's run: its journey, who acts now, and the person's controls on it. */
function RunPanel({ conversationId, run, flow, journey, targets, notice, onAgain }: { conversationId: string; run: any; flow: AppFlow; journey: Journey; targets?: TargetState[]; notice?: React.ReactNode; onAgain: () => void }) {
  const now = useCoarseNow(15_000);
  const live = runIsLive(run);
  const stop = journey.now.kind === "stopped" || journey.now.kind === "failed" ? journey.now : null;
  // A run that landed its change offers another only once the session has edited something the run did not take: since
  // it started, outside the session's own fix rounds, whose edits went out with it.
  const fixing = useMemo(() => fixRounds(flow, run), [flow, run]);
  const edited = useEditedSince(conversationId, live ? null : run.created_at ?? null, fixing);
  const spent = LANDED_NOW.has(journey.now.kind) && !edited;
  return (
    <div className="shp" data-ship-run={run._id}>
      <header className="shp-head">
        {run.change_short_id ? null : <b>{flow.label}</b>}
        <ShipPanelSubject run={run} />
        {run.change_short_id ? <span className="shp-flow-label">{flow.label}</span> : null}
        <SheetCloser />
      </header>
      {notice}
      <JourneyView journey={journey} run={run} now_ms={now} targets={targets}
        actions={live
          ? <button type="button" className="sj-btn" data-quiet onClick={() => void useInboxStore.getState().stopLineRun(run._id)} data-flow-stop={run._id}>Stop</button>
          // A stop's bar places Ship again itself; a finished run offers it plainly, a landed one only with new edits. A
          // deliberate stop's bar has none (a re-run stops the same way), so here, where the session ships from once it
          // has taken the step the stop names, it is offered plainly.
          : (stop && (stop.fix !== "run" || stop.landed || stop.mayHaveLanded)) || spent ? null : <button type="button" className="sj-btn" onClick={onAgain} data-ship-again>Ship again</button>}
        again={(primary) => <button type="button" className="sj-btn" data-primary={primary ? "" : undefined} data-quiet={primary ? undefined : ""} onClick={onAgain} data-ship-again>Ship again</button>} />
      <SessionChanges conversationId={conversationId} except={run.change_short_id ? [run.change_short_id] : undefined} />
    </div>
  );
}

/** Ship again from a run's card in the thread: the same flow, one click as a first Ship is. `change`: the one it is for, by `chg-N`; without it the session's own, picked where there are several. */
export function ShipAgainButton({ flow, conversationId, sessionTitle, primary, change = null, className = "sj-btn" }: { flow: AppFlow; conversationId: string; sessionTitle: string; primary: boolean; change?: string | null; /** The host's own button face, in place of the card's. */ className?: string }) {
  const [reviewing, setReviewing] = useState(false);
  // One press in flight at a time; the confirm's judged files are what the press approves (hooks/useShipAgain).
  const choice = useShipChoice(conversationId, !change);
  const ships: ShipsChange | null = change ? { short_id: change } : choice.change;
  const { sent, send, files, refusal } = useShipAgain(flow, conversationId, reviewing, ships?.short_id ?? null);
  return (
    <>
      <button type="button" className={className} data-primary={primary ? "" : undefined} data-quiet={primary ? undefined : ""} data-ship-again disabled={sent} aria-busy={sent || undefined}
        onClick={() => { if (sent) return; if (shipConfirms(approvalOf(flow)) || choice.waits) setReviewing(true); else send(); }}>{sent ? "Starting…" : "Ship again"}</button>
      <ChangeReads ids={choice.reads} />
      <ShipRefused refusal={refusal} />
      {reviewing ? (
        <SwitchReview ledger={shipLedgerFor(flow, sessionTitle, 1, { approves: files?.map(judgedFileWords), change: ships, waits: choice.waits })} onClose={() => setReviewing(false)} onConfirm={() => { setReviewing(false); send(); }}>
          <ShipChangePick choice={choice} />
        </SwitchReview>
      ) : null}
    </>
  );
}

/** Whether a flow asks the person before the change lands, as a chip. */
function Asks({ flow }: { flow: AppFlow }) {
  const approval = approvalOf(flow);
  return <span className="shp-asks" data-asks={approval.kind === "never" ? undefined : approval.kind}>{approvalWords(approval)}</span>;
}

/** `lead`: what goes before the flows, a change already on its way. `others`: the session's changes go under them. */
function PoolPicker({ conversationId, session, onRun, lead = null, others }: { conversationId: string; session: string; onRun: (flow: AppFlow, change: ShipsChange | null) => void; lead?: React.ReactNode; others: boolean }) {
  const choice = useShipChoice(conversationId, true);
  const run = (f: AppFlow) => { if (!choice.waits) onRun(f, choice.change); };
  const named = useMemo(() => (choice.options.length > 1 ? choice.options.map((c) => c.short_id) : undefined), [choice.options]);
  const under = others ? <SessionChanges conversationId={conversationId} except={named} /> : null;
  // The pool `cast flow run` reads where the session runs: its checkout's own flows first, in the session's workspace.
  const { pool: checkoutPool, workspace, repository } = useSessionCheckoutPool(conversationId);
  const teamSlug = useTeamDefaultFlowSlug(workspace ? (workspace.startsWith("team:") ? workspace.slice(5) : null) : undefined);
  // A session no team shares ships through the personal Ship, as `cast flow run change` does in its directory.
  // Whether a team of the person's knows the repository: then `cast flow run change` runs the team's flow, and so does
  // the preview, also while the answer loads or if it fails.
  const known = useStoredQuery(api.workflows.repositoryKnownToTeams, repository && workspace?.startsWith("user:") ? { repository } : "skip").data;
  const personal = previewsPersonal(workspace, repository, known);
  const { pool, fallback } = useMemo(() => shipPicks(checkoutPool, repository, teamSlug, personal), [checkoutPool, repository, teamSlug, personal]);
  const [picked, setPicked] = useState<string | null>(null);
  const flow = pool.find((f) => f.slug === picked) ?? fallback ?? pool[0];
  const journey = useMemo(() => (flow ? journeyOf(flow, null) : null), [flow]);
  if (!flow || !journey) return <>{lead}{under}</>;
  const subject = choice.change ? `${choice.change.short_id} ${choice.change.title}` : session;
  return (
    <>
    <div className="shp" data-ship-picker={choice.change?.short_id ?? ""}>
      <ChangeReads ids={choice.reads} />
      <header className="shp-head"><b>Ship</b><span className="shp-session" title={subject}>{subject}</span><SheetCloser /></header>
      {lead}
      <ShipChangePick choice={choice} />
      {pool.length > 1 ? (
        // A native radio group: one tab stop, arrow keys move the pick, Enter ships the picked flow.
        <div className="shp-flows" role="radiogroup" aria-label="Flows">
          {pool.map((f) => (
            <label key={f.slug} className="shp-flow" onDoubleClick={() => run(f)} data-run-through-flow={f.slug}>
              <input type="radio" className="shp-radio" name={`ship-flow-${conversationId}`} value={f.slug} checked={f.slug === flow.slug}
                onChange={() => setPicked(f.slug)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); run(f); } }} />
              <b>{f.label}{f === fallback ? <span className="shp-default" data-run-through-default=""><span className="sr-only"> </span>Default</span> : f.base ? <span className="shp-base">on {flowBaseName(f)}</span> : null}</b>
              <span className="shp-path">{stagePathWords(f, { personal: roundsOnOwnResults(f) })}</span>
              <Asks flow={f} />
            </label>
          ))}
        </div>
      ) : null}
      <div className="shp-preview" data-flow={flow.slug}>
        {flow.nodes.length ? <JourneyView journey={journey} now_ms={0} /> : <NoSteps />}
      </div>
      <footer className="shp-foot">
        {/* A lone flow has no list row, so its name and whether it asks the person sit here. */}
        <span className="shp-flowname">{pool.length > 1 ? null : <>{flow.label}{flow === fallback ? <span className="shp-default">Default</span> : null}<Asks flow={flow} /></>}</span>
        <button type="button" className="sj-btn" data-primary disabled={!!choice.waits} aria-busy={choice.waits === "reading" || undefined} title={choice.waits === "pick" ? "Pick a change" : undefined} onClick={() => run(flow)} aria-label={pool.length > 1 ? (flow.label === "Ship" ? "Ship this change" : `Ship through ${flow.label}`) : undefined} data-run-through-go={flow.slug}>Ship</button>
      </footer>
    </div>
    {under}
    </>
  );
}
