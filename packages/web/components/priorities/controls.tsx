// The person's controls over a priority and its sessions, on the list, the
// pri-N page and the card. Each press runs a store action
// (lib/priorityWrites), which paints at once and rides dispatch to the
// override the pass then keeps. Only the owner sees a write; a teammate's
// menu holds Copy link alone. A merge cannot be taken back, so it opens the
// confirm flow (components/consequential) first. New session opens the docked
// new-session composer for new work under the priority, filed under it and
// prefilled to read it first. On a priority its own session runs, the list
// row's ⋯ leads with Open page. Menus mount their Radix roots only when first used.
import { cloneElement, createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type ReactElement, type ReactNode, type Ref } from "react";
import { toast } from "sonner";
import { ArrowUpLeft, Check, Clock, ExternalLink, EyeOff, Forward, Link as LinkIcon, MoreHorizontal, Share2, SquarePen, X } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { activeTeamIdOf, teamMembersOf } from "../../lib/activeTeam";
import { memberListSig, rosterIdentity } from "../../hooks/useTeamRoster";
import { AuthorAvatar } from "../entityDisplay";
import Link from "next/link";
import { ShortcutTooltip } from "../ShortcutTooltip";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { effectivePriorityOrder } from "@codecast/shared/contracts/priorities";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { SwitchReview, type SwitchLedger } from "../consequential/ConsequentialSwitch";
import { usePriorities, usePriorityWrites } from "../../hooks/usePriorities";
import { priorityHref, rankProvenance, type PriorityTaker, type PriorityWrites } from "../../lib/priorities";
import { snoozeChoices } from "@codecast/shared/contracts/snooze";
import { PickDateItem, SnoozeDateForm } from "../SnoozeDateForm";
import { itemsOf } from "../../lib/priorityList";
import { isSleeping } from "../../lib/priorityFilters";
import { openPrioritySession } from "../../lib/openPrioritySession";
import { cn } from "../../lib/utils";
import { useMountEffect } from "../../hooks/useMountEffect";
import { ICON, ROW_ACT, TOUCH_ITEMS } from "./hoverActions";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
/** Opens a popover after the menu that asked for it has closed, so the menu's own close does not take its focus. */
const afterMenu = (open: () => void) => () => { setTimeout(open, 0); };
/**
 * A submenu of names (Merge into…): never wider than the screen
 * leaves beside its parent menu, 8px clear of the edge, its names wrapping.
 */
const SUB_LIST = "max-h-[60vh] max-w-[min(20rem,var(--radix-dropdown-menu-content-available-width))] overflow-y-auto";
const SUB_PROPS = { collisionPadding: 8 } as const;
const WRAP = "min-w-0 whitespace-normal break-words";

/** The owner's active priorities in the row's workspace, in order: the places a merge can go. */
function useOwnActive(row: PriorityRow): PriorityRow[] {
  const rows = usePriorities();
  return effectivePriorityOrder(rows.filter((r) => r.mine && r.workspace === row.workspace && r.status === "active"));
}

/**
 * A ⋯ button: it looks 24px, and a coarse pointer presses a 44px area around
 * it. `reveal`: on a mouse it shows while its line is hovered (the class
 * names that group); on a touch screen and while its menu is open it always
 * shows.
 */
function menuButtonClass(reveal?: string) {
  return cn(
    "relative flex size-6 shrink-0 items-center justify-center rounded text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text focus-visible:opacity-100 data-[state=open]:opacity-100",
    "[@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2.5 [@media(pointer:coarse)]:after:content-['']",
    reveal && cn("opacity-0 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100", reveal),
  );
}

/** Closes the LazyMenu around it: for a pick a menu item does not make (a form's submit). */
const CloseMenu = createContext<() => void>(() => {});

/**
 * A ⋯ menu whose Radix root mounts the first time a mouse or focus comes to
 * its button, and stays (a list draws one per row, most never
 * opened). Until then the button is drawn alone, the same look. A press that
 * comes first (a tap: touch sends no hover before it) mounts it open, as
 * Radix's own trigger opens on pointerdown, Enter, Space and ArrowDown.
 * With a `label`, the button's tooltip mounts with the menu, around the same
 * trigger, so arming the one never remounts the other; it shows at once when
 * the pointer armed it, and stays shut while the menu is open.
 */
