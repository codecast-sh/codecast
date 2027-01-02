"use client";
import { DecisionHtmlLayout, DecisionHtmlAnswers } from "./DecisionHtml";

import { gateDoc } from "@codecast/shared/contracts/changeCard";
import { type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, MessagesSquare } from "lucide-react";
import { useInboxStore, type SessionDecisionItem, type DecisionDetailItem } from "../../store/inboxStore";
import { useSyncTaskEvidence, useTaskEvidenceByShortId } from "../../hooks/useSyncTaskEvidence";
import { useJumpToDecisionAsk } from "../../hooks/useJumpToDecisionAsk";
import { DoubtChip } from "../line/DoubtChip";
import { formatTimeAgo } from "../../lib/messageNavigator";
import { AppLoader } from "../AppLoader";
import { DecisionAnswerControls } from "./DecisionAnswerControls";
import { SnoozeDecision } from "./SnoozeDecision";
import { canSnoozeDecision } from "../../lib/decisionQueue";
import { RunFallbackLine } from "./RunFallbackLine";
import { DecisionOptionList, RecommendedMark } from "./DecisionOptionList";
import { DecisionDiscussion } from "./DecisionDiscussion";
import { DecisionBody, DecisionFacts, DecisionLadder, DecisionReport, LeadRecommendation } from "./DecisionSections";
import { DeployedIn } from "../line/widgets/DeployedIn";
import { DecisionSource } from "./DecisionSource";
import "../line/workspace/workspace.css";
import { OptionPages } from "./OptionPages";
import { DesignHead } from "./DesignStage";
import { isDesignCard } from "@codecast/shared/contracts/designCard";
import { decisionWords } from "@codecast/shared/contracts/changeCard";
import { CardUntil } from "./CardUntil";
import { DecisionPager } from "./DecisionPager";
import { useDecisionStep, type DecisionStep } from "../../hooks/useDecisionStep";
import { useAddressedDecisionView } from "../../hooks/useDecisionView";
import { withView } from "../../lib/decisions/decisionRows";
import { useDecisionQueue } from "../../hooks/useDecisionQueue";
import { nextOpenInSet } from "../../lib/decisions/decisionSet";
import { useDecisionSet } from "../../hooks/useDecisionSet";
import { useT } from "../../hooks/useI18n";
import { HandoffNote } from "./DecisionParties";
import { ChangeCardHeadline, ChangeCardVerdictBar, ChangeCardView } from "./ChangeCardView";
import { KEYS_ONLY, TOUCH_HEIGHT } from "../../lib/narrowTouch";
import { PriorityCardDecision } from "./PriorityCardDecision";
import { ShareControl } from "../ShareControl";
import { decisionWaitLabel, ladderRecommenders, waitsOnViewer } from "../../lib/decisionLinks";
import { DecisionAnswerPanel, DecisionAnswerRecord, restatesCard, useDecisionAnswering, useDecisionPage } from "./DecisionAnswering";
import "./decisions.css";
import { Button } from "../ui/button";
import { KeyCap } from "../KeyCap";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useTabActive } from "../../hooks/usePagePresence";
import { hasOpenModal } from "../../shortcuts";
import { keyBelongsElsewhere } from "../../shortcuts/keyOwnership";

// The decision document page (docs/architecture/decisions-as-documents.md
// D4). Reads the store: the live row from sessionDecisions (optimistic
// answers land there first) and the page context from decisionDetails, which
// useSyncDecisionDetail feeds from getWithDoc. The answer footer is the same
// store action the compact card and the transcript card use.
/** `nav` replaces the page's own way back and next step, for a host that walks decisions itself (the stepper). */
export function DecisionDocument({ id, pager = true, nav }: { id: string; pager?: boolean; nav?: ReactNode }) {
  const page = useDecisionPage(id);
  if (page.gone) return <MissingDecision id={id} pager={pager} />;
  if (!page.detail || !page.decision) {
    if (page.missing && page.ready) return <MissingDecision id={id} pager={pager} />;
    return <AppLoader />;
  }
  return <DocumentBody decision={page.decision} detail={page.detail} answerable={page.answerable} pager={pager} nav={nav} />;
}

