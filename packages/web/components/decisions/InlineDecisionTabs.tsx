"use client";

import { useRef } from "react";
import { ArrowRight, Check, CircleDot } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";
import { useDecisionDetail } from "../../hooks/useSyncDecisionDetail";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { askedOfOthers } from "../../lib/decisionQueue";
import { decisionRowOf } from "../../lib/decisions/decisionRef";
import { priorityCardAsk } from "../../lib/priorityCardDecision";
import { Button } from "../ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { DecisionCompactCard } from "./DecisionCompactCard";

// The decisions a message's review was opened on, one card at a time. Only the
// open tab's card is mounted: what a person has typed on another lives in that
// decision's draft. An answered card stays, showing its answer, and offers the
// next one still open.
export function InlineDecisionTabs({ refs, open, at, onSelect }: { refs: readonly string[]; open: readonly string[]; at?: string; onSelect: (ref: string) => void }) {
  const t = useT();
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
  if (!here) return null;
  if (refs.length === 1) return <div className="not-prose mt-2 min-w-0"><InlineDecision id={here} /></div>;
  const after = refs.indexOf(here);
  // The next one still open, wrapping round to any skipped earlier.
  const next = open.includes(here) ? undefined : [...refs.slice(after + 1), ...refs.slice(0, after)].find((r) => open.includes(r));
  return (
    <Tabs value={here} onValueChange={onSelect} className="not-prose mt-2 min-w-0" data-decision-tabs={refs.length}>
      <TabsList ref={list} aria-label={t("Decisions")} className="flex w-full justify-start overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {refs.map((id) => <DecisionTab key={id} id={id} />)}
      </TabsList>
      <TabsContent value={here} className="min-w-0">
        <InlineDecision key={here} id={here} />
        {next && (
          <div className="mt-2">
            <Button type="button" variant="blue" size="sm" onClick={() => onSelect(next)} data-decision-tab-next>{t("Next decision")}<ArrowRight /></Button>
          </div>
        )}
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

function InlineDecision({ id }: { id: string }) {
  const decision = useInboxStore((s) => decisionRowOf(s, id));
  const meId = useInboxStore((s) => s.currentUser?._id as string | undefined);
  const detail = useDecisionDetail(decision?._id);
  return decision ? <DecisionCompactCard decision={decision} askedOf={askedOfOthers(decision, detail, meId)} /> : null;
}
