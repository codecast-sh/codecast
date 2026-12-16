"use client";
// A decision's thread on the card docked above the composer: one row. The
// dock shares the pane with the transcript, and a thread grows without bound
// (a session's reply runs to a page), so drawing it whole there took the pane:
// the card stood taller than the window, the transcript had no height left and
// the header scrolled under the card. The row says how many comments there
// are, who spoke last and when, and the start of what they said; pressing it
// opens the sheet at the thread, where the whole of it reads and takes
// replies. A session still answering says so in place of its words.
import { useMemo } from "react";
import { ChevronRight, MessageSquare } from "lucide-react";
import { DecisionThreadFeed, useDecisionComments, useDecisionThreadUnread } from "../../hooks/useDecisionThread";
import { AGENT_REPLY_STALE_MS, messageExcerpt } from "../../lib/commentThread";
import { useRelativeTime, useStampNow } from "../../lib/conversationFormat";
import { handoffWords } from "../../lib/decisionThread";
import { plainCommentText } from "../../lib/notificationText";

/** How much of the last comment is kept for the row; the row itself truncates to its width. */
const EXCERPT_CHARS = 240;

export function DecisionThreadPeek({ decisionId, onOpen }: { decisionId: string; onOpen: () => void }) {
  const rows = useDecisionComments(decisionId);
  const unread = useDecisionThreadUnread(decisionId);
  // A card whose thread holds nothing subscribes nothing, as on every other card.
  const feed = <DecisionThreadFeed decisionId={decisionId} enabled={rows.length > 0 || unread > 0} />;
  const relative = useRelativeTime();
  const now = useStampNow();
  const last = rows[rows.length - 1];
  const words = useMemo(() => {
    if (!last) return "";
    if (last.decision_event) return handoffWords(last);
    return messageExcerpt(last.content, EXCERPT_CHARS, plainCommentText) ?? "";
  }, [last]);
  if (!last) return <>{feed}</>;
  const answering = last.author_kind === "agent" && (last.agent_status === "thinking" || last.agent_status === "streaming") && now - last.created_at <= AGENT_REPLY_STALE_MS;
  const count = `${rows.length} ${rows.length === 1 ? "comment" : "comments"}`;
  return (<>
    {feed}
    <button
      type="button"
      onClick={onOpen}
      title={`Open the thread: ${count}`}
      aria-label={`Open the thread: ${count}${unread > 0 ? `, ${unread} new` : ""}`}
      data-decision-thread-peek={rows.length}
      className="-mx-2 mt-2 flex h-control-sm w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-md px-2 text-left text-ui text-sol-text-muted transition-colors hover:bg-sol-bg-alt hover:text-sol-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring/60"
    >
      <span className="inline-flex shrink-0 items-center gap-1 tabular-nums text-sol-text-dim">
        <MessageSquare aria-hidden className="h-3.5 w-3.5" />{rows.length}
      </span>
      <span className="max-w-[40%] shrink-0 truncate font-medium text-sol-text">{last.author_name}</span>
      <span className="shrink-0 tabular-nums text-sol-text-dim">{relative(last.created_at)}</span>
      <span className="min-w-0 flex-1 truncate" data-decision-thread-peek-words>{answering && !words ? "answering…" : words}</span>
      {unread > 0 && <span className="shrink-0 tabular-nums text-sol-cyan" data-decision-thread-peek-unread>{unread} new</span>}
      <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-sol-text-dim" />
    </button>
  </>);
}
