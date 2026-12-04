"use client";

import { gateDoc } from "@codecast/shared/contracts/changeCard";
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, MessageSquare, MessagesSquare } from "lucide-react";
import { railRowPlacement, useInboxStore, type SessionDecisionItem, type DecisionDetailItem } from "../../store/inboxStore";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { sessionStatusOf, SESSION_STATUS, type SessionStatus } from "../../lib/sessionStatus";
import { sessionCardTitle } from "../../lib/sessionCard";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { useSyncTaskEvidence, useTaskEvidenceByShortId } from "../../hooks/useSyncTaskEvidence";
import { useDecisionThread } from "../../hooks/useDecisionThread";
import { useJumpToDecisionAsk } from "../../hooks/useJumpToDecisionAsk";
import { DoubtChip } from "../line/DoubtChip";
import { formatTimeAgo } from "../../lib/messageNavigator";
import { AppLoader } from "../AppLoader";
import { DecisionAnswerControls } from "./DecisionAnswerControls";
import { RunFallbackLine } from "./RunFallbackLine";
import { DecisionOptionList, RecommendedMark } from "./DecisionOptionList";
import { DecisionDiscussion } from "./DecisionDiscussion";
import { DecisionBody, DecisionFacts, DecisionLadder, DecisionReport, LeadRecommendation } from "./DecisionSections";
import { FlowContext } from "../FlowContext";
import { DeployedIn } from "../line/widgets/DeployedIn";
import { OriginTrail } from "../line/widgets/OriginTrail";
import "../line/workspace/workspace.css";
import { OptionPages } from "./OptionPages";
import { DecisionPager } from "./DecisionPager";
import { useDecisionStep, type DecisionStep } from "../../hooks/useDecisionStep";
import { useDecisionQueue } from "../../hooks/useDecisionQueue";
import { HandoffNote } from "./DecisionParties";
import { ChangeCardHeadline, ChangeCardVerdictBar, ChangeCardView } from "./ChangeCardView";
import { TOUCH_HEIGHT } from "../../lib/narrowTouch";
import { PriorityCardDecision } from "./PriorityCardDecision";
import { ShareControl } from "../ShareControl";
import { decisionWaitLabel, ladderRecommenders, waitsOnViewer } from "../../lib/decisionLinks";
import { DecisionAnswerPanel, restatesCard, useDecisionAnswering, useDecisionPage } from "./DecisionAnswering";
import "./decisions.css";
import { Button } from "../ui/button";

// The decision document page (docs/architecture/decisions-as-documents.md
// D4). Reads the store: the live row from sessionDecisions (optimistic
// answers land there first) and the page context from decisionDetails, which
// useSyncDecisionDetail feeds from getWithDoc. The answer footer is the same
// store action the compact card and the transcript card use.
/** `nav` replaces the page's own way back and next step, for a host that walks decisions itself (the stepper). */
export function DecisionDocument({ id, pager = true, nav }: { id: string; pager?: boolean; nav?: ReactNode }) {
  const page = useDecisionPage(id);
  if (!page.detail || !page.decision) {
    if (page.missing && page.ready) return <Empty text="This decision does not exist, or it is not yours to read." />;
    return <AppLoader />;
  }
  return <DocumentBody decision={page.decision} detail={page.detail} answerable={page.answerable} pager={pager} nav={nav} />;
}

