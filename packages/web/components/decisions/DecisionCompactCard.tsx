"use client";

import { useTaskHref } from "../../lib/taskHrefContext";
import { useCallback, type ReactNode } from "react";
import Link from "next/link";
import { ArrowUpRight, Layers, LayoutTemplate, ShieldCheck, Workflow } from "lucide-react";
import { useInboxStore, useTrackedStore, getProjectName, type SessionDecisionItem, type DecisionAnswerInput } from "../../store/inboxStore";
import { DecisionAnswerControls, DecisionRecordedAnswer } from "./DecisionAnswerControls";
import { DecisionDiscussion } from "./DecisionDiscussion";
import { DecisionDock, DecisionDockAnswer } from "./DecisionDock";
import { decisionQueueHref } from "../../lib/decisions/decisionSet";
import { askingSessionName, chosenOptions, decisionHref, gateRunLabel, ladderRecommendation, runHref } from "../../lib/decisionLinks";
import { optionPageSlugs } from "../../lib/decisionQueue";
import { useSyncWorkflowRun } from "../../hooks/useSyncWorkflows";
import { useJumpToDecisionAsk } from "../../hooks/useJumpToDecisionAsk";
import { useAnswerDecision } from "../../hooks/useAnswerDecision";
import { formatTimeAgo } from "../../lib/messageNavigator";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { isHumanOnlyCategory } from "@codecast/convex/convex/lib/decisionCategory";
import { DecisionProposalOrigin } from "../org/ProposalAuthorPill";
import { CollapsibleBody } from "../CollapsibleBody";
import { AskingSessionView, HandoffNote, type AskingSessionRow } from "./DecisionParties";
import { DecisionSourceLines } from "./DecisionSource";
import { askingSessionDeps } from "./askingSessionDeps";
import { OptionPages } from "./OptionPages";
import { DesignHead } from "./DesignStage";
import { isDesignCard } from "@codecast/shared/contracts/designCard";
import { DecisionHtml, DecisionHtmlLayout, DecisionHtmlAnswers } from "./DecisionHtml";
import { RunFallbackLine } from "./RunFallbackLine";
import { ChangeCardHeadline, ChangeCardView, SepRow, cardAnswerIndexes } from "./ChangeCardView";
import { MarkdownRenderer } from "../tools/MarkdownRenderer";
import { hasCanvasFence } from "../HtmlSnippet";
import { plainParagraphs } from "@codecast/shared/contracts/plainText";
import { decisionWords } from "@codecast/shared/contracts/changeCard";
import { CardUntil } from "./CardUntil";
import { CHECKING_LABEL, takesAnswerFrom, UNPASSED_LABEL, unpassedNote } from "@codecast/shared/contracts/decisionChecking";
import { TOUCH_HEIGHT } from "../../lib/narrowTouch";
import { priorityCardAnswerWord, priorityCardAsk } from "../../lib/priorityCardDecision";
import "./decisions.css";
import { useIsModernStyle } from "../../hooks/useVisualStyle";
import { modernButton, modernPill } from "../ui/modernLook";

