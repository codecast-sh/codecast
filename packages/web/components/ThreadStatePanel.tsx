"use client";

import React, { memo, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, Maximize2, Pin, PinOff, Reply } from "lucide-react";
import { useDecisionOpener } from "../lib/decisionOpenRegistry";
import type { SettleAsk } from "@codecast/shared/contracts/settleAsk";
import { sessionNeedWord } from "../lib/threadState";
import { toast } from "sonner";
import { threadStateAskParts, type ThreadStateRow, type ThreadStateStatus } from "@codecast/shared/contracts";
import { placedInboxVersion, sidebarStatusOf, subscribePlacedInbox, useInboxStore } from "../store/inboxStore";
import { withoutUndo } from "../store/undoStack";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { PrStack, PrStatusChip } from "./PrStatusChip";
import { sessionPullRequestsSig, titledSessionPullRequests, type LinkedPr } from "../lib/sessionPullRequests";
import { TextWithMentions } from "./EntityIdPill";
import { threadStateAskItems, threadStateView, THREAD_STATE_STATUS_META } from "../lib/threadState";
import type { SessionStatus } from "../lib/sessionStatus";
import { copyText } from "../lib/copyText";
import { PriorityPinLineView } from "./priorities/PriorityPinLine";
import { usePriorityPinLine } from "../hooks/usePriorityPinLine";
import { SessionStatusMark } from "./inbox/SessionStatusMark";
import { useReviewComposer } from "./reviewContext";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./ui/popover";
import type { PriorityPinLine } from "@codecast/shared/contracts/priorities";

import { useWatchEffect } from "../hooks/useWatchEffect";
import { withShepherdOthers } from "../lib/prStatusOthers";
// The pinned thread state: the agent's own standing answer to "where does this
// thread stand?".
//
// At rest it is one line on the composer's status row, in the status words' place, so it
// takes no height of its own: the status mark, the words (the first ask while
// the session waits on the person, the headline otherwise), how many asks there
// are, and the age. Pressing it opens the whole state as a card standing on the
// composer. The card stays up while the person types, so the asks can be read
// and answered one by one: each ask quotes itself into the message.
//
// While an agent runs, the status line says so and this shrinks to a pin and
// its ask count (ComposerShell's data-cc-status-live, app/globals.css).
//
// Folded (the chevron beside it), it stays that small at rest too, in every
// thread on this device.
//
// Age stays honest without crying wolf: once the thread has run well past the
// state it counts the messages since and turns yellow. Past that the view is
// null and the line is gone (lib/threadState decides the cutoff).

