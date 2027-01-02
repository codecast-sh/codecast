"use client";

import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../hooks/useI18n";
import Link from "next/link";
import { ArrowUpRight, ChevronUp, Layers } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { heldByViewer } from "../../lib/decisionQueue";
import { latestDecisionNamers, messageDecisionRefs } from "../../lib/messageDecisionRefs";
import { DecisionReviewsContext, type DecisionReview } from "../../lib/conversationBlockContexts";
import { startReview } from "../../lib/decisions/startReview";
import { InlineDecisionTabs } from "./InlineDecisionTabs";
import { useSyncDecisionDetail } from "../../hooks/useSyncDecisionDetail";
import { Button } from "../ui/button";
import { decisionQueueRow, decisionRowOf } from "../../lib/decisions/decisionRef";
import { decisionSetHref } from "../../lib/decisions/decisionSet";

// Review the open decisions named here in message order. A repeated
// reference belongs to the last message that names it.
const REVIEW_MIN = 2;

export function MessageDecisionReview({ content, conversationId, messageId }: { content: string; conversationId?: string; messageId: string }) {
  const named = useMemo(() => messageDecisionRefs(content), [content]);
  if (named.length < REVIEW_MIN) return null;
  return <OwnedRefs named={named} conversationId={conversationId} messageId={messageId} />;
}

// This message's review: the decisions it was opened on and the one showing,
// or null while it is closed. The conversation view keeps it; without one, the
// component does.
type SetReview = (review: DecisionReview | null) => void;
function useOpenReview(messageId: string): [DecisionReview | null, SetReview] {
  const shared = useContext(DecisionReviewsContext);
  const [local, setLocal] = useState<DecisionReview | null>(null);
  if (shared) return [shared.open.get(messageId) ?? null, (review) => shared.set(messageId, review)];
  return [local, setLocal];
}

function OwnedRefs({ named, conversationId, messageId }: { named: string[]; conversationId?: string; messageId: string }) {
  const [opened, setReview] = useOpenReview(messageId);
  const owned = useInboxStore((s) => {
    const messages = conversationId ? s.messages[conversationId] : undefined;
    if (!messages) return named.join(",");
    const latest = latestDecisionNamers(messages);
    // An open review keeps its questions when the agent's next message names them again.
    return named.filter((r) => opened?.refs.includes(r) || (latest.get(r) ?? messageId) === messageId).join(",");
  });
  const refs = useMemo(() => (owned ? owned.split(",") : []), [owned]);
  if (refs.length < REVIEW_MIN) return null;
  return <Review refs={refs} opened={opened} setReview={setReview} />;
}

function DetailFeed({ id }: { id: string }) {
  useSyncDecisionDetail(id);
  return null;
}

const STRIP_ACTION = "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-sol-text-dim hover:bg-sol-card hover:text-sol-text";

function Review({ refs, opened, setReview }: { refs: string[]; opened: DecisionReview | null; setReview: SetReview }) {
  const meId = useInboxStore((s) => s.currentUser?._id as string | undefined);
  const t = useT();
  const reviewRef = useRef<HTMLDivElement>(null);
  // The press that opens the review gives it the whole pane, and the one that closes it from deep in a card comes back to
  // the bar. A review that was already open when its row mounted stays put.
  const pressed = useRef(false);
  const press = (review: DecisionReview | null) => { pressed.current = true; setReview(review); };
  const isOpen = !!opened;
  useLayoutEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    return reviewRef.current ? startReview(reviewRef.current, !isOpen) : undefined;
  }, [isOpen]);
  // Re-render on the named rows' presence, status and who they wait on only.
  const sig = useInboxStore((s) =>
    refs.map((r) => {
      const d = decisionRowOf(s, r);
      return d ? `${decisionQueueRow(s, r) ? "q" : "d"}:${d.status}:${heldByViewer(d, meId) ? 1 : 0}` : "-";
    }).join("|"),
  );
  const parts = sig.split("|");
  // A decision that is not a row of the viewer's own (asked of a teammate, or answered long ago) loads its page row, which names its people.
  const feeds = refs.filter((_, i) => !(parts[i].startsWith("q:") && parts[i].endsWith(":1")));
  const known = refs.filter((_, i) => parts[i] !== "-");
  const open = refs.filter((_, i) => parts[i].includes(":pending:"));
  const mine = parts.filter((part) => part.endsWith(":pending:1"));

  const feeders = feeds.map((r) => <DetailFeed key={r} id={r} />);
  if (!opened && (known.length < REVIEW_MIN || open.length === 0)) return <>{feeders}</>;
  const answered = known.length - open.length;
  // A question settled while the review is open keeps its card, which shows the answer.
  const shown = opened ? known.filter((r) => opened.refs.includes(r) || open.includes(r)) : [];
  const unsettled = refs.filter((_, i) => parts[i] === "-" || parts[i].includes(":pending:"));
  // The same decisions as a page of their own; once all are settled, all of them.
  const pageSet = unsettled.length > 0 ? unsettled : refs;
  const pageHref = decisionSetHref(pageSet[0], pageSet);
  // Open, the strip of tabs takes the bar's place: it names each decision and says which are settled.
  if (opened) return (
    <>
      {feeders}
      <div ref={reviewRef} data-message-decision-review={open.length} data-open="">
        <InlineDecisionTabs refs={shown} open={open} at={opened.at} onSelect={(at) => setReview({ ...opened, at })} actions={
          <>
            <Link href={pageHref} title={t("Open as a page")} aria-label={t("Open as a page")} className={STRIP_ACTION} data-message-decision-page><ArrowUpRight className="h-4 w-4" /></Link>
            <button type="button" title={t("Collapse")} aria-label={t("Collapse")} aria-expanded onClick={() => press(null)} className={STRIP_ACTION}><ChevronUp className="h-4 w-4" /></button>
          </>
        } />
      </div>
    </>
  );
  return (
    <>
      {feeders}
      <div ref={reviewRef} data-message-decision-review={open.length} className="not-prose mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-sol-yellow/60 bg-sol-yellow/[0.07] px-3 py-2 text-[13px]">
        <Layers className="w-4 h-4 text-sol-yellow shrink-0" />
        <span className="font-semibold text-sol-yellow">{t("{count, plural, =0 {No open decisions} one {# open decision} other {# open decisions}}", { count: open.length })}</span>
        {mine.length < open.length && <span className="text-sol-text-dim">{t("{count} asked of you", { count: mine.length })}</span>}
        {answered > 0 && <span className="text-sol-text-dim">{t("{count} answered", { count: answered })}</span>}
        <span className="ml-auto flex items-center gap-3">
          <Link href={pageHref} className="inline-flex items-center gap-0.5 text-meta text-sol-text-dim no-underline hover:text-sol-text" data-message-decision-page>
            {t("Open as a page")}<ArrowUpRight className="h-3 w-3" />
          </Link>
          <Button variant="yellow" size="xs" aria-expanded={false} onClick={() => press({ refs: unsettled, at: open[0] })}>
            {t("Go through them")}
          </Button>
        </span>
      </div>
    </>
  );
}