/** A set's unreadable member keeps the way through the set: its pager holds the only list and Share a narrow window has. */
function MissingDecision({ id, pager }: { id: string; pager: boolean }) {
  const step = useDecisionStep([id]);
  return (
    <div className="flex flex-col items-center justify-center h-full gap-3 text-center px-6">
      <div className="text-lg text-sol-text">This decision does not exist, or it is not yours to read.</div>
      {pager && step?.scope.kind === "set" && <DecisionPager step={step} activeId={id} />}
      <Link href="/decisions" className="text-sm text-sol-text-dim hover:text-sol-text">Back to the queue</Link>
    </div>
  );
}

function DocumentBody({ decision, detail, answerable, pager, nav }: { decision: SessionDecisionItem; detail: DecisionDetailItem; answerable: boolean; pager: boolean; nav?: ReactNode }) {
  const a = useDecisionAnswering(decision, detail, answerable);
  const meId = useInboxStore((st) => st.currentUser?._id as string | undefined);
  const { now, pending, rec, answerInOptions, verdictBar, chosen, onAnswer, onDismiss, heldNote, outcome, closed, doubt } = a;
  // A priorities pass's proposal is drawn as its own card: headline, changes,
  // answers and record. Its Accept none settles as a dismissal, which the card
  // itself records, so no closed banner says it again.
  const priorityCard = decision.priority_card;
  // Snooze sits with Pass to and Dismiss under the answers; a page with no such row (a priority card, a form) keeps it in the header.
  const snooze = canSnoozeDecision(decision, meId) ? <SnoozeDecision decision={decision} keys={!priorityCard} /> : null;
  const snoozeBelow = !!snooze && !priorityCard && answerInOptions;
  const banner = priorityCard && decision.status === "dismissed" ? null : a.banner;
  // An answer nobody can change any more reads as a record, not as rows: the
  // options collapse into one outcome line where they were, so nothing on the
  // page looks like it could still be pressed (ct-112032).
  const settled = decision.status === "answered" && !a.changeable && !decision.card && !priorityCard;
  // A card's cause task may carry the author's change guide; its evidence row holds it.
  useSyncTaskEvidence(a.cardTask);
  const guide = useTaskEvidenceByShortId(a.cardTask)?.change_guide ?? null;

  // Once answered, "Open the session" selects the session that asked, at its ask.
  const jumpToAsk = useJumpToDecisionAsk(decision.conversation_id, decision._id, decision.question);
  // Read before the answer, so the slot this decision held is known once it leaves the list.
  const step = useDecisionStep([decision.short_id, decision._id]);
  const listView = useAddressedDecisionView();

  // Who asked, who may answer, who holds it. A change card leads with the
  // change and its proof, so for one these facts follow the card.
  const meta = <DecisionFacts decision={decision} detail={detail} ladder={detail.ladder.length ? <DecisionLadder decision={decision} detail={detail} now={now} /> : undefined} />;

  // A card's attached doc that only restates the card ("What is wrong: ...")
  // is said once, by the card.
  const restated = !!decision.card && restatesCard(gateDoc(detail.doc?.content ?? ""), decision.card);
  // A report carries the words beside it (DecisionReport).
  const hasWords = !!(gateDoc(detail.doc?.content ?? "") || decision.context_md) && (!!decision.card || !decision.report_slug);
  // A design card (contracts/designCard) leads with its pictures and their answers; who asked and the rest follow them.
  const design = !decision.card && !priorityCard && isDesignCard(decision);
  const body = hasWords && !restated && !design ? <DecisionBody decision={decision} detail={detail} report={false} /> : null;

  const answers = <DecisionAnswerControls decision={decision} onAnswer={onAnswer} onDismiss={pending ? onDismiss : undefined} keys recommendation={rec} snooze={snoozeBelow ? snooze : undefined} />;

  return (
    <DecisionHtmlLayout>
    <div className={`h-full overflow-y-auto decision-doc${pager ? " decision-doc-nav" : ""}`} data-main-scroll>
      {/* One measure for every decision: a change card stacks its proof over its examples, so it needs no wider page. */}
      {/* A priority card sets its changes beside where your words went, so it takes a wider page. */}
      <div className={`${priorityCard ? "max-w-6xl" : design ? "max-w-[69rem]" : "max-w-4xl"} mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-16`}>
        {nav ?? (pager && (
          <nav className="decision-nav flex items-center gap-3" data-decision-nav>
            <Link href={withView("/decisions", listView)} className={`inline-flex items-center gap-1 text-meta text-sol-text-dim hover:text-sol-text transition-colors no-underline${priorityCard ? ` ${TOUCH_HEIGHT}` : ""}`} data-decision-nav-all>
              <ArrowLeft className="w-3 h-3" /> All decisions
            </Link>
            {/* A priority card's page is built for the phone too: 44px controls there, no key caps. */}
            {step && <span className="ml-auto"><DecisionPager step={step} activeId={decision.short_id ?? decision._id} touch={!!priorityCard} /></span>}
          </nav>
        ))}

        {/* ── Header ── */}
        <header className="mt-4">
          {banner && <div className="decision-status-banner mb-3" role="status" data-decision-banner={decision.status}>{banner}</div>}
          {design && (
            <section className="mb-6" data-decision-design>
              <DesignHead words={decision.report_slug ? null : decisionWords(decision.context_md, detail.doc?.content)} options={decision.options}>
                <h1 className="decision-question text-sol-text" data-long={decision.question.length > 140 ? "" : undefined}>{decision.question}</h1>
              </DesignHead>
              {answerInOptions ? <>{heldNote && <div className="mt-3">{heldNote}</div>}{answers}</> : <OptionPages decision={decision} chosen={chosen} />}
              {settled && <div className="mt-4" data-decision-outcome><DecisionAnswerRecord decision={decision} a={a} /></div>}
              <RunFallbackLine run={pending ? decision.run : undefined} className="mt-3" />
            </section>
          )}
          <div className="flex items-center gap-2 flex-wrap text-meta text-sol-text-dim">
            {/* The wait leads, as its consequence for the reader; a settled
                card says its verdict once, as the card's last line with who
                and when, so the header keeps only the age. */}
            {/* A settled priority card says its own answer ("Accepted none"), so the header names no status word. */}
            {!outcome && (!banner || (pending && decision.unpassed)) && !(priorityCard && !pending) && (
              // Words in the wait's tone, not a box: the headline under it is the thing to read.
              <span className={pending && waitsOnViewer(decision, meId) ? (decision.blocking ? "text-sol-yellow" : "text-sol-blue") : "text-sol-text-dim"}>
                {decisionWaitLabel(decision, meId)}
              </span>
            )}
            <span>{!outcome && (!banner || (pending && decision.unpassed)) && !(priorityCard && !pending) && "· "}asked {formatTimeAgo(decision.created_at, now)}</span>
            {snooze && !snoozeBelow && <><span>·</span>{snooze}</>}
            {decision.resolved_at && !outcome && !banner && !settled && <span>· resolved {formatTimeAgo(decision.resolved_at, now)}</span>}
            {/* A line card answered Ship: the deploy that put its fix live (deploys.md). */}
            {decision.workflow_run_id && decision.status === "answered" && <DeployedIn taskId={decision.task_id} />}
            {/* The id is for citing, so it trails the line. */}
            <span className="font-mono opacity-70">{decision.short_id ?? "decision"}</span>
            {/* A priority card is its person's alone (isPriorityCard): nobody else can open it, so it has nothing to share. */}
            {!priorityCard && <ShareControl label="decision" path={`/decisions/${decision.short_id ?? decision._id}`} publicShare={{ kind: "decision", id: decision._id, token: (decision as any).share_token }} className="ml-auto" />}
          </div>
          {/* A change card leads with what changed, and its cause and goal under
              it, so the first line says what and the second says why. */}
          {decision.card ? <ChangeCardHeadline card={decision.card} question={decision.question} questionFirst className="mt-3" /> : priorityCard ? null : design ? meta : (
            <>
              <h1 className="mt-3 decision-question text-sol-text" data-long={decision.question.length > 140 ? "" : undefined}>{decision.question}</h1>
              {meta}
            </>
          )}
          <CardUntil decision={decision} className="mt-3" />
          <HandoffNote decision={decision} className="mt-3" />
        </header>

        {/* What set this going, in its author's words, every hop from there to this card, and which step of its flow it is (DecisionSource). A priority card is its person's own pass: it has no chain. */}
        {!priorityCard && <DecisionSource decision={decision} className="mt-5" />}

        {/* What the question is about, straight under the question. */}
        {!decision.card && !priorityCard && body && <section className="mt-6">{body}</section>}

        <DecisionReport decision={decision} detail={detail} className="mt-6" />

        {/* The card asks, answers and records in one place: no option list or answer footer beside it. */}
        {priorityCard && <section className="mt-5" data-decision-priority-card><PriorityCardDecision decision={decision} card={priorityCard} onAnswer={onAnswer} /></section>}

        {/* ── Talking to the session that owns the decision (ct-74449) is a
            primary answer, so its box is always open, under the question and
            above the evidence, with what was said so far. A priority card is
            its person's alone and is acted on only through the card. ── */}
        {!priorityCard && (
          <section className="mt-5" id="discuss" data-decision-discuss-section>
            <DecisionDiscussion decisionId={decision._id} />
          </section>
        )}


        {/* A change card's lead verdict reads before its proof. A plain
            decision reads question, context, then the lead's call beside
            the options it picks between. */}
        {decision.card && <LeadRecommendation decision={decision} detail={detail} />}

        {/* The doubt the record raised about the cause, where a reviewer cannot miss it. */}
        {doubt && <DoubtChip doubt={doubt} className="mt-3" />}

        {/* Sticky, so it is a sibling of the page's sections, not inside the header. */}
        {verdictBar && decision.card && heldNote && <div className="mt-4">{heldNote}</div>}
        {verdictBar && decision.card && (
          <ChangeCardVerdictBar card={decision.card}>
            <DecisionAnswerControls decision={decision} onAnswer={onAnswer} onDismiss={pending ? onDismiss : undefined} keys recommendation={rec} record={outcome?.pill} snooze={snoozeBelow ? snooze : undefined} />
          </ChangeCardVerdictBar>
        )}

        {/* ── The change card (LE11), drawn natively; its page stays on the task ── */}
        {/* The agent's own context reads right under the card, before the facts. */}
        {decision.card && (
          <section className="mt-6">
            <ChangeCardView card={decision.card} density="full" change={false} recommend={!verdictBar} outcome={closed ? undefined : outcome?.line} summarized={verdictBar} guide={guide} />
            {body && <div className="mt-6">{body}</div>}
            {meta}
          </section>
        )}

        {!decision.card && !priorityCard && <LeadRecommendation decision={decision} detail={detail} className="mt-8" />}


        {/* ── Options ── */}
        {/* A settled decision's options collapse into its outcome line. */}
        {settled && !design && <section className="mt-8" data-decision-outcome>
          <h2 className="decision-kicker mb-2">The answer</h2>
          <DecisionAnswerRecord decision={decision} a={a} />
        </section>}
        {!settled && !design && !verdictBar && !outcome && !priorityCard && <DecisionHtmlAnswers><section className="mt-8">
          <h2 className="decision-kicker">{!pending && a.changeable ? "Change your answer" : decision.card ? "Your call" : "Options"}{decision.kind && decision.kind !== "single" ? ` · ${decision.kind === "multi" ? "pick several" : decision.kind === "rank" ? "rank them" : "a form"}` : ""}</h2>
          {/* Option pages (L6) compare side by side above the list; a card's
              number answers on a single kind, where one option is the answer. */}
          <div className="mt-3 empty:hidden">
            <OptionPages
              decision={decision}
              answerable={pending && answerable && (decision.kind ?? "single") === "single"}
              onAnswer={(index) => onAnswer({ index })}
              chosen={chosen}
            />
          </div>
          {/* While the reader may answer, the option rows ARE the answer
              surface (the same controls the queue card uses), so the page
              never lists the options once to read and again to click. A
              form's options are context for its fields, which sit in the
              footer; a settled or held decision reads its rows plainly. */}
          <div className="mt-3">
            {answerInOptions ? (
              <>
                {heldNote}
                {answers}
              </>
            ) : (
              <DecisionOptionList
                options={decision.options}
                tone={(i) => (chosen.has(i) ? "picked" : "plain")}
                leading={(i) => chosen.has(i) ? (
                  <span className="w-6 h-6 rounded-full border border-sol-green text-sol-green flex items-center justify-center"><Check className="w-3.5 h-3.5" /></span>
                ) : undefined}
                tags={(i) => (
                  <>
                    {rec === i && <RecommendedMark count={ladderRecommenders(decision).get(i)} />}
                    {decision.default_option === i && !decision.blocking && <span className="text-meta px-1.5 py-0.5 rounded border border-sol-border text-sol-text-dim">the agent's default</span>}
                  </>
                )}
              />
            )}
          </div>
          {decision.kind === "form" && decision.form && (
            <div className="mt-3 text-[12px] text-sol-text-dim">
              Fields: {decision.form.fields.map((f) => `${f.label} (${f.type})`).join(", ")}
            </div>
          )}
          <RunFallbackLine run={pending ? decision.run : undefined} className="mt-3" />
        </section></DecisionHtmlAnswers>}

        {/* ── Answer ── */}
        {/* What follows a settled answer (reopen, a grant offer); the answer itself is said above. */}
        {(!settled || a.canReopen || !!detail.grant_offer) && a.answerSection && !priorityCard && <section className="mt-8 decision-footer rounded-xl border border-sol-border/70 bg-sol-card/50 p-4 sm:p-5">
          <DecisionAnswerPanel decision={decision} detail={detail} answerable={answerable} a={a} recorded={settled} />
        </section>}

        {/* Settled: where to go from here, the thread that asked or the next decision waiting. */}
        {!pending && !nav && <DecisionNext decision={decision} step={step} openSession={priorityCard ? undefined : jumpToAsk} />}
      </div>
    </div>
    </DecisionHtmlLayout>
  );
}

const NO_SET: readonly string[] = [];

function DecisionNext({ decision, step, openSession }: { decision: Pick<SessionDecisionItem, "_id" | "short_id">; step: DecisionStep | null; openSession?: () => Promise<boolean> }) {
  // Only something still waiting on the viewer, as the sidebar counts it (a
  // decision, or a session parked on a terminal question or permission prompt,
  // `s:<conversation>` as useDecisionStep refs it): the list's next when it
  // waits (working down a list keeps its order), else the first in the queue.
  // The list's order can hold settled rows; those stay for the ‹ › pager.
  // A set stays inside itself: its next is its own next open decision,
  // whoever that waits on. A decision opened alone offers no next.
  const queue = useDecisionQueue();
  const t = useT();
  const waiting = queue.filter((q) => q.decisionId !== decision._id);
  const listNext = step?.pos.next?.toLowerCase();
  const refs = (q: (typeof waiting)[number]) => q.decisionId ? [q.shortId, q.decisionId] : [`s:${q.conversationId}`];
  const queued = (listNext && waiting.find((q) => refs(q).some((r) => r?.toLowerCase() === listNext))) || waiting[0];
  const set = step?.scope.kind === "set" ? step.scope.set : null;
  const members = useDecisionSet(set ?? NO_SET);
  const setNext = set ? nextOpenInSet(set, [decision.short_id, decision._id], (r) => members.get(r) === "open" || members.get(r) === "loading") : null;
  const next = !step ? null : set ? setNext : queued ? refs(queued)[0] ?? queued.decisionId ?? null : null;
  const active = useTabActive();
  useWatchEffect(() => {
    if (!active || !next || !step) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "n" && e.key !== "N") || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented || hasOpenModal() || keyBelongsElsewhere(e.target)) return;
      e.preventDefault();
      step.go(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, next, step]);
  if (!step && !openSession) return null;
  return (
    // Pinned to the bottom of the page's scroll, so the next step shows where the answer was given.
    <div className="decision-next-bar mt-4 flex items-center gap-2.5 flex-wrap" data-decision-next>
      {openSession && <Button type="button" variant="outline" size="sm" onClick={() => void openSession()} data-decision-next-session>
        <MessagesSquare />Open the session
      </Button>}
      {step && <Button type="button" variant="blue" size="sm" className="ml-auto" disabled={!next} onClick={() => step.go(next)} data-decision-next-decision>
        {next ? <>Next decision<span className={KEYS_ONLY}><KeyCap size="xs">N</KeyCap></span><ArrowRight /></> : set ? t("All answered") : "No decisions waiting"}
      </Button>}
    </div>
  );
}
