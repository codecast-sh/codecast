"use client";
// /priorities/pri-N: one priority's own page, the thing a reference opens and
// Share sends. It is the list's row made bigger: the title (the owner
// double-clicks it to rename); for a priority a session runs, its goal whole,
// condition by condition; ten days of typing across the page with a date
// under each; then every item (its own session among them) in one flat
// list, best first, its done ones folded (components/priorities/Items), and
// the owner's corrections to the
// pass when there are any. The
// row is the store's (priorityDetails, fed from priorities.show); typing per
// day is an enrichment read beside it, as on the list. The top line holds
// "← Priorities" and, on its right, New session and ⋯ (whose Share opens the
// share popover from under it); the title has the line below to itself. The
// owner's controls are the list's (components/priorities/controls): ⋯, each
// session's ⋯, and a delete on each correction.
import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, SquarePen, Target, X } from "lucide-react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { PriorityHistory } from "@codecast/shared/contracts/priorities";
import type { PriorityView } from "../../lib/priorityDetail";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { usePriorityDetail, useSyncPriorityDetail } from "../../hooks/usePriorityDetail";
import { usePriorityModel } from "../../hooks/usePriorityModels";
import { useSidebarFocusId } from "../../hooks/useSidebarFocusId";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useSearchParams } from "next/navigation";
import { Mark } from "../Mark";
import { ShareControl } from "../ShareControl";
import { EmptyState } from "../ui/empty-state";
import { SkeletonRows } from "../ui/skeleton";
import { PageFrame } from "../ui/page-header";
import { pastBadge, priorityHref, wakesLabel } from "../../lib/priorities";
import { isSleeping } from "../../lib/priorityFilters";
import { LIST_DAYS, goalParts, lastDays, localDayKey } from "../../lib/priorityList";
import { DayStrip } from "./parts";
import { GoalGlyph } from "./GoalGlyph";
import { PriorityTitleInput } from "./PriorityBlock";
import { ItemList } from "./Items";
import { OwnerFace } from "./PriorityRef";
import { PriorityMenu } from "./controls";
import { openPrioritySession } from "../../lib/openPrioritySession";
import { usePriorityWrites } from "../../hooks/usePriorities";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { AutoTextarea } from "../goals/goalFields";
import { cn } from "../../lib/utils";

const api = _api as any;

const shortDate = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const HEAD = "mb-1.5 flex items-baseline gap-2 text-mark font-semibold uppercase tracking-wide text-sol-text-dim";

export default function PriorityPage({ id }: { id: string }) {
  const shortId = id.toLowerCase();
  const feed = useSyncPriorityDetail(shortId);
  const row = usePriorityDetail(shortId);
  let body;
  // A refusal wins over whatever the store held: merged, rewritten, or no longer the viewer's to read.
  if (feed.refused) body = <EmptyState icon={Target} title={`No priority ${shortId} you can see`} />;
  else if (row) body = <PriorityBody row={row} />;
  else if (feed.error) body = <EmptyState icon={AlertTriangle} title="This priority didn't load" action={{ label: "Try again", onClick: feed.retry }} />;
  else body = <SkeletonRows rows={8} className="pt-6" rowClassName="h-8" />;
  return (
    <PageFrame header={null} legacyColumn="mx-auto w-full max-w-[820px] px-4 pb-16 pt-4" column="mx-auto w-full max-w-[820px] px-4 pb-16 pt-4">
      {/* A loaded priority draws its own top line, its actions beside this link. */}
      {!(row && !feed.refused) && <div className="mb-2 flex items-center"><BackLink /></div>}
      {body}
    </PageFrame>
  );
}

/** "← Priorities": as tall as the actions beside it (32px, 44px under a coarse pointer), so their centres line up. */
function BackLink() {
  return (
    <Link href="/priorities" data-priority-back className="-ml-1 inline-flex h-8 items-center gap-1 rounded px-1 text-meta text-sol-text-dim no-underline hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:h-11">
      <ArrowLeft className="size-3.5" aria-hidden /> Priorities
    </Link>
  );
}

