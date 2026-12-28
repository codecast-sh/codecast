import { Archive, X } from "lucide-react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useKillWithReview } from "../../hooks/useKillWithReview";
import { useTriggerKillNotice } from "../../hooks/useTriggerKillNotice";
import { selectionIdsFor } from "../../lib/inboxSelection";
import { animatedHideSessions } from "../../store/undoActions";
import { ShortcutTooltip } from "../KeyboardShortcutsHelp";

const doneListeners = new Set<(ids: string[]) => void>();

export function subscribeDone(listener: (ids: string[]) => void) {
  doneListeners.add(listener);
  return () => { doneListeners.delete(listener); };
}

export function requestDone(ids: string[]) {
  if (ids.length) for (const listener of doneListeners) listener(ids);
}

// Keep the confirmation mounted even when the hover toolbar or menu disappears.
export function SessionDoneHost() {
  const { killManyWithNotice } = useTriggerKillNotice({ feed: false });
  const { kill, dialog } = useKillWithReview(killManyWithNotice);
  useMountEffect(() => subscribeDone(kill));
  return dialog;
}

export function SessionActions({ id, onDone }: { id: string; onDone: () => void }) {
  const style = "inline-flex items-center p-1 rounded text-sol-text-dim hover:bg-sol-bg-highlight pointer-events-auto";
  return (
    <>
      <ShortcutTooltip label="Hide" hint="Keep working in the background" action="session.stash" side="left">
        <button type="button" aria-label="Hide" className={style + " hover:text-sol-text"}
          onClick={(e) => { e.stopPropagation(); void animatedHideSessions(selectionIdsFor(id), "stash"); }}>
          <Archive className="h-3.5 w-3.5" />
        </button>
      </ShortcutTooltip>
      <ShortcutTooltip label="Done" hint="Stop work and keep the transcript" action="session.close" side="left">
        <button type="button" aria-label="Done" className={style + " hover:text-sol-red"}
          onClick={(e) => { e.stopPropagation(); onDone(); }}>
          <X className="h-3.5 w-3.5" />
        </button>
      </ShortcutTooltip>
    </>
  );
}