// The compact card: the queue's row, the task page's row. Question, who is
// asking, the binding chips, and single-kind answers inline; every other
// kind (and the body, the ladder, the evidence) lives on the document page
// this card links to. Answering here is the same store action the page and
// the transcript card use.
export function DecisionCompactCard({
  decision,
  keys = false,
  selected,
  onToggleSelect,
  showTask = true,
  cta = false,
  line = false,
  folded = false,
  askedOf,
  embedded = false,
  inQueue = false,
  docked = false,
  dockEnd,
}: {
  decision: SessionDecisionItem;
  /** Read in a transcript: its answers stay at the bottom of the screen while a long card scrolls (DecisionDock). */
  docked?: boolean;
  /** Beside a docked card's settled answer: the way to the next decision. */
  dockEnd?: ReactNode;
  /** The people it was asked of, when the viewer is not one of them. */
  askedOf?: string;
  /** Drawn inside a surface that already frames it (a run's "Your call" band): no box of its own. */
  embedded?: boolean;
  /** Drawn as a row of the viewer's queue (the Decisions page's cards): its page opens with the list beside it. Anywhere else it opens alone. */
  inQueue?: boolean;
  keys?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  showTask?: boolean;
  /** This decision is what a surface is waiting on (a task held at its
   *  station): a tint and a warm edge mark it as the thing to do. */
  cta?: boolean;
  /** Drawn in the line's Awaiting station (LE13). */
  line?: boolean;
  /** A line card the cursor is not on: its cause and proof row only. */
  folded?: boolean;
}) {
  const s = useTrackedStore([
    ...askingSessionDeps(decision.conversation_id),
    (st) => decision.task_id ? st.tasks[decision.task_id]?.short_id : undefined,
    (st) => decision.stack_id ? st.decisionStacks[decision.stack_id]?.title : undefined,
    // The attached document: the host keeps it for every open decision (useSyncOpenDecisionDetails).
    (st) => (st as any).decisionDetails?.[decision._id]?.doc?.content as string | undefined,
  ]);
  const jumpToAsk = useJumpToDecisionAsk(decision.conversation_id, decision._id, decision.question);
  const session = s.sessions[decision.conversation_id];
  const task = decision.task_id ? s.tasks[decision.task_id] : undefined;
  const stack = decision.stack_id ? s.decisionStacks[decision.stack_id] : undefined;
  const now = useCoarseNow(30_000);
  const onAnswer = useAnswerDecision(decision);
  const onDismiss = useCallback(() => onAnswer({ dismiss: true }), [onAnswer]);

  return (
    <DecisionCompactCardView
      decision={decision}
      session={session}
      task={task}
      stack={stack}
      now={now}
      onAnswer={onAnswer}
      onDismiss={onDismiss}
      onJumpToAsk={jumpToAsk}
      keys={keys}
      selected={selected}
      onToggleSelect={onToggleSelect}
      showTask={showTask}
      cta={cta}
      line={line}
      folded={folded}
      askedOf={askedOf}
      docContent={(s as any).decisionDetails?.[decision._id]?.doc?.content}
      embedded={embedded}
      inQueue={inQueue}
      docked={docked}
      dockEnd={dockEnd}
    />
  );
}

// A settled row says how it settled beside when it was asked; an answered
// one also shows the answer under the question.
const SETTLED_STATE: Record<string, { label: string; className: string }> = {
  answered: { label: "answered", className: "text-sol-green" },
  dismissed: { label: "dismissed", className: "text-sol-text-dim" },
  withdrawn: { label: "withdrawn", className: "text-sol-text-dim" },
  checking: { label: CHECKING_LABEL.toLowerCase(), className: "text-sol-blue" },
};

const askedOfTitle = (askedOf: string) => `Asked of ${askedOf}. Your answer counts, and they are told you answered.`;

/** The compact card drawn from props: the decision, the asking session's row,
 *  the task and stack it is bound to, the clock, and the answer and jump
 *  callbacks. DecisionCompactCard feeds it from the store; a surface outside
 *  the app feeds it fixtures. */
