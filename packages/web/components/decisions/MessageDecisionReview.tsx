"use client";

import { useContext, useMemo, useState } from "react";
import { useT } from "../../hooks/useI18n";
import Link from "next/link";
import { ArrowUpRight, Layers } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { askedOfOthers, heldByViewer } from "../../lib/decisionQueue";
import { latestDecisionNamers, messageDecisionRefs } from "../../lib/messageDecisionRefs";
import { DecisionReviewsContext } from "../../lib/conversationBlockContexts";
import { DecisionCompactCard } from "./DecisionCompactCard";
import { useDecisionDetail, useSyncDecisionDetail } from "../../hooks/useSyncDecisionDetail";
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

// The decisions this message's review was opened on, or null while it is
// closed. The conversation view keeps it; without one, the component does.
function useOpenReview(messageId: string): [readonly string[] | null, (refs: readonly string[]) => void] {
  const shared = useContext(DecisionReviewsContext);
  const [local, setLocal] = useState<readonly string[] | null>(null);
  if (shared) return [shared.open.get(messageId) ?? null, (refs) => shared.toggle(messageId, refs)];
  return [local, (refs) => setLocal((was) => (was ? null : refs))];
}

function OwnedRefs({ named, conversationId, messageId }: { named: string[]; conversationId?: string; messageId: string }) {
  const [opened, toggle] = useOpenReview(messageId);
  const owned = useInboxStore((s) => {
    const messages = conversationId ? s.messages[conversationId] : undefined;
    if (!messages) return named.join(",");
    const latest = latestDecisionNamers(messages);
    // An open review keeps its questions when the agent's next message names them again.
    return named.filter((r) => opened?.includes(r) || (latest.get(r) ?? messageId) === messageId).join(",");
  });
  const refs = useMemo(() => (owned ? owned.split(",") : []), [owned]);
  if (refs.length < REVIEW_MIN) return null;
  return <Review refs={refs} opened={opened} toggle={toggle} />;
}

function DetailFeed({ id }: { id: string }) {
  useSyncDecisionDetail(id);
  return null;
}

function InlineDecision({ id }: { id: string }) {
  const decision = useInboxStore((s) => decisionRowOf(s, id));
  const meId = useInboxStore((s) => s.currentUser?._id as string | undefined);
  const detail = useDecisionDetail(decision?._id);
  return decision ? <DecisionCompactCard decision={decision} askedOf={askedOfOthers(decision, detail, meId)} /> : null;
}

function Review({ refs, opened, toggle }: { refs: string[]; opened: readonly string[] | null; toggle: (refs: readonly string[]) => void }) {
  const meId = useInboxStore((s) => s.currentUser?._id as string | undefined);
  const t = useT();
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
  const shown = opened ? refs.filter((r) => opened.includes(r) || open.includes(r)) : [];
  const unsettled = refs.filter((_, i) => parts[i] === "-" || parts[i].includes(":pending:"));
  // The same decisions as a page of their own; once all are settled, all of them.
  const pageSet = unsettled.length > 0 ? unsettled : refs;
  return (
    <>
      {feeders}
      <div data-message-decision-review={open.length} data-open={opened ? "" : undefined} className="not-prose mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-sol-yellow/60 bg-sol-yellow/[0.07] px-3 py-2 text-[13px]">
        <Layers className="w-4 h-4 text-sol-yellow shrink-0" />
        <span className="font-semibold text-sol-yellow">{t("{count, plural, =0 {No open decisions} one {# open decision} other {# open decisions}}", { count: open.length })}</span>
        {mine.length < open.length && <span className="text-sol-text-dim">{t("{count} asked of you", { count: mine.length })}</span>}
        {answered > 0 && <span className="text-sol-text-dim">{t("{count} answered", { count: answered })}</span>}
        <span className="ml-auto flex items-center gap-3">
          <Link href={decisionSetHref(pageSet[0], pageSet)} className="inline-flex items-center gap-0.5 text-meta text-sol-text-dim no-underline hover:text-sol-text" data-message-decision-page>
            {t("Open as a page")}<ArrowUpRight className="h-3 w-3" />
          </Link>
          <Button variant="yellow" size="xs" aria-expanded={!!opened} onClick={() => toggle(unsettled)}>
            {opened ? t("Collapse") : t("Go through them")}
          </Button>
        </span>
      </div>
      {opened && (
        <div className="not-prose mt-2 grid min-w-0 gap-2">
          {shown.map((id) => <InlineDecision key={id} id={id} />)}
        </div>
      )}
    </>
  );
}
