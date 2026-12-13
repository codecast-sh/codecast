// An item's hover actions on a priority's list, the priority row's cluster
// (controls PriorityRowActions) for what an item is: a session snoozes,
// stashes or closes (the inbox's own verbs); a task is done, dropped or moved
// off the critical path ("Low priority": medium, the pass's own lowering); a
// plan is done or dropped. Each press is the store action the rest of the app
// uses, so it paints at once, rides dispatch, and ⌘Z takes it back. Only the
// viewer's own: their sessions, and the tasks and plans on their own
// priority. Mouse only, as the row's: a touch screen opens the item. The
// priority row's Clear finished closes every session it holds that is done.
import { Check, ChevronsDown, ListX, X } from "lucide-react";
import { itemTitle, sessionRowStatus, type ItemLine, type PriorityModel } from "../../lib/priorityList";
import { useInboxStore } from "../../store/inboxStore";
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "../ui/dropdown-menu";
import { LazyMenu, RowAct, SnoozeButton, StashGlyph } from "./controls";
import { ICON, ROW_ACT, TOUCH_ITEMS } from "./hoverActions";
import { SessionStatusMark } from "../inbox/SessionStatusMark";
import { cn } from "../../lib/utils";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/** Drop's glyph: a struck circle, as a dropped task's own status icon reads. */
const DropGlyph = () => (
  <svg viewBox="0 0 16 16" className={ICON} aria-hidden fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
    <circle cx="8" cy="8" r="5.5" />
    <path d="M4.5 11.5l7-7" />
  </svg>
);

export function ItemActions({ item }: { item: ItemLine }) {
  const s = useInboxStore.getState;
  if (item.kind === "session") {
    const id = item.id;
    return (
      <>
        <SnoozeButton onPick={(until) => s().snoozeSession(id, until)} />
        {item.mark !== "stashed" && <RowAct label="Stash" act="stash" icon={<StashGlyph />} onClick={() => s().stashSession(id)} />}
        <RowAct label="Close" act="close" icon={<X className={ICON} />} onClick={() => s().closeSession(id)} />
      </>
    );
  }
  const ref = item.short_id;
  if (item.kind === "plan") {
    return (
      <>
        <RowAct label="Done" act="done" icon={<Check className={ICON} />} onClick={() => s().updatePlan(ref, { status: "done" })} />
        <RowAct label="Drop" act="drop" icon={<DropGlyph />} onClick={() => s().updatePlan(ref, { status: "abandoned" })} />
      </>
    );
  }
  return (
    <>
      <RowAct label="Done" act="done" icon={<Check className={ICON} />} onClick={() => void s().updateTask(ref, { status: "done" })} />
      <RowAct label="Drop" act="drop" icon={<DropGlyph />} onClick={() => void s().updateTask(ref, { status: "dropped" })} />
      {item.critical && <RowAct label="Low priority" act="low" icon={<ChevronsDown className={ICON} />} onClick={() => void s().updateTask(ref, { priority: "medium" })} />}
    </>
  );
}

/** A session the person is done with: its inbox reads it Done or idle (not working, asking, asleep or stashed). */
type SessionLine = Extract<ItemLine, { kind: "session" }>;
const finished = (item: ItemLine): item is SessionLine => {
  if (item.kind !== "session" || !item.mine) return false;
  const { mark } = sessionRowStatus(item);
  return mark === "done" || mark === "idle";
};

/**
 * The priority row's Clear finished: a menu naming every session of the
 * priority the person is done with, and one press that closes them all
 * (closeSessions, one ⌘Z). Shown only when there is one.
 */
export function ClearFinished({ model }: { model: PriorityModel }) {
  const ids = [...model.open, ...model.low].filter(finished);
  if (!ids.length) return null;
  const close = () => useInboxStore.getState().closeSessions(ids.map((i) => i.id));
  const n = ids.length;
  return (
    <span data-row-actions className="inline-flex [@media(hover:none)]:hidden [@media(pointer:coarse)]:hidden" onClick={stop} onKeyDown={stop}>
      <LazyMenu label="Clear finished" button={<button type="button" data-row-act="clear" aria-label="Clear finished" onClick={stop} className={cn(ROW_ACT, "data-[state=open]:bg-sol-bg-highlight data-[state=open]:text-sol-text")}><ListX className={ICON} /></button>}>
        <DropdownMenuContent align="end" data-clear-menu className={cn("w-72 max-w-[calc(100vw-16px)]", TOUCH_ITEMS)} onClick={stop} onCloseAutoFocus={(e) => e.preventDefault()}>
          <DropdownMenuLabel className="text-meta font-normal text-sol-text-dim">{n === 1 ? "1 finished session" : `${n} finished sessions`}</DropdownMenuLabel>
          <ul data-clear-list className="max-h-60 overflow-y-auto px-2 pb-1">
            {ids.map((i) => (
              <li key={i.id} className="flex min-w-0 items-center gap-2 py-0.5 text-ui text-sol-text-muted">
                <span className="flex w-4 shrink-0 justify-center"><SessionStatusMark status={sessionRowStatus(i).mark} size={12} /></span>
                <span className="truncate">{itemTitle(i)}</span>
              </li>
            ))}
          </ul>
          <DropdownMenuSeparator />
          <DropdownMenuItem data-act="clear-confirm" onSelect={close}><X className={cn(ICON, "mr-2 text-sol-text-dim")} />{n === 1 ? "Close it" : `Close all ${n}`}</DropdownMenuItem>
        </DropdownMenuContent>
      </LazyMenu>
    </span>
  );
}
