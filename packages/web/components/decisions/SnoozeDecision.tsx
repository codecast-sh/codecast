"use client";

import { useState } from "react";
import { Clock } from "lucide-react";
import { snoozeChoices, SNOOZE_CHOICES } from "@codecast/shared/contracts/snooze";
import { useInboxStore, type SessionDecisionItem } from "../../store/inboxStore";
import { gestureToast } from "../../store/undoStack";
import { wakesLabel } from "../../lib/priorities";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { keyBelongsElsewhere } from "../../shortcuts/keyOwnership";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { answerKeyAllowed } from "./ChangeCardView";

// Set an open decision aside for a while: it leaves the viewer's queue, count,
// bell and digest, and comes back by itself at the time picked (convex
// sessionDecisions snoozeCore). The choices are the one set everything that
// snoozes offers (shared contracts snooze). A snoozed decision says when it
// wakes, with a Wake now that brings it back.
export function SnoozeDecision({ decision, keys = false }: {
  decision: Pick<SessionDecisionItem, "_id" | "snoozed_until">;
  /** Take z (open, as alt+z snoozes a session) and then 1/3/w/m (pick), and draw their keycaps: only where the surface claims the keys. */
  keys?: boolean;
}) {
  const snoozeDecision = useInboxStore((s) => s.snoozeDecision);
  const [open, setOpen] = useState(false);
  // The menu's wake times count from when it opened.
  const [now, setNow] = useState(() => Date.now());
  const snoozedUntil = decision.snoozed_until ?? null;
  const openMenu = (next: boolean) => { if (next) setNow(Date.now()); setOpen(next); };
  const pick = (key: string) => {
    const choice = snoozeChoices(now).find((c) => c.key === key);
    if (!choice) return;
    setOpen(false);
    gestureToast(`Snoozed for ${choice.label}`, () => snoozeDecision(decision._id, choice.until));
  };

  useWatchEffect(() => {
    if (!keys || snoozedUntil) return;
    const onKey = (e: KeyboardEvent) => {
      if (open || (e.key !== "z" && e.key !== "Z") || e.shiftKey || !answerKeyAllowed(e) || keyBelongsElsewhere(e.target)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      openMenu(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [keys, snoozedUntil, open]);

  if (snoozedUntil) {
    return (
      <span className="inline-flex items-center gap-1.5" data-decision-snoozed>
        <Clock className="w-3 h-3" />
        <span>{wakesLabel(snoozedUntil, now)}</span>
        <button type="button" onClick={() => gestureToast("Woke the decision", () => snoozeDecision(decision._id, null))} className="underline decoration-dotted underline-offset-2 hover:text-sol-text transition-colors" data-decision-wake>
          Wake now
        </button>
      </span>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={openMenu}>
      <DropdownMenuTrigger asChild>
        <button type="button" className="inline-flex items-center gap-1.5 hover:text-sol-text transition-colors" title="Out of your queue until a later time" data-decision-snooze>
          {keys ? <KeyCap size="xs">z</KeyCap> : <Clock className="w-3 h-3" />}<span>Snooze…</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-[10rem]"
        data-snooze-menu
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          const key = SNOOZE_CHOICES.find((c) => c.key === e.key.toLowerCase())?.key;
          if (!key) return;
          e.preventDefault(); e.stopPropagation();
          pick(key);
        }}
      >
        <DropdownMenuLabel className="text-meta font-normal text-sol-text-dim">Snooze for</DropdownMenuLabel>
        {snoozeChoices(now).map((c) => (
          <DropdownMenuItem key={c.key} data-snooze={c.key} onSelect={() => pick(c.key)} className="justify-between gap-4">
            <span>{c.label}</span>
            {keys && <KeyCap size="xs">{c.key.toUpperCase()}</KeyCap>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