export function DecisionCompactCardView({
  decision,
  session,
  task,
  stack,
  now,
  onAnswer,
  onDismiss,
  onJumpToAsk,
  keys = false,
  selected,
  onToggleSelect,
  showTask = true,
  cta = false,
  line = false,
  folded = false,
  askedOf,
  docContent,
  embedded = false,
  talk = true,
  inQueue = false,
  docked = false,
  dockEnd,
}: {
  inQueue?: boolean;
  docked?: boolean;
  dockEnd?: ReactNode;
  decision: SessionDecisionItem;
  askedOf?: string;
  /** False leaves out the box to talk to the session: a card drawn from fixtures (the marketing film) has no session to reach. */
  talk?: boolean;
  /** The decision's attached document, when it has one: its words join the context. */
  docContent?: string;
  embedded?: boolean;
  session?: AskingSessionRow;
  task?: { short_id?: string };
  stack?: { _id: string; short_id?: string; title: string };
  now: number;
  onAnswer: (input: DecisionAnswerInput) => void;
  onDismiss: () => void;
  /** A plain click on the asking session's name. */
  onJumpToAsk: () => void;
  keys?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  showTask?: boolean;
  cta?: boolean;
  /** The line's Awaiting station (LE13): every card there is a line run at
   *  its decide gate, so the category and run chips say nothing, and the
   *  change card tells its story (cause, change, one example). */
  line?: boolean;
  /** A line card the cursor is not on: the cause and the proof row, no answers. */
  folded?: boolean;
}) {
  // Modern adds its pill looks; Classic's class strings stay as they were.
  const m = useIsModernStyle();
  const pageHref = inQueue ? decisionQueueHref(decision.short_id ?? decision._id) : decisionHref(decision);
  const taskHref = useTaskHref();
  const kind = decision.kind ?? "single";
  const meId = useInboxStore((st) => String(st.currentUser?._id ?? ""));
  // Open to this viewer: a card waiting on its people, or one still with its readers when the viewer is one of the
  // people it asks (takesAnswerFrom); anyone else sees a card with its readers as not open yet.
  const pending = takesAnswerFrom(decision, meId);
  const rec = ladderRecommendation(decision);
  // A design card is its pictures: the question, the pictures and their answers, then everything else about it.
  const design = !decision.card && !decision.priority_card && isDesignCard(decision);
  const pageCount = design ? 0 : optionPageSlugs(decision.options).length;
  // The answer controls carry the card's recommendation, so the proof line
  // does not say it again beside them.
  const answersHere = pending && kind === "single" && !folded;
  // A card's Ship / Revise / Drop ride its one row as chips.
  const chipsInRow = answersHere && !!cardAnswerIndexes(decision);
  const asked = `asked ${formatTimeAgo(decision.created_at, now)}`;
  const words = decisionWords(decision.context_md, docContent);
  const taskRef = task?.short_id ?? decision.card?.cause.task;
  // A change card draws the head every surface does (ChangeCardHeadline):
  // the change, then one dim line with its cause and this row's facts, so the
  // founder reaches the proof after one grey line. A line gate is every card
  // in the queue, so it goes unsaid here (the decision page names it); a
  // card some other session asked names that session, and the click jumps
  // to the ask. An advisory card's course is said beside its chips.
  const lineGate = !!(decision.workflow_run_id || decision.station);
  const cardFacts = decision.card ? [
    { key: "asked", className: "cc-nowrap", node: asked },
    ...(askedOf ? [{ key: "for", className: "cc-nowrap", node: <span title={askedOfTitle(askedOf)} data-decision-asked-of>for {askedOf}</span> }] : []),
    ...(!lineGate ? [{ key: "who", className: "min-w-0", node: <span className="inline-flex min-w-0 gap-1">from <AskingSessionView decision={decision} session={session} onJumpToAsk={onJumpToAsk} label={askingSessionName(session?.title || decision.session_title, taskRef) || "a session"} /></span> }] : []),
    ...(stack ? [{ key: "stack", node: <Link href={`/decisions/stacks/${stack.short_id ?? stack._id}`} className="text-sol-cyan hover:underline">{stack.title}</Link> }] : []),
    ...(decision.holder?.kind === "role" ? [{ key: "lead", className: "cc-nowrap text-sol-green", node: "with a lead" }] : []),
    // The run that asked (LE16): its report tells the path to this card.
    ...(decision.workflow_run_id ? [{ key: "run", className: "cc-nowrap", node: <Link href={runHref(decision.workflow_run_id)} className="hover:underline" title="The run that made this card: the path it took" data-card-run>the run</Link> }] : []),
  ] : [];

  // A design card takes a multi here too: its ticks are on the pictures.
  // Settled in a transcript, the answer takes the choices' place at the bottom (a change card says its own).
  const answerDocked = docked && !pending && (!!dockEnd || !!decision.priority_card || (decision.status === "answered" && !decision.card));
  const answerControls =<DecisionAnswerControls decision={decision} onAnswer={onAnswer} onDismiss={onDismiss} keys={keys} size="compact" recommendation={rec} />;
  const answers = <DecisionHtmlAnswers>{answerControls}</DecisionHtmlAnswers>;
  const answersOnPictures = design && pending && !folded && (kind === "single" || kind === "multi");

  const openLink = (
    <Link href={pageHref} className="group/open flex items-center gap-1 font-mono text-meta text-sol-text-dim hover:text-sol-text focus-visible:text-sol-text" title={decision.card ? `Open ${decision.short_id ?? "the decision"}` : undefined} aria-label={decision.card ? "Open the decision" : undefined}>
      {/* A card's change is its link and its task chip names it, so its own
          id stays on hover. */}
      {!decision.card && (decision.short_id ?? "open")}
      <ArrowUpRight className="w-3 h-3" />
    </Link>
  );

  return (
    <DecisionHtmlLayout>
    <div
      data-decision-card={decision.short_id ?? decision._id}
      data-cta={cta ? "true" : undefined}
      // A change card the answer keys act on wears the same ring a focused
      // transcript card does (changeCard.css), and only it shows keycaps.
      data-keys-live={keys && decision.card ? "" : undefined}
      data-embedded={embedded ? "" : undefined}
      data-design-card={design ? "" : undefined}
      className={`decision-card ${embedded ? "" : "rounded-lg border bg-sol-card/40 "}transition-colors ${embedded ? "" : selected ? "border-sol-violet/60 bg-sol-violet/5" : keys && !line && !decision.card ? "border-sol-yellow/40" : "border-sol-border/70 hover:border-sol-border"}`}
    >
      <div className={embedded ? "pt-1 pb-2" : "px-4 pt-3 pb-2"}>
        {/* Each fact carries its own separator (SepRow), so a wrapped line
            never opens on a dot or an orphaned mark. The asking session's
            own dot says whether it is live; only a blocking ask adds one. */}
        {/* Embedded, the host already says who asked and where the run waits, so only the way to the page stays (beside the question). */}
        {design && (
          <>
            <DesignHead words={decision.report_slug ? null : words} options={decision.options}>
              <Link href={pageHref} className="decision-question block text-sol-text hover:text-sol-blue transition-colors">{decision.question}</Link>
            </DesignHead>
            {answersOnPictures ? answers : <OptionPages decision={decision} chosen={decision.status === "answered" ? new Set(chosenOptions(decision)) : undefined} />}
          </>
        )}
        {!decision.card && !embedded && <div className={`flex items-start gap-2${design ? " mt-3" : ""}`}>
          <SepRow
          className="flex-1 min-w-0 text-meta text-sol-text-dim"
          items={[
            {
              key: "who",
              plain: true,
              className: "items-center gap-2",
              node: (
                <>
                  {/* A priority card never joins a stack (its delegate and defaults would answer it). */}
                  {onToggleSelect && !decision.priority_card && (
                    <input type="checkbox" checked={!!selected} onChange={onToggleSelect} className="accent-[var(--sol-violet)]" aria-label="Select for a stack" />
                  )}
                  {/* A priority card parks no session: it has no blocking dot. */}
                  {decision.blocking && !decision.priority_card && <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-sol-yellow" title="Blocking: the session is parked" aria-label="blocking" />}
                  {/* A priority card names the pass that made it, never the session it sits in. */}
                  {decision.priority_card ? <span className="text-sol-text-muted" data-decision-card-source>Priorities pass</span> : <AskingSessionView decision={decision} session={session} onJumpToAsk={onJumpToAsk} className="max-w-[22rem]" />}
                </>
              ),
            },
            { key: "asked", className: "cc-nowrap", node: asked },
            ...(!pending ? [{ key: "state", className: `cc-nowrap ${SETTLED_STATE[decision.status]?.className ?? "text-sol-text-dim"}`, node: SETTLED_STATE[decision.status]?.label ?? decision.status }] : []),
            { key: "chips", plain: true, className: "flex-wrap items-center gap-2 min-w-0", node: (
              <>
                {!decision.blocking && <span className={`px-1.5 py-0.5 rounded border border-sol-blue/30 text-sol-blue${m ? ` ${modernPill({ tone: "blue" })}` : ""}`}>advisory</span>}
                {askedOf && <span className={`px-1.5 py-0.5 rounded border border-sol-border text-sol-text-muted${m ? ` ${modernPill({ tone: "neutral" })}` : ""}`} title={askedOfTitle(askedOf)} data-decision-asked-of>for {askedOf}</span>}
                {/* The category decides who may answer, and only a real one says
                    anything: "unknown" is the absence of a proposal, so it earns no
                    chip here. The document page spells out what it means. */}
                {!line && decision.category && decision.category !== "unknown" && (
                  <span className={`px-1.5 py-0.5 rounded border ${isHumanOnlyCategory(decision.category) ? "border-sol-red/30 text-sol-red" : "border-sol-border text-sol-text-dim"}${m ? ` ${modernPill({ tone: isHumanOnlyCategory(decision.category) ? "red" : "neutral" })}` : ""}`} title={isHumanOnlyCategory(decision.category) ? "Always answered by a person, never a role" : "A role can earn the right to answer these"}>
                    {decision.category}
                  </span>
                )}
                {/* S15: a staffing proposal's pointer card names who wrote the proposal */}
                <DecisionProposalOrigin contextMd={decision.context_md} />
                {showTask && (task || decision.task_id) && (
                  <Link href={taskHref(String(task?.short_id ?? decision.task_id))} className={`px-1.5 py-0.5 rounded border border-sol-violet/30 text-sol-violet hover:bg-sol-violet/10${m ? ` ${modernPill({ tone: "violet" })}` : ""}`}>
                    {task?.short_id ? <span className="modern:font-mono">{task.short_id}</span> : "task"}{decision.station ? ` · ${decision.station}` : ""}
                  </Link>
                )}
                {stack && (
                  <Link href={`/decisions/stacks/${stack.short_id ?? stack._id}`} className={`flex items-center gap-1 px-1.5 py-0.5 rounded border border-sol-cyan/30 text-sol-cyan hover:bg-sol-cyan/10${m ? ` ${modernPill({ tone: "cyan" })}` : ""}`}>
                    <Layers className="w-3 h-3" />{stack.title}
                  </Link>
                )}
                {!line && decision.workflow_run_id && <GateRunChip runId={decision.workflow_run_id} nodeId={decision.gate_node_id} />}
                {pageCount > 0 && (
                  <Link href={pageHref} className={`flex items-center gap-1 px-1.5 py-0.5 rounded border border-sol-border text-sol-text-dim hover:text-sol-text${m ? ` ${modernPill({ tone: "neutral" })}` : ""}`} title="The options carry pages to compare">
                    <LayoutTemplate className="w-3 h-3" />{pageCount} page{pageCount === 1 ? "" : "s"}
                  </Link>
                )}
                {decision.holder?.kind === "role" && (
                  <span className={`flex items-center gap-1 px-1.5 py-0.5 rounded border border-sol-green/30 text-sol-green${m ? ` ${modernPill({ tone: "green" })}` : ""}`}><ShieldCheck className="w-3 h-3" />with a lead</span>
                )}
              </>
            ) },
            { key: "open", plain: true, end: true, node: openLink },
          ]}
          />
        </div>}
        {decision.status === "pending" && decision.unpassed && <div className="mt-1.5 text-[12px] text-sol-yellow" data-decision-unpassed><b className="font-semibold">{UNPASSED_LABEL}.</b> {unpassedNote(decision.unpassed)}</div>}
        <CardUntil decision={decision} className="mt-1.5" />
        {design ? null : decision.card ? (
          // A change card (LE11) is the same card on the queue and on the
          // line: the head (change, cause, goal and this row's facts), the
          // line's one before and after, then the proof, checks and risk
          // with Ship / Revise / Drop beside them while they fit and under
          // them when not (cc-card-row). The whole card is on the document
          // page and in the sheet.
          <>
            <div className="flex items-start gap-2">
              {onToggleSelect && <input type="checkbox" checked={!!selected} onChange={onToggleSelect} className="mt-1 accent-[var(--sol-violet)]" aria-label="Select for a stack" />}
              <ChangeCardHeadline card={decision.card} size="row" href={pageHref} question={decision.question} facts={cardFacts} folded={folded} className="flex-1 min-w-0" />
              {!line && <span className="shrink-0 pt-px">{openLink}</span>}
            </div>
            <div className="cc-card-row mt-2" data-card-row>
              <ChangeCardView card={decision.card} density="line" recommend={!answersHere && pending && !folded} story={line} folded={folded} />
              {chipsInRow && <DecisionAnswerControls decision={decision} onAnswer={onAnswer} onDismiss={onDismiss} keys={keys} size="line" recommendation={rec} />}
            </div>
          </>
        ) : (
          <>
            {embedded ? (
              <div className="flex items-start gap-3">
                <Link href={pageHref} className="decision-question block flex-1 min-w-0 text-sol-text hover:text-sol-blue transition-colors">
                  {decision.question}
                </Link>
                <span className="shrink-0 pt-1.5">{openLink}</span>
              </div>
            ) : (
              <Link href={pageHref} className="decision-question block mt-2 text-sol-text hover:text-sol-blue transition-colors">
                {decision.priority_card ? priorityCardAsk(decision.priority_card) : decision.question}
              </Link>
            )}
          </>
        )}
        {/* Where it came from and which step of its flow it is, on every card (DecisionSource). */}
        {!decision.priority_card && <DecisionSourceLines decision={decision} className="mt-2" />}
        <HandoffNote decision={decision} className="mt-2" />
        {/* The reasoning, inline. A decision cannot be made from its title
            and its option labels alone, so what the asker wrote (the short
            context and the attached document) reads here as a few plain
            lines, and opens in place to the whole thing. Collapsed it is
            stripped text, not parsed markdown: a queue of ten cards would
            otherwise parse ten bodies nobody has opened. A body holding a
            canvas is the exception, since the visual is what the reader came
            for. A change card's own line says what the context would. */}
        {words && !design && !decision.card && !decision.report_slug && <DecisionWordsPreview words={words} />}
        {/* An attached report is the evidence the question rests on, so it
            renders here rather than living one click away on the document
            page. Clipped like the context: a page is taller than a card. */}
        {decision.report_slug && !decision.card && (
          <div className="mt-1" data-decision-report={decision.report_slug}>
            <DecisionHtml slug={decision.report_slug} decision={decision._id} words={words ? <DecisionWordsPreview words={words} /> : null} />
          </div>
        )}
        {pageCount > 0 && (
          <div className="mt-2"><OptionPages decision={decision} answerable={pending && kind === "single"} onAnswer={(i) => onAnswer({ index: i })} /></div>
        )}
        {!answerDocked && decision.status === "answered" && !decision.card && !decision.priority_card && (
          <div className="mt-2.5 border-t border-sol-border/50 pt-2" data-decision-answer><DecisionRecordedAnswer decision={decision} /></div>
        )}
        {!answerDocked && decision.priority_card && !pending && (
          <div className="mt-2.5 border-t border-sol-border/50 pt-2 text-[13px] text-sol-text-muted" data-decision-answer>{priorityCardAnswerWord(decision)}</div>
        )}
        {rec !== undefined && (
          <div className="mt-2 text-[12px] text-sol-cyan">a lead recommends: {decision.options[rec]?.label}</div>
        )}
      </div>
      {answerDocked && (
        <DecisionDockAnswer end={dockEnd}>
          {decision.priority_card
            ? <span className="text-[13px] text-sol-text-muted">{priorityCardAnswerWord(decision)}</span>
            : decision.status === "answered" && !decision.card ? <DecisionRecordedAnswer decision={decision} /> : null}
        </DecisionDockAnswer>
      )}
      {pending && docked && kind === "single" && !chipsInRow && !folded && !answersOnPictures && <DecisionDock>{answerControls}</DecisionDock>}
      {pending && !(docked && kind === "single") && !chipsInRow && !folded && !answersOnPictures && (
        <div className={embedded ? "pb-3" : "px-4 pb-3"}>
          {kind === "single" ? (
            answers
          ) : (
            <Link href={pageHref} className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-sol-yellow/40 text-[12px] text-sol-text hover:bg-sol-yellow hover:text-sol-bg transition-colors${m ? ` ${modernButton({ variant: "outline", size: "sm" })}` : ""}${decision.priority_card ? ` ${TOUCH_HEIGHT}` : ""}`} data-decision-open-card={decision.priority_card ? "" : undefined}>
              {decision.priority_card ? "Review the changes" : kind === "multi" ? "Pick several" : kind === "rank" ? "Rank the options" : "Fill in the form"}<ArrowUpRight className="w-3 h-3" />
            </Link>
          )}
        </div>
      )}
      {pending && <RunFallbackLine run={decision.run} className={embedded ? "pb-3" : "px-4 pb-3"} />}
      {/* The team thread, with the session that owns it, without leaving the queue (ct-74449). A
          priority card is its person's alone, acted on only through the card: it has no thread. */}
      {talk && !folded && !decision.priority_card && (
        <div className={embedded ? "pb-3" : "px-4 pb-3"}><DecisionDiscussion decisionId={decision._id} /></div>
      )}
    </div>
    </DecisionHtmlLayout>
  );
}

// A preview drops what plain text cannot carry (a fenced block, a page alone on its line), so the way to the whole body
// shows even when the plain lines fit.
const DROPPED_IN_PREVIEW = /```|^\s*<?https?:\/\/\S+>?\s*$/m;

/** What the decision says about itself: a few plain lines, then the whole body rendered in place. */
function DecisionWordsPreview({ words }: { words: string }) {
  const canvas = hasCanvasFence(words);
  return (
    <CollapsibleBody
      className="mt-2"
      collapsedHeight={96}
      toggleClassName="decision-read-more mt-1.5"
      expandLabel="Read the whole decision"
      collapseLabel="Show less"
      more={DROPPED_IN_PREVIEW.test(words)}
    >
      {(expanded) => (
        <div className="decision-card-body" data-decision-context data-expanded={expanded ? "" : undefined}>
          {expanded || canvas
            ? <MarkdownRenderer content={words} />
            : <p className="whitespace-pre-wrap">{plainParagraphs(words)}</p>}
        </div>
      )}
    </CollapsibleBody>
  );
}

// The run chip on a gate (the-line.md L4, L10): workflow name and gate node
// label from the workflowRuns store row, which useSyncWorkflowRun feeds per
// card (a run is per view data, not a global feed). A row not yet synced
// reads "a workflow run"; the chip links to the run either way.
const runChipSig = (r: any) => (r ? `${r.workflow_name ?? ""}|${r.current_node_id ?? ""}|${r.current_node_label ?? ""}|${r.status ?? ""}` : "");

export function GateRunChip({ runId, nodeId, className = "" }: { runId: string; nodeId?: string; className?: string }) {
  useSyncWorkflowRun(runId);
  const s = useTrackedStore([(st) => runChipSig((st as any).workflowRuns?.[runId])]);
  const m = useIsModernStyle();
  const run = (s as any).workflowRuns?.[runId];
  const label = gateRunLabel(run, nodeId);
  return (
    <Link
      href={runHref(runId)}
      data-gate-run={runId}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-sol-green/30 text-sol-green hover:bg-sol-green/10 max-w-[18rem] min-w-0 ${className}${m ? ` ${modernPill({ tone: "green" })}` : ""}`}
      title={label.known ? `Gate on ${label.workflow}${label.node ? ` at ${label.node}` : ""}` : "A gate on a workflow run"}
    >
      <Workflow className="w-3 h-3 shrink-0" />
      <span className="truncate">{label.workflow}{label.node ? ` · ${label.node}` : ""}</span>
    </Link>
  );
}
