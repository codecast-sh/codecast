// The open conversation's own liveness (sessionLiveness.forOpen). The inbox
// feeds cover a window of sessions; one opened from outside it would show no
// status, and "Runs in" would guess. Asked only for a session no running feed
// carries, so a row has one writer and an ordinary tab never subscribes.
// Mounted by the web's and the phone's conversation; a per-view read, so every
// window runs its own.
import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { isConvexId } from "@codecast/shared/entities";
import { livenessFeedsLeaveOut, useInboxStore } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthSettled } from "./useServerAuthSettled";

export function useSyncOpenSessionLiveness(conversationId: string | null | undefined): void {
  const id = conversationId && isConvexId(conversationId) ? conversationId : null;
  const authSettled = useServerAuthSettled();
  // Asked once the row is here: its answer is never held, so none can land late over a feed's.
  const ask = useInboxStore((s) => !!id && !!s.currentUser && !!s.sessions[id] && livenessFeedsLeaveOut(s, id));
  const { data } = useQueryNoThrow(api.sessionLiveness.forOpen, id && authSettled && ask ? { conversation_id: id } : "skip");
  // A teammate's session comes with its row, which no other feed refreshes (sessionLiveness.ts).
  // syncOverlay writes only the fields it is given: what the feeds say of the session's workers stands.
  useConvexSync(data, useCallback((read: any) => {
    const store = useInboxStore.getState();
    if (read.row) store.syncTable("sessions", [read.row], { isDelta: true } as any);
    store.syncOverlay("sessions", read.liveness);
  }, []));
}