export const ThreadStatePanel = memo(function ThreadStatePanel({
  conversationId,
  threadState,
  threadStateAt,
  threadStateMsgCount,
  threadStateStatus,
  messageCount,
  canClear = true,
  strip = false,
}: {
  conversationId: string;
  threadState?: string | null;
  threadStateAt?: number | null;
  threadStateMsgCount?: number | null;
  threadStateStatus?: string | null;
  messageCount?: number | null;
  canClear?: boolean;
  /** No composer to sit in (a reader, a permission prompt): a line of its own. */
  strip?: boolean;
}) {
  // The age and the stale cutoff are time-driven, not field-driven — without a
  // coarse ticker the panel would keep claiming "just now" for hours.
  const now = useCoarseNow(30_000);
  // The pull request this session shepherds. It sits beside the pinned state
  // because it answers the same question: what is this session waiting on. The field only changes when the shepherd
  // rewrites it, so subscribing to it directly does not follow row churn.
  const prStatus = useInboxStore((s) => s.sessions[conversationId]?.pr_status ?? null);
  // The status the sidebar shows this session under: the chip shows the pin's
  // declared status only when it agrees. A scalar, so row churn that leaves the
  // verdict alone re-renders nothing. Undefined for a session not in the store:
  // its pin speaks for itself. The sidebar places after the store publishes, so
  // the panel also re-reads each time it places (placedInboxVersion).
  useSyncExternalStore(subscribePlacedInbox, placedInboxVersion, placedInboxVersion);
  const placed = useInboxStore((s) => {
    const row = s.sessions[conversationId];
    return row ? sidebarStatusOf(s, row, now) : undefined;
  });
  // The inbox payload carries only the current ask. A new pin supersedes it.
  const question = useInboxStore((s) => {
    const row = s.sessions[conversationId];
    if (placed !== "blocked" || row?.settle_verdict !== "needs_input") return null;
    if (threadStateAt && row.settle_verdict_at && threadStateAt > row.settle_verdict_at) return null;
    return row.settle_ask ?? null;
  });
  const summary = useInboxStore((s) => question ? s.sessions[conversationId]?.idle_summary : null);
  // Every other pull request the session links, beside it.
  const prSig = useInboxStore((s) => sessionPullRequestsSig(s as any, conversationId));
  const linkedPrs = useMemo(() => titledSessionPullRequests(useInboxStore.getState() as any, conversationId), [prSig, conversationId]); // eslint-disable-line react-hooks/exhaustive-deps

  // The decision docked above the composer, when there is one: the ask usually
  // names it ("answer the card…"), so pressing the ask opens it.
  const openDecision = useDecisionOpener(conversationId);
  const priorityLine = usePriorityPinLine(conversationId);
  const folded = useInboxStore((s) => !!s.clientState?.ui?.thread_state_collapsed);

  const clear = (headline: string) => {
    // Nulls, not undefined: the patch rail reads null as an explicit clear and
    // ignores undefined, so an Undo on a legacy row (written before the counts
    // existed) still restores exactly what was there.
    const previous = {
      thread_state: threadState ?? null,
      thread_state_at: threadStateAt ?? null,
      thread_state_msg_count: threadStateMsgCount ?? null,
      thread_state_status: threadStateStatus ?? null,
    };
    // Stays on its own toast (its description names the cleared headline), so
    // it stays off the window's undo history: two undos of one clear would diverge.
    withoutUndo(() => useInboxStore.getState().patchConversation(conversationId, {
      thread_state: null,
      thread_state_at: null,
      thread_state_msg_count: null,
      thread_state_status: null,
    }));
    toast("Pinned state cleared", {
      description: headline,
      action: {
        label: "Undo",
        onClick: () => withoutUndo(() => useInboxStore.getState().patchConversation(conversationId, previous)),
      },
    });
  };

  return (
    <ThreadStatePanelView
      conversationId={conversationId}
      threadState={threadState}
      threadStateAt={threadStateAt}
      threadStateMsgCount={threadStateMsgCount}
      threadStateStatus={threadStateStatus}
      placed={placed}
      question={question}
      summary={summary}
      messageCount={messageCount}
      now={now}
      onOpenDecision={openDecision ?? undefined}
      prStatus={prStatus}
      linkedPrs={linkedPrs}
      priorityLine={priorityLine}
      strip={strip}
      folded={folded}
      onFold={setFolded}
      onClear={canClear ? clear : undefined}
    />
  );
});

const setFolded = (folded: boolean) => useInboxStore.getState().updateClientUI({ thread_state_collapsed: folded });

type StateFields = {
  question?: SettleAsk | null;
  summary?: string | null;
  threadState?: string | null;
  threadStateAt?: number | null;
  threadStateMsgCount?: number | null;
  threadStateStatus?: string | null;
  /** The status the sidebar shows the session under (sidebarStatusOf); omitted, the declared status stands. */
  placed?: ThreadStateStatus | null;
  messageCount?: number | null;
  now: number;
};

