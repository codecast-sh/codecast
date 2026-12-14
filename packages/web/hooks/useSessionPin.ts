// A session's pinned state (`cast state`) as the inbox card reads it, from
// the same store row (lib/threadState threadStateView): `line`, the one line
// the card shows, and `text`, the whole state. Null when the store holds no
// row for it, the row has no state, or the thread has run past it. The
// priorities list draws it under a session's line on web and on the phone,
// so checking where a session stands takes no open of its pane.
//
// The selector returns one string, so a heartbeat, a streamed message or any
// other field change on the row re-renders nothing unless the state's words
// (or whether it still counts) changed.
import { useMemo } from "react";
import { useInboxStore } from "../store/inboxStore";
import { threadStateView } from "../lib/threadState";

export type SessionPin = { line: string; text: string };

const SEP = "\u0000";

/** The state of the session `id` names; `id` absent reads nothing. */
export function useSessionPin(id: string | null | undefined): SessionPin | null {
  const sig = useInboxStore((st) => {
    if (!id) return null;
    const row = (st.sessions as Record<string, any>)[id];
    if (!row) return null;
    // Whether the state counts and what it says turn on its fields and the message count, never on the clock.
    const view = threadStateView(row, row.message_count ?? 0, row.thread_state_at ?? 0);
    return view ? `${view.cardLine}${SEP}${view.text}` : null;
  });
  return useMemo(() => {
    if (sig == null) return null;
    const at = sig.indexOf(SEP);
    return { line: sig.slice(0, at), text: sig.slice(at + 1) };
  }, [sig]);
}
