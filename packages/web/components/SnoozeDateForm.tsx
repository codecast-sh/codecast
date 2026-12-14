"use client";

import { useState, type ReactNode } from "react";
import { CalendarDays } from "lucide-react";
import { snoozeAt, snoozeAtLabel, snoozeDay } from "@codecast/shared/contracts/snooze";
import { Button } from "./ui/button";
import { DropdownMenuItem } from "./ui/dropdown-menu";
import { Input } from "./ui/input";

// Snooze to a day of the person's choosing, with an optional time (a day alone
// wakes at 9 AM: shared contracts snoozeAt). Every snooze menu ends in Pick
// date…, which swaps the menu's choices for this form in place.

/** A snooze menu's last row: shows the date form in place of the choices, keeping the menu open. */
export function PickDateItem({ onPick, keyCap }: { onPick: () => void; keyCap?: ReactNode }) {
  return (
    <DropdownMenuItem data-snooze="date" onSelect={(e) => { e.preventDefault(); onPick(); }} className="justify-between gap-4">
      <span className="flex items-center"><CalendarDays className="mr-2 size-3.5 shrink-0 text-sol-text-dim" />Pick date…</span>
      {keyCap}
    </DropdownMenuItem>
  );
}

/** A day (required) and a time (optional); its button names the wake time it will set. */
export function SnoozeDateForm({ now, onPick, onCancel }: { now: number; onPick: (until: number) => void; /** Escape: closes what holds the form, in one press from either field. */ onCancel: () => void }) {
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const at = date ? snoozeAt(date, time) : null;
  const until = at != null && at > Date.now() ? at : null;
  return (
    <form
      data-snooze-date-form
      // Its Enter, digits and Escape are the form's: a decision page's window-level answer keys stand aside (keyOwnership).
      data-owns-keys
      className="flex w-[15rem] flex-col gap-2 p-2"
      onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (until) onPick(until); }}
      // A menu's typeahead and pick keys (1/3/w/m) stay out of the fields.
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); onCancel(); }
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <label className="flex flex-col gap-1 text-meta text-sol-text-dim">
        Day
        <Input type="date" aria-label="Day" data-snooze-date min={snoozeDay(now)} value={date} onChange={(e) => setDate(e.target.value)} autoFocus required />
      </label>
      <label className="flex flex-col gap-1 text-meta text-sol-text-dim">
        <span>Time <span className="text-sol-text-dim/60">optional</span></span>
        <Input type="time" aria-label="Time" data-snooze-time value={time} onChange={(e) => setTime(e.target.value)} />
      </label>
      <Button type="submit" size="sm" disabled={!until} data-snooze-submit>
        {until ? `Snooze until ${snoozeAtLabel(until, now)}` : at != null ? "That time has passed" : "Pick a day"}
      </Button>
    </form>
  );
}
