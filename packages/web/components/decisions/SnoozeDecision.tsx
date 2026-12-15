"use client";

import { useRef, useState } from "react";
import { CircleCheck, Clock, CornerDownLeft, FileText, ListChecks, PauseCircle, Waypoints } from "lucide-react";
import { snoozeAtLabel, snoozeChoices, SNOOZE_CHOICES } from "@codecast/shared/contracts/snooze";
import { cleanParkNote, PARK_NOTE_MAX, type ParkedOn, type ParkOnKind } from "@codecast/shared/contracts/decisionPark";
import { PickDateItem, SnoozeDateForm } from "../SnoozeDateForm";
import { useInboxStore, type SessionDecisionItem } from "../../store/inboxStore";
import type { DecisionPark } from "../../store/decisionAreasSlice";
import { gestureToast } from "../../store/undoStack";
import { wakesLabel } from "../../lib/priorities";
import { isParkedDecision } from "../../lib/decisionQueue";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { parkedOnOf, useParkCandidates, type ParkCandidate as Candidate } from "../../hooks/useParkCandidates";
import { keyBelongsElsewhere } from "../../shortcuts/keyOwnership";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { EntityIdPill } from "../EntityIdPill";
import { Input } from "../ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { answerKeyAllowed } from "./ChangeCardView";

// Park an open decision: it leaves the viewer's queue, count, bell and digest
// until a time (the one set of snooze choices, shared contracts snooze) or
// until a task, plan or another decision finishes, with an optional note on
// what it waits for (convex decisionSnooze, shared contracts decisionPark).
// A parked decision shows what it waits on and its note, with Unpark beside
// them; one that came back keeps its note (ParkFacts).

type Park = Pick<SessionDecisionItem, "_id" | "snoozed_until" | "parked_on" | "park_note">;

const KIND_ICON: Record<ParkOnKind, typeof ListChecks> = { task: ListChecks, plan: Waypoints, decision: CircleCheck };

/** Pick a task, plan or decision to wait on: type to search, arrows to move, Enter to pick. */
export function ParkOnPicker({ selfId, onPick, onCancel }: { selfId: string; onPick: (on: ParkedOn) => void; onCancel: () => void }) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const found = useParkCandidates(query, selfId);
  const pick = (c: Candidate | undefined) => { if (c) onPick(parkedOnOf(c)); };
  return (
    <div data-park-on-picker data-owns-keys className="flex w-[22rem] flex-col gap-1 p-1" onClick={(e) => e.stopPropagation()}>
      <Input
        autoFocus
        aria-label="Task, plan or decision"
        placeholder="ct-12, pl-3, sd-40 or words"
        value={query}
        data-park-on-search
        onChange={(e) => { setQuery(e.target.value); setAt(0); }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") { e.preventDefault(); onCancel(); }
          else if (e.key === "ArrowDown") { e.preventDefault(); setAt((i) => Math.min(i + 1, found.length - 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)); }
          else if (e.key === "Enter") { e.preventDefault(); pick(found[at]); }
        }}
      />
      {found.length === 0 && <div className="px-2 py-1.5 text-meta text-sol-text-dim">No open match</div>}
      {found.map((c, i) => {
        const Icon = KIND_ICON[c.kind];
        return (
          <button
            key={c.ref}
            type="button"
            data-park-on={c.ref}
            onMouseEnter={() => setAt(i)}
            onClick={() => pick(c)}
            className={`flex items-center gap-2 rounded px-2 py-1 text-left text-sm ${i === at ? "bg-sol-bg-alt text-sol-text" : "text-sol-text-muted"}`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0 text-sol-text-dim" />
            <span className="w-14 shrink-0 text-xs text-sol-text-dim">{c.ref}</span>
            <span className="truncate">{c.title}</span>
            {i === at && <span className="ml-auto shrink-0"><KeyCap size="xs">↵</KeyCap></span>}
          </button>
        );
      })}
    </div>
  );
}

/** What a park says at a glance: what it waits on (a time or a live reference), and its note. Parked or come back. */
export function ParkFacts({ d, now, compact = false }: { d: Park; now: number; compact?: boolean }) {
  const parked = isParkedDecision(d);
  if (!parked && !d.park_note) return null;
  return (
    <span className={`inline-flex min-w-0 items-center gap-1.5 ${parked ? "text-sol-yellow" : "text-sol-text-dim"}`} data-park-facts={parked ? "parked" : "back"}>
      {parked ? <PauseCircle className="h-3 w-3 shrink-0" aria-label="Parked" /> : <CornerDownLeft className="h-3 w-3 shrink-0" aria-label="Back from parking" />}
      {parked && d.parked_on && <EntityIdPill shortId={d.parked_on.ref} compact />}
      {parked && !d.parked_on && d.snoozed_until && <span className="whitespace-nowrap">{wakesLabel(d.snoozed_until, now)}</span>}
      {d.park_note && !compact && <span className="truncate italic text-sol-text-muted max-w-[18rem]" title={d.park_note} data-park-note>{d.park_note}</span>}
      {d.park_note && compact && <span title={d.park_note}><FileText className="h-3 w-3" aria-label={d.park_note} /></span>}
    </span>
  );
}