export function LazyMenu({ button, label, children, onOpenChange }: { button: ReactElement<ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement> }>; label?: string; children: ReactNode; onOpenChange?: (open: boolean) => void }) {
  const [armed, setArmed] = useState<false | "pointer" | "other">(false);
  const [open, setOpenState] = useState(false);
  const setOpen = (next: boolean) => { setOpenState(next); onOpenChange?.(next); };
  const el = useRef<HTMLButtonElement>(null);
  // Arming by focus swaps the button for Radix's: give the new one the focus.
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!armed || !refocus.current) return;
    refocus.current = false;
    el.current?.focus();
  }, [armed]);
  if (armed) {
    return (
      <DropdownMenu open={open} onOpenChange={setOpen}>
        {label ? (
          <ShortcutTooltip label={label} side="bottom" eager held={open} hovered={armed === "pointer"}>
            <DropdownMenuTrigger asChild>{cloneElement(button, { ref: el })}</DropdownMenuTrigger>
          </ShortcutTooltip>
        ) : <DropdownMenuTrigger asChild>{cloneElement(button, { ref: el })}</DropdownMenuTrigger>}
        <CloseMenu.Provider value={() => setOpen(false)}>{children}</CloseMenu.Provider>
      </DropdownMenu>
    );
  }
  const openNow = (e: { preventDefault: () => void }) => { e.preventDefault(); setOpen(true); setArmed("other"); };
  return cloneElement(button, {
    ref: el,
    onPointerEnter: (e) => { if (e.pointerType !== "touch") setArmed("pointer"); },
    onFocus: () => { refocus.current = true; setArmed("other"); },
    onPointerDown: (e) => { if (e.button === 0 && !e.ctrlKey) openNow(e); },
    onKeyDown: (e) => { if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") openNow(e); },
  });
}

const copyLink = (shortId: string) => {
  void navigator.clipboard?.writeText(window.location.origin + priorityHref(shortId));
  toast("Link copied");
};

/** A merge: what moves and what ends, before it happens (there is no unmerge). */
function mergeLedger(from: PriorityRow, into: PriorityRow): SwitchLedger {
  const items = itemsOf(from).length;
  const sessions = from.session_count;
  return {
    name: "Merge priority",
    subject: `${from.title} into ${into.title}`,
    shift: null,
    figures: [
      { value: String(items), label: items === 1 ? "item moves" : "items move" },
      { value: String(sessions), label: sessions === 1 ? "session moves" : "sessions move" },
    ],
    rows: [
      { k: "Keeps", v: into.title },
      { k: "Ends", v: from.title, tone: "warn" },
      { k: "Undo", v: "None", tone: "warn" },
    ],
    confirm: "Merge",
    keep: "Cancel",
  };
}

const ITEM_ICON = "mr-2 size-3.5 shrink-0 text-sol-text-dim";
export const StashGlyph = () => <span className="flex size-3.5 shrink-0 items-center justify-center"><SessionStatusMark status="stashed" size={12} /></span>;
const ItemStashGlyph = () => <span className="mr-2 flex size-3.5 shrink-0 items-center justify-center text-sol-text-dim"><SessionStatusMark status="stashed" size={12} /></span>;

/** Where a priority stands for its controls: open (ranked), sleeping, stashed or quiet, done (or closed). */
type Standing = "open" | "sleeping" | "stashed" | "done" | null;
function standingOf(row: PriorityRow): Standing {
  if (row.status === "active") return isSleeping(row) ? "sleeping" : "open";
  if (row.status === "set_aside" || row.status === "quiet") return "stashed";
  return row.status === "done" ? "done" : null;
}

/** Hide a done or closed priority from the Completed timeline; the receipt's Undo shows it again (only its page reaches it otherwise). */
function hideFromTimeline(writes: PriorityWrites, row: Pick<PriorityRow, "short_id" | "title">): void {
  writes.archive(row.short_id, true);
  toast("Hidden from the timeline", { action: { label: "Undo", onClick: () => writes.archive(row.short_id, false) } });
}

/** One hover action, with its name as a tooltip. */
export function RowAct({ label, act, icon, onClick, className }: { label: string; act: string; icon: ReactNode; onClick: () => void; className?: string }) {
  return (
    <ShortcutTooltip label={label} side="bottom">
      <button type="button" data-row-act={act} aria-label={label} onClick={(e) => { e.stopPropagation(); onClick(); }} className={cn(ROW_ACT, className)}>{icon}</button>
    </ShortcutTooltip>
  );
}

