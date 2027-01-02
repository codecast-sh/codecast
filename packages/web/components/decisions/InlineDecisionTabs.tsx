"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { ArrowRight, Check, CircleDot } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";
import { useDecisionDetail } from "../../hooks/useSyncDecisionDetail";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { askedOfOthers } from "../../lib/decisionQueue";
import { decisionRowOf } from "../../lib/decisions/decisionRef";
import { startReview } from "../../lib/decisions/startReview";
import { priorityCardAsk } from "../../lib/priorityCardDecision";
import { Button } from "../ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { DecisionCompactCard } from "./DecisionCompactCard";

// The decisions a message's review was opened on, one card at a time. Only the
// open tab's card is mounted: what a person has typed on another lives in that
// decision's draft. An answered card stays, showing its answer, and offers the
// next one still open.
//
// A decision can be many screens long, so the strip stays at the top of the
// transcript and the card's answers at its bottom (DecisionDock) while the
// reading between them scrolls. A newly opened card starts at its beginning.
export function InlineDecisionTabs({ refs, open, at, onSelect, actions }: {
  refs: readonly string[];
  open: readonly string[];
  at?: string;
  onSelect: (ref: string) => void;
  /** What acts on the whole set, at the strip's end. */
  actions?: ReactNode;
}) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const here = at && refs.includes(at) ? at : refs[0];
  // Keep the open tab in view by moving the strip alone: scrollIntoView would move the transcript too.
  useWatchEffect(() => {
    const strip = list.current;
    const tab = strip?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (!strip || !tab) return;
    const s = strip.getBoundingClientRect();
    const b = tab.getBoundingClientRect();
    if (b.left < s.left) strip.scrollLeft -= s.left - b.left;
    else if (b.right > s.right) strip.scrollLeft += b.right - s.right;
  }, [here]);
  // A tab picked from deep in a card opens at its own beginning. Only a pick moves the transcript, never a remount.
  const shown = useRef(here);
  useLayoutEffect(() => {
    if (shown.current === here) return;
    shown.current = here;
    return root.current ? startReview(root.current, true) : undefined;
  }, [here]);
  if (!here) return null;
  const after = refs.indexOf(here);
  // The next one still open, wrapping round to any skipped earlier.
  const next = open.includes(here) ? undefined : [...refs.slice(after + 1), ...refs.slice(0, after)].find((r) => open.includes(r));
  return (
    <Tabs ref={root} value={here} onValueChange={onSelect} className="not-prose mt-3 min-w-0" data-decision-tabs={refs.length}>
      <div className="decision-strip" data-decision-strip>
        <TabsList ref={list} aria-label={t("Decisions")} className="flex min-w-0 flex-1 justify-start overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {refs.map((id) => <DecisionTab key={id} id={id} />)}
        </TabsList>
        {actions}
      </div>
      <TabsContent value={here} className="min-w-0">
        <InlineDecision key={here} id={here} end={next && <Button type="button" variant="blue" size="sm" onClick={() => onSelect(next)} data-decision-tab-next>{t("Next decision")}<ArrowRight /></Button>} />
      </TabsContent>
    </Tabs>
  );
}

function DecisionTab({ id }: { id: string }) {
  const d = useInboxStore((s) => decisionRowOf(s, id));
  const label = d ? (d.priority_card ? priorityCardAsk(d.priority_card) : d.question) : id;
  const pending = d?.status === "pending";
  return (
    <TabsTrigger value={id} title={label} data-decision-tab={id} data-settled={pending ? undefined : ""} className="min-w-[9rem] max-w-[14rem] shrink-0 grow basis-0 justify-start gap-1.5 px-2 text-[12px]">
      {pending
        ? <CircleDot className={`h-3 w-3 shrink-0 ${d.blocking ? "text-sol-yellow" : "text-sol-blue"}`} aria-hidden />
        : <Check className="h-3 w-3 shrink-0 text-sol-green" aria-hidden />}
      <span className="truncate">{label}</span>
    </TabsTrigger>
  );
}

function InlineDecision({ id, end }: { id: string; end?: ReactNode }) {
  const decision = useInboxStore((s) => decisionRowOf(s, id));
  const meId = useInboxStore((s) => s.currentUser?._id as string | undefined);
  const detail = useDecisionDetail(decision?._id);
  return decision ? <DecisionCompactCard decision={decision} askedOf={askedOfOthers(decision, detail, meId)} docked dockEnd={end} /> : null;
}