export function SnoozeDecision({ decision, keys = false }: {
  decision: Park;
  /** Take z (open, as alt+z snoozes a session) and then 1/3/w/m (pick), d (Pick date…) or t (Until done…), and draw their keycaps: only where the surface claims the keys. */
  keys?: boolean;
}) {
  const snoozeDecision = useInboxStore((s) => s.snoozeDecision);
  const [open, setOpen] = useState(false);
  // The menu's wake times count from when it opened.
  const [now, setNow] = useState(() => Date.now());
  const [mode, setMode] = useState<"choices" | "date" | "on">("choices");
  const [note, setNote] = useState("");
  const noteRef = useRef<HTMLInputElement>(null);
  const parked = isParkedDecision(decision);
  const openMenu = (next: boolean) => { if (next) { setNow(Date.now()); setMode("choices"); setNote(""); } setOpen(next); };
  const park = (until: number | null, said: string, on?: ParkedOn) => {
    setOpen(false);
    const p: DecisionPark = { ...(cleanParkNote(note) ? { note: cleanParkNote(note) } : {}), ...(on ? { on } : {}) };
    gestureToast(`Parked ${said}`, () => snoozeDecision(decision._id, until, p));
  };
  const pick = (key: string) => {
    if (key === "d") { setMode("date"); return; }
    if (key === "t") { setMode("on"); return; }
    const choice = snoozeChoices(now).find((c) => c.key === key);
    if (choice) park(choice.until, `for ${choice.label}`);
  };

  useWatchEffect(() => {
    if (!keys || parked) return;
    const onKey = (e: KeyboardEvent) => {
      if (open || (e.key !== "z" && e.key !== "Z") || e.shiftKey || !answerKeyAllowed(e) || keyBelongsElsewhere(e.target)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      openMenu(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [keys, parked, open]);

  if (parked) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5" data-decision-snoozed>
        <ParkFacts d={decision} now={now} />
        <button type="button" onClick={() => gestureToast("Unparked the decision", () => snoozeDecision(decision._id, null))} className="shrink-0 underline decoration-dotted underline-offset-2 hover:text-sol-text transition-colors" data-decision-wake>
          Unpark
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
    {decision.park_note && <ParkFacts d={decision} now={now} />}
    <DropdownMenu open={open} onOpenChange={openMenu}>
      <DropdownMenuTrigger asChild>
        <button type="button" className="inline-flex items-center gap-1.5 hover:text-sol-text transition-colors" title="Out of your queue until a time or until something finishes" data-decision-snooze>
          {keys ? <KeyCap size="xs">z</KeyCap> : <Clock className="w-3 h-3" />}<span>Park…</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-[14rem]"
        data-snooze-menu
        onKeyDown={(e) => {
          if (mode !== "choices" || e.target === noteRef.current || e.metaKey || e.ctrlKey || e.altKey) return;
          const lower = e.key.toLowerCase();
          if (lower === "n") { e.preventDefault(); e.stopPropagation(); noteRef.current?.focus(); return; }
          const key = lower === "d" || lower === "t" ? lower : SNOOZE_CHOICES.find((c) => c.key === lower)?.key;
          if (!key) return;
          e.preventDefault(); e.stopPropagation();
          pick(key);
        }}
      >
        <div className="p-1" data-owns-keys onClick={(e) => e.stopPropagation()}>
          <Input
            ref={noteRef}
            aria-label="Waiting for"
            placeholder="Waiting for…"
            maxLength={PARK_NOTE_MAX}
            value={note}
            data-park-note-input
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              // The note's letters are the note's; arrows and Escape go back to the menu.
              if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); return; }
              if (e.key === "ArrowDown" || e.key === "Tab") return;
              e.stopPropagation();
            }}
          />
        </div>
        {mode === "date" && <><DropdownMenuLabel className="text-meta font-normal text-sol-text-dim">Until</DropdownMenuLabel><SnoozeDateForm now={now} onPick={(until) => park(until, `until ${snoozeAtLabel(until, now)}`)} onCancel={() => setOpen(false)} /></>}
        {mode === "on" && <><DropdownMenuLabel className="text-meta font-normal text-sol-text-dim">Until done</DropdownMenuLabel><ParkOnPicker selfId={decision._id} onPick={(on) => park(null, `until ${on.ref} finishes`, on)} onCancel={() => setOpen(false)} /></>}
        {mode === "choices" && (
          <>
            <DropdownMenuLabel className="text-meta font-normal text-sol-text-dim">For</DropdownMenuLabel>
            {snoozeChoices(now).map((c) => (
              <DropdownMenuItem key={c.key} data-snooze={c.key} onSelect={() => pick(c.key)} className="justify-between gap-4">
                <span>{c.label}</span>
                {keys && <KeyCap size="xs">{c.key.toUpperCase()}</KeyCap>}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <PickDateItem onPick={() => setMode("date")} keyCap={keys && <KeyCap size="xs">D</KeyCap>} />
            <DropdownMenuItem data-snooze="on" onSelect={(e) => { e.preventDefault(); setMode("on"); }} className="justify-between gap-4">
              <span className="flex items-center"><ListChecks className="mr-2 size-3.5 shrink-0 text-sol-text-dim" />Until done…</span>
              {keys && <KeyCap size="xs">T</KeyCap>}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
    </span>
  );
}