/** Snooze's choices (shared contracts snooze), each a wake time from the moment the menu opens, then Pick date…. */
function SnoozeItems({ onPick }: { onPick: (until: number) => void }) {
  // The menu's content mounts when it opens: the choices count from then.
  const [now] = useState(() => Date.now());
  const [picking, setPicking] = useState(false);
  const close = useContext(CloseMenu);
  if (picking) return <SnoozeDateForm now={now} onPick={(until) => { close(); onPick(until); }} onCancel={close} />;
  return (
    <>
      {snoozeChoices(now).map((p) => (
        <DropdownMenuItem key={p.key} data-snooze={p.key} onSelect={() => onPick(p.until)}>{p.label}</DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <PickDateItem onPick={() => setPicking(true)} />
    </>
  );
}

/** The hover Snooze: a small menu of presets, its label mounted with the menu on first hover (LazyMenu `label`). A priority's, a session's or a decision's. */
export function SnoozeButton({ onPick }: { onPick: (until: number) => void }) {
  return (
    <span className="inline-flex" onClick={stop} onKeyDown={stop}>
      <LazyMenu label="Snooze…" button={<button type="button" data-row-act="snooze" aria-label="Snooze…" onClick={stop} className={cn(ROW_ACT, "data-[state=open]:bg-sol-bg-highlight data-[state=open]:text-sol-text")}><Clock className={ICON} /></button>}>
        <DropdownMenuContent align="end" data-snooze-menu className={cn("min-w-[10rem]", TOUCH_ITEMS)} onClick={stop} onCloseAutoFocus={(e) => e.preventDefault()}>
          <DropdownMenuLabel className="text-meta font-normal text-sol-text-dim">Snooze until</DropdownMenuLabel>
          <SnoozeItems onPick={onPick} />
        </DropdownMenuContent>
      </LazyMenu>
    </span>
  );
}

/**
 * The people a team priority can go to: its team's other people, read when
 * its picker opens. The roster when its team is the open workspace, and the
 * owners of teammates' priorities there either way (the roster holds only
 * the open team's people). Never an agent account, never its owner or you.
 */
function usePriorityTakers(row: PriorityRow): PriorityTaker[] {
  const team = row.workspace.startsWith("team:") ? row.workspace.slice(5) : "";
  const rosterSig = useInboxStore((s) => (team && activeTeamIdOf(s) === team ? memberListSig(teamMembersOf(s)) : ""));
  const rows = usePriorities();
  return useMemo(() => {
    if (!team) return [];
    const s = useInboxStore.getState();
    const out = new Map<string, PriorityTaker>();
    if (rosterSig) {
      for (const m of rosterIdentity(teamMembersOf(s))) {
        if (m.is_bot || m.role) continue;
        out.set(String(m._id), { id: String(m._id), name: m.name || m.github_username || m.email?.split("@")[0] || "A teammate", image: m.image ?? m.github_avatar_url ?? null });
      }
    }
    for (const r of rows) if (r.workspace === row.workspace && !r.mine && !out.has(r.user_id)) out.set(r.user_id, { id: r.user_id, name: r.owner, image: r.owner_image });
    out.delete(row.user_id);
    if (s.currentUser?._id) out.delete(String(s.currentUser._id));
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [team, rosterSig, rows, row.workspace, row.user_id]);
}

/** A pass: who takes it, what goes with it and what stays, before it happens (only they can pass it back). */
function passLedger(row: PriorityRow, to: PriorityTaker): SwitchLedger {
  return {
    name: "Pass priority",
    subject: `${row.title} to ${to.name}`,
    shift: null,
    figures: [],
    rows: [
      { k: "Owner", v: to.name },
      { k: "Moves", v: "Your sessions and open tasks on it" },
      { k: "Stays", v: "Others' sessions, finished tasks" },
      { k: "Undo", v: `Only ${to.name} can pass it back`, tone: "warn" },
    ],
    confirm: "Pass",
    keep: "Cancel",
  };
}

/** The teammates a pass can go to, as menu items (mounted with the open menu). */
function PassItems({ row, onPick }: { row: PriorityRow; onPick: (to: PriorityTaker) => void }) {
  const takers = usePriorityTakers(row);
  if (takers.length === 0) return <DropdownMenuItem disabled data-pass-empty>No teammates in its team</DropdownMenuItem>;
  return (
    <>
      {takers.map((p) => (
        <DropdownMenuItem key={p.id} data-pass-to={p.id} onSelect={() => onPick(p)}>
          <span className="mr-2 flex size-4 shrink-0"><AuthorAvatar name={p.name} avatar={p.image} size="100%" /></span>
          <span data-pass-name className={WRAP}>{p.name}</span>
        </DropdownMenuItem>
      ))}
    </>
  );
}

/** A team priority's owner may pass it, whatever its status but merged. */
const passable = (row: PriorityRow) => row.mine && row.status !== "merged" && row.workspace.startsWith("team:");

/** The hover Pass to…: a menu of the priority's teammates, then the review of what goes with it. */
function PassButton({ row }: { row: PriorityRow }) {
  const writes = usePriorityWrites();
  const [to, setTo] = useState<PriorityTaker | null>(null);
  return (
    <span className="inline-flex" onClick={stop} onKeyDown={stop}>
      <LazyMenu label="Pass to…" button={<button type="button" data-row-act="pass" aria-label="Pass to…" onClick={stop} className={cn(ROW_ACT, "data-[state=open]:bg-sol-bg-highlight data-[state=open]:text-sol-text")}><Forward className={ICON} /></button>}>
        <DropdownMenuContent align="end" data-pass-menu className={cn(SUB_LIST, "min-w-[12rem]", TOUCH_ITEMS)} onClick={stop} onCloseAutoFocus={(e) => e.preventDefault()}>
          <DropdownMenuLabel className="text-meta font-normal text-sol-text-dim">Pass to</DropdownMenuLabel>
          <PassItems row={row} onPick={(p) => afterMenu(() => setTo(p))()} />
        </DropdownMenuContent>
      </LazyMenu>
      {to && <SwitchReview ledger={passLedger(row, to)} onClose={() => setTo(null)} onConfirm={() => { writes.pass(row.short_id, to); setTo(null); }} />}
    </span>
  );
}

/**
 * The row's hover actions, in the session card's glyphs: an open priority
 * starts a new session under it, is marked done or closes;
 * a sleeping one wakes now or closes; a stashed or quiet one restores or
 * closes; a done one restores. The rest (Snooze…, Stash, Merge into…) stays
 * in the ⋯. Mouse only: a touch screen keeps the ⋯ alone.
 */
export function PriorityRowActions({ row }: { row: PriorityRow }) {
  const writes = usePriorityWrites();
  const standing = standingOf(row);
  if (!row.mine || !standing) return null;
  const id = row.short_id;
  const close = <RowAct key="close" label="Close" act="close" icon={<X className={ICON} />} onClick={() => writes.close(id)} />;
  return (
    <span data-row-actions className="flex shrink-0 items-center [@media(hover:none)]:hidden [@media(pointer:coarse)]:hidden">
      {standing === "open" ? [
        <RowAct key="new-session" label="New session" act="new-session" icon={<SquarePen className={ICON} />} onClick={() => openPrioritySession(row)} />,
        passable(row) ? <PassButton key="pass" row={row} /> : null,
        <RowAct key="mark-done" label="Mark done" act="mark-done" icon={<Check className={ICON} />} onClick={() => writes.markDone(id)} />,
        close,
      ] : [
        <RowAct key="restore" label={standing === "sleeping" ? "Wake now" : "Restore"} act="restore" icon={<ArrowUpLeft className={ICON} />} onClick={() => writes.restore(id)} />,
        standing !== "done" ? close : null,
      ]}
    </span>
  );
}

/** An owner's done or closed entry in the Completed timeline, on hover (mouse only; the ⋯ holds both on touch): back into the ranked list, or off the timeline. */
export function TimelineEntryActions({ row }: { row: PriorityRow }) {
  const writes = usePriorityWrites();
  return (
    <span data-timeline-actions className="flex shrink-0 items-center [@media(hover:none)]:hidden [@media(pointer:coarse)]:hidden">
      <RowAct label="Restore" act="restore" icon={<ArrowUpLeft className={ICON} />} onClick={() => writes.restore(row.short_id)} />
      <RowAct label="Hide from timeline" act="hide" icon={<EyeOff className={ICON} />} onClick={() => hideFromTimeline(writes, row)} />
    </span>
  );
}

/**
 * The priority's ⋯: who placed it, then the owner's verbs for where it
 * stands (open: Snooze…, Stash, Mark done, Close, Merge into…;
 * sleeping, stashed or quiet: Restore, Close; done or closed: Restore, Hide
 * from timeline), New session, and Copy link for anyone; on its list row Open
 * page leads when its title opens its session. Rename is a
 * double-click on the title; only a coarse pointer keeps it here (`onRename`).
 */
export function PriorityMenu({ row, reveal, label, className, onRename, onShare, openPage }: {
  row: PriorityRow;
  /** Its list row, whose title opens its session: the menu leads with Open page. */
  openPage?: boolean;
  reveal?: string;
  label?: string;
  className?: string;
  onRename?: () => void;
  /** Its page's Share: opens the page's share popover (the address, Copy ID, send to chat). */
  onShare?: () => void;
}) {
  const writes = usePriorityWrites();
  const [merging, setMerging] = useState<PriorityRow | null>(null);
  const [passing, setPassing] = useState<PriorityTaker | null>(null);
  const why =row.status === "active" && row.rank != null ? rankProvenance(row) : null;
  return (
    <span className={cn("inline-flex", className)} onClick={stop} onKeyDown={stop}>
      <LazyMenu
        button={
          <button type="button" data-priority-menu={row.short_id} aria-label={label ?? `More for ${row.title}`} onClick={stop} className={menuButtonClass(reveal)}>
            <MoreHorizontal className="size-3.5" />
          </button>
        }
      >
        <DropdownMenuContent align="end" className={cn("min-w-[12rem]", TOUCH_ITEMS)} onClick={stop} onCloseAutoFocus={(e) => e.preventDefault()}>
          {why && <DropdownMenuLabel data-menu-rank-by className="text-meta font-normal text-sol-text-dim">#{row.rank} · {why}</DropdownMenuLabel>}
          {openPage && (
            <>
              <DropdownMenuItem asChild data-act="open-page"><Link href={priorityHref(row.short_id)}><ExternalLink className={ITEM_ICON} />Open page</Link></DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {row.mine && onRename && <DropdownMenuItem data-act="rename" onSelect={afterMenu(onRename)} className="[@media(pointer:fine)]:hidden">Rename</DropdownMenuItem>}
          {row.mine && <OwnerPriorityItems row={row} onMerge={setMerging} />}
          {passable(row) && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-act="pass"><Forward className={ITEM_ICON} />Pass to…</DropdownMenuSubTrigger>
              <DropdownMenuSubContent {...SUB_PROPS} data-sub-list="pass" className={cn(SUB_LIST, TOUCH_ITEMS)} onClick={stop}>
                <PassItems row={row} onPick={(p) => afterMenu(() => setPassing(p))()} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuItem data-act="copy-link" onSelect={() => copyLink(row.short_id)}><LinkIcon className={ITEM_ICON} />Copy link</DropdownMenuItem>
          {onShare && <DropdownMenuItem data-act="share" onSelect={afterMenu(onShare)}><Share2 className={ITEM_ICON} />Share…</DropdownMenuItem>}
        </DropdownMenuContent>
      </LazyMenu>
      {merging && (
        <SwitchReview
          ledger={mergeLedger(row, merging)}
          onClose={() => setMerging(null)}
          onConfirm={() => { writes.merge(row.short_id, merging.short_id); setMerging(null); }}
        />
      )}
      {passing && <SwitchReview ledger={passLedger(row, passing)} onClose={() => setPassing(null)} onConfirm={() => { writes.pass(row.short_id, passing); setPassing(null); }} />}
    </span>
  );
}

function OwnerPriorityItems({ row, onMerge }: { row: PriorityRow; onMerge: (into: PriorityRow) => void }) {
  const writes = usePriorityWrites();
  const others = useOwnActive(row).filter((r) => r.short_id !== row.short_id);
  const standing = standingOf(row);
  const id = row.short_id;
  const close = <DropdownMenuItem data-act="close" onSelect={() => writes.close(id)}><X className={ITEM_ICON} />Close</DropdownMenuItem>;
  return (
    <>
      {standing === "open" && (
        <>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-act="snooze"><Clock className={ITEM_ICON} />Snooze…</DropdownMenuSubTrigger>
            <DropdownMenuSubContent {...SUB_PROPS} data-sub-list="snooze" className={cn("min-w-[10rem]", TOUCH_ITEMS)} onClick={stop}>
              <SnoozeItems onPick={(until) => writes.snooze(id, until)} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem data-act="stash" onSelect={() => writes.setAside(id)}><ItemStashGlyph />Stash</DropdownMenuItem>
          <DropdownMenuItem data-act="mark-done" onSelect={() => writes.markDone(id)}><Check className={ITEM_ICON} />Mark done</DropdownMenuItem>
          {close}
          {others.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger data-act="merge"><span className="mr-2 w-3.5" />Merge into…</DropdownMenuSubTrigger>
                <DropdownMenuSubContent {...SUB_PROPS} data-sub-list="merge" className={cn(SUB_LIST, TOUCH_ITEMS)} onClick={stop}>
                  {others.map((r) => (
                    <DropdownMenuItem key={r.short_id} data-merge-into={r.short_id} onSelect={() => onMerge(r)} className="items-start">
                      <span className="w-6 shrink-0 text-right tabular-nums text-sol-text-dim">{r.rank}</span>
                      <span className={WRAP}>{r.title}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </>
          )}
        </>
      )}
      {(standing === "sleeping" || standing === "stashed") && (
        <>
          <DropdownMenuItem data-act="restore" onSelect={() => writes.restore(id)}><ArrowUpLeft className={ITEM_ICON} />{standing === "sleeping" ? "Wake now" : "Restore"}</DropdownMenuItem>
          {close}
        </>
      )}
      {standing === "done" && (
        <>
          <DropdownMenuItem data-act="restore" onSelect={() => writes.restore(id)}><ArrowUpLeft className={ITEM_ICON} />Restore</DropdownMenuItem>
          <DropdownMenuItem data-act="hide" onSelect={() => (row.archived ? writes.archive(id, false) : hideFromTimeline(writes, row))}><EyeOff className={ITEM_ICON} />{row.archived ? "Show in timeline" : "Hide from timeline"}</DropdownMenuItem>
        </>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem data-act="new-session" onSelect={() => openPrioritySession(row)}><SquarePen className={ITEM_ICON} />New session</DropdownMenuItem>
    </>
  );
}

/**
 * Where focus goes once a rename ends by key: the title the input stood in
 * for when it can hold focus (`data-rename-return`), else the row around it.
 * Read from the input's parent, which outlives the input.
 */
function returnFocus(host: HTMLElement | null) {
  setTimeout(() => {
    const target = host?.querySelector<HTMLElement>("[data-rename-return]") ?? host?.closest<HTMLElement>("[tabindex], a[href], button");
    target?.focus();
  }, 0);
}

/**
 * A priority's title being renamed in place: Enter keeps it, Escape takes it back, and so does leaving it, unless
 * the person left on purpose (a press outside the box, or Tab), which keeps
 * it. A browser extension can swallow Escape and just blur the box, and a
 * window switch blurs it too: neither may save an edit the person was
 * abandoning. Uncontrolled, so typing commits nothing. Ended by Enter,
 * Escape or a bare blur, focus goes back to the title (returnFocus), never to
 * the page.
 */
export function TitleInput({ title, onDone, className, label = "Priority title" }: { title: string; onDone: (title: string | null) => void; className?: string; label?: string }) {
  const done = useRef(false);
  const box = useRef<HTMLInputElement>(null);
  const leaving = useRef(false);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    const next = value?.trim();
    onDone(next && next !== title ? next : null);
  };
  useMountEffect(() => {
    // On a touch screen the focus moves only once the tap ends, so the press alone marks the leaving.
    const press = (e: Event) => { if (!box.current?.contains(e.target as Node)) leaving.current = true; };
    document.addEventListener("pointerdown", press, true);
    return () => document.removeEventListener("pointerdown", press, true);
  });
  return (
    <input
      ref={box}
      autoFocus
      data-rename-input
      defaultValue={title}
      aria-label={label}
      maxLength={200}
      onFocus={(e) => e.currentTarget.select()}
      onClick={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        // Typing on after a press outside that kept the focus here: still editing.
        leaving.current = e.key === "Tab";
        if (e.key !== "Enter" && e.key !== "Escape") return;
        const host = e.currentTarget.parentElement;
        finish(e.key === "Enter" ? e.currentTarget.value : null);
        returnFocus(host);
      }}
      onBlur={(e) => {
        if (leaving.current) return finish(e.currentTarget.value);
        // A bare blur is a cancel (an Escape an extension ate): focus goes back to the title, as Escape's does, never to the page.
        const host = e.currentTarget.parentElement;
        finish(null);
        returnFocus(host);
      }}
      className={cn("min-w-0 flex-1 rounded-control border border-sol-border bg-sol-bg px-1.5 py-0.5 text-[16px] text-sol-text focus:border-sol-text-dim focus:outline-none sm:text-ui", className)}
    />
  );
}
