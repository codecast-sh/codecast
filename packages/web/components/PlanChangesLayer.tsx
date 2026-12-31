"use client";
// The Changes view of a plan, drawn into the plan's own blocks (lib/planChangesDom): it renders nothing of the plan itself, and
// fills the slots the decorator puts where a block is gone, under a block that carries an earlier note of the person's, and where
// a quiet stretch folds. It is mounted inside the plan's column by DocumentDetailLayout, so the quote units, and every note's
// block index and quote, are the ones of the normal view.
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronsUpDown, History } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useT } from "../hooks/useI18n";
import { ChangeLabels, TitleChangeRow } from "./PlanChangeLabels";
import { decorateChanges, watchRedraw, type Slot } from "../lib/planChangesDom";
import type { ChangesView, PlacedNote } from "../lib/planChanges";
import type { PlanUnit } from "../lib/planRoundDiff";
import "./planChanges.css";

function EarlierNote({ item, round }: { item: PlacedNote; round: number }) {
  const t = useT();
  const { note, place } = item;
  return (
    <div className="plan-earlier-note" data-state={place.state} data-earlier-note={note._id}>
      <History className="w-3 h-3 shrink-0 self-center" aria-hidden />
      <span className="whitespace-nowrap">{t("Round {round}", { round })}</span>
      <span className="plan-note-body">{note.body || note.quote}</span>
      {place.state === "lost" ? null : <span className="plan-note-state">{place.state === "changed" ? t("Changed") : t("Untouched")}</span>}
    </div>
  );
}

function GoneText({ unit }: { unit: PlanUnit }) {
  const t = useT();
  // Removed code and a removed table keep their lines.
  const lines = (unit.kind === "code" || unit.kind === "table") && unit.raw !== undefined;
  return (
    <div className="plan-gone-text" data-gone-kind={unit.kind}>
      <span className="sr-only">{t("Removed")}: </span>
      {lines ? <pre className="font-mono text-[0.85em] whitespace-pre-wrap" data-gone-lines="">{unit.raw}</pre> : unit.kind === "heading" ? <strong>{unit.text}</strong> : unit.text}
    </div>
  );
}

export function PlanChangesLayer({ view, reviewKey }: { view: ChangesView; reviewKey: string }) {
  const t = useT();
  const anchor = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState<Slot[]>([]);
  const [broken, setBroken] = useState(false);
  // The plan's own rendering changed after it was marked (an id that became a pill): mark it again.
  const [redraws, setRedraws] = useState(0);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  // The blocks the person has unsent notes on stay open, wherever they sit.
  const written = useInboxStore((s) => (s.reviewComments[reviewKey] ?? []).map((c) => c.blockIndex).filter((i) => i >= 0).sort((a, b) => a - b).join(","));
  const noted = useMemo(() => new Set([...view.notedUnits, ...(written ? written.split(",").map(Number) : [])]), [view, written]);
  useLayoutEffect(() => {
    const root = anchor.current?.parentElement;
    if (!root) return;
    try {
      const made = decorateChanges(root, { was: view.was, now: view.now, diff: view.diff, noted, notedGone: view.notedGone, hasLost: view.hasLost, title: !!view.title, opened });
      setSlots(made.slots);
      setBroken(made.mismatch);
      const stop = watchRedraw(root, () => setRedraws((n) => n + 1));
      return () => { stop(); made.cleanup(); setSlots([]); };
    } catch (error) {
      console.warn("[plan changes] could not mark the plan", error);
      setBroken(true);
    }
  }, [view, noted, opened, redraws]);
  const byUnit = useMemo(() => {
    const map = new Map<number, PlacedNote[]>();
    for (const n of view.notes) if (n.place.unit !== null) map.set(n.place.unit, [...(map.get(n.place.unit) ?? []), n]);
    return map;
  }, [view]);
  const goneNotes = (old: number) => view.notes.filter((n) => n.place.unit === null && n.place.old === old);
  return (
    <>
      <div ref={anchor} data-reveal-slot hidden={!broken} className="text-meta text-sol-text-dim" data-plan-changes-broken={broken ? "" : undefined}>{broken ? t("Changes can't be marked on this plan") : null}</div>
      {slots.map((slot) => createPortal(
        slot.what.kind === "fold" ? (
          <button type="button" className="plan-fold" data-plan-fold={slot.what.id} onClick={() => setOpened((s) => new Set(s).add((slot.what as { id: string }).id))}>
            <ChevronsUpDown className="w-3 h-3" aria-hidden />
            {t("{count, plural, one {# unchanged line} other {# unchanged lines}}", { count: slot.what.units })}
          </button>
        ) : slot.what.kind === "gone" ? (
          <>
            <GoneText unit={view.was[slot.what.old]} />
            {goneNotes(slot.what.old).map((n) => <EarlierNote key={n.note._id} item={n} round={view.against} />)}
          </>
        ) : slot.what.kind === "notes" ? (
          <>
            {view.diff.units[slot.what.unit]?.labels?.length ? <ChangeLabels labels={view.diff.units[slot.what.unit].labels!} /> : null}
            {(byUnit.get(slot.what.unit) ?? []).map((n) => <EarlierNote key={n.note._id} item={n} round={view.against} />)}
          </>
        ) : slot.what.kind === "title" ? (
          view.title ? <TitleChangeRow title={view.title} /> : null
        ) : (
          <>{view.notes.filter((n) => n.place.state === "lost").map((n) => <EarlierNote key={n.note._id} item={n} round={view.against} />)}</>
        ),
        slot.target,
        slot.key,
      ))}
    </>
  );
}
