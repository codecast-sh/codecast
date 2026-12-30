// An item's hover actions on a priority's list, the priority row's cluster
// (controls PriorityRowActions) for what an item is: a session snoozes or
// is done (the inbox's own verbs, Done with its review; no Hide, since a session that waits on
// something should sleep by its own pin, not sit on a shelf); a task is done, dropped or moved
// off the critical path ("Low priority": medium, the pass's own lowering); a
// task off it, or a session standing for one, moves onto it ("High priority":
// its task to high, a person's choice the pass then keeps); a
// plan is done or dropped (a task through the close gateway, lib/taskActions
// closeTaskWithGuard, which asks first when it has open subtasks). Each press is the store action the rest of the app
// uses, so it paints at once, rides dispatch, and ⌘Z takes it back; a session
// the inbox no longer holds is fetched into the store first (lib/holdSessions),
// since those actions write by patching its row. Only the
// viewer's own: their sessions, and the tasks and plans on their own
// priority. Mouse only, as the row's: a touch screen opens the item. The
// priority row's Clear finished is Done for every session it holds that finished.
import { Check, ChevronsDown, ChevronsUp, ListX, X } from "lucide-react";
import { useConvex } from "convex/react";
import { holdSessions } from "../../lib/holdSessions";
import { requestDone } from "../../lib/requestDone";
import { closeTaskWithGuard } from "../../lib/taskActions";
import { finishedSessions, itemTitle, raisableTask, sessionRowStatus, type ItemLine, type PriorityModel } from "../../lib/priorityList";
import { useInboxStore } from "../../store/inboxStore";
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "../ui/dropdown-menu";
import { LazyMenu, RowAct, SnoozeButton } from "./controls";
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
  const convex = useConvex();
  const raise = raisableTask(item);
  const high = raise && <RowAct label="High priority" act="high" icon={<ChevronsUp className={ICON} />} onClick={() => void s().updateTask(raise, { priority: "high" })} />;
  if (item.kind === "session") {
    const id = item.id;
    const then = (write: () => void) => { void holdSessions(convex, [id]).then((ids) => { if (ids.length) write(); }); };
    return (
      <>
        <SnoozeButton onPick={(until) => then(() => s().snoozeSession(id, until))} />
        <RowAct label="Done" act="done" icon={<X className={ICON} />} onClick={() => then(() => requestDone([id], { ask: true }))} />
        {high}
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
      <RowAct label="Done" act="done" icon={<Check className={ICON} />} onClick={() => closeTaskWithGuard(ref, "done")} />
      <RowAct label="Drop" act="drop" icon={<DropGlyph />} onClick={() => closeTaskWithGuard(ref, "dropped")} />
      {item.critical && <RowAct label="Low priority" act="low" icon={<ChevronsDown className={ICON} />} onClick={() => void s().updateTask(ref, { priority: "medium" })} />}
      {high}
    </>
  );
}

/**
 * The priority row's Clear finished: a menu naming every session of the
 * priority the person is done with, and one press that is Done for them all
 * (one review when something would be lost, one ⌘Z). Shown only when there is one.
 */
export function ClearFinished({ model }: { model: PriorityModel }) {
  const convex = useConvex();
  const ids = finishedSessions(model);
  if (!ids.length) return null;
  const finish = () => { void holdSessions(convex, ids.map((i) => i.id)).then((held) => requestDone(held, { ask: true })); };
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
          <DropdownMenuItem data-act="clear-confirm" onSelect={finish}><X className={cn(ICON, "mr-2 text-sol-text-dim")} />{n === 1 ? "Done" : `Finish all ${n}`}</DropdownMenuItem>
        </DropdownMenuContent>
      </LazyMenu>
    </span>
  );
}
