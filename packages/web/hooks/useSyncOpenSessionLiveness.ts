// The open conversation's own liveness (sessionLiveness.forOpen). The inbox
// feeds cover a window of sessions; one opened from outside it would show no
// status, and "Runs in" would guess. Asked only for a session no running feed
// carries, so a row has one writer and an ordinary tab never subscribes.
// Mounted by the web's and the phone's conversation; a per-view read, so every
// window runs its own.
import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { isConvexId } from "@codecast/shared/entities";
import { livenessFeedsLeaveOut, OPEN_SESSION_SCOPE, useInboxStore } from "../store/inboxStore";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthSettled } from "./useServerAuthSettled";

export function useSyncOpenSessionLiveness(conversationId: string | null | undefined): void {
  const id = conversationId && isConvexId(conversationId) ? conversationId : null;
  const authSettled = useServerAuthSettled();
  const leftOut = useInboxStore((s) => !!id && !!s.currentUser && livenessFeedsLeaveOut(s, id));
  const { data } = useQueryNoThrow(api.sessionLiveness.forOpen, id && authSettled && leftOut ? { conversation_id: id } : "skip");
  // Facts for a row still on its way are held until it lands.
  useConvexSync(data, useCallback((read: any) => useInboxStore.getState().applyInboxLivenessPayload(OPEN_SESSION_SCOPE, read), []));
}