/** Everything both faces draw, read once from the fields. Null when nothing is pinned, or what is has gone stale. */
function readState(f: StateFields) {
  const view = threadStateView(
    { thread_state: f.threadState, thread_state_at: f.threadStateAt, thread_state_msg_count: f.threadStateMsgCount, thread_state_status: f.threadStateStatus },
    f.messageCount ?? 0,
    f.now,
    f.placed,
  );
  const asks = view ? threadStateAskItems(view.rows) : [];
  const question = f.placed === "blocked" && !asks.length ? f.question?.text.trim() : null;
  if (question) {
    const summary = f.summary?.trim();
    const headline = view?.headline ?? sessionNeedWord({ settle_ask: f.question }) ?? "Needs you";
    const rows = [...(view?.rows ?? [])];
    if (summary && summary !== question && summary !== headline) rows.push({ label: null, text: summary });
    return {
      view: { headline, rows, stamp: view?.stamp ?? "", freshness: view?.freshness ?? "fresh" },
      asks: [question], status: "blocked" as const, pinned: !!view,
    };
  }
  if (!view) return null;
  // Where the inbox files the session elsewhere (a pin a later turn left
  // behind), the mark says where it files: this line and the sidebar name the
  // same status, never a pin's claim beside silence.
  return { view, asks, pinned: true, status: view.status ?? f.placed ?? null };
}
type ReadState = NonNullable<ReturnType<typeof readState>>;

const MARK: Record<ThreadStateStatus, SessionStatus> = { blocked: "needs_you", working: "working", done: "done", dormant: "dormant" };

const composerBox = (line: HTMLElement | null) => line?.closest("[data-cc-composer-stack]")?.querySelector<HTMLElement>("[data-cc-composer-box]") ?? null;

const stampTone = (view: ReadState["view"]) => (view.freshness === "aging" ? "text-sol-yellow/80" : "text-sol-text-dim");

/** The line and its card, drawn from props. ThreadStatePanel feeds it from the
 *  store; a test or a surface outside the app feeds it fixtures. Without
 *  `onClear` it offers no clear. */
