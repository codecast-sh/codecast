// The open conversation's own liveness (conversations.sessionLiveness). The
// inbox overlay covers a window of sessions; one opened from outside it would
// show no status, and "Runs in" would guess. Asked only once the overlay has
// arrived and leaves the session out, so a tab in the ordinary case never
// subscribes. Mounted by the web's and the phone's conversation; a per-view
// read, so every window runs its own.
import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { isConvexId } from "@codecast/shared/entities";
import { useInboxStore } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthSettled } from "./useServerAuthSettled";

export function useSyncOpenSessionLiveness(conversationId: string | null | undefined): void {
  const id = conversationId && isConvexId(conversationId) ? conversationId : null;
  const authSettled = useServerAuthSettled();
  const uncovered = useInboxStore((s) => !!id && !!s.currentUser && !!s.sessionsProjection.mine && !s.sessionsProjection.mine.stamps[id]);
  const { data } = useQueryNoThrow(api.conversations.sessionLiveness, id && authSettled && uncovered ? { conversation_id: id } : "skip");
  // One slot: facts for a row still on its way are held until it lands.
  useConvexSync(data, useCallback((read: any) => useInboxStore.getState().applyInboxLivenessPayload("open", read), []));
}