function Empty({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center justify-center h-full gap-3 text-center px-6">
      <div className="text-lg text-sol-text">{text}</div>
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
  const banner = priorityCard && decision.status === "dismissed" ? null : a.banner;
  // A card's cause task may carry the author's change guide; its evidence row holds it.
  useSyncTaskEvidence(a.cardTask);
  const guide = useTaskEvidenceByShortId(a.cardTask)?.change_guide ?? null;
  const discussion = useDecisionThread(decision._id);
  const [discussOpen, setDiscussOpen] = useState(false);

  // The thread that asked opens from its own button ("Talk to the session"),
  // the page's lead action: the session is selected in the inbox at once.
  const jumpToAsk = useJumpToDecisionAsk(decision.conversation_id, decision._id, decision.question);
  // Read before the answer, so the slot this decision held is known once it leaves the list.
  const step = useDecisionStep([decision.short_id, decision._id]);

  // Who asked, who may answer, who holds it. A change card leads with the
  // change and its proof, so for one these facts follow the card.
  const meta = <DecisionFacts decision={decision} detail={detail} ladder={detail.ladder.length ? <DecisionLadder decision={decision} detail={detail} now={now} /> : undefined} />;

  // A card's attached doc that only restates the card ("What is wrong: ...")
  // is said once, by the card.
  const restated = !!decision.card && restatesCard(gateDoc(detail.doc?.content ?? ""), decision.card);
  // The report is drawn on its own, under the team's comments, so the words
  // that frame the question stay with it and the comments sit near the top.
  const hasWords = !!(gateDoc(detail.doc?.content ?? "") || decision.context_md);
  const body = hasWords && !restated ? <DecisionBody decision={decision} detail={detail} report={false} /> : null;

  return (
    <div className={`h-full overflow-y-auto decision-doc${pager ? " decision-doc-nav" : ""}`} data-main-scroll>
      {/* One measure for every decision: a change card stacks its proof over its examples, so it needs no wider page. */}
      {/* A priority card sets its changes beside where your words went, so it takes a wider page. */}
      <div className={`${priorityCard ? "max-w-6xl" : "max-w-4xl"} mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-16`}>
        {nav ?? (pager && (
          <nav className="decision-nav flex items-center gap-3" data-decision-nav>
            <Link href="/decisions" className={`inline-flex items-center gap-1 text-meta text-sol-text-dim hover:text-sol-text transition-colors no-underline${priorityCard ? ` ${TOUCH_HEIGHT}` : ""}`} data-decision-nav-all>
              <ArrowLeft className="w-3 h-3" /> All decisions
            </Link>
            {/* A priority card's page is built for the phone too: 44px controls there, no key caps. */}
            <span className="ml-auto"><DecisionPager step={step} touch={!!priorityCard} /></span>
          </nav>
        ))}

        {/* ── Header ── */}
        <header className="mt-4">
          {banner && <div className="decision-status-banner mb-3" role="status" data-decision-banner={decision.status}>{banner}</div>}
          <div className="flex items-center gap-2 flex-wrap text-meta text-sol-text-dim">
            {/* The wait leads, as its consequence for the reader; a settled
                card says its verdict once, as the card's last line with who
                and when, so the header keeps only the age. */}
            {/* A settled priority card says its own answer ("Accepted none"), so the header names no status word. */}
            {!outcome && !banner && !(priorityCard && !pending) && (
              // Words in the wait's tone, not a box: the headline under it is the thing to read.
              <span className={pending && waitsOnViewer(decision, meId) ? (decision.blocking ? "text-sol-yellow" : "text-sol-blue") : "text-sol-text-dim"}>
                {decisionWaitLabel(decision, meId)}
              </span>
            )}
            <span>{!outcome && !banner && !(priorityCard && !pending) && "· "}asked {formatTimeAgo(decision.created_at, now)}</span>
            {decision.resolved_at && !outcome && !banner && <span>· resolved {formatTimeAgo(decision.resolved_at, now)}</span>}
            {/* A line card answered Ship: the deploy that put its fix live (deploys.md). */}
            {decision.workflow_run_id && decision.status === "answered" && <DeployedIn taskId={decision.task_id} />}
            {/* The id is for citing, so it trails the line. */}
            <span className="font-mono opacity-70">{decision.short_id ?? "decision"}</span>
            {/* A priority card is its person's alone (isPriorityCard): nobody else can open it, so it has nothing to share. */}
            {!priorityCard && <ShareControl label="decision" path={`/decisions/${decision.short_id ?? decision._id}`} publicShare={{ kind: "decision", id: decision._id, token: (decision as any).share_token }} className="ml-auto" />}
          </div>
          {/* A gate on a flow: the whole flow around the station that asks, every station one click away. */}
          {decision.workflow_run_id && <FlowContext runId={decision.workflow_run_id} focus={{ decisionId: decision._id, nodeId: decision.gate_node_id }} className="mt-3" />}
          {/* A change card leads with what changed, and its cause and goal under
              it, so the first line says what and the second says why. */}
          {decision.card ? <ChangeCardHeadline card={decision.card} question={decision.question} questionFirst className="mt-3" /> : priorityCard ? null : (
            <>
              <h1 className="mt-3 decision-question text-sol-text">{decision.question}</h1>
              {meta}
            </>
          )}
          <HandoffNote decision={decision} className="mt-3" />
        </header>

        {/* What the question is about, straight under the question. */}
        {!decision.card && !priorityCard && body && <section className="mt-6">{body}</section>}

        {/* The card asks, answers and records in one place: no option list or answer footer beside it. */}
        {priorityCard && <section className="mt-5" data-decision-priority-card><PriorityCardDecision decision={decision} card={priorityCard} onAnswer={onAnswer} /></section>}

        {/* Two ways to discuss, each saying where the words go: into the
            session that asked (its transcript, where a message brings it to
            the inbox), or onto the decision for the team. A priority card is
            its person's alone and is acted on only through the card, so it has neither. */}
        {!priorityCard && <div className="mt-4 flex items-center gap-2.5 flex-wrap" data-decision-discuss>
          <Button type="button" variant="blue" size="sm" onClick={() => void jumpToAsk()} data-decision-open-thread>
            <MessagesSquare />Talk to the session
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => { setDiscussOpen(true); requestAnimationFrame(() => document.getElementById("discuss")?.scrollIntoView({ block: "nearest", behavior: "smooth" })); }}
            data-decision-discuss-button
          >
            <MessageSquare />Comment for the team{discussion.rows.length > 0 && <span className="text-sol-text-dim">{discussion.rows.length}</span>}
          </Button>
        </div>}

        {/* ── The team thread (ct-74449): people and the session that owns the
            decision. It sits under the question and the button that opens
            it, above the evidence, so what the team said reads first. ── */}
        {!priorityCard && (discussOpen || discussion.rows.length > 0) && (
          <section className="mt-5" id="discuss" data-decision-discuss-section>
            <h2 className="decision-kicker mb-3">Comments</h2>
            <DecisionDiscussion decisionId={decision._id} open={discussOpen} onOpenChange={setDiscussOpen} bare noAsk />
          </section>
        )}

        <DecisionReport decision={decision} className="mt-6" />

        {/* A line card's path from the raw thing to this card, each stage opened in place. */}
        {decision.workflow_run_id && decision.task_id && (
          <section className="mt-5 lw-widget" data-decision-origin>
            <OriginTrail decision={decision._id} folded />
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
            <DecisionAnswerControls decision={decision} onAnswer={onAnswer} onDismiss={pending ? onDismiss : undefined} keys recommendation={rec} record={outcome?.pill} />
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
        {/* A settled card's options collapse into its outcome line. */}
        {!verdictBar && !outcome && !priorityCard && <section className="mt-8">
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
                <DecisionAnswerControls decision={decision} onAnswer={onAnswer} onDismiss={pending ? onDismiss : undefined} keys recommendation={rec} />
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
        </section>}

        {/* ── Answer ── */}
        {a.answerSection && !priorityCard && <section className="mt-8 decision-footer rounded-xl border border-sol-border/70 bg-sol-card/50 p-4 sm:p-5">
          <DecisionAnswerPanel decision={decision} detail={detail} answerable={answerable} a={a} />
        </section>}

        {/* Settled: where to go from here, the thread that asked or the next decision waiting. */}
        {!pending && !nav && <DecisionNext decisionId={decision._id} step={step} askerId={decision.conversation_id} openSession={priorityCard ? undefined : jumpToAsk} />}
      </div>
    </div>
  );
}

function DecisionNext({ decisionId, step, askerId, openSession }: { decisionId: string; step: DecisionStep; askerId?: string; openSession?: () => Promise<boolean> }) {
  // The list's next, else the first decision still waiting in the queue.
  const queue = useDecisionQueue();
  const queued = queue.find((q) => q.decisionId && q.decisionId !== decisionId);
  const next = step.pos.next ?? (queued ? queued.shortId ?? queued.decisionId ?? null : null);
  return (
    // Pinned to the bottom of the page's scroll, so the next step shows where the answer was given.
    <div className="decision-next-bar mt-4 flex items-center gap-2.5 flex-wrap" data-decision-next>
      {openSession && <WokenAgent conversationId={askerId} open={openSession} />}
      <Button type="button" variant="blue" size="sm" className="ml-auto" disabled={!next} onClick={() => step.go(next)} data-decision-next-decision>
        {next ? <>Next decision<ArrowRight /></> : "No decisions waiting"}
      </Button>
    </div>
  );
}

// The agent the answer reached: the session that asked, which the answer
// wakes. Named with its live state, so the person follows what their answer
// started from here instead of hunting for it; one press opens it. Reads the
// store's row as two primitives (title, state), so a heartbeat re-renders
// nothing; a session the viewer's store does not hold keeps the plain button.
function WokenAgent({ conversationId, open }: { conversationId?: string; open: () => Promise<boolean> }) {
  const now = useCoarseNow(5_000);
  const title = useInboxStore((st) => {
    const row = conversationId ? st.sessions[conversationId] : undefined;
    return row ? sessionCardTitle(row) : null;
  });
  const status = useInboxStore((st): SessionStatus | null => {
    const row = conversationId ? st.sessions[conversationId] : undefined;
    return row ? sessionStatusOf({ row, placement: railRowPlacement(row, now), now }) : null;
  });
  if (!title || !status) {
    return (
      <Button type="button" variant="outline" size="sm" onClick={() => void open()} data-decision-next-session>
        <MessagesSquare />Open the session
      </Button>
    );
  }
  const meta = SESSION_STATUS[status];
  return (
    <Button type="button" variant="outline" size="sm" className="min-w-0 max-w-full" onClick={() => void open()} title={meta.meaning} data-decision-next-session>
      <SessionStatusMark status={status} />
      <span className="truncate">{title}</span>
      <span className={`shrink-0 ${meta.text}`}>{meta.word}</span>
    </Button>
  );
}