export function ThreadStatePanelView({
  conversationId,
  prStatus,
  linkedPrs = [],
  priorityLine = null,
  onClear,
  onOpenDecision,
  strip = false,
  folded = false,
  onFold,
  ...fields
}: StateFields & {
  conversationId: string;
  prStatus: React.ComponentProps<typeof PrStatusChip>["status"];
  linkedPrs?: readonly LinkedPr[];
  /** The priority this session serves: Codecast's line at the foot of the card. */
  priorityLine?: PriorityPinLine | null;
  onClear?: (headline: string) => void;
  /** Opens the decision docked above the composer, when the thread has one open. */
  onOpenDecision?: () => void;
  strip?: boolean;
  /** Down to a pin and the ask count. A strip has a row of its own, so it never folds. */
  folded?: boolean;
  onFold?: (folded: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  useWatchEffect(() => setOpen(false), [conversationId]);
  const lineRef = useRef<HTMLDivElement>(null);
  // The card lines up with the message box and stands on the status row above
  // it, so it covers neither its own line nor the box; a strip has only the line.
  const anchor = useMemo(() => ({
    get current() { return composerBox(lineRef.current) ?? lineRef.current!; },
  }), []);
  const [lift, setLift] = useState(0);
  const onOpenChange = (next: boolean) => {
    const line = lineRef.current;
    const box = composerBox(line);
    if (next) setLift(line && box ? Math.max(0, box.getBoundingClientRect().top - line.getBoundingClientRect().top) : 0);
    setOpen(next);
  };

  const state = readState(fields);
  const otherPrs = prStatus ? withShepherdOthers(prStatus, linkedPrs.filter((p) => p.id !== String(prStatus.pr_id))) : linkedPrs;
  // Alone (no pinned state, no shepherd), the pull requests earn their place
  // only when one still moves or carries this session's own commits.
  if (!state && !prStatus && !otherPrs.some((p) => p.state === "open" || p.state === "draft" || p.tier === "committed")) return null;

  const line = (
    <div ref={lineRef} data-cc-state-line data-cc-state-folded={(state && folded && !strip) || undefined} className="flex min-w-0 items-center gap-2 text-meta">
      {state && (
        <Popover open={open} onOpenChange={onOpenChange}>
          <PopoverTrigger asChild>
            <StateTrigger state={state} />
          </PopoverTrigger>
          {/* After the trigger: on mount Radix makes the trigger the anchor too, and the last one set wins. */}
          <PopoverAnchor virtualRef={anchor} />
          <PopoverContent
            side="top"
            align="start"
            sideOffset={lift + 8}
            aria-label="Pinned state"
            data-cc-state-card
            className="w-[min(36rem,var(--radix-popover-trigger-width))] min-w-[min(20rem,calc(100vw-1rem))] overflow-hidden rounded-xl p-0"
            // Opening it leaves the caret where it was, and typing in the
            // composer leaves it open.
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onInteractOutside={(e) => {
              if ((e.detail.originalEvent.target as Element | null)?.closest?.("[data-cc-composer-stack]")) e.preventDefault();
            }}
            // Escape in the composer stops the agent's turn: this one only closes the card.
            onEscapeKeyDown={(e) => e.stopPropagation()}
          >
            <StateCard
              state={state}
              priorityLine={priorityLine}
              onClear={state.pinned && onClear ? (() => { setOpen(false); onClear(state.view.headline); }) : undefined}
              onOpenDecision={onOpenDecision && (() => { setOpen(false); onOpenDecision(); })}
            />
          </PopoverContent>
        </Popover>
      )}
      {state && onFold && !strip && (
        <button
          type="button"
          data-cc-state-fold
          onClick={() => { setOpen(false); onFold(!folded); }}
          title={folded ? "Unfold the pinned state" : "Fold the pinned state"}
          aria-label={folded ? "Unfold the pinned state" : "Fold the pinned state"}
          aria-expanded={!folded}
          className="-ml-1.5 flex h-6 w-5 shrink-0 items-center justify-center rounded-md text-sol-text-dim transition-colors hover:bg-sol-text/[0.06] hover:text-sol-text"
        >
          {folded ? <ChevronRight className="h-3 w-3" strokeWidth={2} /> : <ChevronLeft className="h-3 w-3" strokeWidth={2} />}
        </button>
      )}
      <PrStack shepherd={prStatus} prs={otherPrs} />
    </div>
  );
  return strip ? <div className="relative z-20 mx-auto conv-col w-full bg-sol-bg px-2 py-1 sm:px-4">{line}</div> : line;
}

/** The whole state as it stands open, for a surface that draws it in place. */
export function ThreadStateCard(fields: StateFields) {
  const state = readState(fields);
  return state && <StateCard state={state} />;
}

const StateTrigger = React.forwardRef<HTMLButtonElement, { state: ReadState } & React.ButtonHTMLAttributes<HTMLButtonElement>>(
  function StateTrigger({ state: { view, asks, status }, ...props }, ref) {
    // Waiting on the person, the words are the ask itself, so only the asks
    // past the first are counted; otherwise the headline, and every ask is.
    const asking = asks.length > 0 && status === "blocked";
    const words = asking ? plain(asks[0]) : view.headline;
    const more = asks.length - (asking ? 1 : 0);
    return (
      <button
        ref={ref}
        type="button"
        {...props}
        title={words}
        className="flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-left transition-colors hover:bg-sol-text/[0.06] data-[state=open]:bg-sol-text/[0.08]"
      >
        <span className="sr-only">{status ? THREAD_STATE_STATUS_META[status].label : "Pinned"}</span>
        <span data-cc-state-rest className="flex min-w-0 items-center gap-1.5">
          {status ? <SessionStatusMark status={MARK[status]} /> : <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sol-text-dim" />}
          <span data-cc-state-words className={`min-w-0 truncate ${asking ? "text-sol-text" : "text-sol-text-muted"}`}>{words}</span>
          {more > 0 && (asking ? <span className={COUNT}>+{more}</span> : <AskCount count={more} />)}
          {view.stamp && <span data-cc-state-age className={`shrink-0 tabular-nums ${stampTone(view)}`}>{view.stamp}</span>}
        </span>
        <span data-cc-state-tucked className="hidden shrink-0 items-center gap-1.5">
          <Pin className="h-3 w-3 text-sol-text-dim" strokeWidth={2} />
          {asks.length > 0 && <AskCount count={asks.length} />}
        </span>
      </button>
    );
  },
);

const COUNT = "shrink-0 font-semibold tabular-nums text-sol-yellow";

/** How many things the state asks of the person. */
function AskCount({ count }: { count: number }) {
  return <span data-cc-state-asks={count} title={`${count} for you`} className={`flex items-center gap-1 ${COUNT}`}><SessionStatusMark status="needs_you" quiet />{count}</span>;
}

const RULE = "border-t border-sol-border/50";

function StateCard({ state: { view, asks }, priorityLine = null, onClear, onOpenDecision }: {
  state: ReadState;
  priorityLine?: PriorityPinLine | null;
  onClear?: () => void;
  onOpenDecision?: () => void;
}) {
  const rest = view.rows.filter((row) => !isAskRow(row));
  return (
    <div className="flex max-h-[min(28rem,60vh)] flex-col">
      <div className="flex shrink-0 items-start gap-3 py-2.5 pl-4 pr-3">
        <span className="min-w-0 flex-1 break-words text-[13.5px] font-semibold leading-[1.45] text-sol-text">{view.headline}</span>
        {view.stamp && <span className={`mt-0.5 shrink-0 text-meta tabular-nums ${stampTone(view)}`}>{view.stamp}</span>}
        {onClear && (
          <button
            type="button"
            onClick={onClear}
            title="Clear the pinned state"
            aria-label="Clear the pinned state"
            className="-my-0.5 shrink-0 rounded p-1 text-sol-text-dim transition-colors hover:bg-sol-text/[0.06] hover:text-sol-text"
          >
            <PinOff className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        )}
      </div>
      <div className="min-h-0 overflow-y-auto">
        {asks.length > 0 && (
          <ul className={`p-1.5 ${RULE}`}>
            {asks.map((ask, i) => <AskItem key={i} text={ask} onOpenDecision={onOpenDecision} />)}
          </ul>
        )}
        {rest.length > 0 && <div className={`px-4 py-2.5 ${RULE}`}><StateRows rows={rest} /></div>}
      </div>
      <PriorityPinLineView line={priorityLine} />
    </div>
  );
}

const isAskRow = (row: ThreadStateRow) => threadStateAskItems([row]).length > 0;
const plain = (ask: string) => { const { prose, command } = threadStateAskParts(ask); return (prose || command || "").replace(/`/g, ""); };

/** A leading day and time on a `Next` item ("5:45 AM", "Fri 6:20 AM PT"). */
const LEADING_TIME = /^((?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+)?\d{1,2}(?::\d{2})?\s?(?:AM|PM|am|pm)(?:\s+[A-Z]{1,3}T)?)[\s:,]+(?=\S)/;

const items = (text: string) => text.split(/\s+·\s+/).map((s) => s.trim()).filter(Boolean);

/** What is not an ask: a narrow label column and the line beside it. */
function StateRows({ rows }: { rows: ThreadStateRow[] }) {
  return (
    <div className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12.5px] leading-normal break-words">
      {rows.map((row, i) => (
          <React.Fragment key={i}>
            {row.label && <span className="pt-px text-meta text-sol-text-dim">{row.label}</span>}
            {row.label === "Done" ? (
              <span className="min-w-0 text-sol-text-muted">
                {items(row.text).map((item, j) => (
                  <span key={j} className="mr-3.5 inline-block">
                    <Check className="mr-1 inline h-3 w-3 -translate-y-px text-sol-green" strokeWidth={2.5} />
                    <RowText text={item} />
                  </span>
                ))}
              </span>
            ) : row.label === "Next" ? (
              <span className="min-w-0 text-sol-text-muted">
                {items(row.text).map((item, j) => {
                  const at = item.match(LEADING_TIME);
                  return (
                    <span key={j} className="block">
                      {at && <span className="mr-1.5 font-semibold text-sol-text-secondary">{at[1]}</span>}
                      <RowText text={at ? item.slice(at[0].length) : item} />
                    </span>
                  );
                })}
              </span>
            ) : (
              <span className={`min-w-0 text-sol-text-muted ${row.label ? "" : "col-span-2"}`}>
                <RowText text={row.text} />
              </span>
            )}
          </React.Fragment>
      ))}
    </div>
  );
}

/** One ask. Pressing it answers it: the decision it names opens, else it quotes
 *  itself into the composer. A command that ends it gets a line and a copy button. */
function AskItem({ text, onOpenDecision }: { text: string; onOpenDecision?: () => void }) {
  const composer = useReviewComposer();
  const { prose, command } = threadStateAskParts(text);
  const act = onOpenDecision ?? (composer?.canSend ? () => composer.quote(text) : undefined);
  const Icon = onOpenDecision ? Maximize2 : Reply;
  const label = onOpenDecision ? "Open the decision" : "Answer in the message";
  return (
    // The words may hold live pills (links), which cannot sit inside a button:
    // the row takes the press unless a control inside took it, and the icon is
    // the real control for the keyboard.
    <li
      onClick={act && ((e) => { if (!(e.target as HTMLElement).closest("a, button") && !window.getSelection()?.toString()) act(); })}
      className={`group/ask rounded-lg px-2.5 py-1.5 text-[13px] leading-normal text-sol-text ${act ? "cursor-pointer hover:bg-sol-text/[0.05]" : ""}`}
    >
      <div className="flex items-start gap-2.5">
        <SessionStatusMark status="needs_you" quiet className="mt-[5px]" />
        <span className="min-w-0 flex-1 break-words"><RowText text={prose || text} /></span>
        {act && (
          <button
            type="button"
            onClick={act}
            title={label}
            aria-label={label}
            {...(onOpenDecision ? { "data-state-open-decision": "" } : { "data-state-answer": "" })}
            className="mt-px shrink-0 rounded p-0.5 text-sol-text-dim transition-colors hover:text-sol-text group-hover/ask:text-sol-text-muted"
          >
            <Icon className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        )}
      </div>
      {prose && command && (
        <div className="ml-5 mt-1 flex min-w-0 overflow-hidden rounded border border-sol-border/40 bg-sol-bg/70">
          <code className="min-w-0 flex-1 whitespace-pre-wrap break-all px-2 py-0.5 text-meta leading-relaxed text-sol-text-secondary">{command}</code>
          <button
            type="button"
            onClick={() => void copyText(command, "Command copied")}
            title="Copy"
            aria-label="Copy the command"
            className="flex shrink-0 items-center border-l border-sol-border/40 px-2 text-sol-text-dim transition-colors hover:bg-sol-text/[0.06] hover:text-sol-text"
          >
            <Copy className="h-3 w-3" strokeWidth={2.2} />
          </button>
        </div>
      )}
    </li>
  );
}

/** A row's text with its `code` spans set as code and its object ids drawn as
 *  live pills. */
function RowText({ text }: { text: string }) {
  const parts = text.split(/`([^`]+)`/);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <code key={i} className="rounded border border-sol-border/40 bg-sol-bg/60 px-1 text-meta text-sol-text-secondary">
            {part}
          </code>
        ) : (
          part && <TextWithMentions key={i} text={part} bareIds />
        ),
      )}
    </>
  );
}