function PriorityBody({ row }: { row: PriorityView }) {
  const now = useCoarseNow(30_000);
  // Opened at a session (`?session=`, a card's priority chip): its line highlighted and in view.
  const params = useSearchParams();
  const focusSession = params?.get("session") ?? null;
  useMountEffect(() => {
    if (focusSession) document.querySelector("[data-priority-page] [data-item][data-focus]")?.scrollIntoView?.({ block: "center" });
  });
  const days = useMemo(() => lastDays(LIST_DAYS, now), [now]);
  const todayIndex = days.indexOf(localDayKey(now));
  // Typing per day is computed on read from typed messages: the page paints without it. The same call as
  // /priorities (every workspace), so beside the list it shares that subscription rather than adding one.
  const history = useQueryNoThrow(
    api.priorities.history,
    { days: LIST_DAYS, tz_offset_minutes: new Date().getTimezoneOffset() },
    { remember: true },
  ).data as PriorityHistory | undefined;
  const model = usePriorityModel(row, history, days, "sidebar", useSidebarFocusId());
  const corrections = row.corrections;
  const writes = usePriorityWrites();
  const [renaming, setRenaming] = useState(false);
  const [sharing, setSharing] = useState(false);
  const past = row.status !== "active";

  return (
    <article data-priority-page={row.short_id} className="[container-type:inline-size]">
      <header data-priority-header>
        <div data-priority-topline className="mb-2 flex items-center gap-1">
          <BackLink />
          <div data-priority-actions className="ml-auto flex shrink-0 items-center gap-1">
            {row.mine && <NewSessionButton row={row} />}
            <span className="relative inline-flex">
              <PriorityMenu row={row} onRename={() => setRenaming(true)} onShare={() => setSharing(true)} className="[&_[data-priority-menu]]:size-8 [@media(pointer:coarse)]:[&_[data-priority-menu]]:size-11" />
              {/* Share keeps its popover (the address, Copy ID, send to chat); ⋯'s Share opens it here, under ⋯. */}
              <span className="absolute bottom-0 right-0"><ShareControl label="priority" path={priorityHref(row.short_id)} copyId={row.short_id} menuOpen={{ open: sharing, onOpenChange: setSharing }} /></span>
            </span>
          </div>
        </div>
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-sol-text/[0.06] text-sol-text-muted [@container(max-width:40rem)]:hidden"><Mark id="entity.priority" labeled><Target className="size-[18px]" aria-hidden /></Mark></span>
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
            {renaming ? (
              <PriorityTitleInput row={row} onDone={() => setRenaming(false)} className="text-[22px] font-semibold leading-tight sm:text-[22px]" />
            ) : (
              // The priority's own page shows its title whole; its owner double-clicks it to rename.
              <h1
                data-priority-title
                // The owner's title takes focus back when a rename ends by key.
                data-rename-return={row.mine || undefined}
                tabIndex={row.mine ? -1 : undefined}
                onDoubleClick={row.mine ? () => setRenaming(true) : undefined}
                className="min-w-0 break-words text-[22px] font-semibold leading-tight text-sol-text"
              >
                {row.title}
              </h1>
            )}
            {/* A teammate's priority says whose it is; the viewer's own needs no name. */}
            {!row.mine && row.owner && <span data-priority-owner className="inline-flex items-center gap-1 whitespace-nowrap text-meta text-sol-text-dim"><OwnerFace row={row} size={16} />{row.owner}</span>}
            {past && <span data-past className="whitespace-nowrap text-meta text-sol-text-dim">{pastBadge(row)}</span>}
            {isSleeping(row) && row.snoozed_until != null && <span data-wakes className="whitespace-nowrap text-meta text-sol-text-dim">{wakesLabel(row.snoozed_until, Date.now())}</span>}
          </div>
        </div>
      </header>

      {/* Its goal whole, condition by condition (the list's goal line holds one line of it); "No goal agreed yet" while none is written. Its owner writes it here. */}
      {row.session_run && (
        <GoalSection
          goal={row.done_when}
          onSave={row.mine ? (next) => writes.setGoal(row.short_id, next) : undefined}
          start={row.mine && params?.get("goal") === "edit"}
        />
      )}

      <section data-ten-days className="mt-4">
        <DayStrip counts={model.counts} days={days} todayIndex={todayIndex} peak={Math.max(1, ...model.counts)} pending={!history} page />
      </section>

      <section data-items-section className="mt-4">
        <ItemList model={model} focusSession={focusSession} page />
      </section>

      {corrections.length > 0 && (
        <section data-corrections className="mt-5">
          <h2 className={HEAD}>Corrections <span className="font-normal normal-case tracking-normal tabular-nums">{corrections.length}</span></h2>
          <ul className="divide-y divide-sol-border/40 rounded-lg border border-sol-border/60">
            {corrections.map((c) => {
              return (
                // A phone stacks it: the date, the text across the whole width, then its status and delete.
                <li key={c._id} data-correction={c._id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-1.5 text-ui">
                  <span className="w-14 shrink-0 text-meta tabular-nums text-sol-text-dim [@container(max-width:40rem)]:w-full">{shortDate(c.created_at)}</span>
                  <span data-correction-text className="min-w-0 flex-1 break-words text-sol-text [@container(max-width:40rem)]:basis-full">{c.text}</span>
                  <span className="shrink-0 text-meta text-sol-text-dim [@container(max-width:40rem)]:mr-auto">{c.status === "applied" ? "kept by the pass" : "waits for the next pass"}</span>
                  {/* One still on its way deletes by its local id: the server finds it by the client key it was written with. */}
                  {row.mine && (
                    <button
                      type="button"
                      data-delete-correction={c._id}
                      aria-label="Delete this correction"
                      title="Delete: later passes stop reading it"
                      onClick={() => writes.deleteCorrection(c._id)}
                      className="-my-1 flex size-8 shrink-0 items-center justify-center rounded text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:size-11"
                    >
                      <X className="size-3.5" aria-hidden />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </article>
  );
}

/**
 * The goal: its conditions as a quiet list under a small heading, or "No goal
 * agreed yet" beside the dashed flag. Its owner (`onSave`) presses the goal or
 * the heading to write it in place: leaving the box or ⌘Enter keeps it,
 * Escape puts it back; `start` opens it already writing (the list's "No goal
 * agreed yet" lands here with `?goal=edit`).
 */
function GoalSection({ goal, onSave, start = false }: { goal: string | undefined; onSave?: (next: string) => void; start?: boolean }) {
  const [editing, setEditing] = useState(start && !!onSave);
  const box = useRef<HTMLTextAreaElement>(null);
  const cancelled = useRef(false);
  useWatchEffect(() => { const el = box.current; if (editing && el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, [editing]);
  const parts = goal?.trim() ? goalParts(goal) : [];
  const edit = onSave ? () => setEditing(true) : undefined;
  const close = () => {
    const next = box.current?.value.trim() ?? "";
    if (!cancelled.current && next !== (goal?.trim() ?? "")) onSave?.(next);
    cancelled.current = false;
    setEditing(false);
  };
  let body;
  if (editing) {
    body = (
      <AutoTextarea
        ref={box}
        data-goal-input
        defaultValue={goal ?? ""}
        placeholder="When is this priority done? One condition per line."
        aria-label="Goal"
        maxLength={500}
        onBlur={close}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelled.current = true; box.current?.blur(); }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); box.current?.blur(); }
        }}
        className="-mx-2 -my-1 max-w-[calc(72ch+1rem)] rounded-md px-2 py-1 text-ui leading-5 text-sol-text ring-1 ring-sol-border/60"
        style={{ width: "calc(100% + 1rem)" }}
      />
    );
  } else if (parts.length === 0) {
    body = <p data-goal-empty className="text-ui text-sol-text-dim">No goal agreed yet</p>;
  } else if (parts.length === 1) {
    body = <p data-goal-part className="max-w-[72ch] whitespace-pre-wrap break-words text-ui leading-5 text-sol-text-muted">{parts[0]}</p>;
  } else {
    body = (
      <ul className="max-w-[72ch] space-y-1">
        {parts.map((p, i) => (
          <li key={i} data-goal-part className="flex gap-2 text-ui leading-5 text-sol-text-muted">
            <span aria-hidden className="mt-2 h-[4px] w-[4px] shrink-0 rounded-full bg-sol-text-dim opacity-70" />
            <span className="min-w-0 break-words">{p}</span>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <section data-priority-goal={parts.length ? "defined" : "none"} className="mt-4">
      <h2 className={cn(HEAD, edit && !editing && "cursor-text")} onClick={editing ? undefined : edit}>
        <Mark id={parts.length ? "priority.goal" : "priority.no_goal"} quiet><GoalGlyph defined={parts.length > 0} className="size-3 self-center" /></Mark>
        Goal
      </h2>
      {edit && !editing ? (
        // The owner's goal is pressed to write it, as the Goals document's fields are (goals/goalFields WordsInPlace).
        <div
          role="button"
          tabIndex={0}
          data-goal-edit
          aria-label={parts.length ? "Edit the goal" : "Write the goal"}
          title={parts.length ? "Edit the goal" : "Write the goal"}
          onClick={edit}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); edit(); } }}
          className="-mx-2 -my-1 cursor-text rounded-md px-2 py-1 outline-none transition-colors hover:bg-sol-bg-highlight/40 focus-visible:bg-sol-bg-highlight/40"
        >
          {body}
        </div>
      ) : body}
    </section>
  );
}

/** New session beside ⋯: new work under the priority, filed under it and prefilled to read it first. */
function NewSessionButton({ row }: { row: PriorityView }) {
  return (
    <button type="button" data-new-session-priority onClick={() => openPrioritySession(row)} className="inline-flex h-8 items-center justify-center gap-1.5 rounded-control px-2.5 text-meta text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:min-w-11">
      <SquarePen className="size-3.5" aria-hidden /> <span className="[@container(max-width:40rem)]:sr-only">New session</span>
    </button>
  );
}
