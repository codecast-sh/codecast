"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../hooks/useI18n";
import { Layers } from "lucide-react";
import { useInboxStore, type DecisionDetailItem, type SessionDecisionItem } from "../../store/inboxStore";
import { heldByViewer } from "../../lib/decisionQueue";
import { latestDecisionNamers, messageDecisionRefs } from "../../lib/messageDecisionRefs";
import { DecisionCompactCard } from "./DecisionCompactCard";
import { useSyncDecisionDetail } from "../../hooks/useSyncDecisionDetail";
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

function OwnedRefs({ named, conversationId, messageId }: { named: string[]; conversationId?: string; messageId: string }) {
  const owned = useInboxStore((s) => {
    const messages = conversationId ? s.messages[conversationId] : undefined;
    if (!messages) return named.join(",");
    const latest = latestDecisionNamers(messages);
    return named.filter((r) => (latest.get(r) ?? messageId) === messageId).join(",");
  });
  const refs = useMemo(() => (owned ? owned.split(",") : []), [owned]);
  if (refs.length < REVIEW_MIN) return null;
  return <Review refs={refs} />;
}

function DetailFeed({ id }: { id: string }) {
  useSyncDecisionDetail(id);
  return null;
}

function InlineDecision({ id }: { id: string }) {
  const decision = useInboxStore((s) => rowOf(s, id));
  return decision ? <DecisionCompactCard decision={decision} /> : null;
}

function Review({ refs }: { refs: string[] }) {
  const meId = useInboxStore((s) => s.currentUser?._id as string | undefined);
  const [expanded, setExpanded] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const cards = useRef<HTMLDivElement>(null);
  // Embedded reports can grow after the transcript first measures the row.
  // Keep the first question in view until the reader takes over.
  useLayoutEffect(() => {
    if (!expanded || !cards.current) return;
    let frame: number;
    const align = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => bar.current?.scrollIntoView?.({ block: "start" }));
    };
    const observer = new ResizeObserver(align);
    observer.observe(cards.current);
    const events = ["wheel", "touchstart", "pointerdown", "keydown"];
    const release = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const event of events) window.removeEventListener(event, release, true);
    };
    for (const event of events) window.addEventListener(event, release, { capture: true, passive: true });
    return release;
  }, [expanded]);
  const t = useT();
  // Re-render on the named rows' presence, status and who they wait on only.
  const sig = useInboxStore((s) =>
    refs.map((r) => {
      const d = rowOf(s, r);
      return d ? `${queueRow(s, r) ? "q" : "d"}:${d.status}:${heldByViewer(d, meId) ? 1 : 0}` : "-";
    }).join("|"),
  );
  const parts = sig.split("|");
  // A decision outside the viewer's queue (asked of a teammate, or answered) loads its page row.
  const feeds = refs.filter((_, i) => !parts[i].startsWith("q:"));
  const known = refs.filter((_, i) => parts[i] !== "-");
  const open = refs.filter((_, i) => parts[i].includes(":pending:"));
  const mine = parts.filter((part) => part.endsWith(":pending:1"));

  const feeders = feeds.map((r) => <DetailFeed key={r} id={r} />);
  if (known.length < REVIEW_MIN || open.length === 0) return <>{feeders}</>;
  const answered = known.length - open.length;
  return (
    <>
      {feeders}
      <div ref={bar} data-message-decision-review={open.length} className="not-prose mt-3 scroll-mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-sol-yellow/60 bg-sol-yellow/[0.07] px-3 py-2 text-[13px]">
        <Layers className="w-4 h-4 text-sol-yellow shrink-0" />
        <span className="font-semibold text-sol-yellow">{open.length} open decision{open.length === 1 ? "" : "s"}</span>
        {mine.length < open.length && <span className="text-sol-text-dim">{mine.length} asked of you</span>}
        {answered > 0 && <span className="text-sol-text-dim">{answered} answered</span>}
        <Button variant="yellow" size="xs" aria-expanded={expanded} onClick={() => setExpanded((shown) => !shown)} className="ml-auto">
          {expanded ? t("Collapse") : t("Go through them")}
        </Button>
      </div>
      {expanded && (
        <div ref={cards} className="not-prose mt-2 grid min-w-0 gap-2">
          {open.map((id) => <InlineDecision key={id} id={id} />)}
        </div>
      )}
    </>
  );
}
