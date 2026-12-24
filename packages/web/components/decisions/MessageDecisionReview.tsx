"use client";

import { useContext, useMemo, useState } from "react";
import { useT } from "../../hooks/useI18n";
import { Layers } from "lucide-react";
import { useInboxStore, type DecisionDetailItem, type SessionDecisionItem } from "../../store/inboxStore";
import { askedOfOthers, heldByViewer } from "../../lib/decisionQueue";
import { latestDecisionNamers, messageDecisionRefs } from "../../lib/messageDecisionRefs";
import { DecisionReviewsContext } from "../../lib/conversationBlockContexts";
import { DecisionCompactCard } from "./DecisionCompactCard";
import { useDecisionDetail, useSyncDecisionDetail } from "../../hooks/useSyncDecisionDetail";
import { Button } from "../ui/button";

// Review the open decisions named here in message order. A repeated
// reference belongs to the last message that names it.
const REVIEW_MIN = 2;

// Both homes a decision row lives in are keyed by Convex id; a message names short ids.
const queueIndex = new WeakMap<object, Map<string, SessionDecisionItem>>();
const detailIndex = new WeakMap<object, Map<string, SessionDecisionItem>>();
function byShortId<T>(cache: WeakMap<object, Map<string, SessionDecisionItem>>, rows: Record<string, T>, row: (r: T) => SessionDecisionItem | undefined): Map<string, SessionDecisionItem> {
  let idx = cache.get(rows);
  if (!idx) {
    idx = new Map();
    for (const r of Object.values(rows)) {
      const d = row(r);
      if (d?.short_id) idx.set(d.short_id.toLowerCase(), d);
    }
    cache.set(rows, idx);
  }
  return idx;
}
type State = ReturnType<typeof useInboxStore.getState>;
const queueRow = (s: State, ref: string) => byShortId(queueIndex, s.sessionDecisions, (d) => d).get(ref);
const detailRow = (s: State, ref: string) => byShortId(detailIndex, s.decisionDetails as Record<string, DecisionDetailItem>, (d) => d?.decision).get(ref);
const rowOf = (s: State, ref: string) => queueRow(s, ref) ?? detailRow(s, ref);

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
  const decision = useInboxStore((s) => rowOf(s, id));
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
      const d = rowOf(s, r);
      return d ? `${queueRow(s, r) ? "q" : "d"}:${d.status}:${heldByViewer(d, meId) ? 1 : 0}` : "-";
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
  return (
    <>
      {feeders}
      <div data-message-decision-review={open.length} data-open={opened ? "" : undefined} className="not-prose mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-sol-yellow/60 bg-sol-yellow/[0.07] px-3 py-2 text-[13px]">
        <Layers className="w-4 h-4 text-sol-yellow shrink-0" />
        <span className="font-semibold text-sol-yellow">{t("{count, plural, =0 {No open decisions} one {# open decision} other {# open decisions}}", { count: open.length })}</span>
        {mine.length < open.length && <span className="text-sol-text-dim">{t("{count} asked of you", { count: mine.length })}</span>}
        {answered > 0 && <span className="text-sol-text-dim">{t("{count} answered", { count: answered })}</span>}
        <Button variant="yellow" size="xs" aria-expanded={!!opened} onClick={() => toggle(unsettled)} className="ml-auto">
          {opened ? t("Collapse") : t("Go through them")}
        </Button>
      </div>
      {opened && (
        <div className="not-prose mt-2 grid min-w-0 gap-2">
          {shown.map((id) => <InlineDecision key={id} id={id} />)}
        </div>
      )}
    </>
  );
}
